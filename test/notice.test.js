import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import * as plugin from '../src/index.js'
import { localizationNotice } from '../src/notice.js'
import { mountSessionServices, openTestSession } from './dsh-runtime.js'

const installed = process.env.DSH_INSTALL_DIR
const URL = 'http://localhost/api/dsh-gemini-native/status?sessionId=session-a'
const geminiProvider = 'gemini-relay'
const otherProvider = 'other-provider'
const model = 'gemini-4-argon'
const chineseIdentity = '你是由 DeepSeek Harness 驱动的 AI 智能体。'
const send = text => ({
  role: 'system', content: [{ type: 'text', text }],
  source: { kind: 'system-prompt', sections: [{ name: 'harness:identity', state: 'active', order: 0, contentIndex: 0 }] },
})

async function installedFixture(t) {
  const require = createRequire(join(installed, 'package.json'))
  const load = spec => import(pathToFileURL(require.resolve(spec)).href)
  const { Context } = await load('@deepseek-ai/cordis')
  const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt')
  const ctx = new Context()
  const routes = new Map()
  const fibers = []
  ctx.provide('connection', { fetch: { register(def) { routes.set(def.path, def); return () => routes.delete(def.path) } } })
  await mountSessionServices(ctx, fibers)
  fibers.push(await ctx.plugin(SystemPrompt, { personaPrefix: 'You are a coding agent powered by the {{model}} model.' }))
  ctx.systemPrompt.variable('model', context => context.modelSelection?.model)
  const { session, close } = await openTestSession(ctx, 'session-a')
  t.after(async () => {
    await close()
    for (const fiber of fibers.reverse()) await fiber.dispose()
  })
  async function assemble(signal, provider = geminiProvider) {
    const assembly = await ctx.systemPrompt.assemble({ signal, session, agent: { id: session.id }, modelSelection: { provider, model } })
    for (const { message, intent } of assembly.systemUpdates(false)) session.append('system/message', { message }, intent)
    return session.surface.systemNodes.map(({ seq }) => session.eventAt(seq).data.message)
  }
  return { ctx, routes, fibers, assemble }
}

test('installed DSH: notice confirms the actual localized request per provider, not selection or inherited text', { skip: !installed, timeout: 5000 }, async t => {
  const { ctx, routes, fibers, assemble } = await installedFixture(t)
  const fiber = await ctx.plugin(plugin, { showStatusNotice: false })
  fibers.push(fiber)
  const path = '/api/dsh-gemini-native/status'
  const route = () => routes.get(path)
  assert.equal(route().path, path)
  assert.equal(route().fetch(new Request(URL)).status, 204)
  await fiber.update({
    routes: { [geminiProvider]: { localizePrompt: true, nativeHistory: false, googleSearch: false } },
    showStatusNotice: true,
  })

  const abort = new AbortController()
  t.after(() => abort.abort())
  const response = route().fetch(new Request(URL, { signal: abort.signal }))
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  const reader = response.body.getReader()
  const read = async () => {
    const frame = await reader.read()
    return frame.done ? undefined : JSON.parse(new TextDecoder().decode(frame.value).slice('data: '.length)).localizedProvider
  }
  assert.equal(await read(), null)
  const streamStub = { async *[Symbol.asyncIterator]() {} }
  const fakeRuntime = {}
  function request({ sessionId = 'session-a', signal, provider = geminiProvider, selectedModel = model, messages }) {
    assert.strictEqual(ctx.waterfall(fakeRuntime, 'llm/stream', Object.freeze({
      sessionId, signal, provider, model: selectedModel, messages,
    }), () => streamStub), streamStub)
  }
  const signal = new AbortController().signal
  const localized = await assemble(signal)
  assert.equal(localized.length, 1)
  assert.equal(localized[0].content.length, 2)
  assert.match(localized[0].content[1].text, /你是由 gemini-4-argon 模型/u)

  // Before a request, and for foreign signals, sessions, or providers, no positive evidence.
  const snapshot = async () => {
    const probe = route().fetch(new Request(URL)).body.getReader()
    try { return (await readSseJson(probe)).localizedProvider }
    finally { await probe.cancel() }
  }
  assert.equal(await snapshot(), null)
  request({ signal: AbortSignal.timeout(100), messages: localized })
  request({ sessionId: 'session-b', signal, messages: localized })
  request({ signal, provider: otherProvider, messages: localized })
  assert.equal(await snapshot(), null)
  const head = localized[0]
  for (const extra of [
    { ...head, source: { kind: 'system-prompt' } },
    { ...head, content: [] },
    { ...head, content: [{ type: 'text', text: 'Overridden' }, head.content[1]] },
  ]) {
    request({ signal, messages: [head, extra] })
    assert.equal(await snapshot(), null)
  }
  request({ signal, provider: geminiProvider, messages: localized })
  assert.equal(await read(), geminiProvider)

  // No new message on an unchanged attempt. Later system messages are deltas,
  // not new whole prompts. Retirement notices do not count as sections.
  assert.equal((await assemble(signal)).length, 1)
  let status = '   plan active  '
  const retire = ctx.systemPrompt.section({ name: 'test:plan', order: 25, text: () => status, replacement: chineseIdentity })
  request({ signal, messages: await assemble(signal) })
  assert.equal(await read(), geminiProvider, 'one more section counted')
  status = 'plan inactive'
  const replaced = await assemble(signal)
  assert.equal(replaced.at(-1).source.sections[0].contentIndex, 1)
  request({ signal, messages: replaced })
  assert.equal(await snapshot(), geminiProvider)
  retire()
  const retired = await assemble(signal)
  assert.equal(retired.at(-1).source.sections[0].state, 'retired')
  request({ signal, messages: retired })
  assert.equal(await read(), geminiProvider, 'retirement restores the original count')

  // A complete custom prompt can coincidentally contain a known translation.
  const complete = ctx.systemPrompt.section({ name: 'custom', order: 0, text: chineseIdentity, complete: true })
  const custom = await assemble(signal)
  assert.equal(custom.at(-1).source.complete, true)
  request({ signal, messages: custom })
  assert.equal(await read(), null)
  complete()

  request({ signal, messages: await assemble(signal) })
  assert.equal(await read(), geminiProvider)
  request({ signal, provider: otherProvider, messages: await assemble(signal, otherProvider) })
  assert.equal(await read(), null)
  abort.abort()
  assert.equal(await read(), undefined)
})

