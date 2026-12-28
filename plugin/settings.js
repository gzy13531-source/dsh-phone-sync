import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { MAX_PAIRS, MIN_PAIRS } from './history.js'

export const DEFAULT_PAIRS = 5

export function defaultDataDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'phone-sync')
}

export function validPairCount(value, fallback = DEFAULT_PAIRS) {
  if (!Number.isSafeInteger(value) || value < MIN_PAIRS || value > MAX_PAIRS) return fallback
  return value
}

function normalizeSelected(input) {
  const result = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result
  const entries = Object.entries(input).slice(0, 200)
  for (const [sessionId, raw] of entries) {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 200) continue
    const pairs = raw && typeof raw === 'object' ? raw.pairs : null
    result[sessionId] = {
      pairs: pairs === null || pairs === undefined ? null : validPairCount(pairs, null),
    }
  }
  return result
}

function freshSettings(config = {}) {
  return {
    version: 1,
    token: randomBytes(24).toString('base64url'),
    pairCount: validPairCount(config.pairCount, DEFAULT_PAIRS),
    selected: {},
  }
}

export class SettingsStore {
  constructor(config = {}) {
    this.file = join(config.dataDir || defaultDataDir(), 'settings.json')
    this.config = config
    this.data = this.load()
    this.revision = 1
  }

  load() {
    try {
      if (!existsSync(this.file)) return freshSettings(this.config)
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
      const base = freshSettings(this.config)
      return {
        version: 1,
        token: typeof parsed?.token === 'string' && parsed.token.length >= 24 ? parsed.token : base.token,
        pairCount: validPairCount(parsed?.pairCount, base.pairCount),
        selected: normalizeSelected(parsed?.selected),
      }
    } catch {
      return freshSettings(this.config)
    }
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }

  ensureSaved() {
    if (!existsSync(this.file)) this.save()
  }

  snapshot() {
    return {
      token: this.data.token,
      pairCount: this.data.pairCount,
      selected: Object.fromEntries(Object.entries(this.data.selected).map(([id, value]) => [id, { pairs: value.pairs }])),
    }
  }

  update(input) {
    if (!input || typeof input !== 'object') throw new TypeError('settings body must be an object')
    const pairCount = validPairCount(input.pairCount, null)
    if (pairCount === null) throw new RangeError(`pairCount must be an integer from ${MIN_PAIRS} to ${MAX_PAIRS}`)
    if (!input.selected || typeof input.selected !== 'object' || Array.isArray(input.selected)) {
      throw new RangeError('selected must be an object keyed by session id')
    }
    const selected = {}
    for (const [sessionId, raw] of Object.entries(input.selected).slice(0, 200)) {
      if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 200) throw new RangeError('invalid session id')
      if (!raw || typeof raw !== 'object') throw new RangeError('each selected entry must be an object')
      const pairs = raw.pairs
      if (pairs === null || pairs === undefined) {
        selected[sessionId] = { pairs: null }
      } else {
        const checked = validPairCount(pairs, null)
        if (checked === null) throw new RangeError(`pairs for ${sessionId} must be null or an integer from ${MIN_PAIRS} to ${MAX_PAIRS}`)
        selected[sessionId] = { pairs: checked }
      }
    }
    this.data = { ...this.data, pairCount, selected }
    this.save()
    this.revision += 1
    return this.snapshot()
  }

  isSelected(sessionId) {
    return typeof sessionId === 'string' && Object.prototype.hasOwnProperty.call(this.data.selected, sessionId)
  }

  limitFor(sessionId) {
    const override = this.data.selected[sessionId]?.pairs
    return validPairCount(override, this.data.pairCount)
  }
}
