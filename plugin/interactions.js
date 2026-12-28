/**
 * Bridge between the desktop Harness' pending owner interactions and the
 * mobile H5 front-end.
 *
 * The bridge attaches to the existing Typert gateway as an owner client and
 * listens on the same forwarded-event stream the desktop UI uses. It never
 * answers on its own: a phone request is validated here and then submitted to
 * the gateway as the stream client's answer. The desktop Harness remains the
 * only place where approvals and answers are applied.
 */

const EVENT_STREAM_ENDPOINT = '$events'
const EVENT_RESULT_ENDPOINT = '$events/result'
const APPROVAL_EVENT = 'approval/request'
const QUESTION_EVENT = 'user-questions/request'
const REQUEST_EVENTS = new Set([APPROVAL_EVENT, QUESTION_EVENT])

export class InteractionError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message)
    this.name = 'InteractionError'
    this.code = code
    this.statusCode = statusCode
  }
}

function fail(code, message, statusCode = 400) {
  throw new InteractionError(code, message, statusCode)
}

function clip(value, max) {
  if (typeof value !== 'string') return ''
  return value.length > max ? value.slice(0, max) : value
}

function clipTrim(value, max) {
  return clip(value, max).trim()
}

/** Resolve one DSH Localized record, preferring zh-CN, then zh, then en. */
function localized(value, max) {
  if (typeof value === 'string') return clipTrim(value, max)
  if (!value || typeof value !== 'object') return ''
  for (const key of ['zh-CN', 'zh', 'en']) {
    if (typeof value[key] === 'string' && value[key].trim()) return clipTrim(value[key], max)
  }
  for (const entry of Object.values(value)) {
    if (typeof entry === 'string' && entry.trim()) return clipTrim(entry, max)
  }
  return ''
}

function uniqueOptions(rawOptions) {
  const options = []
  const seen = new Set()
  if (!Array.isArray(rawOptions)) return options
  for (const raw of rawOptions.slice(0, 40)) {
    if (!raw || typeof raw !== 'object' || typeof raw.label !== 'string') continue
    const label = clipTrim(raw.label, 500)
    if (!label || seen.has(label)) continue
    seen.add(label)
    const option = { label }
    if (typeof raw.description === 'string' && raw.description.trim()) {
      option.description = clipTrim(raw.description, 2000)
    }
    options.push(option)
  }
  return options
}

function normalizeApprovalIntent(raw, options, multiSelect, singleQuestion) {
  if (!raw || typeof raw !== 'object' || raw.kind !== 'approval') return undefined
  if (!singleQuestion || multiSelect) return undefined
  const approve = typeof raw.approve === 'string' ? raw.approve : ''
  const reject = typeof raw.reject === 'string' ? raw.reject : ''
  const labels = [approve, reject]
  const remember = raw.remember && typeof raw.remember === 'object'
    && typeof raw.remember.approve === 'string' && typeof raw.remember.reject === 'string'
    ? { approve: raw.remember.approve, reject: raw.remember.reject }
    : null
  if (remember) labels.push(remember.approve, remember.reject)
  if (labels.some((label) => !label) || new Set(labels).size !== labels.length) return undefined
  const offered = new Set(options.map((option) => option.label))
  if (labels.some((label) => !offered.has(label)) || options.length !== labels.length) return undefined
  const display = {}
  const rawDisplay = raw.display && typeof raw.display === 'object' ? raw.display : {}
  for (const key of ['question', 'detail', 'approve']) {
    const text = localized(rawDisplay[key], key === 'detail' ? 4000 : 2000)
    if (text) display[key] = text
  }
  const subjectName = raw.subject && typeof raw.subject === 'object' ? clipTrim(raw.subject.name, 300) : ''
  return {
    kind: 'approval',
    approve,
    reject,
    ...(remember ? { remember } : {}),
    ...(Object.keys(display).length ? { display } : {}),
    ...(subjectName ? { subject: { name: subjectName } } : {}),
  }
}

