import hashlib
import json
import sqlite3
import sys
import tempfile
import time
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'desktop'))
import video_download as video
import wechat_storage as storage
from storage_ui import cutoff


class TestDownloads(unittest.TestCase):
    def setUp(self):
        self.jobs=video.VideoDownloads()
        self.event={'kind':'video','database':{'senderUsername':'owner','selfUsername':'role',
            'conversationUsername':'owner','createdAt':int(time.time()*1000),
            'text':'<msg><videomsg length="789176" /></msg>'},
            'route':{'username':'owner'},'sourceMessageId':'id'}
        self.media={'quality':'thumbnail','localPath':'/exchange/incoming/'+hashlib.sha256(b'id').hexdigest()+'-cover.jpg'}

    def test_late_cover(self):
        self.jobs.observe(self.event)
        self.assertIsNone(self.jobs.next())
        self.jobs.observe(dict(self.event,contextOnly=True,media=self.media))
        self.assertIsNotNone(self.jobs.next())
        self.jobs.observe(dict(self.event,contextOnly=True,media=self.media))
        self.assertIsNone(self.jobs.next())

    def test_stale_baseline_and_unverified(self):
        self.jobs.observe(dict(self.event,contextOnly=True,media=self.media))
        self.jobs.observe(dict(self.event,media=dict(self.media,localPath='/exchange/incoming/other.jpg')))
        self.assertIsNone(self.jobs.next())
        self.event['database']['createdAt']=1
        self.jobs.observe(dict(self.event,media=self.media))
        self.assertIsNone(self.jobs.next())

    def test_arrival_cancels_click(self):
        self.jobs.observe(dict(self.event,media=self.media))
        self.jobs.observe(dict(self.event,attachmentPath='ready'))
        self.assertIsNone(self.jobs.next())

    def test_quota_blocks_ui(self):
        with patch.object(video,'download_allowed',return_value=False),patch.object(video,'bridge_call') as call:
            self.assertEqual(video.click_download({},self.media['localPath'],time.time()+10,None,None),'storage_limit')
            call.assert_not_called()


class TestStorage(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        (self.root/'bridge/incoming').mkdir(parents=True)
        (self.root/'exchange/incoming').mkdir(parents=True)
        (self.root/'exchange/media-cache').mkdir()
        (self.root/'config/xwechat_files/test').mkdir(parents=True)
        (self.root/'database.json').write_text('{"accountDirectory":"test"}')

    def test_month_boundaries(self):
        self.assertEqual(cutoff(date(2026,1,1)),date(2025,10,1))
        self.assertEqual(cutoff(date(2024,5,31)),date(2024,2,29))

    def test_only_exact_duplicates(self):
        source=self.root/'exchange/incoming'/('0'*64+'.mp4')
        source.write_bytes(b'video')
        dest=self.root/'bridge/incoming'/(hashlib.sha256(b'video').hexdigest()+'.mp4')
        dest.write_bytes(b'bad')
        future=time.time()+10*86400
        self.assertEqual(storage.cleanup_copies(self.root,future,True,False),0)
        dest.write_bytes(b'video')
        self.assertEqual(storage.cleanup_copies(self.root,future,True,False),5)
        self.assertTrue(dest.exists())
        self.assertFalse(source.exists())

    def test_never_prune_recent_shared_or_pending(self):
        db=sqlite3.connect(self.root/'bridge/channel.sqlite3')
        self.addCleanup(db.close)
        db.executescript('CREATE TABLE incoming(status,payload);CREATE TABLE media_requests(status);')
        recent=self.root/'bridge/incoming'/('a'*64+'.jpg')
        old=self.root/'bridge/incoming'/('b'*64+'.jpg')
        boundary=time.time()+3600
        for path,ms in ((old,1),(recent,2),(recent,(boundary+3600)*1000)):
            path.write_bytes(b'test')
            db.execute('INSERT INTO incoming VALUES(?,?)',('processed',json.dumps(
                {'create_time_ms':ms,'localMedia':{'localPath':str(path)}})))
        db.execute("INSERT INTO media_requests VALUES('pending')");db.commit()
        self.assertEqual(storage.prune_expired(self.root,boundary,1000),0)
        db.execute('DELETE FROM media_requests');db.commit()
        self.assertEqual(storage.prune_expired(self.root,boundary,1000),4)
        self.assertTrue(recent.is_file())
        self.assertFalse(old.exists())

    def test_quota_gate_and_cache_first(self):
        with patch.object(storage,'DATA',self.root),patch.object(storage,'REPORT',self.root/'report.json'), \
             patch.object(storage,'storage_action') as action, patch.object(storage.time,'sleep'):
            self.assertFalse(storage.maintain(True)['overLimit'])
            action.assert_not_called()
            def clear(op,apply):
                self.assertEqual(op,'cache')
                large.unlink()
                return 'confirmed'
            large=self.root/'config/xwechat_files/test/cache'
            large.write_bytes(b'x'*8192)
            action.side_effect=clear
            with patch.object(storage,'LIMIT',4096):
                self.assertFalse(storage.maintain(True)['overLimit'])
                action.assert_called_once_with('cache',True)


if __name__=='__main__':
    unittest.main()
