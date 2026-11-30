"""Offline login policy tests. No real UI, login, model, or notification."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock,patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'desktop'))
import login_recovery as login
import security_notify as notices

G={'X':500,'Y':170,'WIDTH':280,'HEIGHT':380}
def item(text,y=350,x=640,score=.99):
    return {'text':text,'score':score,'box':[[x-45,y-10],[x+45,y-10],[x+45,y+10],[x-45,y+10]]}

class LoginTests(unittest.TestCase):
    def test_enter_wechat_still_requires_the_bound_account_and_no_security_notice(self):
        self.assertEqual(login.classify([item('阮阮'),item('进入微信',465)],G,'阮阮')['stage'],'login')
        self.assertEqual(login.classify([item('别人'),item('进入微信',465)],G,'阮阮')['stage'],'unknown')
        self.assertEqual(login.classify([item('阮阮'),item('进入微信',465),item('安全验证',400)],G,'阮阮')['stage'],'security')

    def test_only_bound_remembered_account_default_login_is_clicked(self):
        rows=[item('阮阮'),item('Log In',465)]
        self.assertEqual(login.classify(rows,G,'阮阮'),{'stage':'login','point':(640.,465.)})
        for changed in ([item('别人'),item('登录',465)], [item('阮阮'),item('切换账号',465)],
                        [item('阮阮'),item('登录',465,score=.4)], rows+[item('登录',490)]):
            self.assertEqual(login.classify(changed,G,'阮阮')['stage'],'unknown')

    def test_chat_messages_cannot_be_used_as_login_buttons(self):
        self.assertEqual(login.classify([item('阮阮'),item('登录',465)],{**G,'WIDTH':880,'HEIGHT':640},'阮阮')['stage'],'chat')

    def test_qr_phone_and_security_are_not_clicked(self):
        for text,stage in [('请使用手机微信扫码登录','qr'),('Scan QR code','qr'),('请在手机上确认登录','phone'),('安全验证','security'),('账号存在风险','security')]:
            result=login.classify([item(text),item('登录',465)],G,'阮阮')
            self.assertEqual(result['stage'],stage)
            self.assertNotIn('point',result)

    def test_attempt_is_recorded_before_action_and_bounded_across_restarts(self):
        state,action=login.advance({}, {'stage':'login'},1000)
        self.assertEqual(action,'click');self.assertEqual(state['attempts'],1)
        state,action=login.advance(json.loads(json.dumps(state)),{'stage':'login'},1001)
        self.assertEqual(action,'wait')
        state,action=login.advance(state,{'stage':'login'},1300);self.assertEqual(action,'click')
        state,action=login.advance(state,{'stage':'login'},2000)
        self.assertNotEqual(action,'click');self.assertEqual(state['attempts'],2)

    def test_qr_notified_once_per_incident_and_reset_after_healthy(self):
        state,action=login.advance({}, {'stage':'qr'},1000);self.assertEqual(action,'notify')
        state['notification']={'status':'accepted'}
        original=state['episode']
        state,action=login.advance(state,{'stage':'qr'},1060);self.assertEqual(action,'wait')
        state['stage']='healthy'
        state,action=login.advance(state,{'stage':'qr'},1120)
        self.assertEqual(action,'notify');self.assertNotEqual(state['episode'],original)

    def test_manual_takeover_skips_all_ui(self):
        with patch.object(login,'read',return_value={'enabled':True,'loginRecovery':{'enabled':True}}),patch.object(login,'manual',return_value=True),patch.object(login,'window_geometry') as window:
            self.assertEqual(login.once(),'manual-or-deploy');window.assert_not_called()

    def test_wrong_database_account_cannot_resume(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);config=root/'bridge.json';config.write_text(json.dumps({'database':{'selfUsername':'expected'}}))
            reader=Mock();reader.call.return_value={'binding':{'selfUsername':'another'}}
            with patch.object(login,'DATA',root),patch.object(login,'BRIDGE_CONFIG',config),patch.object(login,'PrivateReader',return_value=reader),patch.object(login,'bridge_call') as bridge:
                with self.assertRaisesRegex(RuntimeError,'identity mismatch'):login.probe({})
                bridge.assert_not_called();reader.close.assert_called_once()

    def test_failed_default_login_eventually_notifies_once(self):
        state={'episode':'x','stage':'login','firstAt':1000,'attempts':2,'attemptAt':1300}
        state,action=login.advance(state,{'stage':'login'},1600)
        self.assertEqual(state['stage'],'unavailable');self.assertEqual(action,'notify')
        state['notification']={'status':'accepted'}
        state,action=login.advance(state,{'stage':'login'},1660)
        self.assertEqual(action,'wait')

    def test_expired_or_recovered_qr_is_never_sent(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);state=root/'state.json';state.write_text(json.dumps({'episode':'one','stage':'healthy'}))
            record={'accountId':'a','clientId':'one','status':'pending','createdAt':1000,'expiresAt':1200,
                    'loginGuard':{'statePath':str(state),'episode':'one'},'text':'scan'}
            config={'accountId':'a'}
            with patch.object(notices,'control_sender') as sender:
                result=notices._deliver(record,root/'outbox.json',config,1100)
                self.assertEqual(result['status'],'expired');sender.assert_not_called()

    def test_current_qr_uses_image_sender(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);sender=Mock();sender.revision.return_value='r';sender.send_image.return_value={'accepted':True}
            config={'accountId':'a','outboxDirectory':str(root)}
            with patch.object(notices,'control_sender',return_value=sender):
                result=notices._queue('', 'qr-one',config,metadata={'attachmentPath':'/login.png'})
            self.assertEqual(result['status'],'accepted');sender.send.assert_not_called();sender.send_image.assert_called_once_with('/login.png','qr-one')

    def test_stale_ordinary_alerts_are_expired_without_retry(self):
        with tempfile.TemporaryDirectory() as directory,patch.object(notices,'control_sender') as sender:
            record={'accountId':'a','clientId':'old','status':'waiting_context','createdAt':1,'text':'old'}
            result=notices._deliver(record,Path(directory)/'old.json',{'accountId':'a'},3000)
            self.assertEqual(result['status'],'expired');sender.assert_not_called()

if __name__=='__main__':unittest.main()
