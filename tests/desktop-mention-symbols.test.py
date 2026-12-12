"""No client or model. Simulate only the picker, never send."""
from pathlib import Path
import sys,unittest,tempfile
from unittest.mock import Mock,patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'desktop'))
import database_operator as op


def page(idx,dots=None):
    return dict(region=[256,334,170,168],dots=dots or [],count=5,page=str(idx))


class MentionSymbols(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup);self.tmp=Path(temp.name)
        self.member={'name':'.','username':'a'}
        self.others=[{'name':'Mr.B','username':'b'},{'name':'。','username':'c'}]
        self.current=dict(geometry=dict(X=0,Y=0,WIDTH=880,HEIGHT=640),screen='fixture')
        self.reader=Mock()
        self.reader.call.return_value={'items':[{'text':'Mr.B','score':.99,'box':[[240,300]]*4}]}
        self.controls=[]
        self.copied='@.\u2005'
        self.clicked=True
        self.draft=op.OwnedDraft()

    def operate(self,action,args):
        self.controls.append((action,args))
        self.assertEqual(args['leaseId'],'lease')
        self.assertNotIn('Return',str(args))
        return {'text':self.copied,'clicked':self.clicked}

    def choose(self,pages):
        with patch.object(op,'picker_page',side_effect=pages),patch.object(op,'control',self.operate),\
                patch.object(op,'run'),patch.object(op,'EXCHANGE',self.tmp):
            return op.select_mention(self.reader,self.current,self.member,'lease',members=[self.member,*self.others],
                                     draft=self.draft,verify=False)

    def test_short_dot_beyond_first_page_requires_snapshot_and_chip(self):
        self.assertEqual(self.choose([page(1),page(2),page(3,[450])]),self.copied)
        self.assertEqual(sum(k=='scroll' for k,_ in self.controls),2)
        self.assertTrue(any(k=='click' and 'searchRegion' in a for k,a in self.controls))
        self.assertEqual(self.controls[-1][0],'read_composer')

    def test_multiple_periods_located_by_exact_ocr_in_picker(self):
        self.member['name']='..';self.copied='@..\u2005'
        self.reader.call.return_value={'items':[{'text':'..','score':.98,'box':[[238,303]]*4}]}
        self.assertEqual(self.choose([page(1)]),self.copied)

    def test_no_fallback_to_manual_at_or_unrelated_draft(self):
        for self.copied in ('@.','@. ','@.\u2005manual','@。\u2005'):
            with self.assertRaisesRegex(RuntimeError,'could not be confirmed'):self.choose([page(1,[418])])

    def test_ambiguity_stops_before_click(self):
        self.others[0]['mentionNames']=['.']
        with self.assertRaisesRegex(RuntimeError,'ambiguous'):self.choose([])
        self.assertFalse(any(k=='click' for k,_ in self.controls))

    def test_missing_picker_and_ambiguous_rows_stop(self):
        for pages in ([None],[page(1,[386,418])],[page(1),page(1)]):
            with self.assertRaisesRegex(RuntimeError,'ambiguous'):self.choose(pages)

    def test_limit(self):
        with self.assertRaisesRegex(RuntimeError,'ambiguous'):self.choose([page(i) for i in range(8)])
        self.assertEqual(sum(k=='scroll' for k,_ in self.controls),7)

    def test_changed_snapshot_cannot_authorize_selection(self):
        self.clicked=False
        with self.assertRaisesRegex(RuntimeError,'changed'):self.choose([page(1,[450])])
        self.assertFalse(any(k=='read_composer' for k,_ in self.controls))


if __name__=='__main__':unittest.main()
