#!/usr/bin/env python3
"""Event transport: private SQLCipher reader plus local X11/clipboard actions.

Normal operation is scripted; failures may use bounded visual model assistance.
"""
import argparse
import atexit
import fcntl
import json
import os
from pathlib import Path
import re
import selectors
import signal
import shutil
import subprocess
import struct
import sys
import time
import threading
import queue
import unicodedata
from datetime import datetime
from contextlib import contextmanager
from contextvars import ContextVar

from wechat_gui import DATA, EXCHANGE, CONTAINER, BASE, control, run, bridge_call, BRIDGE_CONFIG, ui_session, NATIVE_WECHAT_WINDOWS
from wechat_gui import DesktopCommandError, native_window_states
from security_notify import detect_notice, notify_control, channel_label
from model_recovery import ModelRecovery
from deployment_hold import deployment_held
import native_quote
from sleep_policy import sleep_status
from transport_recovery import TransportHealth, RecoveryBackoff, durable_json
from repair_queue import enqueue_repair, cancel_repair
from video_download import VideoDownloads, click_download

VIDEO_DOWNLOADS = VideoDownloads()

SETTINGS = DATA/'database.json'
STATE = DATA/'database-state'
RECOVERY = ContextVar('wechat_visual_recovery',default=None)


class ReaderConnectionError(RuntimeError):
    """A broken local RPC pipe must be rebuilt by its supervisor."""


@contextmanager
def recovery_scope(settings,delivery=None):
    if RECOVERY.get() is not None or not settings.get('modelRecovery',{}).get('enabled'):
        yield;return
    token=RECOVERY.set({'model':ModelRecovery(max_calls=4),'settings':settings,
        'delivery':delivery,'attempted':False})
    try:yield
    finally:RECOVERY.reset(token)


def ask_recovery(stage,error,geometry,screen,regions=None,observations=None):
    if isinstance(error,ReaderConnectionError):raise error
    context=RECOVERY.get()
    if context is None or context.get('halted'):return None
    if 'repairId' not in context:
        try:context['repairId']=enqueue_repair(stage,str(error),context['settings'],context['delivery'],screen,
            observations={**(observations or {}),'geometry':geometry,'regions':regions or []})
        except Exception as queue_error:
            context['repairId']=None
            print(json.dumps({'event':'repair-enqueue-failed','error':str(queue_error)[:200]}),flush=True)
    failure=str(error)
    for attempt in range(2):
        result=context['model'].analyze(stage,screen,failure,context['settings'],geometry,
            delivery=context['delivery'],allowed_regions=regions or [],attempted=context['attempted'])
        issue=(result or {}).get('error') or (context['model'].last_error if result is None else None)
        print(json.dumps({'event':'model-recovery','stage':'receipt' if context['attempted'] else stage,
            'delivery':(context['delivery'] or {}).get('id'),'attempt':attempt+1,
            'decision':(result or {}).get('decision'),'elapsedMs':(result or {}).get('elapsedMs'),
            'error':issue},ensure_ascii=False),flush=True)
        code=issue.get('code') if isinstance(issue,dict) else issue
        if code in ('quota_exhausted','lease_unavailable','lease_expired_after_planning'):
            context['halted']=True
        if stage not in ('conversation','mention','inspect') or code not in (
                'invalid_output','model_error','timeout','invalid_planner_result','planner_timeout','planner_unavailable'):
            break
        failure='上次视觉判断未通过：'+str(issue)+'\n原故障：'+str(error)
    if result and result.get('screen') in ('security','logged_out'):
        if context.get('repairId'):
            try:cancel_repair(context['repairId'],'账号安全或登录提示，交由管理者处理')
            except Exception:pass
        raise DesktopSecurityError(result['reason'],
            'logout' if result['screen']=='logged_out' else 'security',screen)
    if result and result.get('point') and window_geometry()!=geometry:
        raise RuntimeError('Window moved during model recovery; stale coordinates were discarded')
    return result


def model_view(settings,error,current=None,header_only=False):
    if RECOVERY.get() is None:return None
    geometry=(current or {}).get('geometry') or window_geometry()
    screen,captured=capture_screen()
    x,y,w,h=(geometry[k] for k in ('X','Y','WIDTH','HEIGHT'))
    regions=[] if header_only else [{'id':'send_button','x':x+w-105,'y':y+h-60,'width':95,'height':50}]
    result=ask_recovery('inspect',error,geometry,screen,regions)
    if not result or result.get('screen')!='chat' or result.get('decision')=='stop':return None
    matched=result.get('targetMatches') and conversation_label_matches(result.get('observedText',''),settings)
    point=result.get('point');buttons=[]
    if point and point['regionId']=='send_button':buttons=[(point['x'],point['y'])]
    return {'screen':screen,'geometry':geometry,'ownerVisible':bool(matched),'sendButtons':buttons,
        'capturedAt':captured,'fullInspection':True,'timing':{},'modelAssisted':True}

class DesktopSecurityError(RuntimeError):
    def __init__(self,reason,kind='security',screenshot=None):
        super().__init__(reason);self.kind=kind;self.screenshot=screenshot

class UncertainDelivery(RuntimeError):
    pass

class ReceiptUnmatched(UncertainDelivery):
    """The database responded successfully but found no exact receipt."""

def save_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    payload=json.dumps(value,ensure_ascii=False,indent=2)+'\n'
    if path==STATE/'cursor.json':
        # Metadata and media polls both return the cursor, even while idle.
        # Compare the on-disk checkpoint, never a possibly stale process cache.
        try:
            if path.stat().st_mode & 0o777 == 0o600 and path.read_text()==payload:return
        except FileNotFoundError:pass
    temp=path.with_suffix('.tmp');temp.write_text(payload)
    temp.chmod(0o600);temp.replace(path)


class ReaderQueue:
    """One stdio exchange at a time; queued send checks precede media work."""
    def __init__(self):
        self.condition=threading.Condition()
        self.waiting=[];self.sequence=0;self.active=False

    @contextmanager
    def acquire(self, priority, timeout):
        deadline=time.monotonic()+timeout
        with self.condition:
            self.sequence+=1;ticket=(priority,self.sequence)
            self.waiting.append(ticket)
            try:
                while self.active or min(self.waiting)!=ticket:
                    remaining=deadline-time.monotonic()
                    if remaining<=0:raise TimeoutError('Reader queue timed out before starting a request')
                    self.condition.wait(remaining)
                self.active=True
            finally:
                self.waiting.remove(ticket)
                self.condition.notify_all()
        try:yield
        finally:
            with self.condition:
                self.active=False;self.condition.notify_all()


class PrivateReader:
    def __init__(self, settings, purpose='database', container_name=None):
        account=settings['accountDirectory']
        args=['docker','run','--rm','-i','--name','ruanruan-wechat-vision' if purpose=='vision' else 'ruanruan-wechat-reader',
              '--log-driver','json-file','--log-opt','max-size=50m','--log-opt','max-file=3',
              '--network','none','--pid','container:'+CONTAINER,
              '--cap-drop','ALL','--cap-add','SYS_PTRACE','--cap-add','DAC_READ_SEARCH','--cap-add','DAC_OVERRIDE',
              '--security-opt','no-new-privileges=true','--read-only',
              '--tmpfs','/tmp:rw,nosuid,size=128m','--memory','640m','--memory-swap','1g',
              '--cpus','0.7','--pids-limit','80','-e','LD_PRELOAD=',
              '-e','OMP_NUM_THREADS=1','-e','OPENBLAS_NUM_THREADS=1',
              '-v',str(DATA/'config'/'xwechat_files'/account)+':/config/xwechat_files/'+account+':ro',
              '-v',str(EXCHANGE)+':/exchange:rw']
        for relative in ('.xwechat/net/kvcomm','app_data/net/kvcomm','xwechat/net/kvcomm'):
            source=DATA/'config'/relative
            if source.is_dir():args.extend(['-v',str(source)+':/config/'+relative+':ro'])
        if purpose=='vision':
            # OCR has no database mount, PID access or key-scanning capability.
            args=['docker','run','--rm','-i','--name','ruanruan-wechat-vision','--network','none',
                  '--log-driver','json-file','--log-opt','max-size=10m','--log-opt','max-file=2',
                  '--user',str(os.getuid())+':'+str(os.getgid()),
                  '--cap-drop','ALL','--security-opt','no-new-privileges=true','--read-only',
                  '--tmpfs','/tmp:rw,nosuid,size=64m','--memory','640m','--memory-swap','1g',
                  '--cpus','1.5','--pids-limit','64','-e','LD_PRELOAD=',
                  '-e','OMP_NUM_THREADS=1','-e','OPENBLAS_NUM_THREADS=1','-v',str(EXCHANGE)+':/exchange:rw']
        if purpose=='vision-client':
            # An extra stdio OCR connection in the existing isolated vision
            # container; no new reader, database access or key discovery.
            args=['docker','exec','-i','ruanruan-wechat-vision',
                  '/opt/ruanruan-reader/bin/python','-u','/opt/ruanruan-reader/rpc.py']
        else:
            args.extend(['--label','com.docker.compose.project=ruanruan-wechat-desktop',
                         '--label','com.docker.compose.service='+('vision' if purpose=='vision' else 'reader'),
                         '--label','managed-by=database-operator',settings['readerImage']])
        if container_name is not None:
            args[args.index('--name')+1]=container_name
        self.queue=ReaderQueue()
        self.process=subprocess.Popen(args,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=None,bufsize=0)
        self.sequence=0;self.buffer=b'';self.broken=False;self.selector=selectors.DefaultSelector()
        self.selector.register(self.process.stdout,selectors.EVENT_READ)
        atexit.register(self.close)

    def call(self, method, args=None, timeout=30):
        priority=0 if method in ('prepare','prepare-quote','verify','reconcile') else 2 if method in ('resolve-media','poll-media') else 1
        queued=time.monotonic()
        with self.queue.acquire(priority,timeout):
            started=time.monotonic();remaining=timeout-(started-queued)
            if remaining<=0:raise TimeoutError('Reader queue timed out before starting a request')
            result=self._call(method,args,remaining)
            if isinstance(result,dict):
                result={**result,'_rpcTiming':{'lockWaitMs':round((started-queued)*1000,3),
                    'rpcMs':round((time.monotonic()-started)*1000,3)}}
            return result

    def _call(self, method, args=None, timeout=30):
        if getattr(self,'broken',False):
            raise ReaderConnectionError('Read-only worker connection is invalid; restart required')
        self.sequence+=1
        deadline=time.monotonic()+timeout
        # Bound writes too: a wedged worker may stop reading its pipe.
        data=(json.dumps({'id':self.sequence,'method':method,'args':args or {}},ensure_ascii=False)+'\n').encode()
        consumed=False
        try:
            fd=self.process.stdin.fileno();os.set_blocking(fd,False)
            with selectors.DefaultSelector() as writable:
                writable.register(fd,selectors.EVENT_WRITE)
                while data:
                    remaining=deadline-time.monotonic()
                    if remaining<=0:raise TimeoutError('Read-only worker input timed out')
                    if not writable.select(min(remaining,1)):continue
                    try:
                        written=os.write(fd,data)
                        if written<=0:raise BrokenPipeError('Read-only worker input stopped')
                        data=data[written:]
                    except BlockingIOError:continue
            while True:
                while b'\n' in self.buffer:
                    line,self.buffer=self.buffer.split(b'\n',1)
                    value=json.loads(line)
                    if not isinstance(value,dict) or type(value.get('id')) is not int or value['id']!=self.sequence:
                        raise RuntimeError('Reader response order mismatch')
                    if 'error' in value:
                        error=value['error']
                        if not isinstance(error,dict) or not isinstance(error.get('type'),str) or not isinstance(error.get('message'),str) or 'result' in value:
                            raise RuntimeError('Invalid reader error response')
                        consumed=True
                        raise RuntimeError('Read-only worker: '+error['type']+': '+error['message'])
                    if 'result' not in value:raise RuntimeError('Invalid reader result response')
                    consumed=True
                    return value['result']
                remaining=deadline-time.monotonic()
                if remaining<=0:raise RuntimeError('Read-only worker timed out; no send retry')
                if not self.selector.select(min(remaining,1)):continue
                chunk=os.read(self.process.stdout.fileno(),65536)
                if not chunk:raise RuntimeError('Read-only worker stopped')
                self.buffer+=chunk
        except BaseException as error:
            # Once an exchange starts, an incomplete or malformed response
            # leaves the stream boundary uncertain. Never send another request
            # into that pipe or mistake a late reply for its result. A complete
            # business error frame is safe to consume and does not break stdio.
            if not consumed:
                self.broken=True
                if isinstance(error,Exception):raise ReaderConnectionError(str(error)) from error
            raise

    def close(self):
        self.broken=True
        if self.process.poll() is None:
            self.process.stdin.close()
            try:self.process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.process.terminate()
                try:self.process.wait(timeout=10)
                except subprocess.TimeoutExpired:self.process.kill();self.process.wait(timeout=3)
        self.selector.close()
        self.process.stdout.close()