function normalizeQuestion(raw, index, rawCount, usedIds) {
  if (!raw || typeof raw !== 'object') return null
  let id = typeof raw.id === 'string' && raw.id ? clip(raw.id, 300) : `q${index + 1}`
  if (usedIds.has(id)) id = `${id}-${index + 1}`
  usedIds.add(id)
  const options = uniqueOptions(raw.options)
  const multiSelect = raw.multiSelect === true
  const intent = raw.intent && typeof raw.intent === 'object' ? raw.intent : null
  let normalizedIntent
  if (intent && intent.kind === 'approval') {
    normalizedIntent = normalizeApprovalIntent(intent, options, multiSelect, rawCount === 1)
  } else if (intent && intent.kind === 'plan-review' && !multiSelect) {
    const approve = typeof intent.approve === 'string' ? intent.approve : ''
    if (approve && options.some((option) => option.label === approve) && options.length <= 2) {
      normalizedIntent = { kind: 'plan-review', approve }
    }
  }
  const question = {
    id,
    question: clipTrim(typeof raw.question === 'string' ? raw.question : '', 4000),
    options,
    multiSelect,
    ...(typeof raw.detail === 'string' && raw.detail.trim() ? { detail: clipTrim(raw.detail, 16000) } : {}),
    ...(typeof raw.header === 'string' && raw.header.trim() ? { header: clipTrim(raw.header, 200) } : {}),
    ...(normalizedIntent ? { intent: normalizedIntent } : {}),
  }
  return question
}

function normalizeQuestionRequest(request, eventId, sessionId, createdAt) {
  const rawQuestions = Array.isArray(request?.questions) ? request.questions.slice(0, 20) : []
  const usedIds = new Set()
  const questions = []
  for (let i = 0; i < rawQuestions.length; i++) {
    const question = normalizeQuestion(rawQuestions[i], i, rawQuestions.length, usedIds)
    if (question) questions.push(question)
  }
  if (questions.length === 0) return null
  return { id: eventId, sessionId, kind: 'question', createdAt, questions }
}

function normalizeApprovalRequest(request, eventId, sessionId, createdAt) {
  if (!request || typeof request !== 'object') return null
  const reason = localized(request.displayReason, 4000) || clipTrim(request.reason, 4000)
  return {
    id: eventId,
    sessionId,
    kind: 'approval',
    createdAt,
    toolName: clipTrim(request.toolName, 300) || '工具',
    ...(typeof request.callId === 'string' && request.callId ? { callId: clip(request.callId, 300) } : {}),
    reason,
  }
}

function buildQuestionAnswer(entry, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.answers)) {
    fail('invalid-answer', '回答格式不正确')
  }
  const provided = new Map()
  for (const item of body.answers.slice(0, 40)) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
      fail('invalid-answer', '回答格式不正确')
    }
    if (provided.has(item.id)) fail('invalid-answer', '同一个问题不能重复回答')
    provided.set(item.id, item)
  }
  const knownIds = new Set(entry.questions.map((question) => question.id))
  for (const id of provided.keys()) {
    if (!knownIds.has(id)) fail('invalid-answer', '回答中包含不存在的问题')
  }
  const answers = []
  for (const question of entry.questions) {
    const item = provided.get(question.id)
    if (item && item.selected !== undefined && !Array.isArray(item.selected)) {
      fail('invalid-answer', '选项格式不正确')
    }
    const rawSelected = item && Array.isArray(item.selected) ? item.selected : []
    if (rawSelected.length > 50 || rawSelected.some((label) => typeof label !== 'string')) {
      fail('invalid-answer', '选项格式不正确')
    }
    const selected = [...new Set(rawSelected)]
    if (item && item.custom !== undefined && typeof item.custom !== 'string') {
      fail('invalid-answer', '自定义回复格式不正确')
    }
    const rawCustom = item && typeof item.custom === 'string' ? item.custom : ''
    if (rawCustom.length > 8000) fail('invalid-answer', '自定义回复过长')
    const custom = rawCustom.trim()
    const offered = new Set(question.options.map((option) => option.label))
    for (const label of selected) {
      if (!offered.has(label)) fail('invalid-answer', '所选选项不属于该问题')
    }
    const intent = question.intent
    if (intent && intent.kind === 'approval') {
      if (custom) fail('invalid-answer', '此审批不支持自定义回复')
      if (selected.length !== 1) fail('invalid-answer', '请选择一个审批动作')
      const actionLabels = [intent.approve, intent.reject]
      if (intent.remember) actionLabels.push(intent.remember.approve, intent.remember.reject)
      if (!actionLabels.includes(selected[0])) fail('invalid-answer', '审批动作无效')
      answers.push({ id: question.id, selected })
      continue
    }
    if (intent && intent.kind === 'plan-review') {
      const approve = selected.length === 1 && selected[0] === intent.approve && custom === ''
      if (approve) {
        answers.push({ id: question.id, selected })
        continue
      }
      if (selected.includes(intent.approve)) {
        fail('invalid-answer', '批准计划时不能附带修改意见')
      }
      if (!custom) fail('invalid-answer', '要求修改计划时请填写修改意见')
      answers.push({ id: question.id, selected: [], custom })
      continue
    }
    if (!question.multiSelect) {
      if (selected.length > 1) fail('invalid-answer', '单选题只能选择一个选项')
      if (custom) {
        // DSH treats free text as the answer for a single-select question.
        answers.push({ id: question.id, selected: [], custom })
      } else {
        answers.push({ id: question.id, selected })
      }
      continue
    }
    answers.push({
      id: question.id,
      selected,
      ...(custom ? { custom } : {}),
    })
  }
  // Answers for omitted questions are deliberately empty ("skip").
  return { answers }
}

