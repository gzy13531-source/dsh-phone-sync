/**
 * dsh-phone-sync — browser half (DeepSeek Harness Web client).
 *
 * Adds a "手机同步" entry to the sidebar and a main panel where the desktop
 * user chooses which Harness sessions the phone H5 may see, sets the default
 * recent-pair count (default 5) and optional per-session overrides, and copies
 * the tokenized mobile URL.
 *
 * All settings live in the host plugin (plugin/server.js); this client only
 * talks to the host's loopback-only /api/admin endpoints.
 */
window.__ModuleLoader__.load({
  id: 'dsh-phone-sync',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React
    const SERVICE = 'dsh-phone-sync'
    const STYLE_ID = 'dsh-phone-sync-style'
    const DEFAULT_PORT = 8787
    const PORT_ATTEMPTS = 10
    const POLL_MS = 5000

    const CSS = `
.dsh-phone-panel{height:100%;overflow-y:auto;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-sizing:border-box}
.dsh-phone-inner{max-width:980px;margin:0 auto;padding:22px 24px 48px;display:flex;flex-direction:column;gap:16px}
.dsh-phone-hero{position:relative;display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:20px 22px;border:1px solid var(--dsw-alias-border-l4);border-radius:18px;background:linear-gradient(135deg,var(--dsw-alias-bg-layer-3),var(--dsw-alias-bg-layer-1));overflow:hidden}
.dsh-phone-hero::after{content:"";position:absolute;right:-46px;top:-70px;width:220px;height:220px;border-radius:50%;background:radial-gradient(circle,rgba(64,145,128,.18),rgba(64,145,128,0) 68%);pointer-events:none}
.dsh-phone-hero-main{display:flex;gap:15px;align-items:flex-start;min-width:0;position:relative;z-index:1}
.dsh-phone-hero-icon{flex:0 0 auto;width:46px;height:46px;border-radius:14px;display:inline-flex;align-items:center;justify-content:center;background:var(--dsw-alias-state-business-primary);color:#fff;box-shadow:0 8px 20px rgba(0,0,0,.14)}
.dsh-phone-hero h1{margin:0;font-size:19px;line-height:1.35;font-weight:650;letter-spacing:.01em}
.dsh-phone-hero p{margin:5px 0 0;font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary);max-width:600px}
.dsh-phone-hero-status{position:relative;z-index:1;flex:0 0 auto;display:inline-flex;align-items:center;gap:6px;font-size:11px;line-height:1;padding:7px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l4);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-phone-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary);display:inline-block;flex:0 0 auto}
.dsh-phone-dot[data-on="true"]{background:var(--dsw-alias-state-success-primary, #2f9e73);box-shadow:0 0 0 3px rgba(47,158,115,.14)}
.dsh-phone-dot[data-on="false"]{background:var(--dsw-alias-state-warn-label, #d58a2b)}
.dsh-phone-card{border:1px solid var(--dsw-alias-border-l4);border-radius:16px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.dsh-phone-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:14px 18px 12px;border-bottom:1px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l4))}
.dsh-phone-card-title{margin:0;font-size:13.5px;line-height:1.4;font-weight:650;display:flex;align-items:center;gap:8px}
.dsh-phone-step{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:7px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:700;flex:0 0 auto}
.dsh-phone-card-desc{margin:4px 0 0 28px;font-size:11.5px;line-height:1.65;color:var(--dsw-alias-label-tertiary)}
.dsh-phone-card-body{padding:14px 18px 16px}
.dsh-phone-url-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 11px;border:1px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l4));border-radius:10px;background:var(--dsw-alias-bg-layer-2);min-width:0}
.dsh-phone-url-row + .dsh-phone-url-row{margin-top:8px}
.dsh-phone-url-tag{flex:0 0 auto;font-size:10px;font-weight:650;padding:3px 7px;border-radius:6px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);letter-spacing:.02em}
.dsh-phone-url{flex:1 1 260px;min-width:0;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;word-break:break-all}
.dsh-phone-token-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.dsh-phone-token{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l4);border-radius:7px;padding:4px 7px;overflow-wrap:anywhere;word-break:break-all;max-width:100%;user-select:all}
.dsh-phone-note{margin:10px 0 0;font-size:11px;line-height:1.65;color:var(--dsw-alias-label-tertiary);display:flex;align-items:flex-start;gap:6px}
.dsh-phone-note::before{content:"ⓘ";flex:0 0 auto;opacity:.7;font-size:11px;line-height:1.5}
.dsh-phone-btn{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l4);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);height:30px;padding:0 11px;border-radius:8px;font:inherit;font-size:12px;font-weight:500;display:inline-flex;align-items:center;justify-content:center;gap:5px;white-space:nowrap;flex:0 0 auto;transition:background .12s ease,border-color .12s ease,transform .08s ease}
.dsh-phone-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-phone-btn:active:not(:disabled){transform:scale(.98)}
.dsh-phone-btn:disabled{opacity:.45;cursor:default}
.dsh-phone-btn-copy{height:26px;padding:0 8px;font-size:11px}
.dsh-phone-btn-primary{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:#fff;box-shadow:0 4px 12px rgba(0,0,0,.12)}
.dsh-phone-btn-primary:hover:not(:disabled){background:var(--dsw-alias-state-business-primary);color:#fff;filter:brightness(1.06)}
.dsh-phone-default-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.dsh-phone-default-row b{color:var(--dsw-alias-label-primary);font-weight:600}
.dsh-phone-num{width:72px;height:32px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;padding:0 8px;text-align:right;font-variant-numeric:tabular-nums}
.dsh-phone-num:focus{outline:none;border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 2px rgba(64,145,128,.15)}
.dsh-phone-num:disabled{opacity:.45}
.dsh-phone-unit{font-size:11.5px;color:var(--dsw-alias-label-tertiary);margin-left:-4px}
.dsh-phone-session-list{display:flex;flex-direction:column;gap:8px}
.dsh-phone-session{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px 16px;align-items:center;padding:11px 12px;border:1px solid var(--dsw-alias-border-l4);border-radius:11px;background:var(--dsw-alias-bg-layer-2);transition:border-color .12s ease,background .12s ease}
.dsh-phone-session[data-selected="true"]{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-bg-module-platform)}
.dsh-phone-session-main{display:flex;align-items:flex-start;gap:10px;min-width:0;cursor:pointer}
.dsh-phone-checkbox{appearance:none;-webkit-appearance:none;width:17px;height:17px;margin:2px 0 0;flex:0 0 auto;border:1.5px solid var(--dsw-alias-border-l4);border-radius:5px;background:var(--dsw-alias-bg-layer-3);cursor:pointer;position:relative;transition:background .12s ease,border-color .12s ease}
.dsh-phone-checkbox:checked{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}
.dsh-phone-checkbox:checked::after{content:"";position:absolute;left:4.5px;top:1.5px;width:5px;height:9px;border:solid #fff;border-width:0 1.8px 1.8px 0;transform:rotate(42deg)}
.dsh-phone-checkbox:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-phone-session-text{min-width:0;display:flex;flex-direction:column;gap:4px}
.dsh-phone-session-title{font-size:12.5px;line-height:1.45;font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-phone-session-meta{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:10.5px;line-height:1.4;color:var(--dsw-alias-label-tertiary);min-width:0}
.dsh-phone-session-cwd{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:10px;max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-phone-badge{display:inline-flex;align-items:center;gap:4px;font-size:10px;line-height:1;padding:3px 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-phone-badge[data-tone="running"]{color:var(--dsw-alias-state-success-primary, #2f9e73)}
.dsh-phone-badge[data-tone="service"]{color:var(--dsw-alias-state-business-primary)}
.dsh-phone-session-pair{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-phone-session-pair[data-disabled="true"]{opacity:.42;pointer-events:none}
.dsh-phone-session-pair .dsh-phone-num{width:64px;height:29px;font-size:12px}
.dsh-phone-empty{padding:22px 14px;text-align:center;font-size:12px;line-height:1.7;color:var(--dsw-alias-label-tertiary);border:1px dashed var(--dsw-alias-border-l4);border-radius:11px}
.dsh-phone-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:2px 2px 0}
.dsh-phone-footer-note{margin:0;font-size:11px;line-height:1.6;color:var(--dsw-alias-label-tertiary);max-width:610px}
.dsh-phone-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsh-phone-notice{padding:9px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l4);background:var(--dsw-alias-bg-layer-3);font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary)}
.dsh-phone-notice[data-kind="ok"]{border-color:var(--dsw-alias-state-success-primary, #2f9e73);color:var(--dsw-alias-state-success-primary, #2f9e73)}
.dsh-phone-notice[data-kind="error"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.dsh-phone-notice[data-kind="info"]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
.dsh-phone-loader{display:flex;align-items:center;justify-content:center;gap:10px;min-height:240px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.dsh-phone-spinner{width:16px;height:16px;border:2px solid var(--dsw-alias-border-l4);border-top-color:var(--dsw-alias-state-business-primary);border-radius:50%;animation:dsh-phone-spin .8s linear infinite}
@keyframes dsh-phone-spin{to{transform:rotate(360deg)}}
.dsh-phone-offline{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:260px;text-align:center;padding:30px 24px;color:var(--dsw-alias-label-secondary)}
.dsh-phone-offline h2{margin:0;font-size:15px;color:var(--dsw-alias-label-primary)}
.dsh-phone-offline p{margin:0;font-size:12px;line-height:1.7;color:var(--dsw-alias-label-tertiary);max-width:440px}
.dsh-phone-glyphwrap{display:inline-flex;align-items:center;justify-content:center}
.dsh-phone-glyph{display:block}
@media (max-width:720px){
  .dsh-phone-inner{padding:14px 12px 36px;gap:12px}
  .dsh-phone-hero{padding:15px 14px;flex-direction:column;gap:10px}
  .dsh-phone-card-head{padding:12px 13px 10px}
  .dsh-phone-card-body{padding:12px 13px 14px}
  .dsh-phone-session{grid-template-columns:1fr;gap:8px;padding:10px}
  .dsh-phone-session-pair{padding-left:27px}
  .dsh-phone-session-cwd{max-width:210px}
}
`

    function glyph(props) {
      const size = typeof props.size === 'number' ? props.size : 18
      const active = props.active === true
      return h('span', { className: 'dsh-phone-glyphwrap', 'data-panel': 'phone-sync' },
        h('svg', { className: 'dsh-phone-glyph', width: size, height: size, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': 'true' },
          h('rect', { x: 4.6, y: 1.8, width: 10.8, height: 16.4, rx: 3, stroke: 'currentColor', strokeWidth: active ? 1.7 : 1.4 }),
          h('path', { d: 'M8.2 4.4h3.6', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
          h('circle', { cx: 10, cy: 14.9, r: 0.9, fill: 'currentColor' })
        )
      )
    }

    function buildDraft(status) {
      const selected = {}
      for (const session of (status.sessions || [])) {
        if (session.selected) selected[session.sessionId] = session.pairOverride ?? ''
      }
      return { pairCount: status.defaultPairs, selected }
    }

    function safeTime(value) {
      if (!value) return ''
      const ms = value < 1e12 ? value * 1000 : value
      const date = new Date(ms)
      if (Number.isNaN(date.getTime())) return ''
      return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    }

    async function probeService() {
      const probes = []
      for (let i = 0; i < PORT_ATTEMPTS; i++) {
        probes.push((async (candidate) => {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 900)
          try {
            const response = await fetch(`http://127.0.0.1:${candidate}/api/admin/status`, {
              method: 'GET', cache: 'no-store', signal: controller.signal,
            })
            if (!response.ok) return null
            const data = await response.json()
            return data && data.service === SERVICE ? { port: candidate, status: data } : null
          } catch (_) {
            return null
          } finally {
            clearTimeout(timer)
          }
        })(DEFAULT_PORT + i))
      }
      const results = await Promise.all(probes)
      return results.filter(Boolean).sort((a, b) => a.port - b.port)[0] || null
    }

    async function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch (_) {}
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.left = '-9999px'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy')
        area.remove()
        return ok
      } catch (_) {
        return false
      }
    }

    function PhoneSyncPanel() {
      const [view, setView] = useState({
        phase: 'loading', port: 0, status: null, draft: { pairCount: 5, selected: {} },
        dirty: false, saving: false, notice: null, error: '',
      })
      const dirtyRef = useRef(false)
      const draftRef = useRef(view.draft)
      const inFlightRef = useRef(false)
      useEffect(() => { dirtyRef.current = view.dirty }, [view.dirty])
      useEffect(() => { draftRef.current = view.draft }, [view.draft])

      const loadStatus = useCallback(async (forceDraft) => {
        if (inFlightRef.current) return
        inFlightRef.current = true
        try {
          const found = await probeService()
          if (!found) {
            setView((current) => ({
              ...current, phase: current.status ? current.phase : 'offline',
              error: current.status ? '' : '无法连接手机同步服务。请确认插件已启用，然后重启 DeepSeek Harness 再试。',
            }))
            return
          }
          if (forceDraft) { dirtyRef.current = false }
          setView((current) => {
            const shouldResetDraft = forceDraft === true || !dirtyRef.current
            const nextDraft = shouldResetDraft ? buildDraft(found.status) : current.draft
            if (shouldResetDraft) draftRef.current = nextDraft
            return {
              ...current, phase: 'ready', port: found.port, status: found.status,
              draft: nextDraft, dirty: shouldResetDraft ? false : current.dirty, error: '',
            }
          })
        } finally {
          inFlightRef.current = false
        }
      }, [])

      useEffect(() => {
        loadStatus(true)
        const timer = setInterval(() => {
          if (!document.hidden) loadStatus(false)
        }, POLL_MS)
        const onVisible = () => { if (!document.hidden) loadStatus(false) }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [loadStatus])

      function updateDraft(mutator) {
        setView((current) => {
          const nextDraft = mutator({
            pairCount: current.draft.pairCount,
            selected: { ...current.draft.selected },
          })
          draftRef.current = nextDraft
          dirtyRef.current = true
          return { ...current, draft: nextDraft, dirty: true, notice: null }
        })
      }

      function toggleSession(sessionId, checked) {
        updateDraft((draft) => {
          if (checked) {
            if (!(sessionId in draft.selected)) draft.selected[sessionId] = ''
          } else {
            delete draft.selected[sessionId]
          }
          return draft
        })
      }

      function setOverride(sessionId, value) {
        updateDraft((draft) => {
          if (!(sessionId in draft.selected)) return draft
          draft.selected[sessionId] = value
          return draft
        })
      }

      function setPairCount(value) {
        updateDraft((draft) => ({ ...draft, pairCount: value }))
      }

      function showNotice(kind, text) {
        setView((current) => ({ ...current, notice: { kind, text } }))
      }

      async function copyUrl(url) {
        const ok = await copyText(url)
        showNotice(ok ? 'ok' : 'error', ok ? '访问地址已复制。' : '复制失败，请手动选中地址复制。')
      }
      async function copyToken(token) {
        const ok = await copyText(token)
        showNotice(ok ? 'ok' : 'error', ok ? '访问令牌已复制。' : '复制失败，请手动选中令牌复制。')
      }

      async function save() {
        if (view.saving || !view.port || !view.status) return
        const limits = view.status.limits || { min: 1, max: 50 }
        const pairCount = Number(view.draft.pairCount)
        if (!Number.isInteger(pairCount) || pairCount < limits.min || pairCount > limits.max) {
          showNotice('error', `默认显示条数必须是 ${limits.min} 到 ${limits.max} 之间的整数。`)
          return
        }
        const selected = {}
        for (const [sessionId, raw] of Object.entries(view.draft.selected)) {
          let pairs = null
          if (raw !== '' && raw !== null && raw !== undefined) {
            pairs = Number(raw)
            if (!Number.isInteger(pairs) || pairs < limits.min || pairs > limits.max) {
              showNotice('error', `单个会话的显示条数必须是 ${limits.min} 到 ${limits.max} 之间的整数，留空表示使用默认值。`)
              return
            }
          }
          selected[sessionId] = { pairs }
        }
        setView((current) => ({ ...current, saving: true, notice: null }))
        try {
          const response = await fetch(`http://127.0.0.1:${view.port}/api/admin/settings`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pairCount, selected }),
          })
          let data = null
          try { data = await response.json() } catch (_) {}
          if (!response.ok) throw new Error((data && data.message) || `保存失败（${response.status}）`)
          dirtyRef.current = false
          setView((current) => ({ ...current, saving: false, dirty: false, notice: { kind: 'ok', text: '设置已保存并立即生效，手机端刷新后使用新的范围和条数。' } }))
          inFlightRef.current = false
          await loadStatus(true)
        } catch (error) {
          setView((current) => ({ ...current, saving: false, notice: { kind: 'error', text: (error && error.message) || '保存失败，请重试。' } }))
        }
      }

      function retry() {
        setView((current) => ({ ...current, phase: 'loading', error: '' }))
        inFlightRef.current = false
        loadStatus(true)
      }

      if (view.phase === 'loading' && !view.status) {
        return h('div', { className: 'dsh-phone-panel' },
          h('div', { className: 'dsh-phone-inner' },
            h('div', { className: 'dsh-phone-loader' },
              h('span', { className: 'dsh-phone-spinner', 'aria-hidden': 'true' }),
              h('span', null, '正在连接手机同步服务…')
            )
          )
        )
      }
      if (!view.status) {
        return h('div', { className: 'dsh-phone-panel' },
          h('div', { className: 'dsh-phone-inner' },
            h('div', { className: 'dsh-phone-card' },
              h('div', { className: 'dsh-phone-offline' },
                h('span', { className: 'dsh-phone-hero-icon', 'aria-hidden': 'true', style: { background: 'var(--dsw-alias-bg-module-platform)', color: 'var(--dsw-alias-label-secondary)' } },
                  h('svg', { viewBox: '0 0 24 24', width: 24, height: 24, fill: 'none' },
                    h('rect', { x: 6.5, y: 2.5, width: 11, height: 19, rx: 2.8, stroke: 'currentColor', strokeWidth: 1.6 }),
                    h('path', { d: 'M10 5.2h4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' })
                  )
                ),
                h('h2', null, '手机同步服务未连接'),
                h('p', null, view.error || '无法连接手机同步服务。请确认插件已启用，然后重启 DeepSeek Harness 再试。'),
                h('button', { type: 'button', className: 'dsh-phone-btn dsh-phone-btn-primary', onClick: retry }, '重新连接')
              )
            )
          )
        )
      }

      const status = view.status
      const draft = view.draft
      const sessions = status.sessions || []
      const selectedCount = Object.keys(draft.selected).length
      const limits = status.limits || { min: 1, max: 50 }
      const urls = status.urls || { local: '', lan: [] }
      const notice = view.notice

      return h('div', { className: 'dsh-phone-panel' },
        h('div', { className: 'dsh-phone-inner' },
          h('header', { className: 'dsh-phone-hero' },
            h('div', { className: 'dsh-phone-hero-main' },
              h('span', { className: 'dsh-phone-hero-icon', 'aria-hidden': 'true' },
                h('svg', { viewBox: '0 0 24 24', width: 24, height: 24, fill: 'none' },
                  h('rect', { x: 6.5, y: 2.5, width: 11, height: 19, rx: 2.8, stroke: 'currentColor', strokeWidth: 1.6 }),
                  h('path', { d: 'M10 5.2h4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
                  h('circle', { cx: 12, cy: 18, r: 1, fill: 'currentColor' })
                )
              ),
              h('div', null,
                h('h1', null, '手机同步'),
                h('p', null, '把选中的 Harness 会话同步到手机 H5 前台：查看最近对话、显示会话图片、回复消息。回复会回到桌面端 Harness 执行，手机端不运行 Agent，也不直接操作文件或终端。')
              )
            ),
            h('span', { className: 'dsh-phone-hero-status' },
              h('span', { className: 'dsh-phone-dot', 'data-on': 'true' }),
              '服务运行中 · :' + view.port
            )
          ),

          notice ? h('div', { className: 'dsh-phone-notice', 'data-kind': notice.kind, role: 'status' }, notice.text) : null,

          h('section', { className: 'dsh-phone-card', 'aria-labelledby': 'dsh-phone-url-title' },
            h('div', { className: 'dsh-phone-card-head' },
              h('div', null,
                h('h2', { className: 'dsh-phone-card-title', id: 'dsh-phone-url-title' }, h('span', { className: 'dsh-phone-step' }, '1'), '手机访问地址'),
                h('p', { className: 'dsh-phone-card-desc' }, '手机和电脑连接同一个 Wi-Fi / 局域网后，用手机浏览器打开下方任一地址。地址中的令牌就是访问凭证。')
              ),
              h('span', { className: 'dsh-phone-badge', 'data-tone': 'service' }, '仅本机可查看设置')
            ),
            h('div', { className: 'dsh-phone-card-body' },
              urls.lan && urls.lan.length > 0
                ? urls.lan.map((url, index) => h('div', { className: 'dsh-phone-url-row', key: 'lan-' + index },
                    h('span', { className: 'dsh-phone-url-tag' }, '局域网'),
                    h('code', { className: 'dsh-phone-url' }, url),
                    h('button', { type: 'button', className: 'dsh-phone-btn dsh-phone-btn-copy', onClick: () => copyUrl(url) }, '复制')
                  ))
                : h('div', { className: 'dsh-phone-empty', style: { padding: '12px' } }, '未检测到局域网 IPv4 地址。请确认电脑已连接 Wi-Fi 或手机热点；也可以先用下面的本机地址测试。'),
              h('div', { className: 'dsh-phone-url-row' },
                h('span', { className: 'dsh-phone-url-tag' }, '本机'),
                h('code', { className: 'dsh-phone-url' }, urls.local || ''),
                h('button', { type: 'button', className: 'dsh-phone-btn dsh-phone-btn-copy', onClick: () => copyUrl(urls.local || '') }, '复制')
              ),
              h('div', { className: 'dsh-phone-token-row' },
                h('span', null, '访问令牌'),
                h('code', { className: 'dsh-phone-token' }, status.token || ''),
                h('button', { type: 'button', className: 'dsh-phone-btn dsh-phone-btn-copy', onClick: () => copyToken(status.token || '') }, '复制令牌')
              ),
              h('p', { className: 'dsh-phone-note' }, '访问令牌等同于手机前台的访问权限，请只发给自己。若路由器开启了“AP 隔离 / 访客网络隔离”，手机可能无法访问电脑，请改用同一主网络或电脑热点。Windows 首次启动若弹出防火墙提示，请允许专用网络访问。')
            )
          ),

          h('section', { className: 'dsh-phone-card', 'aria-labelledby': 'dsh-phone-scope-title' },
            h('div', { className: 'dsh-phone-card-head' },
              h('div', null,
                h('h2', { className: 'dsh-phone-card-title', id: 'dsh-phone-scope-title' }, h('span', { className: 'dsh-phone-step' }, '2'), '展示范围与条数'),
                h('p', { className: 'dsh-phone-card-desc' }, '只同步你勾选的会话。每个会话只取最近 N 对「你提问 + Harness 回复」，更早的对话不会加载到手机端。')
              ),
              h('span', { className: 'dsh-phone-badge' }, '已选 ' + selectedCount + ' / ' + sessions.length)
            ),
            h('div', { className: 'dsh-phone-card-body' },
              h('div', { className: 'dsh-phone-default-row' },
                h('span', null, '默认每个会话显示最近'),
                h('input', {
                  className: 'dsh-phone-num', type: 'number', min: limits.min, max: limits.max, step: 1,
                  value: draft.pairCount, disabled: view.saving,
                  'aria-label': '默认每个会话显示的对话对数',
                  onChange: (event) => setPairCount(event.target.value),
                }),
                h('span', { className: 'dsh-phone-unit' }, '对对话'),
                h('span', { className: 'dsh-phone-badge' }, '默认 5 · 可设 ' + limits.min + '–' + limits.max)
              ),
              h('p', { className: 'dsh-phone-note' }, '下方每个已选会话可以单独设置条数；留空即跟随这里的默认值。修改后点击底部「保存并应用」。'),
              h('div', { style: { height: 12 } }),
              sessions.length === 0
                ? h('div', { className: 'dsh-phone-empty' }, 'Harness 里还没有可用会话。先在 Harness 里开始一段对话，再回到这里勾选。')
                : h('div', { className: 'dsh-phone-session-list', role: 'group', 'aria-label': '选择要同步的会话' },
                    sessions.map((session) => {
                      const isSelected = Object.prototype.hasOwnProperty.call(draft.selected, session.sessionId)
                      const override = draft.selected[session.sessionId]
                      const time = safeTime(session.updatedAt)
                      return h('div', { className: 'dsh-phone-session', key: session.sessionId, 'data-selected': isSelected ? 'true' : 'false' },
                        h('label', { className: 'dsh-phone-session-main' },
                          h('input', {
                            type: 'checkbox', className: 'dsh-phone-checkbox', checked: isSelected,
                            onChange: (event) => toggleSession(session.sessionId, event.target.checked),
                            'aria-label': '同步会话：' + (session.title || session.sessionId),
                          }),
                          h('span', { className: 'dsh-phone-session-text' },
                            h('span', { className: 'dsh-phone-session-title', title: session.title || session.sessionId }, session.title || ('会话 ' + session.sessionId.slice(0, 8))),
                            h('span', { className: 'dsh-phone-session-meta' },
                              session.running ? h('span', { className: 'dsh-phone-badge', 'data-tone': 'running' }, '运行中') : null,
                              session.blank ? h('span', { className: 'dsh-phone-badge' }, '空白') : null,
                              time ? h('span', null, '更新于 ' + time) : null,
                              session.cwd ? h('span', { className: 'dsh-phone-session-cwd', title: session.cwd }, session.cwd) : null
                            )
                          )
                        ),
                        h('span', { className: 'dsh-phone-session-pair', 'data-disabled': isSelected ? 'false' : 'true', title: '留空使用默认值' },
                          h('span', null, '最近'),
                          h('input', {
                            className: 'dsh-phone-num', type: 'number', min: limits.min, max: limits.max, step: 1,
                            value: isSelected && override !== null && override !== undefined ? override : '',
                            placeholder: '默认 ' + (draft.pairCount === '' ? '5' : draft.pairCount),
                            disabled: !isSelected || view.saving,
                            'aria-label': '该会话最近显示的对数（留空使用默认值）',
                            onChange: (event) => setOverride(session.sessionId, event.target.value),
                          }),
                          h('span', { className: 'dsh-phone-unit', style: { marginLeft: 0 } }, '对')
                        )
                      )
                    })
                  )
            )
          ),

          h('div', { className: 'dsh-phone-footer' },
            h('p', { className: 'dsh-phone-footer-note' }, '保存后手机端会在下一次刷新（约 3 秒）自动应用。手机端只提供查看、图片显示和回复转发，不包含提醒、文件或终端功能。'),
            h('div', { className: 'dsh-phone-actions' },
              view.dirty ? h('span', { className: 'dsh-phone-badge' }, '有未保存的更改') : null,
              h('button', {
                type: 'button', className: 'dsh-phone-btn dsh-phone-btn-primary',
                disabled: view.saving || !view.dirty, onClick: save,
              }, view.saving ? '正在保存…' : '保存并应用')
            )
          )
        )
      )
    }

    return {
      name: 'dsh-phone-sync',
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          let style = document.getElementById(STYLE_ID)
          let created = false
          if (!style) {
            style = document.createElement('style')
            style.id = STYLE_ID
            style.textContent = CSS
            document.head.appendChild(style)
            created = true
          }
          return () => { if (created) style.remove() }
        }, 'dsh-phone-sync: panel styles')

        ctx.effect(() => {
          const dropGlyph = ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              { name: 'sidebar.panellist', id: 'phone-sync', order: 31, label: () => '手机同步' },
              glyph
            )
          )
          const dropPanel = ctx.slots.inject('main', () =>
            ctx.slots.register(
              { name: 'main', key: 'phone-sync', label: () => '手机同步' },
              PhoneSyncPanel
            )
          )
          return () => {
            dropGlyph()
            dropPanel()
          }
        }, 'dsh-phone-sync: panel slots')
      },
    }
  },
})
