export function reply(status, body = '', headers = {}) {
  return { status, body, headers };
}
