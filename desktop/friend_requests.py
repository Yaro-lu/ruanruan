#!/usr/bin/env python3
"""On-demand local operator for the Linux Weixin New Friends panel."""
import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import json
import os
import re
import shutil
import subprocess
import sys
import time
import unicodedata
import uuid

from database_operator import (SETTINGS, STATE, PrivateReader, DesktopSecurityError,
                               alert, deployment_held, window_geometry)
from security_notify import detect_notice
from friend_numbers import Numbers
from wechat_gui import (BASE, BRIDGE_CONFIG, CONTAINER, EXCHANGE, OPERATOR_MODE, PROJECT,
                        _click_from_search_snapshot, bridge_call, control, native_window_states,
                        run, ui_session)


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def label(text):
    return ''.join(text.split()).casefold()


def visual(text):
    # OCR can omit emoji. Only for comparing images, never for authorizing a
    # named request or for choosing a delivery route.
    return ''.join(c for c in ''.join(text.split())
                   if unicodedata.category(c) not in ('So', 'Cf', 'Mn', 'Sk'))


@dataclass(frozen=True)
class Word:
    text: str
    x: int
    y: int
    right: int


def words(items):
    return [Word(i['text'].strip(), *(round(sum(p[k] for p in i['box']) / 4) for k in (0, 1)),
                 max(p[0] for p in i['box']))
            for i in items if i.get('score', 0) >= .65 and len(i.get('box', [])) == 4]


def find(page, box, *names):
    x, y, r, b = box
    matches = [t for t in page if x <= t.x <= r and y <= t.y <= b
               and (not names or label(t.text) in names)]
    check(len(matches) == 1, '界面无法唯一识别：' + (names[0] if names else '昵称'))
    return matches[0]


def request_rows(page, retry=None):
    # The 880x640 client displays one status per 70px row. OCR often
    # concatenates the ellipsized nickname and the right-aligned status.
    find(page, (95, 85, 270, 114), 'managecontacts', '通讯录管理', '管理联系人')
    find(page, (85, 136, 225, 164), 'newfriends', '新的朋友')
    footer = find(page, (85, 174, 190, 630), 'contacts', 'vcontacts', '联系人', 'v联系人')
    count = round((footer.y - 188) / 70)
    check(abs(footer.y - 188 - 70 * count) <= 7, '好友申请列表未完整显示')
    rows = {}
    for n in range(count):
        y = 198 + n * 70
        matches = [label(t.text) for t in page if 267 <= t.right <= 302 and abs(t.y-y) <= 9]
        pattern = r'(requestsent|待验证|等待验证|去验证|added|已添加|expired|已过期)$'
        m = re.search(pattern, matches[0]) if len(matches) == 1 else None
        if not m and retry:
            m = re.fullmatch(pattern, retry(y))
        check(m, '出现未识别的好友状态，请核对列表')
        rows[y] = ('added' if m[1] in ('added', '已添加') else
                   'expired' if m[1] in ('expired', '已过期') else 'pending')
    return rows


def detail(page):
    name = find(page, (502, 90, 762, 153)).text
    check(visual(name) and not name.endswith(('...', '…')), '详情昵称不完整')
    source = find(page, (430, 230, 485, 500), 'source', '来源')
    verify = find(page, (560, source.y+42, 620, source.y+90), 'verifynow', '前往验证', '通过验证')
    return name, verify


def confirmation(page, name):
    find(page, (470, 76, 548, 105), 'confirmfriendrequest', '通过朋友验证', '通过好友验证')
    find(page, (355, 122, 440, 149), 'remark', '备注')
    remark = find(page, (360, 160, 659, 202))
    check(visual(remark.text) == visual(name), '确认框与申请人不一致')
    find(page, (355, 314, 440, 343), 'privacy', '朋友权限', '权限')
    find(page, (548, 648, 611, 680), 'cancel', '取消')
    return find(page, (410, 648, 477, 680), 'ok', '确定', '完成')


def is_added(page, y, name, retry=None, alternate=None):
    if request_rows(page, retry).get(y) != 'added':
        return False
    find(page, (420, 195, 559, 249), 'friendprofile', '朋友资料')
    shown = visual(find(page, (502, 91, 760, 123)).text)
    return shown == visual(name) or (alternate is not None and shown == visual(alternate))


