import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createNetServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInteractionsBridge, InteractionError } from '../plugin/interactions.js'
import { createPhoneService } from '../plugin/server.js'

const S1 = 'sess-one'
const S2 = 'sess-two'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function waitFor(predicate, { timeout = 4000, interval = 10, label = 'condition' } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function makeEventStream(signal) {
  const queue = []
  const waiters = []
  let ended = false
  const finish = () => {
    if (ended) return
    ended = true
    for (const wake of waiters.splice(0)) wake()
  }
  if (signal?.aborted) finish()
  else signal?.addEventListener('abort', finish, { once: true })
  const next = () => {
    if (queue.length) return Promise.resolve({ value: queue.shift(), done: false })
    if (ended) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve) => {
      waiters.push(() => resolve(queue.length
        ? { value: queue.shift(), done: false }
        : { value: undefined, done: true }))
    })
  }
  return {
    push(frame) {
      if (ended) return
      queue.push(frame)
      for (const wake of waiters.splice(0)) wake()
    },
    end: finish,
    [Symbol.asyncIterator]() {
      return {
        next,
        return: async () => { finish(); return { value: undefined, done: true } },
      }
    },
  }
}

class FakeGateway {
  constructor() {
    this.streams = []
    this.dispatched = []
    this.rpcHandler = null
    this.wireStream = {
      open: async (endpoint, payload, uplink, peer, signal) => {
        const stream = makeEventStream(signal)
        this.streams.push({ endpoint, payload, uplink, peer, signal, stream })
        return stream
      },
    }
  }

  push(frame) {
    for (const entry of this.streams) entry.stream.push(frame)
  }

  async dispatchRpc(endpoint, payload, signal, peer) {
    this.dispatched.push({ endpoint, payload, signal, peer })
    if (this.rpcHandler) return this.rpcHandler(endpoint, payload, { signal, peer })
    return { ok: true }
  }
}

async function connectBridge(bridge, gateway, streamIndex, clientId) {
  await waitFor(() => gateway.streams.length > streamIndex, { label: `stream ${streamIndex + 1}` })
  gateway.push({ type: 'ready', clientId })
  await waitFor(() => bridge.connected, { label: 'bridge ready' })
}

function approvalFrame(eventId, sessionId, request = {}) {
  return {
    type: 'waterfall', event: 'approval/request', eventId, agentId: sessionId,
    request: { toolName: 'bash', callId: 'call-1', reason: '需要执行命令', ...request },
  }
}

async function expectInteractionError(promise, code, statusCode) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof InteractionError, `expected InteractionError, got ${error}`)
    assert.equal(error.code, code)
    assert.equal(error.statusCode, statusCode)
    return true
  })
}

