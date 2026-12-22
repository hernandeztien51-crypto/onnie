from .ttl import TTLCache


class Users:
    def __init__(self, fetch, clock=None):
        self.fetch = fetch
        self.cache = TTLCache(maxsize=2, ttl=60, clock=clock)

    def get(self, uid):
        try:
            return self.cache[uid]
        except KeyError:
            user = self.cache[uid] = self.fetch(uid)
            return user

    def forget(self, uid):
        if uid in self.cache:
            del self.cache[uid]
