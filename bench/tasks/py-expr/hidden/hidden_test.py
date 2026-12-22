import unittest
from calc import CalcError, evaluate


class T(unittest.TestCase):
    def test_values(self):
        for s, v in {'-2^2': -4, '2^3^2': 512, '10-4-3': 3, '2*-3': -6, '100/10/5': 2, '2^-1': .5, '(1+2)*3': 9, '--3': 3, ' 1 + 2 ': 3,
                     '.5*4': 2, '3.': 3, '8/4*2': 4, '-(2+1)^2': -9, '2^-2^2': 0.0625, '+4': 4, '1 - -1': 2, '2*3^2': 18, '-2*-2': 4}.items():
            with self.subTest(s): self.assertAlmostEqual(evaluate(s), v)
    def test_errors(self):
        for s in ('', '   ', '1/0', '(1', '1)', '1 2', '1+', '*2', '2 $ 3', '()', '1..2', '0^-1', 'abc', '(-8)^0.5', '9^9^9^9', '(' * 5000):
            with self.subTest(s[:20]):
                with self.assertRaises(CalcError): evaluate(s)
