"""Visible native Quote controls for Linux WeChat. No send action or model calls."""
import os
import time
import unicodedata

from wechat_gui import control


class MenuUnavailable(RuntimeError):
    """No unambiguous Quote action at the observed position."""


class MentionUnavailable(RuntimeError):
    """An unsent, locally owned draft whose native member picker failed."""


def eligible(delivery, settings):
    peers = os.environ.get('WCB_NATIVE_QUOTE_PEERS', '')
    return bool(delivery.get('peerId') and (peers == '*' or delivery['peerId'] in peers.split(','))
                and settings.get('kind') == 'group' and delivery.get('mention')
                and delivery.get('profile') == 'companion' and delivery.get('kind') == 'text'
                and delivery.get('text','').strip() and delivery.get('context','').startswith('desktop:')
                and not delivery.get('processorCommand') and not delivery.get('nativeQuote'))


def compact(text):
    return ''.join(ch for ch in unicodedata.normalize('NFKC',text)
                   if not ch.isspace() and unicodedata.category(ch) != 'Cf')


def labels(reader, rect):
    items = reader.call('ocr', {'path':'/exchange/desktop.png','rect':rect})['items']
    for item in items:
        if item.get('score',0) < .80 or len(item.get('box',[])) != 4:
            continue
        x,y = zip(*item['box'])
        yield compact(item['text']), rect[0]+min(x), rect[0]+max(x), rect[1]+round(sum(y)/4)


def bubble(items, text, geometry):
    # Only an entire readable incoming line at the left-hand bubble margin.
    # The quote preview then verifies that this wasn't part of a longer bubble.
    body=compact(text)
    hits=[(left,right,y) for value,left,right,y in items if body in value]
    if len(hits)!=1 or not any(value==body for value,*_ in items):
        raise RuntimeError('Missing or ambiguous visible quote text')
    left,right,y=hits[0]
    if not (geometry['X']+350<=left<=geometry['X']+400 and right>left+12):
        raise RuntimeError('Quote target not an incoming text bubble')
    return round((left+right)/2),y


def menu_point(items, expected_y=None):
    # Require the actual native menu, including its aligned adjacent entries.
    rows=[(word,round(left),round(right),y) for word,left,right,y in items]
    matches=[]
    for word,left,right,y in rows:
        if word not in ('Quote','引用'):continue
        above=[name for name,x,_,cy in rows if abs(x-left)<=12 and 20<=y-cy<=52]
        below=[name for name,x,_,cy in rows if abs(x-left)<=26 and 20<=cy-y<=60]
        if expected_y is not None and abs(y-expected_y)<=6 and any(name in ('Reminder','提醒','设为提醒') for name in above):
            matches.append((round((left+right)/2),y))
        elif (any(name in ('Reminder','提醒','设为提醒','Select...','多选') for name in above)
                and any(name in ('Pin','置顶','Delete','删除','Unpin','取消置顶') for name in below)):
            matches.append((round((left+right)/2),y))
    if len(matches)!=1:raise MenuUnavailable('Native Quote menu is not unique')
    return matches[0]


def preview(reader,geometry,source):
    # The quoted message appears below the editor. It is not part of Ctrl+C.
    x,y,w,h=(geometry[k] for k in ('X','Y','WIDTH','HEIGHT'))
    lines=sorted(labels(reader,[x+320,y+h-100,w-360,48]),key=lambda row:(row[3]//10,row[1]))
    # The close icon is sometimes read as an extra, isolated x.
    if len(lines)>1 and lines[-1][0] in ('×','x','X','⊗'):lines.pop()
    rendered=''.join(row[0] for row in lines)
    suffix=':'+compact(source['text'])
    if not rendered.endswith(suffix):
        raise RuntimeError('Native quote preview differs or is truncated')
    def readable(s):
        return ''.join(c for c in compact(s).casefold() if c.isalnum())
    author=readable(rendered[:-len(suffix)])
    if source.get('names') and author not in {readable(name) for name in source['names']}:
        raise RuntimeError('Quote preview shows another participant')
    return rendered


def checked_click(lease,point,region,button=1):
    result=control('click',{'leaseId':lease,'x':point[0],'y':point[1],
                            'button':button,'searchRegion':region})
    if not result.get('clicked'):
        raise RuntimeError('Native quote snapshot changed')


class QuoteAttempt:
    def __init__(self,delivery):
        self.lease=delivery['leaseId']
        self.until=min(time.monotonic()+9, time.monotonic()+delivery['leaseUntil']/1000-time.time()-4)
        self.opened=False
        self.source=None

    def check(self):
        if time.monotonic()>=self.until:raise RuntimeError('Native quote preparation expired')

    def select(self,reader,geometry,source):
        self.check()
        if geometry!=dict(X=0,Y=0,WIDTH=880,HEIGHT=640):
            raise RuntimeError('Uncalibrated native quote geometry')
        self.source=source
        x,y,w,h=(geometry[k] for k in ('X','Y','WIDTH','HEIGHT'))
        region=[x+342,y+84,w-393,h-232]
        # Most replies target the last visible line. Native-size strip OCR
        # avoids upscaling the entire history. The database uniqueness check
        # still includes earlier messages, including those outside the view.
        strip=[region[0],y+h-228,region[2],80]
        items=list(labels(reader,strip))
        if not any(word==compact(source['text']) for word,*_ in items):
            items=list(labels(reader,region))
        point=bubble(items,source['text'],geometry)
        self.check()
        checked_click(self.lease,point,region,3)
        try:
            time.sleep(.18)
            control('screenshot',{})
            # Linux opens the context menu at the pointer, moving up to fit.
            expected_y=min(673,point[1]+296)
            strip=[point[0]+23,expected_y-55,132,78]
            try:
                action=menu_point(list(labels(reader,strip)),expected_y)
            except MenuUnavailable:
                self.check()
                top=max(0,point[1]-410)
                rect=[point[0],top,167,min(768,point[1]+430)-top]
                action=menu_point(list(labels(reader,rect)))
            self.check()
            checked_click(self.lease,action,[action[0]-44,action[1]-44,105,96])
            self.opened=True
        finally:
            if not self.opened:control('key',{'leaseId':self.lease,'key':'Escape','capture':False})
        time.sleep(.2)
        control('screenshot',{})
        self.rendered=preview(reader,geometry,source)
        self.check()

    def verify(self,reader,geometry):
        if not self.opened or preview(reader,geometry,self.source)!=self.rendered:
            raise RuntimeError('Native quote preview changed')
        self.check()

    def dismiss(self,reader,geometry):
        # Only click a uniquely recognized close glyph in our own preview.
        # Never use Escape or Return as a guess at dismissing a draft.
        x,y,w,h=(geometry[k] for k in ('X','Y','WIDTH','HEIGHT'))
        rect=[x+320,y+h-100,w-360,48]
        items=reader.call('ocr',{'path':'/exchange/desktop.png','rect':rect})['items']
        points=[]
        for item in items:
            if item.get('score',0)<.4 or item['text'].strip() not in ('x','X','×','⊗'):continue
            xs,ys=zip(*item['box'])
            if min(xs)>35 and max(xs)-min(xs)<=22 and max(ys)-min(ys)<=22:
                points.append((rect[0]+round(sum(xs)/4),rect[1]+round(sum(ys)/4)))
        if len(points)!=1:raise RuntimeError('Cannot safely close native quote')
        checked_click(self.lease,points[0],rect)
        time.sleep(.2)
        control('screenshot',{})
        if not reader.call('blank',{'path':'/exchange/desktop.png','rect':rect})['blank']:
            raise RuntimeError('Native quote still visible')
        self.opened=False