function noticeFixture({ showStatusNotice = true, routes = {} } = {}) {
  const handlers = new Map()
  const registered = new Map()
  const cleanups = []
  let show = showStatusNotice
  let currentRoutes = routes
  const ctx = {
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
    },
    connection: {
      fetch: {
        register(def) {
          registered.set(def.path, def)
          return () => registered.delete(def.path)
        },
      },
    },
    effect(fn) { cleanups.push(fn()) },
  }
  const config = {
    showStatusNotice: { get: () => show },
    routes: { get: () => currentRoutes },
  }
  const notice = localizationNotice(ctx, config, plugin.routeConfigOf)
  const route = () => registered.get('/api/dsh-gemini-native/status')
  const streamStub = { async *[Symbol.asyncIterator]() {} }
  function emitStream(options) {
    for (const fn of handlers.get('llm/stream') ?? []) {
      fn(options, () => streamStub)
    }
  }
  return {
    notice,
    route,
    emitStream,
    setShow(value) { show = value },
    setRoutes(value) { currentRoutes = value },
    dispose() { for (const fn of cleanups.splice(0).reverse()) fn?.() },
  }
}

async function readSseJson(reader) {
  const frame = await reader.read()
  return frame.done ? undefined : JSON.parse(new TextDecoder().decode(frame.value).slice('data: '.length))
}

