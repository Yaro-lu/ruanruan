import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
import friend_requests as fr


def w(text, x, y, right=None):
    return fr.Word(text, x, y, right or x+10)


def panel(*statuses):
    return [w('Manage Contacts', 181, 99), w('New Friends', 130, 151),
            w('VContacts', 116, 188+70*len(statuses)),
            *(w(s, 212, 198+70*i, 290) for i, s in enumerate(statuses))]


class Requests(unittest.TestCase):
    def test_rows(self):
        p = panel('小甲…Request sent', 'Added', '朋友...Expired')
        self.assertEqual(fr.request_rows(p), {198:'pending',268:'added',338:'expired'})

    def test_status_recheck(self):
        p = panel('名字...Aded')
        with self.assertRaises(RuntimeError):
            fr.request_rows(p)
        self.assertEqual(fr.request_rows(p, lambda _: 'added'), {198:'added'})

    def test_incomplete_list(self):
        for p in (panel('Added')[:-1], panel(*['Added']*7), panel('unknown')):
            with self.assertRaises(RuntimeError):
                fr.request_rows(p)

    def test_detail_requires_action(self):
        p = [w('甲',550,130),w('Source',456,306),w('Verify Now',590,368)]
        self.assertEqual(fr.detail(p)[0], '甲')
        with self.assertRaises(RuntimeError):
            fr.detail(p[:-1])

    def test_confirmation(self):
        p = [w('Confirm Friend Request',512,89), w('Remark',391,138), w('甲',435,182),
             w('Privacy',380,330),w('Cancel',580,664),w('OK',444,664)]
        self.assertEqual(fr.confirmation(p, '甲').x, 444)
        for page, name in [(p[:-1],'甲'), (p,'乙'), (p+[p[-1]],'甲')]:
            with self.assertRaises(RuntimeError):
                fr.confirmation(page, name)

    def test_receipt(self):
        profile = [w('甲',553,108),w('Friend Profile',480,225)]
        self.assertTrue(fr.is_added(panel('Added')+profile,198,'甲🍉'))
        self.assertFalse(fr.is_added(panel('Expired')+profile,198,'甲'))
        self.assertFalse(fr.is_added(panel('Added')+profile,198,'乙'))

    def setUp(self):
        self.ui = Mock()
        self.ui.open_list.return_value = {198:'pending',268:'added'}
        self.ui.select.return_value = ('甲', 'verify')
        self.ui.confirm.return_value = ('甲🍉', 'ok')
        self.ui.added.return_value = True
        self.args = SimpleNamespace(command='accept', only=True, name=None)
        self.out = {}

    def test_one(self):
        fr.process(self.ui, self.args, self.out)
        self.ui.submit.assert_called_once_with('ok')
        self.assertEqual(self.out, {'status':'accepted','name':'甲🍉'})

    def test_none(self):
        self.ui.open_list.return_value = {198:'expired',268:'added'}
        fr.process(self.ui, self.args, self.out)
        self.ui.submit.assert_not_called()
        self.assertEqual(self.out['status'], 'none')

    def test_list_never_accepts(self):
        self.args.command = 'list'
        fr.process(self.ui, self.args, self.out)
        self.ui.confirm.assert_not_called()
        self.assertEqual(self.out['pending'], ['甲'])

    def test_many_or_same_name(self):
        self.ui.open_list.return_value[268] = 'pending'
        for only in (True, False):
            self.args.only, self.args.name = only, None if only else '甲'
            fr.process(self.ui, self.args, self.out)
            self.ui.confirm.assert_not_called()
            self.assertEqual(self.out['status'], 'needs_selection')

    def test_named_reselect(self):
        self.ui.open_list.return_value[268] = 'pending'
        self.args.only, self.args.name = False, '甲🍉'
        self.ui.select.side_effect = [('甲','first'),('乙','second'),('甲','first')]
        fr.process(self.ui, self.args, self.out)
        self.ui.confirm.assert_called_once_with('first','甲',self.ui.open_list.return_value,198,'甲🍉')
        self.ui.submit.assert_called_once()

    def test_unknown_no_retry(self):
        self.ui.added.return_value = False
        with self.assertRaises(RuntimeError):
            fr.process(self.ui, self.args, self.out)
        self.ui.submit.assert_called_once()
        self.assertEqual(self.out['status'],'acceptance_unknown')

    def test_contact_must_be_new_exact_and_private(self):
        c = dict(kind='private', username='one', actorUsername='one', uiLabel='甲🍉')
        self.assertEqual(fr.new_contact(set(), [c], '甲🍉'), c)
        self.assertIsNone(fr.new_contact(set(), [], '甲🍉'))
        for before, contacts in [({'one'},[c]),(set(),[c,c]),(set(),[dict(c,kind='group')]),
                                 (set(),[dict(c,uiLabel='甲')]), (set(),[dict(c,actorUsername='two')])]:
            with self.assertRaises(RuntimeError):
                fr.new_contact(before, contacts, '甲🍉')

    def test_exact_clipboard_required(self):
        ui = object.__new__(fr.Desktop)
        ui.click = Mock()
        ui.observe = Mock(return_value=panel('Request sent'))
        ui.green = Mock(return_value=True)
        with patch.object(fr,'ready'), patch.object(fr,'run'), patch.object(fr,'control',return_value={'text':'甲🍉'}), \
             patch.object(fr,'confirmation',return_value=w('OK',444,664)):
            with self.assertRaises(RuntimeError):
                ui.confirm(w('Verify Now',590,368),'甲',{198:'pending'},198,'甲🍎')
        self.assertEqual(ui.click.call_count, 1)


if __name__ == '__main__':
    unittest.main()
