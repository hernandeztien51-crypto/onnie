"""A bounded cache with expiry."""
import time
from collections import OrderedDict


class TTLCache:
    def __init__(self, maxsize, ttl, clock=None):
        if maxsize < 1 or ttl <= 0:
            raise ValueError("maxsize must be >= 1 and ttl > 0")
        self.maxsize, self.ttl, self.clock = maxsize, ttl, clock or time.monotonic
        self.hits = self.misses = 0
        self._d = OrderedDict()

    def _purge(self):
        now = self.clock()
        for k in [k for k, (_, end) in self._d.items() if now >= end]:
            del self._d[k]

    def __setitem__(self, key, value):
        self._purge()
        if key not in self._d and len(self._d) >= self.maxsize:
            self._d.popitem(last=False)
        self._d[key] = (value, self.clock() + self.ttl)
        self._d.move_to_end(key)

    def __getitem__(self, key):
        if key not in self:
            self.misses += 1
            raise KeyError(key)
        self.hits += 1
        self._d.move_to_end(key)
        return self._d[key][0]

    def get(self, key, default=None):
        try:
            return self[key]
        except KeyError:
            return default

    def __delitem__(self, key):
        self._purge()
        del self._d[key]

    def __contains__(self, key):
        return key in self._d and self.clock() < self._d[key][1]

    def __len__(self):
        self._purge()
        return len(self._d)

    def __iter__(self):
        self._purge()
        return iter(list(self._d))