test('interactions bridge: pending permissions and questions are validated and answered through the gateway', async (t) => {
  const gateway = new FakeGateway()
  const bridge = createInteractionsBridge({ gateway, logger: { warn() {} } })
  t.after(async () => { await bridge.stop() })
  bridge.start()
  await connectBridge(bridge, gateway, 0, 'client-1')

  const opened = gateway.streams[0]
  assert.equal(opened.endpoint, '$events')
  assert.deepEqual(opened.payload, { args: {} })
  assert.equal(opened.peer.principal.kind, 'owner')
  assert.equal(opened.peer.interactions, 'answer')
  assert.equal((await opened.uplink[Symbol.asyncIterator]().next()).done, true)

  gateway.push(approvalFrame('e-appr', S1, { displayReason: { 'zh-CN': '需要执行命令', en: 'Run a command' } }))
  gateway.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'e-q', agentId: S1,
    request: {
      questions: [
        {
          id: 'q-one', question: '  选哪个？  ', header: ' 步骤一 ', detail: ' 详情 ',
          options: [
            { label: 'A', description: ' 甲 ' }, { label: 'B' }, { label: 'A' }, { label: '  ' }, null,
          ],
        },
        { question: ' 多选 ', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
        { id: 'q-one', question: '重名', options: [] },
      ],
    },
  })
  gateway.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'e-plan', agentId: S1,
    request: {
      questions: [{
        id: 'plan', question: '计划待审批',
        options: [{ label: '批准' }, { label: '拒绝并继续' }],
        intent: { kind: 'plan-review', approve: '批准' },
      }],
    },
  })
  gateway.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'e-int', agentId: S1,
    request: {
      questions: [{
        id: 'grant', question: '允许访问文件夹？',
        options: [{ label: '允许' }, { label: '拒绝' }, { label: '始终允许' }, { label: '始终拒绝' }],
        intent: {
          kind: 'approval', approve: '允许', reject: '拒绝',
          remember: { approve: '始终允许', reject: '始终拒绝' },
          subject: { name: '文件夹 H:\\work' },
          display: {
            question: { 'zh-CN': '桌面请求访问', en: 'Desktop asks' },
            detail: { 'zh-CN': '只读查看', en: 'Read only' },
            approve: { 'zh-CN': '允许本次', en: 'Allow once' },
          },
        },
      }],
    },
  })
  gateway.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'e-badintent', agentId: S1,
    request: {
      questions: [{
        id: 'grant2', question: '损坏的审批',
        options: [{ label: '允许' }, { label: '拒绝' }, { label: '其他' }],
        intent: { kind: 'approval', approve: '允许', reject: '拒绝' },
      }],
    },
  })
  gateway.push({ type: 'waterfall', event: 'tool/start', eventId: 'ignored', agentId: S1, request: {} })
  gateway.push({ type: 'waterfall', event: 'approval/request', eventId: 'ignored-no-session', request: {} })
  gateway.push(approvalFrame('e-appr', S1, { reason: '重复帧应忽略' }))
  await waitFor(() => bridge.pendingCount === 5, { label: 'pending frames' })

  assert.equal(bridge.count(S1), 5)
  assert.equal(bridge.count(S2), 0)
  assert.deepEqual(bridge.list(S2), [])
  const pending = bridge.list(S1)
  assert.deepEqual(pending.map((item) => item.id), ['e-appr', 'e-q', 'e-plan', 'e-int', 'e-badintent'])
  const approval = pending[0]
  assert.equal(approval.kind, 'approval')
  assert.equal(approval.sessionId, S1)
  assert.equal(approval.toolName, 'bash')
  assert.equal(approval.callId, 'call-1')
  assert.equal(approval.reason, '需要执行命令')
  assert.equal(typeof approval.createdAt, 'number')

  const question = pending[1]
  assert.equal(question.kind, 'question')
  assert.equal(question.questions.length, 3)
  assert.deepEqual(question.questions[0], {
    id: 'q-one', question: '选哪个？', options: [{ label: 'A', description: '甲' }, { label: 'B' }], multiSelect: false,
    detail: '详情', header: '步骤一',
  })
  assert.deepEqual(question.questions[1], {
    id: 'q2', question: '多选', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true,
  })
  assert.equal(question.questions[2].id, 'q-one-3')
  assert.equal(question.questions[2].question, '重名')

  assert.deepEqual(pending[2].questions[0].intent, { kind: 'plan-review', approve: '批准' })
  const approvalIntent = pending[3].questions[0].intent
  assert.equal(approvalIntent.kind, 'approval')
  assert.equal(approvalIntent.approve, '允许')
  assert.equal(approvalIntent.reject, '拒绝')
  assert.deepEqual(approvalIntent.remember, { approve: '始终允许', reject: '始终拒绝' })
  assert.deepEqual(approvalIntent.subject, { name: '文件夹 H:\\work' })
  assert.deepEqual(approvalIntent.display, { question: '桌面请求访问', detail: '只读查看', approve: '允许本次' })
  assert.equal(pending[4].questions[0].intent, undefined, 'inconsistent intent falls back to a plain question')

  gateway.push({ type: 'cancel', eventId: 'e-badintent' })
  gateway.push({ type: 'cancel', eventId: 'does-not-exist' })
  await waitFor(() => bridge.pendingCount === 4, { label: 'cancelled frame removed' })

  // Approval answers are a closed set; nothing is sent for invalid or mismatched input.
  const before = gateway.dispatched.length
  await expectInteractionError(bridge.respond(S1, 'e-appr', { decision: 'always' }), 'invalid-decision', 400)
  await expectInteractionError(bridge.respond(S1, 'e-appr', null), 'invalid-decision', 400)
  await expectInteractionError(bridge.respond(S1, 'e-appr', { decision: [] }), 'invalid-decision', 400)
  assert.equal(gateway.dispatched.length, before)
  assert.equal(bridge.pendingCount, 4)

  const approvalResult = await bridge.respond(S1, 'e-appr', { decision: 'allowed-once' })
  assert.deepEqual(approvalResult, { ok: true, resolved: true, eventId: 'e-appr', kind: 'approval' })
  assert.deepEqual(gateway.dispatched.at(-1).payload, {
    args: { clientId: 'client-1', eventId: 'e-appr', outcome: { kind: 'result', value: 'allowed-once' } },
  })
  assert.equal(gateway.dispatched.at(-1).endpoint, '$events/result')
  assert.equal(bridge.pendingCount, 3)
  await expectInteractionError(bridge.respond(S1, 'e-appr', { decision: 'allowed-once' }), 'interaction-not-found', 404)

  const allowed = await bridge.respond(S1, 'e-int', { answers: [{ id: 'grant', selected: ['始终允许'] }] })
  assert.deepEqual(allowed, { ok: true, resolved: true, eventId: 'e-int', kind: 'question' })
  const call = gateway.dispatched.at(-1)
  assert.equal(call.endpoint, '$events/result')
  assert.deepEqual(call.payload, {
    args: {
      clientId: 'client-1', eventId: 'e-int',
      outcome: { kind: 'result', value: { answers: [{ id: 'grant', selected: ['始终允许'] }] } },
    },
  })
  assert.equal(call.peer, opened.peer)
  assert.ok(call.signal instanceof AbortSignal)
  assert.equal(bridge.pendingCount, 2)

  // A question answer must reference real questions/options and satisfy single/multi-select rules.
  await expectInteractionError(bridge.respond(S1, 'e-q', { answers: 'nope' }), 'invalid-answer', 400)
  await expectInteractionError(bridge.respond(S1, 'e-q', { answers: [{ id: 'q-one', selected: ['A'] }, { id: 'q-one', selected: ['B'] }] }), 'invalid-answer', 400)
  await expectInteractionError(bridge.respond(S1, 'e-q', { answers: [{ id: 'missing', selected: ['A'] }] }), 'invalid-answer', 400)
  await expectInteractionError(bridge.respond(S1, 'e-q', { answers: [{ id: 'q-one', selected: ['NOPE'] }] }), 'invalid-answer', 400)
  await expectInteractionError(bridge.respond(S1, 'e-q', { answers: [{ id: 'q-one', selected: ['A', 'B'] }] }), 'invalid-answer', 400)
  await expectInteractionError(bridge.respond(S1, 'e-q', { answers: [{ id: 'q-one', selected: ['A'], custom: 42 }] }), 'invalid-answer', 400)
  await expectInteractionError(bridge.respond(S1, 'e-q', { answers: [{ id: 'q-one', selected: ['x'.repeat(8001)] }] }), 'invalid-answer', 400)
  await expectInteractionError(bridge.respond(S1, 'e-q', { answers: [{ id: 'q-one', custom: 'x'.repeat(8001) }] }), 'invalid-answer', 400)
  await expectInteractionError(bridge.respond(S1, 'e-q', { answers: [{ id: 'q-one', selected: 'A' }] }), 'invalid-answer', 400)
  assert.equal(bridge.pendingCount, 2)

  const answered = await bridge.respond(S1, 'e-q', {
    answers: [
      { id: 'q-one', selected: ['B'] },
      { id: 'q2', selected: ['X', 'Y'], custom: ' 补充 ' },
    ],
  })
  assert.equal(answered.ok, true)
  assert.deepEqual(gateway.dispatched.at(-1).payload.args.outcome.value, {
    answers: [
      { id: 'q-one', selected: ['B'] },
      { id: 'q2', selected: ['X', 'Y'], custom: '补充' },
      { id: 'q-one-3', selected: [] },
    ],
  })
  assert.equal(bridge.pendingCount, 1)

  // Plan review: approval is exclusive with revision feedback; sending a revision requires feedback.
  await expectInteractionError(
    bridge.respond(S1, 'e-plan', { answers: [{ id: 'plan', selected: ['批准'], custom: '改一下' }] }),
    'invalid-answer', 400,
  )
  await expectInteractionError(
    bridge.respond(S1, 'e-plan', { answers: [{ id: 'plan', selected: [], custom: '   ' }] }),
    'invalid-answer', 400,
  )
  await expectInteractionError(
    bridge.respond(S1, 'e-plan', { answers: [{ id: 'plan', selected: ['批准', '拒绝并继续'] }] }),
    'invalid-answer', 400,
  )
  await expectInteractionError(
    bridge.respond(S1, 'e-plan', { answers: [{ id: 'plan', selected: ['批准'], custom: 'x'.repeat(8001) }] }),
    'invalid-answer', 400,
  )
  await bridge.respond(S1, 'e-plan', { answers: [{ id: 'plan', selected: [], custom: '请调整第二步' }] })
  assert.deepEqual(gateway.dispatched.at(-1).payload.args.outcome.value, {
    answers: [{ id: 'plan', selected: [], custom: '请调整第二步' }],
  })
  assert.equal(bridge.pendingCount, 0)

  // Free text replaces a single-select choice; the desktop receives only the custom answer.
  gateway.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'e-free', agentId: S1,
    request: { questions: [{ id: 'free', question: '单选', options: [{ label: 'A' }, { label: 'B' }] }] },
  })
  await waitFor(() => bridge.pendingCount === 1, { label: 'free question' })
  await bridge.respond(S1, 'e-free', { answers: [{ id: 'free', selected: ['A'], custom: '自行填写' }] })
  assert.deepEqual(gateway.dispatched.at(-1).payload.args.outcome.value, {
    answers: [{ id: 'free', selected: [], custom: '自行填写' }],
  })
  // An omitted question is sent as an explicit empty answer.
  gateway.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'e-skip', agentId: S1,
    request: { questions: [{ id: 'skip', question: '可跳过' }] },
  })
  await waitFor(() => bridge.pendingCount === 1, { label: 'skip question' })
  await bridge.respond(S1, 'e-skip', { answers: [] })
  assert.deepEqual(gateway.dispatched.at(-1).payload.args.outcome.value, { answers: [{ id: 'skip', selected: [] }] })

  // Approval answers accept only the four intent labels and never custom text.
  gateway.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'e-grant2', agentId: S1,
    request: {
      questions: [{
        id: 'grant2', question: '是否允许？',
        options: [{ label: '允许' }, { label: '拒绝' }, { label: '始终允许' }, { label: '始终拒绝' }],
        intent: { kind: 'approval', approve: '允许', reject: '拒绝', remember: { approve: '始终允许', reject: '始终拒绝' } },
      }],
    },
  })
  await waitFor(() => bridge.pendingCount === 1, { label: 'approval intent question' })
  await expectInteractionError(bridge.respond(S1, 'e-grant2', { answers: [{ id: 'grant2', selected: ['允许'], custom: '备注' }] }), 'invalid-answer', 400)
  await expectInteractionError(bridge.respond(S1, 'e-grant2', { answers: [{ id: 'grant2', selected: ['其他'] }] }), 'invalid-answer', 400)
  await expectInteractionError(bridge.respond(S1, 'e-grant2', { answers: [{ id: 'grant2', selected: [] }] }), 'invalid-answer', 400)
  await bridge.respond(S1, 'e-grant2', { answers: [{ id: 'grant2', selected: ['允许'] }] })
  assert.deepEqual(gateway.dispatched.at(-1).payload.args.outcome.value, { answers: [{ id: 'grant2', selected: ['允许'] }] })
  assert.equal(bridge.pendingCount, 0)

  // Concurrent submissions for one event are rejected; RPC failure keeps the item pending.
  gateway.push(approvalFrame('e-busy', S1, { reason: '执行构建' }))
  await waitFor(() => bridge.pendingCount === 1, { label: 'busy approval' })
  const gate = deferred()
  gateway.rpcHandler = async () => gate.promise
  const first = bridge.respond(S1, 'e-busy', { decision: 'rejected' })
  await waitFor(() => gateway.dispatched.some((entry) => entry.payload.args.eventId === 'e-busy'), { label: 'busy rpc dispatched' })
  const callsBeforeBusy = gateway.dispatched.length
  await expectInteractionError(bridge.respond(S1, 'e-busy', { decision: 'rejected' }), 'interaction-busy', 409)
  assert.equal(gateway.dispatched.length, callsBeforeBusy)
  gate.resolve({ ok: true })
  assert.equal((await first).ok, true)
  assert.equal(bridge.pendingCount, 0)

  gateway.rpcHandler = async () => ({ ok: false, error: { message: '桌面拒绝' } })
  gateway.push(approvalFrame('e-fail', S1, { reason: '执行删除' }))
  await waitFor(() => bridge.pendingCount === 1, { label: 'failing approval' })
  await expectInteractionError(bridge.respond(S1, 'e-fail', { decision: 'allowed-once' }), 'interaction-not-accepted', 502)
  assert.equal(bridge.pendingCount, 1, 'a failed RPC keeps the interaction pending for retry')
  gateway.rpcHandler = null
  assert.equal((await bridge.respond(S1, 'e-fail', { decision: 'allowed-once' })).ok, true)
  assert.equal(bridge.pendingCount, 0)

  // A fresh event stream gets a new client id and never carries stale pending interactions across.
  gateway.push(approvalFrame('e-reconnect', S1, { reason: '重连前' }))
  await waitFor(() => bridge.pendingCount === 1, { label: 'pre-reconnect approval' })
  gateway.streams[0].stream.end()
  await waitFor(() => !bridge.connected, { timeout: 2000, label: 'bridge disconnect' })
  await connectBridge(bridge, gateway, 1, 'client-2')
  assert.equal(bridge.pendingCount, 0)
  assert.equal(gateway.streams[1].endpoint, '$events')
  gateway.push(approvalFrame('e-reconnect', S1, { reason: '重连后' }))
  await waitFor(() => bridge.pendingCount === 1, { label: 'post-reconnect approval' })
  await bridge.respond(S1, 'e-reconnect', { decision: 'allowed-once' })
  assert.equal(gateway.dispatched.at(-1).payload.args.clientId, 'client-2')
})

