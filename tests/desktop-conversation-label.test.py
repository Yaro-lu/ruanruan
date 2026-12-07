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