class ReaderServices:
    def __init__(self,database,vision):self.database=database;self.vision=vision
    def call(self,method,args=None,timeout=30):
        return (self.vision if method in ('ocr','blank','green') else self.database).call(method,args,timeout)


class DesktopLayoutError(RuntimeError):
    pass


class DesktopWindowUnavailableError(RuntimeError):
    pass


class DesktopWindowMinimizedError(DesktopWindowUnavailableError):
    pass


def window_geometry():
    # X11 windows may disappear while xdotool traverses them. Rediscover on
    # BadWindow only; never retry clicks, sends, or other transport failures.
    for attempt in range(3):
        try:
            # Search/browser children also have the title 微信. Match the native
            # client's WM_CLASS before applying chat geometry to a window.
            # Keep discovery in one container call; do not activate or close UI.
            try:ids=run(BASE+['sh','-c',NATIVE_WECHAT_WINDOWS]).decode().split()
            except DesktopCommandError as error:
                if error.returncode!=1 or error.stderr:raise
                ids=[]
            if not ids:
                states=native_window_states(run)
                if len(states)==1 and states[0][1]=='Iconic':
                    raise DesktopWindowMinimizedError('WeChat main window is minimized')
                raise DesktopWindowUnavailableError('WeChat main window is missing or ambiguous; no confirmed minimized window')
            if len(ids)!=1:raise DesktopWindowUnavailableError('WeChat main window is missing or ambiguous')
            raw=run(BASE+['xdotool','getwindowgeometry','--shell',ids[0]]).decode()
            break
        except RuntimeError as exc:
            if 'BadWindow (invalid Window parameter)' not in str(exc) or attempt==2:raise
            print('X11 BadWindow during window lookup; rediscovering window',file=sys.stderr,flush=True)
            time.sleep(.1*(attempt+1))
    fields=dict(line.split('=',1) for line in raw.splitlines() if '=' in line)
    return {k:int(fields[k]) for k in ('X','Y','WIDTH','HEIGHT')}


def normalize_label(value, group=False):
    label=''.join(value.split())
    return re.sub(r'[（(]\d+[）)]$', '', label) if group else label


# Never use a visual key as an address. Only fold presentation differences,
# not arbitrary punctuation, letter width, accent marks, case or similar glyphs.
_WIDTH = {n: n-0xfee0 for n in range(0xff01, 0xff5f)
          if unicodedata.category(chr(n)).startswith('P')}


def _visual_parts(value):
    plain, symbols = [], []
    for ch in unicodedata.normalize('NFC', value).translate(_WIDTH):
        if ch in '\ufe0e\ufe0f\u200b\u200c\u200d\u2060\ufeff':
            continue
        if unicodedata.category(ch) == 'So' or '\U0001f3fb' <= ch <= '\U0001f3ff':
            symbols.append((len(plain), ch))
        else:
            plain.append(ch)
    return ''.join(plain), symbols


def conversation_label_matches(text, settings, *, search=False, contacts=None):
    kind, user = settings.get('kind'), settings.get('username')
    group = kind == 'group'
    actual = normalize_label(text, group)
    expected = normalize_label(settings['uiLabel'], group)
    if not actual or not expected:
        return False
    if not user or kind not in ('group', 'private'):
        return actual == expected
    truncated = re.fullmatch(r'(.+?)(?:…+|\.{3})', actual) if search and actual != expected else None
    observed, visible = _visual_parts(truncated.group(1) if truncated else actual)
    target, symbols = _visual_parts(expected)
    if actual != expected:
        if not (target.startswith(observed) if truncated else target == observed):
            return False
        # Omitted decoration is possible. A different visible emoji, or one
        # in another position, is evidence against the match.
        remaining = iter(symbols)
        if any(part not in remaining for part in visible):
            return False
        if sum(ch.isalnum() for ch in observed) < 2:
            return False
    if contacts is None:
        contacts = json.loads(BRIDGE_CONFIG.read_text())['contacts']
    # Include both kinds, even for exact-looking OCR: a plain name may also
    # be the rendering of another contact whose emoji disappeared.
    owners = set()
    registered = False
    for c in contacts:
        label = normalize_label(c.get('uiLabel', ''), c.get('kind') == 'group')
        key, _ = _visual_parts(label)
        if not (key.startswith(observed) if truncated else key == observed):
            continue
        owners.add((c.get('kind'), c.get('username')))
        if (c.get('kind'), c.get('username')) == (kind, user) and label == expected:
            registered = True
    if owners - {(kind, user)}:
        return False
    return registered or (not owners and actual == expected)


def identity_changed(previous, contact):
    if previous is None or contact.get('kind')!='group':
        return previous!=contact
    # Group gender is consumed only when the member speaks. Persist the fresh
    # metadata, but don't synchronously rewrite every alias in a large room.
    def room_fields(c):
        return {k:v for k,v in c.items() if k not in ('rosterObservedAt','rosterComplete','members')}
    if room_fields(previous)!=room_fields(contact):
        return True
    before,after=previous.get('members',[]),contact.get('members',[])
    if len(before)!=len(after):
        return True
    def member_fields(m):
        return {**m,'profile':{k:v for k,v in (m.get('profile') or {}).items()
                              if k not in ('gender','genderSource')}}
    return any(a!=b and member_fields(a)!=member_fields(b) for a,b in zip(before,after))


def register_routes(routes):
    if not routes:return
    bridge=json.loads(BRIDGE_CONFIG.read_text())
    contacts={c['peerId']:c for c in bridge['contacts']}
    for route in routes:contacts[route['peerId']]=route
    updated={**bridge,'multiUser':True,'contacts':list(contacts.values())}
    if updated!=bridge:
        previous={c['peerId']:c for c in bridge['contacts']}
        changed_peers=[c['peerId'] for c in routes if identity_changed(previous.get(c['peerId']),c)]
        save_json(BRIDGE_CONFIG,updated)
        if changed_peers:bridge_call('sync-identities',{'peerIds':changed_peers})


def initialize_reader(current, settings, cursorpath, expected=None, prepare=False):
    cursor=json.loads(cursorpath.read_text()) if cursorpath.exists() else None
    sleep=sleep_status(DATA)
    result=current.call('init',{'settings':{**settings,'pauseGroups':sleep['sleeping'],'groupsSince':int(sleep['groupsSince']/1000),'continuousRoomIds':bridge_call('processor-rooms',{}).get('rooms',[])},'cursor':cursor},timeout=180)

    binding={k:result['binding'][k] for k in ('accountDirectory','selfUsername','ownerUsername')}
    if not prepare and binding!=expected:
        raise DesktopSecurityError('Database identity differs from the prepared binding')
    register_routes(result.get('routes',[]))
    next_cursor=result['cursor']
    if prepare:
        # Preparation runs while receiving is disabled and before binding the
        # bridge. Keep live watermarks, but leave unimported room history pending
        # for the first enabled startup. New messages after these watermarks
        # still take the normal poll path rather than becoming background.
        next_cursor={**next_cursor,'contextRooms':list((cursor or {}).get('contextRooms',[]))}
    else:
        accept_events(result.get('baselineEvents',[]),settings)
    save_json(cursorpath,next_cursor)
    save_json(STATE/'routes.json',{'routes':result.get('routes',[]),'at':time.time()})
    return result


