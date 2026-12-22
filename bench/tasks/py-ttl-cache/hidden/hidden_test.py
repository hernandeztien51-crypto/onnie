import unittest
from cache import TTLCache
from cache.service import Users


class Clock:
    t = 0
    def __call__(self): return self.t


class T(unittest.TestCase):
    def setUp(self):
        self.c = Clock(); self.k = TTLCache(2, 10, clock=self.c)
    def test_expiry_boundary(self):
        self.k['a'] = 1; self.c.t = 9.99; self.assertEqual(self.k['a'], 1)
        self.c.t = 10
        with self.assertRaises(KeyError): self.k['a']
        self.assertNotIn('a', self.k); self.assertEqual(len(self.k), 0)
    def test_reset_restarts_ttl(self):
        self.k['a'] = 1; self.c.t = 6; self.k['a'] = 2; self.c.t = 12; self.assertEqual(self.k['a'], 2)
    def test_lru(self):
        self.k['a'] = 1; self.k['b'] = 2; self.k.get('a'); self.k['c'] = 3
        self.assertEqual(list(self.k), ['a', 'c'])
    def test_contains_is_not_use(self):
        self.k['a'] = 1; self.k['b'] = 2; 'a' in self.k; self.k['c'] = 3; self.assertNotIn('a', self.k)
    def test_expired_dropped_before_lru(self):
        self.k['a'] = 1; self.c.t = 5; self.k['b'] = 2; self.c.t = 9; self.k['a']; self.c.t = 11; self.k['c'] = 3
        self.assertEqual(sorted(self.k), ['b', 'c'])
    def test_overwrite_when_full_keeps_others(self):
        self.k['a'] = 1; self.k['b'] = 2; self.k['b'] = 3; self.assertEqual(self.k['a'], 1)
    def test_counts(self):
        self.k['a'] = None; self.k.get('a'); self.k.get('z', 5); 'a' in self.k
        try: self.k['q']
        except KeyError: pass
        self.assertEqual((self.k.hits, self.k.misses), (1, 2))
    def test_none_value(self):
        self.k['a'] = None; self.assertIsNone(self.k.get('a', 7))
    def test_delete(self):
        self.k['a'] = 1; del self.k['a']
        with self.assertRaises(KeyError): del self.k['a']
    def test_args(self):
        for a in ((0, 1), (1, 0), (1, -1)):
            with self.assertRaises(ValueError): TTLCache(*a)
    def test_default_clock(self):
        k = TTLCache(1, 50); k['a'] = 1; self.assertEqual(k['a'], 1)
    def test_service(self):
        n = []; u = Users(lambda i: n.append(i) or i, clock=self.c)
        u.get(1); u.get(1); u.forget(1); u.get(1); u.forget(9); self.assertEqual(n, [1, 1])