test('status SSE sends only structured stats, omits upstream host, and enforces the 256 session cap', async t => {
  const f = noticeFixture({
    showStatusNotice: false,
    routes: { [geminiProvider]: { localizePrompt: true, nativeHistory: true, googleSearch: true } },
  })
  t.after(() => f.dispose())

  assert.equal(f.route().fetch(new Request(URL)).status, 204)
  assert.equal(f.route().fetch(new Request('http://localhost/api/dsh-gemini-native/status')).status, 400)

  f.setShow(true)
  const preAborted = new AbortController()
  preAborted.abort()
  assert.equal(f.route().fetch(new Request(URL, { signal: preAborted.signal })).status, 204)

  const detailAbort = new AbortController()
  t.after(() => detailAbort.abort())
  const detailReader = f.route().fetch(new Request(URL, { signal: detailAbort.signal })).body.getReader()
  assert.deepEqual(await readSseJson(detailReader), {
    localizedProvider: null,
    prompt: null,
    transport: null,
  })

  // Confirm localized prompt + stats.
  const signal = new AbortController().signal
  const localizedPresentation = {
    sections: [{ name: 'harness:identity', order: 0, text: chineseIdentity, interpolate: false }],
    variables: {},
  }
  const stats = { matched: 4, total: 6, missedBuiltins: ['tool:read', 'tool:edit'] }
  f.notice.remember({ agent: { id: 'session-a' }, signal }, geminiProvider, localizedPresentation, stats)
  f.emitStream({
    sessionId: 'session-a',
    signal,
    provider: geminiProvider,
    model,
    messages: [send(chineseIdentity)],
  })

  assert.deepEqual(await readSseJson(detailReader), {
    localizedProvider: geminiProvider,
    prompt: { provider: geminiProvider, matched: 4, total: 6, missedBuiltins: ['tool:read', 'tool:edit'] },
    transport: null,
  })

  // recordTransport updates the status watcher, deduplicates identical snapshots, and emits when finalized.
  const outbound = {
    provider: geminiProvider,
    model,
    status: 'ok',
    totalHistoryTurns: 3,
    replayedHistoryTurns: 2,
    currentModelHistoryTurns: 1,
    sameModelReplayedTurns: 1,
    crossModelReplayedTurns: 1,
    crossModelCandidateTurns: 2,
    crossModelHttp400: false,
    searchConfigured: true,
    searchInjected: true,
    searchMode: 'mixed',
    localToolCount: 3,
    responseModel: null,
    thinkingLevel: 'XHIGH',
    recordedBytes: null,
    recordedFrames: null,
    recordStatus: null,
  }
  f.notice.recordTransport('session-a', { ...outbound, host: 'relay.test' })
  // Duplicate identical snapshot must not emit another event.
  f.notice.recordTransport('session-a', { ...outbound })
  const inbound = { ...outbound, recordedBytes: 1024, recordedFrames: 3, recordStatus: 'saved' }
  f.notice.recordTransport('session-a', inbound)

  assert.deepEqual(await readSseJson(detailReader), {
    localizedProvider: geminiProvider,
    prompt: { provider: geminiProvider, matched: 4, total: 6, missedBuiltins: ['tool:read', 'tool:edit'] },
    transport: outbound,
  })
  assert.deepEqual(await readSseJson(detailReader), {
    localizedProvider: geminiProvider,
    prompt: { provider: geminiProvider, matched: 4, total: 6, missedBuiltins: ['tool:read', 'tool:edit'] },
    transport: inbound,
  })

  // Switching to a non-localized provider clears localizedProvider & prompt while keeping transport.
  const switchSignal = new AbortController().signal
  f.notice.remember({ agent: { id: 'session-a' }, signal: switchSignal }, otherProvider, undefined, null)
  f.emitStream({
    sessionId: 'session-a',
    signal: switchSignal,
    provider: otherProvider,
    model: 'other-model',
    messages: [send('English prompt')],
  })
  assert.deepEqual(await readSseJson(detailReader), {
    localizedProvider: null,
    prompt: null,
    transport: inbound,
  })

  // Re-establish localized prompt on session-a, then push 256 other sessions to test LRU eviction.
  const signal2 = new AbortController().signal
  f.notice.remember({ agent: { id: 'session-a' }, signal: signal2 }, geminiProvider, localizedPresentation, stats)
  f.emitStream({
    sessionId: 'session-a',
    signal: signal2,
    provider: geminiProvider,
    model,
    messages: [send(chineseIdentity)],
  })
  assert.deepEqual(await readSseJson(detailReader), {
    localizedProvider: geminiProvider,
    prompt: { provider: geminiProvider, matched: 4, total: 6, missedBuiltins: ['tool:read', 'tool:edit'] },
    transport: inbound,
  })

  for (let i = 0; i < 256; i++) {
    f.notice.recordTransport(`lru-session-${i}`, { ...inbound, model: `m-${i}` })
  }
  assert.deepEqual(await readSseJson(detailReader), {
    localizedProvider: null,
    prompt: null,
    transport: null,
  })
})

test('status SSE exposes only validated response model fields', async t => {
  const f = noticeFixture()
  t.after(() => f.dispose())
  async function check(responseModel) {
    f.notice.recordTransport('session-a', { provider: geminiProvider, model, responseModel })
    const reader = f.route().fetch(new Request(URL)).body.getReader()
    try { return (await readSseJson(reader)).transport.responseModel } finally { await reader.cancel() }
  }
  const valid = { first: 'models/gemini+v.1_2@alias:3', last: 'a'.repeat(180), status: 'changed' }
  for (const status of ['match', 'mismatch', 'changed', 'unknown']) {
    assert.deepEqual(await check({ ...valid, status, responseId: 'not-shared', content: 'secret' }), { ...valid, status })
  }
  for (const invalid of [undefined, null, '', 'a b', 'b\n', [], 123, 'a'.repeat(181)]) {
    assert.equal(await check({ ...valid, first: invalid }), null)
    assert.equal(await check({ ...valid, last: invalid }), null)
  }
  assert.equal(await check({ ...valid, status: 'guessed' }), null)
})