def add_elapsed(timings,key,started):
    if timings is not None:timings[key]=timings.get(key,0)+round((time.perf_counter()-started)*1000)


def capture_screen(timings=None):
    captured=time.monotonic();started=time.perf_counter()
    screen=control('screenshot',{})['screenshot']
    add_elapsed(timings,'screenshotMs',started)
    return screen,captured


def control_sequence(lease, steps, timings=None, *, mention=None):
    started=time.perf_counter()
    args={'leaseId':lease,'steps':steps}
    if mention is not None:args['mention']=mention
    result=control('sequence',args)
    add_elapsed(timings,'uiSequenceMs',started)
    if timings is not None:
        timings['uiSequenceCalls']=timings.get('uiSequenceCalls',0)+1
        timings['screenshotMs']=timings.get('screenshotMs',0)+result.get('screenshotMs',0)


def measured_read(reader,method,args,timings=None):
    started=time.perf_counter();result=reader.call(method,args)
    if timings is not None:
        if method=='ocr':
            add_elapsed(timings,'regionOcrMs' if args.get('rect') else 'fullOcrMs',started)
            timings['ocrCalls']=timings.get('ocrCalls',0)+1
            timings['ocrCacheHits']=timings.get('ocrCacheHits',0)+int(bool(result.get('cacheHit')))
            if isinstance(result.get('elapsedMs'),(int,float)):
                timings['ocrWorkerMs']=timings.get('ocrWorkerMs',0)+result['elapsedMs']
        rpc=result.get('_rpcTiming') or {}
        for name in ('lockWaitMs','rpcMs'):
            if isinstance(rpc.get(name),(int,float)):
                key=method+name[:1].upper()+name[1:]
                timings[key]=timings.get(key,0)+rpc[name]
    return result


def view(reader, settings, full=False, header_only=False):
    timings={};started=time.perf_counter();geometry=window_geometry()
    add_elapsed(timings,'geometryMs',started)
    x,y,w,h=(geometry[k] for k in ('X','Y','WIDTH','HEIGHT'))
    screen,captured=capture_screen(timings)
    small=w<800 or h<600
    header_rect=[x+300,y+30,w-415,50]
    send_rect=[x+w-105,y+h-60,95,50]
    items=[]
    for rect in (() if full or small else (header_rect,) if header_only else (header_rect,send_rect)):
        for item in measured_read(reader,'ocr',{'path':'/exchange/desktop.png','rect':rect},timings)['items']:
            item={**item,'box':[[px+rect[0],py+rect[1]] for px,py in item['box']]};items.append(item)
    # Unknown/blocked windows still get the full security/logout inspection.
    # A recognizable different chat title is an ordinary conversation switch,
    # not a reason to OCR all of its chat history before searching the target.
    has_header=any(i['score']>=.8 and header_rect[0]<=sum(p[0] for p in i['box'])/4<header_rect[0]+header_rect[2]
        and header_rect[1]<=sum(p[1] for p in i['box'])/4<header_rect[1]+header_rect[3] for i in items)
    inspected_full=full or small or not has_header
    if inspected_full:
        items=measured_read(reader,'ocr',{'path':'/exchange/desktop.png'},timings)['items']
    notice=detect_notice(items,geometry)
    if notice:raise DesktopSecurityError(notice['reason'],notice['kind'],screen)
    if small:raise DesktopLayoutError('WeChat window is too small for the calibrated layout')
    header=[];buttons=[]
    for item in items:
        box=item['box'];cx=sum(p[0] for p in box)/4;cy=sum(p[1] for p in box)/4
        if x+300<=cx<x+w-115 and y+30<=cy<y+80:header.append(item)
        if normalize_label(item['text']).casefold() in ('发送','send') and item['score']>=.8:buttons.append((round(cx),round(cy)))
    # The call icon at the right edge of the strip may read as a stray
    # cross. Only discard isolated toolbar glyphs, never a name suffix.
    header.sort(key=lambda i:min(p[0] for p in i['box']))
    if len(header)>1:
        last=header[-1]
        start=min(p[0] for p in last['box'])
        if (start>=x+w-190 and start-max(p[0] for p in header[-2]['box'])>60
                and re.fullmatch(r'[+＋*✚×\s]+',last['text'])):
            header.pop()
    title=''.join(i['text'] for i in header)
    return {'screen':screen,'geometry':geometry,'items':items,
            'aliasTitle':normalize_label(title,settings.get('kind')=='group')!=normalize_label(settings['uiLabel'],settings.get('kind')=='group'),
            'ownerVisible':all(i['score']>=.8 for i in header) and conversation_label_matches(title,settings),
            'sendButtons':buttons,'capturedAt':captured,'fullInspection':inspected_full,'timing':timings}


def inspected_view(reader,settings,*,full=False,header_only=False,timings=None,health=None):
    kwargs={'full':True} if full else {'header_only':True} if header_only else {}
    try:current=view(reader,settings,**kwargs)
    except DesktopSecurityError:raise
    except DesktopLayoutError:raise
    except DesktopWindowUnavailableError:raise
    except ReaderConnectionError:raise
    except Exception as error:
        current=model_view(settings,error,header_only=header_only)
        if current is None:raise
    if timings is not None:
        for key,value in current.get('timing',{}).items():timings[key]=timings.get(key,0)+value
    if health is not None and current.get('fullInspection'):
        # Freshness starts at screenshot acquisition, not after a slow OCR call.
        health.update(last=current['capturedAt'],failures=0)
    return current


def idle_inspected_view(reader,settings,*,timings,health):
    restored=fitted=False
    for _ in range(3):
        try:return inspected_view(reader,settings,full=True,timings=timings,health=health)
        except DesktopWindowMinimizedError:
            if restored:raise
            control('restore_window',{});restored=True
            print(json.dumps({'event':'window-restored','during':'idle','usesModel':False}),flush=True)
        except DesktopLayoutError:
            if fitted:raise
            control('fit_window',{});fitted=True


def local_search_matches(items, settings):
    center_y=lambda item:sum(p[1] for p in item['box'])/4
    # Web suggestions can repeat the exact contact label below the local hit.
    # Keep their section boundary so they cannot inherit the "联系人" heading.
    section_aliases={'groupchats':'群聊','contacts':'联系人','friends':'好友','recentchats':'最近聊天',
                     'internetsearchresults':'搜索网络结果','chathistory':'聊天记录',
                     'officialaccounts':'公众号','miniprograms':'小程序','search':'搜一搜'}
    def section_name(item):
        label=normalize_label(item['text'])
        return section_aliases.get(label.casefold(),label)
    sections=[i for i in items if section_name(i) in
              ('群聊','联系人','好友','最近聊天','搜索网络结果','聊天记录','公众号','小程序','搜一搜')]
    # A short drop-down leaves ordinary chat rows visible underneath.
    # Their right-aligned timestamps mark the end of the search overlay.
    bottom=min((center_y(i)-12 for i in items if min(p[0] for p in i['box'])>=180
                and i['score']>=.8 and re.fullmatch(r'\d{1,2}[:：]\d{2}',i['text'])),default=float('inf'))
    def local_result(item):
        if center_y(item)>=bottom or item in sections:return False
        preceding=[s for s in sections if center_y(s)<center_y(item)]
        if not preceding:return False
        section=section_name(max(preceding,key=center_y))
        return section in (('群聊','最近聊天') if settings.get('kind')=='group' else ('联系人','好友','最近聊天'))
    # OCR can split the text on either side of an emoji. Reassemble only
    # immediately adjacent, aligned fragments on the same candidate row.
    rows=[]
    for item in sorted(filter(local_result,items), key=lambda i:min(p[0] for p in i['box'])):
        left=min(p[0] for p in item['box'])
        for row in rows:
            prev=row[-1]
            if abs(center_y(prev)-center_y(item))<=5 and -3<=left-max(p[0] for p in prev['box'])<=28:
                row.append(item)
                break
        else:rows.append([item])
    contacts=json.loads(BRIDGE_CONFIG.read_text())['contacts'] if settings.get('username') else []
    return [row[0] for row in rows if all(i['score']>=.8 for i in row)
            and conversation_label_matches(''.join(i['text'] for i in row),settings,search=True,contacts=contacts)]


def ensure_owner(reader, settings, lease, timings=None, health=None):
    if settings.get('kind') == 'group' and settings['uiLabel'].endswith('@chatroom'):
        raise RuntimeError('Group display title is not available in current contact metadata')
    if settings.get('username') and settings.get('kind') in ('group','private'):
        if not conversation_label_matches(settings['uiLabel'], settings):
            raise RuntimeError('Conversation visual identity is ambiguous or stale')
    current=inspected_view(reader,settings,header_only=True,timings=timings,health=health)
    # A private alias on the currently open chat needs independent
    # confirmation via the local search for the complete original name.
    if current['ownerVisible'] and not (settings.get('kind')=='private' and current.get('aliasTitle')):return current
    g=current['geometry'];x,y=g['X'],g['Y']
    control_sequence(lease,[{'action':'click','x':x+145,'y':y+56},
        {'action':'key','key':'ctrl+a'},
        {'action':'paste_text','text':settings['uiLabel']},
        {'action':'screenshot','name':'desktop.png','wait':0}],timings)
    region=[x+60,y+80,300,min(g['HEIGHT']-100,500)]
    for attempt in range(3):
        if attempt:
            capture_screen(timings)
        try:items=measured_read(reader,'ocr',{'path':'/exchange/desktop.png','rect':region},timings)['items']
        except RuntimeError:items=[]
        exact=local_search_matches(items,settings)
        if len(exact)>1:
            raise RuntimeError('Exact conversation search result is missing or ambiguous')
        if not exact:
            result=ask_recovery('conversation','Exact conversation search result is missing or ambiguous',g,current['screen'],
                [{'id':'conversation_candidates',**dict(zip(('x','y','width','height'),region))}])
            if not result or result.get('decision')!='locate' or not result.get('point'):
                raise RuntimeError('Exact conversation search result is missing or ambiguous')
            cx,cy=result['point']['x'],result['point']['y']
        else:
            box=exact[0]['box'];cx=region[0]+sum(p[0] for p in box)/4;cy=region[1]+sum(p[1] for p in box)/4
        # Online suggestions can appear above a local hit after OCR starts.
        # Re-read the results if the pixels behind the click have moved.
        clicked=control('click',{'capture':False,'x':round(cx),'y':round(cy),'leaseId':lease,'searchRegion':region[:3]+[round(cy)-region[1]+1]})
        if clicked.get('clicked') is True:break
    else:
        raise RuntimeError('Conversation search changed before it could be selected')
    current=inspected_view(reader,settings,header_only=True,timings=timings,health=health)
    if not current['ownerVisible']:
        current=model_view(settings,'Conversation title OCR did not match the verified contact',current,header_only=True) or current
    if not current['ownerVisible']:raise RuntimeError('Conversation title did not match verified contact')
    return current


