import test from 'node:test'
import assert from 'node:assert/strict'
import { basename, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  MAX_LOCAL_IMAGE_BYTES,
  extractMarkdownImages,
  markdownImageKey,
  resolveLocalImageReference,
  sniffImageMediaType,
} from '../plugin/markdown-images.js'

const ROOT = resolve(tmpdir(), 'dsh-md-测试 目录')
const TARGET = join(ROOT, 'diagnostic panel.png')
const TARGET_MARKDOWN = TARGET.replaceAll('\\', '/')

test('extractMarkdownImages flattens local Markdown images into opaque media keys', () => {
  const text = [
    '诊断图如下：',
    '',
    `![RW-02 河网曲线](<${TARGET_MARKDOWN}>)`,
    '',
    '后文继续。',
  ].join('\n')
  const result = extractMarkdownImages(text, '')
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].name, 'RW-02 河网曲线')
  assert.equal(result.images[0].path, TARGET)
  assert.equal(result.images[0].key, markdownImageKey(TARGET))
  assert.match(result.images[0].key, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(result.images[0].mediaType, 'image/png')
  assert.equal(result.text, '诊断图如下：\n\n后文继续。')
  assert.equal(result.text.includes(TARGET_MARKDOWN), false)
})

test('relative destinations use the session cwd; bare, titled, bracketed and parenthesised forms parse', () => {
  const cwd = resolve(tmpdir(), 'dsh-session-cwd')
  const text = [
    '![相对图](<assets/子 目录/图.webp> "标题")',
    '![括号图](sub/fig(1).png)',
    '![图 [1]](<assets/nested.png> \'标题\')',
    '![](assets/no-alt.png)',
  ].join('\n')
  const result = extractMarkdownImages(text, cwd)
  assert.deepEqual(result.images.map((image) => image.path), [
    resolve(cwd, 'assets/子 目录/图.webp'),
    resolve(cwd, 'sub/fig(1).png'),
    resolve(cwd, 'assets/nested.png'),
    resolve(cwd, 'assets/no-alt.png'),
  ])
  assert.deepEqual(result.images.map((image) => image.name), ['相对图', '括号图', '图 [1]', 'no-alt.png'])
  assert.equal(result.images[0].mediaType, 'image/webp')
  assert.equal(result.text, '')
  assert.equal(extractMarkdownImages('![相对](assets/a.png)', '').images.length, 0, 'relative paths without cwd stay untouched')
})

test('file URLs and uppercase extensions resolve; remote, protocol-relative and non-image links remain text', () => {
  const fileUrl = pathToFileURL(TARGET).href
  const fromUrl = resolveLocalImageReference(fileUrl, '')
  assert.ok(fromUrl)
  assert.equal(fromUrl.path, TARGET)
  assert.equal(resolveLocalImageReference('H:/photo.JPEG', '').mediaType, 'image/jpeg')

  for (const destination of [
    'https://example.com/a.png',
    'http://example.com/a.png',
    '//example.com/a.png',
    'data:image/png;base64,AAAA',
    'javascript:alert(1)',
    'mailto:a.png',
    'assets/vector.svg',
    'C:/secret/notes.txt',
    'C:drive-relative.png',
    '',
    'contains\nnewline.png',
  ]) {
    assert.equal(resolveLocalImageReference(destination, 'C:\\work'), null, destination)
  }
})

test('fenced code, inline code and escaped exclamation marks are never lifted out of the message', () => {
  const text = [
    '前文',
    '',
    `\`![inline](<${TARGET_MARKDOWN}>)\``,
    '',
    '```md',
    `![fenced](<${TARGET_MARKDOWN}>)`,
    '```',
    '',
    `后文 ![ok](<${TARGET_MARKDOWN}>) ![remote](https://example.com/a.png) ![doc](<${ROOT.replaceAll('\\', '/')}/readme.txt>) \\![escaped](<${TARGET_MARKDOWN}>)`,
  ].join('\n')
  const result = extractMarkdownImages(text, '')
  assert.deepEqual(result.images.map((image) => image.name), ['ok'])
  assert.equal(result.text.includes('![inline]'), true)
  assert.equal(result.text.includes('![fenced]'), true)
  assert.equal(result.text.includes('![remote](https://example.com/a.png)'), true)
  assert.equal(result.text.includes('readme.txt>'), true)
  assert.equal(result.text.includes('\\![escaped]'), true)
  assert.equal(result.text.includes('![ok]'), false)

  const unmatched = extractMarkdownImages('a ![broken](<no-close.png b ![real](<' + TARGET_MARKDOWN + '>)', '')
  assert.deepEqual(unmatched.images.map((image) => image.name), ['real'])
  assert.equal(unmatched.text.includes('![broken]'), true)
})

test('tokens that are not recognised Markdown images are left untouched', () => {
  for (const text of [
    `!not-image(<${TARGET_MARKDOWN}>)`,
    `![unclosed](<${TARGET_MARKDOWN}>`,
    `![no destination]()`,
    '![remote](https://example.com/a.png)',
    '![ref][id]',
  ]) {
    assert.deepEqual(extractMarkdownImages(text, ''), { text, images: [] }, text)
  }
})

test('media keys are deterministic, distinct, and URL-safe', () => {
  const first = markdownImageKey(TARGET)
  assert.equal(markdownImageKey(TARGET), first)
  assert.notEqual(markdownImageKey(join(ROOT, 'other.png')), first)
  assert.equal(/[+/=]/.test(first), false)
})

test('sniffImageMediaType accepts raster signatures and rejects SVG/HTML/text', () => {
  assert.equal(sniffImageMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])), 'image/png')
  assert.equal(sniffImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(sniffImageMediaType(Buffer.from('GIF89a......')), 'image/gif')
  assert.equal(sniffImageMediaType(Buffer.from('GIF87a......')), 'image/gif')
  assert.equal(sniffImageMediaType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp')
  assert.equal(sniffImageMediaType(Buffer.from('BM......')), 'image/bmp')
  assert.equal(sniffImageMediaType(Buffer.from('\0\0\0\x18ftypavif')), 'image/avif')
  for (const data of [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    Buffer.from('<!DOCTYPE html><script>alert(1)</script>'),
    Buffer.from('plain text'),
    Buffer.alloc(0),
  ]) {
    assert.equal(sniffImageMediaType(data), null)
  }
  assert.equal(MAX_LOCAL_IMAGE_BYTES, 30 * 1024 * 1024)
})

test('Windows drive, UNC and backslash destinations resolve cleanly on Windows', { skip: process.platform !== 'win32' }, () => {
  assert.equal(resolveLocalImageReference('H:/幻梦大陆/out/a b.png', 'C:\\elsewhere').path, resolve('H:/幻梦大陆/out/a b.png'))
  assert.equal(resolveLocalImageReference('h:\\幻梦大陆\\out\\a.png', 'C:\\elsewhere').path, resolve('H:/幻梦大陆/out/a.png'))
  assert.equal(resolveLocalImageReference('\\\\server\\share\\图.png', '').path, '\\\\server\\share\\图.png')
  const fromUrl = resolveLocalImageReference('file:///H:/幻梦大陆/a%20b.png', '')
  assert.equal(fromUrl.path, resolve('H:/幻梦大陆/a b.png'))
  const parsed = extractMarkdownImages('![win](H:/幻梦大陆/out/win.png)', 'C:\\elsewhere')
  assert.equal(parsed.images[0].path, resolve('H:/幻梦大陆/out/win.png'))
  assert.equal(parsed.images[0].name, 'win')
  assert.equal(basename(parsed.images[0].path), 'win.png')
})
