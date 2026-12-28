import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SettingsStore, validPairCount, DEFAULT_PAIRS, defaultDataDir } from '../plugin/settings.js'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-phone-sync-settings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('defaults: five recent pairs, nothing selected, persistent random token', (t) => {
  const dataDir = join(tempDir(t), 'nested', 'state')
  const store = new SettingsStore({ dataDir })
  assert.equal(DEFAULT_PAIRS, 5)
  assert.equal(store.data.pairCount, 5)
  assert.equal(store.limitFor('any-session'), 5)
  assert.deepEqual(store.data.selected, {})
  assert.equal(store.isSelected('any-session'), false)
  assert.equal(typeof store.data.token, 'string')
  assert.ok(store.data.token.length >= 32)
  assert.equal(existsSync(store.file), false, 'nothing is written until ensureSaved/update')
  store.ensureSaved()
  assert.equal(existsSync(store.file), true)
  const onDisk = JSON.parse(readFileSync(store.file, 'utf8'))
  assert.equal(onDisk.pairCount, 5)
  assert.equal(onDisk.token, store.data.token)
})

test('updates persist per-session overrides and global default, and reload keeps them', (t) => {
  const dataDir = tempDir(t)
  const store = new SettingsStore({ dataDir })
  const token = store.data.token
  store.update({ pairCount: 8, selected: { s1: { pairs: null }, s2: { pairs: 3 }, s3: { pairs: 50 } } })
  assert.equal(store.isSelected('s1'), true)
  assert.equal(store.limitFor('s1'), 8)
  assert.equal(store.limitFor('s2'), 3)
  assert.equal(store.limitFor('s3'), 50)
  assert.equal(store.limitFor('s4'), 8)
  assert.equal(store.revision, 2)

  const reloaded = new SettingsStore({ dataDir })
  assert.equal(reloaded.data.token, token)
  assert.equal(reloaded.data.pairCount, 8)
  assert.deepEqual(reloaded.data.selected, { s1: { pairs: null }, s2: { pairs: 3 }, s3: { pairs: 50 } })
  assert.equal(reloaded.limitFor('s4'), 8)
  assert.equal(reloaded.isSelected('s1'), true)
  assert.equal(reloaded.isSelected('toString'), false)
  assert.equal(reloaded.limitFor('toString'), 8)
})

test('invalid updates are rejected without changing in-memory or on-disk data', (t) => {
  const dataDir = tempDir(t)
  const store = new SettingsStore({ dataDir })
  store.update({ pairCount: 4, selected: { ok: { pairs: 2 } } })
  const before = readFileSync(store.file, 'utf8')
  const badBodies = [
    null, undefined, 'x', [], {},
    { pairCount: 0, selected: {} }, { pairCount: 51, selected: {} }, { pairCount: 2.5, selected: {} },
    { pairCount: '3', selected: {} }, { pairCount: NaN, selected: {} }, { pairCount: 5, selected: [] },
    { pairCount: 5, selected: 'x' }, { pairCount: 5, selected: { s: null } }, { pairCount: 5, selected: { s: 'x' } },
    { pairCount: 5, selected: { s: { pairs: 0 } } }, { pairCount: 5, selected: { s: { pairs: 51 } } },
    { pairCount: 5, selected: { s: { pairs: 1.5 } } }, { pairCount: 5, selected: { s: { pairs: '2' } } },
    { pairCount: 5, selected: { '': { pairs: null } } }, { pairCount: 5, selected: { ['x'.repeat(201)]: { pairs: null } } },
  ]
  for (const body of badBodies) {
    assert.throws(() => store.update(body), `${JSON.stringify(body)} should be rejected`)
  }
  assert.equal(store.data.pairCount, 4)
  assert.deepEqual(store.data.selected, { ok: { pairs: 2 } })
  assert.equal(store.revision, 2)
  assert.equal(readFileSync(store.file, 'utf8'), before)
})

test('corrupt or partially invalid files fall back safely', (t) => {
  const dataDir = join(tempDir(t), 'state')
  mkdirSync(dataDir, { recursive: true })
  const file = join(dataDir, 'settings.json')
  writeFileSync(file, '{ not json')
  const broken = new SettingsStore({ dataDir })
  assert.equal(broken.data.pairCount, 5)
  assert.equal(broken.data.selected && Object.keys(broken.data.selected).length, 0)

  writeFileSync(file, JSON.stringify({
    version: 1, token: 'short', pairCount: 999,
    selected: { good: { pairs: 4 }, bad: { pairs: 999 }, none: { pairs: null }, junk: 5 },
  }))
  const partial = new SettingsStore({ dataDir })
  assert.ok(partial.data.token.length >= 32)
  assert.notEqual(partial.data.token, 'short')
  assert.equal(partial.data.pairCount, 5)
  assert.deepEqual(partial.data.selected, { good: { pairs: 4 }, bad: { pairs: null }, none: { pairs: null }, junk: { pairs: null } })
  assert.equal(partial.limitFor('good'), 4)
  assert.equal(partial.limitFor('bad'), 5)
  assert.equal(partial.isSelected('junk'), true)
})

test('config pairCount seeds a fresh store; validPairCount is strict', (t) => {
  const store = new SettingsStore({ dataDir: tempDir(t), pairCount: 12 })
  assert.equal(store.data.pairCount, 12)
  assert.equal(new SettingsStore({ dataDir: join(tempDir(t), 'x'), pairCount: 500 }).data.pairCount, 5)
  assert.equal(validPairCount(1), 1)
  assert.equal(validPairCount(50), 50)
  assert.equal(validPairCount(0, 9), 9)
  assert.equal(validPairCount(51, 9), 9)
  assert.equal(validPairCount(2.5, 9), 9)
  assert.equal(validPairCount('5', 9), 9)
  assert.equal(validPairCount(null, 9), 9)
  assert.equal(validPairCount(undefined), 5)
})

test('defaultDataDir follows DSH_HOME when provided', () => {
  const previous = process.env.DSH_HOME
  const expected = join(tmpdir(), 'dsh-phone-sync-home-check', 'phone-sync')
  process.env.DSH_HOME = join(tmpdir(), 'dsh-phone-sync-home-check')
  try {
    assert.equal(defaultDataDir(), expected)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})
