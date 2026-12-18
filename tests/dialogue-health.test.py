import json
from pathlib import Path
import sqlite3
import sys
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from dialogue_health import reconcile


class Reconciliation(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.executescript('''
        CREATE TABLE incoming(seq,peer,payload,evidence,status,account);
        CREATE TABLE outgoing(client,status,payload,evidence,account);
        CREATE TABLE rr_requests(id,revision,seq,room,peer,account,outcome);
        CREATE TABLE rr_parts(client,binding);
        CREATE TABLE rr_part_requests(client,request,revision,covered);
        ''')
        for i in range(1,5):
            room = 'r' if i<3 else ('friend' if i==3 else 'other')
            kind = 'private' if i==3 else 'group'
            q = dict(chatContext=dict(kind=kind,actorId='friend',conversationId=room),addressed=i!=3)
            self.db.execute("INSERT INTO incoming VALUES(?, 'p', ?, ?, 'processed','a')",
                            (i,json.dumps(q),json.dumps(dict(observedAt=1))))
            for unit in range(2):
                self.db.execute("INSERT INTO rr_requests VALUES(?,1,?,?,'p','a',?)",
                                (10*i+unit,i,room,'failed' if i!=2 else 'read'))

    def get(self):
        return reconcile(self.db,'a','self',{'r','friend'},0,0,200000)

    def receipt(self,client,seq,room='r',status='sent',rev=1,covered=1):
        context = f'desktop:{seq}'
        ev = dict(observedAt=301,database=dict(selfUsername='self',senderUsername='self',ownerUsername=room,localId=1))
        msg = dict(peerId='p',context=context)
        scope = dict(accountId='a',conversationId=room,peer='p')
        self.db.execute("INSERT INTO outgoing VALUES(?,?,?,?,'a')",(client,status,json.dumps(msg),json.dumps(ev)))
        self.db.execute("INSERT INTO rr_parts VALUES(?,?)",(client,json.dumps(dict(scope=scope,context=context))))
        self.db.execute("INSERT INTO rr_part_requests VALUES(?,?,?,?)",(client,10*seq,rev,covered))

    def test_scopes_and_multiple_bubbles(self):
        self.receipt('a',2)
        self.receipt('b',2)
        self.receipt('c',1,rev=2)
        v=self.get()
        self.assertEqual([v[k] for k in ('direct','failedInputs','receiptsAfterFailure','confirmed','contextOnly')],[3,2,1,1,1])
        self.assertEqual(v['missing'],{'failed':1})
        self.assertNotIn('p95Ms',v)

    def test_wrong_destination_and_uncertain_are_never_confirmation(self):
        self.receipt('a',1,'other')
        self.receipt('b',2,status='uncertain')
        self.receipt('c',3,'friend',covered=0)
        v=self.get()
        self.assertEqual(v['confirmed'],0)
        self.assertEqual(v['issues'],dict(invalidProof=1,uncertain=1))
        self.assertEqual(v['missing'],dict(failed=1,unverified=1))


if __name__=='__main__':
    unittest.main()
