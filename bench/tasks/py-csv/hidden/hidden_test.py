import unittest
from minicsv import dumps, loads


class T(unittest.TestCase):
    def test_quotes(self):
        self.assertEqual(loads('a,b\r\n"x,y","he said ""hi"""\r\n'), [{'a': 'x,y', 'b': 'he said "hi"'}])
    def test_newline_in_field(self):
        self.assertEqual(loads('a,b\n"1\n2",3\n'), [{'a': '1\n2', 'b': '3'}])
    def test_spaces_kept(self):
        self.assertEqual(loads('a,b\n x , y \n'), [{'a': ' x ', 'b': ' y '}])
    def test_blank_and_short(self):
        self.assertEqual(loads('a,b\n\n1\n\n2,3'), [{'a': '1', 'b': ''}, {'a': '2', 'b': '3'}])
    def test_quoted_empty_is_not_blank(self):
        self.assertEqual(loads('a\n""\n'), [{'a': ''}])
    def test_long_row(self):
        with self.assertRaisesRegex(ValueError, r'\b5\b'): loads('a,b\n"1\n1",2\n\n1,2,3\n')
    def test_unterminated(self):
        with self.assertRaisesRegex(ValueError, r'\b3\b'): loads('a,b\n1,2\n"x,2\n3,4\n')
    def test_empty(self):
        self.assertEqual(loads(''), []); self.assertEqual(loads('a,b\n'), []); self.assertEqual(dumps([]), '')
    def test_minimal_quoting(self):
        self.assertEqual(dumps([{'a': 'x', 'b': 'p,q'}]).replace('\r\n', '\n'), 'a,b\nx,"p,q"\n')
    def test_round_trip(self):
        rows = [{'k': 'a"b', 'v,1': 'x\r\ny'}, {'k': '', 'v,1': ' lead'}, {'k': '\n', 'v,1': '"'}, {'k': 'r\r', 'v,1': ''}]
        self.assertEqual(loads(dumps(rows)), rows)
    def test_round_trip_single_empty(self):
        self.assertEqual(loads(dumps([{'a': ''}, {'a': 'b'}])), [{'a': ''}, {'a': 'b'}])
