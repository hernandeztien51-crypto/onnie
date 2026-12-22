from .errors import CalcError
from .lexer import tokens


def evaluate(text):
    """Evaluate + - * / ^ and brackets. ^ is power and binds to the right."""
    toks = tokens(text)
    try:
        value = expr(toks)
    except (ZeroDivisionError, OverflowError, RecursionError) as e:
        raise CalcError(str(e)) from e
    if toks:
        raise CalcError(f"unexpected {toks[0]!r}")
    if isinstance(value, complex):
        raise CalcError("not a real number")
    return value


def expr(toks):
    left = term(toks)
    while toks and toks[0] in ("+", "-"):
        op = toks.pop(0)
        right = term(toks)
        left = left + right if op == "+" else left - right
    return left


def term(toks):
    left = unary(toks)
    while toks and toks[0] in ("*", "/"):
        op = toks.pop(0)
        right = unary(toks)
        left = left * right if op == "*" else left / right
    return left


def unary(toks):
    if toks and toks[0] in ("+", "-"):
        return -unary(toks) if toks.pop(0) == "-" else unary(toks)
    return power(toks)


def power(toks):
    base = atom(toks)
    if toks and toks[0] == "^":
        toks.pop(0)
        return base ** unary(toks)
    return base


def atom(toks):
    if not toks:
        raise CalcError("unexpected end")
    tok = toks.pop(0)
    if tok == "(":
        value = expr(toks)
        if not toks or toks.pop(0) != ")":
            raise CalcError("missing )")
        return value
    if not isinstance(tok, float):
        raise CalcError(f"unexpected {tok!r}")
    return tok
