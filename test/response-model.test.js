import assert from 'node:assert/strict'
import { test } from 'node:test'
import { geminiTransport } from '../src/gemini-transport.js'
import { observeResponseModel } from '../src/response-model.js'

const carbon = 'gemini-4-carbon'
const lite = '3.1-flash-lite-05-2026'

test('version comparisons distinguish known families from aliases and snapshots', () => {
  for (const [request, version, status] of [
    [carbon, carbon, 'match'],
    ['models/gemini-4-neon-xhigh', 'gemini-4-neon', 'match'],
    ['google/gemini-4-hydrogen', 'models/gemini-4-hydrogen', 'match'],
    ['gemini-helium', 'models/gemini-helium', 'match'],
    ['gemini-helium', 'gemini-4-neon', 'mismatch'],
    [carbon, lite, 'mismatch'],
    ['gemini-4-hydrogen', 'gemini-4-neon', 'mismatch'],
    ['gemini-3.1-flash', lite, 'mismatch'],
    [carbon, `${carbon}-001`, 'unknown'],
    ['my-relay', carbon, 'unknown'],
    ['gemini-flash-latest', 'gemini-3.8-flash', 'unknown'],
  ]) {
    const observe = observeResponseModel(request)
    assert.deepEqual(observe({ modelVersion: version }), { first: version, last: version, status })
    assert.equal(observe({ modelVersion: version }), undefined, 'repeated versions do not republish')
  }
})

test('stream changes survive A → B → A but not a new response ID; malformed fields are ignored', () => {
  const observe = observeResponseModel(carbon)
  for (const value of [undefined, null, 42, {}, '', 'a'.repeat(181), 'bad\nname', '<model>']) {
    assert.equal(observe({ modelVersion: value }), undefined)
  }
  const frame = (modelVersion, responseId = 'same') => observe({ modelVersion, responseId })
  assert.equal(frame(carbon).status, 'match')
  assert.deepEqual(frame(lite), { first: carbon, last: lite, status: 'changed' })
  assert.deepEqual(frame(carbon), { first: carbon, last: carbon, status: 'changed' })
  assert.deepEqual(frame(lite, 'another'), { first: lite, last: lite, status: 'mismatch' })
  assert.equal(frame(undefined, 'third'), null, 'the new response has no reported version yet')
  assert.equal(frame(carbon, 'third').status, 'match')
})

function fixture(t) {
  const events = new Map()
  const reports = []
  const calls = []
  const original = globalThis.fetch
  const baseURL = 'https://offline.test/v1beta'
  let reply
  let enabled = true
  let route
  globalThis.fetch = (_url, init) => {
    calls.push(JSON.parse(init.body))
    return reply
  }
  t.after(() => { globalThis.fetch = original })
  geminiTransport({
    loader: { resolve: () => ({ moduleNamespace: { isAgentLoopRequest: () => true } }) },
    on: (name, listener) => events.set(name, listener),
    effect: start => t.after(start()),
  }, { routes: { get: () => route }, showStatusNotice: { get: () => enabled } },
  value => value, undefined, (_id, snapshot) => reports.push(snapshot))

  async function run(frames, { nativeHistory = true, googleSearch = false, visible = true, wait } = {}) {
    enabled = visible
    route = { nativeHistory, googleSearch }
    const wire = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
    reply = new Response(wire, { headers: { 'content-type': 'text/event-stream' } })
    const request = { provider: 'google', model: carbon, sessionId: 'test', messages: [] }
    const result = events.get('llm/stream')(request, async function* () {
      events.get('llm-pi-ai/request-headers')({ ...request, baseURL }, {}, () => ({}))
      const response = await fetch(`${baseURL}/models/${carbon}:streamGenerateContent?alt=sse`, {
        method: 'POST', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'test' }] }] }),
      })
      if (wait) { wait.started.resolve(); await wait.resume.promise }
      assert.equal(await response.text(), wire, 'observation does not consume or rewrite SDK bytes')
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    for await (const chunk of result) assert.ok(!JSON.stringify(chunk).includes('private-id'))
  }
  return { run, reports, calls }
}

const initial = { responseId: 'private-id', modelVersion: carbon, candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }] }
const terminal = { responseId: 'private-id', modelVersion: lite, candidates: [{ finishReason: 'STOP' }] }

test('late version changes are visible with replay or search alone, without extra requests or leaking response IDs', async t => {
  const { run, reports, calls } = fixture(t)
  await run([initial, terminal])
  const expected = { first: carbon, last: lite, status: 'changed' }
  assert.deepEqual(reports.at(-1).responseModel, expected)
  assert.equal(reports.at(-1).recordStatus, 'saved')
  await run([initial, { responseId: 'private-id', modelVersion: lite }], { nativeHistory: false, googleSearch: true })
  assert.deepEqual(reports.at(-1).responseModel, expected)
  assert.equal(reports.at(-1).recordStatus, null)
  assert.ok(calls.at(-1).tools.some(tool => tool.googleSearch))
  assert.ok(!JSON.stringify(reports).includes('private-id'))
  await run([initial], { nativeHistory: false })
  assert.equal(reports.at(-1), null, 'a bypassed main request clears any stale alarm')
  const count = reports.length
  await run([initial, terminal], { visible: false })
  assert.equal(reports.length, count)
  assert.equal(calls.length, 4)
})

test('a replay overflow does not hide a model change on the terminal frame', async t => {
  const { run, reports } = fixture(t)
  const frame = { candidates: [{ content: { parts: [{ text: 'x'.repeat(750_000) }] } }] }
  await run([initial, frame, frame, frame, terminal])
  assert.equal(reports.at(-1).recordStatus, 'overflow')
  assert.deepEqual(reports.at(-1).responseModel, { first: carbon, last: lite, status: 'changed' })
})

test('a superseded response cannot overwrite a newer request with no version metadata', async t => {
  const { run, reports } = fixture(t)
  const wait = { started: Promise.withResolvers(), resume: Promise.withResolvers() }
  const earlier = run([initial, terminal], { wait })
  await wait.started.promise
  try {
    await run([{ candidates: initial.candidates }])
  } finally {
    wait.resume.resolve()
    await earlier
  }
  assert.equal(reports.at(-1).responseModel, null)
  assert.ok(reports.every(snapshot => !snapshot?.responseModel))
})
