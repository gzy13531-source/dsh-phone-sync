import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const clientSource = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const mobileHtml = readFileSync(new URL('../mobile/index.html', import.meta.url), 'utf8')
const mobileJs = readFileSync(new URL('../mobile/app.js', import.meta.url), 'utf8')
const mobileCss = readFileSync(new URL('../mobile/style.css', import.meta.url), 'utf8')

test('desktop client loads through DSH module loader and registers both slots with cleanup', () => {
  let loaded = null
  const appended = []
  const removed = []
  function makeStyle() {
    return {
      id: '', textContent: '',
      remove() { removed.push(this) },
    }
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(definition) { loaded = definition } } },
    document: {
      getElementById() { return null },
      createElement() { return makeStyle() },
      head: { appendChild(node) { appended.push(node) } },
    },
    navigator: {},
    console, setTimeout, clearTimeout, setInterval, clearInterval,
  }
  vm.runInNewContext(clientSource, sandbox, { filename: 'client/client.js' })
  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-phone-sync')
  assert.equal(typeof loaded.factory, 'function')

  const React = {
    createElement: (...args) => args,
    useState: () => [], useEffect: () => {}, useRef: () => {}, useCallback: (fn) => fn,
  }
  const required = []
  const exported = loaded.factory((name) => {
    required.push(name)
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  assert.deepEqual(required, ['react'])
  assert.equal(exported.name, 'dsh-phone-sync')
  assert.deepEqual(Array.from(exported.inject), ['slots'])
  assert.equal(typeof exported.apply, 'function')

  const effects = []
  const injections = []
  const registrations = []
  const cleanups = []
  const ctx = {
    effect(fn, label) { effects.push({ fn, label }) },
    slots: {
      inject(name, fn) {
        injections.push(name)
        const release = fn()
        return () => { cleanups.push(name); if (typeof release === 'function') release() }
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  exported.apply(ctx)
  assert.equal(effects.length, 2)
  const cleanupStyle = effects[0].fn()
  const cleanupSlots = effects[1].fn()
  assert.equal(typeof cleanupStyle, 'function')
  assert.equal(typeof cleanupSlots, 'function')
  // Both effects have now run: style inserted once, both slots registered.
  assert.equal(appended.length, 1)
  assert.ok(appended[0].textContent.includes('.dsh-phone-panel'))
  assert.deepEqual(injections, ['sidebar.panellist', 'main'])
  assert.deepEqual(registrations.map((r) => r.options.name), ['sidebar.panellist', 'main'])
  assert.equal(registrations[0].options.id, 'phone-sync')
  assert.equal(registrations[0].options.label(), '手机同步')
  assert.equal(typeof registrations[0].component, 'function')
  assert.equal(registrations[1].options.key, 'phone-sync')
  assert.equal(registrations[1].options.label(), '手机同步')
  assert.equal(typeof registrations[1].component, 'function')
  assert.notEqual(registrations[0].component, registrations[1].component)

  // Run the returned cleanup functions.
  cleanupSlots()
  assert.deepEqual(cleanups, ['sidebar.panellist', 'main'])
  cleanupStyle()
  assert.deepEqual(removed, [appended[0]])
})

test('client panel talks only to loopback admin endpoints and exposes the required settings', () => {
  assert.ok(clientSource.includes('/api/admin/status'))
  assert.ok(clientSource.includes('/api/admin/settings'))
  assert.ok(clientSource.includes('http://127.0.0.1:'))
  assert.equal(clientSource.includes('/api/sessions'), false, 'desktop panel never calls mobile APIs')
  assert.equal(clientSource.includes('dangerouslySetInnerHTML'), false)
  assert.equal(clientSource.includes('.innerHTML'), false)
  // All text rendering goes through React children; the client does not touch Node APIs.
  assert.equal(/require\(['"]node:/.test(clientSource), false)
  assert.ok(clientSource.includes('默认 5'))
  assert.ok(clientSource.includes('保存并应用'))
})

test('mobile H5 is a passive front-end: fixed self-hosted assets and no agent/terminal/file execution', () => {
  assert.ok(mobileHtml.includes('name="viewport"'))
  assert.ok(mobileHtml.includes('src="/phone/app.js"'))
  assert.ok(mobileHtml.includes('href="/phone/style.css"'))
  assert.equal(/<script(?![^>]*\bsrc=)/i.test(mobileHtml), false, 'no inline script')
  assert.equal(/<style\b/i.test(mobileHtml), false, 'no inline style')
  assert.equal(/https?:\/\//i.test(mobileHtml), false, 'no third-party resources in HTML')
  assert.equal(/https?:\/\//i.test(mobileCss), false, 'no third-party resources in CSS')
  for (const forbidden of ['提醒', 'reminder', 'notification', 'Notification', '终端', '终端命令']) {
    assert.equal(mobileHtml.includes(forbidden), false, `HTML must not mention ${forbidden}`)
    assert.equal(mobileJs.includes(forbidden), false, `mobile JS must not mention ${forbidden}`)
  }
  // The only endpoints the phone script calls are read sessions/detail/images and post messages.
  const apiRefs = [...mobileJs.matchAll(/\/api\/[A-Za-z0-9_/:.-]+/g)].map((m) => m[0])
  assert.ok(apiRefs.length > 0)
  for (const ref of apiRefs) {
    assert.match(ref, /^\/api\/sessions/)
    assert.equal(ref.includes('admin'), false)
  }
  for (const forbidden of ['node:fs', 'node:child_process', 'eval(', 'new Function', 'exec(', 'WebSocket']) {
    assert.equal(mobileJs.includes(forbidden), false, `mobile JS must not contain ${forbidden}`)
  }
  assert.ok(mobileJs.includes("method: 'POST'"))
  assert.ok(mobileJs.includes('/messages'))
  assert.equal(mobileJs.includes('localStorage'), true)
})

test('mobile interactions sit at the bottom and accepted answers keep the question as gray context', () => {
  const messagesAt = mobileHtml.indexOf('id="messages"')
  const interactionsAt = mobileHtml.indexOf('id="interactions"')
  const composerAt = mobileHtml.indexOf('<form id="composer"')
  assert.ok(messagesAt > 0 && interactionsAt > messagesAt && composerAt > interactionsAt,
    'interaction cards render below the conversation and above the composer')

  const interactionCss = mobileCss.slice(mobileCss.indexOf('.interactions {'), mobileCss.indexOf('.interaction-card'))
  assert.ok(interactionCss.includes('border-top:'))
  assert.equal(interactionCss.includes('border-bottom:'), false)
  assert.match(mobileCss, /@keyframes interactionin \{[^}]*translateY\(20px\)/)
  assert.match(mobileCss, /\.reply-question\s*\{[^}]*font-size: 11px[^}]*color: var\(--ink-faint\)/)
  assert.ok(mobileCss.includes('.reply-stack { display: flex; flex-direction: column; align-items: flex-end;'))

  assert.ok(mobileJs.includes('createReplyMessage'))
  assert.ok(mobileJs.includes('interaction-reply'))
  assert.ok(mobileJs.includes("el.interactions"))
  assert.ok(mobileJs.includes('wasNearBottom'))
  assert.ok(mobileJs.includes('wasHidden'))
  assert.ok(mobileJs.includes('r: data.replies'))
  assert.ok(mobileJs.includes('box.scrollTop = box.scrollHeight'))
})

test('mobile timeline renders every Harness message separately and interleaves phone replies by time', () => {
  assert.ok(mobileJs.includes('function assistantMessagesOf(pair)'))
  assert.ok(mobileJs.includes('if (Array.isArray(pair.assistants)) return pair.assistants'))
  assert.ok(mobileJs.includes("timeline.push({ type: 'message', role: 'user'"))
  assert.ok(mobileJs.includes("type: 'message', role: 'assistant'"))
  assert.ok(mobileJs.includes('assistants.forEach(function (message, assistantIndex)'))
  assert.ok(mobileJs.includes("box.appendChild(createMessage(item.role, item.message))"))
  assert.ok(mobileJs.includes("timeline.push({ type: 'reply'"))
  assert.ok(mobileJs.includes('return a.order - b.order'))
  assert.equal(mobileJs.includes('createPair'), false, 'pairs must not collapse multiple Harness messages into one bubble')
  assert.equal(mobileJs.includes('last.assistant.text'), false)
})
