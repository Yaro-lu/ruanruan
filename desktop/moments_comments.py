#!/usr/bin/env python3
"""Observe and optionally answer visible comments under verified own Moments posts."""
import argparse
from collections import Counter
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
from pathlib import Path
import re
import subprocess

from database_operator import DesktopSecurityError, PrivateReader, alert, save_json
from moments import MomentsUI, center, normalized
from wechat_gui import BASE, DATA, EXCHANGE, bridge_call, control, run, ui_session


class Busy(RuntimeError):
    pass


class ChangedComment(RuntimeError):
    pass


STAMP = re.compile(
    r'^(?:刚刚|\d+(?:秒钟?|分钟|小时|天)前|(?:今天|昨天|前天)(?:\d{1,2}:\d{2})?|(?:\d{4}年)?\d{1,2}月\d{1,2}日(?:\d{1,2}:\d{2})?'
    r'|Justnow|(?:Today|Yesterday)(?:\d{1,2}:\d{2}(?:AM|PM)?)?|\d+(?:sec(?:ond)?|min(?:ute)?|hr|hour|day)(?:s|\(s\))?ago'
    r'|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\d{1,2}(?:,\d{4})?)$',re.I)
PANEL_SCAN = """from PIL import Image
import json,sys
path,x,y,w,h,start= sys.argv[1:]
x,y,w,h,start=map(int,(x,y,w,h,start))
im=Image.open(path).convert('RGB')
left,inside,right=x+6,x+w-42,x+w-12
limit=min(y+h,im.height)-2
edge=im.getpixel((left,start))
def diff(a,b):
    return sum(abs(p-q) for p,q in zip(a,b))
first=None
for row in range(start+5,limit):
    outside=im.getpixel((right,row))
    if diff(im.getpixel((left,row)),edge)>12 and not diff(im.getpixel((left,row)),outside):
        print('[]');sys.exit()
    panel=diff(im.getpixel((inside,row)),outside)>12
    if first is None and panel:
        first=row
    elif first is not None and not panel:
        if row-first>=12:
            print(json.dumps([first,row]));sys.exit()
        first=None
    if first is None and row>start+50:
        break
print('null')
"""


def comment_entries(items, g, panel):
    if not panel:
        return []
    start, end = panel
    rows = []
    for item in sorted(items,key=lambda row:center(row)[1]):
        x,y = center(item)
        left = min(p[0] for p in item['box'])
        if item.get('score',0)<.8 or not (g['X']+80<=left<=g['X']+125
                and x<=g['X']+g['WIDTH']-24 and start<y<end):
            continue
        author, separator, content = re.sub('：',':',item['text'],count=1).partition(':')
        author, content = normalized(author), content.strip()
        if separator and 0<len(author)<=48 and 0<len(content)<=250:
            rows.append({'author':author,'text':content,'item':item})
    return rows


def comment_key(request_id, row):
    return hashlib.sha256(json.dumps([request_id,row['author'],normalized(row['text'])],
            ensure_ascii=False).encode()).hexdigest()


class CommentUI(MomentsUI):
    def pages(self):
        yield self.open_timeline()
        for count in (4,3):
            self.scroll_timeline(count)
            yield self.observe('comment-page')

    def rows(self, observed, post):
        anchor = self.own_caption(observed,post['text'])
        if not anchor:
            return None
        g = observed['windows']['朋友圈']
        floor = center(anchor[1])[1]
        stamps = [item for item in observed['items'] if g['X']+65<=center(item)[0]<=g['X']+180
                  and center(item)[1]>floor and STAMP.fullmatch(normalized(item['text']))]
        if not stamps:
            return None
        first = min(stamps,key=lambda item:center(item)[1])
        y = center(first)[1]
        if y+10>=g['Y']+g['HEIGHT']:
            return None
        path = '/exchange/'+str(Path(observed['screenshot']).relative_to(EXCHANGE))
        region = json.loads(run(BASE+['/lsiopy/bin/python3','-c',PANEL_SCAN,path,
            *(str(g[k]) for k in ('X','Y','WIDTH','HEIGHT')),str(y)]))
        return None if region is None else comment_entries(observed['items'],g,region)

    def reply(self, post, event, text, before_click):
        for page in self.pages():
            rows = self.rows(page,post) or []
            matches = [row for row in rows if comment_key(post['requestId'],row)==event]
            if len(matches)==1:
                break
            if matches:
                raise ChangedComment('当前评论无法唯一定位')
        else:
            raise ChangedComment('当前评论无法唯一定位')
        row = matches[0]
        expected = {'阮阮'+verb+row['author'] for verb in ('回复','repliedto','repliesto')}
        if any(r['author'] in expected and normalized(r['text'])==normalized(text) for r in rows):
            return
        item = row['item']
        x = max(p[0] for p in item['box'])-3
        control('click',{'x':x,'y':center(item)[1],'capture':False})
        g = self.geometry
        self.wait_for(lambda o:self.find(o,'回复'+row['author'],g) and self.find(o,'发送',g),'comment-editor')
        control('paste_text',{'text':text,'capture':False})
        control('key',{'key':'ctrl+a','capture':False})
        control('key',{'key':'ctrl+c','capture':False})
        if control('read_clipboard',{}).get('text')!=text:
            raise ChangedComment('回复输入框未读回原文')
        control('key',{'key':'Right','capture':False})
        draft = self.observe('comment-draft')
        send = self.find(draft,'发送',g)
        if not send or not self.own_caption(draft,post['text']):
            raise ChangedComment('原帖或评论发送按钮已变化')
        screen = '/exchange/'+str(Path(draft['screenshot']).relative_to(EXCHANGE))
        if not self.reader.call('green',{'path':screen,'point':list(center(send))})['enabled']:
            raise ChangedComment('评论发送按钮未启用')
        before_click()
        self.click_label(draft,'发送',g)
        self.wait_for(lambda o:any(r['author'] in expected and normalized(r['text'])==normalized(text)
            for r in self.rows(o,post) or []),'comment-receipt',timeout=18)


