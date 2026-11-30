"""Bounded local login recovery authorized by the owner on 2026-11-13.

Only the remembered account's default Login button is clicked. QR and phone
confirmation go to the separately bound control account, never a model.
"""
import json
import re
import subprocess
import time
import uuid
from pathlib import Path
from wechat_gui import DATA, BASE, run, ui_session, bridge_call, native_window_states, screenshot, BRIDGE_CONFIG
from database_operator import PrivateReader, window_geometry, alert, DesktopSecurityError
from deployment_hold import deployment_held
from security_notify import detect_notice, notify_login
from transport_recovery import durable_json

STATE=DATA/'database-state/login-recovery.json'

def read(path,default=None):
    try:return json.loads(path.read_text())
    except FileNotFoundError:return default

def manual():
    value=read(DATA/'manual-control.json',{})
    return value.get('active') is not False if value else False

def classify(items,geometry,account_name):
    x,y,w,h=(geometry[k] for k in ('X','Y','WIDTH','HEIGHT'))
    inside=[]
    for item in items:
        box=item.get('box',[])
        if len(box)!=4 or item.get('score',0)<.8:continue
        cx=sum(p[0] for p in box)/4;cy=sum(p[1] for p in box)/4
        if x<=cx<=x+w and y<=cy<=y+h:inside.append((item,''.join(item['text'].split()),cx,cy))
    text=' '.join(t for _,t,_,_ in inside)
    if (w<650 and re.search(r'验证码|安全验证|安全核验|身份验证|封禁|封停|账号.{0,10}(限制|风险|异常|违规)|辅助验证',text,re.I)) or (detect_notice(items,geometry) or {}).get('kind')=='security':
        return {'stage':'security'}
    # Login text in a chat bubble cannot turn a full chat window into a login screen.
    if (detect_notice(items,geometry) or {}).get('kind')=='logout':return {'stage':'phone'} if w<650 else {'stage':'unknown'}
    if w>=650 or h>750:return {'stage':'chat'}
    if not 240<=w<=600 or not 280<=h<=750:return {'stage':'unknown'}
    if re.search(r'扫码|扫描二维码|Scan.{0,20}(QR|code)|QRcode',text,re.I):return {'stage':'qr'}
    if re.search(r'手机.{0,12}(确认|登录)|在手机上|Confirm.{0,15}(phone|mobile)',text,re.I):return {'stage':'phone'}
    buttons=[(cx,cy) for _,t,cx,cy in inside if t.lower() in ('登录','登入','进入微信','login') and cy>y+h*.55]
    if account_name and any(t==account_name for _,t,_,_ in inside) and len(buttons)==1:
        return {'stage':'login','point':buttons[0]}
    return {'stage':'unknown'}

def advance(state,observation,now):
    """Durable bounded policy, independent of X11/network for offline tests."""
    state=dict(state)
    stage=observation['stage']
    if not state.get('episode') or state.get('stage')=='healthy':
        state={'episode':uuid.uuid4().hex,'attempts':0,'firstAt':now}
    state.update(stage=stage,updatedAt=now)
    action='wait'
    if stage=='login' and state.get('attempts',0)<2 and now-state.get('attemptAt',0)>=300:
        state.update(attempts=state.get('attempts',0)+1,attemptAt=now);action='click'
    if (stage=='unknown' and now-state['firstAt']>=300) or (stage=='login' and state.get('attempts',0)>=2 and now-state.get('attemptAt',now)>=300):
        state['stage']='unavailable'
        if state.get('notifiedStage')!='unavailable' or not state.get('notification'):
            state['notifiedStage']='unavailable';action='notify'
    if stage in ('qr','phone') and (state.get('notifiedStage')!=stage or not state.get('notification')):
        state['notifiedStage']=stage;action='notify'
    return state,action

def probe(settings):
    reader=PrivateReader(settings,container_name='ruanruan-wechat-login-probe')
    try:
        cursor=read(DATA/'database-state/cursor.json')
        value=reader.call('init',{'settings':{**settings,'pauseGroups':True},'cursor':cursor},timeout=120)
        expected=read(BRIDGE_CONFIG)['database']
        if {k:value['binding'][k] for k in expected}!=expected:raise RuntimeError('Login account identity mismatch')
    finally:reader.close()