def ready():
    check(not OPERATOR_MODE, '好友申请仅允许本机管理入口处理')
    status = bridge_call('status', {})
    check(status['enabled'] and status['ownerBound'] and not status['paused']
          and not status['uiBusy'] and not status['manualControl']['active']
          and not deployment_held(), '微信已暂停、被接管或忙碌')
    config = json.loads(BRIDGE_CONFIG.read_text())
    settings = json.loads(SETTINGS.read_text())
    cursor = STATE / 'cursor.json'
    binding = json.loads(cursor.read_text())['binding']
    health = json.loads((STATE.parent/'transport-health.json').read_text())
    check(health['phase']=='running' and health['receiveEnabled'] and not health['sendBlocked']
          and 0 <= time.time() - health['lastPollAt']/1000 < 45, '收发服务未就绪')
    check(CONTAINER == 'ruanruan-wechat-gui'
          and config['accountWechatId'] == settings['accountWechatId'] == binding['accountWechatId']
          and config['ownerPeerId'] == settings['ownerPeerId']
          and settings['ownerWechatId'] == binding['ownerWechatId']
          and all(config['database'][k] == binding[k] for k in ('accountDirectory','selfUsername','ownerUsername')),
          '未核实当前微信账号和管理者绑定')
    return status


class Desktop:
    def __init__(self, reader):
        self.reader = reader
        self.geometry = window_geometry()
        check(self.geometry == dict(X=0, Y=0, WIDTH=880, HEIGHT=640)
              and run(BASE+['xdotool', 'getdisplaygeometry']).split() == [b'1024', b'768'],
              '微信窗口与已验证的布局不同，停止操作')
        windows = native_window_states()
        check(len(windows) == 1, '微信窗口不唯一')
        self.main, state = windows[0]
        check(state == 'Normal', '微信主窗口不可见')

    def observe(self):
        screen = control('screenshot', {})['screenshot']
        items = self.reader.call('ocr', {'path':'/exchange/desktop.png'})['items']
        notice = detect_notice(items, self.geometry)
        if notice:
            evidence = EXCHANGE / ('friends-alert-' + uuid.uuid4().hex + '.png')
            shutil.copyfile(screen, evidence)
            raise DesktopSecurityError(notice['reason'], notice['kind'], str(evidence))
        return words(items)

    def click(self, x, y, region, dialog=False):
        ready()
        bridge_call('ui-access', {})
        if not dialog:
            check(run(BASE+['xdotool','getwindowfocus']).decode().strip() == self.main,
                  '微信主窗口已失去焦点')
        check(_click_from_search_snapshot(x, y, region)['clicked'], '点击前页面已变化，已停止')
        time.sleep(.22)

    def read_status(self, y):
        for x in (250, 220):
            lines = self.reader.call('ocr', {'path':'/exchange/desktop.png',
                                     'rect':[x, y-18, 300-x, 36]})['items']
            if len(lines) == 1 and lines[0]['score'] >= .85:
                text = label(lines[0]['text'])
                if text in ('added','expired','requestsent','已添加','已过期','待验证','等待验证','去验证'):
                    return text
        return ''

    def open_list(self):
        page = self.observe()
        check(not any(label(t.text) in ('confirmfriendrequest', '通过朋友验证', '通过好友验证')
                      for t in page), '已有待确认窗口，请先核对')
        find(page, (80, 40, 211, 75), 'search', 'qsearch', '搜索', 'q搜索')
        if not any(label(t.text) in ('managecontacts', '通讯录管理','管理联系人') and t.x < 290 and t.y < 116 for t in page):
            self.click(30, 162, [0, 32, 300, 155])
            page = self.observe()
        rows = request_rows(page, self.read_status)
        if rows:
            return rows
        self.click(132, 151, [65, 80, 233, 132])
        return request_rows(self.observe(), self.read_status)

    def select(self, y, rows):
        self.click(117, y+7, [62, 125, 236, 510])
        page = self.observe()
        check(request_rows(page, self.read_status) == rows and self.green(155, y+8), '申请列表或选中行变化')
        return detail(page)

    def green(self, x, y):
        return self.reader.call('green', {'path':'/exchange/desktop.png','point':[x,y]})['enabled']

    def confirm(self, button, name, rows, y, expected):
        check(not any(visual(c['uiLabel']) == visual(name) for c in ready()['contacts']),
              '已有同名联系人，请人工核对')
        self.click(button.x, button.y, [62, 120, 812, 510])
        page = self.observe()
        ok = confirmation(page, name)
        check(request_rows(page, self.read_status) == rows and self.green(155, y+8) and self.green(ok.x, ok.y),
              '确认框未就绪或选中行已变化')
        # Verify the complete default remark before assigning a search number.
        ready()
        marker = uuid.uuid4().hex
        run(BASE+['sh','-c','printf %s "$1" | xclip -selection clipboard -in >/dev/null 2>&1',
                  'sh', marker])
        control('key', {'key':'ctrl+a', 'capture':False})
        # Bind the final click to the full dialog, including the selected
        # remark. Copy does not alter the selection or the permission controls.
        control('screenshot', {})
        control('key', {'key':'ctrl+c', 'capture':False})
        time.sleep(.12)
        actual = control('read_clipboard', {})['text']
        check(actual and actual != marker and visual(actual) == visual(name)
              and (expected is None or actual == expected), '完整备注与目标不一致，未确认')
        return actual, ok

    def set_number(self, original, number, rows, y):
        # The verified, selected remark field is the only editable control.
        # Re-read it after reserving the number; never type a supplied name.
        check(re.fullmatch(r'RR[1-9][0-9]{4,8}',number), '编号格式错误')
        focus = run(BASE+['xdotool','getwindowfocus']).strip()
        def check_focus():
            check(focus and run(BASE+['xdotool','getwindowfocus']).strip()==focus,'备注窗口失去焦点')
        def copy_selected():
            check_focus()
            ready()
            marker=uuid.uuid4().hex
            run(BASE+['sh','-c','printf %s "$1" | xclip -selection clipboard -in >/dev/null 2>&1','sh',marker])
            control('key',{'key':'ctrl+a','capture':False})
            control('key',{'key':'ctrl+c','capture':False})
            time.sleep(.12)
            value=control('read_clipboard',{})['text']
            check(value and value!=marker,'无法核对备注框')
            return value
        def verify_panel(expected):
            page=self.observe()
            ok=confirmation(page,expected)
            check(request_rows(page,self.read_status)==rows and self.green(155,y+8) and self.green(ok.x,ok.y),
                  '申请人或确认框已变化')
            return ok
        verify_panel(original)
        check(copy_selected()==original,'原始备注已变化')
        ready()
        check_focus()
        control('paste_text',{'text':number,'capture':False})
        verify_panel(number)
        check(copy_selected()==number,'写入的好友编号与预期不符')
        check_focus()
        return verify_panel(number)

    def submit(self, ok):
        self.click(ok.x, ok.y, [330, 63, 360, 626], dialog=True)

    def added(self, y, name, alternate=None):
        for _ in range(2):
            time.sleep(.7)
            page = self.observe()
            if is_added(page, y, name, self.read_status, alternate) and self.green(155, y+8):
                return True
        return False

    def back(self):
        self.click(30, 114, [5, 80, 50, 105])


