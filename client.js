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
      }
    }
  }
})
