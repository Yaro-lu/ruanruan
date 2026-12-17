import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
import friend_requests as fr
from friend_numbers import Numbers


def contact(uid, label, name='甲🍉'):
    return dict(username=uid, actorUsername=uid, uiLabel=label, kind='private',
                profile=dict(nickname=name, remark=label))


class FriendNumbers(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.state = Path(root.name)
        self.registry = Numbers(self.state, dict(selfUsername='self', ownerUsername='owner'))

    def test_inventory(self):
        friends = [contact('owner','本人'), contact('self','自己'), contact('a','有备注'),
                   dict(contact('room','ＲＲ１０００１'),kind='group')]
        rows = self.registry.inventory(friends)
        self.assertEqual(rows,[dict(number='RR10002',nickname='甲🍉',active=False)])
        self.assertEqual(rows, self.registry.inventory(friends))
        self.assertEqual(friends[2]['uiLabel'],'有备注')
        self.assertTrue(self.registry.inventory([contact('a','RR10002')])[0]['active'])
        self.assertEqual(self.registry.path.stat().st_mode & 0o777,0o600)
        for uid in ['owner','self']:
            with self.assertRaises(RuntimeError):
                self.registry.reserve([], '甲', uid)

    def test_serialized(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            numbers = list(pool.map(lambda i:self.registry.reserve([], '同名'),range(8)))
        self.assertEqual(len(set(numbers)),8)
        other = Numbers(self.state, dict(selfUsername='other', ownerUsername='owner'))
        self.assertEqual(other.reserve([], '甲'),'RR10001')

    def test_exact_binding(self):
        number = self.registry.reserve([], '甲🍉')
        c = contact('one', number)
        self.assertIsNone(self.registry.verify([],number,set()))
        for rows,before in [([c],None),([c],{'one'}),([c,c],set()),
                ([dict(c,actorUsername='wrong')],set()),([contact('one',number,'甲')],set()),
                ([dict(c,kind='group')],set()),([contact('owner',number)],set())]:
            with self.assertRaises(RuntimeError):
                self.registry.verify(rows,number,before)
        self.assertEqual(self.registry.verify([c],number,set()),c)
        with self.assertRaises(RuntimeError):
            self.registry.verify([contact('other',number)],number,set())

    @patch.object(fr,'ready',return_value={'contacts':[]})
    def test_accept(self,ready):
        ui=Mock()
        ui.open_list.return_value={198:'pending'}
        ui.select.return_value=('甲','button')
        ui.confirm.return_value=('甲🍉','ok')
        ui.set_number.return_value='new-ok'
        args=SimpleNamespace(command='accept',only=True,name=None)
        result={}
        fr.process(ui,args,result,self.registry)
        ui.set_number.assert_called_once_with('甲🍉','RR10001',{198:'pending'},198)
        ui.submit.assert_called_once_with('new-ok')
        self.assertEqual(result['status'],'acceptance_unknown')
        self.assertFalse(result['number_verified'])
        ui.submit.reset_mock()
        ui.set_number.side_effect=RuntimeError('changed')
        with self.assertRaises(RuntimeError):
            fr.process(ui,args,{},self.registry)
        ui.submit.assert_not_called()

    @patch.object(fr.subprocess,'run')
    @patch.object(fr,'bridge_call',return_value={'contacts':[contact('other','RR10001')]})
    def test_no_greeting_on_changed_uid(self,bridge,run):
        with self.assertRaises(RuntimeError):
            fr.greet(set(),dict(number='RR10001',name='甲🍉',number_verified=True),'你好',1,'one')
        run.assert_not_called()

    @patch.object(fr,'ready')
    @patch.object(fr,'run',return_value=b'1')
    @patch.object(fr,'confirmation',return_value=Mock(x=1,y=1))
    @patch.object(fr,'request_rows',return_value={198:'pending'})
    @patch.object(fr,'control',return_value={'text':'乙'})
    def test_changed_selection(self,control,*_):
        with self.assertRaisesRegex(RuntimeError,'原始备注'):
            fr.Desktop.set_number(Mock(),'甲🍉','RR10001',{198:'pending'},198)
        self.assertFalse(any(call.args[0]=='paste_text' for call in control.call_args_list))


if __name__ == '__main__':
    unittest.main()