def process(ui, args, result, numbers=None):
    rows = ui.open_list()
    candidates = [y for y, pending in rows.items() if pending == 'pending']
    if not candidates:
        result.update(status='none', pending=[])
        ui.back()
        return
    entries = {}
    for y in candidates:
        entries[y] = ui.select(y, rows)
    result['pending'] = [item[0] for item in entries.values()]
    if args.command == 'list':
        result['status'] = 'listed'
        ui.back()
        return
    matches = [y for y in entries if args.only or visual(entries[y][0]) == visual(args.name)]
    if len(matches) != 1:
        result['status'] = 'needs_selection'
        ui.back()
        return
    y = matches[0]
    name, button = entries[y]
    if y != candidates[-1]:
        check(ui.select(y, rows) == entries[y], '重新选择时申请已变化')
    actual, ok = ui.confirm(button, name, rows, y, args.name)
    result.pop('pending')
    result.update(status='acceptance_unknown', name=actual)
    if numbers:
        number=numbers.reserve(ready()['contacts'],actual)
        result.update(number=number, number_verified=False, status='stopped')
        ok=ui.set_number(actual,number,rows,y)
        result.update(status='acceptance_unknown')
    ui.submit(ok)
    check(ui.added(y, actual, result.get('number')), '通过结果未核实，请检查，不要重试')
    if not numbers:
        result.update(status='accepted')
    ui.back()


def new_contact(before, contacts, name):
    found = [c for c in contacts if visual(c['uiLabel']) == visual(name)]
    check(len(found) <= 1, '重名，未发消息')
    if not found:
        return None
    c = found[0]
    check(c['kind'] == 'private' and c['username'] == c.get('actorUsername')
          and c['uiLabel'] == name and c['username'] not in before,
          '未能唯一确认新增私聊联系人，未发消息')
    return c


