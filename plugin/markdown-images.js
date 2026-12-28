/**
 * Find local raster-image references written as Markdown images inside chat
 * text, e.g. `![diagram](<H:/work/out/diagram.png>)`.
 *
 * The phone never reads desktop files itself. This module only recognises
 * references that are already part of a visible message; the HTTP service
 * decides whether the referenced image is inside the currently shared window
 * and validates the file bytes before sending them to the phone.
 */
import { createHash } from 'node:crypto'
import { basename, extname, isAbsolute, resolve, win32 as winPath } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MAX_LOCAL_IMAGE_BYTES = 30 * 1024 * 1024
const LOCAL_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif'])
const PUNCTUATION_ESCAPE = /[!-\/:-@\[-`{-~]/

export function markdownImageKey(absolutePath) {
  return createHash('sha256').update(String(absolutePath), 'utf8').digest('base64url')
}

function isEscaped(text, index) {
  let slashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes++
  return slashes % 2 === 1
}

function findCodeRanges(text) {
  const ranges = []
  let pos = 0
  let fence = null
  while (pos <= text.length) {
    const newline = text.indexOf('\n', pos)
    const lineEnd = newline === -1 ? text.length : newline
    const line = text.slice(pos, lineEnd)
    if (!fence) {
      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (opening && !(opening[1][0] === '`' && opening[2].includes('`'))) {
        fence = { start: pos, char: opening[1][0], length: opening[1].length }
      }
    } else {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line)
      if (closing && closing[1][0] === fence.char && closing[1].length >= fence.length) {
        ranges.push([fence.start, lineEnd])
        fence = null
      }
    }
    if (newline === -1) break
    pos = newline + 1
  }
  if (fence) ranges.push([fence.start, text.length])

  // Inline code spans outside fenced code blocks.
  let i = 0
  let rangeIndex = 0
  while (i < text.length) {
    while (rangeIndex < ranges.length && i >= ranges[rangeIndex][1]) rangeIndex++
    if (rangeIndex < ranges.length && i >= ranges[rangeIndex][0] && i < ranges[rangeIndex][1]) {
      i = ranges[rangeIndex][1]
      continue
    }
    if (text[i] !== '`') {
      i++
      continue
    }
    let run = 1
    while (text[i + run] === '`') run++
    let j = i + run
    let closeAt = -1
    while (j < text.length) {
      if (text[j] === '`') {
        let closingRun = 1
        while (text[j + closingRun] === '`') closingRun++
        if (closingRun === run) {
          closeAt = j
          break
        }
        j += closingRun
        continue
      }
      j++
    }
    if (closeAt === -1) {
      i += run
    } else {
      ranges.push([i, closeAt + run])
      i = closeAt + run
    }
  }
  return ranges.sort((a, b) => a[0] - b[0])
}

function isInside(ranges, index) {
  for (const [start, end] of ranges) {
    if (index >= start && index < end) return true
    if (start > index) break
  }
  return false
}

/**
 * Parse one Markdown image token starting at `start` (`![`).
 * Supports `<destination with spaces>` and bare destinations with optional
 * title. Returns null when the token is not a complete Markdown image.
 */
function parseImageToken(text, start) {
  if (text[start] !== '!' || text[start + 1] !== '[') return null
  let i = start + 2
  let alt = ''
  let bracketDepth = 0
  for (; i < text.length; i++) {
    const c = text[i]
    if (c === '\\' && i + 1 < text.length) {
      const next = text[i + 1]
      if (PUNCTUATION_ESCAPE.test(next)) {
        alt += next
        i++
        continue
      }
      alt += c
      continue
    }
    if (c === '\n') {
      if (text[i + 1] === '\n') return null
      alt += ' '
      continue
    }
    if (c === '[') {
      bracketDepth++
      alt += c
      continue
    }
    if (c === ']') {
      if (bracketDepth > 0) {
        bracketDepth--
        alt += c
        continue
      }
      break
    }
    alt += c
    if (alt.length > 2000) return null
  }
  if (i >= text.length || text[i] !== ']' || text[i + 1] !== '(') return null
  i += 2
  while (i < text.length && /\s/.test(text[i])) i++
  if (i >= text.length) return null

  let destination = ''
  if (text[i] === '<') {
    i++
    let closed = false
    while (i < text.length) {
      const c = text[i]
      if (c === '\n' || c === '\r' || c === '<') return null
      if (c === '\\' && (text[i + 1] === '>' || text[i + 1] === '\\')) {
        destination += text[i + 1]
        i += 2
        continue
      }
      if (c === '>') {
        closed = true
        i++
        break
      }
      destination += c
      i++
    }
    if (!closed) return null
  } else {
    let parens = 0
    let started = false
    while (i < text.length) {
      const c = text[i]
      if (c === '\\' && i + 1 < text.length && /[()\\ ]/.test(text[i + 1])) {
        destination += text[i + 1]
        i += 2
        started = true
        continue
      }
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') break
      if (c === '(') {
        parens++
        destination += c
        i++
        started = true
        continue
      }
      if (c === ')') {
        if (parens === 0) break
        parens--
        destination += c
        i++
        started = true
        continue
      }
      destination += c
      i++
      started = true
    }
    if (!started || parens !== 0) return null
  }

  const whitespaceStart = i
  while (i < text.length && /\s/.test(text[i])) i++
  if (i < text.length && text[i] !== ')') {
    if (i === whitespaceStart) return null
    const opener = text[i]
    const closer = opener === '"' ? '"' : opener === "'" ? "'" : opener === '(' ? ')' : null
    if (!closer) return null
    i++
    let closedTitle = false
    while (i < text.length) {
      const c = text[i]
      if (c === '\\' && i + 1 < text.length) {
        i += 2
        continue
      }
      if (c === closer) {
        closedTitle = true
        i++
        break
      }
      if (c === '\n' && text[i + 1] === '\n') return null
      i++
    }
    if (!closedTitle) return null
    while (i < text.length && /\s/.test(text[i])) i++
    if (i >= text.length || text[i] !== ')') return null
  }
  if (i >= text.length || text[i] !== ')') return null
  return { start, end: i + 1, alt: alt.trim(), destination }
}