test('interactions bridge starts without a gateway and exposes a disconnected state', async () => {
  const warned = []
  const bridge = createInteractionsBridge({ gateway: null, logger: { warn(message) { warned.push(message) } } })
  bridge.start()
  bridge.start()
  assert.equal(bridge.connected, false)
  assert.equal(bridge.pendingCount, 0)
  await waitFor(() => warned.length > 0, { label: 'gateway warning' })
  await bridge.stop()
  assert.equal(bridge.connected, false)
})

test('interactions bridge records accepted answers as phone replies and keeps failed submissions out', async (t) => {
  const gateway = new FakeGateway()
  const replies = []
  const warnings = []
  let recordFails = false
  const bridge = createInteractionsBridge({
    gateway,
    logger: { warn(message) { warnings.push(message) } },
    onResolved: async (reply) => {
      if (recordFails) throw new Error('disk full')
      replies.push(reply)
    },
  })
  t.after(async () => { await bridge.stop() })
  bridge.start()
  await connectBridge(bridge, gateway, 0, 'client-replies')

  gateway.push(approvalFrame('e-a', S1, { reason: '运行检查' }))
  gateway.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'e-q', agentId: S1,
    request: {
      questions: [
        { id: 'q1', question: '请选择一个颜色', header: '步骤一', options: [{ label: '红色' }, { label: '蓝色' }] },
        { id: 'q2', question: '还要补充吗', multiSelect: true, options: [{ label: '红色' }, { label: '蓝色' }] },
      ],
    },
  })
  await waitFor(() => bridge.pendingCount === 2, { label: 'reply test frames' })

  await expectInteractionError(bridge.respond(S1, 'e-a', { decision: 'always' }), 'invalid-decision', 400)
  await expectInteractionError(bridge.respond(S1, 'e-q', { answers: [{ id: 'q1', selected: ['不存在'] }] }), 'invalid-answer', 400)
  assert.equal(replies.length, 0, 'rejected submissions must not appear as my reply')

  await bridge.respond(S1, 'e-a', { decision: 'allowed-once' })
  assert.equal(replies.length, 1)
  assert.equal(typeof replies[0].resolvedAt, 'number')
  assert.deepEqual({ ...replies[0], resolvedAt: 0 }, {
    id: 'e-a', sessionId: S1, kind: 'approval', resolvedAt: 0,
    items: [{ question: '权限审批 · bash\n运行检查', answer: '允许一次' }],
  })

  await bridge.respond(S1, 'e-q', {
    answers: [
      { id: 'q1', selected: ['红色'], custom: '偏蓝' },
      { id: 'q2', selected: ['红色', '蓝色'] },
    ],
  })
  assert.equal(replies.length, 2)
  assert.equal(replies[1].id, 'e-q')
  assert.equal(replies[1].kind, 'question')
  assert.deepEqual(replies[1].items, [
    { question: '请选择一个颜色', answer: '偏蓝' },
    { question: '还要补充吗', answer: '红色、蓝色' },
  ])

  gateway.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'e-intent', agentId: S1,
    request: {
      questions: [{
        id: 'grant', question: '允许访问文件夹？',
        options: [{ label: '允许' }, { label: '拒绝' }, { label: '始终允许' }, { label: '始终拒绝' }],
        intent: {
          kind: 'approval', approve: '允许', reject: '拒绝',
          remember: { approve: '始终允许', reject: '始终拒绝' },
          subject: { name: '文件夹 H:\\work' },
          display: {
            question: { 'zh-CN': '桌面请求访问', en: 'Desktop asks' },
            approve: { 'zh-CN': '允许本次', en: 'Allow once' },
          },
        },
      }],
    },
  })
  await waitFor(() => bridge.pendingCount === 1, { label: 'approval intent question' })
  await bridge.respond(S1, 'e-intent', { answers: [{ id: 'grant', selected: ['允许'] }] })
  assert.deepEqual(replies.at(-1).items, [{ question: '桌面请求访问\n对象：文件夹 H:\\work', answer: '允许本次' }])

  recordFails = true
  gateway.push(approvalFrame('e-record-fail', S1, { reason: '记录失败也要放行' }))
  await waitFor(() => bridge.pendingCount === 1, { label: 'record failure approval' })
  const accepted = await bridge.respond(S1, 'e-record-fail', { decision: 'rejected' })
  assert.equal(accepted.ok, true)
  assert.equal(warnings.some((line) => line.includes('failed to record interaction reply')), true)
})

