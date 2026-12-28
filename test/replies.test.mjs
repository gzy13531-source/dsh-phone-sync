import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ReplyStore, MAX_REPLIES_PER_SESSION } from '../plugin/replies.js'

test('reply store keeps validated, de-duplicated answers in order and reloads them', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-phone-sync-replies-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = new ReplyStore({ dataDir })
  assert.deepEqual(store.list('s1'), [])
  assert.equal(store.add({
    id: 'e-2', sessionId: 's1', kind: 'question', resolvedAt: 200,
    items: [{ question: '选哪个？', answer: 'B' }],
  }), true)
  assert.equal(store.add({
    id: 'e-1', sessionId: 's1', kind: 'approval', resolvedAt: 100,
    items: [{ question: '权限审批 · bash', answer: '拒绝' }],
  }), true)
  assert.equal(store.add({
    id: 'e-2', sessionId: 's1', kind: 'question', resolvedAt: 999,
    items: [{ question: '重复提交', answer: 'A' }],
  }), false)
  assert.equal(store.add({
    id: 'e-3', sessionId: 's2', kind: 'question', resolvedAt: 150,
    items: [{ question: '名字？', answer: '小蓝' }],
  }), true)

  assert.deepEqual(store.list('s1').map((reply) => [reply.id, reply.resolvedAt]), [['e-1', 100], ['e-2', 200]])
  assert.equal(store.list('s2')[0].items[0].answer, '小蓝')
  const copy = store.list('s1')
  copy[0].items[0].answer = '被修改'
  assert.equal(store.list('s1')[0].items[0].answer, '拒绝', 'list returns copies')

  const reloaded = new ReplyStore({ dataDir })
  assert.deepEqual(reloaded.list('s1'), store.list('s1'))
  assert.deepEqual(reloaded.list('s2'), store.list('s2'))
  assert.equal(reloaded.list('missing').length, 0)
  assert.match(readFileSync(join(dataDir, 'replies.json'), 'utf8'), /"version": 1/)
})

test('reply store rejects malformed additions, ignores corrupt data, and bounds each session', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-phone-sync-replies-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const store = new ReplyStore({ dataDir })
  for (const bad of [
    null,
    { id: '', sessionId: 's1', kind: 'question', items: [{ question: 'q', answer: 'a' }] },
    { id: 'x', sessionId: 's1', kind: 'other', items: [{ question: 'q', answer: 'a' }] },
    { id: 'x', sessionId: 's1', kind: 'question', items: [] },
    { id: 'x', sessionId: 's1', kind: 'question', items: [{ question: 'q', answer: 3 }] },
  ]) {
    assert.throws(() => store.add(bad), /invalid interaction reply/)
  }
  for (let i = 0; i < MAX_REPLIES_PER_SESSION + 3; i++) {
    store.add({
      id: `e-${i}`, sessionId: 's1', kind: 'question', resolvedAt: 1000 + i,
      items: [{ question: `问题 ${i}`, answer: `回答 ${i}` }],
    })
  }
  const bounded = store.list('s1')
  assert.equal(bounded.length, MAX_REPLIES_PER_SESSION)
  assert.equal(bounded[0].id, 'e-3')
  assert.equal(bounded.at(-1).id, `e-${MAX_REPLIES_PER_SESSION + 2}`)

  writeFileSync(join(dataDir, 'replies.json'), '{not json')
  assert.deepEqual(new ReplyStore({ dataDir }).list('s1'), [])
})
