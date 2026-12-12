"""Offline outage-notification regressions; no WeChat, GUI or network calls."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
import security_notify as notices
from queue_watchdog import check_queues, desktop_offline_issue


class OfflineMonitorTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.desktop = self.root / 'desktop'
        self.outbox = self.root / 'outbox'
        self.desktop.mkdir()
        self.config = {'accountId': 'owner', 'watchDesktop': True,
                       'outboxDirectory': str(self.outbox)}

    def save(self, relative, data):
        path = self.desktop / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data))

    def health(self, now, offline=True):
        self.save('transport-health.json', {
            'phase': 'paused' if offline else 'running', 'updatedAt': now * 1000,
            'lastPollAt': now * 1000, 'receiveEnabled': not offline,
            'sendBlocked': offline, 'blockKind': 'logout' if offline else None,
        })

    def check(self, now, offline=True):
        self.health(now, offline)
        with patch.object(notices.time, 'time', return_value=now):
            return check_queues(self.desktop, self.config, notices._save, notices._queue, now)

    def records(self):
        return [json.loads(p.read_text()) for p in self.outbox.glob('*.json')
                if p.name != 'summary.json']

    def test_retry_timer_requires_explicit_opt_in_and_drops_disabled_outage(self):
        settings = self.desktop / 'database.json'
        disabled = {k: v for k, v in self.config.items() if k != 'watchDesktop'}
        self.health(1000)
        with patch.object(notices, 'control_sender') as sender:
            notices.retry_from_settings(settings, disabled)
            self.assertFalse((self.desktop / 'database-state/wechat-service-watchdog.json').exists())
            self.check(1000)
            self.check(1060)
            self.assertEqual(notices.retry_from_settings(settings, disabled), {'expired': 1})
            sender.assert_not_called()

    def test_retry_timer_checks_for_recovery_before_draining_the_outbox(self):
        settings = self.desktop / 'database.json'
        self.check(1000)
        self.check(1060)
        self.health(1070, offline=False)
        with patch.object(notices.time, 'time', return_value=1070), patch.object(notices, 'control_sender') as sender:
            self.assertEqual(notices.retry_from_settings(settings, self.config), {'expired': 1})
            sender.assert_not_called()

    def test_confirms_once_then_survives_restart_and_login_stage_changes(self):
        self.assertEqual(self.check(1000), ['ruanruan-offline'])
        self.check(1059)
        self.assertEqual(self.records(), [])
        self.check(1060)
        self.assertEqual(len(self.records()), 1)
        self.save('database-state/login-recovery.json', {'stage': 'phone', 'updatedAt': 1070})
        self.check(1070)
        self.save('database-state/login-recovery.json', {'stage': 'qr', 'updatedAt': 1100})
        self.check(1100)
        records = self.records()
        self.assertEqual(len(records), 1)
        self.assertTrue(records[0]['retainWhileActive'])
        self.assertIn('微信已掉线', records[0]['text'])
        self.assertNotIn('attachmentPath', records[0])

    def test_reconnected_then_new_outage_is_not_silenced_by_six_hour_cooldown(self):
        self.check(1000)
        self.check(1060)
        self.assertEqual(self.check(1070, offline=False), [])
        self.check(1080)
        self.check(1140)
        self.assertEqual(len(self.records()), 2)
        self.assertNotEqual(self.records()[0]['clientId'], self.records()[1]['clientId'])

    def test_manual_takeover_or_full_pause_does_not_create_outage(self):
        self.save('manual-control.json', {'active': True})
        self.assertEqual(self.check(1000), [])
        self.assertEqual(self.check(1200), [])
        self.save('manual-control.json', {'active': False})
        self.save('administration/full-pause-current.json', {'requestedAt': 1300, 'resumedAt': 0})
        self.assertEqual(self.check(1400), [])
        self.assertEqual(self.records(), [])

    def test_current_login_screen_is_detected_without_health_and_no_generic_duplicate(self):
        self.save('database-state/login-recovery.json', {'stage': 'qr', 'updatedAt': 1000})
        self.assertIsNotNone(desktop_offline_issue(self.desktop, 1000))
        self.assertEqual(check_queues(self.desktop, self.config, notices._save, notices._queue, 1000),
                         ['ruanruan-offline'])
        self.save('database-state/login-recovery.json', {'stage': 'healthy', 'updatedAt': 1010})
        self.assertIsNone(desktop_offline_issue(self.desktop, 1010))

    def test_stale_login_screen_does_not_override_running_health(self):
        self.health(2000, offline=False)
        self.save('database-state/login-recovery.json', {'stage': 'qr', 'updatedAt': 1000})
        self.assertIsNone(desktop_offline_issue(self.desktop, 2000))

    def test_current_verified_login_supersedes_old_logout_health(self):
        self.health(1000)
        self.save('database-state/login-recovery.json', {'stage': 'healthy', 'updatedAt': 1100})
        self.assertIsNone(desktop_offline_issue(self.desktop, 1100))

    def test_pending_outage_survives_context_expiry_until_context_recovers(self):
        class Rejected(Exception):
            uncertain = False
            wait_for_context = True
        self.check(1000)
        self.check(1060)
        sender = Mock()
        sender.revision.return_value = 'old'
        sender.send.side_effect = Rejected('context expired')
        with patch.object(notices, 'control_sender', return_value=sender), \
             patch.object(notices.time, 'time', return_value=1100):
            self.assertEqual(notices.retry_notifications(self.config), {'waiting_context': 1})
        with patch.object(notices, 'control_sender', return_value=sender), \
             patch.object(notices.time, 'time', return_value=5000):
            self.assertEqual(notices.retry_notifications(self.config), {'waiting_context': 1})
            self.assertEqual(sender.send.call_count, 1)
            sender.revision.return_value = 'new'
            sender.send.side_effect = None
            sender.send.return_value = {'accepted': True}
            self.assertEqual(notices.retry_notifications(self.config), {'accepted': 1})
            notices.retry_notifications(self.config)
        self.assertEqual(sender.send.call_count, 2)

    def test_pending_outage_expires_on_recovery_before_sender_is_called(self):
        self.check(1000)
        self.check(1060)
        self.check(1070, offline=False)
        with patch.object(notices, 'control_sender') as sender:
            self.assertEqual(notices.retry_notifications(self.config), {'expired': 1})
        sender.assert_not_called()

    def test_uncertain_delivery_is_not_replayed_after_context_changes(self):
        self.check(1000)
        self.check(1060)
        sender = Mock()
        sender.revision.return_value = 'old'
        sender.send.side_effect = TimeoutError()
        with patch.object(notices, 'control_sender', return_value=sender):
            self.assertEqual(notices.retry_notifications(self.config), {'uncertain': 1})
            sender.revision.return_value = 'new'
            notices.retry_notifications(self.config)
        self.assertEqual(sender.send.call_count, 1)

    def test_login_image_keeps_its_time_limit_even_with_incident_retention_flag(self):
        self.check(1000)
        self.check(1060)
        record = self.records()[0]
        record.update(attachmentPath='/stale-qr.png', createdAt=1000, expiresAt=1180)
        with patch.object(notices, 'control_sender') as sender:
            result = notices._deliver(record, self.outbox / 'image.json', self.config, 1200)
        self.assertEqual(result['status'], 'expired')
        sender.assert_not_called()

    def test_retention_requires_a_valid_active_incident_and_bound_account(self):
        self.check(1000)
        self.check(1060)
        original = self.records()[0]
        record = dict(original)
        with patch.object(notices, 'control_sender') as sender:
            changed = notices._deliver(record, self.outbox / 'changed.json',
                                       {**self.config, 'accountId': 'someone-else'}, 5000)
        self.assertEqual(changed['status'], 'blocked')
        sender.assert_not_called()
        record = dict(original)
        self.save('database-state/wechat-service-watchdog.json', [])
        with patch.object(notices, 'control_sender') as sender:
            invalid = notices._deliver(record, self.outbox / 'invalid.json', self.config, 5000)
        self.assertEqual(invalid['status'], 'expired')
        sender.assert_not_called()


if __name__ == '__main__':
    unittest.main()
