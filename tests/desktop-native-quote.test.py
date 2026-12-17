"""Synthetic desktop events only. Never operate WeChat."""
import os
import sys
import time
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch,Mock

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'desktop'))
import native_quote as nq
import database_operator as op


class Picker(unittest.TestCase):
    def test_quote_needs_one_incoming_bubble(self):
        g=dict(X=0)
        hit=('明天出去玩吗',380,485,390)
        self.assertEqual(nq.bubble([hit],'明天 出去玩吗',g),(432,390))
        for rows in [[],[hit,hit],[('明天出去玩吗',500,600,300)],[('明天出去玩吗呀',380,480,200)]]:
            with self.assertRaises(RuntimeError):nq.bubble(rows,'明天出去玩吗',g)

    def test_native_menu_and_preview(self):
        rows=[('Reminder',572,632,640),('Quote',572,614,673),('Pin',549,590,706)]
        self.assertEqual(nq.menu_point(rows),(593,673))
        with self.assertRaises(RuntimeError):nq.menu_point(rows[1:])
        g=dict(X=0,Y=0,WIDTH=880,HEIGHT=640)
        with patch.object(nq,'labels',return_value=[('名字:明天出去',333,510,553),('玩吗',332,360,573)]):
            nq.preview(None,g,{'text':'明天出去玩吗','names':['名字✨']})
            with self.assertRaises(RuntimeError):nq.preview(None,g,{'text':'明天出去玩吗','names':['其他人']})
            with self.assertRaises(RuntimeError):nq.preview(None,g,{'text':'明天出去玩吗呀'})

    def test_only_approved_group_speech(self):
        d=dict(mention={'username':'a'},kind='text',peerId='room',text='Hi',profile='companion',context='desktop:1')
        with patch.dict(os.environ,WCB_NATIVE_QUOTE_PEERS='room'):
            self.assertTrue(nq.eligible(d,{'kind':'group'}))
            self.assertFalse(nq.eligible(d,{'kind':'private'}))
            for changes in [dict(mention=None),dict(text=''),dict(kind='image'),dict(peerId='other'),
                            dict(context='processor'),dict(profile='control'),dict(nativeQuote={'actorId':'a'})]:
                self.assertFalse(nq.eligible({**d,**changes},{'kind':'group'}))

    def test_all_groups_includes_new_rooms_but_not_proactive_or_private_messages(self):
        d=dict(mention={'username':'a'},peerId='new-room',kind='text',text='Hi',
               profile='companion',context='desktop:6')
        with patch.dict(os.environ,WCB_NATIVE_QUOTE_PEERS='*'):
            self.assertTrue(nq.eligible(d,{'kind':'group'}))
            self.assertFalse(nq.eligible(d,{'kind':'private'}))
            for changes in [dict(profile='control'),dict(mention=None),dict(context='welcome'),
                            dict(text=''),dict(kind='image'),dict(processorCommand={'causeEventIds':[]})]:
                self.assertFalse(nq.eligible({**d,**changes},{'kind':'group'}))
        with patch.dict(os.environ,WCB_NATIVE_QUOTE_PEERS=''):
            self.assertFalse(nq.eligible(d,{'kind':'group'}))

    def test_deadline_never_clicks(self):
        q=nq.QuoteAttempt(dict(leaseId='l',leaseUntil=time.time()*1000+1000))
        with patch.object(nq,'checked_click') as click,self.assertRaises(RuntimeError):
            q.select(None,{},None)
        click.assert_not_called()


