const CODES = { SAVE10: { percent: 10 }, HALF: { percent: 50 }, FIVER: { flat: 500 } };
export function findCode(code) {
  return code ? CODES[code.toUpperCase()] ?? null : null;
}
