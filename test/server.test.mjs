import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest, createServer as createNetServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { loadWindow, createPhoneService } from '../plugin/server.js'
import { markdownImageKey } from '../plugin/markdown-images.js'

const BASE_TIME = Date.UTC(2026, 0, 1, 8, 0, 0)
const S1 = 'sess-one'
const S2 = 'sess-two'
const S3 = 'sess-sub'

function buildPairEvents(sessionId, pairCount, { attachmentData, burst = 0, specialImages = false }) {
  const events = []
  let seq = 1
  const image = (attachmentId) => {
    const bytes = Buffer.from(`PNG-DATA:${attachmentId}`)
    if (!attachmentData.has(attachmentId)) attachmentData.set(attachmentId, bytes)
    return {
      type: 'image',
      attachment: {
        attachmentId, mediaType: 'image/png', bytes: bytes.length, width: 3, height: 2, name: `${attachmentId}.png`,
      },
    }
  }
  for (let i = 1; i <= pairCount; i++) {
    const at = BASE_TIME + i * 60_000
    const userContent = [{ type: 'text', text: `${sessionId}-问-${i}` }]
    if (specialImages && [2, 3, 4, 8].includes(i)) userContent.push(image(`img-user-${i}`))
    events.push({
      seq: seq++, time: at, surfaceOp: 'append', type: 'user/message',
      data: { source: { kind: 'user' }, content: userContent },
    })
    if (specialImages && i === 5) {
      // Injected context after a human turn must be skipped.
      events.push({
        seq: seq++, time: at + 100, surfaceOp: 'append', type: 'user/message',
        data: { source: { kind: 'context', form: 'snapshot' }, content: [{ type: 'text', text: 'SECRET_SNAPSHOT' }] },
      })
    }
    const assistantContent = [
      { type: 'reasoning', text: `SECRET_REASONING_${i}` },
      { type: 'text', text: `${sessionId}-答-${i}` },
    ]
    if (specialImages && [7, 8].includes(i)) assistantContent.push(image(`img-assistant-${i}`))
    events.push({
      seq: seq++, time: at + 5_000, surfaceOp: 'append', type: 'assistant/message',
      data: { message: { role: 'assistant', content: assistantContent }, interrupted: false },
    })
    for (let j = 1; j <= burst; j++) {
      events.push({
        seq: seq++, time: at + 5_000 + j, surfaceOp: 'append', type: 'tool/result',
        data: { message: { role: 'tool', content: [{ type: 'text', text: `TOOL_SECRET_${i}_${j}` }] }, isError: false },
      })
    }
  }
  return events
}

class FakeController {
  constructor(summaries, eventsBySession) {
    this.summaries = summaries
    this.eventsBySession = new Map(Object.entries(eventsBySession).map(([id, events]) => [id, events.slice()]))
    this.listCalls = []
    this.pageCalls = []
    this.prompts = []
    this.accepted = new Set()
    this.promptError = null
    this.promptAccepted = true
  }

  async list(request, signal) {
    this.listCalls.push({ request, signal })
    return { items: this.summaries.map((item) => ({ ...item })) }
  }

  async events(request, signal) {
    this.pageCalls.push({ request, signal })
    assert.equal(request.address.kind, 'session')
    const all = (this.eventsBySession.get(request.address.sessionId) || []).filter((event) =>
      request.beforeSeq === undefined || event.seq < request.beforeSeq)
    const max = Math.max(1, Math.min(50, request.maxMessages || 50))
    const slice = all.slice(-max)
    return {
      cursor: slice.length ? slice.at(-1).seq : 0,
      records: slice.map((event) => ({ type: 'event', event: { ...event } })),
      hasMore: all.length > slice.length,
    }
  }

  async prompt(request, signal) {
    this.prompts.push({ request, signal })
    if (this.promptError) throw this.promptError
    if (!this.promptAccepted) return { accepted: false }
    if (this.accepted.has(request.requestId)) return { accepted: true }
    this.accepted.add(request.requestId)
    const list = this.eventsBySession.get(request.sessionId)
    assert.ok(list, 'prompt must target an existing session')
    const seq = list.reduce((max, event) => Math.max(max, event.seq), 0) + 1
    const text = request.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
    list.push({
      seq, time: Date.now(), surfaceOp: 'append', type: 'user/message',
      data: { source: { kind: 'user', rpcId: request.requestId }, content: [{ type: 'text', text }] },
    })
    // Simulate the desktop Harness picking up the queued prompt and replying.
    list.push({
      seq: seq + 1, time: Date.now() + 10, surfaceOp: 'append', type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: `桌面确认：${text}` }] }, interrupted: false },
    })
    return { accepted: true }
  }
}