def compose_is_empty(reader, geometry):
    x,y,w,h=(geometry[k] for k in ('X','Y','WIDTH','HEIGHT'))
    return reader.call('blank',{'path':'/exchange/desktop.png',
        'rect':[x+315,y+h-130,w-335,70]})['blank']


def read_composer(lease):
    return control('read_composer',{'leaseId':lease})['text']


def native_prefixes(names):
    return ['@'+name+separator for name in names for separator in ('\u2005',' ')]


class OwnedDraft:
    """Only text written after a verified empty composer belongs to this send."""
    def __init__(self):self.expected=set()
    def expect(self,values):
        # Linux WeChat sometimes adds one leading U+2005 before a native chip.
        self.expected={variant for value in values for variant in (value,'\u2005'+value)}
    def clear(self,current,lease):
        if not self.expected or not current or not current.get('ownerVisible'):return False
        g=current['geometry']
        control('key',{'capture':False,'key':'Escape','leaseId':lease})
        control('click',{'capture':False,'x':g['X']+340,'y':g['Y']+g['HEIGHT']-115,'leaseId':lease})
        result=control('clear_composer',{'leaseId':lease,'expected':sorted(self.expected)})
        if result.get('cleared'):
            self.expected.clear();return True
        return False


def mention_key(name):
    # Used only to locate readable labels; copied native names remain exact.
    value=unicodedata.normalize('NFKC',name).casefold()
    return ''.join(c for c in value if c.isalnum() or c=='_')


def punctuation_name(name):
    return bool(name) and all(unicodedata.category(ch).startswith('P') or ch in '+~^|=$<>' for ch in name)


# Linux client picker at the calibrated desktop scale. A single dot is
# frequently invisible to OCR. Look for the bordered picker anchored above
# the composer, then for a tiny isolated glyph in its label column. This is
# a tentative locator only. The exact native chip must still be copied.
PICKER_SCAN = """
from PIL import Image
import sys,json,hashlib
x,y,w,h=map(int,sys.argv[1:5])
im=Image.open('/exchange/desktop.png').convert('L')
def scan():
    for bottom in range(y+h-142,y+h-135):
        for left in range(x+225,x+300):
            ink=im.getpixel((left,bottom))
            if not 180<=ink<=226 or im.getpixel((left-1,bottom))==ink:continue
            right=left+169
            if im.crop((left,bottom,right+1,bottom+1)).getextrema()!=(ink,ink):continue
            for count in range(5,0,-1):
                top=bottom-7-count*32
                edges=[(left,top,right+1,top+1),(left,top,left+1,bottom),(right,top,right+1,bottom)]
                if any(im.crop(b).getextrema()!=(ink,ink) for b in edges):continue
                dots=[]
                labels=[]
                for row in range(count):
                    cy=top+20+32*row
                    label=im.crop((left+36,cy-12,right-11,cy+12)).point(lambda v:255 if v<155 else 0)
                    labels.append(label.tobytes())
                    box=label.getbbox()
                    if box and box[0]<7 and box[1]>=13 and box[2]-box[0]<=4 and box[3]-box[1]<=4:
                        dots.append(cy)
                return dict(region=[left,top,170,bottom-top+1],dots=dots,count=count,
                            page=hashlib.sha256(b''.join(labels)).hexdigest())
print(json.dumps(scan()))
"""


def picker_page(geometry):
    args=[str(geometry[k]) for k in ('X','Y','WIDTH','HEIGHT')]
    return json.loads(run(BASE+['/lsiopy/bin/python3','-c',PICKER_SCAN,*args]))


