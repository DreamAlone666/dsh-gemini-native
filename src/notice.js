const statusPath = '/api/dsh-gemini-native/status'
const recentLimit = 256

// Confirm only unambiguous assemblies, never mutate their contents here.
function expectedPrompt({ sections, variables }) {
  const expected = new Map()
  for (const { name, order, text, interpolate, retire, complete } of sections) {
    if (retire) continue
    if (complete || !name || expected.has(name)) return undefined
    let rendered = text
    if (interpolate !== false) {
      // Do not scan substituted values a second time.
      const variable = /\{\{([a-z][a-z0-9_]*)\}\}/gu
      if (text.replace(variable, '').includes('{{')) return undefined
      let invalid = false
      rendered = text.replace(variable, (_, key) => {
        if (typeof variables?.[key] !== 'string') { invalid = true; return '' }
        return variables[key]
      })
      if (invalid) return undefined
    }
    rendered = rendered.trim()
    if (rendered) expected.set(name, { order, text: rendered })
  }
  return expected.size ? expected : undefined
}

// Only contentIndex identifies instructions. Replacement and retirement notices
// may mention old translations, and a reset can have unowned notice blocks.
export function promptUpdates({ source, content }) {
  if (!Array.isArray(source?.sections) || !Array.isArray(content)) return null
  const updates = new Map()
  for (const section of source.sections) {
    if (typeof section?.name !== 'string' || !section.name || updates.has(section.name)) return null
    const { name, state, order, contentIndex } = section
    if (state === 'retired') {
      updates.set(name, null)
      continue
    }
    if (state !== 'active' || !Number.isSafeInteger(contentIndex)) return null
    const block = content[contentIndex]
    if (block?.type !== 'text' || typeof block.text !== 'string') return null
    updates.set(name, block.text ? { order, text: block.text } : null)
  }
  return updates
}

function confirmsPrompt(messages, expected) {
  const active = new Map()
  let known = true
  for (const message of messages) {
    if (message.role !== 'system' || message.source?.kind !== 'system-prompt') continue
    if (message.source.reset) {
      active.clear()
      known = true
    }
    const updates = promptUpdates(message)
    if (!updates || message.source.complete) { known = false; continue }
    for (const [name, section] of updates) {
      if (section) active.set(name, section)
      else active.delete(name)
    }
  }
  if (!known || active.size !== expected.size) return false
  for (const [name, { text, order }] of expected) {
    const actual = active.get(name)
    if (actual?.text !== text || actual.order !== order) return false
  }
  return true
}

function normalizeStats(stats) {
  if (!stats || typeof stats !== 'object') return null
  if (!Number.isSafeInteger(stats.matched) || stats.matched < 0) return null
  if (!Number.isSafeInteger(stats.total) || stats.total < 0) return null
  const missedBuiltins = Array.isArray(stats.missedBuiltins)
    ? stats.missedBuiltins.filter(name => typeof name === 'string' && name.length > 0).slice(0, 6)
    : []
  return { matched: stats.matched, total: stats.total, missedBuiltins }
}

const nonNegativeCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null

function normalizeResponseModel(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { first, last, status } = value
  const validModel = name => typeof name === 'string' && /^[a-zA-Z0-9._:/@+-]{1,180}$/u.test(name)
  return validModel(first) && validModel(last) && ['match', 'mismatch', 'changed', 'unknown'].includes(status)
    ? { first, last, status } : null
}

function normalizeTransport(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null
  const total = nonNegativeCount(snapshot.totalHistoryTurns)
  const replayed = nonNegativeCount(snapshot.replayedHistoryTurns)
  const same = nonNegativeCount(snapshot.sameModelReplayedTurns)
  const cross = nonNegativeCount(snapshot.crossModelReplayedTurns)
  const current = nonNegativeCount(snapshot.currentModelHistoryTurns)
  const candidates = nonNegativeCount(snapshot.crossModelCandidateTurns)
  const validReplay = total !== null && replayed !== null && replayed <= total
    && same !== null && cross !== null && same + cross === replayed
  const classified = validReplay && current !== null && same <= current && cross <= total - current
  return {
    provider: typeof snapshot.provider === 'string' ? snapshot.provider : '',
    model: typeof snapshot.model === 'string' ? snapshot.model : '',
    status: snapshot.status === 'url-mismatch' ? 'url-mismatch' : 'ok',
    totalHistoryTurns: total,
    replayedHistoryTurns: validReplay ? replayed : null,
    currentModelHistoryTurns: classified ? current : null,
    sameModelReplayedTurns: validReplay ? same : null,
    crossModelReplayedTurns: validReplay ? cross : null,
    crossModelCandidateTurns: classified && candidates !== null && cross <= candidates && candidates <= total - current
      ? candidates : null,
    crossModelHttp400: validReplay && cross > 0 && snapshot.crossModelHttp400 === true,
    searchConfigured: snapshot.searchConfigured === true,
    searchInjected: snapshot.searchInjected === true,
    searchMode: ['mixed', 'search-only', 'skipped', 'off'].includes(snapshot.searchMode) ? snapshot.searchMode : 'off',
    localToolCount: Number.isSafeInteger(snapshot.localToolCount) && snapshot.localToolCount >= 0
      ? snapshot.localToolCount : 0,
    responseModel: normalizeResponseModel(snapshot.responseModel),
    thinkingLevel: typeof snapshot.thinkingLevel === 'string' && snapshot.thinkingLevel.length > 0
      ? snapshot.thinkingLevel : null,
    recordedBytes: Number.isSafeInteger(snapshot.recordedBytes) && snapshot.recordedBytes >= 0
      ? snapshot.recordedBytes : null,
    recordedFrames: Number.isSafeInteger(snapshot.recordedFrames) && snapshot.recordedFrames >= 0
      ? snapshot.recordedFrames : null,
    recordStatus: ['saved', 'overflow', 'invalid', 'none'].includes(snapshot.recordStatus)
      ? snapshot.recordStatus : null,
  }
}

