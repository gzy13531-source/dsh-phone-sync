import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MIN_PAIRS, MAX_PAIRS, isAppendEvent, isHumanEvent, extractMessages,
  selectWindow, buildWindow, countHumans, latestSeq, titleFromSummary,
} from '../plugin/history.js'

let nextSeq = 1
function userEvent(content, source = { kind: 'user' }, extra = {}) {
  const seq = extra.seq ?? nextSeq++
  return {
    seq, time: seq * 1000, surfaceOp: 'append', type: 'user/message',
    data: { source, content }, ...extra,
  }
}
function assistantEvent(content, extra = {}) {
  const seq = extra.seq ?? nextSeq++
  return {
    seq, time: seq * 1000, surfaceOp: 'append', type: 'assistant/message',
    data: { message: { role: 'assistant', content }, interrupted: extra.interrupted === true },
  }
}
const text = (value) => ({ type: 'text', text: value })
const image = (attachmentId, extra = {}) => ({
  type: 'image',
  attachment: { attachmentId, mediaType: 'image/png', bytes: 3, width: 2, height: 1, name: `${attachmentId}.png`, ...extra },
})

test('pair shaping keeps only human prompts and visible assistant text/images', () => {
  const events = [
    // Injected context must never become a pair or leak its text.
    userEvent([text('SECRET_SNAPSHOT')], { kind: 'context', form: 'snapshot' }),
    userEvent([text('SECRET_CATALOG')], { kind: 'user', form: 'catalog' }),
    userEvent([text('SECRET_NOTICE')], { kind: 'user', form: 'notice' }),
    userEvent([text('SECRET_RELAY')], { kind: 'user', form: 'relay' }),
    userEvent([text('SECRET_RETRY')], { kind: 'retry' }),
    userEvent([text('第一问'), image('u-1')]),
    // Reasoning and tool calls must not leak; text blocks join with newlines.
    assistantEvent([
      { type: 'reasoning', text: 'SECRET_REASONING' },
      text('第一段'),
      text('第二段'),
      { type: 'tool-call', id: 'call-1', name: 'shell', arguments: 'SECRET_TOOL_ARGS' },
    ]),
    assistantEvent([text('补充回复'), image('a-1')], { interrupted: true }),
    { seq: nextSeq++, time: 1, surfaceOp: 'append', type: 'tool/result', data: { text: 'SECRET_TOOL_RESULT' } },
    // A retried/replaced event is not part of the durable append transcript.
    userEvent([text('SECRET_REPLACED')], { kind: 'user' }, { surfaceOp: 'replace' }),
    // File-only and reasoning-only messages are not visible on the phone.
    userEvent([{ type: 'file', attachment: { attachmentId: 'file-secret', name: 'secret.txt' } }]),
    assistantEvent([{ type: 'reasoning', text: 'SECRET_ONLY_REASONING' }]),
    userEvent([text('第二问')]),
    assistantEvent([image('a-2')]),
  ]

  const messages = extractMessages(events)
  assert.equal(messages.length, 2)
  assert.equal(messages[0].id, `u-${events[5].seq}`)
  assert.equal(messages[0].user.text, '第一问')
  assert.deepEqual(messages[0].user.images.map((x) => x.attachmentId), ['u-1'])
  assert.equal(messages[0].assistants.length, 2)
  assert.equal(messages[0].assistants[0].text, '第一段\n第二段')
  assert.equal(messages[0].assistants[0].interrupted, false)
  assert.deepEqual(messages[0].assistants[0].images, [])
  assert.equal(messages[0].assistants[1].text, '补充回复')
  assert.equal(messages[0].assistants[1].interrupted, true)
  assert.deepEqual(messages[0].assistants[1].images.map((x) => x.attachmentId), ['a-1'])
  assert.equal(messages[0].assistant, messages[0].assistants[1], 'assistant remains an alias for the latest segment')
  assert.equal(messages[1].user.text, '第二问')
  assert.equal(messages[1].assistants.length, 1)
  assert.equal(messages[1].assistants[0].text, '')
  assert.deepEqual(messages[1].assistants[0].images.map((x) => x.attachmentId), ['a-2'])
  assert.equal(messages[1].assistants[0].interrupted, false)

  const leak = JSON.stringify(messages)
  for (const secret of ['SECRET_', 'secret.txt']) assert.equal(leak.includes(secret), false, secret)
})