def punctuation_candidate(reader,geometry,mention,members,lease,rect,before,timings):
    name=mention['name']
    owners={m['username'] for m in members or [] if name in [m['name'],*(m.get('mentionNames') or [])]}
    if owners!={mention['username']}:raise native_quote.MentionUnavailable('Exact @ member candidate is missing or ambiguous')
    seen=set()
    for attempt in range(8):
        page=picker_page(geometry)
        if not page or page['page'] in seen:break
        seen.add(page['page'])
        left,top,width,height=page['region']
        rows=set(page['dots'] if name=='.' else [])
        if not rows:
            items=measured_read(reader,'ocr',{'path':'/exchange/desktop.png','rect':rect,
                'beforePath':'/exchange/'+before.name},timings)['items']
            for item in items:
                box=item.get('box',[])
                if item['text'].strip()!=name or item.get('score',0)<.8 or len(box)!=4:continue
                cx=rect[0]+sum(p[0] for p in box)/4
                cy=rect[1]+sum(p[1] for p in box)/4
                if left+34<=cx<left+width-6 and top+4<=cy<top+height-4:
                    rows.add(top+20+32*int((cy-top-4)//32))
        if len(rows)>1:break
        if rows:
            return {'point':(left+52,rows.pop()),'region':page['region'],
                    'requiresChipCheck':True,'exactNativeName':True}
        if page['count']<5 or attempt==7:break
        # Wheel only inside the verified picker. Never use Return to select.
        run(BASE+['xdotool','mousemove',str(left+85),str(top+85)])
        control('scroll',{'leaseId':lease,'direction':'down','count':1})
    raise native_quote.MentionUnavailable('Exact @ member candidate is missing or ambiguous')


def mention_candidate(items, mention, members=None, render_names=None, *, popup_bottom=None):
    """Resolve one visible label to one member, never by nickname alone.

    Readable labels can identify one account. A sole row from a uniquely named
    full-name search may be selected tentatively even when its text is unreadable,
    but its complete native chip must then be copied and checked immediately,
    before any body is appended. Sending is always separate.
    """
    names=list(dict.fromkeys([mention['name'],*(render_names or [])]))
    keys={mention_key(name) for name in names}
    def owners(predicate):
        return {member['username'] for member in members or [] if any(predicate(name)
            for name in [member['name'],*(member.get('mentionNames') or [])])}
    def unique(predicate):
        return bool(members) and owners(predicate)=={mention['username']}
    def matches(item):
        if item.get('score',0)<.8:return False
        label=item['text'].strip();key=mention_key(label)
        if not key:return False
        if key in keys:
            return unique(lambda name:mention_key(name)==key) if members is not None else label in names
        if members is None:return False
        truncated=re.fullmatch(r'(.+?)(?:\.{2,}|…+)',label)
        if truncated:
            prefix=mention_key(truncated.group(1))
            return len(prefix)>=4 and any(k.startswith(prefix) for k in keys) \
                and unique(lambda name:mention_key(name).startswith(prefix))
        return False
    candidates=[item for item in items if matches(item)]
    if len(candidates)>1 and popup_bottom is not None and unique(lambda alias:alias==mention['name']):
        # New messages can move history while the picker opens, so screenshot
        # differencing also returns old sender labels. The one-row full-name
        # picker is anchored immediately above the editor. A tentative click
        # here still requires the exact native chip and unique roster owner.
        anchored=[]
        for item in candidates:
            box=item.get('box',[])
            if len(box)!=4 or any(len(point)!=2 for point in box):continue
            left,right=min(p[0] for p in box),max(p[0] for p in box)
            top,bottom=min(p[1] for p in box),max(p[1] for p in box)
            if right>left and 0<bottom-top<=40 and popup_bottom-40<=top<bottom<=popup_bottom:
                anchored.append(item)
        if len(anchored)==1:
            return {**anchored[0],'requiresChipCheck':True,'exactNativeName':True}
    if not candidates and len(items)==1 and unique(lambda alias:alias==mention['name']):
        # A full-name search may locate a row whose decorative Unicode OCR
        # cannot read. Its box is only a tentative click target: the exact
        # native Unicode name and its unique roster owner must be copied and
        # checked before any reply text is appended, regardless of verify=False.
        item=items[0];box=item.get('box',[])
        if len(box)==4 and all(len(point)==2 for point in box) \
                and max(p[0] for p in box)>min(p[0] for p in box) \
                and max(p[1] for p in box)>min(p[1] for p in box):
            return {**item,'requiresChipCheck':True,'exactNativeName':True}
    if len(candidates)!=1:raise native_quote.MentionUnavailable('Exact @ member candidate is missing or ambiguous')
    return candidates[0]


def select_mention(reader, current, mention, lease, render_names=None, members=None, *, draft=None, verify=True,timings=None,allow_quote=False):
    name=mention['name']
    x,y,w,h=(current['geometry'][k] for k in ('X','Y','WIDTH','HEIGHT'))
    # A failed previous attempt can leave the popup visible even after its draft
    # is removed. Close it before capturing the baseline used to detect new rows.
    before=EXCHANGE/('mention-before-'+lease+'.png')
    try:
        if draft:draft.expect(['@','@'+name])
        control_sequence(lease,[{'action':'click','x':x+w-30,'y':y+200},
            {'action':'screenshot','name':before.name,'wait':0},
            {'action':'click','x':x+340,'y':y+h-115},
            {'action':'key','key':'at','wait':.38},
            {'action':'paste_text','text':name,'wait':.58},
            {'action':'screenshot','name':'desktop.png','wait':0}],timings,mention=mention)
        # Only new popup labels above the editor count, not names in history.
        height=min(h-220,520)
        rect=[x+60,y+h-140-height,w-60,height]
        items=[]
        if punctuation_name(name):
            candidate=punctuation_candidate(reader,current['geometry'],mention,members,lease,rect,before,timings)
        else:
            try:
                items=measured_read(reader,'ocr',{'path':'/exchange/desktop.png','rect':rect,
                    'beforePath':'/exchange/'+before.name},timings)['items']
                candidate=mention_candidate(items,mention,members,render_names,popup_bottom=rect[3])
            except RuntimeError as error:
                if allow_quote and isinstance(error,native_quote.MentionUnavailable):raise
                result=ask_recovery('mention',error,current['geometry'],current['screen'],
                    [{'id':'mention_candidates','x':rect[0],'y':rect[1],'width':rect[2],'height':rect[3]}],
                    observations={'ocrItems':items,'members':members or [],'renderNames':render_names or [name],
                        'beforeScreenshot':str(before)})
                if not result or result.get('decision')!='locate' or not result.get('point'):raise
                owners={member['username'] for member in members or [] if name in
                    [member['name'],*(member.get('mentionNames') or [])]}
                if owners!={mention['username']}:raise RuntimeError('Model candidate must identify one current member')
                point=result['point'];relative=[point['x']-rect[0],point['y']-rect[1]]
                candidate={'box':[relative]*4,'requiresChipCheck':True,'exactNativeName':True}
        names=render_names or [name]
        if draft:draft.expect(['@'+name,*native_prefixes(names)])
        # Refocus the editor without replacing the selected native mention.
        if 'region' in candidate:
            cx,cy=candidate['point']
            if not control('click',{'leaseId':lease,'x':cx,'y':cy,'searchRegion':candidate['region']})['clicked']:
                raise RuntimeError('Native @ picker changed before selection')
            control('click',{'leaseId':lease,'x':x+340,'y':y+h-115,'capture':False})
        else:
            box=candidate['box']
            control_sequence(lease,[{'action':'click','x':round(rect[0]+sum(p[0] for p in box)/4),
                'y':round(rect[1]+sum(p[1] for p in box)/4)},
                {'action':'click','x':x+340,'y':y+h-115}],timings)
        if not verify and not candidate.get('requiresChipCheck'):return
        copied=read_composer(lease).removeprefix('\u2005')
        selected_names=[label for label in names if copied.startswith('@'+label) and copied[len(label)+1:]
                        and all(c in ' \u2005' for c in copied[len(label)+1:])]
        if candidate.get('exactNativeName'):
            # Spaces or a Tab following a typed @ are not a native selection.
            selected_names=[label for label in names if copied=='@'+label+'\u2005'
                and {member['username'] for member in members or []
                     if label in [member['name'],*(member.get('mentionNames') or [])]}=={mention['username']}]
        elif candidate.get('requiresChipCheck'):
            selected_names=[label for label in selected_names if {member['username'] for member in members or []
                if any(mention_key(alias)==mention_key(label) for alias in [member['name'],*(member.get('mentionNames') or [])])}=={mention['username']}]
        if not selected_names:
            if draft and candidate.get('requiresChipCheck') and copied in native_prefixes(
                    [name for member in members or [] for name in [member['name'],*(member.get('mentionNames') or [])]]):
                # A tentative click created this exact, roster-known chip.
                # Recovery may remove it only while it remains unchanged;
                # unrelated text or a manually extended draft is not owned.
                draft.expect([copied])
            raise native_quote.MentionUnavailable('Native @ member selection could not be confirmed')
        return copied
    finally:
        before.unlink(missing_ok=True)


def review_failure(reader, settings, error, delivery=None):
    with recovery_scope(settings,delivery):
        return _review_failure(reader,settings,error,delivery)


def _review_failure(reader, settings, error, delivery=None):
    """Inspect locally; spend model budget only if inspection itself fails."""
    if isinstance(error,ReaderConnectionError):raise error
    screen=control('screenshot',{})['screenshot']
    folder=STATE/'recovery';folder.mkdir(parents=True,exist_ok=True,mode=0o700)
    name=(delivery or {}).get('id','transport')+'-'+str(time.time_ns())
    saved=folder/(name+'.png');shutil.copyfile(screen,saved)
    try:
        current=inspected_view(reader,settings,full=True)
    except DesktopSecurityError:
        save_json(folder/(name+'.json'),{'error':str(error)[:300],'screenshot':str(saved),'status':'security_or_login'})
        raise
    except DesktopWindowUnavailableError as inspect_error:
        save_json(folder/(name+'.json'),{'error':str(error)[:300],'screenshot':str(saved),
            'status':'window_unavailable','inspectionError':str(inspect_error)})
        return None
    except ReaderConnectionError:raise
    except Exception as inspect_error:
        if RECOVERY.get() is None:
            save_json(folder/(name+'.json'),{'error':str(error)[:300],'screenshot':str(saved),'status':'unresolved','inspectionError':str(inspect_error)[:200]})
            return None
        try:geometry=window_geometry()
        except Exception:
            width,height=struct.unpack('>II',Path(screen).read_bytes()[16:24])
            geometry={'X':0,'Y':0,'WIDTH':width,'HEIGHT':height}
        decision=ask_recovery('recover',inspect_error,geometry,str(saved))
        if not decision or decision.get('decision')!='retry':
            save_json(folder/(name+'.json'),{'error':str(error)[:300],'screenshot':str(saved),'status':'model_unresolved'})
            return None
        current=inspected_view(reader,settings,full=True)
    save_json(folder/(name+'.json'),{'error':str(error)[:300],'screenshot':str(saved),'status':'inspected',
        'recipientVisible':current['ownerVisible'],'sendButtonCount':len(current['sendButtons'])})
    print(json.dumps({'event':'screenshot-recheck','delivery':(delivery or {}).get('id'),'recipientVisible':current['ownerVisible']}),flush=True)
    return current


def confirm_delivery(reader,settings,delivery,seconds):
    deadline=time.monotonic()+seconds
    timings={'verifyChecks':0,'verifyLockWaitMs':0.0,'verifyRpcMs':0.0,'verifyWaitMs':0.0}
    while True:
        started=time.monotonic()
        verified=reader.call('verify',{'wait':False})
        call=verified.get('_rpcTiming',{})
        timings['verifyChecks']+=1
        timings['verifyLockWaitMs']+=call.get('lockWaitMs',0)
        timings['verifyRpcMs']+=call.get('rpcMs',(time.monotonic()-started)*1000)
        if 'verifyQueryMs' in verified:
            timings['verifyQueryMs']=timings.get('verifyQueryMs',0.0)+verified['verifyQueryMs']
        if not verified.get('pending'):
            started=time.monotonic()
            bridge_call('receipt',{'id':delivery['id'],'leaseId':delivery['leaseId'],'status':'sent',
                'uiLabel':settings['uiLabel'],'database':verified['database']})
            record_done(delivery)
            timings['receiptMs']=(time.monotonic()-started)*1000
            return {key:round(value,3) for key,value in timings.items()}
        if time.monotonic()>=deadline:raise ReceiptUnmatched('No matching outgoing confirmation; retained without resending')
        started=time.monotonic()
        time.sleep(.2)
        timings['verifyWaitMs']+=(time.monotonic()-started)*1000


def deliver(reader, settings, delivery, health=None):
    settings={**settings,'uiLabel':delivery.get('uiLabel',settings['uiLabel'])}
    route=next((c for c in json.loads(BRIDGE_CONFIG.read_text())['contacts'] if c['peerId']==delivery.get('peerId')),None) if delivery.get('peerId') else None
    if route:settings={**settings,**route}
    with recovery_scope(settings,delivery):
        return _deliver(reader,settings,delivery,health)


def _deliver(reader, settings, delivery, health=None):
    lease=delivery['leaseId'];attempted=False;draft_ready=False;expected_draft=None;owned=OwnedDraft()
    quote=None
    started=time.monotonic();composed=None;clicked=None
    timings={}
    for attempt in range(2):
        try:
            phase=time.perf_counter()
            current=ensure_owner(reader,settings,lease,timings=timings,health=health)
            timings['locateMs']=round((time.perf_counter()-phase)*1000)
            if not draft_ready:
                if not compose_is_empty(reader,current['geometry']):
                    raise RuntimeError('Existing WeChat draft was preserved; inspect before sending')
                phase=time.perf_counter()
                prepared=measured_read(reader,'prepare',{'delivery':delivery},timings)
                record_prepared(delivery,prepared)
                timings['prepareMs']=round((time.perf_counter()-phase)*1000)
                g=current['geometry'];x,y,w,h=(g[k] for k in ('X','Y','WIDTH','HEIGHT'))
                if delivery['kind']=='text':
                    requested=delivery.get('mention');mention=prepared.get('mention')
                    if bool(requested)!=bool(mention) or requested and mention.get('username')!=requested['username']:
                        raise RuntimeError('The @ member identity differs from the current address book')
                    names=prepared.get('mentionNames') or ([mention['name']] if mention else [])
                    if RECOVERY.get() is not None:
                        # prepare may refresh a nickname while retaining its account ID.
                        RECOVERY.get()['delivery']['mention']=mention
                        RECOVERY.get()['settings']['members']=prepared.get('mentionMembers') or settings.get('members',[])
                    phase=time.perf_counter()
                    fallback=bool(mention) and native_quote.eligible(delivery,settings)
                    members=prepared.get('mentionMembers',settings.get('members')) or []
                    def append_reviewed(native, quoted=False):
                        prefixes=native_prefixes(names) if native else ['']
                        expected=[prefix+delivery['text'] for prefix in prefixes]
                        owned.expect([*prefixes,*expected])
                        composer={'leaseId':lease,'text':delivery['text']}
                        if not native and not quoted:composer['focus']=[x+340,y+h-115]
                        paste_start=time.perf_counter()
                        copied=control('append_composer',composer)['text']
                        add_elapsed(timings,'pasteVerifyMs',paste_start)
                        if native:copied=copied.removeprefix('\u2005')
                        if copied not in expected:
                            # Recover only a known native chip with our exact
                            # reviewed text. Leave any unrelated edit alone.
                            if native and fallback and any(copied=='@'+label+'\u2005'+delivery['text']
                                    for m in members for label in [m['name'],*(m.get('mentionNames') or [])]):
                                owned.expect([copied])
                                raise native_quote.MentionUnavailable('Wrong native chip before send')
                            raise RuntimeError('Pasted draft differs from the reviewed reply')
                        owned.expect([copied])
                        return copied
                    try:
                        if mention:
                            select_mention(reader,current,mention,lease,names,members,draft=owned,
                                           verify=False,timings=timings,allow_quote=fallback)
                        timings['mentionMs']=round((time.perf_counter()-phase)*1000)
                        expected_draft=append_reviewed(mention)
                    except native_quote.MentionUnavailable:
                        if not fallback or attempted or quote is not None:raise
                        quote=native_quote.QuoteAttempt(delivery)
                        current=view(reader,settings,header_only=True)
                        if not current['ownerVisible'] or current['geometry']!=g or not owned.clear(current,lease):
                            raise RuntimeError('Cannot safely remove the native mention draft')
                        quote.check()
                        source=bridge_call('begin-native-quote',{'leaseId':lease})
                        if source['actorId']!=mention['username'] or source['roomId']!=settings['username']:
                            raise RuntimeError('Quote target changed')
                        current=view(reader,settings,header_only=True)
                        if not current['ownerVisible'] or current['geometry']!=g or not compose_is_empty(reader,g):
                            raise RuntimeError('Unable to confirm an empty composer for quote')
                        quote.select(reader,g,{**source,'names':names})
                        control('click',{'x':x+340,'y':y+h-124,'capture':False,'leaseId':lease})
                        timings['quoteFallback']=True
                        expected_draft=append_reviewed(None,quoted=True)
                        timings['quoteComposeMs']=round((time.perf_counter()-phase)*1000)
                else:
                    phase=time.perf_counter()
                    control('click',{'capture':False,'x':x+340,'y':y+h-115,'leaseId':lease})
                    control('paste_file',{'capture':False,'path':delivery['desktopPath'],'leaseId':lease})
                    timings['pasteVerifyMs']=round((time.perf_counter()-phase)*1000)
                draft_ready=True
            elif delivery['kind']=='text' and read_composer(lease).removeprefix('\u2005')!=expected_draft:
                raise RuntimeError('Draft changed during recovery; retained without overwriting')
            phase=time.perf_counter()
            full=health is not None and time.monotonic()-health['last']>=30
            ready=inspected_view(reader,settings,full=full,timings=timings,health=health)
            if not ready['ownerVisible'] or len(ready['sendButtons'])!=1:
                if not quote:ready=model_view(settings,'Recipient or Send button could not be confirmed by OCR',ready) or ready
            if not ready['ownerVisible']:raise RuntimeError('Recipient changed before sending')
            if len(ready['sendButtons'])!=1:raise RuntimeError('Send button is missing or ambiguous')
            cx,cy=ready['sendButtons'][0]
            if not measured_read(reader,'green',{'path':'/exchange/desktop.png','point':[cx,cy]},timings)['enabled']:
                raise RuntimeError('WeChat Send button is not enabled')
            timings['preflightMs']=round((time.perf_counter()-phase)*1000)
            timings['preflightFullInspection']=bool(ready.get('fullInspection',full))
            # Crash on either side of the click is treated as uncertain. The
            # original watermark is durable before the UI may send anything.
            if quote:
                if ready['geometry']!=g:raise RuntimeError('Quote window changed')
                quote.verify(reader,g)
                verification=measured_read(reader,'prepare-quote',{'source':quote.source},timings)
                record_prepared(delivery,verification)
                quote.check()
            record_attempted(delivery)
            composed=time.monotonic();attempted=True
            if RECOVERY.get() is not None:RECOVERY.get()['attempted']=True
            try:
                if quote:
                    native_quote.checked_click(lease,(cx,cy),[x+317,y+h-99,w-320,96])
                else:
                    control('click',{'capture':False,'x':cx,'y':cy,'leaseId':lease})
            except RuntimeError as denied:
                # These errors originate in control's ui-access check, before
                # it executes xdotool. A rejected authorization is not a click.
                if str(denied) in ('Desktop lease expired or was cancelled',
                        'Desktop delivery is not authorized for UI actions',
                        'Desktop is reserved by another conversation operation'):
                    attempted=False
                    if RECOVERY.get() is not None:RECOVERY.get()['attempted']=False
                raise
            clicked=time.monotonic()
            remaining=max(0,delivery['leaseUntil']/1000-time.time()-3) if delivery.get('leaseUntil') else 12
            if delivery['kind']=='image':remaining=min(remaining,5)
            confirmation=confirm_delivery(reader,settings,delivery,remaining) or {}
            print(json.dumps({'event':'sent','kind':delivery['kind'],'serverAcknowledged':True,
                'composeMs':round((composed-started)*1000),'confirmMs':round((time.monotonic()-clicked)*1000),
                'totalMs':round((time.monotonic()-started)*1000),'recovered':attempt>0,**timings,**confirmation}),flush=True)
            return True
        except Exception as exc:
            fatal=isinstance(exc,DesktopSecurityError)
            inspect_media_receipt=(delivery['kind'] in ('image','video') and clicked is not None and isinstance(exc,ReceiptUnmatched))
            if not fatal:
                # Reserve the single bounded recovery before taking a slow
                # screenshot/OCR, rather than trying to renew an expired lease.
                try:
                    extended=bridge_call('extend-delivery',{'leaseId':lease}).get('delivery')
                    if extended:delivery=extended
                except Exception:
                    pass  # The failure receipt keeps an expired task terminal.
            if isinstance(exc,DesktopWindowMinimizedError) and not attempted and attempt==0:
                try:
                    control('restore_window',{'leaseId':lease})
                    inspected_view(reader,settings,full=True,timings=timings,health=health)
                    print(json.dumps({'event':'window-restored','during':'delivery','delivery':delivery['id'],
                        'usesModel':False}),flush=True)
                    continue
                except DesktopSecurityError as security:
                    exc=security;fatal=True
                except Exception as restore_error:exc=restore_error
            try:
                if quote:
                    # The original attempt owns this delivery, even after timeout.
                    # Never re-enter the picker or replay Quote.
                    inspected=({'ownerVisible':True} if attempted else
                               view(reader,settings,header_only=True)) if not fatal else None
                else:
                    inspected=None if fatal or isinstance(exc,ReaderConnectionError) else review_failure(reader,settings,exc,delivery)
            except DesktopSecurityError as security:
                inspected=None;exc=security;fatal=True
            except ReaderConnectionError as connection_error:
                inspected=None;exc=connection_error
            except Exception:
                inspected=None
            if not fatal and inspected:
                try:
                    if attempted:
                        # Only re-read acknowledgements. Never repeat the send click.
                        confirmation=confirm_delivery(reader,settings,delivery,3 if inspect_media_receipt and delivery['kind']=='image' else 15) or {}
                        print(json.dumps({'event':'sent','kind':delivery['kind'],'serverAcknowledged':True,'recovered':True,**timings,**confirmation}),flush=True)
                        return True
                    if attempt==0 and not quote:
                        if not draft_ready and expected_draft is not None and inspected['ownerVisible']:
                            draft_ready=read_composer(lease).removeprefix('\u2005')==expected_draft
                        if draft_ready or owned.clear(inspected,lease):
                            continue
                except Exception as recovery_error:
                    exc=recovery_error
            if not fatal and not attempted and owned.expected and inspected:
                try:
                    if owned.clear(inspected,lease):
                        print(json.dumps({'event':'owned-draft-cleared','delivery':delivery['id']}),flush=True)
                except Exception as cleanup_error:
                    print(json.dumps({'event':'owned-draft-retained','delivery':delivery['id'],
                        'error':str(cleanup_error)[:200]}),flush=True)
            if quote and quote.opened and not attempted and not fatal:
                try:
                    current=view(reader,settings,header_only=True)
                    if current['ownerVisible'] and current['geometry']==g:
                        quote.dismiss(reader,g)
                except Exception:
                    print(json.dumps({'event':'quote-preview-retained','id':delivery['id']}),flush=True)
            receipt={'id':delivery['id'],'leaseId':lease,
                'status':'uncertain' if attempted else 'rejected','uiLabel':settings['uiLabel'],
                'error':str(exc)[:240]+'; reviewed reply retained for recovery'}
            if inspect_media_receipt and inspected and inspected['ownerVisible'] and isinstance(exc,ReceiptUnmatched):
                try:editor_cleared=compose_is_empty(reader,inspected['geometry'])
                except Exception:editor_cleared=False
                if editor_cleared:receipt['receiptIssue']=delivery['kind']+'-unmatched'
            try:
                result=bridge_call('receipt',receipt)
            finally:
                if fatal:raise exc
            if receipt.get('receiptIssue') and result.get('mediaReceiptDeferredAt') is not None:
                print(json.dumps({'event':delivery['kind']+'-receipt-deferred','delivery':delivery['id'],
                    'totalMs':round((time.monotonic()-started)*1000)}),flush=True)
                return False
            if attempted:
                issue=UncertainDelivery(str(exc));issue.delivery_id=delivery['id'];raise issue
            record_done(delivery)
            print(json.dumps({'event':'delivery-retained','id':delivery['id'],'error':str(exc)[:200]}),flush=True)
            if isinstance(exc,ReaderConnectionError):raise exc
            return False


def incoming_args(event,settings):
    route=event.get('route',{})
    args={'peerId':route.get('peerId',settings.get('ownerPeerId')),'uiLabel':route.get('uiLabel',settings.get('uiLabel')),
          'sourceMessageId':event['sourceMessageId'],'text':event['text'],'database':event['database']}
    for key in ('actor','replyTo','contextOnly','self'):
        if key in event:args[key]=event[key]
    if args.get('replyTo',{}).get('media',{}).get('localPath'):
        args['replyTo']={**args['replyTo'],'media':{**args['replyTo']['media'],
            'localPath':str(EXCHANGE/Path(args['replyTo']['media']['localPath']).relative_to('/exchange'))}}
    if event.get('unavailable'):args['unavailableMedia']=event['kind']
    if event.get('media'):
        media=dict(event['media'])
        if media.get('localPath'):media['localPath']=str(EXCHANGE/Path(media['localPath']).relative_to('/exchange'))
        args['media']=media
    if event.get('attachmentPath'):
        host=EXCHANGE/Path(event['attachmentPath']).relative_to('/exchange')
        args['attachment']={'kind':event['kind'],'path':str(host)}
    return args


def accept_events(events,settings):
    if not events:return
    bridge_call('incoming-batch',{'messages':[incoming_args(e,settings) for e in events]})
    for event in events:
        if event.get('kind')=='video':
            try:VIDEO_DOWNLOADS.observe(event)
            except Exception as error:
                print(json.dumps({'event':'video-request-skipped','error':type(error).__name__}),flush=True)


def ingest(reader, settings, timings=None):
    sleep=sleep_status(DATA)
    batch=reader.call('poll',{'pauseGroups':sleep['sleeping'],'groupsSince':int(sleep['groupsSince']/1000),'continuousRoomIds':bridge_call('processor-rooms',{}).get('rooms',[])})
    if timings is not None:
        rpc=batch.get('_rpcTiming',{})
        for key in ('lockWaitMs','rpcMs'):
            if key in rpc:timings['poll'+key[:1].upper()+key[1:]]=rpc[key]
    register_routes(batch.get('routes',[]))
    accept_events(batch['events'],settings)
    # Commit received metadata before any optional, potentially slow decoding.
    save_json(STATE/'cursor.json',batch['cursor'])
    return len(batch['events'])


def ingest_media(reader, settings):
    requests=bridge_call('media-requests',{}).get('sources',[])
    # Only one decode per pass. The reader queue lets waiting verification and
    # message polling run between media jobs without interleaving stdio.
    if requests:
        source=requests[0]
        try:
            event=reader.call('resolve-media',{'source':source})
            if event:accept_events([event],settings)
        except Exception as exc:
            print(json.dumps({'event':'media-refresh-failed','error':type(exc).__name__}),flush=True)
        finally:bridge_call('media-request-finished',{'source':source})
    else:
        batch=reader.call('poll-media')
        accept_events(batch.get('events',[]),settings)
        if 'cursor' in batch:save_json(STATE/'cursor.json',batch['cursor'])


def receive_loop(reader,settings,stopped,failures,progress=None):
    previous_started=None;previous_media_ms=0
    try:
        while not stopped.is_set():
            started=time.monotonic();timings={}
            gap_ms=round((started-previous_started)*1000) if previous_started is not None else None
            count=ingest(reader,settings,timings)
            if progress:progress.polled()
            poll_ms=round((time.monotonic()-started)*1000)
            # Report slow empty passes too: otherwise the next received batch
            # cannot distinguish late DB visibility from a stalled receiver.
            if count or poll_ms>=2000 or (gap_ms is not None and gap_ms>=2000):
                print(json.dumps({'event':'incoming' if count else 'receive-slow',
                    'count':count,'pollMs':poll_ms,'pollGapMs':gap_ms,
                    'previousMediaMs':previous_media_ms,**timings}),flush=True)
            previous_started=started;previous_media_ms=0
            if not stopped.is_set():
                media_started=time.monotonic();ingest_media(reader,settings)
                previous_media_ms=round((time.monotonic()-media_started)*1000)
            stopped.wait(.5)
    except Exception as exc:failures.put(exc);stopped.set()


def alert(error, settings):
    reason=str(error)[:300];screen=getattr(error,'screenshot',None)
    kind=getattr(error,'kind','failure')
    value={'id':str(time.time_ns()),'reason':reason,'kind':kind,'notificationDeliveryVersion':1,
           'detectedAt':datetime.now().astimezone().isoformat()}
    # Commit the block independently of screenshots, which may be the component
    # that has failed. Technical uncertainty stops sending, not durable intake.
    try:
        action='pause' if kind in ('security','logout') else 'hold-sending'
        args={'reason':reason,'kind':kind}
        if screen:args['screenshotPath']=screen
        if getattr(error,'delivery_id',None):args['deliveryId']=error.delivery_id
        result=bridge_call(action,args)
        value.update(result.get('alert') or result.get('hold') or {})
    except Exception as exc:value['pauseError']=type(exc).__name__
    try:
        if not screen:screen=control('screenshot',{})['screenshot']
    except Exception as exc:value['screenshotError']=type(exc).__name__
    if screen:value.setdefault('screenshotPath',screen)
    save_json(STATE/'alert.json',value)
    if kind=='logout' and settings.get('loginRecovery',{}).get('enabled'):
        value['notification']={'status':'local-login-recovery','channel':channel_label(settings.get('securityNotifications') or {})}
    elif kind in ('security','logout'):
        try:value['notification']=notify_control(value,settings['securityNotifications'])
        except Exception as exc:
            value['notification']={'channel':channel_label(settings.get('securityNotifications') or {}),'status':'failed','error':str(exc)[:200]}
    else:value['notification']={'status':'existing-server-monitor'}
    save_json(STATE/'alert.json',value)
    print('ERROR 微信'+('自动操作' if kind in ('security','logout') else '发送')+'已暂停：'+reason+
          '；'+channel_label(settings.get('securityNotifications') or {})+'：'+value['notification']['status'],file=sys.stderr,flush=True)


def record_prepared(delivery,prepared):
    checkpoint=prepared.get('verification')
    if not isinstance(checkpoint,dict):raise RuntimeError('Durable send verification checkpoint missing; send was not attempted')
    durable_json(STATE/'deliveries'/(delivery['id']+'.json'),
        {'version':1,'id':delivery['id'],'leaseId':delivery['leaseId'],
         'phase':'prepared','verification':checkpoint})


def record_attempted(delivery):
    path=STATE/'deliveries'/(delivery['id']+'.json')
    value=json.loads(path.read_text())
    if value['leaseId']!=delivery['leaseId']:raise RuntimeError('Send checkpoint lease mismatch')
    value.update(phase='attempted',attemptedAt=int(time.time()*1000))
    value['verification']['attemptedAt']=time.time()
    durable_json(path,value)


def record_done(delivery):
    try:(STATE/'deliveries'/(delivery['id']+'.json')).unlink(missing_ok=True)
    except OSError as exc:
        # A successfully committed receipt must not be downgraded merely
        # because its redundant local journal could not be removed.
        print(json.dumps({'event':'journal-cleanup-pending','id':delivery['id'],'error':str(exc)[:200]}),flush=True)


def reconcile_deliveries(reader):
    """Read-only recovery from the exact pre-click watermark, never re-prepare."""
    pending=bridge_call('pending-reconciliation',{}).get('deliveries',[])
    recovered=0;deadline=time.monotonic()+55
    for delivery in pending:
        if time.monotonic()>=deadline:break
        path=STATE/'deliveries'/(delivery['id']+'.json')
        if not path.exists():continue  # Legacy uncertainty lacks a trusted baseline.
        try:
            value=json.loads(path.read_text())
            if value.get('phase')!='attempted' or value.get('leaseId')!=delivery.get('leaseId'):continue
            verified=reader.call('reconcile',{'checkpoint':value['verification']},timeout=30)
            if verified.get('pending'):continue
            bridge_call('reconcile-receipt',{'id':delivery['id'],'leaseId':delivery['leaseId'],
                'status':'sent','uiLabel':delivery['uiLabel'],'database':verified['database']})
            record_done(delivery);recovered+=1
            print(json.dumps({'event':'delivery-reconciled','id':delivery['id'],'serverAcknowledged':True}),flush=True)
        except Exception as exc:
            # A malformed/legacy checkpoint or removed member is isolated to
            # this delivery. Broken reader IPC still goes through supervision.
            if any(term in str(exc) for term in ('Read-only worker stopped','worker timed out',
                    'worker input timed out','Reader response order','Broken pipe')):raise
            print(json.dumps({'event':'reconciliation-retained','id':delivery['id'],
                'error':str(exc)[:300]}),flush=True)
    return recovered


def generation_preflight(reader,settings,health):
    """One local inspection requested by an active generation, never idle OCR."""
    app=DATA/'app';folder=app/'ui-preflight'
    paths=list(folder.glob('*.json')) if folder.is_dir() else []
    if not paths:return
    now=time.time()*1000
    account=json.loads(BRIDGE_CONFIG.read_text()).get('accountId')
    requested=[]
    for path in paths:
        pending=False
        try:
            if path.is_symlink() or path.stat().st_size>4096:continue
            hint=json.loads(path.read_text())
            if not isinstance(hint,dict):continue
            identifier=hint.get('jobId')
            if not isinstance(identifier,str) or not re.fullmatch(r'[0-9a-f-]{36}',identifier) or path.stem!=identifier:continue
            if hint.get('schemaVersion')!=1 or not account or hint.get('accountId')!=account:continue
            created,expires=hint.get('requestedAt'),hint.get('expiresAt')
            if type(created) not in (int,float) or type(expires) not in (int,float) or not now-20000<=created<=now or not now<expires<=created+20000:continue
            status=json.loads((app/'jobs'/identifier/'status.json').read_text())
            if not isinstance(status,dict) or status.get('state')!='running':continue
            if (app/'jobs'/identifier/'stop').exists():continue
            requested.append(path)
            pending=True
        except (OSError,ValueError,TypeError):
            continue
        finally:
            if not pending:path.unlink(missing_ok=True)
    if not requested:return
    # Retain fresh requests until half of the 30s inspection lifetime is spent.
    # This overlaps the replacement scan (typically 6-7s) with generation/review
    # instead of consuming the hint and blocking on expiry at delivery time.
    # One attempt per hint, shared across jobs; send freshness stays at 30s.
    if 0<=time.monotonic()-health.get('last',0)<15:return
    for path in requested:path.unlink(missing_ok=True)
    timings={}
    try:
        # This optional early path must never call model recovery or select a
        # conversation. A later send still performs its own target/button checks.
        current=view(reader,settings,full=True)
        timings=current.get('timing',{})
        if current.get('fullInspection'):
            health.update(last=current['capturedAt'],lastWindowCheck=current['capturedAt'],failures=0)
        print(json.dumps({'event':'security-check','during':'generation','jobs':len(requested),**timings}),flush=True)
    except (DesktopSecurityError,ReaderConnectionError):
        health['last']=0.0
        raise
    except Exception as error:
        health['last']=0.0
        print(json.dumps({'event':'generation-preflight-deferred','error':type(error).__name__}),flush=True)


def poll_status():
    """Only status is repeatable. Never retry a delivery, UI action or receipt."""
    for attempt in range(3):
        try:return bridge_call('status',{})
        except RuntimeError as exc:
            locked=str(exc) in ('database is locked','database table is locked')
            timed_out=str(exc)=='Desktop bridge response timed out; operation was not replayed'
            if not (locked or timed_out) or attempt >= (1 if timed_out else 2):raise
            print(json.dumps({'event':'status-read-delayed','reason':'locked' if locked else 'timeout',
                              'attempt':attempt+1}),flush=True)
            time.sleep((.2,.6)[attempt])


def send_cycle(reader,settings,health):
    """Batch chat through the database; inspect the GUI when sending needs it."""
    if deployment_held():return .2
    status=poll_status()
    if status.get('receivePaused',False):return None
    if status.get('sendPaused',status.get('paused')):return .5
    manual_revision=(status.get('manualControl') or {}).get('revision')
    with ui_session(blocking=False) as available:
        if available:
            # The browser can acquire and release control after status was
            # sampled. Re-read its durable state under the shared UI lock,
            # without adding a second bridge RPC to every idle cycle.
            try:manual=json.loads((DATA/'manual-control.json').read_text())
            except FileNotFoundError:manual=None
            if manual is not None:
                if not isinstance(manual,dict) or type(manual.get('active')) is not bool or not isinstance(manual.get('sessionId'),str):
                    raise RuntimeError('Manual takeover state is invalid; inspect before resuming')
                if manual['active']:return .5
                manual_revision=manual['sessionId']+':'+str(manual.get('endedAt') or '')
            if manual_revision and health.get('manualRevision')!=manual_revision:
                health['last']=0.0;timings={}
                idle_inspected_view(reader,settings,timings=timings,health=health)
                # Only a successful check authorizes the next automatic UI
                # workflow; a failed check must be repeated on the next cycle.
                health['manualRevision']=manual_revision
                print(json.dumps({'event':'security-check','during':'manual-resume',**timings}),flush=True)
            if any(r['status']=='queued' and r['count'] for r in status['outgoing']):
                delivery=bridge_call('next-delivery',{}).get('delivery')
                if delivery and deliver(reader,settings,delivery,health):
                    return 0
            task=VIDEO_DOWNLOADS.next()
            if task:
                route,cover,deadline=task
                try:
                    result=click_download(route,cover,deadline,
                        lambda:view(reader,route,full=True),conversation_label_matches)
                except DesktopSecurityError:
                    raise
                except Exception as error:
                    result=type(error).__name__
                print(json.dumps({'event':'video-download','result':result}),flush=True)
                health['last']=0.0
                return 0
            generation_preflight(reader,settings,health)
            # Incoming chat changes invalidate full-screen OCR caches. Do not
            # rescan every refreshed history while waiting for the next reply.
            # Send preflight still requires a full check within 30 seconds.
            # Idle X11 checks keep minimized-window recovery independent of chat.
            if time.monotonic()-health.get('lastWindowCheck',health['last'])>=20:
                health['lastWindowCheck']=time.monotonic()
                try:
                    geometry=window_geometry()
                    if geometry['WIDTH']<800 or geometry['HEIGHT']<600:
                        raise DesktopLayoutError('WeChat window is too small for the calibrated layout')
                except (DesktopWindowMinimizedError,DesktopLayoutError):
                    timings={}
                    idle_inspected_view(reader,settings,timings=timings,health=health)
                    print(json.dumps({'event':'security-check','during':'window-recovery',**timings}),flush=True)
    return .2


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prepare',action='store_true',help='read-only identity/layout initialization; never sends')
    parser.add_argument('--check',action='store_true',help='check configuration only; no database/model/UI actions')
    options=parser.parse_args()
    settings=json.loads(SETTINGS.read_text())
    if options.check:
        print(json.dumps({'configured':True,'enabled':settings['enabled'],'usesOperationModel':False,
            'modelRecovery':bool(settings.get('modelRecovery',{}).get('enabled'))}));return
    STATE.mkdir(parents=True,exist_ok=True,mode=0o700)
    with (DATA/'transport.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if not options.prepare and not settings['enabled']:return
        backoff=RecoveryBackoff(STATE/'recovery.json')
        def requested_stop(_signum,_frame):
            # A deployment/systemd stop is not a crash-loop attempt. A send
            # journal remains intact for receipt-only reconciliation.
            backoff.stopped()
            raise SystemExit(0)
        previous_term=signal.signal(signal.SIGTERM,requested_stop)
        backoff.wait()
        progress=TransportHealth(DATA/'transport-health.json')
        progress.start()
        database=None;vision=None;stopped=threading.Event();failures=queue.Queue();receiver=None
        try:
            status=poll_status()
            if status.get('receivePaused',False):
                progress.update(phase='paused',receiveEnabled=False,sendBlocked=True,
                    blockKind=(status.get('alert') or {}).get('kind','manual'))
                return
            database=PrivateReader(settings)
            cursorpath=STATE/'cursor.json'
            expected=json.loads(BRIDGE_CONFIG.read_text()).get('database')
            def initialize(current,prepare=False):
                return initialize_reader(current,settings,cursorpath,expected,prepare)
            print('正在初始化本地只读消息服务；不发送消息',flush=True)
            initialized=initialize(database,options.prepare)
            vision=PrivateReader(settings,'vision');reader=ReaderServices(database,vision)
            if options.prepare:
                current=view(reader,settings)
                if not current['ownerVisible']:raise RuntimeError('Select the verified owner conversation before preparation')
                binding={k:initialized['binding'][k] for k in ('accountDirectory','selfUsername','ownerUsername')}
                bridge=json.loads(BRIDGE_CONFIG.read_text());bridge['database']=binding
                save_json(BRIDGE_CONFIG,bridge)
                save_json(STATE/'readiness.json',{'prepared':True,'binding':binding,
                    'usesOperationModel':False,'liveMessagesSent':0,'at':time.time()})
                print(json.dumps({'prepared':True,'liveMessagesSent':0,'ownerVisible':True}));return
            receiver=threading.Thread(target=receive_loop,args=(database,settings,stopped,failures,progress),daemon=True)
            receiver.start();progress.ready()
            print('独立读库收件与界面发送已就绪',flush=True)
            health={'last':0.0,'failures':0};next_reconcile=0.0;next_send=0.0;send_failures=0
            stable_since=time.monotonic()
            while True:
                progress.cycle()
                status=poll_status()
                if status.get('receivePaused',False):
                    progress.update(phase='paused',receiveEnabled=False,sendBlocked=True,
                        blockKind=(status.get('alert') or {}).get('kind','manual'))
                    return
                progress.update(sendBlocked=bool(status.get('sendPaused',status.get('paused'))),
                    blockKind=(status.get('alert') or {}).get('kind'))
                if not failures.empty():
                    failure=failures.get()
                    # Restart the failed reader from its durable cursor. Do not
                    # require a functioning GUI/OCR to restore message intake.
                    progress.update(phase='recovering',receiveEnabled=False,lastError=str(failure)[:300])
                    receiver.join(timeout=3);database.close()
                    progress.begin('reader-initialization',240)
                    database=PrivateReader(settings);initialize(database);reader.database=database
                    stopped.clear();receiver=threading.Thread(target=receive_loop,
                        args=(database,settings,stopped,failures,progress),daemon=True);receiver.start()
                    progress.ready();stable_since=time.monotonic()
                    print(json.dumps({'event':'reader-recovered','cursorPreserved':True}),flush=True)
                now=time.monotonic()
                if now>=next_reconcile:
                    progress.begin('reconciliation',90)
                    reconcile_deliveries(database);next_reconcile=now+30
                if now-stable_since>=120:backoff.healthy()
                if now<next_send:
                    time.sleep(.5);continue
                progress.begin('sending',720)
                try:
                    delay=send_cycle(reader,settings,health)
                    if delay is None:return
                    send_failures=0
                    progress.update(phase='running',lastError=None)
                except DesktopSecurityError:raise
                except UncertainDelivery as exc:
                    alert(exc,settings);delay=.5
                    progress.update(sendBlocked=True,blockKind='failure',lastError=str(exc)[:300])
                except Exception as exc:
                    # A failed screenshot/OCR does not tear down the receiver.
                    # Calls are bounded, and repeated failures back off locally.
                    send_failures+=1;delay=.5
                    cooldown=(5,15,30,60,120,300)[min(send_failures-1,5)]
                    next_send=time.monotonic()+cooldown
                    progress.update(phase='recovering',lastError=str(exc)[:300],recoveryAttempts=send_failures)
                    print(json.dumps({'event':'sender-recovering','attempt':send_failures,
                        'retryInSeconds':cooldown,'error':str(exc)[:300]}),flush=True)
                    vision.close();vision=PrivateReader(settings,'vision');reader.vision=vision
                    health.update(last=0.0,failures=0)
                if delay:time.sleep(delay)
        except DesktopSecurityError as exc:
            if not options.prepare:alert(exc,settings)
            progress.update(phase='paused',receiveEnabled=False,sendBlocked=True,blockKind=exc.kind,lastError=str(exc)[:300])
            # Safety latches remain manual. A clean exit suppresses restart.
        except Exception as exc:
            backoff.failed(str(exc))
            progress.update(phase='recovering',receiveEnabled=False,lastError=str(exc)[:300])
            raise
        finally:
            signal.signal(signal.SIGTERM,previous_term)
            if sys.exc_info()[0] is None:backoff.stopped()
            stopped.set()
            if receiver:receiver.join(timeout=3)
            if database:database.close()
            if vision:vision.close()
            progress.close()


if __name__=='__main__':main()
