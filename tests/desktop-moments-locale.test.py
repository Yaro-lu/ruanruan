"""Offline locale and X11 window lifetime checks."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock,patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'desktop'))
import moments,moments_comments,wechat_gui


class LocaleTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.ui=moments.MomentsUI(Mock(),temp.name)
        self.windows=[{'title':'Weixin','id':'12'},{'title':'WeChat','id':'13'},
                      {'title':'Moments','id':'15'}]
        for p in [patch.object(moments,'control',return_value={'windows':self.windows}),
                  patch.object(moments.time,'sleep')]:
            p.start();self.addCleanup(p.stop)

    @staticmethod
    def probe(args):
        return b'WM_CLASS(STRING) = "wechat", "wechat"' if 'xprop' in args else b'X=0\nY=0\nWIDTH=880\nHEIGHT=640'

    def test_only_native_main_and_english_timeline(self):
        for wid in ('12','13'):
            with patch.object(wechat_gui,'native_window_states',return_value=[(wid,'Normal')]),patch.object(moments,'run',self.probe):
                result=self.ui.windows()
                self.assertEqual(result['微信']['id'],wid)
                self.assertEqual(result['朋友圈']['id'],'15')

    def test_ambiguous_main_still_rejected(self):
        with patch.object(wechat_gui,'native_window_states',return_value=[('12','Normal'),('13','Normal')]),patch.object(moments,'run',self.probe):
            with self.assertRaisesRegex(RuntimeError,'Ambiguous'):self.ui.windows()

    def test_badwindow_retry_only_rediscovers(self):
        with patch.object(wechat_gui,'native_window_states',side_effect=[wechat_gui.DesktopCommandError(1,'BadWindow'),[('12','Normal')]]),patch.object(moments,'run',self.probe):
            self.assertEqual(self.ui.windows()['微信']['id'],'12')
            moments.control.assert_called_once_with('windows',{})

    def test_unverified_timeline_rejected(self):
        with patch.object(wechat_gui,'native_window_states',return_value=[]),patch.object(moments,'run',return_value=b'fake'):
            with self.assertRaisesRegex(RuntimeError,'Unverified'):self.ui.windows()

    def test_english_stamps_and_labels(self):
        for value in ('Yesterday','2 day(s) ago','8 minutes ago','刚刚','1小时前'):
            self.assertTrue(moments_comments.STAMP.fullmatch(moments.normalized(value)))
        item={'text':'Send','box':[[10,10]]*4}
        self.assertEqual(self.ui.find({'items':[item]},'发送'),item)
        self.assertIsNone(self.ui.find({'items':[item,{**item,'text':'发送'}]},'发送'))


if __name__=='__main__':unittest.main()
