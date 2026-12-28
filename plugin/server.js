import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import {
  MIN_PAIRS, MAX_PAIRS, assistantMessagesOf, buildWindow, countHumans, latestSeq,
} from './history.js'
import {
  MAX_LOCAL_IMAGE_BYTES, extractMarkdownImages, sniffImageMediaType,
} from './markdown-images.js'
import { SettingsStore, validPairCount } from './settings.js'
import { ReplyStore } from './replies.js'
import { InteractionError, createInteractionsBridge } from './interactions.js'

const MOBILE_DIR = fileURLToPath(new URL('../mobile/', import.meta.url))
const MAX_BODY_BYTES = 64 * 1024
const MAX_TEXT_CHARS = 30_000
const MAX_PAGES = 24
// The packaged desktop shell renders the plugin inside Electron with this
// privileged custom-scheme origin. Browser pages cannot forge an Origin header.
const DESKTOP_APP_ORIGIN = 'dsh-app://app'
const STATIC_FILES = {
  '/phone/': ['index.html', 'text/html; charset=utf-8'],
  '/phone/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/phone/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/phone/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/phone/icon.svg': ['icon.svg', 'image/svg+xml'],
}
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
}
const MOBILE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': contentType, 'Cache-Control': 'no-store' })
  res.end(text)
}

function isLoopback(req) {
  const address = req.socket?.remoteAddress || ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function adminOriginAllowed(origin) {
  if (!origin) return false
  if (origin === DESKTOP_APP_ORIGIN) return true
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)
}

function loopbackHost(req) {
  const host = String(req.headers.host || '').toLowerCase()
  const match = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/.exec(host)
  if (!match) return false
  const hostPort = match[2] === undefined ? 80 : Number(match[2])
  return hostPort === req.socket?.localPort
}

function corsAdmin(req, res) {
  const origin = req.headers.origin
  if (origin && adminOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    res.setHeader('Access-Control-Max-Age', '600')
    // Chromium may preflight loopback access from a secure custom scheme as a
    // private/local-network request. Echo the opt-in only for trusted origins.
    if (String(req.headers['access-control-request-private-network'] || '').toLowerCase() === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true')
    }
    if (String(req.headers['access-control-request-local-network-access'] || '').toLowerCase() === 'true') {
      res.setHeader('Access-Control-Allow-Local-Network-Access', 'true')
    }
  }
}

function tokenMatches(req, expected) {
  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const given = Buffer.from(header.slice(7), 'utf8')
  const wanted = Buffer.from(expected, 'utf8')
  return given.length === wanted.length && timingSafeEqual(given, wanted)
}

async function readJson(req) {
  const contentType = String(req.headers['content-type'] || '')
  if (!contentType.toLowerCase().includes('application/json')) {
    const error = new Error('Content-Type must be application/json')
    error.statusCode = 415
    throw error
  }
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      const error = new Error('request body too large')
      error.statusCode = 413
      throw error
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    const error = new Error('invalid JSON body')
    error.statusCode = 400
    throw error
  }
}

function safeMessage(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = typeof error?.message === 'string' ? error.message : String(error ?? 'unknown error')
  return { code: code || 'prompt-failed', message: message.slice(0, 500) }
}

function promptErrorStatus(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  if (code === 'session/not-found') return 404
  if (code === 'session/agent-busy' || code === 'session/conflict' || code === 'session/model-unavailable') return 409
  if (code === 'gateway/bad-request' || code === 'session/invalid-time-zone') return 400
  return 502
}

function publicSummary(summary, settings) {
  const sessionId = summary.sessionId
  const override = settings.data.selected[sessionId]?.pairs ?? null
  return {
    sessionId,
    title: summary.title || summary.projections?.values?.title || `会话 ${String(sessionId).slice(0, 8)}`,
    cwd: summary.cwd || '',
    updatedAt: summary.updatedAt || 0,
    running: summary.running === true,
    agentAvailable: summary.agentAvailable === true,
    blank: summary.blank === true,
    selected: settings.isSelected(sessionId),
    pairOverride: override,
    effectivePairs: settings.limitFor(sessionId),
  }
}

