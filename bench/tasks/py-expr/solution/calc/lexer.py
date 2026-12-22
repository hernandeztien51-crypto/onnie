import re

from .errors import CalcError

TOKEN = re.compile(r"\s*(?:(\d+\.?\d*|\.\d+)|([-+*/^()]))")


def tokens(text):
    out, pos, text = [], 0, text.rstrip()
    while pos < len(text):
        m = TOKEN.match(text, pos)
        if not m:
            raise CalcError(f"unexpected input at {pos}")
        out.append(float(m[1]) if m[1] else m[2])
        pos = m.end()
    return out