test('assistant output before any human prompt is ignored; later human prompts start new pairs', () => {
  const events = [
    assistantEvent([text('ORPHAN')]),
    userEvent([text('A')]),
    assistantEvent([text('A1\nA2')]),
    userEvent([image('only-image')]),
    assistantEvent([text('B1')], { interrupted: true }),
    userEvent([text('C')]),
    // Reasoning-only assistant response leaves the pair pending.
    assistantEvent([{ type: 'reasoning', text: 'hidden' }]),
  ]
  const messages = extractMessages(events)
  assert.deepEqual(messages.map((m) => [m.user.text, m.assistants.map((a) => a.text)]), [
    ['A', ['A1\nA2']], ['', ['B1']], ['C', []],
  ])
  assert.equal(messages[2].assistant, null)
  assert.deepEqual(messages[1].user.images.map((x) => x.attachmentId), ['only-image'])
  assert.equal(JSON.stringify(messages).includes('ORPHAN'), false)
})

test('context forms and non-append events are never human prompts', () => {
  for (const form of ['snapshot', 'instructions', 'catalog', 'notice', 'relay', 'recall', 'future-form']) {
    assert.equal(isHumanEvent(userEvent([text('x')], { kind: 'user', form })), false, form)
  }
  assert.equal(isHumanEvent(userEvent([text('x')])), true)
  assert.equal(isHumanEvent(userEvent([text('x')], { kind: 'user', form: '' })), true)
  for (const op of ['replace', 'delete', 'rewind', undefined]) {
    assert.equal(isAppendEvent({ type: 'user/message', surfaceOp: op }), false)
    assert.equal(isHumanEvent(userEvent([text('x')], { kind: 'user' }, { surfaceOp: op })), false)
  }
  assert.equal(countHumans([userEvent([text('a')]), userEvent([text('b')], { kind: 'model' }), userEvent([text('c')])]), 2)
})

test('window keeps the last N pairs and marks older history as not loaded', () => {
  nextSeq = 1
  const events = []
  for (let i = 1; i <= 8; i++) {
    events.push(userEvent([text(`问题${i}`)]))
    events.push(assistantEvent([text(`回答${i}`)]))
  }
  const five = buildWindow(events, 5)
  assert.equal(five.hasMore, true)
  assert.deepEqual(five.pairs.map((p) => p.user.text), ['问题4', '问题5', '问题6', '问题7', '问题8'])
  assert.deepEqual(five.pairs.map((p) => p.assistant.text), ['回答4', '回答5', '回答6', '回答7', '回答8'])
  assert.equal(five.events[0].seq, events[6].seq, 'window starts at the fourth human prompt')
  const serialized = JSON.stringify(five)
  for (const i of [1, 2, 3]) assert.equal(serialized.includes(`问题${i}`), false)

  const all = buildWindow(events, 50)
  assert.equal(all.hasMore, false)
  assert.equal(all.pairs.length, 8)

  // An exact-size window has nothing older to mark.
  const exact = selectWindow(events, 8)
  assert.equal(exact.hasMore, false)
  assert.equal(exact.events.length, events.length)
  assert.equal(latestSeq(events), events.at(-1).seq)
  assert.equal(latestSeq([]), 0)
  assert.equal(MIN_PAIRS, 1)
  assert.equal(MAX_PAIRS, 50)
})

test('separate assistant updates after a cut stay separate segments of the newest kept prompt', () => {
  const events = []
  for (let i = 1; i <= 3; i++) {
    events.push(userEvent([text(`q${i}`)]))
    events.push(assistantEvent([text(`part1-${i}`)]))
    events.push(assistantEvent([text(`part2-${i}`)]))
  }
  // Input order should not matter: events are sorted by seq.
  const shuffled = [events[7], events[2], events[5], events[0], events[3], events[6], events[1], events[4], events[8]]
  const window = buildWindow(shuffled, 2)
  assert.equal(window.hasMore, true)
  assert.deepEqual(window.pairs.map((p) => [p.user.text, p.assistants.map((a) => a.text)]), [
    ['q2', ['part1-2', 'part2-2']], ['q3', ['part1-3', 'part2-3']],
  ])
  assert.equal(window.pairs[0].assistant.text, 'part2-2')
  assert.equal(JSON.stringify(window).includes('q1'), false)
  assert.equal(JSON.stringify(window).includes('part1-1'), false)
})

test('title helper prefers projections and otherwise falls back safely', () => {
  assert.equal(titleFromSummary({ projections: { values: { title: '  项目标题  ' } } }, 's1'), '项目标题')
  assert.equal(titleFromSummary({ title: '普通标题' }, 's1'), '普通标题')
  assert.equal(titleFromSummary({ title: '   ' }, 'abcdefghijk'), '会话 abcdefgh')
  assert.equal(titleFromSummary({}, ''), '会话')
})
