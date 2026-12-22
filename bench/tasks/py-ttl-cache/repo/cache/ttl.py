"""A bounded cache with expiry."""


class TTLCache:
    """Mapping that holds at most `maxsize` live entries, each valid for `ttl` seconds.

    - `clock` is a zero-argument callable returning seconds; default time.monotonic.
    - An entry set at time t is live while clock() < t + ttl. Setting a key again restarts its ttl.
    - `cache[key]` raises KeyError when missing or expired. `get(key, default=None)` never raises.
    - When full, setting a new key first drops expired entries, then the least recently used one.
      Reading a live entry (by [] or get) counts as a use. `in` does not.
    - len() and iteration see live entries only. Iteration goes from least to most recently used.
    - `hits` and `misses` count lookups by [] and get.
    - maxsize < 1 or ttl <= 0 raises ValueError.
    """

    def __init__(self, maxsize, ttl, clock=None):
        raise NotImplementedError
