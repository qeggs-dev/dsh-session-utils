/**
 * `@qeggs-dev/dsh-session-utils` — Client half.
 *
 * One compact control at the left of the composer tool row: shows the current
 * Session ID on hover, copies it on click, and reports the outcome in place.
 * The copied id is what `session_send` / `session_wait` / `session_archive` /
 * `session_move` / `session_fork` take as `session_id`.
 */

window.__ModuleLoader__.load({
  id: '@qeggs-dev/dsh-session-utils',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const FALLBACK = {
      button: 'Session ID',
      copy: 'Copy session ID',
      copied: 'Copied',
      failed: 'Copy failed'
    }

    /**
     * Write one string to the clipboard.
     *
     * `navigator.clipboard` is the normal path on the localhost GUI; the
     * textarea fallback covers a browser that refuses it.
     *
     * @param {string} text - value to copy.
     * @returns {Promise<void>} resolves after the copy succeeded.
     */
    async function copyText(text) {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
        return
      }
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.top = '-1000px'
      area.style.opacity = '0'
      document.body.appendChild(area)
      try {
        area.select()
        if (!document.execCommand('copy')) throw new Error('copy command was refused')
      } finally {
        area.remove()
      }
    }

    /** Two overlapping sheets: the copy glyph. */
    function CopyGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, style: { display: 'block' } },
        h('rect', {
          x: 5.6, y: 5.6, width: 7.8, height: 7.8, rx: 1.6,
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.4
        }),
        h('path', {
          d: 'M10.4 5.6V3.7A1.7 1.7 0 0 0 8.7 2H3.7A1.7 1.7 0 0 0 2 3.7v5a1.7 1.7 0 0 0 1.7 1.7h1.9',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round'
        })
      )
    }

    /** A check mark: copied confirmation. */
    function CheckGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M3 8.4 6.2 11.6 13 4.6',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round'
        })
      )
    }

    /* ------------------------------------------------------------------ */
    /* Settings page                                                       */
    /* ------------------------------------------------------------------ */

    const TOKEN_URL = '/session-utils/api/token'
    const STATE_URL = '/session-utils/api/state'
    const APPROVAL_URL = '/session-utils/api/approval'
    const REMOVE_URL = '/session-utils/api/providers/remove'
    const TOKEN_HEADER = 'x-dsh-session-utils'

    const SETTINGS = {
      section: '会话工具',
      permissions: '权限',
      providers: '提供方',
      about: '关于',
      permissionsHint: '非完全权限的会话里，这些写操作默认每次都要审批；关掉开关后不再弹审批。完全权限的会话本来就不弹。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，配置正在应用',
      saveFailed: '保存失败',
      loadFailed: '读取设置失败',
      retry: '重试',
      emptyProviders: '还没有注册除 local 以外的提供方。',
      builtIn: '内置',
      remove: '移除',
      removeFailed: '移除失败',
      capabilities: '能力',
      aboutHint: '其它插件可以通过 sessionProviders 服务注册命名空间后端，session_id 写成 <命名空间>:... 即会路由过去。',
      version: '版本',
      localNote: 'local 由本插件内置，不能移除。',
      tools: '写工具'
    }

    const SETTINGS_EN = {
      section: 'Session Utils',
      permissions: 'Permissions',
      providers: 'Providers',
      about: 'About',
      permissionsHint: 'In sessions below danger-full-access every write tool asks for approval by default. Turning a switch off removes that prompt; full-access sessions never ask.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved, applying',
      saveFailed: 'Save failed',
      loadFailed: 'Could not load settings',
      retry: 'Retry',
      emptyProviders: 'No provider is registered beyond local.',
      builtIn: 'built-in',
      remove: 'Remove',
      removeFailed: 'Remove failed',
      capabilities: 'capabilities',
      aboutHint: 'Other plugins can register a namespaced backend through the sessionProviders service; a session_id like <namespace>:... is routed to it.',
      version: 'Version',
      localNote: 'local is built in and cannot be removed.',
      tools: 'write tools'
    }

    /** Fetch JSON with the page token; a 403 clears the cached token. */
    function settingsFetch(tokenRef, url, init) {
      return (async () => {
        if (tokenRef.current === '') {
          const tokenResponse = await fetch(TOKEN_URL, { cache: 'no-store' })
          if (!tokenResponse.ok) throw new Error(`token HTTP ${tokenResponse.status}`)
          const tokenBody = await tokenResponse.json()
          if (typeof tokenBody?.token !== 'string' || tokenBody.token === '') throw new Error('missing token')
          tokenRef.current = tokenBody.token
        }
        const headers = { ...(init?.headers ?? {}), [TOKEN_HEADER]: tokenRef.current }
        const response = await fetch(url, { ...init, headers })
        const body = await response.json().catch(() => ({}))
        if (response.status === 403) {
          tokenRef.current = ''
          throw new Error('forbidden')
        }
        if (!response.ok) throw new Error(typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`)
        return body
      })()
    }

    const TAB_STYLE = (active) => ({
      border: 'none',
      borderBottom: `2px solid ${active ? 'var(--dsw-alias-state-business-primary, #2f5fc4)' : 'transparent'}`,
      background: 'transparent',
      color: active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
      font: 'inherit',
      fontSize: 13,
      fontWeight: active ? 600 : 400,
      padding: '8px 12px',
      cursor: 'pointer'
    })

    /**
     * The Session Utils settings page: horizontal tabs for approvals,
     * providers, and about.
     *
     * @param {{ t?: (key: string) => string }} props - slot props plus locale.
     */
    function SettingsPage(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => SETTINGS[key] ?? key
      const [tab, setTab] = React.useState('permissions')
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [saved, setSaved] = React.useState('')
      const tokenRef = React.useRef('')

      const load = React.useCallback(() => {
        setError('')
        settingsFetch(tokenRef, STATE_URL).then(
          (body) => { setState(body); setSaved('') },
          (err) => setError(`${t('loadFailed')}: ${String(err?.message ?? err)}`)
        )
      }, [t])

      React.useEffect(() => { load() }, [load])

      const toggle = (name) => {
        setSaved('')
        setState((current) => current === null ? current : {
          ...current,
          approval: current.approval.map((tool) => tool.name === name ? { ...tool, approval: !tool.approval } : tool)
        })
      }

      const save = async () => {
        if (state === null || busy) return
        setBusy(true)
        setError('')
        setSaved('')
        try {
          const skips = state.approval.filter((tool) => tool.approval === false).map((tool) => tool.name)
          await settingsFetch(tokenRef, APPROVAL_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ skips })
          })
          setSaved(t('saved'))
          setTimeout(load, 1000)
        } catch (err) {
          setError(`${t('saveFailed')}: ${String(err?.message ?? err)}`)
        } finally {
          setBusy(false)
        }
      }

      const removeProvider = async (namespace) => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          const body = await settingsFetch(tokenRef, REMOVE_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ namespace })
          })
          setState((current) => current === null ? current : { ...current, providers: body.providers })
        } catch (err) {
          setError(`${t('removeFailed')}: ${String(err?.message ?? err)}`)
        } finally {
          setBusy(false)
        }
      }

      const tabs = [
        ['permissions', t('permissions')],
        ['providers', t('providers')],
        ['about', t('about')]
      ]

      const panel = (() => {
        if (state === null) {
          return h('div', { style: { padding: '18px 0', color: 'var(--dsw-alias-label-secondary)' } }, error === '' ? '…' : error)
        }
        if (tab === 'providers') {
          return h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 12 } },
            state.providers.map((provider) => h(
              'div',
              {
                key: provider.namespace,
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '10px 12px',
                  border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))',
                  borderRadius: 10
                }
              },
              h(
                'div',
                { style: { flex: 1, minWidth: 0 } },
                h('div', { style: { fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis' } }, `${provider.namespace}:`),
                h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginTop: 2 } },
                  `${provider.title} · ${t('capabilities')}: ${provider.capabilities.length}`)
              ),
              provider.builtIn
                ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))', borderRadius: 6, padding: '1px 6px' } }, t('builtIn'))
                : h('button', {
                    type: 'button',
                    disabled: busy,
                    onClick: () => Promise.resolve().then(() => removeProvider(provider.namespace)),
                    style: {
                      border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))',
                      background: 'transparent',
                      color: 'var(--dsw-alias-state-error-primary)',
                      borderRadius: 7,
                      padding: '3px 9px',
                      font: 'inherit',
                      fontSize: 12,
                      cursor: busy ? 'default' : 'pointer'
                    }
                  }, t('remove'))
            )),
            state.providers.length <= 1 ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, t('emptyProviders')) : null,
            h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, t('localNote'))
          )
        }
        if (tab === 'about') {
          return h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 12, fontSize: 13 } },
            h('div', null, `${t('version')}: ${state.version ?? '0.0.0'}`),
            h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `${t('tools')}: ${state.approval.length}`),
            h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('aboutHint'))
          )
        }
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 12 } },
          h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, t('permissionsHint')),
          state.approval.map((tool) => h(
            'label',
            {
              key: tool.name,
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '9px 12px',
                border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))',
                borderRadius: 10,
                cursor: 'pointer'
              }
            },
            h('input', {
              type: 'checkbox',
              checked: tool.approval !== false,
              onChange: () => toggle(tool.name)
            }),
            h('span', { style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12.5, flex: 1 } }, tool.name),
            h('span', { style: { fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' } },
              tool.approval === false ? 'off' : 'ask')
          )),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10 } },
            h('button', {
              type: 'button',
              disabled: busy,
              onClick: () => Promise.resolve().then(() => save()),
              style: {
                border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))',
                background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.12))',
                color: 'var(--dsw-alias-label-primary)',
                borderRadius: 8,
                padding: '5px 14px',
                font: 'inherit',
                fontSize: 12.5,
                cursor: busy ? 'default' : 'pointer'
              }
            }, busy ? t('saving') : t('save')),
            saved === '' ? null : h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' } }, saved),
            error === '' ? null : h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' } }, error),
            h('button', {
              type: 'button',
              onClick: () => { setError(''); load() },
              style: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', font: 'inherit', fontSize: 12, cursor: 'pointer' }
            }, t('retry'))
          )
        )
      })()

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h(
          'div',
          { role: 'tablist', style: { display: 'flex', gap: 2, borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))' } },
          tabs.map(([id, label]) => h('button', {
            key: id,
            type: 'button',
            role: 'tab',
            'aria-selected': tab === id,
            onClick: () => setTab(id),
            style: TAB_STYLE(tab === id)
          }, label))
        ),
        panel
      )
    }

    /**
     * The composer control.
     *
     * @param {{ sessionId?: string, t?: (key: string) => string }} props - slot props.
     */
    function SessionIdCopy(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const t = typeof props.t === 'function' ? props.t : (key) => FALLBACK[key] ?? key
      const [state, setState] = React.useState('idle')
      const [hover, setHover] = React.useState(false)

      React.useEffect(() => {
        if (state === 'idle') return undefined
        const timer = setTimeout(() => setState('idle'), 1600)
        return () => clearTimeout(timer)
      }, [state])

      const label = state === 'copied' ? t('copied') : state === 'failed' ? t('failed') : t('copy')
      const text = state === 'copied' ? t('copied') : state === 'failed' ? t('failed') : t('button')
      const color = state === 'failed'
        ? 'var(--dsw-alias-state-error-primary)'
        : state === 'copied'
          ? 'var(--dsw-alias-state-success-primary)'
          : 'var(--dsw-alias-label-secondary)'

      const onClick = (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (sessionId.length === 0) return
        Promise.resolve()
          .then(() => copyText(sessionId))
          .then(() => setState('copied'), () => setState('failed'))
      }

      return h(
        'button',
        {
          type: 'button',
          title: `${label}\n${sessionId}`,
          'aria-label': label,
          onClick,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 26,
            maxWidth: 132,
            padding: '0 8px',
            border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))',
            borderRadius: 7,
            background: hover ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.12))' : 'transparent',
            color,
            font: 'inherit',
            fontSize: 12,
            lineHeight: 1,
            cursor: 'pointer',
            userSelect: 'none',
            transition: 'background 120ms ease, color 120ms ease'
          }
        },
        state === 'copied' ? h(CheckGlyph) : h(CopyGlyph),
        h(
          'span',
          {
            style: {
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              letterSpacing: '0.01em'
            }
          },
          text
        )
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const locale = ctx.get('locale')
        if (locale !== undefined && typeof locale.register === 'function') {
          const dict = {
            button: '会话 ID',
            copy: '复制会话 ID',
            copied: '已复制',
            failed: '复制失败'
          }
          const en = {
            button: 'Session ID',
            copy: 'Copy session ID',
            copied: 'Copied',
            failed: 'Copy failed'
          }
          Object.assign(dict, SETTINGS)
          Object.assign(en, SETTINGS_EN)
          ctx.effect(() => locale.register('session-utils', 'zh', dict))
          ctx.effect(() => locale.register('session-utils', 'zh-CN', dict))
          ctx.effect(() => locale.register('session-utils', 'en', en))
          ctx.effect(() => locale.register('session-utils', 'en-US', en))
        }
        const t = locale !== undefined && typeof locale.bind === 'function'
          ? locale.bind('session-utils')
          : undefined

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'session-utils-id-copy',
          order: 10
        }, (props) => h(SessionIdCopy, { ...props, ...(t === undefined ? {} : { t }) })))

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'session-utils',
          order: 22,
          label: () => (t === undefined ? SETTINGS.section : t('section'))
        }, (props) => h(SettingsPage, { ...props, ...(t === undefined ? {} : { t }) })))
      }
    }
  }
})
