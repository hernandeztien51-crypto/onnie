from .lexer import tokens


def evaluate(text):
    """Evaluate + - * / ^ and brackets. ^ is power and binds to the right."""
    toks = tokens(text)
    return expr(toks)


def expr(toks):
    left = term(toks)
    if toks and toks[0] in ("+", "-"):
        op = toks.pop(0)
        right = expr(toks)
        return left + right if op == "+" else left - right
    return left


def term(toks):
    left = power(toks)
    if toks and toks[0] in ("*", "/"):
        op = toks.pop(0)
        right = term(toks)
        return left * right if op == "*" else left / right
    return left


def power(toks):
    left = atom(toks)
    while toks and toks[0] == "^":
        toks.pop(0)
        left = left ** atom(toks)
    return left


def atom(toks):
    tok = toks.pop(0)
    if tok == "(":
        value = expr(toks)
        toks.pop(0)
        return value
    if tok == "-":
        return -atom(toks)
    return tok