def once():
    settings=read(DATA/'database.json');config=settings.get('loginRecovery',{})
    if not settings.get('enabled') or not config.get('enabled'):return 'disabled'
    if manual() or deployment_held():return 'manual-or-deploy'
    with ui_session(blocking=False) as available:
        if not available:return 'ui-busy'
        status=bridge_call('status',{})
        if status.get('uiBusy') or manual():return 'ui-busy'
        if status.get('sendHold') or (status.get('alert') or {}).get('kind') not in (None,'logout'):
            return 'preserved-security-or-send-hold'
        now=time.time();state=read(STATE,{})
        try:geometry=window_geometry()
        except RuntimeError:
            # A missing window alone is insufficient to start a duplicate client.
            if run(BASE+['sh','-c','pgrep -x wechat >/dev/null && echo running || echo absent']).strip()!=b'absent':return 'window-unavailable'
            state,action=advance(state,{'stage':'login'},now)
            if action!='click':return 'launch-cooldown'
            state['stage']='launching';durable_json(STATE,state)
            if manual():return 'manual'
            subprocess.run(['docker','exec','-d','-u','abc','-e','DISPLAY=:1',BASE[-1],
                'sh','-c','exec env -u LD_PRELOAD LANG=zh_CN.UTF-8 /usr/bin/wechat >>/config/wechat-recovery.log 2>&1'],check=True,timeout=10)
            return 'client-started'
        health=read(DATA/'transport-health.json',{})
        healthy=health.get('phase')=='running' and not health.get('sendBlocked') and now-health.get('updatedAt',0)/1000<30
        if geometry['WIDTH']>=650 and healthy and not status.get('paused'):
            if state.get('stage')!='healthy':durable_json(STATE,{'stage':'healthy','updatedAt':now})
            return 'healthy'
        if geometry['WIDTH']>=650 and health.get('phase')=='starting' and now-health.get('startedAt',0)/1000<180:
            return 'receiver-starting'
        if state.get('stage')=='chat' and now-state.get('probeAt',0)<300:return 'probe-cooldown'
        image=Path(screenshot())
        vision=PrivateReader(settings,'vision',container_name='ruanruan-wechat-login-vision')
        try:items=vision.call('ocr',{'path':'/exchange/desktop.png'},timeout=45)['items']
        finally:vision.close()
        observation=classify(items,geometry,config.get('accountName','阮阮'))
        state,action=advance(state,observation,now);durable_json(STATE,state)
        if observation['stage']=='security':
            if (status.get('alert') or {}).get('kind')!='security':
                alert(DesktopSecurityError('登录界面存在账号安全核验或限制，请管理者处理。','security',str(image)),settings)
            return 'security-preserved'
        if observation['stage'] in ('login','phone','qr') and not status.get('receivePaused'):
            bridge_call('pause',{'reason':'微信处于登录流程，等待已授权的本地登录恢复。','kind':'logout','screenshotPath':str(image)})
        if observation['stage']=='chat':
            state['probeAt']=now;durable_json(STATE,state)
            probe(settings) # Read-only account + owner validation; no cursor changes.
            current=bridge_call('status',{})
            if manual() or current.get('uiBusy') or current.get('sendHold'):return 'resume-deferred'
            if (current.get('alert') or {}).get('kind') not in (None,'logout'):return 'security-preserved'
            if current.get('receivePaused'):bridge_call('resume',{})
            latest_health=read(DATA/'transport-health.json',{})
            running=latest_health.get('phase')=='running' and not latest_health.get('sendBlocked') and time.time()-latest_health.get('updatedAt',0)/1000<30
            if not running:
                subprocess.run(['systemctl','--user','stop','wechat-desktop-database.service'],check=True,timeout=20)
                durable_json(DATA/'database-state/recovery.json',{'running':False,'failures':0,'manualLoginVerifiedAt':now})
                subprocess.run(['systemctl','--user','start','wechat-desktop-database.service'],check=True,timeout=10)
            durable_json(STATE,{'stage':'healthy','updatedAt':now})
            return 'account-verified-resumed'
        if action=='click':
            if manual() or deployment_held():return 'manual-or-deploy'
            latest=bridge_call('status',{})
            if latest.get('uiBusy') or (latest.get('alert') or {}).get('kind') not in (None,'logout'):return 'ui-busy'
            if window_geometry()!=geometry:return 'window-changed'
            x,y=observation['point']
            run(BASE+['xdotool','mousemove','--sync',str(round(x)),str(round(y)),'click','1'])
            return 'default-login-clicked'
        if action=='notify':
            folder=DATA/'exchange/login-recovery';folder.mkdir(mode=0o700,exist_ok=True)
            target=folder/(state['episode']+'-'+state['stage']+'.png')
            rect=[geometry[k] for k in ('X','Y','WIDTH','HEIGHT')]
            code='from PIL import Image; import sys; x,y,w,h=map(int,sys.argv[1:5]); Image.open("/exchange/desktop.png").crop((x,y,x+w,y+h)).save(sys.argv[5])'
            if geometry['WIDTH']<650:
                run(BASE+['/lsiopy/bin/python3','-c',code,*map(str,rect),'/exchange/login-recovery/'+target.name])
            state['reason']=('请使用阮阮绑定的手机扫码登录微信。二维码见下图，有效期较短。' if state['stage']=='qr' else
                '默认登录需要在阮阮绑定的手机上确认，请完成手机确认。' if state['stage']=='phone' else
                '默认登录暂未成功，已停止重复尝试。请在远程桌面检查当前登录界面。')
            if geometry['WIDTH']<650:state['screenshotPath']=str(target)
            else:state.pop('screenshotPath',None)
            durable_json(STATE,state)
            state['notification']=notify_login(state,settings['securityNotifications'],STATE);durable_json(STATE,state)
            return 'owner-notified'
        return observation['stage']

if __name__=='__main__':
    try:print(json.dumps({'loginRecovery':once()},ensure_ascii=False))
    except Exception as error:print(json.dumps({'loginRecovery':'retry-later','error':type(error).__name__},ensure_ascii=False))
