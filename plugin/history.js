/**
 * Pure history shaping for dsh-phone-sync.
 *
 * A "pair" is one human user message plus every visible assistant message
 * produced before the next human message. Each assistant message stays its
 * own segment (so a progress update and a final answer are not merged).
 * Tool calls, reasoning, context injections and file blocks never leave the
 * desktop through this module.
 */

export const MAX_PAIRS = 50
export const MIN_PAIRS = 1

/** True for append-origin surface events (the durable human transcript). */
export function isAppendEvent(event) {
  return event?.surfaceOp === 'append'
}

/** A human prompt: role user, user source, not a synthetic context snapshot. */
export function isHumanEvent(event) {
  if (!isAppendEvent(event) || event?.type !== 'user/message') return false
  const source = event.data?.source
  if (source?.kind !== 'user') return false
  // Real human prompts carry no context form; injected context (notices,
  // snapshots, catalogs, relays, ...) is not part of the visible transcript.
  if (typeof source?.form === 'string' && source.form.length > 0) return false
  return true
}

function visibleContent(content) {
  let text = ''
  const images = []
  if (!Array.isArray(content)) return { text, images }
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      if (text !== '') text += '\n'
      text += block.text
    } else if (block.type === 'image' && block.attachment && typeof block.attachment.attachmentId === 'string') {
      images.push(block.attachment)
    }
  }
  return { text: text.trim(), images }
}

export function extractMessages(events) {
  const messages = []
  for (const event of events) {
    if (!event || !isAppendEvent(event)) continue
    if (isHumanEvent(event)) {
      const visible = visibleContent(event.data.content)
      if (visible.text === '' && visible.images.length === 0) continue
      messages.push({
        id: `u-${event.seq}`,
        user: { seq: event.seq, time: Number(event.time) || 0, ...visible },
        assistant: null,
        assistants: [],
      })
      continue
    }
    if (event.type !== 'assistant/message' || !event.data?.message || event.data.message.role !== 'assistant') continue
    const visible = visibleContent(event.data.message.content)
    if (visible.text === '' && visible.images.length === 0) continue
    const last = messages[messages.length - 1]
    if (!last) continue
    const assistant = {
      seq: event.seq,
      time: Number(event.time) || 0,
      ...visible,
      interrupted: event.data.interrupted === true,
    }
    if (!Array.isArray(last.assistants)) last.assistants = []
    last.assistants.push(assistant)
    // `assistant` is kept as a compatibility alias for the latest segment.
    last.assistant = assistant
  }
  return messages
}

/** All visible assistant segments of a pair, including data shaped by older versions. */
export function assistantMessagesOf(pair) {
  if (!pair) return []
  if (Array.isArray(pair.assistants)) return pair.assistants
  return pair.assistant ? [pair.assistant] : []
}

/**
 * Cut a chronologically sorted event list down to its last `limit` human
 * prompts (and everything after them). Earlier pairs are dropped before any
 * message is sent to the phone.
 */
export function selectWindow(events, limit) {
  const sorted = events.slice().sort((a, b) => a.seq - b.seq)
  const humans = []
  for (let i = 0; i < sorted.length; i++) {
    if (isHumanEvent(sorted[i])) humans.push(i)
  }
  if (humans.length > limit) {
    return { events: sorted.slice(humans[humans.length - limit]), hasMore: true }
  }
  return { events: sorted, hasMore: false }
}

export function buildWindow(events, limit) {
  const selected = selectWindow(events, limit)
  return { pairs: extractMessages(selected.events), hasMore: selected.hasMore, events: selected.events }
}

export function countHumans(events) {
  let count = 0
  for (const event of events) if (isHumanEvent(event)) count++
  return count
}

export function latestSeq(events) {
  let max = 0
  for (const event of events) if (event?.seq > max) max = event.seq
  return max
}

export function titleFromSummary(summary, sessionId) {
  const title = summary?.projections?.values?.title ?? summary?.title
  if (typeof title === 'string' && title.trim() !== '') return title.trim()
  return sessionId ? `会话 ${String(sessionId).slice(0, 8)}` : '会话'
}