function listedSessions(controller) {
  return controller.list({}, AbortSignal.timeout(20_000)).then((value) => {
    const items = Array.isArray(value?.items) ? value.items : []
    return items.filter((item) => item && typeof item.sessionId === 'string' && item.origin !== 'subagent')
  })
}

/**
 * Read only as many older raw events as needed to find the last `limit` human
 * prompts. Older pairs are never included in the returned window and never
 * sent to the phone.
 */
export async function loadWindow(controller, sessionId, limit) {
  const wanted = validPairCount(limit, 5)
  const chunk = Math.max(4, Math.min(50, wanted * 2 + 4))
  const bySeq = new Map()
  let beforeSeq
  let pageHasMore = true
  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
    const request = {
      address: { kind: 'session', sessionId },
      maxMessages: chunk,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
    }
    const page = await controller.events(request, AbortSignal.timeout(20_000))
    const records = Array.isArray(page?.records) ? page.records : []
    let firstSeq = Number.POSITIVE_INFINITY
    for (const record of records) {
      const event = record?.event
      if (!event || !Number.isSafeInteger(event.seq)) continue
      bySeq.set(event.seq, event)
      if (event.seq < firstSeq) firstSeq = event.seq
    }
    pageHasMore = page?.hasMore === true
    const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
    if (countHumans(events) > wanted || !pageHasMore || !Number.isFinite(firstSeq) || firstSeq <= 0) {
      const built = buildWindow(events, wanted)
      return { ...built, cursor: latestSeq(events), exhausted: !pageHasMore }
    }
    beforeSeq = firstSeq
  }
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
  const built = buildWindow(events, wanted)
  return { ...built, cursor: latestSeq(events), exhausted: false }
}

function serializeMessage(message, sessionId, cwd = '') {
  const attachmentImages = (message.images || []).map((image) => ({
    attachmentId: String(image.attachmentId),
    mediaType: image.mediaType || 'image/png',
    bytes: image.bytes || 0,
    width: image.width || 0,
    height: image.height || 0,
    ...(image.name ? { name: image.name } : {}),
    url: `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(String(image.attachmentId))}`,
  }))
  // Some Harness replies contain local images as Markdown syntax instead of an
  // attachment block. Surface those as ordinary image tiles for the phone,
  // while keeping the raw path on the desktop and serving bytes only through
  // the scoped media endpoint below.
  const markdown = extractMarkdownImages(message.text || '', cwd)
  const markdownImages = markdown.images.map((image) => ({
    name: image.name,
    mediaType: image.mediaType,
    source: 'markdown',
    url: `/api/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(image.key)}`,
  }))
  return {
    seq: message.seq,
    time: message.time,
    text: markdown.text,
    images: [...attachmentImages, ...markdownImages],
  }
}

function serializePair(pair, sessionId, cwd = '') {
  const assistants = assistantMessagesOf(pair).map((assistant) => ({
    ...serializeMessage(assistant, sessionId, cwd),
    interrupted: assistant.interrupted === true,
  }))
  return {
    id: pair.id,
    user: serializeMessage(pair.user, sessionId, cwd),
    // Compatibility alias: the latest visible assistant segment of the pair.
    assistant: assistants.length > 0 ? assistants[assistants.length - 1] : null,
    assistants,
  }
}

function messagesOfPair(pair) {
  return [pair.user, ...assistantMessagesOf(pair)]
}

function repliesInWindow(store, sessionId, window) {
  const all = store.list(sessionId)
  if (all.length === 0) return []
  let earliest = Number.POSITIVE_INFINITY
  for (const event of window.events || []) {
    const time = Number(event?.time)
    if (Number.isFinite(time) && time < earliest) earliest = time
  }
  if (!Number.isFinite(earliest) || earliest <= 0) return all
  return all.filter((reply) => reply.resolvedAt >= earliest)
}

function lanUrls(port, token) {
  const result = []
  const seen = new Set()
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses || []) {
      if (!address || address.internal) continue
      if (address.family !== 'IPv4' && address.family !== 4) continue
      if (address.address.startsWith('169.254.')) continue
      if (seen.has(address.address)) continue
      seen.add(address.address)
      result.push(`http://${address.address}:${port}/phone/?token=${encodeURIComponent(token)}`)
    }
  }
  const local = `http://127.0.0.1:${port}/phone/?token=${encodeURIComponent(token)}`
  return { local, lan: result }
}