class TinyController {
  constructor() {
    this.sessions = [
      { sessionId: S1, title: '一号会话', cwd: 'H:\\work\\one', updatedAt: Date.now(), running: true, agentAvailable: true, blank: false },
      { sessionId: S2, title: '二号会话', cwd: 'H:\\work\\two', updatedAt: Date.now(), running: false, agentAvailable: true, blank: false },
    ]
  }

  async list() { return { items: this.sessions.map((item) => ({ ...item })) } }
  async events() { return { cursor: 0, records: [], hasMore: false } }
  async prompt() { return { accepted: true } }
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

test('HTTP service exposes and resolves permissions and questions only for shared sessions', async (t) => {
  const gateway = new FakeGateway()
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-phone-sync-interactions-'))
  const port = await getFreePort()
  const service = createPhoneService({
    controller: new TinyController(),
    attachments: { async readImage() { throw new Error('not expected') } },
    gateway,
    config: { host: '127.0.0.1', port, portAttempts: 5, dataDir },
    logger: { info() {}, warn() {} },
  })
  t.after(async () => {
    await service.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })
  assert.equal(await service.start(), port)
  await waitFor(() => gateway.streams.length === 1, { label: 'service bridge stream' })
  gateway.push({ type: 'ready', clientId: 'http-client' })
  await waitFor(() => service.interactions.connected, { label: 'service bridge ready' })

  const base = `http://127.0.0.1:${port}`
  const token = service.settings.data.token
  const selected = await fetch(base + '/api/admin/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairCount: 5, selected: { [S1]: { pairs: null } } }),
  })
  assert.equal(selected.status, 200)

  async function api(path, { method = 'GET', auth = true, body, headers = {} } = {}) {
    const h = { ...headers }
    if (auth) h.Authorization = `Bearer ${token}`
    let payload
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body)
      if (typeof body !== 'string' && !h['Content-Type']) h['Content-Type'] = 'application/json'
    }
    return fetch(base + path, { method, headers: h, body: payload })
  }

  gateway.push(approvalFrame('e-appr', S1, { toolName: 'bash', callId: 'call-http', reason: '运行检查' }))
  gateway.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'e-q', agentId: S1,
    request: { questions: [{ id: 'q1', question: '选一个', options: [{ label: 'A' }, { label: 'B' }] }] },
  })
  gateway.push(approvalFrame('e-hidden', S2, { reason: '未共享会话的审批' }))
  await waitFor(() => service.interactions.pendingCount === 3, { label: 'http pending interactions' })

  assert.equal((await api('/api/sessions', { auth: false })).status, 401)
  assert.equal((await api(`/api/sessions/${S1}/interactions/e-appr`, { method: 'POST', auth: false, body: { decision: 'rejected' } })).status, 401)
  assert.equal((await api(`/api/sessions/${S1}/interactions/e-appr`)).status, 405)
  assert.equal((await api(`/api/sessions/${S2}/interactions/e-hidden`, { method: 'POST', body: { decision: 'rejected' } })).status, 404)
  assert.equal((await api(`/api/sessions/${S1}/interactions/e-hidden`, { method: 'POST', body: { decision: 'rejected' } })).status, 404)
  assert.equal(gateway.dispatched.length, 0)

  const listed = await (await api('/api/sessions')).json()
  assert.deepEqual(listed.sessions.map((s) => [s.sessionId, s.pendingInteractions]), [[S1, 2]])
  assert.equal(JSON.stringify(listed).includes('e-hidden'), false)
  assert.equal(JSON.stringify(listed).includes('未共享'), false)

  let detail = await (await api(`/api/sessions/${S1}`)).json()
  assert.deepEqual(detail.interactions.map((item) => [item.id, item.kind]), [['e-appr', 'approval'], ['e-q', 'question']])
  assert.equal(detail.interactions[0].toolName, 'bash')
  assert.equal(detail.interactions[0].reason, '运行检查')
  assert.equal(detail.interactions[1].questions[0].question, '选一个')
  assert.equal(JSON.stringify(detail).includes('e-hidden'), false)
  assert.equal(JSON.stringify(detail).includes('未共享'), false)
  assert.equal(JSON.stringify(detail).includes('"request"'), false, 'raw gateway request stays on the desktop')

  const badJson = await api(`/api/sessions/${S1}/interactions/e-appr`, {
    method: 'POST', body: '{', headers: { 'Content-Type': 'application/json' },
  })
  assert.equal(badJson.status, 400)
  const noType = await api(`/api/sessions/${S1}/interactions/e-appr`, { method: 'POST', body: JSON.stringify({ decision: 'rejected' }) })
  assert.equal(noType.status, 415)
  assert.equal(gateway.dispatched.length, 0)

  const invalid = await api(`/api/sessions/${S1}/interactions/e-appr`, { method: 'POST', body: { decision: 'always' } })
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json()).error, 'invalid-decision')
  const allowed = await api(`/api/sessions/${S1}/interactions/e-appr`, { method: 'POST', body: { decision: 'allowed-once' } })
  assert.equal(allowed.status, 200)
  assert.deepEqual(await allowed.json(), { ok: true, resolved: true, eventId: 'e-appr', kind: 'approval' })
  assert.equal(gateway.dispatched.at(-1).payload.args.clientId, 'http-client')
  assert.equal(gateway.dispatched.at(-1).payload.args.outcome.value, 'allowed-once')

  const duplicate = await api(`/api/sessions/${S1}/interactions/e-appr`, { method: 'POST', body: { decision: 'allowed-once' } })
  assert.equal(duplicate.status, 404)
  assert.equal((await duplicate.json()).error, 'interaction-not-found')

  const badAnswer = await api(`/api/sessions/${S1}/interactions/e-q`, { method: 'POST', body: { answers: [{ id: 'q1', selected: ['NOPE'] }] } })
  assert.equal(badAnswer.status, 400)
  assert.equal((await badAnswer.json()).error, 'invalid-answer')
  assert.equal(service.interactions.count(S1), 1)

  const answered = await api(`/api/sessions/${S1}/interactions/e-q`, { method: 'POST', body: { answers: [{ id: 'q1', selected: ['A'] }] } })
  assert.equal(answered.status, 200)
  assert.equal((await answered.json()).kind, 'question')
  assert.deepEqual(gateway.dispatched.at(-1).payload.args.outcome.value, { answers: [{ id: 'q1', selected: ['A'] }] })

  detail = await (await api(`/api/sessions/${S1}`)).json()
  assert.deepEqual(detail.interactions, [])
  assert.deepEqual(detail.replies.map((reply) => [reply.id, reply.kind]), [['e-appr', 'approval'], ['e-q', 'question']])
  assert.deepEqual(detail.replies[0].items, [{ question: '权限审批 · bash\n运行检查', answer: '允许一次' }])
  assert.deepEqual(detail.replies[1].items, [{ question: '选一个', answer: 'A' }])
  assert.equal(JSON.stringify(detail.replies).includes('e-hidden'), false)
  const after = await (await api('/api/sessions')).json()
  assert.equal(after.sessions[0].pendingInteractions, 0)
  assert.equal(service.interactions.count(S2), 1, 'unshared pending items stay untouched on the desktop side')
})
