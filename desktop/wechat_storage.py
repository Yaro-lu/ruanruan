#!/usr/bin/env python3
"""Bound media growth. Only the official client may remove Weixin originals."""
import argparse
from datetime import date, datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import time

from storage_ui import cutoff, storage_action
from transport_recovery import durable_json
from wechat_gui import DATA

LIMIT = 5 * 1024**3
REPORT = DATA/'database-state/storage-usage.json'
DAY = 86400


def usage(paths):
    result={}
    for name,root in paths.items():
        size=0
        for folder,_,files in os.walk(root):
            for filename in files:
                path=Path(folder)/filename
                try:size+=path.lstat().st_blocks*512
                except FileNotFoundError:pass
        result[name]=size
    return result


def cleanup_copies(root, now, apply, pressure):
    """Only reproducible previews and exact duplicates of confirmed bridge files."""
    removed=0
    cache=root/'exchange/media-cache'
    stage=root/'exchange/incoming'
    bridge=root/'bridge/incoming'
    for folder in (cache,stage,bridge):
        if folder.resolve()!=folder.absolute():
            raise ValueError('Unexpected media directory')
    for path in cache.glob('*-v2-*.png'):
        if (not path.is_symlink() and path.is_file() and
            re.fullmatch(r'(?:[a-f0-9]{32}|[a-f0-9]{64})-v2-[a-f0-9]{12}\.png',path.name)
                and path.stat().st_mtime < now-(1 if pressure else 30)*DAY):
            removed+=path.stat().st_size
            if apply:path.unlink()
    # Staged MP4s are copied on intake into the durable content-addressed
    # directory. Never remove their only copy, or anything still in progress.
    for path in stage.glob('*.mp4'):
        if (path.is_symlink() or not path.is_file() or not re.fullmatch('[a-f0-9]{64}\\.mp4',path.name)
            or path.stat().st_mtime>=now-7*DAY):
            continue
        with path.open('rb') as stream:
            digest=hashlib.file_digest(stream,'sha256').hexdigest()
        dest=bridge/(digest+'.mp4')
        if dest.is_symlink() or not dest.is_file():
            continue
        with dest.open('rb') as stream:
            if hashlib.file_digest(stream,'sha256').hexdigest()!=digest:
                continue
        removed+=path.stat().st_size
        if apply:path.unlink()
    return removed


def prune_expired(root, boundary, excess):
    """Remove only settled incoming attachment copies older than the approved date."""
    db=sqlite3.connect((root/'bridge/channel.sqlite3').as_uri()+'?mode=ro',uri=True)
    try:
        active=db.execute("SELECT 1 FROM incoming WHERE status NOT IN ('processed','discarded') LIMIT 1").fetchone()
        if active or db.execute("SELECT 1 FROM media_requests WHERE status='pending' LIMIT 1").fetchone():
            return 0
        # A shared content hash may represent multiple occurrences. Use the newest.
        refs={}
        for at,original,preview in db.execute("""SELECT json_extract(payload,'$.create_time_ms'),
            json_extract(payload,'$.localMedia.localPath'),json_extract(payload,'$.desktopMedia.localPath') FROM incoming"""):
            for name in (original,preview):
                if name:
                    refs[name]=max(refs.get(name,0),at/1000 if at else time.time())
    finally:db.close()
    freed=0
    for name,at in sorted(refs.items(),key=lambda item:item[1]):
        if freed>=excess or at>=boundary:
            break
        path=Path(name)
        if (path.parent not in (root/'bridge/incoming',root/'exchange/incoming') or path.resolve()!=path
            or not re.fullmatch(r'[a-f0-9]{64}(?:-cover)?\.(?:mp4|jpg|jpeg|png|webp|gif|wav|mp3|m4a)',path.name)
            or not path.is_file() or path.stat().st_mtime>=boundary):
            continue
        freed+=path.stat().st_size
        path.unlink()
    return freed


def maintain(apply=False, measure=False):
    config=json.loads((DATA/'database.json').read_text())
    account=config['accountDirectory']
    if not re.fullmatch('[a-zA-Z0-9_]+',account):
        raise ValueError('Invalid account')
    paths={'wechat':DATA/'config/xwechat_files'/account,'exchange':DATA/'exchange','bridge':DATA/'bridge'}
    if not all(p.is_dir() and not p.is_symlink() for p in paths.values()):
        raise RuntimeError('Missing expected account or media directories')
    today=date.today()
    report={'limitBytes':LIMIT,'protectedFrom':str(cutoff(today)),'steps':{}}
    def update():
        sizes=usage(paths)
        report.update(usage=sizes,totalBytes=sum(sizes.values()),overLimit=sum(sizes.values())>LIMIT,measuredAt=int(time.time()))
        if apply:durable_json(REPORT,report)
        return report['overLimit']
    over=update()
    if measure:return report
    report['steps']['cacheBytes']=cleanup_copies(DATA,time.time(),apply,over)
    if not apply:return report
    try:
        if update():
            report['steps']['wechatCache']=storage_action('cache',True)
            time.sleep(2)
        if update():
            boundary=datetime.combine(cutoff(today),datetime.min.time()).timestamp()
            report['steps']['expiredCopyBytes']=prune_expired(DATA,boundary,report['totalBytes']-LIMIT)
        if update():
            report['steps']['oldAttachments']=storage_action('history',True)
    except Exception as error:
        report['error']=type(error).__name__
        raise
    finally:update()
    return report


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--apply',action='store_true')
    parser.add_argument('--measure',action='store_true')
    args=parser.parse_args()
    with (DATA/'storage-cleanup.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        print(json.dumps(maintain(args.apply,args.measure)))
