def _rows(text):
    row, field, quoted, was_quoted, line, start, i = [], [], False, False, 1, 1, 0
    while i < len(text):
        c = text[i]
        if quoted:
            if c == '"' and text[i + 1:i + 2] == '"':
                field.append('"'); i += 1
            elif c == '"':
                quoted = False
            else:
                line += c == "\n"
                field.append(c)
        elif c == '"' and not field and not was_quoted:
            quoted = was_quoted = True
        elif c == ",":
            row.append("".join(field)); field, was_quoted = [], False
        elif c == "\n" or text[i:i + 2] == "\r\n":
            i += c == "\r"
            if row or field or was_quoted:
                yield start, row + ["".join(field)]
            line += 1
            row, field, was_quoted, start = [], [], False, line
        else:
            field.append(c)
        i += 1
    if quoted:
        raise ValueError(f"line {start}: unterminated quote")
    if row or field or was_quoted:
        yield start, row + ["".join(field)]


def loads(text):
    """Parse CSV with a header row into a list of dicts."""
    rows = _rows(text)
    _, header = next(rows, (0, []))
    out = []
    for line, row in rows:
        if len(row) > len(header):
            raise ValueError(f"line {line}: too many fields")
        out.append(dict(zip(header, row + [""] * (len(header) - len(row)))))
    return out


def _cell(value, alone):
    s = str(value)
    if any(c in s for c in ',"\r\n') or (alone and not s):
        return '"' + s.replace('"', '""') + '"'
    return s


def dumps(rows):
    """Write a list of dicts with the same keys as CSV."""
    if not rows:
        return ""
    header = list(rows[0])
    one = len(header) == 1
    return "".join(",".join(_cell(v, one) for v in r) + "\n" for r in [header, *([row[h] for h in header] for row in rows)])