@contextmanager
def open_client(settings, folder, ui_factory=CommentUI):
    with ui_session(blocking=False) as acquired:
        if not acquired:
            raise Busy('聊天或人工接管正在使用界面')
        status = bridge_call('status',{})
        if not status.get('enabled') or status.get('paused') or status.get('uiBusy'):
            raise Busy('微信忙碌或暂停')
        reader = PrivateReader(settings,'vision-client')
        ui = ui_factory(reader,folder)
        security = False
        try:
            yield ui
        except DesktopSecurityError as error:
            security = True
            alert(error,settings)
            raise
        finally:
            try:
                if not security:
                    ui.close()
            except DesktopSecurityError as error:
                alert(error,settings)
                raise
            finally:
                reader.close()


def observe_comments(state, post, rows):
    if rows is None:
        return
    request_id = post['requestId']
    first = request_id not in state['initialized']
    if first:
        state['initialized'].append(request_id)
    baseline = first
    if first and post.get('publishedAt') and state.get('startedAt'):
        baseline = datetime.fromisoformat(post['publishedAt']) <= datetime.fromisoformat(state['startedAt'])
    for row in rows:
        if row['author']=='阮阮' or re.search(r'回复|repliedto|repliesto',row['author'],re.I):
            continue
        state['events'].setdefault(comment_key(request_id,row),{'requestId':request_id,
           'author':row['author'],'text':row['text'],'status':'baseline' if baseline else 'pending'})


def decide(post, comment):
    path = Path(__file__).resolve().parents[1]/'scripts/moments-comment-decision.mjs'
    proc = subprocess.run(['node',str(path)],input=json.dumps({'post':post,'comment':comment},ensure_ascii=False),
        capture_output=True,text=True,timeout=15)
    if proc.returncode:
        raise RuntimeError('朋友圈回复判断失败')
    return json.loads(proc.stdout)['reply']


def tick(mode):
    folder = DATA/'moments'
    folder.mkdir(parents=True,exist_ok=True,mode=0o700)
    log = folder/'comment-state.json'
    with (folder/'comment-run.lock').open('a') as lock:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            return {'status':'busy'}
        posts={}
        for path in sorted(folder.glob('*.json'),key=lambda p:p.stat().st_mtime,reverse=True):
            if path==log:continue
            post=json.loads(path.read_text())
            if post.get('published') is True:
                posts[post['requestId']]=post
            if len(posts)==8:break
        titles=Counter(normalized(post['text'])[:60] for post in posts.values())
        posts={key:post for key,post in posts.items() if titles[normalized(post['text'])[:60]]==1}
        if not posts:
            return {'status':'no-published-posts'}
        state=json.loads(log.read_text()) if log.exists() else {'initialized':[],'events':{},
            'startedAt':datetime.now(timezone.utc).isoformat()}
        settings=json.loads((DATA/'database.json').read_text())
        evidence=EXCHANGE/'moments'/'comment-monitor'
        with open_client(settings,evidence/'scan') as ui:
            remaining=set(posts)
            for timeline in ui.pages():
                for request_id in tuple(remaining):
                    post=posts[request_id]
                    rows=ui.rows(timeline,post)
                    if rows is None:continue
                    observe_comments(state,post,rows)
                    remaining.remove(request_id)
                if not remaining:break
        save_json(log,state)
        if mode=='observe':
            return {'status':'observed','tracked':len(state['events'])}
        item=next(((key,event) for key,event in state['events'].items() if
                   event['status'] in ('pending','planned') and event['requestId'] in posts),None)
        if not item:
            return {'status':'idle'}
        key,event=item
        post=posts[event['requestId']]
        if event['status']=='pending':
            try:
                reply=decide(post['text'],event['text'])
            except (RuntimeError,ValueError,KeyError,subprocess.TimeoutExpired):
                event['status']='decision_failed'
                save_json(log,state)
                return {'status':'decision_failed'}
            event.update(status='quiet' if reply is None else 'planned',reply=reply)
            save_json(log,state)
        if event['status']=='quiet':
            return {'status':'quiet'}
        def attempt():
            event['status']='attempted'
            save_json(log,state)
        try:
            with open_client(settings,evidence/'reply') as ui:
                ui.reply(post,key,event['reply'],attempt)
                event['status']='sent'
                save_json(log,state)
        except Busy:
            return {'status':'busy'}
        except ChangedComment:
            event['status']='unavailable'
            save_json(log,state)
        except BaseException:
            if event['status']=='attempted':
                event['status']='uncertain'
                save_json(log,state)
            raise
        return {'status':event['status']}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode',choices=('observe','auto','configured'))
    args=parser.parse_args()
    mode=args.mode
    if mode=='configured':
        config=DATA/'moments'/'comment-mode.json'
        mode=json.loads(config.read_text()).get('mode') if config.is_file() else 'off'
        if mode=='off':
            return
        if mode not in ('observe','auto'):
            raise ValueError('朋友圈评论模式应为 off、observe 或 auto')
    try:
        print(json.dumps(tick(mode),ensure_ascii=False))
    except Busy:
        print('{"status":"busy"}')


if __name__=='__main__':
    main()
