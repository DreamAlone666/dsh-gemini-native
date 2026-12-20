// Treat only recognizable Gemini families as comparable. Deployments and
// custom aliases are not evidence of a switch just because their IDs differ.
function modelKey(value) {
  const id = value.toLowerCase().replace(/^(?:google\/)?(?:models\/)?(?:gemini-)?/u, '')
  return family(id) ? id.replace(/-(?:minimal|low|medium|high|xhigh)$/u, '') : value
}

function family(key) {
  return /^(?:(\d+(?:\.\d+)?-(?:carbon|hydrogen|neon|argon|flash-lite|flash(?!-lite)|pro)|helium))(?:-|$)/u.exec(key)?.[1]
}

function compare(requested, reported) {
  if (requested === reported) return 'match'
  const a = family(requested)
  const b = family(reported)
  if (!a || !b || a === b) return 'unknown'
  return 'mismatch'
}

// One observer per fetch, not per turn. Keep only the endpoints and a sticky
// change flag: A → B → A is still inconsistent. No response ID leaves here.
export function observeResponseModel(requested) {
  const expected = modelKey(requested)
  let responseId
  let snapshot
  return payload => {
    const id = payload?.responseId
    let reset = false
    if (typeof id === 'string' && id.length > 0 && id.length <= 256 && id !== responseId) {
      reset = responseId !== undefined && snapshot !== undefined
      if (reset) snapshot = undefined
      responseId = id
    }
    const last = payload?.modelVersion
    if (typeof last !== 'string' || last === snapshot?.last || !/^[a-zA-Z0-9._:/@+-]{1,180}$/u.test(last)) {
      return reset ? null : undefined
    }
    const first = snapshot?.first ?? last
    const key = modelKey(last)
    const changed = snapshot?.status === 'changed' || modelKey(first) !== key
    snapshot = { first, last, status: changed ? 'changed' : compare(expected, key) }
    return snapshot
  }
}
