"""Download one verified incoming video with the shared official desktop client."""
import hashlib
import json
from pathlib import Path
import queue
import re
import threading
import time
from xml.etree import ElementTree

from deployment_hold import deployment_held
from wechat_gui import (BASE, DATA, EXCHANGE, bridge_call, run, native_window_states,
                        _click_from_search_snapshot)


class VideoDownloads:
    """Only new live rows may create requests. Media refreshes can supply a late cover."""
    def __init__(self):
        self.queue = queue.Queue(maxsize=12)
        self.lock = threading.Lock()
        self.waiting = {}

    def observe(self, event):
        if event.get('kind') != 'video':
            return
        proof = event['database']
        source = event['sourceMessageId']
        media = event.get('media') or {}
        now = time.time()
        with self.lock:
            self.waiting = {k:v for k,v in self.waiting.items() if v[0] > now}
            if event.get('attachmentPath'):
                self.waiting.pop(source, None)
                return
            if not -5 <= now-proof['createdAt']/1000 <= 45 or proof['senderUsername']==proof['selfUsername']:
                return
            if not event.get('contextOnly') and source not in self.waiting:
                root = ElementTree.fromstring(proof['text'])
                video = root if root.tag=='videomsg' else root.find('videomsg')
                if video is None or not 0 < int(video.get('length',0)) <= 50*1024*1024:
                    return
                self.waiting[source] = (now+16, event['route'], False)
            if source not in self.waiting:
                return
            deadline, route, queued = self.waiting[source]
            if queued or media.get('quality')!='thumbnail':
                return
            key = hashlib.sha256(source.encode()).hexdigest()
            cover = '/exchange/incoming/'+key+'-cover.jpg'
            if media.get('localPath') != cover or route.get('username') != proof['conversationUsername']:
                return
            self.queue.put_nowait((source, route, cover, deadline))
            self.waiting[source] = (deadline, route, True)

    def next(self):
        with self.lock:
            while not self.queue.empty():
                source, route, cover, deadline = self.queue.get_nowait()
                if self.waiting.pop(source,None) and deadline > time.time():
                    return route, cover, deadline
        return None


def click_download(route, cover, deadline, inspect, matches):
    """Called under ui_session. No playback, model fallback, send or repeated clicks."""
    if not re.fullmatch(r'/exchange/incoming/[a-f0-9]{64}-cover\.jpg', cover):
        return 'invalid_cover'
    if (EXCHANGE/'incoming'/(Path(cover).name.removesuffix('-cover.jpg')+'.mp4')).exists():
        return 'already_available'
    if not download_allowed():
        return 'storage_limit'

    def safe():
        status=bridge_call('status',{})
        if (deployment_held() or not status['enabled'] or status['paused'] or status['uiBusy']
                or status['manualControl']['active'] or time.time() >= deadline):
            return False
        candidates = [c for c in status['contacts'] if ''.join(c['uiLabel'].split()) == ''.join(route['uiLabel'].split())]
        if len(candidates)!=1 or any(candidates[0].get(k)!=route.get(k) for k in ('username','kind','peerId','uiLabel')):
            return False
        if route.get('kind')=='group' and route['username'] in bridge_call('processor-rooms',{})['rooms']:
            return False
        windows=native_window_states()
        return (len(windows)==1 and windows[0][1]=='Normal' and
                run(BASE+['xdotool','getwindowfocus']).decode().strip()==windows[0][0])

    if not safe():
        return 'busy_or_unbound'
    page = inspect()
    g = page['geometry']
    if (g['X'],g['Y'],g['WIDTH'],g['HEIGHT']) != (0,0,880,640):
        return 'layout'
    if not page['ownerVisible']:
        # Select only an exact, unique, visible *title*, never a text preview.
        rows=[]
        for item in page['items']:
            x,y=item['box'][0]
            if (110<=x<=127 and 87<=y<625 and abs((y-95+32)%65-32)<7 and
                    item['score']>=.85 and matches(item['text'],route)):
                rows.append(round(y)+8)
        if len(rows)!=1 or not safe() or not _click_from_search_snapshot(140,rows[0],[61,32,239,608])['clicked']:
            return 'not_visible'
        time.sleep(.28)
        page=inspect()
    if page['geometry']!=g or not page['ownerVisible'] or not safe():
        return 'header'
    script=Path(__file__).with_name('video_button.py').read_bytes()
    point=json.loads(run(['docker','exec','-i','ruanruan-wechat-vision',
                           '/opt/ruanruan-reader/bin/python','-',cover,'880','640'],script,timeout=4))
    if not point:
        return 'no_matching_download'
    x,y=point
    if not 395<x<530 or not 90<y<495 or not safe():
        return 'position_or_state'
    bridge_call('ui-access',{})
    return 'clicked' if _click_from_search_snapshot(x,y,[300,32,580,468])['clicked'] else 'changed'


def download_allowed():
    import shutil
    report=DATA/'database-state'/'storage-usage.json'
    if report.exists() and json.loads(report.read_text()).get('overLimit'):
        return False
    return shutil.disk_usage(EXCHANGE).free >= 3*1024**3