function imageMediaTypeFromExtension(extension) {
  switch (extension) {
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.gif': return 'image/gif'
    case '.webp': return 'image/webp'
    case '.bmp': return 'image/bmp'
    case '.avif': return 'image/avif'
    default: return 'image/png'
  }
}

/**
 * Resolve a local path or file: URL to an absolute path. Remote URLs, data
 * URLs, relative paths without a known session cwd and non-raster files are
 * intentionally left in the message as ordinary Markdown text.
 */
export function resolveLocalImageReference(rawDestination, cwd) {
  if (typeof rawDestination !== 'string') return null
  let value = rawDestination.trim()
  if (!value || value.length > 4096) return null
  if (/[\0\r\n]/.test(value)) return null

  let candidate = value
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value)
      if (url.protocol !== 'file:') return null
      candidate = fileURLToPath(url)
    } catch {
      return null
    }
  } else {
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(value)
    if (scheme) {
      const isWindowsDrive = scheme[1].length === 1 && /^[A-Za-z]:[\\/]/.test(value)
      if (!isWindowsDrive) return null
    }
  }
  if (!candidate || /[\0\r\n]/.test(candidate)) return null
  // Protocol-relative URLs such as `//host/图.png` are links, never local paths.
  if (candidate.startsWith('//')) return null

  const extension = extname(candidate).toLowerCase()
  if (!LOCAL_IMAGE_EXTENSIONS.has(extension)) return null

  let absolute
  try {
    const isWindowsAbsolute = /^[A-Za-z]:[\\/]/.test(candidate) || /^\\\\/.test(candidate)
    if (isWindowsAbsolute) {
      absolute = process.platform === 'win32' ? resolve(candidate) : winPath.normalize(candidate)
    } else if (isAbsolute(candidate)) {
      absolute = resolve(candidate)
    } else {
      if (typeof cwd !== 'string' || cwd.trim() === '') return null
      absolute = resolve(cwd, candidate)
    }
  } catch {
    return null
  }
  if (process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(absolute) && /^\\\\/.test(absolute) === false) {
    absolute = absolute.replace(/^[a-z]:/, (drive) => drive.toUpperCase())
  }
  const filename = /^[A-Za-z]:[\\/]/.test(absolute) && process.platform !== 'win32'
    ? winPath.basename(absolute)
    : basename(absolute)
  return { path: absolute, filename, extension, mediaType: imageMediaTypeFromExtension(extension) }
}

function cleanAfterRemoval(text) {
  return text
    .replace(/^[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Remove supported local Markdown images from `text` and return their opaque
 * media keys + display names. The absolute path stays on the desktop.
 */
export function extractMarkdownImages(text, cwd) {
  if (typeof text !== 'string' || text === '') return { text: typeof text === 'string' ? text : '', images: [] }
  const codeRanges = findCodeRanges(text)
  const images = []
  let output = ''
  let cursor = 0
  let search = 0
  while (search < text.length) {
    const start = text.indexOf('![', search)
    if (start === -1) break
    if (isInside(codeRanges, start) || isEscaped(text, start)) {
      search = start + 2
      continue
    }
    const token = parseImageToken(text, start)
    if (!token) {
      search = start + 2
      continue
    }
    const local = resolveLocalImageReference(token.destination, cwd)
    if (!local) {
      search = token.end
      continue
    }
    output += text.slice(cursor, start)
    images.push({
      key: markdownImageKey(local.path),
      name: token.alt || local.filename,
      path: local.path,
      mediaType: local.mediaType,
    })
    cursor = token.end
    search = token.end
  }
  if (images.length === 0) return { text, images: [] }
  output += text.slice(cursor)
  return { text: cleanAfterRemoval(output), images }
}

/** Identify supported raster image bytes; SVG/HTML/text are rejected. */
export function sniffImageMediaType(data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data ?? [])
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6) {
    const gif = bytes.subarray(0, 6).toString('ascii')
    if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif'
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii')
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
  }
  return null
}