test('status SSE validates replay partitions separately from source totals and HTTP 400 attribution', async t => {
  const f = noticeFixture({ showStatusNotice: true, routes: {} })
  t.after(() => f.dispose())
  const outbound = {
    provider: geminiProvider, model, totalHistoryTurns: 4, replayedHistoryTurns: 3,
    currentModelHistoryTurns: 1, sameModelReplayedTurns: 1, crossModelReplayedTurns: 2,
    crossModelCandidateTurns: 3, crossModelHttp400: true,
  }
  async function snapshot(overrides = {}) {
    f.notice.recordTransport('session-a', { ...outbound, ...overrides })
    const reader = f.route().fetch(new Request(URL)).body.getReader()
    try { return (await readSseJson(reader)).transport } finally { await reader.cancel() }
  }
  const classified = await snapshot()
  for (const [key, value] of Object.entries(outbound)) assert.equal(classified[key], value)

  const unclassified = await snapshot({ currentModelHistoryTurns: 3 })
  assert.equal(unclassified.currentModelHistoryTurns, null)
  assert.equal(unclassified.crossModelCandidateTurns, null)
  assert.equal(unclassified.totalHistoryTurns, 4)
  assert.equal(unclassified.replayedHistoryTurns, 3)
  assert.equal(unclassified.sameModelReplayedTurns, 1)
  assert.equal(unclassified.crossModelReplayedTurns, 2)
  assert.equal(unclassified.crossModelHttp400, true)

  const invalid = await snapshot({ crossModelReplayedTurns: 3 })
  for (const key of [
    'replayedHistoryTurns', 'sameModelReplayedTurns', 'crossModelReplayedTurns',
    'currentModelHistoryTurns', 'crossModelCandidateTurns',
  ]) assert.equal(invalid[key], null)
  assert.equal(invalid.totalHistoryTurns, 4)
  assert.equal(invalid.crossModelHttp400, false)

  const noCross = await snapshot({ replayedHistoryTurns: 1, crossModelReplayedTurns: 0 })
  assert.equal(noCross.crossModelHttp400, false)
  assert.equal(noCross.crossModelCandidateTurns, 3, 'candidates alone do not justify an alert')

  await snapshot()
  f.setShow(false)
  f.notice.recordTransport('session-a', null)
  f.setShow(true)
  const reader = f.route().fetch(new Request(URL)).body.getReader()
  try { assert.equal((await readSseJson(reader)).transport, null, 'reopening the dock must not revive an invalidated alert') }
  finally { await reader.cancel() }
})

test('installed DSH: status SSE computes prompt stats (matched, total, missedBuiltins capped at 6) without leaking prompt text', { skip: !installed, timeout: 5000 }, async t => {
  const { ctx, routes, fibers, assemble } = await installedFixture(t)

  // Add 7 built-in-named sections with customized text (should cap missedBuiltins at 6),
  // 1 empty built-in section (must be ignored for both total and missedBuiltins),
  // and 1 third-party section (counted in total, not in missedBuiltins).
  const customBuiltins = ['tool:bash', 'tool:read', 'tool:write', 'tool:edit', 'tool:glob', 'tool:grep', 'tool:jobs']
  const disposers = [
    ...customBuiltins.map((name, i) => ctx.systemPrompt.section({ name, order: 10 + i, text: `Custom ${name}` })),
    ctx.systemPrompt.section({ name: 'tool:web_fetch', order: 20, text: '' }),
    ctx.systemPrompt.section({ name: 'third-party:note', order: 30, text: 'Third-party guidance' }),
  ]
  t.after(() => { for (const dispose of disposers) dispose() })

  const fiber = await ctx.plugin(plugin, {
    routes: { [geminiProvider]: { localizePrompt: true, nativeHistory: false, googleSearch: false } },
    showStatusNotice: true,
  })
  fibers.push(fiber)

  const abort = new AbortController()
  t.after(() => abort.abort())
  const detailRoute = routes.get('/api/dsh-gemini-native/status')
  const reader = detailRoute.fetch(new Request(URL, { signal: abort.signal })).body.getReader()
  assert.deepEqual(await readSseJson(reader), { localizedProvider: null, prompt: null, transport: null })

  const signal = new AbortController().signal
  const messages = await assemble(signal)
  const streamStub = { async *[Symbol.asyncIterator]() {} }
  ctx.waterfall({}, 'llm/stream', Object.freeze({
    sessionId: 'session-a', signal, provider: geminiProvider, model, messages,
  }), () => streamStub)

  const frame = await readSseJson(reader)
  assert.equal(frame.localizedProvider, geminiProvider)
  assert.equal(frame.transport, null)
  assert.equal(frame.prompt.provider, geminiProvider)
  assert.equal(frame.prompt.matched, 2) // harness:identity + deployment:persona-prefix
  assert.equal(frame.prompt.total, 10) // 2 matched + 7 customBuiltins + 1 third-party (empty web_fetch excluded)
  assert.deepEqual(frame.prompt.missedBuiltins, customBuiltins.slice(0, 6))
  assert.equal(JSON.stringify(frame).includes('Third-party guidance'), false)
  assert.equal(JSON.stringify(frame).includes('你是由'), false)
})
