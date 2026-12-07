"""Record host-verified repairs without publishing incident or chat content."""
from datetime import datetime
import fcntl
import hashlib
import os
from pathlib import Path
import re
import tempfile

SECTION = '## 未发布\n'
STAGES = {'conversation': '群会话定位', 'mention': '原生提及定位',
          'inspect': '界面检查', 'receipt': '发送回执核对'}


def record_repair_update(value):
    validation = value.get('validation') or {}
    deployment = value.get('deployment') or {}
    workspace = value.get('workspace') or {}
    if value.get('status') != 'completed' or validation.get('ok') is not True or deployment.get('status') != 'applied':
        return {'status': 'skipped', 'reason': 'not_deployed'}
    changed = validation.get('changed') or []
    if not changed or set(changed) != set(deployment.get('changed') or []):
        return {'status': 'skipped', 'reason': 'missing_verified_changes'}
    # Only source paths validated by the host enter this public document.
    # Model summaries, errors, nicknames, screenshots and absolute paths stay private.
    safe = sorted({name for name in changed if isinstance(name, str)
                   and re.fullmatch(r'(?:(?:src|desktop|tests|personas|docs)/[A-Za-z0-9_./-]+|README(?:\.en)?\.md|CHANGELOG\.md)', name)
                   and '..' not in Path(name).parts and not any(part.startswith('.') for part in Path(name).parts)})
    if not safe or not workspace.get('production') or not workspace.get('data') or not value.get('id'):
        return {'status': 'skipped', 'reason': 'missing_verified_paths'}
    project = Path(workspace['production'])
    data = Path(workspace['data'])
    if not project.is_absolute() or not data.is_absolute():
        return {'status': 'skipped', 'reason': 'invalid_workspace'}
    folder = project / 'docs'
    target = folder / 'UPDATES.md'
    if folder.is_symlink() or target.is_symlink():
        raise ValueError('Update notes must remain inside the source project')
    folder.mkdir(parents=True, exist_ok=True)
    lock_path = data / 'auto-repair/update-notes.lock'
    lock_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    marker = '<!-- repair-note:' + hashlib.sha256(str(value['id']).encode()).hexdigest()[:24] + ' -->'
    day = datetime.fromtimestamp(value.get('finishedAt', 0)).astimezone().date().isoformat()
    stage = STAGES.get((value.get('evidence') or {}).get('stage'), '代码修复')
    paths = '、'.join('`' + name + '`' for name in safe[:8])
    if len(safe) > 8:
        paths += '等 ' + str(len(safe)) + ' 个文件'
    count = len(validation.get('tests') or [])
    entry = f'- {day} · 自动修复：{stage}。涉及 {paths}；隔离验证覆盖 {count} 个测试文件，部署已完成。 {marker}\n'
    with lock_path.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        text = target.read_text() if target.exists() else '# 更新说明\n\n' + SECTION + '\n'
        if marker in text:
            return {'status': 'exists', 'path': 'docs/UPDATES.md'}
        if SECTION not in text:
            heading, separator, rest = text.partition('\n')
            text = heading + separator + '\n' + SECTION + '\n' + rest
        text = text.replace(SECTION, SECTION + '\n' + entry, 1)
        mode = target.stat().st_mode & 0o777 if target.exists() else 0o644
        fd, name = tempfile.mkstemp(dir=folder, prefix='.updates-', suffix='.tmp')
        try:
            with os.fdopen(fd, 'w') as stream:
                stream.write(text)
                stream.flush()
                os.fsync(stream.fileno())
            os.chmod(name, mode)
            os.replace(name, target)
        finally:
            Path(name).unlink(missing_ok=True)
    return {'status': 'recorded', 'path': 'docs/UPDATES.md'}
