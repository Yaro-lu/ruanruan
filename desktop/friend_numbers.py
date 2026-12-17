"""Host-only WeChat search numbers. Never used as an identity or chat address."""
from contextlib import closing
import os
from pathlib import Path
import re
import sqlite3
import time
import unicodedata


def visual(value):
    return ''.join(unicodedata.normalize('NFKC',value).split()).upper()


class Numbers:
    def __init__(self, state, binding):
        self.account = binding['selfUsername']
        self.owner = binding['ownerUsername']
        self.path = Path(state) / 'friend-numbers.sqlite3'
        if not self.account or not self.owner or self.account == self.owner:
            raise RuntimeError('缺少微信身份绑定')
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        os.close(fd)
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS numbers(
                account TEXT NOT NULL, serial INTEGER NOT NULL, original TEXT NOT NULL,
                username TEXT, created INTEGER NOT NULL, verified INTEGER,
                PRIMARY KEY(account,serial), UNIQUE(account,username))""")

    def reserve(self, contacts, original, username=None):
        if not original or username in (self.owner,self.account):
            raise RuntimeError('禁止重编号管理者或本人')
        occupied = {visual(c['uiLabel']) for c in contacts}
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            if username:
                current = db.execute('SELECT serial FROM numbers WHERE account=? AND username=?',
                                     (self.account, username)).fetchone()
                if current:
                    return 'RR'+str(current[0])
            n = db.execute('SELECT coalesce(max(serial),10000)+1 FROM numbers WHERE account=?',
                           (self.account,)).fetchone()[0]
            while 'RR'+str(n) in occupied:
                n += 1
            if n > 999999999:
                raise RuntimeError('好友编号已用完')
            db.execute('INSERT INTO numbers VALUES (?,?,?,?,?,NULL)',
                       (self.account, n, original, username, int(time.time())))
            return 'RR'+str(n)

    def verify(self, contacts, number, before=None):
        if not re.fullmatch(r'RR[1-9][0-9]{4,8}', number):
            raise RuntimeError('好友编号无效')
        matches=[c for c in contacts if visual(c['uiLabel'])==number]
        if not matches:
            return None
        c=matches[0]
        uid=c.get('username')
        profile=c.get('profile') or {}
        if (len(matches)!=1 or c.get('kind')!='private' or not uid or uid!=c.get('actorUsername')
                or uid in (self.owner,self.account) or c['uiLabel']!=number or profile.get('remark')!=number):
            raise RuntimeError('好友编号或身份有冲突，未绑定')
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            key=(self.account,int(number[2:]))
            row=db.execute('SELECT original,username FROM numbers WHERE account=? AND serial=?',key).fetchone()
            if (not row or (row[1] and row[1]!=uid) or
                    (not row[1] and (before is None or uid in before or profile.get('nickname')!=row[0]))):
                raise RuntimeError('好友身份或原始昵称未确认，未绑定')
            db.execute('UPDATE numbers SET username=?,verified=coalesce(verified,?) WHERE account=? AND serial=?',
                       (uid,int(time.time()),*key))
        return c

    def inventory(self, contacts):
        rows=[]
        for c in contacts:
            uid=c.get('username')
            if (c.get('kind')!='private' or not uid or uid!=c.get('actorUsername')
                    or uid in (self.account,self.owner)):
                continue
            name=(c.get('profile') or {}).get('nickname') or c['uiLabel']
            number=self.reserve(contacts,name,uid)
            current=self.verify(contacts,number)
            rows.append({'number':number,'nickname':name,'active':bool(current)})
        return rows