function approvalLabel(intent, label) {
  if (label === intent.approve) {
    return intent.display && intent.display.approve ? intent.display.approve : '允许'
  }
  if (label === intent.reject) return '拒绝'
  if (intent.remember && label === intent.remember.approve) return '始终允许'
  if (intent.remember && label === intent.remember.reject) return '始终拒绝'
  return label
}

function questionPrompt(question) {
  const intent = question.intent
  if (intent && intent.kind === 'approval') {
    const title = (intent.display && intent.display.question)
      || ((question.header ? question.header + '：' : '') + (question.question || ''))
    const subject = intent.subject && intent.subject.name ? `对象：${intent.subject.name}` : ''
    return [title || '授权请求', subject].filter(Boolean).join('\n')
  }
  return question.question || question.header || '问题'
}

function questionAnswerText(question, answer) {
  if (!answer) return '（未回答）'
  const intent = question.intent
  const labels = (Array.isArray(answer.selected) ? answer.selected : [])
    .map((label) => intent && intent.kind === 'approval' ? approvalLabel(intent, label) : label)
  const parts = []
  if (labels.length) parts.push(labels.join('、'))
  if (typeof answer.custom === 'string' && answer.custom) parts.push(answer.custom)
  return parts.length ? parts.join('\n') : '（未回答）'
}

/**
 * Shape an accepted phone answer as a chat reply the phone can keep showing.
 * The question is kept verbatim; the answer reflects the normalized payload
 * that was sent to the desktop Harness.
 */
function buildResolvedReply(entry, value) {
  let items
  if (entry.kind === 'approval') {
    items = [{
      question: [`权限审批 · ${entry.toolName}`, entry.reason].filter(Boolean).join('\n'),
      answer: value === 'allowed-once' ? '允许一次' : '拒绝',
    }]
  } else {
    const byId = new Map(value.answers.map((answer) => [answer.id, answer]))
    items = entry.questions.map((question) => ({
      question: questionPrompt(question),
      answer: questionAnswerText(question, byId.get(question.id)),
    }))
  }
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    kind: entry.kind,
    resolvedAt: Date.now(),
    items,
  }
}

function emptyUplink() {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: async () => ({ done: true, value: undefined }),
        return: async () => ({ done: true, value: undefined }),
      }
    },
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