class Delivery(unittest.TestCase):
    def setUp(self):
        stack=ExitStack();self.addCleanup(stack.close)
        stack.enter_context(patch.dict(os.environ,WCB_NATIVE_QUOTE_PEERS='room'))
        self.d=dict(id='d',leaseId='l',leaseUntil=time.time()*1000+60000,kind='text',
                    peerId='room',profile='companion',text='answer',context='desktop:1',
                    mention=dict(username='alice',name='✨'))
        self.settings=dict(kind='group',username='g',uiLabel='group')
        self.screen=dict(ownerVisible=True,sendButtons=[(832,609)],geometry=dict(X=0,Y=0,WIDTH=880,HEIGHT=640))
        self.events=[]
        def fake(name,**kw):
            return stack.enter_context(patch.object(op,name,**kw))
        fake('ensure_owner',return_value=self.screen)
        fake('view',return_value=self.screen)
        fake('inspected_view',return_value=self.screen)
        fake('compose_is_empty',return_value=True)
        fake('record_prepared')
        fake('record_done')
        self.record=fake('record_attempted',side_effect=lambda d:self.events.append('attempt'))
        self.picker=fake('select_mention',side_effect=nq.MentionUnavailable('no native chip'))
        self.clear=stack.enter_context(patch.object(op.OwnedDraft,'clear',return_value=True))
        self.select=stack.enter_context(patch.object(nq.QuoteAttempt,'select',autospec=True,
            side_effect=lambda q,r,g,s:(setattr(q,'source',s),setattr(q,'opened',True))))
        self.preview=stack.enter_context(patch.object(nq.QuoteAttempt,'verify'))
        self.dismiss=stack.enter_context(patch.object(nq.QuoteAttempt,'dismiss'))
        self.send=stack.enter_context(patch.object(nq,'checked_click',side_effect=lambda *a:self.events.append('send')))
        self.confirm=fake('confirm_delivery',return_value={})
        self.control=fake('control',return_value={'text':'answer'})
        self.bridge=fake('bridge_call',side_effect=self.reply)
        self.reader=Mock()
        def read(method,args):
            if method=='prepare':return {'mention':self.d['mention']}
            if method=='prepare-quote':return {'verification':{'nativeQuote':args['source']}}
            if method=='green':return {'enabled':True}
            raise AssertionError(method)
        self.reader.call.side_effect=read

    def reply(self,method,args):
        self.events.append(method)
        if method=='begin-native-quote':return {'actorId':'alice','roomId':'g','serverId':'123'}
        if method=='receipt':self.events.append(args['status'])
        return {}

    def run_delivery(self):
        return op._deliver(self.reader,self.settings,self.d)

    def test_normal_mention_never_prepares_quote(self):
        self.picker.side_effect=None
        self.control.return_value={'text':'@✨\u2005answer'}
        self.assertTrue(self.run_delivery())
        self.bridge.assert_not_called();self.select.assert_not_called()
        self.assertEqual([c.args[0] for c in self.reader.call.call_args_list],['prepare','green'])
        self.assertEqual([c.args[0] for c in self.control.call_args_list],['append_composer','click'])

    def test_known_wrong_chip_after_paste_switches_before_send(self):
        self.settings['members']=[dict(name='Bob',username='bob')]
        self.picker.side_effect=None
        self.control.side_effect=[{'text':'@Bob\u2005answer'},{},{'text':'answer'}]
        self.assertTrue(self.run_delivery())
        self.clear.assert_called_once()
        self.assertEqual(self.events,['begin-native-quote','attempt','send'])

    def test_one_click_for_quote(self):
        self.assertTrue(self.run_delivery())
        self.assertEqual(self.events,['begin-native-quote','attempt','send'])
        self.confirm.assert_called_once()
        self.assertEqual(self.d['text'],'answer')
        self.assertEqual(self.d['mention']['username'],'alice')

    def test_changed_preview_cannot_send(self):
        self.preview.side_effect=RuntimeError('changed')
        self.assertFalse(self.run_delivery())
        self.dismiss.assert_called_once();self.send.assert_not_called()
        self.assertIn('rejected',self.events)
        self.picker.assert_called_once()

    def test_foreign_draft_never_overwritten(self):
        self.clear.return_value=False
        self.assertFalse(self.run_delivery())
        self.select.assert_not_called();self.send.assert_not_called();self.control.assert_not_called()

    def test_timeout_after_click_never_repeats_or_switches_back(self):
        self.confirm.side_effect=op.ReceiptUnmatched('unknown')
        with self.assertRaises(op.UncertainDelivery):self.run_delivery()
        self.assertEqual(self.events.count('attempt'),1)
        self.assertEqual(self.events.count('send'),1)
        self.assertIn('uncertain',self.events)
        self.picker.assert_called_once();self.select.assert_called_once();self.dismiss.assert_not_called()

    def test_uncertain_mention_never_triggers_quote(self):
        self.picker.side_effect=None
        self.control.return_value={'text':'@✨\u2005answer'}
        self.confirm.side_effect=op.ReceiptUnmatched('unknown')
        with patch.object(op,'review_failure',return_value=self.screen),self.assertRaises(op.UncertainDelivery):
            self.run_delivery()
        self.assertNotIn('begin-native-quote',self.events)
        self.select.assert_not_called();self.record.assert_called_once()


if __name__=='__main__':unittest.main()