export function createPhoneService({ controller, attachments, gateway = null, config = {}, logger = console }) {
  const settings = new SettingsStore(config)
  const replies = new ReplyStore(config)
  const interactions = createInteractionsBridge({
    gateway,
    logger,
    onResolved: (reply) => { replies.add(reply) },
  })
  let server = null
  let port = 0
  let stopped = false
  const host = typeof config.host === 'string' && config.host ? config.host : '0.0.0.0'
  const preferredPort = Number.isInteger(config.port) && config.port > 0 && config.port < 65535 ? config.port : 8787
  const portAttempts = Number.isInteger(config.portAttempts) && config.portAttempts > 0 ? Math.min(config.portAttempts, 50) : 10
  let lastError = null

  async function requireSelectedSession(sessionId) {
    if (!settings.isSelected(sessionId)) return null
    const sessions = await listedSessions(controller)
    return sessions.find((item) => item.sessionId === sessionId) || null
  }

  async function handleAdmin(req, res, pathname) {
    if (!isLoopback(req) || !loopbackHost(req) || (req.headers.origin && !adminOriginAllowed(req.headers.origin))) {
      return sendJson(res, 403, { error: 'forbidden', message: '桌面设置仅允许本机访问' })
    }
    if (req.method === 'GET' && pathname === '/api/admin/status') {
      const sessions = await listedSessions(controller)
      settings.ensureSaved()
      const urls = lanUrls(port, settings.data.token)
      return sendJson(res, 200, {
        ok: true,
        service: 'dsh-phone-sync',
        version: 1,
        port,
        urls,
        defaultPairs: settings.data.pairCount,
        limits: { min: MIN_PAIRS, max: MAX_PAIRS },
        token: settings.data.token,
        selected: settings.snapshot().selected,
        settingsRevision: settings.revision,
        sessions: sessions.map((summary) => publicSummary(summary, settings)),
      })
    }
    if ((req.method === 'PUT' || req.method === 'POST') && pathname === '/api/admin/settings') {
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, error.statusCode || 400, { error: 'bad-request', message: error.message })
      }
      let known
      try {
        known = new Set((await listedSessions(controller)).map((item) => item.sessionId))
      } catch (error) {
        return sendJson(res, 502, { error: 'sessions-unavailable', message: `读取 Harness 会话失败：${error?.message || error}` })
      }
      if (!body || typeof body !== 'object' || !body.selected || typeof body.selected !== 'object') {
        return sendJson(res, 400, { error: 'bad-request', message: '设置格式不正确' })
      }
      for (const sessionId of Object.keys(body.selected)) {
        if (!known.has(sessionId)) {
          return sendJson(res, 400, { error: 'unknown-session', message: `会话不存在或已不可用：${sessionId}` })
        }
      }
      try {
        settings.update(body)
      } catch (error) {
        return sendJson(res, 400, { error: 'bad-request', message: error.message })
      }
      return sendJson(res, 200, { ok: true, defaultPairs: settings.data.pairCount, selected: settings.snapshot().selected, settingsRevision: settings.revision })
    }
    return sendJson(res, 404, { error: 'not-found' })
  }

  async function handlePhoneApi(req, res, pathname, url) {
    if (!tokenMatches(req, settings.data.token)) {
      return sendJson(res, 401, { error: 'unauthorized', message: '访问令牌缺失或已失效，请使用桌面插件显示的新地址' })
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      const sessions = await listedSessions(controller)
      const visible = []
      for (const summary of sessions) {
        if (!settings.isSelected(summary.sessionId)) continue
        const row = publicSummary(summary, settings)
        visible.push({
          sessionId: row.sessionId,
          title: row.title,
          cwd: row.cwd,
          updatedAt: row.updatedAt,
          running: row.running,
          pairsLimit: row.effectivePairs,
          pendingInteractions: interactions.count(summary.sessionId),
        })
      }
      return sendJson(res, 200, { defaultPairs: settings.data.pairCount, sessions: visible })
    }

    const match = /^\/api\/sessions\/([^/]+)(?:\/(attachments|messages|media|interactions)(?:\/([^/]+))?)?$/.exec(pathname)
    if (!match) return sendJson(res, 404, { error: 'not-found' })
    let sessionId
    let itemId
    try {
      sessionId = decodeURIComponent(match[1])
      itemId = match[3] !== undefined ? decodeURIComponent(match[3]) : undefined
    } catch {
      return sendJson(res, 400, { error: 'bad-request', message: 'invalid path encoding' })
    }
    if (!settings.isSelected(sessionId)) {
      return sendJson(res, 404, { error: 'session-not-shared', message: '该会话未在桌面端共享' })
    }

    if (req.method === 'GET' && !match[2]) {
      const summary = await requireSelectedSession(sessionId)
      if (!summary) return sendJson(res, 404, { error: 'session-not-found', message: '会话不存在或已结束' })
      const limit = settings.limitFor(sessionId)
      const window = await loadWindow(controller, sessionId, limit)
      const title = summary.title || summary.projections?.values?.title
        || (window.pairs.find((pair) => pair.user.text)?.user.text.slice(0, 30) ?? '')
        || `会话 ${String(sessionId).slice(0, 8)}`
      return sendJson(res, 200, {
        session: {
          sessionId,
          title,
          cwd: summary.cwd || '',
          updatedAt: summary.updatedAt || 0,
          running: summary.running === true,
        },
        pairs: window.pairs.map((pair) => serializePair(pair, sessionId, summary.cwd || '')),
        hasMore: window.hasMore,
        pairsLimit: limit,
        defaultPairs: settings.data.pairCount,
        cursor: window.cursor,
        interactions: interactions.list(sessionId),
        replies: repliesInWindow(replies, sessionId, window),
        generatedAt: Date.now(),
      })
    }

    if (req.method === 'POST' && match[2] === 'interactions' && itemId !== undefined) {
      const summary = await requireSelectedSession(sessionId)
      if (!summary) return sendJson(res, 404, { error: 'session-not-found', message: '会话不存在或已结束' })
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, error.statusCode || 400, { error: 'bad-request', message: error.message })
      }
      try {
        const result = await interactions.respond(sessionId, itemId, body)
        return sendJson(res, 200, result)
      } catch (error) {
        if (error instanceof InteractionError) {
          return sendJson(res, error.statusCode || 400, { error: error.code, message: error.message })
        }
        logger?.warn?.(`[dsh-phone-sync] interaction failed: ${error?.message || error}`)
        return sendJson(res, 502, { error: 'interaction-failed', message: '桌面端处理审批或提问失败，请重试' })
      }
    }

    if (req.method === 'GET' && match[2] === 'attachments' && itemId !== undefined) {
      const summary = await requireSelectedSession(sessionId)
      if (!summary) return sendJson(res, 404, { error: 'session-not-found', message: '会话不存在或已结束' })
      const limit = settings.limitFor(sessionId)
      const window = await loadWindow(controller, sessionId, limit)
      let ref = null
      for (const pair of window.pairs) {
        for (const message of messagesOfPair(pair)) {
          if (!message) continue
          const found = (message.images || []).find((image) => String(image.attachmentId) === itemId)
          if (found) { ref = found; break }
        }
        if (ref) break
      }
      if (!ref) return sendJson(res, 404, { error: 'attachment-not-shared', message: '图片不在当前展示的对话范围内' })
      if (!attachments || typeof attachments.readImage !== 'function') {
        return sendJson(res, 503, { error: 'attachments-unavailable', message: '桌面端图片读取服务不可用' })
      }
      try {
        const stored = await attachments.readImage(ref, AbortSignal.timeout(15_000))
        const data = Buffer.from(stored?.data ?? [])
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': ref.mediaType || stored?.ref?.mediaType || 'application/octet-stream',
          'Content-Length': data.length,
          'Cache-Control': 'private, max-age=60',
          'Content-Disposition': 'inline',
        })
        return res.end(data)
      } catch (error) {
        logger?.warn?.(`[dsh-phone-sync] attachment read failed: ${error?.message || error}`)
        return sendJson(res, 502, { error: 'attachment-unreadable', message: '桌面端无法读取这张图片' })
      }
    }

    if (req.method === 'GET' && match[2] === 'media' && itemId !== undefined) {
      const summary = await requireSelectedSession(sessionId)
      if (!summary) return sendJson(res, 404, { error: 'session-not-found', message: '会话不存在或已结束' })
      const limit = settings.limitFor(sessionId)
      const window = await loadWindow(controller, sessionId, limit)
      let ref = null
      // A media key is honoured only when it is produced by a local Markdown
      // image inside the currently shared pairs. The client never sends a path.
      for (const pair of window.pairs) {
        for (const message of messagesOfPair(pair)) {
          if (!message) continue
          const found = extractMarkdownImages(message.text || '', summary.cwd || '')
            .images.find((image) => image.key === itemId)
          if (found) { ref = found; break }
        }
        if (ref) break
      }
      if (!ref) return sendJson(res, 404, { error: 'media-not-shared', message: '图片不在当前展示的对话范围内' })
      let info
      try {
        info = await stat(ref.path)
      } catch {
        return sendJson(res, 404, { error: 'media-not-found', message: '引用的图片文件不存在' })
      }
      if (!info.isFile()) return sendJson(res, 404, { error: 'media-not-found', message: '引用的图片文件不存在' })
      if (info.size <= 0) return sendJson(res, 404, { error: 'media-not-found', message: '引用的图片文件为空' })
      if (info.size > MAX_LOCAL_IMAGE_BYTES) {
        return sendJson(res, 413, { error: 'media-too-large', message: '图片文件过大，手机端暂不加载' })
      }
      let data
      try {
        data = await readFile(ref.path)
      } catch (error) {
        logger?.warn?.(`[dsh-phone-sync] media read failed: ${error?.message || error}`)
        return sendJson(res, 404, { error: 'media-unreadable', message: '桌面端无法读取这张图片' })
      }
      if (data.length > MAX_LOCAL_IMAGE_BYTES) {
        return sendJson(res, 413, { error: 'media-too-large', message: '图片文件过大，手机端暂不加载' })
      }
      const mediaType = sniffImageMediaType(data)
      if (!mediaType) return sendJson(res, 404, { error: 'not-an-image', message: '引用的文件不是支持的图片格式' })
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': mediaType,
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
        'Content-Disposition': 'inline',
      })
      return res.end(data)
    }

    if (req.method === 'POST' && match[2] === 'messages') {
      const summary = await requireSelectedSession(sessionId)
      if (!summary) return sendJson(res, 404, { error: 'session-not-found', message: '会话不存在或已结束' })
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, error.statusCode || 400, { error: 'bad-request', message: error.message })
      }
      if (!body || typeof body.text !== 'string' || body.text.trim() === '') {
        return sendJson(res, 400, { error: 'empty-message', message: '回复内容不能为空' })
      }
      if (body.text.length > MAX_TEXT_CHARS) {
        return sendJson(res, 413, { error: 'message-too-long', message: `回复内容过长（最多 ${MAX_TEXT_CHARS} 个字符）` })
      }
      const rawClientId = typeof body.clientRequestId === 'string' ? body.clientRequestId : ''
      const safeClientId = /^[A-Za-z0-9_-]{8,80}$/.test(rawClientId) ? rawClientId : randomUUID()
      const requestId = `phone-${safeClientId}`
      const clientTimeZone = 'Asia/Shanghai'
      try {
        const result = await controller.prompt({
          requestId,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: body.text }],
          clientTimeZone,
        }, AbortSignal.timeout(30_000))
        if (result?.accepted !== true) {
          return sendJson(res, 502, { error: 'prompt-not-accepted', message: '桌面端没有确认接收这条回复' })
        }
      } catch (error) {
        logger?.warn?.(`[dsh-phone-sync] prompt failed: ${error?.message || error}`)
        return sendJson(res, promptErrorStatus(error), { error: safeMessage(error).code, message: safeMessage(error).message })
      }
      return sendJson(res, 202, { accepted: true, sessionId, requestId })
    }

    return sendJson(res, 405, { error: 'method-not-allowed' })
  }

  async function handleRequest(req, res) {
    let url
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      return sendText(res, 400, 'bad request')
    }
    const pathname = url.pathname
    if (pathname.startsWith('/api/admin/')) {
      if (!isLoopback(req) || !loopbackHost(req)) {
        return sendJson(res, 403, { error: 'forbidden', message: '桌面设置仅允许本机访问' })
      }
      corsAdmin(req, res)
      if (req.method === 'OPTIONS') {
        if (req.headers.origin && !adminOriginAllowed(req.headers.origin)) return sendJson(res, 403, { error: 'forbidden' })
        res.writeHead(204, { 'Access-Control-Max-Age': '600' })
        return res.end()
      }
      try {
        return await handleAdmin(req, res, pathname)
      } catch (error) {
        logger?.warn?.(`[dsh-phone-sync] admin error: ${error?.message || error}`)
        return sendJson(res, 502, { error: 'admin-failed', message: error?.message || String(error) })
      }
    }

    if (pathname === '/' || pathname === '/phone') {
      const location = `/phone/${url.search || ''}`
      res.writeHead(302, { Location: location, ...SECURITY_HEADERS })
      return res.end()
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const asset = STATIC_FILES[pathname]
      if (asset) {
        try {
          const body = readFileSync(join(MOBILE_DIR, asset[0]))
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': asset[1],
            'Content-Length': body.length,
            'Cache-Control': 'no-cache',
            ...(asset[1].startsWith('text/html') ? { 'Content-Security-Policy': MOBILE_CSP } : {}),
          })
          return res.end(req.method === 'HEAD' ? undefined : body)
        } catch {
          return sendText(res, 404, 'not found')
        }
      }
    }
    if (pathname.startsWith('/api/')) {
      try {
        return await handlePhoneApi(req, res, pathname, url)
      } catch (error) {
        logger?.warn?.(`[dsh-phone-sync] api error: ${error?.message || error}`)
        return sendJson(res, 502, { error: 'api-failed', message: error?.message || String(error) })
      }
    }
    return sendText(res, 404, 'not found')
  }

  function listenOn(candidatePort) {
    return new Promise((resolve, reject) => {
      const next = createServer((req, res) => {
        Promise.resolve(handleRequest(req, res)).catch((error) => {
          logger?.warn?.(`[dsh-phone-sync] request error: ${error?.message || error}`)
          if (!res.headersSent) sendJson(res, 500, { error: 'internal' })
          else res.end()
        })
      })
      next.once('error', reject)
      next.listen(candidatePort, host, () => {
        next.removeListener('error', reject)
        resolve(next)
      })
    })
  }

  async function start() {
    stopped = false
    if (server) return port
    settings.ensureSaved()
    if (gateway) interactions.start()
    let lastErrorLocal = null
    for (let i = 0; i < portAttempts; i++) {
      const candidate = preferredPort + i
      if (candidate > 65535) break
      try {
        const next = await listenOn(candidate)
        if (stopped) {
          next.close()
          return 0
        }
        server = next
        port = candidate
        logger?.info?.(`[dsh-phone-sync] mobile H5 listening at http://127.0.0.1:${port}/phone/`)
        return port
      } catch (error) {
        lastErrorLocal = error
        if (error?.code !== 'EADDRINUSE' && error?.code !== 'EACCES') break
      }
    }
    lastError = lastErrorLocal || new Error('no available port')
    await interactions.stop()
    throw lastError
  }

  async function stop() {
    stopped = true
    await interactions.stop()
    const current = server
    server = null
    port = 0
    if (!current) return
    await new Promise((resolve) => {
      try { current.closeAllConnections?.() } catch {}
      current.close(() => resolve())
      setTimeout(resolve, 1000).unref?.()
    })
  }

  return {
    settings,
    interactions,
    replies,
    start,
    stop,
    get port() { return port },
    get running() { return server !== null },
    get lastError() { return lastError },
    urls() { return lanUrls(port, settings.data.token) },
  }
}
