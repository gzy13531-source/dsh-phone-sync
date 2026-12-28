import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const read = (relative) => readFileSync(path.join(root, relative), 'utf8')

test('manifest is publishable and declares a supported DSH runtime', () => {
  assert.equal(manifest.name, 'dsh-phone-sync')
  assert.equal(manifest.version, '0.1.1')
  assert.equal(manifest.private, undefined)
  assert.equal(manifest.license, 'MIT')
  assert.match(read('LICENSE'), /^MIT License\r?\n/)
  assert.equal(manifest.repository?.type, 'git')
  assert.equal(manifest.repository?.url, 'git+https://github.com/gzy13531-source/dsh-phone-sync.git')
  assert.equal(manifest.homepage, 'https://github.com/gzy13531-source/dsh-phone-sync#readme')
  assert.equal(manifest.bugs?.url, 'https://github.com/gzy13531-source/dsh-phone-sync/issues')
  assert.match(manifest.author, /gzy13531-source/)
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.engines.node, '>=22.12.0')
  assert.equal(manifest.engines.dsh, '^0.4.0-rc.1')
  assert.deepEqual(manifest.dsh, {
    bundle: { patch: './cordis.patch.yml' },
    client: { platform: 'web' },
  })
  assert.equal(manifest.publishConfig?.access, 'public')
  assert.ok(Array.isArray(manifest.keywords))
  for (const keyword of ['deepseek-harness', 'dsh-plugin', 'dsh-bundle']) {
    assert.ok(manifest.keywords.includes(keyword), `missing keyword ${keyword}`)
  }
})

test('exports expose the bundle entry and metadata resources that exist', () => {
  assert.equal(manifest.exports['.'], './plugin/index.js')
  assert.equal(manifest.exports['./client'], './client/client.js')
  assert.equal(manifest.exports['./cordis.patch.yml'], './cordis.patch.yml')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.equal(manifest.exports['./package.json'], './package.json')
  assert.equal(manifest.icon, 'icon.svg')
  for (const [subpath, target] of Object.entries(manifest.exports)) {
    if (subpath.includes('*') || subpath === './mobile/*') continue
    assert.ok(existsSync(path.join(root, target)), `${subpath} points at a missing file: ${target}`)
  }
  for (const language of ['en', 'zh']) {
    assert.ok(existsSync(path.join(root, `locale/${language}.json`)))
  }
})

test('package files cover runtime, settings, documentation and listing assets', () => {
  for (const entry of ['plugin', 'client', 'mobile', 'locale', 'assets', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE']) {
    assert.ok(manifest.files.includes(entry), `package files must include ${entry}`)
  }
  for (const relative of [
    'plugin/index.js', 'plugin/server.js', 'plugin/history.js', 'plugin/markdown-images.js', 'plugin/settings.js', 'plugin/replies.js',
    'client/client.js', 'mobile/index.html', 'mobile/app.js', 'mobile/style.css', 'mobile/icon.svg',
    'cordis.patch.yml', 'locale/en.json', 'locale/zh.json', 'icon.svg', 'assets/icon-180.png', 'README.md', 'LICENSE',
  ]) {
    assert.ok(existsSync(path.join(root, relative)), `missing packaged resource ${relative}`)
  }
})

test('locales provide plain, localized storefront metadata and no broken detail reference', () => {
  const expectedTitles = { en: 'Phone sync', zh: '手机同步' }
  for (const [language, title] of Object.entries(expectedTitles)) {
    const locale = JSON.parse(read(`locale/${language}.json`))
    assert.equal(locale.meta?.title, title)
    assert.equal(locale.meta.title.trim(), locale.meta.title)
    const description = locale.meta.description
    assert.equal(typeof description, 'string')
    assert.equal(description.trim(), description)
    assert.ok(description.length >= 80 && description.length <= 900, `${language} description length`)
    assert.doesNotMatch(description, /https?:\/\/|<[a-z][^>]*>/i)
    assert.equal(locale.meta.detail, undefined)
  }
})

test('plugin icon and marketplace raster icon are self-contained and bounded', () => {
  const svg = read('icon.svg')
  assert.ok(Buffer.byteLength(svg, 'utf8') <= 256 * 1024)
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="36" height="36" viewBox="0 0 36 36"/)
  for (const forbidden of ['<script', '<style', '<text', '<image', '<foreignObject', 'onload=']) {
    assert.ok(!svg.includes(forbidden), `icon must not contain ${forbidden}`)
  }
  const png = readFileSync(path.join(root, 'assets', 'icon-180.png'))
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.equal(png.readUInt32BE(16), 180)
  assert.equal(png.readUInt32BE(20), 180)
  assert.ok(png.length > 1000 && png.length <= 256 * 1024)
})

test('README is published-facing and states the MIT license and security scope', () => {
  const readme = read('README.md')
  assert.doesNotMatch(readme, /[A-Z]:[\\/]手机同步界面|F:[\\/]DeepSeek Harness|H:[\\/]手机同步界面/)
  assert.match(readme, /不包含提醒功能/)
  assert.match(readme, /## License\r?\n\r?\nMIT/)
  assert.match(readme, /npm test/)
})
