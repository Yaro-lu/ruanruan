import sys, unittest, tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'desktop'))
import database_operator as op


class PollTests(unittest.TestCase):
    def test_repeat_poll_keeps_checkpoint_but_changes_and_missing_file_are_saved(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(op,'STATE',Path(tmp)):
            p=Path(tmp)/'cursor.json'
            op.save_json(p,{'watermarks':{'latest':1}})
            with patch.object(Path,'replace',side_effect=AssertionError('redundant write')):
                op.save_json(p,{'watermarks':{'latest':1}})
            op.save_json(p,{'watermarks':{'latest':2}})
            self.assertIn('"latest": 2',p.read_text())
            p.unlink()
            op.save_json(p,{'watermarks':{'latest':2}})
            self.assertEqual(p.stat().st_mode & 0o777,0o600)

    def test_only_status_retried_and_pause_obeyed(self):
        for error in ('database is locked','Desktop bridge response timed out; operation was not replayed'):
            with patch.object(op,'bridge_call',side_effect=[RuntimeError(error),{'receivePaused':True}]) as bridge,\
                 patch.object(op,'deployment_held',return_value=False),patch.object(op.time,'sleep'),patch.object(op,'ui_session') as gui:
                self.assertIsNone(op.send_cycle(None,{},{}))
                self.assertEqual([x.args for x in bridge.call_args_list],[('status',{})]*2)
                gui.assert_not_called()

    def test_lock_retries_bounded_and_other_failures_propagate(self):
        for error,count in [('database is locked',3),('unrelated',1)]:
            with patch.object(op,'bridge_call',side_effect=RuntimeError(error)) as bridge,patch.object(op.time,'sleep'):
                with self.assertRaisesRegex(RuntimeError,error):op.poll_status()
                self.assertEqual(bridge.call_count,count)


if __name__=='__main__':unittest.main()
