import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defaultDataDir } from './settings.js'

export const MAX_REPLIES_PER_SESSION = 100
export const MAX_REPLY_SESSIONS = 200

function emptyData() {
  return { version: 1, replies: {} }
}

function normalizeReply(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 300) return null
  if (typeof raw.sessionId !== 'string' || !raw.sessionId || raw.sessionId.length > 300) return null
  if (raw.kind !== 'approval' && raw.kind !== 'question') return null
  if (!Array.isArray(raw.items) || raw.items.length === 0 || raw.items.length > 20) return null
  const items = []
  for (const item of raw.items) {
    if (!item || typeof item !== 'object') return null
    if (typeof item.question !== 'string' || typeof item.answer !== 'string') return null
    items.push({ question: item.question.slice(0, 5000), answer: item.answer.slice(0, 9000) })
  }
  return {
    id: raw.id,
    sessionId: raw.sessionId,
    kind: raw.kind,
    resolvedAt: Number.isFinite(raw.resolvedAt) ? raw.resolvedAt : Date.now(),
    items,
  }
}

function normalizeData(parsed) {
  const data = emptyData()
  if (!parsed || typeof parsed !== 'object' || !parsed.replies || typeof parsed.replies !== 'object') return data
  const sessionIds = Object.keys(parsed.replies).slice(0, MAX_REPLY_SESSIONS)
  for (const sessionId of sessionIds) {
    if (!sessionId || sessionId.length > 300 || !Array.isArray(parsed.replies[sessionId])) continue
    const seen = new Set()
    const list = []
    for (const raw of parsed.replies[sessionId]) {
      const reply = normalizeReply(raw)
      if (!reply || reply.sessionId !== sessionId || seen.has(reply.id)) continue
      seen.add(reply.id)
      list.push(reply)
      if (list.length >= MAX_REPLIES_PER_SESSION) break
    }
    if (list.length) data.replies[sessionId] = list
  }
  return data
}

/**
 * Durable record of answers the phone has already submitted through the
 * desktop Harness. Desktop sessions do not turn question answers into user
 * messages, so the phone needs this small store to keep showing "my reply".
 */
export class ReplyStore {
  constructor(config = {}) {
    this.file = join(config.dataDir || defaultDataDir(), 'replies.json')
    this.data = this.load()
  }

  load() {
    try {
      if (!existsSync(this.file)) return emptyData()
      return normalizeData(JSON.parse(readFileSync(this.file, 'utf8')))
    } catch {
      return emptyData()
    }
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }

  add(raw) {
    const reply = normalizeReply(raw)
    if (!reply) throw new TypeError('invalid interaction reply')
    const list = this.data.replies[reply.sessionId] || []
    if (list.some((item) => item.id === reply.id)) return false
    list.push(reply)
    list.sort((a, b) => a.resolvedAt - b.resolvedAt)
    if (list.length > MAX_REPLIES_PER_SESSION) list.splice(0, list.length - MAX_REPLIES_PER_SESSION)
    this.data.replies[reply.sessionId] = list
    const sessionIds = Object.keys(this.data.replies)
    if (sessionIds.length > MAX_REPLY_SESSIONS) {
      sessionIds.sort((a, b) => {
        const at = (sid) => this.data.replies[sid][this.data.replies[sid].length - 1]?.resolvedAt || 0
        return at(a) - at(b)
      })
      for (const sid of sessionIds.slice(0, sessionIds.length - MAX_REPLY_SESSIONS)) delete this.data.replies[sid]
    }
    this.save()
    return true
  }

  list(sessionId) {
    const list = this.data.replies[sessionId]
    return Array.isArray(list) ? JSON.parse(JSON.stringify(list)) : []
  }
}
