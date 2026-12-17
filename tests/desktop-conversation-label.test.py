"""Offline group-title OCR fixtures; no WeChat, model or production config."""
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'desktop'))
spec = importlib.util.spec_from_file_location('label_driver', ROOT / 'desktop/database_operator.py')
driver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver)


class ConversationLabelTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.config = Path(folder.name) / 'bridge.json'
        self.target = {'kind': 'group', 'username': 'target@chatroom',
                       'uiLabel': 'DemoRoom（原Tool）学习交流'}
        self.contacts(self.target)
        config = patch.object(driver, 'BRIDGE_CONFIG', self.config)
        config.start()
        self.addCleanup(config.stop)

    def contacts(self, *contacts):
        self.config.write_text(json.dumps({'contacts': contacts}, ensure_ascii=False))

    def test_visual_forms_need_a_single_registered_owner_across_all_conversation_kinds(self):
        target = {'kind':'private','username':'a','uiLabel':'小鱼🍉·日记'}
        for label, actual in [('小鱼🍉·日记','小鱼·日记'), ('Café👩🏽‍💻','Cafe\u0301'),
                              ('蓝色（海洋）❤️','蓝色(海洋)'), ('初夏\u200b🌿','初夏')]:
            route = {**target, 'uiLabel':label}
            self.contacts(route)
            self.assertTrue(driver.conversation_label_matches(actual, route))
            for kind in ('group','private'):
                other = {'kind':kind,'username':'b','uiLabel':actual}
                self.contacts(route, other)
                for owner in (route,other):
                    self.assertFalse(driver.conversation_label_matches(actual, owner))

    def test_visual_collision_stops_before_looking_at_the_window(self):
        target={'kind':'private','username':'a','uiLabel':'春天🌸·花开'}
        self.contacts(target,{**target,'username':'b','uiLabel':'春天·花开'})
        with patch.object(driver,'inspected_view') as view:
            with self.assertRaisesRegex(RuntimeError,'ambiguous'):
                driver.ensure_owner(None,target,'lease')
            view.assert_not_called()

    def test_ambiguous_or_unreadable_variants_never_qualify(self):
        target = {'kind':'private','username':'a','uiLabel':'春天🌸·花开'}
        self.contacts(target)
        for text in ('春天🌿·花开', '春天花开', '春天·花开(2)', '春天…', '春天·花开店','春天·花开🌸',''):
            self.assertFalse(driver.conversation_label_matches(text,target))
        self.assertTrue(driver.conversation_label_matches('春天…',target,search=True))
        self.contacts(target, {**target,'username':'b','uiLabel':'春天来了'})
        self.assertFalse(driver.conversation_label_matches('春天…',target,search=True))
        self.contacts()
        self.assertFalse(driver.conversation_label_matches('春天·花开',target))
        for label,observed in [('🍎', ''),('甲🌈','甲'), ('甲é','甲e')]:
            route={**target,'uiLabel':label}
            self.contacts(route)
            self.assertFalse(driver.conversation_label_matches(observed,route))

    @staticmethod
    def box(text,x,y,width=60,score=.99):
        return {'text':text,'score':score,'box':[[x,y],[x+width,y],[x+width,y+18],[x,y+18]]}

    def test_join_same_row_only_and_stop_before_exposed_chat_list(self):
        target={'kind':'private','username':'a','uiLabel':'小鱼🍉·日记'}
        self.contacts(target)
        b=self.box
        heading=b('Contacts',25,3)
        start=b('小鱼',69,48,30)
        end=b('·日记',115,47)
        more=[b('小鱼·日记',57,144),b('09:41',200,148)]
        self.assertEqual(driver.local_search_matches([end,start,heading,*more],target),[start])
        self.assertFalse(driver.local_search_matches([heading,*more],target))
        for other in (b('·日记',115,60), b('·日记',115,48,score=.79), b('·日记',200,48)):
            self.assertFalse(driver.local_search_matches([heading,start,other],target))
        self.assertFalse(driver.local_search_matches([heading,b('Chat History',20,30),start,end],target))

    def test_private_alias_searches_original_and_rechecks_full_header(self):
        target={'kind':'private','username':'a','uiLabel':'小鱼🍉·日记'}
        self.contacts(target)
        b=self.box
        title=[b('·日记',64,17),b('小鱼',15,18,30),b('++',539,22,17,.53)]
        local=[b('联系人',25,3),b('小鱼·日记',70,48)]
        for final in (title,[b('小鱼·日记乙',15,18)],[b('小鱼…',15,18)]):
            reader=Mock()
            reader.call.side_effect=[{'items':i} for i in [title, local, final]]
            with patch.object(driver,'window_geometry',return_value={'X':0,'Y':0,'WIDTH':1024,'HEIGHT':768}), \
                 patch.object(driver,'capture_screen',return_value=('fixture.png',100)), \
                 patch.object(driver,'control_sequence') as paste, \
                 patch.object(driver,'control',return_value={'clicked':True}):
                if final is title:
                    self.assertTrue(driver.ensure_owner(reader,target,'lease')['ownerVisible'])
                else:
                    with self.assertRaisesRegex(RuntimeError,'title did not match'):
                        driver.ensure_owner(reader,target,'lease')
                self.assertEqual(paste.call_args.args[1][2]['text'],target['uiLabel'])

    def test_two_genuine_local_hits_never_delegate_the_choice(self):
        target={'kind':'private','username':'a','uiLabel':'小鱼🍉·日记'}
        self.contacts(target)
        b=self.box
        reader=Mock()
        reader.call.return_value={'items':[b('联系人',25,3),b('小鱼·日记',70,48),b('小鱼·日记',70,104)]}
        with patch.object(driver,'view',return_value={'geometry':{'X':0,'Y':0,'HEIGHT':768},'ownerVisible':False}), \
             patch.object(driver,'control_sequence'),patch.object(driver,'control') as click, \
             patch.object(driver,'ask_recovery') as recovery:
            with self.assertRaisesRegex(RuntimeError,'ambiguous'):
                driver.ensure_owner(reader,target,'lease')
            click.assert_not_called()
            recovery.assert_not_called()

    def test_group_parentheses_variants_and_member_counts(self):
        for expected in ('DemoRoom（原Tool）学习交流', 'DemoRoom(原Tool)学习交流'):
            target = {**self.target, 'uiLabel': expected}
            self.contacts(target)
            for actual in ('DemoRoom(原Tool)学习交流', 'DemoRoom（原Tool）学习交流',
                           'DemoRoom（原Tool)学习交流', 'DemoRoom(原Tool）学习交流'):
                for suffix in ('', '(128)', '（128）'):
                    with self.subTest(expected=expected, actual=actual, suffix=suffix):
                        self.assertTrue(driver.conversation_label_matches(actual + suffix, target))

    def test_parentheses_contents_and_other_characters_remain_significant(self):
        for actual in ('DemoRoom原Tool学习交流', 'DemoRoom(其他名字)学习交流',
                       'DemoRoom[原Tool]学习交流', 'demoroom(原Tool)学习交流',
                       'ＤemoRoom(原Tool)学习交流', 'DemoRoom(原Tool)学习交流二群'):
            with self.subTest(actual=actual):
                self.assertFalse(driver.conversation_label_matches(actual, self.target))

    def test_alias_requires_a_known_group_identity(self):
        observed = 'DemoRoom(原Tool)学习交流'
        for target in ({**self.target, 'kind': 'private'},
                       {key: value for key, value in self.target.items() if key != 'username'}):
            with self.subTest(target=target):
                self.assertFalse(driver.conversation_label_matches(observed, target))
        self.contacts()
        self.assertFalse(driver.conversation_label_matches(observed, self.target))
        self.contacts({**self.target, 'username': 'other@chatroom'})
        self.assertFalse(driver.conversation_label_matches(observed, self.target))

    def test_parentheses_alias_rejects_colliding_group_identities(self):
        observed = 'DemoRoom(原Tool)学习交流'
        for other_label in (observed, 'DemoRoom（原Tool）学习交流',
                            'DemoRoom🌸(原Tool)学习交流'):
            self.contacts(self.target, {**self.target, 'username': 'other@chatroom', 'uiLabel': other_label})
            with self.subTest(other_label=other_label):
                self.assertFalse(driver.conversation_label_matches(observed, self.target))

    def test_exact_labels_keep_existing_behavior(self):
        self.contacts()
        self.assertTrue(driver.conversation_label_matches(self.target['uiLabel'] + '（128）', self.target))
        self.assertTrue(driver.conversation_label_matches('好友（昵称）', {'uiLabel': '好友（昵称）'}))
        self.assertFalse(driver.conversation_label_matches('好友(昵称)', {'uiLabel': '好友（昵称）'}))

    def test_truncated_search_alias_requires_one_room_and_full_header(self):
        observed = 'DemoRoom(原Tool)…'
        self.assertTrue(driver.conversation_label_matches(observed, self.target, search=True))
        self.assertFalse(driver.conversation_label_matches(observed, self.target))
        self.contacts(self.target, {**self.target, 'username': 'other@chatroom',
                                   'uiLabel': 'DemoRoom（原Tool）学习交流二群'})
        self.assertFalse(driver.conversation_label_matches(observed, self.target, search=True))

    def test_search_alias_stays_in_local_group_section_and_score_threshold(self):
        def item(text, y, score=.99):
            return {'text': text, 'score': score, 'box': [[20,y],[270,y],[270,y+20],[20,y+20]]}
        observed = 'DemoRoom(原Tool)学习交流'
        local = item(observed, 90)
        items = [item('搜索网络结果', 0), item(observed, 30), item('群聊', 60),
                 local, item(observed, 120, .79), item('小程序', 160), item(observed, 190)]
        self.assertEqual(driver.local_search_matches(items, self.target), [local])

    def test_verified_header_alias_avoids_search_and_model_recovery(self):
        reader = Mock()
        reader.call.return_value = {'items': [{'text': 'DemoRoom(原Tool)学习交流(128)',
            'score': .99, 'box': [[0,0],[350,0],[350,25],[0,25]]}]}
        with patch.object(driver, 'window_geometry', return_value={'X':0,'Y':0,'WIDTH':880,'HEIGHT':640}), \
             patch.object(driver, 'capture_screen', return_value=('fixture.png', 100)), \
             patch.object(driver, 'control_sequence') as controls, \
             patch.object(driver, 'control') as control, \
             patch.object(driver, 'model_view') as model:
            current = driver.ensure_owner(reader, self.target, 'fixture-lease')
        self.assertTrue(current['ownerVisible'])
        controls.assert_not_called()
        control.assert_not_called()
        model.assert_not_called()
        reader.call.assert_called_once()


if __name__ == '__main__':
    unittest.main()
