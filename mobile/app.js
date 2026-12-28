(function () {
  'use strict'

  var TOKEN_KEY = 'dsh-phone-sync-token'
  var $ = function (id) { return document.getElementById(id) }

  var state = {
    token: null,
    sessions: [],
    selectedId: null,
    detail: null,
    detailSig: '',
    detailSeq: 0,
    sending: false,
    pending: null,
    pollTimer: null,
    pollInFlight: false,
    imageCache: new Map(),
    lastRefreshAt: 0,
    toastTimer: null,
    interactionsSig: '',
    interactionState: {},
  }

  var el = {}
  function cacheElements() {
    ;['auth-screen', 'auth-form', 'token-input', 'auth-error', 'main-screen', 'session-strip', 'session-chips',
      'selection-empty', 'chat', 'chat-header', 'chat-title', 'running-badge', 'chat-sub', 'messages', 'chat-error',
      'composer', 'composer-error', 'message-input', 'send-btn', 'send-label', 'refresh-btn', 'connection-label',
      'status-dot', 'status-text', 'interactions', 'lightbox', 'lightbox-close', 'lightbox-img', 'toast']
      .forEach(function (id) { el[id.replace(/-([a-z])/g, function (_, c) { return c.toUpperCase() })] = $(id) })
  }

  function AuthError() { this.name = 'AuthError'; this.message = 'unauthorized' }
  AuthError.prototype = Object.create(Error.prototype)

  function loadStoredToken() {
    try { return localStorage.getItem(TOKEN_KEY) || '' } catch (_) { return '' }
  }
  function storeToken(token) {
    try { if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY) } catch (_) {}
  }

  function readUrlToken() {
    var url = new URL(location.href)
    var token = url.searchParams.get('token')
    if (!token && url.hash) {
      var hash = url.hash.replace(/^#/, '')
      var params = new URLSearchParams(hash.indexOf('=') >= 0 ? hash : 'token=' + hash)
      token = params.get('token')
    }
    if (token) {
      url.searchParams.delete('token')
      url.hash = ''
      try { history.replaceState(null, '', url.pathname + url.search) } catch (_) {}
      return token.trim()
    }
    return loadStoredToken()
  }

  async function authFetch(path, options) {
    var opts = Object.assign({}, options || {})
    var headers = new Headers(opts.headers || {})
    headers.set('Authorization', 'Bearer ' + (state.token || ''))
    opts.headers = headers
    var response
    try {
      response = await fetch(path, opts)
    } catch (_) {
      var network = new Error('网络连接失败，请确认手机与桌面端在同一局域网，并且桌面插件正在运行')
      network.network = true
      throw network
    }
    if (response.status === 401) {
      throw new AuthError()
    }
    return response
  }

  async function readError(response) {
    var data = null
    try { data = await response.json() } catch (_) {}
    var message = data && typeof data.message === 'string' && data.message ? data.message : ('请求失败（' + response.status + '）')
    var error = new Error(message)
    error.status = response.status
    error.code = data && data.error
    return error
  }

  function setConnectivity(online, text) {
    el.statusDot.className = 'status-dot ' + (online ? 'online' : 'offline')
    el.statusText.textContent = text || (online ? '已连接桌面 Harness' : '连接中断，正在重试…')
  }

  function showAuth(message) {
    state.token = null
    state.detail = null
    state.selectedId = null
    state.interactionsSig = ''
    state.interactionState = {}
    if (el.interactions) {
      el.interactions.replaceChildren()
      el.interactions.classList.add('hidden')
    }
    storeToken('')
    stopPolling()
    el.mainScreen.classList.add('hidden')
    el.authScreen.classList.remove('hidden')
    el.authError.textContent = message || ''
    el.authError.classList.toggle('hidden', !message)
    setConnectivity(false, '未连接桌面端')
  }

  function enterApp() {
    el.authScreen.classList.add('hidden')
    el.mainScreen.classList.remove('hidden')
    setConnectivity(true, '正在同步…')
    startPolling()
    pollNow()
  }

  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer)
    state.pollTimer = null
  }
  function startPolling() {
    stopPolling()
    state.pollTimer = setInterval(function () {
      if (!document.hidden) pollNow()
    }, 3000)
  }

  async function pollNow() {
    if (state.pollInFlight) return
    state.pollInFlight = true
    try {
      await loadSessions()
    } catch (error) {
      handleLoadError(error)
    } finally {
      state.pollInFlight = false
    }
  }

  function handleLoadError(error) {
    if (error instanceof AuthError) {
      showAuth('访问令牌已失效，请重新粘贴桌面插件中显示的令牌。')
      return
    }
    if (error && error.network) {
      setConnectivity(false, '连接中断，正在重试…')
      el.chatError.textContent = error.message
      el.chatError.classList.remove('hidden')
      return
    }
    if (error && error.status === 404) return
    setConnectivity(false, '同步失败，正在重试…')
    el.chatError.textContent = error && error.message ? error.message : '加载失败'
    el.chatError.classList.remove('hidden')
  }

  async function loadSessions() {
    var response = await authFetch('/api/sessions')
    if (!response.ok) throw await readError(response)
    var data = await response.json()
    var sessions = Array.isArray(data.sessions) ? data.sessions.filter(function (item) {
      return item && typeof item.sessionId === 'string'
    }) : []
    state.sessions = sessions
    state.lastRefreshAt = Date.now()
    setConnectivity(true, '已连接桌面 Harness')
    if (!sessions.some(function (item) { return item.sessionId === state.selectedId })) {
      state.selectedId = sessions.length ? sessions[0].sessionId : null
      state.detail = null
      state.detailSig = ''
      state.detailSeq++
    }
    renderSessionChips()
    if (!state.selectedId) {
      el.selectionEmpty.classList.remove('hidden')
      el.sessionStrip.classList.add('hidden')
      el.chat.classList.add('hidden')
      el.composer.classList.add('hidden')
      el.interactions.classList.add('hidden')
      return
    }
    el.selectionEmpty.classList.add('hidden')
    el.sessionStrip.classList.remove('hidden')
    el.chat.classList.remove('hidden')
    el.composer.classList.remove('hidden')
    await loadDetail()
  }

  function renderSessionChips() {
    var chips = el.sessionChips
    chips.replaceChildren()
    state.sessions.forEach(function (session) {
      var button = document.createElement('button')
      button.type = 'button'
      button.className = 'chip'
      button.setAttribute('aria-current', session.sessionId === state.selectedId ? 'true' : 'false')
      button.title = session.title || '会话'
      var dot = document.createElement('span')
      dot.className = 'chip-dot' + (session.running ? ' running' : '')
      var label = document.createElement('span')
      label.className = 'chip-title'
      label.textContent = session.title || ('会话 ' + session.sessionId.slice(0, 8))
      button.appendChild(dot)
      button.appendChild(label)
      if (session.pendingInteractions > 0) {
        var pendingBadge = document.createElement('span')
        pendingBadge.className = 'chip-pending'
        pendingBadge.textContent = String(session.pendingInteractions)
        pendingBadge.setAttribute('aria-label', '有 ' + session.pendingInteractions + ' 条待处理')
        button.appendChild(pendingBadge)
      }
      button.addEventListener('click', function () {
        if (state.selectedId === session.sessionId) {
          refreshManually()
          return
        }
        state.selectedId = session.sessionId
        state.detail = null
        state.detailSig = ''
        state.interactionsSig = ''
        state.interactionState = {}
        state.detailSeq++
        clearComposerError()
        hideChatError()
        renderSessionChips()
        el.interactions.replaceChildren()
        el.interactions.classList.add('hidden')
        el.messages.replaceChildren()
        el.chatTitle.textContent = session.title || '会话'
        el.chatSub.textContent = '正在加载最近对话…'
        el.runningBadge.classList.toggle('hidden', !session.running)
        window.requestAnimationFrame(function () { el.sessionStrip.scrollLeft = 0 })
        loadDetail({ initial: true }, true).catch(handleLoadError)
      })
      chips.appendChild(button)
    })
  }

  async function loadDetail(options, force) {
    var opts = options || {}
    var sessionId = state.selectedId
    if (!sessionId) return
    var seq = ++state.detailSeq
    var response
    try {
      response = await authFetch('/api/sessions/' + encodeURIComponent(sessionId))
    } catch (error) {
      if (error instanceof AuthError) throw error
      if (seq !== state.detailSeq) return
      if (error.network) { handleLoadError(error); return }
      throw error
    }
    if (seq !== state.detailSeq || state.selectedId !== sessionId) return
    if (!response.ok) {
      var requestError = await readError(response)
      if (requestError.status === 404) {
        el.chatSub.textContent = '这个会话当前不可用'
        el.chatError.textContent = requestError.message || '会话不存在或未共享'
        el.chatError.classList.remove('hidden')
        return
      }
      throw requestError
    }
    var data = await response.json()
    if(seq !== state.detailSeq || state.selectedId !== sessionId) return
    var signature = JSON.stringify({ s: data.session, p: data.pairs, m: data.hasMore, l: data.pairsLimit, r: data.replies })
    var interactionSig = JSON.stringify(Array.isArray(data.interactions) ? data.interactions : [])
    var initial = state.detail === null || opts.initial === true
    var chatChanged = signature !== state.detailSig || force
    state.detail = data
    if (chatChanged) {
      state.detailSig = signature
      renderChat({ initial: initial })
    } else {
      hideChatError()
      setConnectivity(true, '已连接桌面 Harness')
    }
    if (chatChanged || force || interactionSig !== state.interactionsSig) {
      state.interactionsSig = interactionSig
      renderInteractions(Array.isArray(data.interactions) ? data.interactions : [])
    }
  }

  function hideChatError() {
    el.chatError.classList.add('hidden')
  }

  function formatTime(ms) {
    if (!ms) return ''
    var date = new Date(ms)
    if (Number.isNaN(date.getTime())) return ''
    var now = new Date()
    var sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
    var time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    if (sameDay) return time
    return (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + time
  }

  function renderChat(options) {
    var detail = state.detail
    if (!detail) return
    var opts = options || {}
    var session = detail.session
    var pairs = Array.isArray(detail.pairs) ? detail.pairs : []
    var replies = Array.isArray(detail.replies) ? detail.replies.slice() : []
    el.chatTitle.textContent = session.title || '会话'
    el.chatTitle.title = session.title || ''
    el.runningBadge.classList.toggle('hidden', !session.running)
    var subParts = []
    if (session.cwd) subParts.push(session.cwd)
    subParts.push('显示最近 ' + detail.pairsLimit + ' 对对话')
    el.chatSub.textContent = subParts.join(' · ')
    el.chatSub.title = session.cwd || ''

    var box = el.messages
    var wasNearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140
    var previousHeight = box.scrollHeight
    box.replaceChildren()
    var timeline = []
    pairs.forEach(function (pair, index) {
      if (!pair) return
      var baseOrder = index * 1000
      var userTime = pair.user && Number(pair.user.time) ? Number(pair.user.time) : 0
      var assistants = assistantMessagesOf(pair)
      if (pair.user) {
        timeline.push({ type: 'message', role: 'user', order: baseOrder, time: userTime, message: pair.user })
      }
      if (assistants.length === 0) {
        // Pending placeholder belongs to the user's turn; newer phone replies
        // to that turn still sort after it by their own timestamps.
        timeline.push({ type: 'pending', order: baseOrder + 999, time: userTime })
      } else {
        // Every visible Harness message is its own bubble, even when approvals
        // or phone replies happened between two assistant updates.
        assistants.forEach(function (message, assistantIndex) {
          var assistantTime = Number(message && message.time) || 0
          timeline.push({
            type: 'message', role: 'assistant', order: baseOrder + assistantIndex + 1,
            time: assistantTime, message: message,
          })
        })
      }
    })
    replies.sort(function (a, b) {
      return (Number(a && a.resolvedAt) || 0) - (Number(b && b.resolvedAt) || 0)
    })
    replies.forEach(function (reply, index) {
      timeline.push({ type: 'reply', order: pairs.length * 1000 + index + 1, time: Number(reply && reply.resolvedAt) || 0, reply: reply })
    })
    timeline.sort(function (a, b) {
      if (a.time !== b.time) return a.time - b.time
      return a.order - b.order
    })
    if (timeline.length === 0) {
      var empty = document.createElement('p')
      empty.className = 'messages-empty'
      empty.textContent = '这个会话最近还没有可显示的对话。\n发送一条消息给桌面端 Harness 开始吧。'
      box.appendChild(empty)
    } else {
      timeline.forEach(function (item) {
        if (item.type === 'message') box.appendChild(createMessage(item.role, item.message))
        else if (item.type === 'pending') box.appendChild(createPendingAssistant())
        else box.appendChild(createReplyMessage(item.reply))
      })
    }
    var note = document.createElement('p')
    note.className = 'history-note'
    if (detail.hasMore) {
      note.textContent = '仅显示最近 ' + pairs.length + ' 对对话 · 更早内容暂未加载，可在桌面插件中调大显示条数'
    } else if (pairs.length > 0) {
      note.textContent = '已显示这个会话的全部 ' + pairs.length + ' 对对话'
    } else {
      note.classList.add('hidden')
    }
    box.appendChild(note)
    hideChatError()
    setConnectivity(true, '已连接桌面 Harness')
    var shouldBottom = opts.initial === true || wasNearBottom
    window.requestAnimationFrame(function () {
      if (shouldBottom) {
        box.scrollTop = box.scrollHeight
      } else if (box.scrollHeight !== previousHeight) {
        box.scrollTop = Math.min(box.scrollTop, box.scrollHeight - box.clientHeight)
      }
    })
  }

  function makeEl(tag, className, text) {
    var node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = text
    return node
  }

  function currentInteractions() {
    return state.detail && Array.isArray(state.detail.interactions) ? state.detail.interactions : []
  }

  function interactionUi(entryId) {
    if (!state.interactionState[entryId]) {
      state.interactionState[entryId] = { submitting: false, error: '', questions: {} }
    }
    return state.interactionState[entryId]
  }

  function questionUi(ui, qid) {
    if (!ui.questions[qid]) ui.questions[qid] = { selected: [], custom: '' }
    return ui.questions[qid]
  }

  function syncChoiceButtons(wrap, qKey, selected) {
    var buttons = wrap.querySelectorAll('button.choice-btn')
    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i]
      if (btn.dataset.choiceQuestion !== qKey) continue
      btn.setAttribute('aria-pressed', selected.indexOf(btn.dataset.label) >= 0 ? 'true' : 'false')
    }
  }

  function approvalChoiceLabel(intent, label) {
    if (label === intent.approve) return intent.display && intent.display.approve ? intent.display.approve : '允许'
    if (label === intent.reject) return '拒绝'
    if (intent.remember && label === intent.remember.approve) return '始终允许'
    if (intent.remember && label === intent.remember.reject) return '始终拒绝'
    return label
  }

  function createQuestionBlock(entry, question, ui, card) {
    var qWrap = makeEl('div', 'interaction-question')
    var qKey = entry.id + '|' + question.id
    var qs = questionUi(ui, question.id)
    var intent = question.intent || null
    var isApprovalIntent = intent && intent.kind === 'approval'
    var isPlanReview = intent && intent.kind === 'plan-review'
    var options = Array.isArray(question.options) ? question.options : []
    var textareaNode = null

    if (isApprovalIntent) {
      var authTitle = intent.display && intent.display.question ? intent.display.question : (question.header ? question.header + '：' : '') + question.question
      if (authTitle) qWrap.appendChild(makeEl('h4', 'interaction-q-title', authTitle))
      if (intent.subject && intent.subject.name) qWrap.appendChild(makeEl('p', 'interaction-subject', '对象：' + intent.subject.name))
      var authDetail = intent.display && intent.display.detail ? intent.display.detail : question.detail
      if (authDetail) qWrap.appendChild(makeEl('div', 'interaction-detail', authDetail))
    } else {
      if (question.header) qWrap.appendChild(makeEl('p', 'interaction-kicker', question.header))
      if (question.question) qWrap.appendChild(makeEl('h4', 'interaction-q-title', question.question))
      if (question.detail) qWrap.appendChild(makeEl('div', 'interaction-detail', question.detail))
    }

    if (options.length > 0) {
      var choices = makeEl('div', 'choice-list' + (question.multiSelect ? ' multi' : ''))
      var hint = isPlanReview
        ? '可选择批准计划，或选择其他选项并在下方填写修改意见。'
        : (question.multiSelect ? '可多选。' : '请选择一个选项。')
      if (isApprovalIntent) hint = intent.remember ? '选择本次授权方式；需要记住时可选择始终允许或始终拒绝。' : '请选择允许或拒绝。'
      choices.appendChild(makeEl('p', 'choice-hint', hint))
      options.forEach(function (option) {
        var btn = makeEl('button', 'choice-btn')
        btn.type = 'button'
        btn.dataset.choiceQuestion = qKey
        btn.dataset.label = option.label
        btn.setAttribute('aria-pressed', qs.selected.indexOf(option.label) >= 0 ? 'true' : 'false')
        var label = isApprovalIntent ? approvalChoiceLabel(intent, option.label) : option.label
        btn.appendChild(makeEl('span', 'choice-label', label))
        if (option.description) btn.appendChild(makeEl('span', 'choice-desc', option.description))
        if (intent && intent.remember) {
          if (option.label === intent.remember.approve) btn.classList.add('remember')
          if (option.label === intent.remember.reject) btn.classList.add('remember', 'reject')
        }
        if (intent && (option.label === intent.reject || (intent.remember && option.label === intent.remember.reject))) btn.classList.add('reject')
        btn.addEventListener('click', function () {
          if (isPlanReview) {
            if (option.label === intent.approve) {
              qs.selected = [option.label]
              qs.custom = ''
              if (textareaNode) textareaNode.value = ''
            } else {
              qs.selected = [option.label]
            }
          } else if (question.multiSelect) {
            var at = qs.selected.indexOf(option.label)
            if (at >= 0) qs.selected.splice(at, 1)
            else qs.selected.push(option.label)
          } else {
            qs.selected = [option.label]
            if (!isApprovalIntent) {
              qs.custom = ''
              if (textareaNode) textareaNode.value = ''
            }
          }
          syncChoiceButtons(qWrap, qKey, qs.selected)
        })
        choices.appendChild(btn)
      })
      qWrap.appendChild(choices)
    }

    if (!isApprovalIntent) {
      var placeholder = '输入你的回答…'
      if (isPlanReview) placeholder = '需要修改计划时填写修改意见；选择批准计划时无需填写。'
      else if (question.multiSelect) placeholder = '补充说明（可选）'
      else if (options.length > 0) placeholder = '其他回答（可选；填写后会替换上面的选项）'
      textareaNode = makeEl('textarea', 'interaction-input')
      textareaNode.rows = isPlanReview || options.length === 0 ? 3 : 2
      textareaNode.maxLength = 8000
      textareaNode.placeholder = placeholder
      textareaNode.setAttribute('aria-label', question.question || '回答')
      textareaNode.dataset.focusKey = qKey + '|custom'
      textareaNode.value = qs.custom
      textareaNode.addEventListener('input', function () {
        qs.custom = textareaNode.value
        if (!question.multiSelect && textareaNode.value) {
          qs.selected = []
          syncChoiceButtons(qWrap, qKey, qs.selected)
        }
      })
      qWrap.appendChild(textareaNode)
    }
    return qWrap
  }

  function createInteractionCard(entry) {
    var ui = interactionUi(entry.id)
    var isApproval = entry.kind === 'approval'
    var card = makeEl('section', 'interaction-card ' + (isApproval ? 'is-approval' : 'is-question'))
    card.dataset.eventId = entry.id
    var head = makeEl('div', 'interaction-head')
    var badgeText = isApproval ? '权限审批' : '需要回复'
    var titleText = isApproval ? '需要你的权限确认' : 'Harness 在等你回复'
    if (!isApproval && entry.questions && entry.questions.length === 1) {
      var onlyIntent = entry.questions[0].intent
      if (onlyIntent && onlyIntent.kind === 'plan-review') {
        badgeText = '计划审批'
        titleText = 'Harness 请你审阅计划'
      } else if (onlyIntent && onlyIntent.kind === 'approval') {
        badgeText = '授权请求'
        titleText = 'Harness 请求你的授权'
      }
    }
    head.appendChild(makeEl('span', 'interaction-badge ' + (isApproval ? 'permission' : 'question'), badgeText))
    var timeText = formatTime(entry.createdAt)
    if (timeText) head.appendChild(makeEl('span', 'interaction-time', timeText))
    card.appendChild(head)
    card.appendChild(makeEl('h3', 'interaction-title', titleText))

    if (isApproval) {
      var tool = makeEl('p', 'interaction-tool')
      tool.appendChild(document.createTextNode('工具：'))
      tool.appendChild(makeEl('code', '', entry.toolName || '工具'))
      card.appendChild(tool)
      card.appendChild(makeEl('p', 'interaction-text', entry.reason || 'Harness 已暂停，等待你允许或拒绝一次这次工具操作。'))
      var approvalActions = makeEl('div', 'interaction-actions')
      var allowBtn = makeEl('button', 'decision-btn allow', ui.submitting ? '提交中…' : '允许一次')
      allowBtn.type = 'button'
      allowBtn.disabled = ui.submitting
      allowBtn.addEventListener('click', function () {
        submitInteraction(entry, { decision: 'allowed-once' }, '已允许一次，回传给桌面 Harness')
      })
      var rejectBtn = makeEl('button', 'decision-btn reject', '拒绝')
      rejectBtn.type = 'button'
      rejectBtn.disabled = ui.submitting
      rejectBtn.addEventListener('click', function () {
        submitInteraction(entry, { decision: 'rejected' }, '已拒绝，回传给桌面 Harness')
      })
      approvalActions.appendChild(allowBtn)
      approvalActions.appendChild(rejectBtn)
      card.appendChild(approvalActions)
      card.appendChild(makeEl('p', 'interaction-footnote', '仅对本次操作生效。桌面端 Harness 收到你的选择后才会继续。'))
    } else {
      var questions = Array.isArray(entry.questions) ? entry.questions : []
      questions.forEach(function (question) {
        card.appendChild(createQuestionBlock(entry, question, ui, card))
      })
      var qActions = makeEl('div', 'interaction-actions')
      var submitBtn = makeEl('button', 'interaction-submit', ui.submitting ? '提交中…' : '发送给桌面 Harness')
      submitBtn.type = 'button'
      submitBtn.disabled = ui.submitting
      submitBtn.addEventListener('click', function () {
        var payload
        try {
          payload = collectQuestionPayload(entry)
        } catch (error) {
          ui.error = error && error.message ? error.message : '请检查你的回答'
          renderInteractions(currentInteractions())
          return
        }
        submitInteraction(entry, payload, '已回传你的选择，等待桌面 Harness 继续')
      })
      qActions.appendChild(submitBtn)
      card.appendChild(qActions)
      card.appendChild(makeEl('p', 'interaction-footnote', '你的回答会发送回桌面端 Harness，由桌面端继续处理。'))
    }
    if (ui.error) {
      var err = makeEl('p', 'interaction-error', ui.error)
      err.setAttribute('role', 'alert')
      card.appendChild(err)
    }
    return card
  }

  function collectQuestionPayload(entry) {
    var ui = interactionUi(entry.id)
    var questions = Array.isArray(entry.questions) ? entry.questions : []
    var answers = []
    var hasAnswer = false
    questions.forEach(function (question) {
      var qs = questionUi(ui, question.id)
      var selected = qs.selected.slice()
      var custom = typeof qs.custom === 'string' ? qs.custom.trim() : ''
      var intent = question.intent || null
      if (intent && intent.kind === 'approval') {
        if (selected.length !== 1) throw new Error('请选择一个授权动作后再提交。')
        answers.push({ id: question.id, selected: selected })
        hasAnswer = true
        return
      }
      if (intent && intent.kind === 'plan-review') {
        if (selected.length === 1 && selected[0] === intent.approve && !custom) {
          answers.push({ id: question.id, selected: [intent.approve] })
          hasAnswer = true
        } else if (custom) {
          answers.push({ id: question.id, selected: [], custom: custom })
          hasAnswer = true
        } else {
          throw new Error('请选择批准计划，或填写修改意见后再提交。')
        }
        return
      }
      if (question.multiSelect) {
        if (selected.length > 0 || custom) {
          var multi = { id: question.id, selected: selected }
          if (custom) multi.custom = custom
          answers.push(multi)
          hasAnswer = true
        } else {
          answers.push({ id: question.id, selected: [] })
        }
        return
      }
      if (custom) {
        answers.push({ id: question.id, selected: [], custom: custom })
        hasAnswer = true
      } else {
        answers.push({ id: question.id, selected: selected.slice(0, 1) })
        if (selected.length > 0) hasAnswer = true
      }
    })
    if (!hasAnswer) throw new Error('请选择一个选项或填写回答后再提交。')
    return { answers: answers }
  }

  async function submitInteraction(entry, body, successText) {
    var sessionId = state.selectedId
    if (!sessionId) return
    var ui = interactionUi(entry.id)
    if (ui.submitting) return
    ui.submitting = true
    ui.error = ''
    renderInteractions(currentInteractions())
    try {
      var response = await authFetch('/api/sessions/' + encodeURIComponent(sessionId) + '/interactions/' + encodeURIComponent(entry.id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok) throw await readError(response)
      delete state.interactionState[entry.id]
      if (state.detail && Array.isArray(state.detail.interactions)) {
        state.detail.interactions = state.detail.interactions.filter(function (item) { return item.id !== entry.id })
      }
      renderInteractions(currentInteractions())
      showToast(successText || '已回传给桌面 Harness')
      pollSoon()
    } catch (error) {
      if (error instanceof AuthError) {
        showAuth('访问令牌已失效，请重新输入令牌后再处理审批或提问。')
        return
      }
      ui.submitting = false
      ui.error = error && error.message ? error.message : '提交失败，请稍后重试。'
      if (error && error.status === 404) ui.error = '这条审批或提问已处理或已失效，正在刷新列表。'
      renderInteractions(currentInteractions())
      if (error && error.status === 404) pollSoon()
    }
  }

  function renderInteractions(list) {
    var container = el.interactions
    if (!container) return
    if (!Array.isArray(list) || list.length === 0) {
      state.interactionState = {}
      container.replaceChildren()
      container.classList.add('hidden')
      return
    }
    var alive = {}
    list.forEach(function (entry) { alive[entry.id] = true })
    Object.keys(state.interactionState).forEach(function (id) {
      if (!alive[id]) delete state.interactionState[id]
    })
    var active = document.activeElement
    var focusKey = active && active.dataset ? active.dataset.focusKey : ''
    var selectionStart = null
    var selectionEnd = null
    var box = el.messages
    var wasNearBottom = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 140
    var wasHidden = container.classList.contains('hidden')
    if (focusKey && typeof active.selectionStart === 'number') {
      selectionStart = active.selectionStart
      selectionEnd = active.selectionEnd
    }
    container.replaceChildren()
    list.forEach(function (entry) { container.appendChild(createInteractionCard(entry)) })
    container.classList.remove('hidden')
    if (box && (wasNearBottom || wasHidden)) {
      window.requestAnimationFrame(function () {
        box.scrollTop = box.scrollHeight
      })
    }
    if (focusKey) {
      var fields = container.querySelectorAll('[data-focus-key]')
      for (var i = 0; i < fields.length; i++) {
        if (fields[i].dataset.focusKey !== focusKey) continue
        fields[i].focus({ preventScroll: true })
        if (selectionStart !== null && typeof fields[i].setSelectionRange === 'function') {
          try { fields[i].setSelectionRange(selectionStart, selectionEnd) } catch (_) {}
        }
        break
      }
    }
  }

  function pollSoon() {
    if (state.pollInFlight) window.setTimeout(pollNow, 250)
    else pollNow()
  }

  function assistantMessagesOf(pair) {
    if (!pair) return []
    if (Array.isArray(pair.assistants)) return pair.assistants
    return pair.assistant ? [pair.assistant] : []
  }

  function createMessage(role, message) {
    var node = document.createElement('article')
    node.className = 'msg ' + role
    var meta = document.createElement('div')
    meta.className = 'msg-meta'
    var who = document.createElement('span')
    who.className = 'msg-who'
    who.textContent = role === 'user' ? '你' : 'Harness'
    meta.appendChild(who)
    var time = formatTime(message.time)
    if (time) {
      var timeNode = document.createElement('span')
      timeNode.textContent = time
      meta.appendChild(timeNode)
    }
    node.appendChild(meta)
    if (message.text) {
      var bubble = document.createElement('div')
      bubble.className = 'bubble'
      bubble.textContent = message.text
      if (role === 'assistant' && message.interrupted) {
        var note = document.createElement('span')
        note.className = 'interrupted-note'
        note.textContent = '桌面端回复已中断'
        bubble.appendChild(note)
      }
      node.appendChild(bubble)
    }
    var images = Array.isArray(message.images) ? message.images : []
    if (images.length > 0) {
      var grid = document.createElement('div')
      grid.className = 'img-grid'
      images.forEach(function (image) { grid.appendChild(createImage(image)) })
      node.appendChild(grid)
    }
    return node
  }

  function createReplyMessage(reply) {
    var node = document.createElement('article')
    node.className = 'msg user interaction-reply'
    node.dataset.replyId = reply && reply.id ? reply.id : ''
    var meta = document.createElement('div')
    meta.className = 'msg-meta'
    meta.appendChild(makeEl('span', 'msg-who', '你'))
    var time = formatTime(reply && reply.resolvedAt)
    if (time) meta.appendChild(makeEl('span', '', time))
    node.appendChild(meta)
    var stack = makeEl('div', 'reply-stack')
    var items = reply && Array.isArray(reply.items) ? reply.items : []
    items.forEach(function (item) {
      if (item && item.question) stack.appendChild(makeEl('p', 'reply-question', item.question))
      var bubble = makeEl('div', 'bubble reply-answer', item && item.answer ? item.answer : '（未回答）')
      stack.appendChild(bubble)
    })
    node.appendChild(stack)
    return node
  }

  function createPendingAssistant() {
    var node = document.createElement('article')
    node.className = 'msg assistant'
    var meta = document.createElement('div')
    meta.className = 'msg-meta'
    var who = document.createElement('span')
    who.className = 'msg-who'
    who.textContent = 'Harness'
    meta.appendChild(who)
    node.appendChild(meta)
    var bubble = document.createElement('div')
    bubble.className = 'bubble pending'
    var dots = document.createElement('span')
    dots.className = 'pending-dots'
    dots.setAttribute('aria-hidden', 'true')
    for (var i = 0; i < 3; i++) dots.appendChild(document.createElement('i'))
    var label = document.createElement('span')
    label.textContent = '等待桌面端回复…'
    bubble.appendChild(dots)
    bubble.appendChild(label)
    node.appendChild(bubble)
    return node
  }

  function loadImage(url) {
    var existing = state.imageCache.get(url)
    if (existing) return existing.promise
    var entry = { objectUrl: null, status: 'loading', promise: null }
    entry.promise = (async function () {
      var response = await authFetch(url)
      if (!response.ok) {
        var error = await readError(response)
        throw error
      }
      var blob = await response.blob()
      if (!blob.type || !blob.type.startsWith('image/')) throw new Error('桌面端返回的不是图片')
      entry.objectUrl = URL.createObjectURL(blob)
      entry.status = 'loaded'
      return entry.objectUrl
    })().catch(function (error) {
      entry.status = 'failed'
      state.imageCache.delete(url)
      throw error
    })
    state.imageCache.set(url, entry)
    return entry.promise
  }

  function createImage(image) {
    var button = document.createElement('button')
    button.type = 'button'
    button.className = 'image-btn'
    button.setAttribute('aria-label', image.name ? '查看图片 ' + image.name : '查看会话图片')
    var img = document.createElement('img')
    img.alt = image.name || '会话图片'
    img.decoding = 'async'
    img.loading = 'lazy'
    var fallback = document.createElement('span')
    fallback.className = 'img-fallback'
    fallback.textContent = '图片加载失败，点按重试'
    button.appendChild(img)
    button.appendChild(fallback)

    function load() {
      button.classList.remove('failed', 'loaded')
      button.dataset.failed = ''
      button.dataset.full = ''
      loadImage(image.url).then(function (objectUrl) {
        if (!button.isConnected) return
        img.src = objectUrl
        button.dataset.full = objectUrl
        button.classList.add('loaded')
      }).catch(function (error) {
        if (error instanceof AuthError) { showAuth('访问令牌已失效，请重新输入。'); return }
        button.classList.add('failed')
        button.dataset.failed = '1'
      })
    }
    load()
    button.addEventListener('click', function () {
      if (button.dataset.failed === '1') {
        load()
        return
      }
      if (button.dataset.full) openLightbox(button.dataset.full, img.alt)
    })
    return button
  }

  function openLightbox(src, alt) {
    el.lightboxImg.src = src
    el.lightboxImg.alt = alt || '会话图片大图'
    el.lightbox.classList.remove('hidden')
    document.body.style.overflow = 'hidden'
    el.lightboxClose.focus({ preventScroll: true })
  }
  function closeLightbox() {
    el.lightbox.classList.add('hidden')
    el.lightboxImg.removeAttribute('src')
    document.body.style.overflow = ''
  }

  function showToast(text) {
    el.toast.textContent = text
    el.toast.classList.remove('hidden')
    if (state.toastTimer) clearTimeout(state.toastTimer)
    state.toastTimer = setTimeout(function () { el.toast.classList.add('hidden') }, 2400)
  }

  function clearComposerError() {
    el.composerError.textContent = ''
    el.composerError.classList.add('hidden')
  }
  function showComposerError(text) {
    el.composerError.textContent = text
    el.composerError.classList.remove('hidden')
  }

  function autoGrow() {
    var input = el.messageInput
    input.style.height = 'auto'
    var next = Math.min(Math.max(input.scrollHeight, 42), 128)
    input.style.height = next + 'px'
  }

  function newRequestId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID()
    return 'req-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12)
  }

  function setSending(sending) {
    state.sending = sending
    el.sendBtn.disabled = sending
    el.sendLabel.textContent = sending ? '发送中' : '发送'
  }

  async function submitReply(event) {
    if (event) event.preventDefault()
    if (state.sending) return
    var sessionId = state.selectedId
    if (!sessionId) return
    var text = el.messageInput.value
    if (!text.trim()) {
      showComposerError('回复内容不能为空。')
      el.messageInput.focus()
      return
    }
    clearComposerError()
    if (!state.pending || state.pending.text !== text || state.pending.sessionId !== sessionId) {
      state.pending = { id: newRequestId(), text: text, sessionId: sessionId }
    }
    var request = state.pending
    setSending(true)
    try {
      var response = await authFetch('/api/sessions/' + encodeURIComponent(sessionId) + '/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: text, clientRequestId: request.id }),
      })
      if (!response.ok) throw await readError(response)
      var data = await response.json()
      if (!data || data.accepted !== true) throw new Error('桌面端没有确认接收这条回复')
      if (state.pending === request) state.pending = null
      if (state.selectedId === sessionId) {
        el.messageInput.value = ''
        autoGrow()
      }
      showToast('已发送到桌面 Harness')
      setTimeout(function () { pollNow() }, 250)
    } catch (error) {
      if (error instanceof AuthError) {
        showAuth('访问令牌已失效，请重新输入令牌。发送前请先复制已输入的内容。')
        return
      }
      if (state.selectedId === sessionId) {
        var reason = error && error.message ? error.message : '未知错误'
        showComposerError('发送失败：' + reason + '。内容已保留，可点发送重试。')
      }
    } finally {
      setSending(false)
    }
  }

  function refreshManually() {
    if (state.pollInFlight) return
    el.refreshBtn.classList.add('spinning')
    pollNow().finally(function () {
      window.setTimeout(function () { el.refreshBtn.classList.remove('spinning') }, 280)
    })
  }

  function bindEvents() {
    el.authForm.addEventListener('submit', function (event) {
      event.preventDefault()
      var token = el.tokenInput.value.trim()
      if (!token) {
        el.authError.textContent = '请输入访问令牌。'
        el.authError.classList.remove('hidden')
        return
      }
      state.token = token
      storeToken(token)
      el.tokenInput.value = ''
      el.authError.classList.add('hidden')
      enterApp()
    })
    el.refreshBtn.addEventListener('click', refreshManually)
    el.composer.addEventListener('submit', submitReply)
    el.messageInput.addEventListener('input', function () {
      autoGrow()
      if (state.pending && state.pending.text !== el.messageInput.value) {
        state.pending = null
        clearComposerError()
      }
    })
    el.messageInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault()
        submitReply()
      }
    })
    el.lightboxClose.addEventListener('click', closeLightbox)
    el.lightbox.addEventListener('click', function (event) {
      if (event.target === el.lightbox) closeLightbox()
    })
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !el.lightbox.classList.contains('hidden')) closeLightbox()
    })
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.token) pollNow()
    })
    window.addEventListener('online', function () { if (state.token) pollNow() })
  }

  async function boot() {
    cacheElements()
    bindEvents()
    var token = readUrlToken()
    if (!token) {
      showAuth('')
      return
    }
    state.token = token
    storeToken(token)
    enterApp()
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot)
  else boot()
})()
