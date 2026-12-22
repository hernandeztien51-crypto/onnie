def loads(text):
    """Parse CSV with a header row into a list of dicts."""
    lines = text.strip().split("\n")
    header = lines[0].split(",")
    return [dict(zip(header, line.split(","))) for line in lines[1:]]


def dumps(rows):
    """Write a list of dicts with the same keys as CSV."""
    header = list(rows[0])
    out = [",".join(header)]
    for row in rows:
        out.append(",".join(str(row[h]) for h in header))
    return "\n".join(out) + "\n"