function makeFixture() {
  const attachmentData = new Map()
  const summaries = [
    {
      sessionId: S1, projections: { kind: 'cached', asOfSeq: 81, values: { title: '一号会话' } },
      cwd: 'H:\\work\\one', updatedAt: BASE_TIME + 1_000_000, running: true, agentAvailable: true, blank: false,
    },
    {
      sessionId: S2, title: '二号会话', cwd: 'H:\\work\\two',
      updatedAt: BASE_TIME + 500_000, running: false, agentAvailable: true, blank: false,
    },
    { sessionId: S3, origin: 'subagent', title: '子代理会话', cwd: 'H:\\work\\sub', updatedAt: BASE_TIME, running: false, agentAvailable: false, blank: true },
  ]
  const events = {
    [S1]: buildPairEvents(S1, 8, { attachmentData, burst: 8, specialImages: true }),
    [S2]: buildPairEvents(S2, 2, { attachmentData, burst: 0 }),
    [S3]: buildPairEvents(S3, 1, { attachmentData, burst: 0 }),
  }
  const controller = new FakeController(summaries, events)
  const readCalls = []
  const attachments = {
    async readImage(ref, signal) {
      readCalls.push({ ref, signal })
      const data = attachmentData.get(ref.attachmentId)
      if (!data) {
        const error = new Error('attachment is missing')
        error.code = 'attachment/not-found'
        throw error
      }
      return { ref, data }
    },
  }
  return { controller, attachments, attachmentData, readCalls }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function rawRequest(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('loadWindow pages backward until it can cover the window, then drops older events', async () => {
  const { controller } = makeFixture()
  const window = await loadWindow(controller, S1, 5)
  assert.deepEqual(window.pairs.map((p) => p.user.text), [4, 5, 6, 7, 8].map((i) => `${S1}-问-${i}`))
  assert.deepEqual(window.pairs.map((p) => p.assistant.text), [4, 5, 6, 7, 8].map((i) => `${S1}-答-${i}`))
  assert.equal(window.hasMore, true)
  assert.equal(window.cursor, controller.eventsBySession.get(S1).at(-1).seq)
  assert.ok(controller.pageCalls.length > 1, 'dense tool traffic requires more than one page')
  const human4Seq = controller.eventsBySession.get(S1).find((e) => e.type === 'user/message' && e.data.content?.[0]?.text === `${S1}-问-4`).seq
  assert.equal(window.events[0].seq, human4Seq)
  assert.ok(window.events.every((e) => e.seq >= human4Seq))
  const windowText = JSON.stringify(window.pairs)
  assert.equal(windowText.includes(`${S1}-问-3`), false)
  assert.equal(windowText.includes(`${S1}-答-3`), false)
  assert.equal(windowText.includes('SECRET_SNAPSHOT'), false)
  assert.equal(windowText.includes('SECRET_REASONING'), false)
  assert.ok(controller.pageCalls.every((call) => call.request.address.sessionId === S1))

  // With a large requested count the same session fits in one logical window.
  const second = makeFixture()
  const all = await loadWindow(second.controller, S1, 50)
  assert.equal(all.pairs.length, 8)
  assert.equal(all.hasMore, false)
  assert.equal(all.events[0].seq, 1)
})

test('HTTP service: settings, windowing, images and reply forwarding', async (t) => {
  const { controller, attachments, attachmentData, readCalls } = makeFixture()
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-phone-sync-server-'))
  const port = await getFreePort()
  const service = createPhoneService({
    controller, attachments,
    config: { host: '127.0.0.1', port, portAttempts: 5, dataDir },
    logger: { info() {}, warn() {} },
  })
  t.after(async () => {
    await service.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })
  assert.equal(await service.start(), port)
  assert.equal(service.port, port)
  assert.equal(service.running, true)
  const base = `http://127.0.0.1:${port}`
  const token = service.settings.data.token
  assert.ok(token && token.length >= 32)

  async function api(path, { method = 'GET', auth = true, body, headers = {}, textBody, omitContentType = false } = {}) {
    const h = { ...headers }
    if (auth) h.Authorization = `Bearer ${token}`
    let payload
    if (textBody !== undefined) payload = textBody
    else if (body !== undefined) {
      payload = JSON.stringify(body)
      if (!omitContentType) h['Content-Type'] = 'application/json'
    }
    return fetch(base + path, { method, headers: h, body: payload })
  }
  async function adminPut(body) {
    return fetch(base + '/api/admin/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
  }

  await t.test('admin status is loopback + Host + Origin fenced and lists available sessions', async () => {
    const hostileHost = await rawRequest(port, { path: '/api/admin/status', headers: { Host: `attacker.example:${port}` } })
    assert.equal(hostileHost.status, 403)
    const wrongPort = await rawRequest(port, { path: '/api/admin/status', headers: { Host: '127.0.0.1:1' } })
    assert.equal(wrongPort.status, 403)
    const localHost = await rawRequest(port, { path: '/api/admin/status', headers: { Host: `localhost:${port}` } })
    assert.equal(localHost.status, 200)
    const hostileOrigin = await rawRequest(port, { path: '/api/admin/status', headers: { Origin: 'https://evil.example' } })
    assert.equal(hostileOrigin.status, 403)
    assert.equal(hostileOrigin.headers['access-control-allow-origin'], undefined)
    const evilOptions = await rawRequest(port, {
      method: 'OPTIONS', path: '/api/admin/settings',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'PUT' },
    })
    assert.equal(evilOptions.status, 403)
    for (const lookalike of ['dsh-app://evil', 'dsh-app://app.evil', 'dsh-app://app/', 'https://dsh-app', 'http://127.0.0.1.evil.example']) {
      const blocked = await rawRequest(port, { path: '/api/admin/status', headers: { Origin: lookalike } })
      assert.equal(blocked.status, 403, `Origin ${lookalike} must be rejected`)
      assert.equal(blocked.headers['access-control-allow-origin'], undefined)
    }
    const desktopOptions = await rawRequest(port, {
      method: 'OPTIONS', path: '/api/admin/settings',
      headers: {
        Origin: 'dsh-app://app', 'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': 'content-type',
        'Access-Control-Request-Private-Network': 'true',
      },
    })
    assert.equal(desktopOptions.status, 204)
    assert.equal(desktopOptions.headers['access-control-allow-origin'], 'dsh-app://app')
    assert.match(String(desktopOptions.headers['access-control-allow-methods']), /PUT/)
    assert.match(String(desktopOptions.headers['access-control-allow-headers']).toLowerCase(), /content-type/)
    assert.equal(desktopOptions.headers['access-control-allow-private-network'], 'true')
    assert.equal(desktopOptions.headers['vary'], 'Origin')
    const desktopBlocked = await rawRequest(port, {
      method: 'PUT', path: '/api/admin/settings',
      headers: { Origin: 'dsh-app://evil', 'Content-Type': 'application/json' }, body: '{}',
    })
    assert.equal(desktopBlocked.status, 403)
    assert.equal(desktopBlocked.headers['access-control-allow-origin'], undefined)
    const goodOptions = await rawRequest(port, {
      method: 'OPTIONS', path: '/api/admin/settings',
      headers: { Origin: 'http://127.0.0.1:57569', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-type' },
    })
    assert.equal(goodOptions.status, 204)
    assert.equal(goodOptions.headers['access-control-allow-origin'], 'http://127.0.0.1:57569')
    assert.match(goodOptions.headers['access-control-allow-methods'], /PUT/)
    assert.match(String(goodOptions.headers['access-control-allow-headers']).toLowerCase(), /content-type/)

    const response = await fetch(base + '/api/admin/status', { headers: { Origin: 'http://127.0.0.1:57569' } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://127.0.0.1:57569')
    const desktopResponse = await fetch(base + '/api/admin/status', { headers: { Origin: 'dsh-app://app' } })
    assert.equal(desktopResponse.status, 200)
    assert.equal(desktopResponse.headers.get('access-control-allow-origin'), 'dsh-app://app')
    assert.equal((await desktopResponse.json()).service, 'dsh-phone-sync')
    // A JSON write from the desktop origin reaches validation (400), not the Origin fence (403).
    const desktopRejected = await fetch(base + '/api/admin/settings', {
      method: 'PUT', headers: { Origin: 'dsh-app://app', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCount: 0, selected: {} }),
    })
    assert.equal(desktopRejected.status, 400)
    assert.equal(desktopRejected.headers.get('access-control-allow-origin'), 'dsh-app://app')
    assert.equal((await desktopRejected.json()).error, 'bad-request')
    assert.equal(service.settings.revision, 1)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const status = await response.json()
    assert.equal(status.ok, true)
    assert.equal(status.service, 'dsh-phone-sync')
    assert.equal(status.version, 1)
    assert.equal(status.port, port)
    assert.equal(status.defaultPairs, 5)
    assert.deepEqual(status.limits, { min: 1, max: 50 })
    assert.equal(status.token, token)
    assert.deepEqual(status.selected, {})
    assert.equal(status.settingsRevision, 1)
    assert.deepEqual(status.sessions.map((s) => s.sessionId), [S1, S2], 'subagent sessions are not offered')
    assert.deepEqual(status.sessions.map((s) => s.title), ['一号会话', '二号会话'])
    assert.equal(status.sessions[0].running, true)
    assert.equal(status.sessions[0].selected, false)
    assert.equal(status.sessions[0].pairOverride, null)
    assert.equal(status.sessions[0].effectivePairs, 5)
    assert.equal(status.sessions[0].cwd, 'H:\\work\\one')
    assert.ok(status.urls.local.startsWith(`http://127.0.0.1:${port}/phone/?token=`))
    assert.ok(status.urls.local.includes(encodeURIComponent(token)))
    assert.ok(Array.isArray(status.urls.lan))
    assert.deepEqual(service.urls(), status.urls)

    // Phone API requires the bearer token and starts with no shared sessions.
    assert.equal((await api('/api/sessions', { auth: false })).status, 401)
    const wrongToken = await api('/api/sessions', { auth: false, headers: { Authorization: `Bearer ${token}x` } })
    assert.equal(wrongToken.status, 401)
    assert.equal((await wrongToken.json()).error, 'unauthorized')
    const sessions = await api('/api/sessions')
    assert.equal(sessions.status, 200)
    const listed = await sessions.json()
    assert.equal(listed.defaultPairs, 5)
    assert.deepEqual(listed.sessions, [])
  })

  await t.test('saving settings selects sessions, validates input, and filters the phone list', async () => {
    const rejected = [
      [{ pairCount: 5, selected: { 'sess-unknown': { pairs: null } } }, 400, 'unknown-session'],
      [{ pairCount: 0, selected: {} }, 400, 'bad-request'],
      [{ pairCount: 51, selected: {} }, 400, 'bad-request'],
      [{ pairCount: 5, selected: { [S1]: { pairs: 99 } } }, 400, 'bad-request'],
      [{ pairCount: 5, selected: [] }, 400, 'bad-request'],
      [{ pairCount: 5 }, 400, 'bad-request'],
    ]
    for (const [body, statusCode, code] of rejected) {
      const response = await adminPut(body)
      assert.equal(response.status, statusCode, JSON.stringify(body))
      assert.equal((await response.json()).error, code)
    }
    assert.equal(service.settings.revision, 1)

    const saved = await adminPut({ pairCount: 5, selected: { [S1]: { pairs: null } } })
    assert.equal(saved.status, 200)
    assert.deepEqual(await saved.json(), { ok: true, defaultPairs: 5, selected: { [S1]: { pairs: null } }, settingsRevision: 2 })
    const status = await (await fetch(base + '/api/admin/status')).json()
    assert.equal(status.settingsRevision, 2)
    assert.deepEqual(status.selected, { [S1]: { pairs: null } })
    assert.equal(status.sessions[0].selected, true)
    assert.equal(status.sessions[0].effectivePairs, 5)
    assert.equal(status.sessions[1].selected, false)
    const listed = await (await api('/api/sessions')).json()
    assert.equal(listed.defaultPairs, 5)
    assert.deepEqual(listed.sessions.map((s) => [s.sessionId, s.title, s.pairsLimit, s.running]), [[S1, '一号会话', 5, true]])
    assert.equal(JSON.stringify(listed).includes('H:\\work\\two'), false)
  })

  await t.test('phone detail exposes only the recent five pairs and never raw events or hidden content', async () => {
    const response = await api(`/api/sessions/${S1}`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('cache-control'), /no-store/)
    const detail = await response.json()
    assert.deepEqual(Object.keys(detail).sort(), ['cursor', 'defaultPairs', 'generatedAt', 'hasMore', 'interactions', 'pairs', 'pairsLimit', 'replies', 'session'])
    assert.deepEqual(detail.interactions, [])
    assert.deepEqual(detail.replies, [])
    assert.equal(detail.session.title, '一号会话')
    assert.equal(detail.session.running, true)
    assert.equal(detail.session.cwd, 'H:\\work\\one')
    assert.equal(detail.pairsLimit, 5)
    assert.equal(detail.defaultPairs, 5)
    assert.equal(detail.hasMore, true)
    assert.ok(Number.isSafeInteger(detail.cursor) && detail.cursor > 0)
    assert.ok(Math.abs(detail.generatedAt - Date.now()) < 10_000)
    assert.deepEqual(detail.pairs.map((p) => p.user.text), [4, 5, 6, 7, 8].map((i) => `${S1}-问-${i}`))
    assert.deepEqual(detail.pairs.map((p) => p.assistant.text), [4, 5, 6, 7, 8].map((i) => `${S1}-答-${i}`))
    for (const pair of detail.pairs) {
      assert.match(pair.id, /^u-\d+$/)
      assert.equal(typeof pair.user.seq, 'number')
      assert.equal(typeof pair.user.time, 'number')
      assert.equal(pair.assistant.interrupted, false)
      assert.equal('events' in pair, false)
      for (const image of [...pair.user.images, ...pair.assistant.images]) {
        assert.equal(image.url, `/api/sessions/${S1}/attachments/${image.attachmentId}`)
        assert.equal(image.mediaType, 'image/png')
      }
    }
    assert.deepEqual(detail.pairs[0].user.images.map((i) => i.attachmentId), ['img-user-4'])
    assert.deepEqual(detail.pairs[1].user.images, [])
    assert.deepEqual(detail.pairs[3].assistant.images.map((i) => i.attachmentId), ['img-assistant-7'])
    assert.deepEqual(detail.pairs[4].user.images.map((i) => i.attachmentId), ['img-user-8'])
    assert.deepEqual(detail.pairs[4].assistant.images.map((i) => i.attachmentId), ['img-assistant-8'])
    const body = JSON.stringify(detail)
    for (const secret of ['TOOL_SECRET', 'SECRET_SNAPSHOT', 'SECRET_REASONING', 'rpcId', 'events', `${S1}-问-3`, `${S1}-答-3`, `${S1}-问-2`]) {
      assert.equal(body.includes(secret), false, `detail must not contain ${secret}`)
    }
    assert.equal((await api(`/api/sessions/${S2}`)).status, 404)
    assert.equal((await api(`/api/sessions/${S2}`, { auth: false })).status, 401)
    assert.equal((await api('/api/reminders')).status, 404, 'there is no reminder API')
  })

  await t.test('phone detail returns only interaction replies inside the visible window', async () => {
    service.replies.add({
      id: 'reply-old', sessionId: S1, kind: 'question', resolvedAt: BASE_TIME + 3 * 60_000 - 1,
      items: [{ question: '被挤出窗口的问题', answer: '被挤出窗口的回答' }],
    })
    service.replies.add({
      id: 'reply-visible', sessionId: S1, kind: 'approval', resolvedAt: BASE_TIME + 8 * 60_000 + 6000,
      items: [{ question: '权限审批 · bash', answer: '拒绝' }],
    })
    service.replies.add({
      id: 'reply-other-session', sessionId: S2, kind: 'question', resolvedAt: BASE_TIME + 8 * 60_000,
      items: [{ question: '另一个会话的问题', answer: '另一个会话的回答' }],
    })
    const detail = await (await api(`/api/sessions/${S1}`)).json()
    assert.deepEqual(detail.replies.map((reply) => reply.id), ['reply-visible'])
    assert.deepEqual(detail.replies[0].items, [{ question: '权限审批 · bash', answer: '拒绝' }])
    const body = JSON.stringify(detail)
    assert.equal(body.includes('被挤出窗口的回答'), false)
    assert.equal(body.includes('另一个会话的回答'), false)
  })

  await t.test('images are proxied from the desktop attachment service only while inside the shared window', async () => {
    const before = readCalls.length
    const old = await api(`/api/sessions/${S1}/attachments/img-user-3`)
    assert.equal(old.status, 404)
    assert.equal((await old.json()).error, 'attachment-not-shared')
    assert.equal(readCalls.length, before, 'out-of-window images are rejected before reading the attachment store')
    assert.equal((await api(`/api/sessions/${S1}/attachments/img-user-4`, { auth: false })).status, 401)
    assert.equal((await api(`/api/sessions/${S1}/attachments/img-missing`)).status, 404)
    assert.equal(readCalls.length, before)

    const ok = await api(`/api/sessions/${S1}/attachments/img-user-4`)
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('content-type'), 'image/png')
    assert.equal(ok.headers.get('cache-control'), 'private, max-age=60')
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(ok.headers.get('content-disposition'), 'inline')
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), attachmentData.get('img-user-4'))
    assert.equal(readCalls.length, before + 1)
    assert.equal(readCalls.at(-1).ref.attachmentId, 'img-user-4')
    assert.equal(readCalls.at(-1).ref.name, 'img-user-4.png')
    assert.ok(readCalls.at(-1).signal)

    const assistantImage = await api(`/api/sessions/${S1}/attachments/img-assistant-7`)
    assert.equal(assistantImage.status, 200)
    assert.deepEqual(Buffer.from(await assistantImage.arrayBuffer()), attachmentData.get('img-assistant-7'))
    assert.equal((await api(`/api/sessions/${S1}/attachments/${'%2e%2e'}`)).status, 404)
    assert.equal((await api(`/api/sessions/${S2}/attachments/img-user-4`)).status, 404)
  })

  await t.test('per-session overrides and expanding the range take effect immediately', async () => {
    let saved = await adminPut({ pairCount: 5, selected: { [S1]: { pairs: 2 } } })
    assert.equal(saved.status, 200)
    assert.equal((await saved.json()).settingsRevision, 3)
    let detail = await (await api(`/api/sessions/${S1}`)).json()
    assert.equal(detail.pairsLimit, 2)
    assert.equal(detail.defaultPairs, 5)
    assert.equal(detail.hasMore, true)
    assert.deepEqual(detail.pairs.map((p) => p.user.text), [`${S1}-问-7`, `${S1}-问-8`])
    assert.equal((await api(`/api/sessions/${S1}/attachments/img-user-4`)).status, 404)
    assert.equal((await api(`/api/sessions/${S1}/attachments/img-assistant-7`)).status, 200)

    saved = await adminPut({ pairCount: 6, selected: { [S1]: { pairs: 10 }, [S2]: { pairs: null } } })
    assert.equal(saved.status, 200)
    assert.equal((await saved.json()).settingsRevision, 4)
    detail = await (await api(`/api/sessions/${S1}`)).json()
    assert.equal(detail.pairsLimit, 10)
    assert.equal(detail.pairs.length, 8)
    assert.equal(detail.hasMore, false)
    assert.deepEqual(detail.pairs.map((p) => p.user.text)[0], `${S1}-问-1`)
    assert.deepEqual(detail.pairs[0].user.images, [])
    assert.deepEqual(detail.pairs[1].user.images.map((i) => i.attachmentId), ['img-user-2'])
    assert.equal((await api(`/api/sessions/${S1}/attachments/img-user-2`)).status, 200)
    const other = await (await api(`/api/sessions/${S2}`)).json()
    assert.equal(other.pairsLimit, 6)
    assert.equal(other.hasMore, false)
    assert.deepEqual(other.pairs.map((p) => p.user.text), [`${S2}-问-1`, `${S2}-问-2`])
    const listed = await (await api('/api/sessions')).json()
    assert.deepEqual(listed.sessions.map((s) => [s.sessionId, s.pairsLimit]), [[S1, 10], [S2, 6]])
  })

  await t.test('replies are forwarded to the desktop controller, are idempotent, and appear in history', async () => {
    assert.equal((await api(`/api/sessions/${S1}/messages`, {
      method: 'POST', auth: false, body: { text: '未认证', clientRequestId: 'req-noauth01' },
    })).status, 401)

    const response = await api(`/api/sessions/${S1}/messages`, {
      method: 'POST', body: { text: '来自手机的回复', clientRequestId: 'req-12345678' },
    })
    assert.equal(response.status, 202)
    assert.deepEqual(await response.json(), { accepted: true, sessionId: S1, requestId: 'phone-req-12345678' })
    assert.equal(controller.prompts.length, 1)
    const forwarded = controller.prompts[0].request
    assert.deepEqual(forwarded, {
      requestId: 'phone-req-12345678', sessionId: S1, mode: 'queue',
      content: [{ type: 'text', text: '来自手机的回复' }], clientTimeZone: 'Asia/Shanghai',
    })
    assert.ok(controller.prompts[0].signal)
    assert.equal(controller.prompts[0].signal.aborted, false)

    let detail = await (await api(`/api/sessions/${S1}`)).json()
    assert.equal(detail.pairs.length, 9)
    assert.equal(detail.hasMore, false)
    assert.equal(detail.pairs.at(-1).user.text, '来自手机的回复')
    assert.equal(detail.pairs.at(-1).assistant.text, '桌面确认：来自手机的回复')

    const duplicate = await api(`/api/sessions/${S1}/messages`, {
      method: 'POST', body: { text: '来自手机的回复', clientRequestId: 'req-12345678' },
    })
    assert.equal(duplicate.status, 202)
    assert.equal((await duplicate.json()).requestId, 'phone-req-12345678')
    assert.equal(controller.prompts.length, 2)
    assert.equal(controller.prompts[1].request.requestId, 'phone-req-12345678')
    detail = await (await api(`/api/sessions/${S1}`)).json()
    assert.equal(detail.pairs.length, 9, 'the controller side request id deduplicates the retry')

    const generated = await api(`/api/sessions/${S1}/messages`, {
      method: 'POST', body: { text: '没有客户端编号', clientRequestId: 'bad id' },
    })
    assert.equal(generated.status, 202)
    const generatedBody = await generated.json()
    assert.match(generatedBody.requestId, /^phone-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.equal(controller.prompts.at(-1).request.content[0].text, '没有客户端编号')
    assert.equal(controller.prompts.at(-1).request.clientTimeZone, 'Asia/Shanghai')

    const badRequests = [
      [{ body: { text: '' }, status: 400, code: 'empty-message' }],
      [{ body: { text: '   \n\t ' }, status: 400, code: 'empty-message' }],
      [{ body: { text: 42 }, status: 400, code: 'empty-message' }],
      [{ body: {}, status: 400, code: 'empty-message' }],
      [{ body: { text: 'x'.repeat(30_001) }, status: 413, code: 'message-too-long' }],
      [{ body: { text: 'x'.repeat(70_000) }, status: 413, code: 'bad-request' }],
      [{ textBody: '{"text":"hi"}', omitContentType: true, status: 415, code: 'bad-request' }],
      [{ textBody: '{broken', headers: { 'Content-Type': 'application/json' }, status: 400, code: 'bad-request' }],
    ]
    for (const [options] of badRequests) {
      const bad = await api(`/api/sessions/${S1}/messages`, { method: 'POST', ...options })
      assert.equal(bad.status, options.status, JSON.stringify(options))
      assert.equal((await bad.json()).error, options.code)
    }
    assert.equal((await api(`/api/sessions/sess-missing/messages`, { method: 'POST', body: { text: 'hi' } })).status, 404)
    assert.equal((await api(`/api/sessions/${S1}/messages`, { method: 'GET' })).status, 405)
    const promptsBefore = controller.prompts.length
    const messagesBefore = (await (await api(`/api/sessions/${S1}`)).json()).pairs.length

    for (const [error, statusCode, code] of [
      [{ code: 'session/agent-busy', message: 'agent busy' }, 409, 'session/agent-busy'],
      [{ code: 'session/conflict', message: 'conflict' }, 409, 'session/conflict'],
      [{ code: 'session/model-unavailable', message: 'no model' }, 409, 'session/model-unavailable'],
      [{ code: 'session/not-found', message: 'gone' }, 404, 'session/not-found'],
      [{ code: 'gateway/bad-request', message: 'bad' }, 400, 'gateway/bad-request'],
      [{ code: 'session/invalid-time-zone', message: 'tz' }, 400, 'session/invalid-time-zone'],
      [{ code: 'unexpected/failure', message: 'wow' }, 502, 'unexpected/failure'],
    ]) {
      controller.promptError = error
      const failed = await api(`/api/sessions/${S1}/messages`, { method: 'POST', body: { text: `fails-${code}` } })
      assert.equal(failed.status, statusCode, code)
      assert.deepEqual(await failed.json(), { error: code, message: error.message })
    }
    controller.promptError = null
    controller.promptAccepted = false
    const notAccepted = await api(`/api/sessions/${S1}/messages`, { method: 'POST', body: { text: 'not accepted' } })
    assert.equal(notAccepted.status, 502)
    assert.equal((await notAccepted.json()).error, 'prompt-not-accepted')
    controller.promptAccepted = true
    const afterFailures = (await (await api(`/api/sessions/${S1}`)).json()).pairs.length
    // Every failed forward is rejected by the controller before it queues anything.
    assert.equal(afterFailures, messagesBefore)
    assert.ok(controller.prompts.length > promptsBefore)
  })

  await t.test('mobile assets are fixed, self-hosted, CSP-protected, and path traversal is not served', async () => {
    const redirect = await rawRequest(port, { path: '/?token=abc' })
    assert.equal(redirect.status, 302)
    assert.equal(redirect.headers.location, '/phone/?token=abc')
    for (const p of ['/', '/phone']) {
      const r = await rawRequest(port, { path: p })
      assert.equal(r.status, 302, p)
      assert.equal(r.headers.location, '/phone/', p)
    }
    const html = await rawRequest(port, { path: '/phone/?token=abc' })
    assert.equal(html.status, 200)
    assert.equal(html.headers['content-type'], 'text/html; charset=utf-8')
    assert.equal(html.headers['x-content-type-options'], 'nosniff')
    assert.equal(html.headers['referrer-policy'], 'no-referrer')
    assert.equal(html.headers['x-frame-options'], 'DENY')
    assert.equal(html.headers['cache-control'], 'no-cache')
    const csp = html.headers['content-security-policy']
    for (const directive of ["default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: blob:", "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"]) {
      assert.ok(csp.includes(directive), directive)
    }
    assert.equal(csp.includes('unsafe-inline'), false)
    assert.equal(csp.includes('unsafe-eval'), false)
    const htmlText = html.body.toString('utf8')
    assert.ok(htmlText.includes('id="auth-screen"'))
    assert.ok(htmlText.includes('id="messages"'))
    assert.ok(htmlText.includes('id="message-input"'))
    assert.equal(htmlText.includes('src="/phone/app.js"'), true)
    const head = await rawRequest(port, { method: 'HEAD', path: '/phone/' })
    assert.equal(head.status, 200)
    assert.equal(head.body.length, 0)
    assert.ok(Number(head.headers['content-length']) > 1000)
    for (const [path, type] of [
      ['/phone/app.js', 'text/javascript; charset=utf-8'],
      ['/phone/style.css', 'text/css; charset=utf-8'],
      ['/phone/icon.svg', 'image/svg+xml'],
    ]) {
      const asset = await rawRequest(port, { path })
      assert.equal(asset.status, 200, path)
      assert.equal(asset.headers['content-type'], type, path)
      assert.ok(asset.body.length > 100, path)
    }
    for (const path of ['/phone/nope.js', '/favicon.ico', '/phone/..%2fplugin%2fserver.js', '/phone/%2e%2e/plugin/server.js', '/phone/../package.json']) {
      const r = await rawRequest(port, { path })
      assert.equal(r.status, 404, path)
      assert.equal(r.body.toString('utf8').includes('createPhoneService'), false)
      assert.equal(r.body.toString('utf8').includes('"dsh"'), false)
    }
    assert.equal((await rawRequest(port, { method: 'POST', path: '/phone/' })).status, 404)
  })

  await t.test('service can stop and restart on the same port', async () => {
    await service.stop()
    assert.equal(service.running, false)
    assert.equal(service.port, 0)
    await assert.rejects(fetch(base + '/phone/'))
    assert.equal(await service.start(), port)
    assert.equal(service.running, true)
    const response = await fetch(base + '/api/admin/status')
    assert.equal(response.status, 200)
    // Settings survive the restart in the same data directory.
    assert.equal((await response.json()).defaultPairs, 6)
  })
})

test('local Markdown images are scoped to visible pairs and validated before serving', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-phone-sync-md-'))
  const assetsDir = join(root, 'assets')
  mkdirSync(assetsDir)
  const PNG_BYTES = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('dsh-phone-sync-test-png'),
  ])
  const WEBP_BYTES = Buffer.concat([
    Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.from('test'),
  ])
  const pngPath = join(root, '诊断 图.png')
  const relativePath = join(assetsDir, 'relative.webp')
  const oldPath = join(root, 'old.png')
  const fakePath = join(root, 'fake.png')
  const svgPath = join(root, 'vector.svg')
  const textPath = join(root, 'notes.txt')
  writeFileSync(pngPath, PNG_BYTES)
  writeFileSync(relativePath, WEBP_BYTES)
  writeFileSync(oldPath, PNG_BYTES)
  writeFileSync(fakePath, '<script>SECRET_NOT_IMAGE</script>')
  writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg">SECRET_SVG</svg>')
  writeFileSync(textPath, 'SECRET_TEXT')
  const mdPath = (path) => path.replaceAll('\\', '/')

  const sessionId = 'sess-markdown'
  const events = []
  let seq = 1
  let at = BASE_TIME
  const human = (text) => {
    events.push({
      seq: seq++, time: at, surfaceOp: 'append', type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    })
    at += 5_000
  }
  const assistant = (text) => {
    events.push({
      seq: seq++, time: at, surfaceOp: 'append', type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text }] }, interrupted: false },
    })
    at += 55_000
  }
  human('第一问')
  assistant(`旧图：\n\n![旧图](<${mdPath(oldPath)}>)`)
  human('第二问')
  assistant('第 2 答')
  human('第三问')
  assistant([
    '诊断图如下：',
    '',
    `![诊断 图](<${mdPath(pngPath)}>)`,
    '',
    '相对路径图：',
    '',
    '![相对图](assets/relative.webp)',
    '',
    '伪装图和拒绝项：',
    '',
    `![伪装图](<${mdPath(fakePath)}>)`,
    `![向量图](<${mdPath(svgPath)}>)`,
    `![文本](<${mdPath(textPath)}>)`,
    '',
    '```md',
    `![代码里的图](<${mdPath(pngPath)}>)`,
    '```',
    '',
    '`![行内代码](<' + mdPath(pngPath) + '>)`',
    '',
    '外链：![远程](https://example.invalid/remote.png)',
  ].join('\n'))
  human('第四问')
  assistant('第 4 答')

  const controller = new FakeController([
    {
      sessionId, title: 'Markdown 图片会话', cwd: root,
      updatedAt: BASE_TIME + 1_000_000, running: false, agentAvailable: true, blank: false,
    },
  ], { [sessionId]: events })
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-phone-sync-md-data-'))
  const port = await getFreePort()
  const service = createPhoneService({
    controller, attachments: null,
    config: { host: '127.0.0.1', port, portAttempts: 5, dataDir },
    logger: { info() {}, warn() {} },
  })
  t.after(async () => {
    await service.stop()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal(await service.start(), port)
  const base = `http://127.0.0.1:${port}`
  const token = service.settings.data.token
  const authGet = (path) => fetch(base + path, { headers: { Authorization: `Bearer ${token}` } })
  const adminPut = (body) => fetch(base + '/api/admin/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const setSelection = async (pairs, pairCount = 5) => {
    const saved = await adminPut({ pairCount, selected: { [sessionId]: { pairs } } })
    assert.equal(saved.status, 200, await saved.text())
  }

  await setSelection(null, 5)
  const detailUrl = `/api/sessions/${sessionId}`
  let detail = await (await authGet(detailUrl)).json()
  assert.equal(detail.pairs.length, 4)
  const rich = detail.pairs[2].assistant
  assert.deepEqual(rich.images.map((image) => image.name), ['诊断 图', '相对图', '伪装图'])
  assert.ok(rich.images.every((image) => image.source === 'markdown'))
  assert.ok(rich.images.every((image) => /^\/api\/sessions\/sess-markdown\/media\/[A-Za-z0-9_-]{43}$/.test(image.url)))
  for (const removed of ['![诊断 图]', '![相对图]', '![伪装图]']) {
    assert.equal(rich.text.includes(removed), false, `recognised local Markdown image ${removed} is removed from text`)
  }
  for (const expected of [
    '诊断图如下：', '![向量图]', '![文本]', '![远程](https://example.invalid/remote.png)',
    '![代码里的图]', '![行内代码]',
  ]) {
    assert.ok(rich.text.includes(expected), expected)
  }
  assert.deepEqual(rich.text.match(/```/g), ['```', '```'])
  const [diagramUrl, relativeUrl, fakeUrl] = rich.images.map((image) => image.url)

  const diagram = await authGet(diagramUrl)
  assert.equal(diagram.status, 200)
  assert.equal(diagram.headers.get('content-type'), 'image/png')
  assert.equal(diagram.headers.get('cache-control'), 'no-store')
  assert.equal(diagram.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(diagram.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(diagram.headers.get('content-disposition'), 'inline')
  assert.deepEqual(Buffer.from(await diagram.arrayBuffer()), PNG_BYTES)

  const relative = await authGet(relativeUrl)
  assert.equal(relative.status, 200)
  assert.equal(relative.headers.get('content-type'), 'image/webp')
  assert.deepEqual(Buffer.from(await relative.arrayBuffer()), WEBP_BYTES)

  const fake = await authGet(fakeUrl)
  assert.equal(fake.status, 404)
  const fakeBody = await fake.text()
  assert.equal(JSON.parse(fakeBody).error, 'not-an-image')
  assert.equal(fakeBody.includes('SECRET_NOT_IMAGE'), false)

  for (const [key, secret] of [
    [markdownImageKey(resolve(svgPath)), 'SECRET_SVG'],
    [markdownImageKey(resolve(textPath)), 'SECRET_TEXT'],
  ]) {
    const rejected = await authGet(`/api/sessions/${sessionId}/media/${key}`)
    assert.equal(rejected.status, 404)
    const rejectedBody = await rejected.text()
    assert.equal(JSON.parse(rejectedBody).error, 'media-not-shared')
    assert.equal(rejectedBody.includes(secret), false)
  }

  const unauth = await fetch(base + diagramUrl)
  assert.equal(unauth.status, 401)
  assert.equal((await fetch(base + diagramUrl, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status, 405)
  assert.equal((await authGet(`/api/sessions/not-selected/media/${markdownImageKey(resolve(pngPath))}`)).status, 404)

  const oldUrl = `/api/sessions/${sessionId}/media/${markdownImageKey(resolve(oldPath))}`
  const oldVisible = await authGet(oldUrl)
  assert.equal(oldVisible.status, 200)
  assert.deepEqual(Buffer.from(await oldVisible.arrayBuffer()), PNG_BYTES)

  await setSelection(2, 2)
  detail = await (await authGet(detailUrl)).json()
  assert.deepEqual(detail.pairs.map((pair) => pair.user.text), ['第三问', '第四问'])
  assert.equal(JSON.stringify(detail).includes(mdPath(oldPath)), false)
  assert.equal(JSON.stringify(detail).includes('old.png'), false)
  const shrunkOld = await authGet(oldUrl)
  assert.equal(shrunkOld.status, 404, 'an image outside the shared window must stop being served')
  assert.equal((await shrunkOld.json()).error, 'media-not-shared')
  const stillVisible = await authGet(diagramUrl)
  assert.equal(stillVisible.status, 200)
  assert.deepEqual(Buffer.from(await stillVisible.arrayBuffer()), PNG_BYTES)
})

test('phone detail keeps each Harness assistant message separate and serves images from earlier segments', async (t) => {
  const sessionId = 'sess-multi-assistant'
  const at = BASE_TIME
  const firstText = '我先确认这个 GitHub 仓库的当前状态和本机推送凭据。'
  const finalText = '已把能提前完成的步骤都做完了：'
  const imageBytes = Buffer.from('PNG-MIDDLE')
  const events = [
    {
      seq: 1, time: at, surfaceOp: 'append', type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '好了，可以开始下一步了' }] },
    },
    {
      seq: 2, time: at + 1_000, surfaceOp: 'append', type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: firstText }] }, interrupted: false },
    },
    {
      seq: 3, time: at + 5_000, surfaceOp: 'append', type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          content: [
            {
              type: 'image',
              attachment: { attachmentId: 'mid-image', mediaType: 'image/png', bytes: imageBytes.length, width: 2, height: 1, name: 'mid.png' },
            },
            { type: 'text', text: '中间进度' },
          ],
        },
        interrupted: false,
      },
    },
    {
      seq: 4, time: at + 9_000, surfaceOp: 'append', type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: finalText }] }, interrupted: false },
    },
  ]
  const summary = {
    sessionId, title: '多段回复', cwd: 'H:\\work', updatedAt: at + 9_000,
    running: false, agentAvailable: true, blank: false,
  }
  const controller = new FakeController([summary], { [sessionId]: events })
  const attachments = {
    async readImage(ref) { return { ref, data: imageBytes } },
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-phone-sync-multi-'))
  const port = await getFreePort()
  const service = createPhoneService({
    controller, attachments,
    config: { host: '127.0.0.1', port, portAttempts: 5, dataDir },
    logger: { info() {}, warn() {} },
  })
  t.after(async () => {
    await service.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })
  assert.equal(await service.start(), port)
  const base = `http://127.0.0.1:${port}`
  const token = service.settings.data.token
  const auth = { Authorization: `Bearer ${token}` }
  const saved = await fetch(base + '/api/admin/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairCount: 5, selected: { [sessionId]: { pairs: 5 } } }),
  })
  assert.equal(saved.status, 200, await saved.text())

  const detail = await (await fetch(`${base}/api/sessions/${sessionId}`, { headers: auth })).json()
  assert.equal(detail.pairs.length, 1)
  assert.deepEqual(detail.pairs[0].assistants.map((item) => item.text), [firstText, '中间进度', finalText])
  assert.equal(detail.pairs[0].assistants[1].time, at + 5_000)
  assert.equal(detail.pairs[0].assistant.text, detail.pairs[0].assistants[2].text, 'assistant alias is the latest segment')

  const image = detail.pairs[0].assistants[1].images[0]
  assert.equal(image.url, `/api/sessions/${sessionId}/attachments/mid-image`)
  const served = await fetch(base + image.url, { headers: auth })
  assert.equal(served.status, 200)
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), imageBytes)
})
