"""Offline update journal checks using synthetic host deployment records."""
import copy
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
from update_notes import record_repair_update
import repair_worker as worker
import repair_queue as queue


class UpdateNotesTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.project = self.root / 'project'
        self.project.mkdir()
        self.data = self.root / 'data'
        self.target = self.project / 'docs/UPDATES.md'
        self.value = {'id': '00000000-0000-4000-8000-000000000001', 'status': 'completed', 'finishedAt': 1796601600,
                      'workspace': {'production': str(self.project), 'data': str(self.data)},
                      'evidence': {'stage': 'conversation', 'text': 'private chat text'},
                      'result': {'summary': 'sk-secret-not-for-publication'},
                      'validation': {'ok': True, 'changed': ['desktop/database_operator.py'], 'tests': ['tests/offline.test.py']},
                      'deployment': {'status': 'applied', 'changed': ['desktop/database_operator.py']}}

    def test_only_validated_and_applied_repairs_are_recorded(self):
        for status in ('failed', 'cancelled', 'queued', 'deploy_pending'):
            self.assertEqual(record_repair_update({**self.value, 'status': status})['status'], 'skipped')
        for key, replacement in [('validation', {'ok': False}), ('deployment', {'status': 'deferred'})]:
            self.assertEqual(record_repair_update({**self.value, key: replacement})['status'], 'skipped')
        self.assertFalse(self.target.exists())

    def test_records_source_paths_without_model_summary_or_chat(self):
        self.assertEqual(record_repair_update(self.value)['status'], 'recorded')
        text = self.target.read_text()
        self.assertIn('群会话定位', text)
        self.assertIn('desktop/database_operator.py', text)
        self.assertIn('1 个测试文件', text)
        self.assertNotIn('private chat text', text)
        self.assertNotIn('sk-secret', text)
        self.assertNotIn(str(self.root), text)

    def test_record_is_idempotent_and_preserves_existing_versions(self):
        self.target.parent.mkdir()
        self.target.write_text('# 更新说明\n\n## 未发布\n\n## V1.2.2\n\n历史条目。\n')
        record_repair_update(self.value)
        first = self.target.read_bytes()
        self.assertEqual(record_repair_update(self.value)['status'], 'exists')
        self.assertEqual(self.target.read_bytes(), first)
        self.assertLess(first.index('自动修复'.encode()), first.index(b'## V1.2.2'))
        self.assertIn('历史条目。', first.decode())

    def test_verified_root_document_updates_are_also_recorded(self):
        value = copy.deepcopy(self.value)
        value['validation']['changed'] = ['README.md']
        value['deployment']['changed'] = ['README.md']
        self.assertEqual(record_repair_update(value)['status'], 'recorded')
        self.assertIn('README.md', self.target.read_text())

    def test_concurrent_repairs_are_not_lost(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(record_repair_update, [{**self.value, 'id': str(n)} for n in range(12)]))
        self.assertEqual(self.target.read_text().count('<!-- repair-note:'), 12)

    def test_unverified_or_private_paths_cannot_enter_notes(self):
        for changed in (['/home/user/private'], ['desktop/../secret'], ['desktop/.env'], ['desktop/x`injection.py']):
            value = copy.deepcopy(self.value)
            value['validation']['changed'] = changed
            value['deployment']['changed'] = changed
            self.assertEqual(record_repair_update(value)['status'], 'skipped')
        value = copy.deepcopy(self.value)
        value['deployment']['changed'] = ['desktop/other.py']
        self.assertEqual(record_repair_update(value)['status'], 'skipped')
        self.assertFalse(self.target.exists())

    def test_symlink_target_is_preserved(self):
        self.target.parent.mkdir()
        other = self.root / 'external.md'
        other.write_text('preserve')
        self.target.symlink_to(other)
        with self.assertRaises(ValueError):
            record_repair_update(self.value)
        self.assertEqual(other.read_text(), 'preserve')

    def test_worker_finish_records_success_and_notes_failure_does_not_undo_deployment(self):
        with patch.object(queue, 'DATA', self.data), patch.object(worker, 'DATA', self.data), \
             patch.object(worker, 'cleanup_workspace'), patch.object(worker, 'notify_repair', return_value={'status': 'disabled'}):
            directory = queue.incident_path(self.value['id']).parent
            directory.mkdir(parents=True)
            queue.write_json(directory / 'incident.json', self.value)
            result = worker.finish(self.value['id'], 'completed', {})
            self.assertEqual(result['updateNotes']['status'], 'recorded')
            self.assertTrue(self.target.exists())
            with patch.object(worker, 'record_repair_update', side_effect=PermissionError):
                result = worker.finish(self.value['id'], 'completed', {})
            self.assertEqual(result['status'], 'completed')
            self.assertEqual(result['deployment']['status'], 'applied')
            self.assertEqual(result['updateNotes'], {'status': 'failed', 'reason': 'PermissionError'})


if __name__ == '__main__':
    unittest.main()