export function localizationNotice(ctx, config, routeConfigOf) {
  const candidates = new WeakMap()
  const recent = new Map()
  const subscribers = new Set()
  const encoder = new TextEncoder()

  function detailSnapshot(entry) {
    if (!entry) return { localizedProvider: null, prompt: null, transport: null }
    const localizeActive = entry.localizedProvider !== null
      && routeConfigOf(config.routes.get(), entry.localizedProvider).localizePrompt
    return {
      localizedProvider: localizeActive ? entry.localizedProvider : null,
      prompt: localizeActive ? entry.prompt : null,
      transport: entry.transport,
    }
  }

  function updateSession(sessionId, patch) {
    const prev = recent.get(sessionId) ?? { localizedProvider: null, prompt: null, transport: null }
    const next = {
      localizedProvider: Object.hasOwn(patch, 'localizedProvider') ? patch.localizedProvider : prev.localizedProvider,
      prompt: Object.hasOwn(patch, 'prompt') ? patch.prompt : prev.prompt,
      transport: Object.hasOwn(patch, 'transport') ? patch.transport : prev.transport,
    }
    const prevDetail = JSON.stringify(detailSnapshot(prev))
    const nextDetail = JSON.stringify(detailSnapshot(next))
    const isEmpty = next.localizedProvider === null && next.prompt === null && next.transport === null
    if (isEmpty) {
      recent.delete(sessionId)
    } else {
      if (recent.has(sessionId) && prevDetail === nextDetail) return
      recent.delete(sessionId)
      recent.set(sessionId, next)
      if (recent.size > recentLimit) {
        const evicted = recent.keys().next().value
        recent.delete(evicted)
        publish(evicted, JSON.stringify(detailSnapshot(undefined)))
      }
    }
    if (prevDetail !== nextDetail) publish(sessionId, nextDetail)
  }

  function publish(sessionId, payload) {
    for (const sub of subscribers) {
      if (sub.sessionId === sessionId) sub.update(payload)
    }
  }

  ctx.on('llm/stream', (options, next) => {
    const stream = next()
    const candidate = candidates.get(options.signal)
    if (!candidate || options.signal.aborted || candidate.sessionId !== options.sessionId || candidate.provider !== options.provider) return stream
    const confirmed = config.showStatusNotice.get() && candidate.prompt !== undefined
      && routeConfigOf(config.routes.get(), options.provider).localizePrompt
      && confirmsPrompt(options.messages, candidate.prompt)
    updateSession(candidate.sessionId, {
      localizedProvider: confirmed ? candidate.provider : null,
      prompt: confirmed && candidate.stats ? { provider: candidate.provider, ...candidate.stats } : null,
    })
    return stream
  })

  function watch(request) {
    const url = new URL(request.url)
    const sessionId = url.searchParams.get('sessionId')
    if (!sessionId || sessionId.length > 256) return new Response(null, { status: 400 })
    if (!config.showStatusNotice.get() || request.signal.aborted) return new Response(null, { status: 204 })
    let pending = JSON.stringify(detailSnapshot(recent.get(sessionId)))
    let sent
    let controller
    let closed = false
    const cleanup = () => {
      subscribers.delete(sub)
      request.signal.removeEventListener('abort', close)
    }
    function close() {
      if (closed) return
      closed = true
      cleanup()
      try { controller.close() } catch { /* Stream may already be closed. */ }
    }
    function flush() {
      if (closed || controller.desiredSize <= 0 || sent === pending) return
      sent = pending
      controller.enqueue(encoder.encode(`data: ${sent}\n\n`))
    }
    const sub = { sessionId, close, update(payload) { pending = payload; flush() } }
    return new Response(new ReadableStream({
      start(stream) {
        controller = stream
        subscribers.add(sub)
        request.signal.addEventListener('abort', close, { once: true })
        flush()
      },
      pull: flush,
      cancel() {
        closed = true
        cleanup()
      },
    }), { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } })
  }

  // The shared /api carrier authenticates requests and admits only owner peers
  // to exact Fetch routes. No prompt text or credentials cross it.
  ctx.connection.fetch.register({ path: statusPath, methods: ['GET'], requestBody: 'buffered', fetch: watch })
  ctx.effect(() => () => {
    for (const sub of [...subscribers]) sub.close()
    recent.clear()
  })

  return {
    remember(context, provider, localized, stats = null) {
      const sessionId = context?.agent?.id
      const signal = context?.signal
      if (!sessionId || !signal || typeof provider !== 'string' || provider.length === 0) return
      const prompt = localized && config.showStatusNotice.get() ? expectedPrompt(localized) : undefined
      candidates.set(signal, { sessionId, provider, prompt, stats: normalizeStats(stats) })
    },
    recordTransport(sessionId, snapshot) {
      if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) return
      if (snapshot === null) {
        // Allow invalidation while hidden so reopening cannot revive an old alert.
        updateSession(sessionId, { transport: null })
        return
      }
      if (!config.showStatusNotice.get()) return
      const transport = normalizeTransport(snapshot)
      if (!transport) return
      updateSession(sessionId, { transport })
    },
  }
}
