import unittest
import minicsv


class T(unittest.TestCase):
    def test_simple(self):
        self.assertEqual(minicsv.loads("a,b\n1,2\n"), [{"a": "1", "b": "2"}])


if __name__ == "__main__":
    unittest.main()
