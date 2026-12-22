import re

TOKEN = re.compile(r"\s*(?:(\d+\.?\d*)|(.))")


def tokens(text):
    out = []
    for number, op in TOKEN.findall(text):
        out.append(float(number) if number else op)
    return out