export function createInteractionsBridge({ gateway = null, logger = console, onResolved = null } = {}) {
  let lifecycle = null
  let loopPromise = null
  let peer = null
  let clientId = null
  const pending = new Map()
  const submitting = new Set()

  function handleFrame(frame) {
    if (!frame || typeof frame !== 'object') return
    if (frame.type === 'waterfall') {
      if (!REQUEST_EVENTS.has(frame.event)) return
      if (typeof frame.eventId !== 'string' || !frame.eventId) return
      if (pending.has(frame.eventId)) return
      const sessionId = typeof frame.agentId === 'string' ? frame.agentId : ''
      if (!sessionId) return
      const createdAt = Date.now()
      const entry = frame.event === APPROVAL_EVENT
        ? normalizeApprovalRequest(frame.request, frame.eventId, sessionId, createdAt)
        : normalizeQuestionRequest(frame.request, frame.eventId, sessionId, createdAt)
      if (entry) pending.set(frame.eventId, entry)
      return
    }
    if (frame.type === 'cancel' && typeof frame.eventId === 'string') {
      pending.delete(frame.eventId)
    }
  }

  async function run() {
    let backoff = 500
    while (lifecycle && !lifecycle.signal.aborted) {
      const current = lifecycle
      const currentPeer = {
        principal: { kind: 'owner' },
        interactions: 'answer',
        signal: current.signal,
      }
      peer = currentPeer
      let streamClientId = null
      try {
        if (!gateway || typeof gateway.wireStream?.open !== 'function' || typeof gateway.dispatchRpc !== 'function') {
          throw new Error('typertGateway 不可用')
        }
        const stream = await gateway.wireStream.open(
          EVENT_STREAM_ENDPOINT,
          { args: {} },
          emptyUplink(),
          currentPeer,
          current.signal,
        )
        for await (const frame of stream) {
          if (!lifecycle || lifecycle.signal.aborted) break
          if (frame && frame.type === 'ready' && typeof frame.clientId === 'string') {
            streamClientId = frame.clientId
            clientId = frame.clientId
            pending.clear()
            submitting.clear()
            backoff = 500
            continue
          }
          handleFrame(frame)
        }
      } catch (error) {
        if (lifecycle && !current.signal.aborted) {
          logger?.warn?.(`[dsh-phone-sync] interaction stream ended: ${error?.message || error}`)
        }
      } finally {
        if (peer === currentPeer) peer = null
        if (streamClientId !== null && clientId === streamClientId) {
          clientId = null
          pending.clear()
          submitting.clear()
        }
      }
      if (!lifecycle || current.signal.aborted) break
      await sleep(backoff, current.signal)
      backoff = Math.min(backoff * 2, 5000)
    }
  }

  function start() {
    if (loopPromise) return
    lifecycle = new AbortController()
    loopPromise = run().catch((error) => {
      logger?.warn?.(`[dsh-phone-sync] interaction bridge stopped unexpectedly: ${error?.message || error}`)
    }).finally(() => {
      loopPromise = null
    })
  }

  async function stop() {
    const current = lifecycle
    lifecycle = null
    try { current?.abort() } catch {}
    peer = null
    clientId = null
    pending.clear()
    submitting.clear()
    const waiting = loopPromise
    if (waiting) {
      await Promise.race([
        waiting,
        new Promise((resolve) => setTimeout(resolve, 1200).unref?.()),
      ])
    }
  }

  function list(sessionId) {
    return [...pending.values()]
      .filter((entry) => entry.sessionId === sessionId)
  }

  function count(sessionId) {
    let total = 0
    for (const entry of pending.values()) if (entry.sessionId === sessionId) total++
    return total
  }

  async function respond(sessionId, eventId, body) {
    const entry = pending.get(eventId)
    if (!entry || entry.sessionId !== sessionId) {
      fail('interaction-not-found', '这条审批或提问已失效或已处理', 404)
    }
    const activePeer = peer
    const activeClientId = clientId
    if (!lifecycle || !activePeer || !activeClientId) {
      fail('interactions-unavailable', '手机审批通道尚未连接，请稍后重试', 503)
    }
    if (submitting.has(eventId)) fail('interaction-busy', '这条审批或提问正在提交，请稍候', 409)
    let value
    if (entry.kind === 'approval') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        fail('invalid-decision', '审批结果格式不正确')
      }
      if (body.decision !== 'allowed-once' && body.decision !== 'rejected') {
        fail('invalid-decision', '审批结果无效')
      }
      value = body.decision
    } else {
      value = buildQuestionAnswer(entry, body)
    }
    submitting.add(eventId)
    try {
      const result = await gateway.dispatchRpc(
        EVENT_RESULT_ENDPOINT,
        { args: { clientId: activeClientId, eventId, outcome: { kind: 'result', value } } },
        AbortSignal.timeout(20_000),
        activePeer,
      )
      if (!result || result.ok !== true) {
        const detail = result?.error?.message || '桌面端未确认'
        fail('interaction-not-accepted', `桌面端没有接受这次处理：${detail}`, 502)
      }
      pending.delete(eventId)
      if (typeof onResolved === 'function') {
        try {
          await onResolved(buildResolvedReply(entry, value))
        } catch (error) {
          logger?.warn?.(`[dsh-phone-sync] failed to record interaction reply: ${error?.message || error}`)
        }
      }
      return { ok: true, resolved: true, eventId, kind: entry.kind }
    } catch (error) {
      if (error instanceof InteractionError) throw error
      fail('interaction-failed', `提交失败：${error?.message || error}`, 502)
    } finally {
      submitting.delete(eventId)
    }
  }

  return {
    start,
    stop,
    list,
    count,
    respond,
    get connected() { return clientId !== null },
    get pendingCount() { return pending.size },
  }
}
