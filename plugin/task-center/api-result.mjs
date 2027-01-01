export function failure(code, message, extra) {
  return Object.assign({ ok: false, code: code, message: message }, extra === undefined ? {} : extra)
}

export function ok(payload) {
  return Object.assign({ ok: true }, payload === undefined ? {} : payload)
}

export function messageOf(error) {
  return String((error && error.message) || error)
}