def resolve_accepted(before, result, numbers):
    deadline = time.monotonic()+32
    while True:
        config=json.loads(BRIDGE_CONFIG.read_text())
        check(config['database']['selfUsername']==numbers.account and
              config['database']['ownerUsername']==numbers.owner,'微信身份绑定变化')
        contact=numbers.verify(config['contacts'],result['number'],before)
        if contact:
            result.update(number_verified=True,status='accepted')
            return contact
        check(time.monotonic()<deadline,'新好友编号未同步，不重复通过或发送')
        time.sleep(.5)


def greet(before, result, text, since, verified_uid):
    name=result.get('number',result['name'])
    check('number' not in result or result.get('number_verified'),'未核实编号，不发招呼')
    deadline = time.monotonic()+32
    while True:
        contact = new_contact(before, bridge_call('status', {})['contacts'], name)
        if contact:
            break
        check(time.monotonic() < deadline, '等待新联系人同步超时，未发消息')
        time.sleep(.5)
    check(contact['username']==verified_uid, '联系人身份已变化，不发招呼')
    payload = dict(peer=contact['peerId'], username=contact['username'], name=name,
                   text=text, since=since)
    result['greeting'] = 'unknown'
    proc = subprocess.run(['node', '--no-warnings', str(PROJECT/'desktop/friend_greeting.mjs')],
                          input=json.dumps(payload), text=True, capture_output=True,
                          env={**os.environ, 'WCB_DESKTOP_CONFIG':str(BRIDGE_CONFIG)}, timeout=215)
    check(proc.returncode == 0, '招呼未获确认，请检查发送队列，不要重发')
    result['greeting'] = json.loads(proc.stdout)['status']


@contextmanager
def operator_lock():
    deadline = time.monotonic() + 8
    while True:
        with ui_session(blocking=False) as locked:
            if locked:
                yield
                return
        check(time.monotonic() < deadline, '微信界面正忙，未操作')
        time.sleep(.2)


def main():
    parser = argparse.ArgumentParser(description='阮阮微信好友申请，仅在管理员要求时运行')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('list', help='查看待处理申请，不通过、不发消息')
    commands.add_parser('numbers',help='核对本机编号，给存量好友保留编号，不改微信备注')
    accept = commands.add_parser('accept', help='仅通过一人，默认不发消息')
    who = accept.add_mutually_exclusive_group(required=True)
    who.add_argument('--only', action='store_true', help='仅限当前恰好一个待处理申请')
    who.add_argument('--name', help='精确昵称，含表情与空格')
    accept.add_argument('--greet', help='通过后发送指定招呼，需明确授权')
    args = parser.parse_args()
    greeting = getattr(args, 'greet', None)
    if greeting is not None and (not greeting.strip() or len(greeting)>300):
        parser.error('招呼须为 1 至 300 字')
    if getattr(args,'name',None) is not None and not visual(args.name):
        parser.error('请提供可识别的完整昵称')
    result = dict(status='stopped', greeting='not_sent' if greeting else 'not_requested')
    try:
        with operator_lock():
            status = ready()
            config=json.loads(BRIDGE_CONFIG.read_text())
            numbers=Numbers(STATE,config['database']) if args.command!='list' else None
            if args.command=='numbers':
                print(json.dumps({'status':'numbered','contacts':numbers.inventory(config['contacts'])},ensure_ascii=False))
                return 0
            before = {c.get('username') for c in status['contacts']}
            since = int(time.time()*1000)
            settings = json.loads(SETTINGS.read_text())
            reader = PrivateReader(settings, 'vision-client')
            try:
                process(Desktop(reader), args, result, numbers)
            except DesktopSecurityError as exc:
                alert(exc, settings)
                raise
            finally:
                reader.close()
        # The existing sender must acquire its own UI lease.
        if result['status']=='acceptance_unknown' and numbers:
            contact=resolve_accepted(before,result,numbers)
            if greeting:
                greet(before, result, greeting, since, contact['username'])
    except Exception as exc:
        result['error'] = str(exc)[:240]
    print(json.dumps(result, ensure_ascii=False))
    return 1 if 'error' in result or result['status']=='needs_selection' else 0


if __name__ == '__main__':
    sys.exit(main())
