"""Check user-visible progress independently of the desktop chat worker."""

from datetime import datetime
import json
from pathlib import Path
import time


CONFIRM_SECONDS = 180
OFFLINE_CONFIRM_SECONDS = 60
COOLDOWN_SECONDS = 6 * 60 * 60


def read_object(path):
    try:
        value = json.loads(path.read_text())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def seconds(value):
    if type(value) in (int, float):
        return value / 1000 if value > 10_000_000_000 else value
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value).timestamp()
        except ValueError:
            pass
    return 0


def desktop_paused(root):
    pause = read_object(root / 'administration/full-pause-current.json')
    manual = read_object(root / 'manual-control.json')
    return seconds(pause.get('requestedAt')) > seconds(pause.get('resumedAt')) or bool(manual.get('active'))


def desktop_offline_issue(root, now):
    if desktop_paused(root):
        return None
    login = read_object(root / 'database-state/login-recovery.json')
    if -30 <= now - seconds(login.get('updatedAt')) < 180:
        if login.get('stage') == 'healthy':
            return None
        if login.get('stage') in ('login', 'launching', 'qr', 'phone', 'unavailable'):
            return '阮阮微信已掉线，当前无法自动收发消息。请方便时检查微信登录状态。'
    health = read_object(root / 'transport-health.json')
    if health.get('blockKind') == 'logout':
        return '阮阮微信已掉线，当前无法自动收发消息。请方便时检查微信登录状态。'
    return None


def desktop_issue(root, now):
    if desktop_paused(root) or desktop_offline_issue(root, now):
        return None
    health = read_object(root / 'transport-health.json')
    if health.get('blockKind') in ('security', 'logout'):
        return None  # Dedicated account/offline notices own those incidents.
    if now - seconds(health.get('updatedAt')) > 90:
        return '阮阮收发状态超过 90 秒未更新。'
    if health.get('sendBlocked') and health.get('phase') == 'running':
        return '阮阮仍在收消息，发送通道持续阻塞。请核对待确认回执。'
    if not health.get('receiveEnabled') or now - seconds(health.get('lastPollAt')) > 90:
        return '阮阮的微信收件轮询持续异常。'
    return None


def check_queues(desktop, config, save, enqueue, now=None):
    now = time.time() if now is None else now
    path = desktop / 'database-state/wechat-service-watchdog.json'
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    state = read_object(path)
    issues = {
        'ruanruan': desktop_issue(desktop, now),
        'ruanruan-offline': desktop_offline_issue(desktop, now),
    }
    for key, reason in issues.items():
        entry = state.get(key)
        if not isinstance(entry, dict):
            entry = state[key] = {}
        if reason is None:
            if 'episode' in entry:
                for field in ('episode', 'since', 'reason', 'notified'):
                    entry.pop(field, None)
                save(path, state)
            continue
        if entry.get('reason') != reason:
            entry.update(episode=str(int(now * 1000)), since=now, reason=reason, notified=False)
            save(path, state)
        last_notice = entry.get('lastNoticeAt')
        since = entry['since']
        offline = key == 'ruanruan-offline'
        confirm = OFFLINE_CONFIRM_SECONDS if offline else CONFIRM_SECONDS
        if entry.get('notified') or now - since < confirm or (not offline and last_notice and since - last_notice < COOLDOWN_SECONDS):
            continue
        episode = entry['episode']
        metadata={'watchGuard': {'path': str(path), 'key': key, 'episode': episode}}
        if offline:
            metadata['retainWhileActive'] = True
        enqueue(('【阮阮微信掉线】\n' if offline else '【微信服务异常】\n') + reason,
                f'wechat-service-{key}-{episode}', config, attempt=False, metadata=metadata)
        entry.update(notified=True, lastNoticeAt=now)
        save(path, state)
    return [key for key, reason in issues.items() if reason is not None]
