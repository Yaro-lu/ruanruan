"""Official Weixin storage controls. Fail closed on any unfamiliar UI."""
import calendar
from datetime import date, datetime
import json
import re
import time

from database_operator import (PrivateReader, DesktopSecurityError, SETTINGS, alert,
                               view, window_geometry)
from friend_requests import ready, check, words, label
from wechat_gui import (BASE, control, run, ui_session, native_window_states,
                        _click_from_search_snapshot)


def cutoff(today):
    year, m = divmod(today.year*12+today.month-1-3, 12)
    return date(year,m+1,min(today.day,calendar.monthrange(year,m+1)[1]))


class StorageUI:
    def __init__(self, reader):
        self.reader=reader
        self.opened=False

    def snapshot(self):
        control('screenshot',{})

    def read(self, rect):
        result=self.reader.call('ocr',{'path':'/exchange/desktop.png','rect':rect})
        return [item.text for item in words(result['items'])]

    def require(self, rect, pattern):
        text=label(''.join(self.read(rect)))
        check(re.fullmatch(pattern,text), 'Unrecognized storage control '+str(rect))
        return text

    def click(self,x,y,rect):
        state=ready()
        check(not any(r['status'] in ('queued','claimed','ready') and r['count'] for r in state['outgoing']),
              'Desktop busy')
        check(_click_from_search_snapshot(x,y,rect)['clicked'],'Storage UI changed')
        time.sleep(.32)
        self.snapshot()

    def focus(self):
        return run(BASE+['xdotool','getwindowfocus','getwindowname']).decode().strip()

    def open(self):
        check(window_geometry()==dict(X=0,Y=0,WIDTH=880,HEIGHT=640)
              and run(BASE+['xdotool','getdisplaygeometry']).split()==[b'1024',b'768']
              and self.focus()=='Weixin' and len(native_window_states())==1, 'Unexpected desktop')
        view(self.reader,{'uiLabel':'__storage__'},full=True)
        self.require([67,39,155,37],r'.?search')
        self.click(30,606,[5,573,50,57])
        self.require([52,583,152,34],r'settings')
        self.click(96,599,[49,433,175,190])
        check(self.focus()=='Settings','Settings not visible')
        self.opened=True
        self.require([309,391,134,35],'storage')
        self.require([648,390,83,38],'manage')
        self.click(684,410,[303,337,441,155])
        check(self.focus()=='Storage','Storage not visible')
        self.require([267,58,151,35],'weixindata')

    def close(self):
        if not self.opened:
            return
        if self.focus() in ('wechat','Openbox'):
            self.snapshot()
            if self.focus()=='wechat':
                geom = run(BASE+['xdotool','getwindowfocus','getwindowgeometry','--shell']).decode()
                if all(line in geom.splitlines() for line in ('X=742','Y=537','WIDTH=282','HEIGHT=231')):
                    ready()
                    control('key',{'key':'Escape','capture':False})
                    time.sleep(.25)
            if self.focus() in ('wechat','Openbox'):
                self.snapshot()
                self.require([837,564,143,42],'customtime')
                self.require([792,701,98,40],'cancel')
                self.click(870,721,[742,537,282,231])
        if self.focus()=='Storage':
            self.snapshot()
            self.click(768,44,[748,27,39,36])
        if self.focus()=='Settings':
            self.snapshot()
            self.click(736,56,[719,40,37,33])

    def history(self):
        self.require([269,329,160,35],'chathistory')
        self.require([666,326,86,39],'manage')
        self.click(706,344,[260,314,500,151])
        self.require([546,27,153,35],r'images/videos/files')
        self.require([233,25,526,58],r'manageweixin.*(alltime|customtime)images/videos/files')
        self.click(516,44,[231,26,556,72])
        self.require([469,133,123,33],'customtime')
        self.click(526,148,[449,56,142,114])
        self.require([837,564,143,42],'customtime')

    def date_input(self, y):
        return date.fromisoformat(self.require([883,y-14,80,28],r'\d{4}-\d\d-\d\d'))

    def calendar(self,y,years,months):
        self.click(964,y,[744,540,278,224])
        top=y-249
        for _ in range(years):
            self.click(840,top+34,[796,top,228,229])
        for step in range(months):
            check(self.read([853,top+16,66,36]), 'Missing calendar')
            self.click(944,top+34,[796,top,228,229])
            if step==0 and not self.read([853,top+16,66,36]):
                # A transient popover may close when Qt transfers focus.
                check(self.date_input(y)==date.today(), 'Calendar changed')
                self.click(964,y,[744,540,278,224])
                check(self.read([853,top+16,66,36]), 'Missing calendar')
                self.click(944,top+34,[796,top,228,229])
        check(self.read([853,top+16,66,36]), 'Missing calendar')
        self.click(910,top+90,[796,top,228,229])

    def select_period(self,today):
        boundary=cutoff(today)
        check(self.date_input(632)==boundary and self.date_input(667)==today,'Unexpected default period')
        self.calendar(632,1,0)
        self.date_input(632);time.sleep(.5)
        # The end picker disables early days of the start month even
        # across years. Use the preceding full month for a safe margin.
        self.calendar(667,0,4)
        start=self.date_input(632)
        end=self.date_input(667)
        check(start < end < boundary and end<cutoff(date.today()),'Unsafe attachment period')
        self.require([920,701,76,40],'finish')
        self.click(941,719,[743,538,280,229])
        time.sleep(.75)
        self.snapshot()
        return start,end

    def confirm_clear(self,kind):
        # Only the native, modal confirmation with an explicit scope is valid.
        time.sleep(.6)
        self.snapshot()
        lines=words(self.reader.call('ocr',{'path':'/exchange/desktop.png'})['items'])
        center=[i for i in lines if 290<i.x<730 and 210<i.y<565]
        text=label(''.join(i.text for i in center))
        buttons=[i for i in center if label(i.text) in ('delete','clear')]
        cancel=[i for i in center if label(i.text)=='cancel']
        if not cancel and self.focus()=='Storage':
            return 'requested'
        check(len(buttons)==len(cancel)==1 and abs(buttons[0].y-cancel[0].y)<8,
              'Unknown storage confirmation')
        check(not re.search(r'clearallchats|deleteallchats|log.?out|removeaccount|alltime|textmessages',text),
              'Unexpected storage scope')
        if kind=='cache':
            check('cache' in text,'Cache confirmation missing')
        else:
            check(any(tag in text for tag in ('selected','images','videos','files','media')),
                  'Attachment confirmation missing')
        b=buttons[0]
        self.click(b.x,b.y,[231,25,559,704])
        return 'confirmed'

    def clear_cache(self):
        self.require([270,230,145,31],'cache')
        self.require([678,228,76,35],'clear')
        check(self.focus()=='Storage','Missing storage window')
        self.click(714,246,[232,26,557,701])
        return self.confirm_clear('cache')

    def clear_history(self,today,apply):
        self.history()
        start,end=self.select_period(today)
        result=dict(start=str(start),end=str(end))
        self.require([233,25,526,58],r'manageweixin.*customtimeimages/videos/files')
        if label(''.join(self.read([445,363,143,42])))=='nocontent':
            return dict(result,action='empty')
        if not apply:
            return dict(result,action='preview')
        # Verify the dates displayed for all selected conversations. Do not
        # accept a reset of the filter or a list without readable dates.
        check(self.focus()=='Storage','Unexpected window')
        dates=self.read([505,101,112,535])
        check(dates and all(start<=datetime.strptime(d.strip(),"%Y/%m/%d").date()<=end for d in dates),"Unexpected chat dates")
        self.click(262,81,[231,25,559,704])
        self.require([233,25,526,58],r'manageweixin.*customtimeimages/videos/files')
        self.require([685,682,84,41],'clear')
        check(self.focus()=='Storage' and end<cutoff(date.today()),'Refuse recent data')
        self.click(728,703,[231,25,559,704])
        return dict(result,action=self.confirm_clear('history'))


def storage_action(operation,apply=False):
    with ui_session(blocking=False) as available:
        check(available,'Desktop busy')
        ready()
        settings=json.loads(SETTINGS.read_text())
        reader=PrivateReader(settings,'vision-client')
        ui=StorageUI(reader)
        try:
            ui.open()
            if operation=='cache':
                check(apply,'Use preview for history only')
                return ui.clear_cache()
            check(operation=='history','Unknown operation')
            return ui.clear_history(date.today(),apply)
        except DesktopSecurityError as error:
            ui.opened=False
            alert(error,settings)
            raise
        finally:
            try:ui.close()
            finally:reader.close()
