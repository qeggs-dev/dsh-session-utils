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

    // The official settings switch, when this deployment provides it; otherwise
    // the General tab falls back to a plain button-styled toggle.
    let OfficialSwitch
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
      if (primitives !== null && typeof primitives === 'object' && typeof primitives.Switch === 'function') {
        OfficialSwitch = primitives.Switch
      }
    } catch {
      // No shared primitives module: keep the fallback.
    }

    // Official primitives used by the keyed ToolViews. The client package may
    // expose them at either its root or its /client subpath depending on how
    // the host aliases the shared browser table; prefer the root that the
    // Switch lookup above already uses, and fall back to /client.
    let Primitives = {}
    try {
      Primitives = require('@deepseek-ai/dsh-client-ui-primitives') || {}
    } catch {
      // Keep the empty bag; every ToolView still renders its text sections.
    }
    if (!primitiveComponent(Primitives.DisclosureRow)) {
      try {
        const clientPrimitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
        if (primitiveComponent(clientPrimitives?.DisclosureRow)) Primitives = clientPrimitives
      } catch {
        // No /client subpath: keep the root bag.
      }
    }

/** React.memo and forwardRef components are objects rather than functions. */
    function primitiveComponent(value) {
      return typeof value === 'function' || (typeof value === 'object' && value !== null)
    }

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
    const GENERAL_URL = '/session-utils/api/general'
    const TOOLS_URL = '/session-utils/api/tools'
    const REMOVE_URL = '/session-utils/api/providers/remove'
    const TOKEN_HEADER = 'x-dsh-session-utils'

    /**
     * Host endpoints behind the four ported composer controls. The gate state
     * and the continue trigger live in this plugin's Host half now, so their
     * paths moved under `/session-utils/api`. State is pushed over the shared
     * SSE stream; POST actions carry the page token above.
     */
    const PAUSE_SET_URL = '/session-utils/api/pause/set'
    const WAIT_CANCEL_URL = '/session-utils/api/wait/cancel'
    const WAIT_BACKGROUND_URL = '/session-utils/api/wait/background'
    const TOOL_BACKGROUND_URL = '/session-utils/api/tool/background'
    const CONTINUE_TRIGGER_URL = '/session-utils/api/continue/trigger'
    const LIVE_EVENTS_URL = '/session-utils/api/events'
    const USAGE_URL = '/session-utils/api/usage'
    const CAPABILITIES_URL = '/session-utils/api/capabilities'
    const PROVIDER_TARGETS_URL = '/session-utils/api/providers/targets'
    const PROVIDER_CONFIG_URL = '/session-utils/api/providers/config'
    const PROVIDER_TEST_URL = '/session-utils/api/providers/test'
    const PROVIDER_SESSIONS_URL = '/session-utils/api/providers/sessions'

    /**
     * Shared token cache for the composer controls' POST actions. One cache
     * avoids re-minting the token per control; a 403 clears it exactly as it
     * does for the settings page. Live state arrives over the SSE feed below.
     */
    const API_TOKEN = { current: '' }

    const SETTINGS = {
      section: '会话工具',
      general: '常规',
      permissions: '工具列表',
      toolEnabled: '启用',
      toolApproval: '审批',
      toolOff: '未注册',
      toolDetails: '详情',
      toolDescription: '描述',
      toolParameters: '参数 schema',
      toolReturns: '返回 schema',
      providers: '提供方',
      about: '关于',
      generalHint: '这些值可以直接修改，保存后立即生效，并持久化到当前 profile 的 session-utils.json。',
      switchOn: '开',
      switchOff: '关',
      allowCrossWorkspace: '允许跨工作区操作（allowCrossWorkspace）',
      markSender: '发送消息时加「[来自会话 …]」前缀（markSender）',
      waitTimeout: '隐式等待上限 ms（waitTimeoutMs）',
      wakeGrace: '唤醒宽限 ms（wakeGraceMs）',
      maxListed: 'session_list 默认行数（maxListedSessions）',
      maxChars: 'session_wait 字符预算（maxChars）',
      workspaceTasks: '启用工作区任务板（workspaceTasksEnabled）',
      toolShell: '工具调用中间层（可关闭，关闭后恢复普通调用）',
      allowCrossSessionApproval: '允许会话之间通过审批（session_approval_pass）',
      maxTasksPerBoard: '工作区任务板上限（maxTasksPerBoard）',
      maxSearchScan: '搜索扫描预算默认值（maxSearchScan）',
      maxUsageSessions: '用量统计会话上限（maxUsageSessions）',
      permissionsHint: '工具按用途分组：每组标题行的两个开关可批量启用/停用整组或批量设置整组审批；点击组标题展开查看单个工具。左列开关决定工具是否注册（关闭后模型看不到它，立即生效），右列是审批开关（点击保存后生效）。高危的永久删除工具（session_remove / session_remove_archived）默认关闭，需手动启用。悬停名称可看描述，点击名称展开参数与返回 schema。',
      expandAll: '全部展开',
      collapseAll: '全部收起',
      groupEnabled: '批量启用/停用本组',
      groupApproval: '批量设置本组审批',
      groupSessionRead: '会话查询',
      groupSessionManage: '会话管理',
      groupWorkspace: '工作区',
      groupBoard: '工作区任务板',
      groupDanger: '永久删除（高危）',
    groupArchive: '归档',
      groupDocs: '文档',
      groupApprovals: '审批',
      groupOther: '其他',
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
      tools: '工具',
      providerConfigured: '已配置',
      providerBack: '返回提供方',
      providerNotFound: '该提供方已不再注册。',
      providerNamespace: '命名空间',
      providerTitle: '标题',
      providerSshDshcliSettings: 'SSH + DSH CLI 设置',
      providerSshDshcliHint: '复用 dsh-ssh 已保存的目标：鉴权、主机密钥校验与 SSH 通信由 dsh-ssh 负责。远端通过 dsh CLI 与会话存储执行操作；远端需要 node（Node 24+）和 dsh。',
      providerTarget: 'SSH 目标',
      providerTargetChoose: '请选择已保存的 dsh-ssh 目标',
      providerTargetMissing: '还没有已保存的 dsh-ssh 目标；请先在 dsh-ssh 设置里添加并保存目标。',
      providerTargetNoCredential: '（缺少凭据）',
      providerTargetsFailed: '读取 dsh-ssh 目标失败',
      providerCommandPrefix: '远端命令前缀（可选）',
      providerCommandPrefixHint: '执行远端 dsh / node 前加的前缀，例如 docker exec -i dsh-web；留空表示直接在目标主机执行。',
      providerDshHome: '远端 DSH 主目录（可选）',
      providerDshHomeHint: '默认 ~/.dsh；若远端设置了 DSH_HOME，可在这里填写。',
      providerSave: '保存配置',
      providerTest: '测试连接',
      providerTesting: '测试中…',
      providerTestOk: '连接成功',
      providerTestFailed: '连接测试失败',
      providerSessions: '远端会话',
      providerSessionsHint: '在 session_* 工具里用 ssh-dshcli:<会话 id> 操作远端会话。',
      providerSessionsRefresh: '刷新',
      providerSessionsEmpty: '远端还没有会话。',
      providerSessionsLoading: '读取中…',
      providerSessionsFailed: '读取远端会话失败',
      sshDshcliNeedsDshSsh: 'ssh-dshcli 提供方仅在安装并启用 dsh-ssh 插件后可用（复用 dsh-ssh 的鉴权与 SSH 通信）。'
    }

    const SETTINGS_EN = {
      section: 'Session Utils',
      general: 'General',
      permissions: 'Tool list',
      toolEnabled: 'Enabled',
      toolApproval: 'Approval',
      toolOff: 'Not registered',
      toolDetails: 'Details',
      toolDescription: 'Description',
      toolParameters: 'Parameters schema',
      toolReturns: 'Returns schema',
      providers: 'Providers',
      about: 'About',
      generalHint: 'These values apply immediately when saved and persist in this profile\'s session-utils.json.',
      features: 'Features',
      limits: 'Limits',
      features: '功能开关',
      limits: '阈值与限制',
      switchOn: 'On',
      switchOff: 'Off',
      allowCrossWorkspace: 'Allow operations across workspaces (allowCrossWorkspace)',
      markSender: 'Prefix sent messages with "[from session …]" (markSender)',
      waitTimeout: 'Implicit wait cap in ms (waitTimeoutMs)',
      wakeGrace: 'Wake grace in ms (wakeGraceMs)',
      maxListed: 'Default session_list rows (maxListedSessions)',
      maxChars: 'session_wait character budget (maxChars)',
      workspaceTasks: 'Enable the workspace task board (workspaceTasksEnabled)',
      toolShell: 'Tool-call shell (turn off to restore ordinary calls)',
      allowCrossSessionApproval: 'Allow sessions to pass each other approvals (session_approval_pass)',
      maxTasksPerBoard: 'Workspace task board cap (maxTasksPerBoard)',
      maxSearchScan: 'Default search scan budget (maxSearchScan)',
      maxUsageSessions: 'Usage total session cap (maxUsageSessions)',
      permissionsHint: 'Tools are grouped by purpose: the two switches in each group header enable/disable or set approval for the whole group; click a group title to expand its tools. The left switch controls registration (off means the model cannot see it; applied immediately), the right switch controls approval (applied after Save). High-risk permanent removal tools (session_remove / session_remove_archived) are off by default and must be enabled manually. Toggle and save; full-access sessions never ask.',
      expandAll: 'Expand all',
      collapseAll: 'Collapse all',
      groupEnabled: 'Enable/disable this group',
      groupApproval: 'Set approval for this group',
      groupSessionRead: 'Session queries',
      groupSessionManage: 'Session management',
      groupWorkspace: 'Workspaces',
      groupBoard: 'Workspace task board',
      groupDanger: 'Permanent removal (high risk)',
    groupArchive: 'Archived',
      groupDocs: 'Documentation',
      groupApprovals: 'Approvals',
      groupOther: 'Other',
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
      tools: 'tools',
      providerConfigured: 'configured',
      providerBack: 'Back to providers',
      providerNotFound: 'This provider is no longer registered.',
      providerNamespace: 'Namespace',
      providerTitle: 'Title',
      providerSshDshcliSettings: 'SSH + DSH CLI settings',
      providerSshDshcliHint: 'Reuses saved dsh-ssh targets: dsh-ssh owns authentication, host-key checks and SSH transport. Remote operations run through the remote dsh CLI and session store; the target needs node (Node 24+) and dsh.',
      providerTarget: 'SSH target',
      providerTargetChoose: 'Choose a saved dsh-ssh target',
      providerTargetMissing: 'No saved dsh-ssh target yet; add and save one in the dsh-ssh settings first.',
      providerTargetNoCredential: '(credential missing)',
      providerTargetsFailed: 'Could not load dsh-ssh targets',
      providerCommandPrefix: 'Remote command prefix (optional)',
      providerCommandPrefixHint: 'Prefix placed before remote dsh / node, e.g. docker exec -i dsh-web; leave empty to run directly on the host.',
      providerDshHome: 'Remote DSH home (optional)',
      providerDshHomeHint: 'Defaults to ~/.dsh; set this when the remote DSH_HOME differs.',
      providerSave: 'Save configuration',
      providerTest: 'Test connection',
      providerTesting: 'Testing…',
      providerTestOk: 'Connection OK',
      providerTestFailed: 'Connection test failed',
      providerSessions: 'Remote sessions',
      providerSessionsHint: 'Use ssh-dshcli:<session id> in session_* tools to operate a remote session.',
      providerSessionsRefresh: 'Refresh',
      providerSessionsEmpty: 'No remote sessions yet.',
      providerSessionsLoading: 'Loading…',
      providerSessionsFailed: 'Could not read remote sessions',
      sshDshcliNeedsDshSsh: 'The ssh-dshcli provider is available only while the dsh-ssh plugin is installed and enabled (it supplies authentication and SSH transport).'
    }

    /**
     * Tool-list groups shown on the settings page. Tools not listed in any
     * group fall into the trailing "Other" group, so future tools stay visible.
     * The master switches in each group header batch-update every member.
     */
    const TOOL_GROUPS = Object.freeze([
      {
        id: 'session-read',
        labelKey: 'groupSessionRead',
        tools: Object.freeze([
          'session_list', 'session_exists', 'session_info', 'session_active', 'session_subagent_list',
          'session_last_step', 'session_search', 'session_search_stream_start', 'session_search_stream_next',
          'session_search_stream_cancel', 'session_history', 'session_state', 'session_queue',
          'session_projections', 'session_command_list', 'session_total_usage', 'session_model_catalog'
        ])
      },
      {
        id: 'session-manage',
        labelKey: 'groupSessionManage',
        tools: Object.freeze([
          'session_create', 'session_set_info', 'session_model', 'session_send',
          'session_wait', 'session_cancel_sleep', 'session_cancel_wait', 'session_cancel',
          'session_stop', 'session_jump_wait', 'session_acquiesce_and_continue', 'session_pin',
          'session_pause', 'session_background',
          'session_mark', 'session_reorder', 'session_ungroup', 'session_fork', 'session_move',
          'session_archive', 'session_unarchive', 'session_export', 'session_import',
          'session_access', 'session_queue_update', 'session_command_run', 'session_attachment'
        ])
      },
      {
        id: 'workspace',
        labelKey: 'groupWorkspace',
        tools: Object.freeze([
          'workspace_list', 'workspace_resolve', 'workspace_info', 'workspace_check_resources',
          'workspace_create', 'workspace_rename', 'workspace_delete', 'workspace_move',
          'workspace_update_environment', 'workspace_initialize_default', 'workspace_archive_sessions'
        ])
      },
      {
        id: 'board',
        labelKey: 'groupBoard',
        tools: Object.freeze([
          'workspace_team_task_list', 'workspace_team_task_get', 'workspace_team_task_create',
          'workspace_team_task_update', 'workspace_team_task_archive'
        ])
      },
      {
        id: 'docs',
        labelKey: 'groupDocs',
        tools: Object.freeze(['session_utils_docs', 'session_utils_tools'])
      },
      {
        id: 'approvals',
        labelKey: 'groupApprovals',
        tools: Object.freeze(['session_approval_pass'])
      },
      {
        id: 'archive',
        labelKey: 'groupArchive',
        tools: Object.freeze(['session_compact'])
      },
      {
        id: 'danger',
        labelKey: 'groupDanger',
        tools: Object.freeze(['session_remove', 'session_remove_archived'])
      }
    ])

    /** Group id for one tool name; unknown tools go to "other". */
    function toolGroupOf(name) {
      for (const group of TOOL_GROUPS) {
        if (group.tools.includes(name)) return group.id
      }
      return 'other'
    }

    /** Partition the settings tool rows into ordered non-empty groups. */
    function groupTools(tools) {
      const buckets = new Map(TOOL_GROUPS.map((group) => [group.id, []]))
      const other = []
      for (const tool of Array.isArray(tools) ? tools : []) {
        if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string') continue
        const owner = toolGroupOf(tool.name)
        if (owner === 'other') other.push(tool)
        else buckets.get(owner).push(tool)
      }
      const groups = TOOL_GROUPS
        .map((group) => ({ id: group.id, labelKey: group.labelKey, tools: buckets.get(group.id) }))
        .filter((group) => group.tools.length > 0)
      if (other.length > 0) groups.push({ id: 'other', labelKey: 'groupOther', tools: other })
      return groups
    }

    /** Full tool-enable map for the tools endpoint with one group's members overridden. */
    function groupToolsPayload(approval, group, enabled) {
      const tools = Object.fromEntries((Array.isArray(approval) ? approval : [])
        .filter((tool) => tool !== null && typeof tool === 'object' && typeof tool.name === 'string')
        .map((tool) => [tool.name, tool.enabled !== false]))
      const names = new Set(group.tools.map((tool) => tool.name))
      for (const name of names) tools[name] = enabled === true
      return tools
    }

    /** True when a batch switch should turn members on (any member is off). */
    function groupTurningOn(tools, field) {
      return (Array.isArray(tools) ? tools : []).some((tool) => tool[field] === false)
    }

    /* ------------------------------------------------------------------ */
    /* Dictionaries of the ported composer controls                        */
    /*                                                                     */
    /* They are merged into the plugin's single `session-utils` namespace   */
    /* and every key carries the source control's own prefix, so the four   */
    /* original plugins' texts stay verbatim and cannot collide.            */
    /* ------------------------------------------------------------------ */

    /** The pause switch, ported from `@local/dsh-agent-stop`. */
    const PAUSE_ZH = {
      'pause.pause': '暂停',
      'pause.arming': '暂停中',
      'pause.held': '已挂起',
      'pause.paused': '已暂停',
      'pause.busy': '正在切换…',
      'pause.failed': '切换失败',
      'pause.switchName': '暂停 Agent 循环',
      'pause.pauseHint': '暂停 Agent 循环：在下一执行步骤开始前挂起，当前回合保持开启',
      'pause.armedHint': '正在暂停：当前步骤（含已启动的工具调用）执行完毕后挂起，当前回合保持开启',
      'pause.heldHint': '循环已挂起于步骤边界，当前回合保持开启；点击继续执行',
      'pause.idleHint': '已暂停：下一条消息将在其首个步骤边界处挂起；点击解除'
    }

    const PAUSE_EN = {
      'pause.pause': 'Pause',
      'pause.arming': 'Pausing',
      'pause.held': 'Suspended',
      'pause.paused': 'Paused',
      'pause.busy': 'Switching…',
      'pause.failed': 'Failed',
      'pause.switchName': 'Pause agent loop',
      'pause.pauseHint': 'Pause the agent loop: it is suspended before the next step, and the current turn stays open',
      'pause.armedHint': 'Pausing: the current step, including tool calls already running, completes before the loop is suspended; the turn stays open',
      'pause.heldHint': 'The loop is suspended at a step boundary and the turn stays open. Click to resume',
      'pause.idleHint': 'Paused: the next message is suspended at its first step boundary. Click to release'
    }

    /** The split continue/acquiesce control, ported from `@local/dsh-continue-task`. */
    const CONTINUE_ZH = {
      'continue.continue': '继续',
      'continue.acquiesce': '默许',
      'continue.continueTitle': '让它接着做下去（不回答它刚才的问题）',
      'continue.acquiesceTitle': '接受它刚才的提问 / 方案，按它说的执行',
      'continue.busy': '发送中',
      'continue.sent': '已发送',
      'continue.failed': '失败'
    }

    const CONTINUE_EN = {
      'continue.continue': 'Continue',
      'continue.acquiesce': 'Approve',
      'continue.continueTitle': 'Carry on with the work in progress (answers nothing it asked)',
      'continue.acquiesceTitle': 'Accept what it last proposed and carry that out',
      'continue.busy': 'Sending',
      'continue.sent': 'Sent',
      'continue.failed': 'Failed'
    }

    /** The blocking-wait interruption button, ported from `@local/dsh-job-wait`. */
    const WAIT_ZH = {
      'wait.button.label': '打断等待',
      'wait.button.busy': '正在打断',
      'wait.button.failed': '打断失败',
      'wait.button.hint': '结束这次阻塞等待；正在等的东西继续跑',
      'wait.button.hintMany': '结束这 {count} 个阻塞等待；正在等的东西继续跑',
      'wait.background.label': '转后台',
      'wait.background.busy': '正在转',
      'wait.background.failed': '转后台失败',
      'wait.background.hint': '把这个等待转成伪后台任务，让这一轮继续跑；结束后结果会作为消息送回',
      'wait.background.toolHint': '把当前工具调用转到后台，让这一轮继续；结果会作为消息送回'
    }

    const WAIT_EN = {
      'wait.button.label': 'Interrupt wait',
      'wait.button.busy': 'Interrupting',
      'wait.button.failed': 'Interrupt failed',
      'wait.button.hint': 'End this blocking wait; the work behind it keeps running',
      'wait.button.hintMany': 'End these {count} blocking waits; the work behind them keeps running',
      'wait.background.label': 'Background',
      'wait.background.busy': 'Moving',
      'wait.background.failed': 'Failed',
      'wait.background.hint': 'Move this wait to a pseudo-background task and let the turn continue; the result arrives as a message',
      'wait.background.toolHint': 'Move the running tool call to the background and let the turn continue; its result arrives as a message'
    }

    /** The dock's grand token total, ported from `@local/dsh-usage-total`. */
    const USAGE_ZH = {
      'usage.pill.total': '总计 {value}',
      'usage.pill.aria': '总用量 {value} tok（主会话 + 子代理）',
      'usage.dialog.title': 'Token 总用量',
      'usage.dialog.main': '主会话',
      'usage.dialog.subagents': '子代理（{count} 个）',
      'usage.dialog.subagentsRunning': '子代理（{count} 个 · 运行中 {running}）',
      'usage.dialog.total': '合计',
      'usage.dialog.pending': '其中 {count} 个尚无用量记录',
      'usage.dialog.note': '包含本会话与全部子代理，含嵌套子代理',
      // The shared common vocabulary carries `number.thousand`/`number.million`
      // but not the digit separator, so this namespace owns its own.
      'usage.tokens.groupSeparator': ','
    }

    const USAGE_EN = {
      'usage.pill.total': 'Total {value}',
      'usage.pill.aria': 'Total usage {value} tok (main session + subagents)',
      'usage.dialog.title': 'Total token usage',
      'usage.dialog.main': 'Main session',
      'usage.dialog.subagents': 'Subagents ({count})',
      'usage.dialog.subagentsRunning': 'Subagents ({count} · {running} running)',
      'usage.dialog.total': 'Total',
      'usage.dialog.pending': '{count} without recorded usage yet',
      'usage.dialog.note': 'Includes this session and all of its subagents, nested ones included',
      'usage.tokens.groupSeparator': ','
    }

    /** Human-facing labels and summaries for the keyed session-utils ToolViews. */
    const TOOLVIEW_ZH = {
      'tv.title.workspace_list': '工作区列表',
      'tv.title.workspace_create': '创建工作区',
      'tv.title.workspace_rename': '重命名工作区',
      'tv.title.workspace_delete': '删除工作区',
      'tv.title.workspace_move': '调整工作区顺序',
      'tv.title.session_mark': '标记会话已读状态',
      'tv.title.session_info': '会话信息',
      'tv.title.session_list': '会话列表',
      'tv.title.session_active': '运行中的会话',
      'tv.title.session_stop': '强制停止会话',
      'tv.title.session_cancel': '取消当前轮次',
      'tv.title.session_acquiesce_and_continue': '继续目标任务',
      'tv.title.session_jump_wait': '结束等待',
      'tv.title.session_pause': '暂停 Agent 循环',
      'tv.title.session_background': '等待与工具转后台',
      'tv.title.session_model_catalog': '模型目录',
      'tv.title.session_last_step': '最近会话事件',
      'tv.title.session_total_usage': '会话用量',
      'tv.title.session_subagent_list': '子代理列表',
      'tv.title.session_search': '搜索会话',
      'tv.title.session_search_stream_start': '启动流式搜索',
      'tv.title.session_search_stream_next': '读取下一批搜索结果',
      'tv.title.session_search_stream_cancel': '取消流式搜索',
      'tv.title.session_exists': '检查会话',
      'tv.title.session_create': '创建会话',
      'tv.title.session_set_info': '更新会话信息',
      'tv.title.session_model': '模型设置',
      'tv.title.session_compact': '压缩上下文',
      'tv.title.session_send': '发送会话消息',
      'tv.title.session_wait': '等待会话回复',
      'tv.title.session_cancel_sleep': '取消 sleep',
      'tv.title.session_cancel_wait': '取消等待',
'tv.title.session_archive': '归档会话',
'tv.title.session_unarchive': '取消归档会话',
'tv.title.session_remove': '永久移除会话',
'tv.title.session_remove_archived': '清理已归档会话',
'tv.title.session_history': '会话历史',
'tv.title.session_state': '会话状态',
'tv.title.session_projections': '会话投影',
'tv.title.session_queue': '会话队列',
'tv.title.session_queue_update': '修改会话队列',
'tv.title.session_command_list': '斜杠命令列表',
'tv.title.session_command_run': '执行斜杠命令',
'tv.title.session_attachment': '导出图片附件',
'tv.title.session_reorder': '调整会话顺序',
'tv.title.session_ungroup': '取消会话分组',
'tv.title.session_pin': '置顶会话',
'tv.title.workspace_archive_sessions': '归档工作区会话',
'tv.title.session_fork': '分叉会话',
'tv.title.session_move': '移动会话',
'tv.title.workspace_resolve': '解析工作区',
'tv.title.workspace_info': '工作区详情',
'tv.title.workspace_check_resources': '检查工作区目录',
'tv.title.workspace_update_environment': '更新工作区环境',
'tv.title.workspace_initialize_default': '初始化默认工作区',
      'tv.title.session_access': '修改会话权限',
      'tv.title.session_export': '导出会话',
      'tv.title.session_import': '导入会话',
      'tv.title.workspace_team_task_create': '创建任务',
      'tv.title.workspace_team_task_get': '查看任务',
      'tv.title.workspace_team_task_list': '任务列表',
      'tv.title.workspace_team_task_update': '更新任务',
      'tv.title.workspace_team_task_archive': '归档任务',
      'tv.title.session_approval_pass': '处理跨会话审批',
      'tv.title.session_utils_docs': 'Session Utils 概念',
      'tv.title.session_utils_tools': '插件工具列表',
      'tv.noDescription': '未提供操作描述',
      'tv.inspect': '检查',
      'tv.input': '输入',
      'tv.output': '输出',
      'tv.more': '… 另有 {count} 个字符',
      'tv.preparing': '准备中…',
      'tv.statusPreparing': '正在准备调用',
      'tv.statusRunning': '调用运行中',
      'tv.statusError': '调用失败',
      'tv.statusStopped': '调用已停止'
    }

    const TOOLVIEW_EN = {
      'tv.title.workspace_list': 'Workspaces',
      'tv.title.workspace_create': 'Create workspace',
      'tv.title.workspace_rename': 'Rename workspace',
      'tv.title.workspace_delete': 'Delete workspace',
      'tv.title.workspace_move': 'Reorder workspaces',
      'tv.title.session_mark': 'Mark session read state',
      'tv.title.session_info': 'Session info',
      'tv.title.session_list': 'List sessions',
      'tv.title.session_active': 'Running sessions',
      'tv.title.session_stop': 'Stop session',
      'tv.title.session_cancel': 'Cancel current turn',
      'tv.title.session_acquiesce_and_continue': 'Continue task',
      'tv.title.session_jump_wait': 'End waits',
      'tv.title.session_pause': 'Pause agent loop',
      'tv.title.session_background': 'Background waits and tools',
      'tv.title.session_model_catalog': 'Model catalog',
      'tv.title.session_last_step': 'Recent session events',
      'tv.title.session_total_usage': 'Session usage',
      'tv.title.session_subagent_list': 'List subagents',
      'tv.title.session_search': 'Search sessions',
      'tv.title.session_search_stream_start': 'Start streamed search',
      'tv.title.session_search_stream_next': 'Read next search batch',
      'tv.title.session_search_stream_cancel': 'Cancel streamed search',
      'tv.title.session_exists': 'Check session',
      'tv.title.session_create': 'Create session',
      'tv.title.session_set_info': 'Update session info',
      'tv.title.session_model': 'Model settings',
      'tv.title.session_compact': 'Compact context',
      'tv.title.session_send': 'Send session message',
      'tv.title.session_wait': 'Wait for session reply',
      'tv.title.session_cancel_sleep': 'Cancel sleep',
      'tv.title.session_cancel_wait': 'Cancel waits',
'tv.title.session_archive': 'Archive session',
'tv.title.session_unarchive': 'Unarchive session',
'tv.title.session_remove': 'Remove session permanently',
'tv.title.session_remove_archived': 'Remove archived sessions',
'tv.title.session_history': 'Session history',
'tv.title.session_state': 'Session state',
'tv.title.session_projections': 'Session projections',
'tv.title.session_queue': 'Session queue',
'tv.title.session_queue_update': 'Update session queue',
'tv.title.session_command_list': 'List slash commands',
'tv.title.session_command_run': 'Run slash command',
'tv.title.session_attachment': 'Export image attachment',
'tv.title.session_reorder': 'Reorder sessions',
'tv.title.session_ungroup': 'Ungroup session',
'tv.title.session_pin': 'Pin session',
'tv.title.workspace_archive_sessions': 'Archive workspace sessions',
'tv.title.session_fork': 'Fork session',
'tv.title.session_move': 'Move session',
'tv.title.workspace_resolve': 'Resolve workspace',
'tv.title.workspace_info': 'Workspace details',
'tv.title.workspace_check_resources': 'Check workspace directories',
'tv.title.workspace_update_environment': 'Update workspace environment',
'tv.title.workspace_initialize_default': 'Initialize default workspace',
      'tv.title.session_access': 'Change session access',
      'tv.title.session_export': 'Export session',
      'tv.title.session_import': 'Import session',
      'tv.title.workspace_team_task_create': 'Create task',
      'tv.title.workspace_team_task_get': 'Read task',
      'tv.title.workspace_team_task_list': 'List tasks',
      'tv.title.workspace_team_task_update': 'Update task',
      'tv.title.workspace_team_task_archive': 'Archive task',
      'tv.title.session_approval_pass': 'Answer cross-session approval',
      'tv.title.session_utils_docs': 'Session Utils concepts',
      'tv.title.session_utils_tools': 'Plugin tool list',
      'tv.noDescription': 'no description provided',
      'tv.inspect': 'Inspect',
      'tv.input': 'Input',
      'tv.output': 'Output',
      'tv.more': '… {count} more characters',
      'tv.preparing': 'Preparing…',
      'tv.statusPreparing': 'Preparing tool call',
      'tv.statusRunning': 'Tool call running',
      'tv.statusError': 'Tool call failed',
      'tv.statusStopped': 'Tool call stopped'
    }

    const PANEL_ZH = {
      'ui.panel': '会话工具',
      'ui.heading': '会话工具',
      'ui.subtitle': '管理已注册工作区，并按范围搜索会话内容。',
      'ui.tab.workspaces': '工作区',
      'ui.tab.search': '搜索会话',
      'ui.workspaces.count': '{count} 个工作区',
      'ui.workspaces.loading': '正在加载工作区…',
      'ui.workspaces.empty': '还没有注册的工作区。',
      'ui.workspaces.loadError': '无法读取工作区列表：{message}',
      'ui.workspaces.addTitle': '添加工作区',
      'ui.workspaces.addDesc': '把本机已存在的目录注册为工作区。目录路径必填，标题可选；已注册的目录会直接复用，不会重复创建。',
      'ui.workspaces.pathLabel': '目录路径',
      'ui.workspaces.pathPlaceholder': '目录绝对路径，例如 /path/to/project',
      'ui.workspaces.titleLabel': '显示标题（可选）',
      'ui.workspaces.titlePlaceholder': '留空则使用默认标题',
      'ui.workspaces.add': '添加',
      'ui.workspaces.adding': '添加中…',
      'ui.workspaces.added': '已添加工作区「{title}」。',
      'ui.workspaces.exists': '该目录已注册为工作区「{title}」。',
      'ui.workspaces.pathRequired': '请输入已存在目录的绝对路径。',
      'ui.workspaces.noPermissionCreate': '当前访问权限不允许添加工作区。',
      'ui.workspaces.installationWarning': '目录「{path}」位于 DSH 安装目录内。应用更新会整体替换该目录，其中的文件可能被删除。仍要把它注册为工作区吗？',
      'ui.workspaces.installationConfirm': '仍要添加',
      'ui.workspaces.installationCancel': '取消',
      'ui.workspaces.installationTitle': '安装目录内的工作区',
      'ui.workspaces.sessions': '{count} 个会话',
      'ui.workspaces.rename': '重命名',
      'ui.workspaces.save': '保存',
      'ui.workspaces.cancel': '取消',
      'ui.workspaces.delete': '删除',
      'ui.workspaces.deleteConfirm': '从 DSH 移除这个工作区？目录和会话日志都会保留。',
      'ui.workspaces.deleteAction': '移除工作区',
      'ui.workspaces.up': '上移',
      'ui.workspaces.down': '下移',
      'ui.workspaces.renameLabel': '工作区「{title}」的新标题',
      'ui.workspaces.renamed': '已把工作区重命名为「{title}」。',
      'ui.workspaces.moved': '已调整工作区顺序。',
      'ui.workspaces.deleted': '已移除工作区「{title}」。',
      'ui.workspaces.titleRequired': '工作区标题不能为空。',
      'ui.workspaces.failed': '操作失败：{message}',
      'ui.workspaces.footer': '删除只注销工作区，目录、会话日志与历史都会保留。',
      'ui.row.more': '更多操作',
      'ui.row.drag': '拖动以调整顺序',
      'ui.search.inputLabel': '搜索内容',
      'ui.search.placeholder': '输入要搜索的文本，例如 发布计划',
      'ui.search.submit': '搜索',
      'ui.search.searching': '搜索中…',
      'ui.search.scopeLabel': '搜索范围',
      'ui.search.workspaceLabel': '工作区范围',
      'ui.search.allWorkspaces': '全部工作区',
      'ui.search.regex': '正则表达式',
      'ui.search.regexHint': '关闭时按普通文本搜索，元字符按字面匹配；开启后按正则表达式解析。',
      'ui.search.caseSensitive': '区分大小写',
      'ui.search.includeArchived': '包含已归档会话',
      'ui.search.includeSubagents': '包含子代理会话',
      'ui.search.hint': '默认按普通文本搜索；开启「正则表达式」后可用 .*、| 等元字符。选择范围并按 Enter 搜索，结果按会话分组。',
      'ui.search.scope.title': '仅标题',
      'ui.search.scope.context': '助手输出与工具结果',
      'ui.search.scope.thinking': '思考过程',
      'ui.search.scope.tool_calls': '工具调用',
      'ui.search.scope.user_input': '用户输入',
      'ui.search.scope.context_inject': '注入的上下文',
      'ui.search.scope.non_user_input': '其他消息',
      'ui.search.scope.session_log': '整个会话日志',
      'ui.search.scopeHint.title': '只匹配会话标题。',
      'ui.search.scopeHint.context': '匹配助手的文本回复与工具结果。',
      'ui.search.scopeHint.thinking': '匹配助手的思考（reasoning）内容。',
      'ui.search.scopeHint.tool_calls': '匹配工具名与工具参数。',
      'ui.search.scopeHint.user_input': '匹配用户本人输入的消息。',
      'ui.search.scopeHint.context_inject': '匹配系统、运行时、技能等注入的上下文。',
      'ui.search.scopeHint.non_user_input': '匹配其他会话或插件发来的非用户消息。',
      'ui.search.scopeHint.session_log': '匹配所有事件类型及其原始数据，范围最广。',
      'ui.search.required': '请输入要搜索的文本。',
      'ui.search.cancel': '取消搜索',
      'ui.search.progress': '已扫描 {completed}/{total} 个会话，已找到 {found} 条匹配',
      'ui.search.partialSummary': '已找到 {sessions} 个匹配会话，仍在搜索…',
      'ui.gate.unavailable': '工具 {tool} 未注册或已停用，此功能不可用。',
      'ui.gate.approval': '工具 {tool} 需要审批，确认执行此操作？',
      'ui.gate.confirm': '确认',
      'ui.gate.cancel': '取消',
      'ui.gate.clickAgain': '需审批确认，再次点击执行',
      'ui.search.summary': '{total} 条匹配 · {returned} 条已显示 · {sessions} 个会话 · {ms} ms',
      'ui.search.truncated': '仅显示前 {returned} 条匹配。',
      'ui.search.stoppedEarly': '已达到扫描预算，结果可能不完整。',
      'ui.search.capped': '部分会话匹配过多，未收集全部匹配。',
      'ui.search.unreadable': '{count} 个会话无法读取。',
      'ui.search.empty': '所选搜索范围内没有匹配。',
      'ui.search.untitled': '未命名会话',
      'ui.search.matchCount': '{count} 条',
      'ui.search.openHint': '点击打开会话',
      'ui.search.openFailed': '当前 DSH 无法打开会话。',
      'ui.search.failed': '搜索失败：{message}',
      'ui.tab.sessions': '会话',
      'ui.workspaces.newSession': '新建会话',
      'ui.workspaces.newSessionFailed': '当前 DSH 无法为该工作区打开新建会话。',
      'ui.sessions.heading': '管理会话',
      'ui.sessions.desc': '按标题或工作区筛选会话，并打开、重命名、置顶、标记已读或归档。',
      'ui.sessions.searchLabel': '筛选会话',
      'ui.sessions.searchPlaceholder': '按标题或会话 ID 筛选',
      'ui.sessions.ungrouped': '未分组',
      'ui.sessions.count': '{shown} / {total} 个会话',
      'ui.sessions.loading': '正在加载会话…',
      'ui.sessions.empty': '没有符合当前筛选条件的会话。',
      'ui.sessions.showMore': '再显示 {count} 个',
      'ui.sessions.open': '打开',
      'ui.sessions.pin': '置顶',
      'ui.sessions.unpin': '取消置顶',
      'ui.sessions.markRead': '标为已读',
      'ui.sessions.markUnread': '标为未读',
      'ui.sessions.archive': '归档',
      'ui.sessions.unarchive': '取消归档',
      'ui.sessions.archiveActive': '该会话仍有运行中的工作（回合、子代理、后台任务或定时任务）。',
      'ui.sessions.stopAndArchive': '停止并归档',
      'ui.sessions.stopping': '正在停止并归档…',
      'ui.sessions.rename': '重命名',
      'ui.sessions.save': '保存',
      'ui.sessions.cancel': '取消',
      'ui.sessions.renameLabel': '会话「{title}」的新标题',
      'ui.sessions.titleRequired': '会话标题不能为空。',
      'ui.sessions.pinned': '已置顶「{title}」。',
      'ui.sessions.unpinned': '已取消置顶「{title}」。',
      'ui.sessions.markedRead': '已把「{title}」标为已读。',
      'ui.sessions.markedUnread': '已把「{title}」标为未读。',
      'ui.sessions.archived': '已归档「{title}」。',
      'ui.sessions.unarchived': '已取消归档「{title}」。',
      'ui.sessions.renamed': '已将会话重命名为「{title}」。',
      'ui.sessions.failed': '操作失败：{message}',
      'ui.sessions.openFailed': '当前 DSH 无法打开会话。',
      'ui.sessions.statusUnavailable': '当前界面无法修改会话的已读状态。',
      'ui.sessions.running': '运行中',
      'ui.sessions.archivedBadge': '已归档',
      'ui.sessions.pinnedBadge': '已置顶',
      'ui.sessions.unread': '未读',
      'ui.sessions.failedBadge': '未读 · 失败',
      'ui.workspaces.archiveAll': '归档全部会话',
      'ui.workspaces.archiveAllConfirm': '归档这个工作区中的全部未归档会话？仍有活动工作的会话会导致整体拒绝。',
      'ui.workspaces.archiveAllAction': '全部归档',
      'ui.workspaces.archiveAllDone': '已归档 {count} 个会话。',
      'ui.sessions.manage': '管理…',
      'ui.manage.title': '会话管理',
      'ui.manage.titleFor': '会话管理 · {title}',
      'ui.manage.close': '关闭',
      'ui.manage.loading': '正在加载会话详情…',
      'ui.manage.loadError': '无法读取会话详情：{message}',
      'ui.manage.retry': '重试',
      'ui.manage.refresh': '刷新',
      'ui.manage.untitled': '未命名会话',
      'ui.manage.working': '处理中…',
      'ui.manage.failed': '操作失败：{message}',
      'ui.manage.tab.overview': '概览',
      'ui.manage.tab.runtime': '运行',
      'ui.manage.tab.config': '配置',
      'ui.manage.tab.organize': '整理',
      'ui.manage.overview.identity': '基本信息',
      'ui.manage.overview.stats': '统计',
      'ui.manage.overview.usage': 'Token 用量',
      'ui.manage.overview.subagents': '子代理',
      'ui.manage.overview.recent': '最近事件',
      'ui.manage.workspace': '工作区',
      'ui.manage.ungrouped': '未分组',
      'ui.manage.cwd': '目录',
      'ui.manage.preset': 'Agent 预设',
      'ui.manage.model': '模型',
      'ui.manage.effort': '推理强度',
      'ui.manage.access': '权限',
      'ui.manage.origin': '来源',
      'ui.manage.originSubagent': '子代理',
      'ui.manage.originSide': '侧边对话',
      'ui.manage.parent': '父会话',
      'ui.manage.created': '创建时间',
      'ui.manage.updatedAt': '更新时间',
      'ui.manage.pending': '等待交互',
      'ui.manage.schedules': '活动定时任务',
      'ui.manage.pending.approval': '审批',
      'ui.manage.pending.planReview': '计划评审',
      'ui.manage.pending.question': '提问',
      'ui.manage.access.readOnly': '只读',
      'ui.manage.access.workspaceWrite': '工作区写入',
      'ui.manage.access.dangerFull': '完全权限',
      'ui.manage.events': '事件',
      'ui.manage.turns': '回合',
      'ui.manage.userMessages': '用户消息',
      'ui.manage.assistantMessages': '助手消息',
      'ui.manage.toolCalls': '工具调用',
      'ui.manage.toolResults': '工具结果',
      'ui.manage.textChars': '文本字符',
      'ui.manage.tokensTotal': '总 Token',
      'ui.manage.tokensBreakdown': '输入 {input} · 输出 {output} · 缓存读 {cacheRead} · 缓存写 {cacheWrite}',
      'ui.manage.usageScope': '{sessions} 个会话 · {readable} 可读 · {unreadable} 不可读',
      'ui.manage.usageTruncated': '用量统计已截断。',
      'ui.manage.subagentRunning': '运行中',
      'ui.manage.subagentArchived': '已归档',
      'ui.manage.openSubagent': '打开子代理',
      'ui.manage.noSubagents': '没有子代理会话。',
      'ui.manage.noRecent': '没有可显示的事件。',
      'ui.manage.runtime.state': '运行状态',
      'ui.manage.runtime.running': '正在运行',
      'ui.manage.runtime.idle': '空闲',
      'ui.manage.runtime.queueCount': '队列 {count}',
      'ui.manage.runtime.waitsCount': '等待 {count}',
      'ui.manage.runtime.pendingInput': '待处理输入：{items}',
      'ui.manage.runtime.controls': '运行控制',
      'ui.manage.runtime.cancel': '取消当前回合',
      'ui.manage.runtime.cancelHint': '保留排队输入，不丢弃待处理项。',
      'ui.manage.runtime.stop': '停止并清空队列',
      'ui.manage.runtime.stopHint': '中止当前回合，并丢弃所有排队 / 引导输入。',
      'ui.manage.runtime.stopConfirm': '确认停止并清空队列？丢弃的排队输入无法恢复。',
      'ui.manage.runtime.stopConfirmAction': '确认停止',
      'ui.manage.runtime.cancelConfirm': '取消',
      'ui.manage.runtime.continue': '继续任务',
      'ui.manage.runtime.continueHint': '给该会话投递「继续任务」消息。',
      'ui.manage.runtime.acquiesce': '接受当前结果',
      'ui.manage.runtime.acquiesceHint': '只接受助手最后提出的内容，不扩大范围。',
      'ui.manage.runtime.notLoaded': '会话尚未加载，打开后才能在面板里继续或接受结果。',
      'ui.manage.runtime.waits': '阻塞等待',
      'ui.manage.runtime.noWaits': '当前没有阻塞等待。',
      'ui.manage.runtime.waitItem': '{kind} · {id}',
      'ui.manage.runtime.waitTime': '等待 {ms} ms（已等 {elapsed} ms）',
      'ui.manage.runtime.endWaits': '结束全部等待',
      'ui.manage.runtime.endWaitsHint': '等待会正常返回，回合继续执行。',
      'ui.manage.runtime.queue': '待处理队列',
      'ui.manage.runtime.queueUnavailable': '当前连接无法读取该会话的队列（会话可能未加载或 Host 不支持）。',
      'ui.manage.runtime.queueEmpty': '队列为空。',
      'ui.manage.runtime.queueEmptyText': '（无文本内容）',
      'ui.manage.runtime.placement.queued': '排队',
      'ui.manage.runtime.placement.steering': '引导',
      'ui.manage.runtime.placement.context': '上下文',
      'ui.manage.runtime.steer': '引导当前回合',
      'ui.manage.runtime.edit': '编辑',
      'ui.manage.runtime.remove': '移除',
      'ui.manage.runtime.save': '保存',
      'ui.manage.runtime.cancelEdit': '取消',
      'ui.manage.runtime.editLabel': '待处理输入文本',
      'ui.manage.runtime.editEmpty': '输入文本不能为空。',
      'ui.manage.runtime.resume': '恢复队列',
      'ui.manage.runtime.resumeHint': '唤醒空闲会话按原顺序处理已有队列。',
      'ui.manage.runtime.cancelSuccess': '已取消当前回合。',
      'ui.manage.runtime.cancelNone': '会话当前没有运行中的回合。',
      'ui.manage.runtime.stopSuccess': '已停止并清空队列。',
      'ui.manage.runtime.continueSuccess': '已发送继续任务消息。',
      'ui.manage.runtime.acquiesceSuccess': '已发送接受消息。',
      'ui.manage.runtime.waitSuccess': '已结束 {count} 个等待。',
      'ui.manage.runtime.waitNone': '没有可结束的等待。',
      'ui.manage.runtime.queueSuccess': '队列已更新。',
      'ui.manage.runtime.queueResumeSuccess': '已请求恢复队列。',
      'ui.manage.config.modelSection': '模型与推理强度',
      'ui.manage.config.modelUnavailable': '无法读取模型设置：{reason}',
      'ui.manage.config.modelsLoading': '正在加载模型目录…',
      'ui.manage.config.modelsError': '无法加载模型目录：{message}',
      'ui.manage.config.modelsEmpty': '模型目录为空，仍可按当前模型调整推理强度。',
      'ui.manage.config.provider': '提供方',
      'ui.manage.config.model': '模型',
      'ui.manage.config.effort': '推理强度',
      'ui.manage.config.effortDefault': '跟随模型默认（{effort}）',
      'ui.manage.config.effortDefaultPlain': '跟随模型默认',
      'ui.manage.config.noEffort': '该模型不支持推理强度。',
      'ui.manage.config.applyModel': '应用模型设置',
      'ui.manage.config.applying': '应用中…',
      'ui.manage.config.modelChanged': '模型设置已更新。',
      'ui.manage.config.modelUnchanged': '模型设置没有变化。',
      'ui.manage.config.accessSection': '会话权限',
      'ui.manage.config.accessCurrent': '当前权限：{mode}',
      'ui.manage.config.accessHint': '权限变更会写入会话事件；完全权限下写操作不再逐次审批。',
      'ui.manage.config.applyAccess': '应用权限',
      'ui.manage.config.accessConfirm': '确认切换到完全权限？该会话之后的写操作将不再逐次询问。',
      'ui.manage.config.confirmAccess': '确认切换',
      'ui.manage.config.accessCancel': '取消',
      'ui.manage.config.accessChanged': '权限已更新为「{mode}」。',
      'ui.manage.config.accessUnchanged': '权限没有变化。',
      'ui.manage.organize.workspaceSection': '工作区归属',
      'ui.manage.organize.currentWorkspace': '当前工作区：{workspace}',
      'ui.manage.organize.currentWorkspaceNone': '当前未归属任何工作区',
      'ui.manage.organize.chooseWorkspace': '选择目标工作区',
      'ui.manage.organize.move': '移动到该工作区',
      'ui.manage.organize.ungroup': '移出工作区',
      'ui.manage.organize.moveHint': '只更改工作区归属，会话目录、历史与日志保持不变。',
      'ui.manage.organize.moved': '已将会话移动到工作区「{workspace}」。',
      'ui.manage.organize.moveUnchanged': '会话已经在该工作区。',
      'ui.manage.organize.ungrouped': '已将会话移出工作区。',
      'ui.manage.organize.ungroupNone': '会话本来就没有归属工作区。',
      'ui.manage.organize.orderSection': '工作区手动顺序',
      'ui.manage.organize.orderPosition': '第 {position} / {total} 位',
      'ui.manage.organize.orderNone': '未归属工作区，无法调整手动顺序。',
      'ui.manage.organize.orderSingle': '工作区内只有这一个会话。',
      'ui.manage.organize.orderHint': '只调整工作区内手动顺序，不改变最近更新排序。',
      'ui.manage.organize.moveTop': '移到最前',
      'ui.manage.organize.moveUp': '上移',
      'ui.manage.organize.moveDown': '下移',
      'ui.manage.organize.moveBottom': '移到底部',
      'ui.manage.organize.orderChanged': '已调整工作区内排序。',
      'ui.manage.organize.orderUnchanged': '顺序没有变化。',
      'ui.manage.organize.dataSection': '数据操作',
      'ui.manage.organize.fork': '分叉会话',
      'ui.manage.organize.forkHint': '复制为一个新会话（保留父子谱系），不修改当前会话。',
      'ui.manage.organize.forkDisabledArchived': '已归档会话不能分叉。',
      'ui.manage.organize.forked': '已创建副本会话：{id}',
      'ui.manage.organize.openFork': '打开副本',
      'ui.manage.organize.export': '导出为 zip',
      'ui.manage.organize.exportHint': '导出到所属工作区目录下的 session-<id>.zip。',
      'ui.manage.organize.exported': '已导出到：{path}（{bytes} 字节，{events} 个事件）',
      'ui.manage.organize.compact': '压缩上下文',
      'ui.manage.organize.compactHint': '调用模型总结并替换较早历史；需要启用 session_compact 且 Host 挂载压缩服务。',
      'ui.manage.organize.compactNotMounted': '压缩工具已启用，但当前 Host 未挂载 compaction 服务。',
      'ui.manage.organize.compactDisabled': '归档工具 session_compact 默认关闭；在设置 → 会话工具中启用后可在此压缩。',
      'ui.manage.organize.compacted': '压缩完成：{count} 条历史（约 {tokens} tokens）。',
      'ui.manage.organize.compactNoop': '没有需要压缩的历史。',
      'ui.manage.organize.dangerSection': '危险操作',
      'ui.manage.organize.remove': '永久删除会话',
      'ui.manage.organize.removeConfirm': '永久删除会同时移除存储的历史与数据，且无法恢复；子代理与 side 后代会一起移除（普通分叉保留）。',
      'ui.manage.organize.removeConfirmAction': '确认永久删除',
      'ui.manage.organize.removeDisabled': '永久删除工具 session_remove 默认关闭；在设置 → 会话工具中启用后可在此删除。',
      'ui.manage.organize.removeUnsupported': '当前 Host 的持久化后端不支持永久删除。',
      'ui.manage.organize.removed': '已永久删除会话 {id}。',
      'ui.manage.organize.cancel': '取消'
    }

    const PANEL_EN = {
      'ui.panel': 'Session Utils',
      'ui.heading': 'Session Utils',
      'ui.subtitle': 'Manage registered workspaces and search session content by scope.',
      'ui.tab.workspaces': 'Workspaces',
      'ui.tab.search': 'Search sessions',
      'ui.workspaces.count': '{count} workspaces',
      'ui.workspaces.loading': 'Loading workspaces…',
      'ui.workspaces.empty': 'No workspaces are registered yet.',
      'ui.workspaces.loadError': 'Could not read the workspace list: {message}',
      'ui.workspaces.addTitle': 'Add workspace',
      'ui.workspaces.addDesc': 'Register an existing folder on this Host. Folder path is required and the title is optional; an already registered folder is reused.',
      'ui.workspaces.pathLabel': 'Folder path',
      'ui.workspaces.pathPlaceholder': 'Absolute path, e.g. /path/to/project',
      'ui.workspaces.titleLabel': 'Display title (optional)',
      'ui.workspaces.titlePlaceholder': 'Leave blank for the default title',
      'ui.workspaces.add': 'Add',
      'ui.workspaces.adding': 'Adding…',
      'ui.workspaces.added': 'Added workspace "{title}".',
      'ui.workspaces.exists': 'That folder is already registered as "{title}".',
      'ui.workspaces.pathRequired': 'Enter the absolute path of an existing folder.',
      'ui.workspaces.noPermissionCreate': 'Your current access does not allow adding workspaces.',
      'ui.workspaces.installationWarning': 'Folder "{path}" is inside the DSH installation directory. Application updates replace that directory as a whole, which can delete files stored there. Register it as a workspace anyway?',
      'ui.workspaces.installationConfirm': 'Add anyway',
      'ui.workspaces.installationCancel': 'Cancel',
      'ui.workspaces.installationTitle': 'Workspace inside installation directory',
      'ui.workspaces.sessions': '{count} sessions',
      'ui.workspaces.rename': 'Rename',
      'ui.workspaces.save': 'Save',
      'ui.workspaces.cancel': 'Cancel',
      'ui.workspaces.delete': 'Delete',
      'ui.workspaces.deleteConfirm': 'Remove this workspace from DSH? Its folder and session logs are kept.',
      'ui.workspaces.deleteAction': 'Remove workspace',
      'ui.workspaces.up': 'Move up',
      'ui.workspaces.down': 'Move down',
      'ui.workspaces.renameLabel': 'New title for workspace "{title}"',
      'ui.workspaces.renamed': 'Renamed workspace to "{title}".',
      'ui.workspaces.moved': 'Workspace order updated.',
      'ui.workspaces.deleted': 'Removed workspace "{title}".',
      'ui.workspaces.titleRequired': 'Workspace title cannot be blank.',
      'ui.workspaces.failed': 'Operation failed: {message}',
      'ui.workspaces.footer': 'Deleting only unregisters the workspace; folders, session logs and history remain.',
      'ui.row.more': 'More actions',
      'ui.row.drag': 'Drag to reorder',
      'ui.search.inputLabel': 'Search sessions',
      'ui.search.placeholder': 'Enter text to search for, e.g. release plan',
      'ui.search.submit': 'Search',
      'ui.search.searching': 'Searching…',
      'ui.search.scopeLabel': 'Search scope',
      'ui.search.workspaceLabel': 'Workspace',
      'ui.search.allWorkspaces': 'All workspaces',
      'ui.search.regex': 'Regular expression',
      'ui.search.regexHint': 'Off searches literal text (metacharacters match themselves); on parses the input as a regular expression.',
      'ui.search.caseSensitive': 'Case sensitive',
      'ui.search.includeArchived': 'Include archived sessions',
      'ui.search.includeSubagents': 'Include subagent sessions',
      'ui.search.hint': 'Searches literal text by default; turn on “Regular expression” to use .*, | and other metacharacters. Choose a scope and press Enter; results are grouped by session.',
      'ui.search.scope.title': 'Titles only',
      'ui.search.scope.context': 'Assistant output and tool results',
      'ui.search.scope.thinking': 'Reasoning',
      'ui.search.scope.tool_calls': 'Tool calls',
      'ui.search.scope.user_input': 'User input',
      'ui.search.scope.context_inject': 'Injected context',
      'ui.search.scope.non_user_input': 'Other messages',
      'ui.search.scope.session_log': 'Entire session log',
      'ui.search.scopeHint.title': 'Matches session titles only.',
      'ui.search.scopeHint.context': 'Matches assistant text replies and tool results.',
      'ui.search.scopeHint.thinking': 'Matches assistant reasoning blocks.',
      'ui.search.scopeHint.tool_calls': 'Matches tool names and tool arguments.',
      'ui.search.scopeHint.user_input': 'Matches messages typed by the user.',
      'ui.search.scopeHint.context_inject': 'Matches injected context such as instructions, runtime context and skills.',
      'ui.search.scopeHint.non_user_input': 'Matches user-role messages from other sessions or plugins.',
      'ui.search.scopeHint.session_log': 'Matches every event type and its raw data; broadest scope.',
      'ui.search.required': 'Enter text to search for.',
      'ui.search.cancel': 'Cancel search',
      'ui.search.progress': 'Scanned {completed}/{total} sessions, found {found} matches',
      'ui.search.partialSummary': '{sessions} matching sessions so far, still searching…',
      'ui.gate.unavailable': 'Tool {tool} is not registered or is disabled, so this feature is unavailable.',
      'ui.gate.approval': 'Tool {tool} requires approval. Run this action?',
      'ui.gate.confirm': 'Confirm',
      'ui.gate.cancel': 'Cancel',
      'ui.gate.clickAgain': 'Approval required: click again to run',
      'ui.search.summary': '{total} matches · {returned} shown · {sessions} sessions · {ms} ms',
      'ui.search.truncated': 'Showing only the first {returned} matches.',
      'ui.search.stoppedEarly': 'The scan budget was reached; results may be incomplete.',
      'ui.search.capped': 'Some matches were not collected because a session had too many.',
      'ui.search.unreadable': '{count} sessions could not be read.',
      'ui.search.empty': 'No matches in the selected search scope.',
      'ui.search.untitled': 'Untitled session',
      'ui.search.matchCount': '{count} matches',
      'ui.search.openHint': 'Click to open the session',
      'ui.search.openFailed': 'This DSH build cannot open sessions.',
      'ui.search.failed': 'Search failed: {message}',
      'ui.tab.sessions': 'Sessions',
      'ui.workspaces.newSession': 'New session',
      'ui.workspaces.newSessionFailed': 'This DSH build cannot open a new session for that workspace.',
      'ui.sessions.heading': 'Manage sessions',
      'ui.sessions.desc': 'Filter sessions by title or workspace, then open, rename, pin, mark read, or archive them.',
      'ui.sessions.searchLabel': 'Filter sessions',
      'ui.sessions.searchPlaceholder': 'Filter by title or session ID',
      'ui.sessions.ungrouped': 'Ungrouped',
      'ui.sessions.count': '{shown} of {total} sessions',
      'ui.sessions.loading': 'Loading sessions…',
      'ui.sessions.empty': 'No sessions match the current filters.',
      'ui.sessions.showMore': 'Show {count} more',
      'ui.sessions.open': 'Open',
      'ui.sessions.pin': 'Pin',
      'ui.sessions.unpin': 'Unpin',
      'ui.sessions.markRead': 'Mark read',
      'ui.sessions.markUnread': 'Mark unread',
      'ui.sessions.archive': 'Archive',
      'ui.sessions.unarchive': 'Unarchive',
      'ui.sessions.archiveActive': 'This session still has running work (a turn, subagent, background job, or schedule).',
      'ui.sessions.stopAndArchive': 'Stop and archive',
      'ui.sessions.stopping': 'Stopping and archiving…',
      'ui.sessions.rename': 'Rename',
      'ui.sessions.save': 'Save',
      'ui.sessions.cancel': 'Cancel',
      'ui.sessions.renameLabel': 'New title for session "{title}"',
      'ui.sessions.titleRequired': 'Session title cannot be blank.',
      'ui.sessions.pinned': 'Pinned "{title}".',
      'ui.sessions.unpinned': 'Unpinned "{title}".',
      'ui.sessions.markedRead': 'Marked "{title}" as read.',
      'ui.sessions.markedUnread': 'Marked "{title}" as unread.',
      'ui.sessions.archived': 'Archived "{title}".',
      'ui.sessions.unarchived': 'Unarchived "{title}".',
      'ui.sessions.renamed': 'Renamed session to "{title}".',
      'ui.sessions.failed': 'Operation failed: {message}',
      'ui.sessions.openFailed': 'This DSH build cannot open sessions.',
      'ui.sessions.statusUnavailable': 'Session read status cannot be changed in this client.',
      'ui.sessions.running': 'Running',
      'ui.sessions.archivedBadge': 'Archived',
      'ui.sessions.pinnedBadge': 'Pinned',
      'ui.sessions.unread': 'Unread',
      'ui.sessions.failedBadge': 'Unread · failed',
      'ui.workspaces.archiveAll': 'Archive all sessions',
      'ui.workspaces.archiveAllConfirm': 'Archive every unarchived session in this workspace? Active work causes the whole operation to be refused.',
      'ui.workspaces.archiveAllAction': 'Archive all',
      'ui.workspaces.archiveAllDone': 'Archived {count} sessions.',
      'ui.sessions.manage': 'Manage…',
      'ui.manage.title': 'Session management',
      'ui.manage.titleFor': 'Session management · {title}',
      'ui.manage.close': 'Close',
      'ui.manage.loading': 'Loading session details…',
      'ui.manage.loadError': 'Could not read session details: {message}',
      'ui.manage.retry': 'Retry',
      'ui.manage.refresh': 'Refresh',
      'ui.manage.untitled': 'Untitled session',
      'ui.manage.working': 'Working…',
      'ui.manage.failed': 'Operation failed: {message}',
      'ui.manage.tab.overview': 'Overview',
      'ui.manage.tab.runtime': 'Runtime',
      'ui.manage.tab.config': 'Settings',
      'ui.manage.tab.organize': 'Organize',
      'ui.manage.overview.identity': 'Identity',
      'ui.manage.overview.stats': 'Statistics',
      'ui.manage.overview.usage': 'Token usage',
      'ui.manage.overview.subagents': 'Subagents',
      'ui.manage.overview.recent': 'Recent events',
      'ui.manage.workspace': 'Workspace',
      'ui.manage.ungrouped': 'Ungrouped',
      'ui.manage.cwd': 'Directory',
      'ui.manage.preset': 'Agent preset',
      'ui.manage.model': 'Model',
      'ui.manage.effort': 'Reasoning effort',
      'ui.manage.access': 'Permission',
      'ui.manage.origin': 'Origin',
      'ui.manage.originSubagent': 'Subagent',
      'ui.manage.originSide': 'Side conversation',
      'ui.manage.parent': 'Parent session',
      'ui.manage.created': 'Created',
      'ui.manage.updatedAt': 'Updated',
      'ui.manage.pending': 'Pending interaction',
      'ui.manage.schedules': 'Active schedules',
      'ui.manage.pending.approval': 'Approval',
      'ui.manage.pending.planReview': 'Plan review',
      'ui.manage.pending.question': 'Question',
      'ui.manage.access.readOnly': 'Read only',
      'ui.manage.access.workspaceWrite': 'Workspace write',
      'ui.manage.access.dangerFull': 'Full access',
      'ui.manage.events': 'Events',
      'ui.manage.turns': 'Turns',
      'ui.manage.userMessages': 'User messages',
      'ui.manage.assistantMessages': 'Assistant messages',
      'ui.manage.toolCalls': 'Tool calls',
      'ui.manage.toolResults': 'Tool results',
      'ui.manage.textChars': 'Text characters',
      'ui.manage.tokensTotal': 'Total tokens',
      'ui.manage.tokensBreakdown': 'Input {input} · Output {output} · Cache read {cacheRead} · Cache write {cacheWrite}',
      'ui.manage.usageScope': '{sessions} sessions · {readable} readable · {unreadable} unreadable',
      'ui.manage.usageTruncated': 'Usage aggregation was truncated.',
      'ui.manage.subagentRunning': 'Running',
      'ui.manage.subagentArchived': 'Archived',
      'ui.manage.openSubagent': 'Open subagent',
      'ui.manage.noSubagents': 'No subagent sessions.',
      'ui.manage.noRecent': 'No events to show.',
      'ui.manage.runtime.state': 'State',
      'ui.manage.runtime.running': 'Running',
      'ui.manage.runtime.idle': 'Idle',
      'ui.manage.runtime.queueCount': 'Queue {count}',
      'ui.manage.runtime.waitsCount': 'Waits {count}',
      'ui.manage.runtime.pendingInput': 'Pending input: {items}',
      'ui.manage.runtime.controls': 'Run controls',
      'ui.manage.runtime.cancel': 'Cancel current turn',
      'ui.manage.runtime.cancelHint': 'Keeps queued input; pending items are not discarded.',
      'ui.manage.runtime.stop': 'Stop and clear queue',
      'ui.manage.runtime.stopHint': 'Aborts the current turn and discards every queued or steering input.',
      'ui.manage.runtime.stopConfirm': 'Stop and clear the queue? Discarded queued input cannot be recovered.',
      'ui.manage.runtime.stopConfirmAction': 'Stop now',
      'ui.manage.runtime.cancelConfirm': 'Cancel',
      'ui.manage.runtime.continue': 'Continue task',
      'ui.manage.runtime.continueHint': 'Deliver a continue-task message to this session.',
      'ui.manage.runtime.acquiesce': 'Accept current result',
      'ui.manage.runtime.acquiesceHint': 'Accepts only what the assistant last raised; widens nothing.',
      'ui.manage.runtime.notLoaded': 'This session is not loaded; open it first to continue or accept from the panel.',
      'ui.manage.runtime.waits': 'Blocking waits',
      'ui.manage.runtime.noWaits': 'No blocking waits right now.',
      'ui.manage.runtime.waitItem': '{kind} · {id}',
      'ui.manage.runtime.waitTime': 'Waiting {ms} ms ({elapsed} ms elapsed)',
      'ui.manage.runtime.endWaits': 'End all waits',
      'ui.manage.runtime.endWaitsHint': 'Waits return normally and the turn continues.',
      'ui.manage.runtime.queue': 'Pending queue',
      'ui.manage.runtime.queueUnavailable': 'The queue cannot be read right now (the session may be unloaded or the Host lacks support).',
      'ui.manage.runtime.queueEmpty': 'The queue is empty.',
      'ui.manage.runtime.queueEmptyText': '(no text content)',
      'ui.manage.runtime.placement.queued': 'Queued',
      'ui.manage.runtime.placement.steering': 'Steering',
      'ui.manage.runtime.placement.context': 'Context',
      'ui.manage.runtime.steer': 'Steer current turn',
      'ui.manage.runtime.edit': 'Edit',
      'ui.manage.runtime.remove': 'Remove',
      'ui.manage.runtime.save': 'Save',
      'ui.manage.runtime.cancelEdit': 'Cancel',
      'ui.manage.runtime.editLabel': 'Queued input text',
      'ui.manage.runtime.editEmpty': 'Input text cannot be blank.',
      'ui.manage.runtime.resume': 'Resume queue',
      'ui.manage.runtime.resumeHint': 'Wakes an idle session to consume its existing queue in order.',
      'ui.manage.runtime.cancelSuccess': 'Cancelled the current turn.',
      'ui.manage.runtime.cancelNone': 'The session has no running turn.',
      'ui.manage.runtime.stopSuccess': 'Stopped the session and cleared its queue.',
      'ui.manage.runtime.continueSuccess': 'Sent the continue-task message.',
      'ui.manage.runtime.acquiesceSuccess': 'Sent the acceptance message.',
      'ui.manage.runtime.waitSuccess': 'Ended {count} wait(s).',
      'ui.manage.runtime.waitNone': 'There are no waits to end.',
      'ui.manage.runtime.queueSuccess': 'Queue updated.',
      'ui.manage.runtime.queueResumeSuccess': 'Requested queue resume.',
      'ui.manage.config.modelSection': 'Model and reasoning effort',
      'ui.manage.config.modelUnavailable': 'Model settings are unavailable: {reason}',
      'ui.manage.config.modelsLoading': 'Loading the model catalog…',
      'ui.manage.config.modelsError': 'Could not load the model catalog: {message}',
      'ui.manage.config.modelsEmpty': 'The model catalog is empty; reasoning effort can still be adjusted for the current model.',
      'ui.manage.config.provider': 'Provider',
      'ui.manage.config.model': 'Model',
      'ui.manage.config.effort': 'Reasoning effort',
      'ui.manage.config.effortDefault': 'Model default ({effort})',
      'ui.manage.config.effortDefaultPlain': 'Model default',
      'ui.manage.config.noEffort': 'This model does not support reasoning effort.',
      'ui.manage.config.applyModel': 'Apply model settings',
      'ui.manage.config.applying': 'Applying…',
      'ui.manage.config.modelChanged': 'Model settings updated.',
      'ui.manage.config.modelUnchanged': 'Model settings unchanged.',
      'ui.manage.config.accessSection': 'Session permission',
      'ui.manage.config.accessCurrent': 'Current permission: {mode}',
      'ui.manage.config.accessHint': 'Permission changes are recorded in the session log; full access stops per-write approvals for this session.',
      'ui.manage.config.applyAccess': 'Apply permission',
      'ui.manage.config.accessConfirm': 'Switch to full access? Later writes in this session will no longer ask each time.',
      'ui.manage.config.confirmAccess': 'Switch now',
      'ui.manage.config.accessCancel': 'Cancel',
      'ui.manage.config.accessChanged': 'Permission updated to "{mode}".',
      'ui.manage.config.accessUnchanged': 'Permission unchanged.',
      'ui.manage.organize.workspaceSection': 'Workspace membership',
      'ui.manage.organize.currentWorkspace': 'Current workspace: {workspace}',
      'ui.manage.organize.currentWorkspaceNone': 'Not assigned to any workspace',
      'ui.manage.organize.chooseWorkspace': 'Choose target workspace',
      'ui.manage.organize.move': 'Move to this workspace',
      'ui.manage.organize.ungroup': 'Remove from workspace',
      'ui.manage.organize.moveHint': 'Only workspace membership changes; directory, history, and logs stay the same.',
      'ui.manage.organize.moved': 'Moved the session to workspace "{workspace}".',
      'ui.manage.organize.moveUnchanged': 'The session is already in that workspace.',
      'ui.manage.organize.ungrouped': 'Removed the session from its workspace.',
      'ui.manage.organize.ungroupNone': 'The session has no workspace membership.',
      'ui.manage.organize.orderSection': 'Workspace manual order',
      'ui.manage.organize.orderPosition': 'Position {position} / {total}',
      'ui.manage.organize.orderNone': 'Assign the session to a workspace before changing its manual order.',
      'ui.manage.organize.orderSingle': 'This is the only session in the workspace.',
      'ui.manage.organize.orderHint': 'Changes manual workspace order only, not the recent-updated list.',
      'ui.manage.organize.moveTop': 'Move to top',
      'ui.manage.organize.moveUp': 'Move up',
      'ui.manage.organize.moveDown': 'Move down',
      'ui.manage.organize.moveBottom': 'Move to bottom',
      'ui.manage.organize.orderChanged': 'Workspace order updated.',
      'ui.manage.organize.orderUnchanged': 'Order unchanged.',
      'ui.manage.organize.dataSection': 'Data actions',
      'ui.manage.organize.fork': 'Fork session',
      'ui.manage.organize.forkHint': 'Copies the session into a new branch (lineage kept) without modifying this one.',
      'ui.manage.organize.forkDisabledArchived': 'Archived sessions cannot be forked.',
      'ui.manage.organize.forked': 'Created forked session: {id}',
      'ui.manage.organize.openFork': 'Open fork',
      'ui.manage.organize.export': 'Export as zip',
      'ui.manage.organize.exportHint': 'Exports to session-<id>.zip under the owning workspace directory.',
      'ui.manage.organize.exported': 'Exported to {path} ({bytes} bytes, {events} events)',
      'ui.manage.organize.compact': 'Compact context',
      'ui.manage.organize.compactHint': 'Calls the model to summarize and replace older history; requires session_compact and the Host compaction service.',
      'ui.manage.organize.compactNotMounted': 'The compaction tool is enabled, but this Host has not mounted the compaction service.',
      'ui.manage.organize.compactDisabled': 'The archived session_compact tool is off by default; enable it in Settings → Session Utils to compact here.',
      'ui.manage.organize.compacted': 'Compacted {count} item(s) (~{tokens} tokens).',
      'ui.manage.organize.compactNoop': 'Nothing needed compaction.',
      'ui.manage.organize.dangerSection': 'Danger zone',
      'ui.manage.organize.remove': 'Permanently delete session',
      'ui.manage.organize.removeConfirm': 'Permanent deletion removes stored history and data and cannot be undone. Subagent and side descendants are also removed (ordinary forks stay).',
      'ui.manage.organize.removeConfirmAction': 'Delete permanently',
      'ui.manage.organize.removeDisabled': 'The session_remove tool is off by default; enable it in Settings → Session Utils to delete here.',
      'ui.manage.organize.removeUnsupported': 'The active persistence backend on this Host does not support permanent deletion.',
      'ui.manage.organize.removed': 'Permanently removed session {id}.',
      'ui.manage.organize.cancel': 'Cancel'
    }

    /**
     * The two digit-grouping words the platform keeps in its shared `common`
     * namespace. The locale service resolves them for any namespace; this copy
     * only serves the no-locale-service fallback below.
     */
    const FALLBACK_COMMON = {
      'number.thousand': '{value}K',
      'number.million': '{value}M'
    }

    /** Every string this plugin can serve without the locale service. */
    const FALLBACK_ALL = Object.assign(
      {},
      FALLBACK,
      SETTINGS,
      PAUSE_ZH,
      CONTINUE_ZH,
      WAIT_ZH,
      USAGE_ZH,
      TOOLVIEW_ZH,
      PANEL_ZH,
      FALLBACK_COMMON
    )

    /**
     * Interpolate `{name}` placeholders exactly like the locale service.
     *
     * @param {string} template - dictionary text.
     * @param {object} [params] - placeholder values.
     * @returns {string} the substituted text.
     */
    function interpolate(template, params) {
      if (params === undefined || params === null) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }

    /**
     * Translate without the locale service: same key domain and fallback order
     * (own namespace, then the shared `common` words, then the key itself).
     *
     * @param {string} key - dictionary key.
     * @param {object} [params] - placeholder values.
     * @returns {string} the substituted text.
     */
    function fallbackTranslate(key, params) {
      const template = typeof FALLBACK_ALL[key] === 'string' ? FALLBACK_ALL[key] : key
      return interpolate(template, params)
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

    /**
     * Read one of the composer controls' endpoints with the Host token.
     *
     * @param {string} url - path plus query string, same origin.
     * @returns {Promise<object>} the parsed JSON body.
     */
    function apiGet(url) {
      return settingsFetch(API_TOKEN, url, { cache: 'no-store' })
    }

    /**
     * Post one JSON body to a composer control endpoint.
     *
     * @param {string} url - endpoint path, same origin.
     * @param {object} body - request payload.
     * @returns {Promise<object>} the parsed JSON body.
     */
    function apiPost(url, body) {
      return settingsFetch(API_TOKEN, url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    }

    /**
     * Post one JSON body to a Server-Sent Events endpoint and feed each event
     * frame to onFrame until the final done frame.
     *
     * @param {string} url - endpoint path, same origin.
     * @param {object} body - request payload.
     * @param {{ onFrame?: (frame: object) => void, signal?: AbortSignal }} [options] - frame sink and abort signal.
     * @returns {Promise<object>} the final done result.
     */
    function apiStream(url, body, options = {}) {
      return (async () => {
        if (API_TOKEN.current === '') {
          const tokenResponse = await fetch(TOKEN_URL, { cache: 'no-store', signal: options?.signal })
          if (!tokenResponse.ok) throw new Error(`token HTTP ${tokenResponse.status}`)
          const tokenBody = await tokenResponse.json()
          if (typeof tokenBody?.token !== 'string' || tokenBody.token === '') throw new Error('missing token')
          API_TOKEN.current = tokenBody.token
        }
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [TOKEN_HEADER]: API_TOKEN.current },
          body: JSON.stringify(body),
          ...(options?.signal === undefined ? {} : { signal: options.signal })
        })
        if (response.status === 403) {
          API_TOKEN.current = ''
          throw new Error('forbidden')
        }
        if (!response.ok) {
          const failure = await response.json().catch(() => ({}))
          throw new Error(typeof failure?.error === 'string' ? failure.error : `HTTP ${response.status}`)
        }
        const onFrame = typeof options?.onFrame === 'function' ? options.onFrame : () => {}
        const accept = (frame) => {
          onFrame(frame)
          if (frame.type === 'error') {
            throw new Error(typeof frame.error === 'string' && frame.error.length > 0 ? frame.error : 'search stream failed')
          }
          if (frame.type === 'done') return frame.result
          return undefined
        }
        if (response.body !== null && typeof response.body?.getReader === 'function') {
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          try {
            while (true) {
              const chunk = await reader.read()
              if (chunk.done === true) break
              buffer += decoder.decode(chunk.value, { stream: true })
              while (true) {
                const cut = buffer.indexOf('\n\n')
                if (cut < 0) break
                const rawFrame = buffer.slice(0, cut)
                buffer = buffer.slice(cut + 2)
                let event = 'message'
                const dataLines = []
                for (const line of rawFrame.split('\n')) {
                  if (line.startsWith(':')) continue
                  if (line.startsWith('event:')) event = line.slice(6).trim()
                  else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
                }
                if (dataLines.length === 0) continue
                let payload
                try {
                  payload = JSON.parse(dataLines.join('\n'))
                } catch {
                  continue
                }
                const frame = {
                  ...(payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}),
                  type: event
                }
                const final = accept(frame)
                if (final !== undefined) return final
              }
            }
          } finally {
            try {
              reader.releaseLock?.()
            } catch {
              // Already released.
            }
          }
        } else {
          const payload = await response.json().catch(() => null)
          if (payload === null || typeof payload !== 'object') throw new Error('invalid search response')
          onFrame({ type: 'done', result: payload })
          return payload
        }
        throw new Error('Search stream ended before completion.')
      })()
    }

    /* --- UI/tool capability contract --------------------------------------- */

    /** Shared capability payload: UI features gate on their mirrored tools. */
    const CAPABILITIES = { value: null, pending: null, listeners: new Set() }

    /** Accept only a payload with a feature map; anything else is ignored. */
    function capabilitiesPayload(value) {
      if (value === null || typeof value !== 'object') return null
      if (value.features === null || typeof value.features !== 'object') return null
      return value
    }

    /** Publish one capability snapshot to every subscribed control. */
    function notifyCapabilities(next) {
      CAPABILITIES.value = next
      for (const listener of [...CAPABILITIES.listeners]) {
        try {
          listener(next)
        } catch {
          // One broken observer must not starve the other controls.
        }
      }
    }

    /** Fetch the capability payload; concurrent callers share one request. */
    function loadUiCapabilities(force = false) {
      if (CAPABILITIES.pending !== null && force !== true) return CAPABILITIES.pending
      const pending = apiGet(CAPABILITIES_URL).then((payload) => {
        const normalized = capabilitiesPayload(payload)
        if (normalized !== null) notifyCapabilities(normalized)
        return normalized
      }).catch(() => CAPABILITIES.value).finally(() => {
        if (CAPABILITIES.pending === pending) CAPABILITIES.pending = null
      })
      CAPABILITIES.pending = pending
      return pending
    }

    /** Re-read capabilities after the settings page changed tool state. */
    function refreshCapabilities() {
      return loadUiCapabilities(true)
    }

    /**
     * Capability of one UI feature. A missing payload (legacy Host or isolated
     * unit tests) fails open so the control keeps its historical behaviour;
     * Host routes still enforce the real tool state.
     *
     * @param {object | null | undefined} capabilities - capability payload.
     * @param {string} featureId - UI_FEATURES key.
     * @returns {{ available: boolean, approval: boolean, tool: string, reason: string }} access.
     */
    function featureCapability(capabilities, featureId) {
      const fallback = { available: true, approval: false, tool: '', reason: '' }
      if (capabilities === null || capabilities === undefined || typeof capabilities !== 'object') return fallback
      const features = capabilities.features
      if (features === null || typeof features !== 'object') return fallback
      const entry = features[featureId]
      if (entry === null || typeof entry !== 'object') return fallback
      return {
        available: entry.available !== false,
        approval: entry.approval === true,
        tool: typeof entry.tool === 'string' ? entry.tool : '',
        reason: typeof entry.reason === 'string' ? entry.reason : ''
      }
    }

    /** React hook bound to the shared capability store (tests may override). */
    function useCapabilities(override) {
      const [value, setValue] = React.useState(() => override !== undefined ? override : CAPABILITIES.value)
      React.useEffect(() => {
        if (override !== undefined) return undefined
        let alive = true
        const listener = (next) => { if (alive) setValue(next) }
        CAPABILITIES.listeners.add(listener)
        void loadUiCapabilities(false).then((next) => {
          if (alive && next !== null) setValue(next)
        })
        return () => {
          alive = false
          CAPABILITIES.listeners.delete(listener)
        }
      }, [override])
      return override !== undefined ? override : value
    }

    /* --- Live Session state (event-driven composer controls) ------------- */

    /** One shared EventSource bucket per Session; controls subscribe to it. */
    const liveSessionFeeds = new Map()
    /** First reconnect attempt after a fatal EventSource error (ms). */
    const LIVE_RECONNECT_MIN_MS = 2000
    /** Cap on reconnect attempts after a fatal EventSource error (ms). */
    const LIVE_RECONNECT_MAX_MS = 30000

    /**
     * Open (or reopen) the single SSE feed for one Session bucket.
     * @param {string} sessionId - Session whose live snapshot is streamed.
     * @param {object} feed - shared bucket for this Session.
     */
    function openLiveFeed(sessionId, feed) {
      if (feed.closed || typeof EventSource !== 'function') return
      let source
      try {
        source = new EventSource(`${LIVE_EVENTS_URL}?session=${encodeURIComponent(sessionId)}`)
      } catch {
        return
      }
      feed.source = source
      source.addEventListener('open', () => {
        if (feed.source !== source) return
        feed.failures = 0
        if (feed.retryTimer !== undefined) {
          clearTimeout(feed.retryTimer)
          feed.retryTimer = undefined
        }
      })
      source.addEventListener('state', (event) => {
        if (feed.closed || feed.source !== source) return
        let payload
        try {
          payload = JSON.parse(event.data)
        } catch {
          return
        }
        if (payload === null || typeof payload !== 'object') return
        feed.failures = 0
        if (feed.retryTimer !== undefined) {
          clearTimeout(feed.retryTimer)
          feed.retryTimer = undefined
        }
        feed.last = payload
        for (const listener of [...feed.listeners]) {
          try {
            listener(payload)
          } catch (error) {
            console.error('[session-utils] live listener', error)
          }
        }
      })
      source.addEventListener('error', () => {
        if (feed.closed || feed.source !== source) return
        // CONNECTING means EventSource is retrying natively. CLOSED is fatal
        // (for example a failed HTTP response): retry with capped backoff.
        if (source.readyState !== 2 || feed.retryTimer !== undefined) return
        const delay = Math.min(LIVE_RECONNECT_MAX_MS, LIVE_RECONNECT_MIN_MS * 2 ** feed.failures)
        feed.failures += 1
        feed.retryTimer = setTimeout(() => {
          feed.retryTimer = undefined
          if (feed.closed || feed.source !== source) return
          try {
            source.close()
          } catch {
            // Already closed.
          }
          feed.source = null
          openLiveFeed(sessionId, feed)
        }, delay)
      })
    }

    /**
     * Subscribe one control to its Session's pushed live state. The first
     * control opens the EventSource; later controls reuse it, and disposing the
     * last control closes it. The latest snapshot is replayed to late joiners.
     * @param {string} sessionId - Session to observe.
     * @param {(payload: object) => void} listener - receives each snapshot.
     * @returns {() => void} unsubscribe function.
     */
    function subscribeSessionLive(sessionId, listener) {
      let feed = liveSessionFeeds.get(sessionId)
      if (feed === undefined) {
        feed = { listeners: new Set(), source: null, last: null, closed: false, failures: 0, retryTimer: undefined }
        liveSessionFeeds.set(sessionId, feed)
        openLiveFeed(sessionId, feed)
      }
      feed.listeners.add(listener)
      if (feed.last !== null) {
        try {
          listener(feed.last)
        } catch (error) {
          console.error('[session-utils] live listener', error)
        }
      }
      let subscribed = true
      return () => {
        if (!subscribed) return
        subscribed = false
        feed.listeners.delete(listener)
        if (feed.listeners.size > 0 || liveSessionFeeds.get(sessionId) !== feed) return
        feed.closed = true
        if (feed.retryTimer !== undefined) clearTimeout(feed.retryTimer)
        feed.retryTimer = undefined
        if (feed.source !== null) {
          try {
            feed.source.close()
          } catch {
            // Already closed.
          }
        }
        feed.source = null
        liveSessionFeeds.delete(sessionId)
      }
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

    /** Modern card styling for the settings page. */
    const SETTINGS_CSS = [
      '.su-settings{display:flex;flex-direction:column;gap:14px;padding:4px 2px 10px;font-size:13px;color:var(--dsw-alias-label-primary)}',
      '.su-head{display:flex;align-items:baseline;gap:10px}',
      '.su-title{font-size:16px;font-weight:650;letter-spacing:-.01em}',
      '.su-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.su-savebar{display:flex;align-items:center;gap:10px}',
      '.su-head .su-savebar{margin-left:auto}',
      '.su-tabs{display:flex;gap:3px;padding:4px;border-radius:12px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22))}',
      '.su-tab{border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:6px 14px;border-radius:9px;font:inherit;font-size:12.5px;cursor:pointer;transition:background .12s,color .12s}',
      '.su-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.su-tab[data-active="true"]{background:var(--dsw-alias-bg-layer-1,#17171b);color:var(--dsw-alias-label-primary);box-shadow:0 1px 3px rgba(0,0,0,.22)}',
      '.su-panel{display:flex;flex-direction:column;gap:12px}',
      '.su-card{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:14px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));padding:14px 16px}',
      '.su-card-head{font-weight:600;font-size:13px;margin-bottom:4px}',
      '.su-card-desc{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);margin-bottom:10px}',
      '.su-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:4px}',
      '.su-field{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:10px;transition:background .12s}',
      '.su-field:hover{background:rgba(127,127,127,.08)}',
      '.su-field-label{flex:1;font-size:12.5px}',
      '.su-input{width:112px;padding:5px 8px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#151519);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px}',
      '.su-btn{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));background:transparent;color:var(--dsw-alias-label-primary);border-radius:9px;padding:6px 14px;font:inherit;font-size:12.5px;cursor:pointer;transition:background .12s}',
      '.su-btn:hover:not(:disabled){background:rgba(127,127,127,.12)}',
      '.su-btn:disabled{cursor:default;opacity:.6}',
      '.su-btn-primary{background:var(--dsw-alias-brand-primary,#4c8dff);color:#fff;border-color:transparent}',
      '.su-btn-primary:hover:not(:disabled){filter:brightness(1.08);background:var(--dsw-alias-brand-primary,#4c8dff)}',
      '.su-btn-danger{color:var(--dsw-alias-state-error-primary,#f2637b);border-color:rgba(242,99,123,.35)}',
      '.su-ok{font-size:12px;color:var(--dsw-alias-state-success-primary,#39b97a)}',
      '.su-err{font-size:12px;color:var(--dsw-alias-state-error-primary,#f2637b)}',
      '.su-link{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;padding:0}',
      '.su-tool-head{display:grid;grid-template-columns:56px 56px 1fr;gap:10px;padding:0 12px 6px;font-size:11px;letter-spacing:.02em;color:var(--dsw-alias-label-secondary)}',
      '.su-tool-row{padding:8px 12px;border:1px solid transparent;border-radius:10px;transition:background .12s,border-color .12s}',
      '.su-tool-row:hover{background:rgba(127,127,127,.07);border-color:var(--dsw-alias-border-l1,rgba(127,127,127,.18))}',
      '.su-tool-line{display:flex;align-items:center;gap:10px}',
      '.su-tools-toolbar{display:flex;justify-content:flex-end;gap:12px;padding:2px 12px 6px}',
      '.su-tool-group{margin-top:10px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:12px;overflow:hidden}',
      '.su-tool-group-head{display:grid;grid-template-columns:56px 56px 1fr;gap:10px;align-items:center;padding:8px 12px;background:rgba(127,127,127,.05)}',
      '.su-tool-group-head:hover{background:rgba(127,127,127,.09)}',
      '.su-tool-group[data-danger="true"]{border-color:rgba(242,99,123,.45)}',
      '.su-tool-group[data-danger="true"] .su-tool-group-head{background:rgba(242,99,123,.08)}',
      '.su-tool-group[data-danger="true"] .su-tool-group-name{color:var(--dsw-alias-state-error-primary,#f2637b)}',
      '.su-tool-group-toggle{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:600;text-align:left;cursor:pointer}',
      '.su-tool-group-name{font-weight:600}',
      '.su-tool-group-count{font-size:11px;font-weight:400;color:var(--dsw-alias-label-secondary)}',
      '.su-tool-group-body{padding:2px 4px 6px}',
      '.su-switch-slot{width:44px;display:flex;flex-shrink:0}',
      '.su-tool-name{flex:1;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;cursor:pointer;user-select:none}',
      '.su-caret{color:var(--dsw-alias-label-secondary);font-size:11px;margin-left:6px}',
      '.su-tag{font-size:11px;color:var(--dsw-alias-label-secondary);margin-left:8px}',
      '.su-tool-details{margin-top:10px;padding-top:10px;border-top:1px dashed var(--dsw-alias-border-l1,rgba(127,127,127,.25));font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.su-kv{margin-top:6px}',
      '.su-kv b{color:var(--dsw-alias-label-primary);font-weight:600}',
      '.su-schema{margin:4px 0 0;padding:8px 10px;font-size:11px;line-height:1.45;max-height:220px;overflow:auto;border-radius:8px;background:rgba(0,0,0,.18);border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18));white-space:pre-wrap;word-break:break-word}',
      '.su-provider{display:flex;align-items:center;gap:10px;width:100%;padding:10px 12px;border-radius:10px;border:1px solid transparent;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background .12s,border-color .12s}',
      '.su-provider:hover{background:rgba(127,127,127,.07);border-color:var(--dsw-alias-border-l1,rgba(127,127,127,.18))}',
      '.su-provider-name{font-weight:600;font-size:13px}',
      '.su-provider-meta{font-size:11.5px;color:var(--dsw-alias-label-secondary);margin-top:2px}',
      '.su-chip{font-size:10.5px;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.3));color:var(--dsw-alias-label-secondary);margin-left:6px}',
      '.su-provider-arrow{font-size:18px;line-height:1;color:var(--dsw-alias-label-secondary);flex-shrink:0}',
      '.su-provider-back{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;padding:0;margin-bottom:10px}',
      '.su-provider-back:hover{color:var(--dsw-alias-label-primary)}',
      '.su-provider-detail-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:4px}',
      '.su-provider-caps{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}',
      '.su-provider-caps .su-chip{margin-left:0}',
      '.su-provider-field{display:flex;flex-direction:column;gap:4px;margin-top:10px}',
      '.su-provider-field-label{font-size:12px;font-weight:600}',
      '.su-provider-input{width:100%;max-width:440px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#151519);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px}',
      '.su-provider-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:12px}',
      '.su-provider-status-ok{font-size:12px;color:var(--dsw-alias-state-success-primary,#39b97a);margin-top:10px}',
      '.su-provider-sessions{display:flex;flex-direction:column;gap:4px}',
      '.su-provider-session{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16))}',
      '.su-provider-session-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}',
      '.su-muted{font-size:12px;color:var(--dsw-alias-label-secondary)}'
    ].join(String.fromCharCode(10))

    /**
     * The Session Utils settings page: a modern card layout with pill tabs.
     *
     * @param {{ t?: (key: string) => string }} props - slot props plus locale.
     */
    function SettingsPage(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => SETTINGS[key] ?? key
      const [tab, setTab] = React.useState('general')
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [saved, setSaved] = React.useState('')
      const [expanded, setExpanded] = React.useState('')
      const [expandedGroups, setExpandedGroups] = React.useState({})
      const [providerDetail, setProviderDetail] = React.useState('')
      const [providerTargets, setProviderTargets] = React.useState({ state: 'idle', available: false, items: [], warnings: [] })
      const [providerDraft, setProviderDraft] = React.useState({ target: '', commandPrefix: '', dshHome: '' })
      const [providerTest, setProviderTest] = React.useState({ state: 'idle', message: '' })
      const [providerSessions, setProviderSessions] = React.useState({ state: 'idle', items: [], total: 0, error: '' })
      const tokenRef = React.useRef('')

      const load = React.useCallback(() => {
        setError('')
        settingsFetch(tokenRef, STATE_URL).then(
          (body) => { setState(body); setSaved('') },
          (err) => setError(t('loadFailed') + ': ' + String(err?.message ?? err))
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

      const toggleEnabled = (name) => {
        if (state === null || busy) return
        const tools = Object.fromEntries(state.approval.map((tool) => [tool.name, tool.enabled !== false]))
        tools[name] = !(tools[name] === true)
        setBusy(true)
        setError('')
        setSaved('')
        settingsFetch(tokenRef, TOOLS_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tools })
        }).then((body) => {
          setState((current) => current === null ? current : { ...current, approval: body.approval })
          setSaved(t('saved'))
          void refreshCapabilities()
        }, (err) => {
          setError(t('saveFailed') + ': ' + String(err?.message ?? err))
        }).finally(() => setBusy(false))
      }

      const toggleGroupEnabled = (group) => {
        if (state === null || busy) return
        const turnOn = groupTurningOn(group.tools, 'enabled')
        const tools = groupToolsPayload(state.approval, group, turnOn)
        setBusy(true)
        setError('')
        setSaved('')
        settingsFetch(tokenRef, TOOLS_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tools })
        }).then((body) => {
          setState((current) => current === null ? current : { ...current, approval: body.approval })
          setSaved(t('saved'))
          void refreshCapabilities()
        }, (err) => {
          setError(t('saveFailed') + ': ' + String(err?.message ?? err))
        }).finally(() => setBusy(false))
      }

      const toggleGroupApproval = (group) => {
        if (state === null) return
        const turnOn = groupTurningOn(group.tools, 'approval')
        const names = new Set(group.tools.map((tool) => tool.name))
        setSaved('')
        setState((current) => current === null ? current : {
          ...current,
          approval: current.approval.map((tool) => names.has(tool.name) ? { ...tool, approval: turnOn } : tool)
        })
      }

      const setAllGroups = (open) => {
        if (state === null) return
        setExpandedGroups(Object.fromEntries(groupTools(state.approval).map((group) => [group.id, open])))
      }

      const save = async () => {
        if (state === null || busy) return
        setBusy(true)
        setError('')
        setSaved('')
        try {
          const approval = Object.fromEntries(state.approval.map((tool) => [tool.name, tool.approval !== false]))
          await settingsFetch(tokenRef, APPROVAL_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ approval })
          })
          setSaved(t('saved'))
          void refreshCapabilities()
          setTimeout(load, 1000)
        } catch (err) {
          setError(t('saveFailed') + ': ' + String(err?.message ?? err))
        } finally {
          setBusy(false)
        }
      }

      const saveGeneral = async () => {
        if (state === null || busy) return
        setBusy(true)
        setError('')
        setSaved('')
        try {
          const body = await settingsFetch(tokenRef, GENERAL_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ general: state.general })
          })
          setState((current) => current === null ? current : { ...current, general: body.general })
          setSaved(t('saved'))
        } catch (err) {
          setError(t('saveFailed') + ': ' + String(err?.message ?? err))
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
          setError(t('removeFailed') + ': ' + String(err?.message ?? err))
        } finally {
          setBusy(false)
        }
      }

      const loadProviderTargets = () => {
        setProviderTargets({ state: 'loading', available: false, items: [], warnings: [] })
        settingsFetch(tokenRef, PROVIDER_TARGETS_URL).then(
          (body) => setProviderTargets({
            state: 'ready',
            available: body?.available === true,
            items: Array.isArray(body?.items) ? body.items : [],
            warnings: Array.isArray(body?.warnings) ? body.warnings : []
          }),
          (err) => setProviderTargets({ state: 'error', available: false, items: [], warnings: [String(err?.message ?? err)] })
        )
      }

      const loadProviderSessions = () => {
        setProviderSessions({ state: 'loading', items: [], total: 0, error: '' })
        settingsFetch(tokenRef, PROVIDER_SESSIONS_URL + '?namespace=ssh-dshcli').then(
          (body) => setProviderSessions({
            state: 'ready',
            items: Array.isArray(body?.sessions) ? body.sessions : [],
            total: typeof body?.total === 'number' ? body.total : 0,
            error: ''
          }),
          (err) => setProviderSessions({ state: 'error', items: [], total: 0, error: String(err?.message ?? err) })
        )
      }

      const openProvider = (namespace) => {
        setProviderDetail(namespace)
        setProviderTest({ state: 'idle', message: '' })
        setProviderSessions({ state: 'idle', items: [], total: 0, error: '' })
        if (namespace === 'ssh-dshcli') {
          const saved = state?.providerSettings?.sshDshcli ?? {}
          const draft = {
            target: typeof saved.target === 'string' ? saved.target : '',
            commandPrefix: typeof saved.commandPrefix === 'string' ? saved.commandPrefix : '',
            dshHome: typeof saved.dshHome === 'string' ? saved.dshHome : ''
          }
          setProviderDraft(draft)
          loadProviderTargets()
          if (draft.target !== '') loadProviderSessions()
        }
      }

      const saveProviderConfig = async () => {
        if (busy) return
        setBusy(true)
        setError('')
        setSaved('')
        try {
          const body = await settingsFetch(tokenRef, PROVIDER_CONFIG_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ namespace: 'ssh-dshcli', config: providerDraft })
          })
          setState((current) => current === null ? current : {
            ...current,
            providerSettings: body?.providerSettings ?? current.providerSettings,
            providers: body?.providers ?? current.providers
          })
          setSaved(t('saved'))
        } catch (err) {
          setError(t('saveFailed') + ': ' + String(err?.message ?? err))
        } finally {
          setBusy(false)
        }
      }

      const testProviderConnection = async () => {
        if (busy) return
        setProviderTest({ state: 'testing', message: t('providerTesting') })
        try {
          const body = await settingsFetch(tokenRef, PROVIDER_TEST_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ namespace: 'ssh-dshcli', config: providerDraft })
          })
          setProviderTest({
            state: 'ok',
            message: t('providerTestOk') + ' · dsh ' + String(body?.version ?? '?') + ' · ' + t('providerSessions') + ': ' + String(body?.sessionCount ?? 0)
          })
          loadProviderSessions()
        } catch (err) {
          setProviderTest({ state: 'error', message: t('providerTestFailed') + ': ' + String(err?.message ?? err) })
        }
      }

      const tabs = [
        ['general', t('general')],
        ['permissions', t('permissions')],
        ['providers', t('providers')],
        ['about', t('about')]
      ]

      const statusLine = h('div', { className: 'su-savebar' },
        saved === '' ? null : h('span', { className: 'su-ok' }, saved),
        error === '' ? null : h('span', { className: 'su-err' }, error))

      const saveBar = (onSave) => h('div', { className: 'su-savebar' },
        h('button', {
          type: 'button',
          className: 'su-btn su-btn-primary',
          disabled: busy,
          onClick: () => Promise.resolve().then(onSave)
        }, busy ? t('saving') : t('save')),
        saved === '' ? null : h('span', { className: 'su-ok' }, saved),
        error === '' ? null : h('span', { className: 'su-err' }, error),
        h('button', {
          type: 'button',
          className: 'su-link',
          onClick: () => { setError(''); load() }
        }, t('retry')))

      const switchField = (key, label) => {
        const on = state.general[key] === true
        if (OfficialSwitch !== undefined) {
          return h('div', { className: 'su-field' },
            h(OfficialSwitch, {
              checked: on,
              label: '',
              onChange: (next) => setState((current) => current === null ? current : {
                ...current,
                general: { ...current.general, [key]: next === true }
              })
            }),
            h('span', { className: 'su-field-label' }, label))
        }
        return h('div', { className: 'su-field' },
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': on ? 'true' : 'false',
            'aria-label': label,
            title: label,
            onClick: () => setState((current) => current === null ? current : {
              ...current,
              general: { ...current.general, [key]: !on }
            }),
            className: on ? 'su-btn su-btn-primary' : 'su-btn'
          }, on ? t('switchOn') : t('switchOff')),
          h('span', { className: 'su-field-label' }, label))
      }

      const numberField = (key, label, min, max, step) => h('label', { className: 'su-field' },
        h('span', { className: 'su-field-label' }, label),
        h('input', {
          type: 'number',
          min,
          max,
          step,
          value: state.general[key],
          className: 'su-input',
          onChange: (event) => {
            const value = Number(event.target.value)
            if (Number.isFinite(value)) {
              setState((current) => current === null ? current : {
                ...current,
                general: { ...current.general, [key]: value }
              })
            }
          }
        }))

      const rowSwitch = (checked, onChange) => OfficialSwitch !== undefined
        ? h(OfficialSwitch, { checked, label: '', onChange })
        : h('input', { type: 'checkbox', checked, onChange })

      const renderProviders = () => {
        if (providerDetail !== '') {
          const provider = state.providers.find((entry) => entry.namespace === providerDetail)
          const back = h('button', {
            type: 'button',
            className: 'su-provider-back',
            'data-su-provider-back': 'true',
            onClick: () => setProviderDetail('')
          }, '← ' + t('providerBack'))
          if (provider === undefined) {
            return h('div', { className: 'su-panel' },
              h('div', { className: 'su-card' }, back, h('div', { className: 'su-muted' }, t('providerNotFound'))))
          }
          const sections = []
          sections.push(h('div', { key: 'meta', className: 'su-card', 'data-provider-detail': provider.namespace },
            back,
            h('div', { className: 'su-provider-detail-head' },
              h('div', { className: 'su-provider-name' }, provider.namespace,
                provider.builtIn ? h('span', { className: 'su-chip' }, t('builtIn')) : null,
                provider.configured ? h('span', { className: 'su-chip' }, t('providerConfigured')) : null),
              h('div', { className: 'su-provider-meta' }, provider.title)),
            h('div', { className: 'su-kv' }, h('b', null, t('providerNamespace') + ': '), provider.namespace),
            h('div', { className: 'su-kv' }, h('b', null, t('providerTitle') + ': '), provider.title),
            h('div', { className: 'su-kv' }, h('b', null, t('capabilities') + ': '),
              h('div', { className: 'su-provider-caps' }, provider.capabilities.map((operation) => h('span', { key: operation, className: 'su-chip' }, operation)))),
            provider.builtIn
              ? null
              : h('div', { className: 'su-provider-row' },
                  h('button', {
                    type: 'button',
                    className: 'su-btn su-btn-danger',
                    disabled: busy,
                    'data-provider-remove': provider.namespace,
                    onClick: () => Promise.resolve().then(() => removeProvider(provider.namespace)).then(() => setProviderDetail(''))
                  }, t('remove')))))
          if (provider.namespace === 'ssh-dshcli') {
            if (state.dshSshAvailable === false) {
              sections.push(h('div', { key: 'needs-ssh', className: 'su-card' },
                h('div', { className: 'su-muted' }, t('sshDshcliNeedsDshSsh'))))
            }
            const targetItems = providerTargets.items
            const targetOptions = targetItems.map((item) =>
              h('option', { key: item.id, value: item.id },
                (item.label !== undefined && item.label !== item.id ? item.label + ' · ' : '') +
                item.username + '@' + item.host + ':' + item.port +
                (item.credential === 'stored' ? '' : ' ' + t('providerTargetNoCredential'))))
            if (providerDraft.target !== '' && !targetItems.some((item) => item.id === providerDraft.target)) {
              targetOptions.unshift(h('option', { key: 'saved', value: providerDraft.target }, providerDraft.target))
            }
            const field = (label, hint, control) => h('label', { className: 'su-provider-field' },
              h('span', { className: 'su-provider-field-label' }, label),
              control,
              hint === '' ? null : h('span', { className: 'su-muted' }, hint))
            sections.push(h('div', { key: 'settings', className: 'su-card', 'data-provider-config': 'ssh-dshcli' },
              h('div', { className: 'su-card-head' }, t('providerSshDshcliSettings')),
              h('div', { className: 'su-card-desc' }, t('providerSshDshcliHint')),
              providerTargets.state === 'loading' ? h('div', { className: 'su-muted' }, t('providerSessionsLoading')) : null,
              providerTargets.state === 'error' ? h('div', { className: 'su-err' }, t('providerTargetsFailed') + ': ' + (providerTargets.warnings[0] ?? '')) : null,
              providerTargets.state === 'ready' && targetItems.length === 0
                ? h('div', { className: 'su-muted' }, t('providerTargetMissing'))
                : field(t('providerTarget'), '', h('select', {
                    className: 'su-provider-input',
                    'aria-label': t('providerTarget'),
                    'data-provider-target': 'true',
                    value: providerDraft.target,
                    onChange: (event) => {
                      const value = String(event?.target?.value ?? '')
                      setProviderDraft((current) => ({ ...current, target: value }))
                    }
                  },
                    h('option', { value: '' }, t('providerTargetChoose')),
                    targetOptions)),
              field(t('providerCommandPrefix'), t('providerCommandPrefixHint'), h('input', {
                type: 'text',
                className: 'su-provider-input',
                'aria-label': t('providerCommandPrefix'),
                placeholder: 'docker exec -i dsh-web',
                value: providerDraft.commandPrefix,
                onChange: (event) => setProviderDraft((current) => ({ ...current, commandPrefix: String(event?.target?.value ?? '') }))
              })),
              field(t('providerDshHome'), t('providerDshHomeHint'), h('input', {
                type: 'text',
                className: 'su-provider-input',
                'aria-label': t('providerDshHome'),
                placeholder: '~/.dsh',
                value: providerDraft.dshHome,
                onChange: (event) => setProviderDraft((current) => ({ ...current, dshHome: String(event?.target?.value ?? '') }))
              })),
              h('div', { className: 'su-provider-row' },
                h('button', {
                  type: 'button',
                  className: 'su-btn su-btn-primary',
                  disabled: busy,
                  'data-provider-save': 'ssh-dshcli',
                  onClick: () => Promise.resolve().then(saveProviderConfig)
                }, busy ? t('saving') : t('providerSave')),
                h('button', {
                  type: 'button',
                  className: 'su-btn',
                  disabled: busy || providerTest.state === 'testing',
                  'data-provider-test': 'ssh-dshcli',
                  onClick: () => Promise.resolve().then(testProviderConnection)
                }, providerTest.state === 'testing' ? t('providerTesting') : t('providerTest'))),
              providerTest.state === 'ok'
                ? h('div', { className: 'su-provider-status-ok', 'data-provider-test-status': 'ok' }, providerTest.message)
                : null,
              providerTest.state === 'error'
                ? h('div', { className: 'su-err', 'data-provider-test-status': 'error' }, providerTest.message)
                : null))
            const sessionRows = providerSessions.state === 'ready' && providerSessions.items.length > 0
              ? providerSessions.items.map((row) => h('div', { key: row.sessionId, className: 'su-provider-session' },
                  h('div', { className: 'su-provider-session-id' }, row.sessionId),
                  h('div', { className: 'su-provider-meta' },
                    (row.title !== undefined && row.title !== '' ? row.title : '—') +
                    (row.updatedAt !== undefined ? ' · ' + row.updatedAt : ''))))
              : h('div', { className: 'su-muted' },
                  providerSessions.state === 'loading'
                    ? t('providerSessionsLoading')
                    : providerSessions.state === 'error'
                      ? t('providerSessionsFailed') + ': ' + providerSessions.error
                      : providerSessions.state === 'ready' ? t('providerSessionsEmpty') : t('providerSessionsHint'))
            sections.push(h('div', { key: 'sessions', className: 'su-card', 'data-provider-sessions': 'ssh-dshcli' },
              h('div', { className: 'su-card-head' }, t('providerSessions')),
              h('div', { className: 'su-card-desc' }, t('providerSessionsHint')),
              h('div', { className: 'su-provider-row' },
                h('button', {
                  type: 'button',
                  className: 'su-btn',
                  disabled: busy || providerSessions.state === 'loading',
                  'data-provider-sessions-refresh': 'true',
                  onClick: () => Promise.resolve().then(loadProviderSessions)
                }, t('providerSessionsRefresh'))),
              h('div', { className: 'su-provider-sessions' }, sessionRows)))
          }
          return h('div', { className: 'su-panel' }, sections)
        }
        return h('div', { className: 'su-panel' },
          h('div', { className: 'su-card' },
            h('div', { className: 'su-card-head' }, t('providers')),
            state.providers.map((provider) => h('button', {
              type: 'button',
              key: provider.namespace,
              className: 'su-provider',
              'data-provider-card': provider.namespace,
              onClick: () => openProvider(provider.namespace)
            },
              h('div', { style: { flex: 1, minWidth: 0, textAlign: 'left' } },
                h('div', { className: 'su-provider-name' }, provider.namespace,
                  provider.builtIn ? h('span', { className: 'su-chip' }, t('builtIn')) : null,
                  provider.configured ? h('span', { className: 'su-chip' }, t('providerConfigured')) : null),
                h('div', { className: 'su-provider-meta' },
                  provider.title + ' · ' + t('capabilities') + ': ' + provider.capabilities.length)),
              h('span', { className: 'su-provider-arrow', 'aria-hidden': true }, '›')))),
          state.providers.length <= 1 ? h('div', { className: 'su-muted' }, t('emptyProviders')) : null,
          state.dshSshAvailable === false
            ? h('div', { className: 'su-muted', 'data-provider-unavailable': 'ssh-dshcli' }, t('sshDshcliNeedsDshSsh'))
            : null,
          h('div', { className: 'su-muted' }, t('localNote')))
      }

      const panel = (() => {
        if (state === null) {
          return h('div', { className: 'su-card' },
            h('div', { className: 'su-muted' }, error === '' ? '…' : error))
        }
        if (tab === 'general') {
          return h('div', { className: 'su-panel' },
            h('div', { className: 'su-card' },
              h('div', { className: 'su-card-head' }, t('features')),
              h('div', { className: 'su-card-desc' }, t('generalHint')),
              h('div', { className: 'su-grid' },
                switchField('allowCrossWorkspace', t('allowCrossWorkspace')),
                switchField('markSender', t('markSender')),
                switchField('workspaceTasksEnabled', t('workspaceTasks')),
                switchField('toolShellEnabled', t('toolShell')),
                switchField('allowCrossSessionApproval', t('allowCrossSessionApproval')))),
            h('div', { className: 'su-card' },
              h('div', { className: 'su-card-head' }, t('limits')),
              h('div', { className: 'su-grid' },
                numberField('maxTasksPerBoard', t('maxTasksPerBoard'), 1, 5000, 10),
                numberField('maxSearchScan', t('maxSearchScan'), 0, 20000, 100),
                numberField('maxUsageSessions', t('maxUsageSessions'), 1, 1000, 10),
                numberField('waitTimeoutMs', t('waitTimeout'), 1000, 600000, 1000),
                numberField('wakeGraceMs', t('wakeGrace'), 0, 30000, 500),
                numberField('maxListedSessions', t('maxListed'), 1, 100, 1),
                numberField('maxChars', t('maxChars'), 1, 1000000, 100))),
            saveBar(saveGeneral))
        }
        if (tab === 'providers') return renderProviders()
        if (tab === 'about') {
          return h('div', { className: 'su-panel' },
            h('div', { className: 'su-card' },
              h('div', { className: 'su-card-head' }, t('about')),
              h('div', { className: 'su-kv' }, t('version') + ': ' + (state.version ?? '0.0.0')),
              h('div', { className: 'su-kv' }, t('tools') + ': ' + state.approval.length),
              h('div', { className: 'su-card-desc', style: { marginTop: 8, marginBottom: 0 } }, t('aboutHint'))))
        }
        const groups = groupTools(state.approval)
        const renderToolRow = (tool) => {
          const enabled = tool.enabled !== false
          const open = expanded === tool.name
          return h('div', { key: tool.name, className: 'su-tool-row', 'data-tool-row': tool.name },
            h('div', { className: 'su-tool-line' },
              h('span', { className: 'su-switch-slot' }, rowSwitch(enabled, () => toggleEnabled(tool.name))),
              h('span', { className: 'su-switch-slot' }, rowSwitch(tool.approval !== false, () => toggle(tool.name))),
              h('span', {
                title: tool.description || '',
                onClick: () => setExpanded(open ? '' : tool.name),
                className: 'su-tool-name'
              },
                tool.name,
                h('span', { className: 'su-caret' }, open ? '▾' : '▸'),
                enabled ? null : h('span', { className: 'su-tag' }, t('toolOff')))),
            open ? h('div', { className: 'su-tool-details' },
              h('div', { className: 'su-kv' }, h('b', null, t('toolDescription') + ': '), tool.description || '—'),
              h('div', { className: 'su-kv' }, h('b', null, t('toolParameters') + ':')),
              h('pre', { className: 'su-schema' }, JSON.stringify(tool.parameters ?? {}, null, 2)),
              h('div', { className: 'su-kv' }, h('b', null, t('toolReturns') + ':')),
              h('pre', { className: 'su-schema' }, JSON.stringify(tool.outputSchema ?? {}, null, 2))) : null)
        }
        return h('div', { className: 'su-panel' },
          h('div', { className: 'su-card' },
            h('div', { className: 'su-card-desc' }, t('permissionsHint')),
            h('div', { className: 'su-tools-toolbar' },
              h('button', {
                type: 'button',
                className: 'su-link',
                onClick: () => setAllGroups(true)
              }, t('expandAll')),
              h('button', {
                type: 'button',
                className: 'su-link',
                onClick: () => setAllGroups(false)
              }, t('collapseAll'))),
            h('div', { className: 'su-tool-head' },
              h('span', null, t('toolEnabled')),
              h('span', null, t('toolApproval')),
              h('span', null, t('permissions'))),
            groups.map((group) => {
              const open = expandedGroups[group.id] === true
              const enabledCount = group.tools.filter((tool) => tool.enabled !== false).length
              const approvalCount = group.tools.filter((tool) => tool.approval !== false).length
              const allEnabled = enabledCount === group.tools.length
              const allApproved = approvalCount === group.tools.length
              return h('div', {
                key: group.id,
                className: 'su-tool-group',
                'data-tool-group': group.id,
                'data-danger': group.id === 'danger' ? 'true' : 'false'
              },
                h('div', { className: 'su-tool-group-head' },
                  h('span', { className: 'su-switch-slot', title: t('groupEnabled') },
                    rowSwitch(allEnabled, () => toggleGroupEnabled(group))),
                  h('span', { className: 'su-switch-slot', title: t('groupApproval') },
                    rowSwitch(allApproved, () => toggleGroupApproval(group))),
                  h('button', {
                    type: 'button',
                    className: 'su-tool-group-toggle',
                    'aria-expanded': open,
                    'aria-label': t(group.labelKey) + ' (' + group.tools.length + ')',
                    'data-group-toggle': group.id,
                    onClick: () => setExpandedGroups((current) => ({ ...current, [group.id]: !open }))
                  },
                    h('span', null, t(group.labelKey)),
                    h('span', { className: 'su-tool-group-count' },
                      t('toolEnabled') + ' ' + enabledCount + '/' + group.tools.length + ' · ' +
                      t('toolApproval') + ' ' + approvalCount + '/' + group.tools.length),
                    h('span', { className: 'su-caret' }, open ? '▾' : '▸'))),
                open ? h('div', { className: 'su-tool-group-body' }, group.tools.map(renderToolRow)) : null)
            })),
          saveBar(save))
      })()

      return h('div', { className: 'su-settings' },
        h('style', { key: 'su-settings-style' }, SETTINGS_CSS),
        h('div', { className: 'su-head' },
          h('div', { className: 'su-title' }, 'Session Utils'),
          h('div', { className: 'su-sub' }, 'v' + (state?.version ?? '0.0.0')),
          statusLine),
        h('div', { role: 'tablist', className: 'su-tabs' },
          tabs.map(([id, label]) => h('button', {
            key: id,
            type: 'button',
            role: 'tab',
            className: 'su-tab',
            'data-active': tab === id ? 'true' : 'false',
            'aria-selected': tab === id,
            onClick: () => { setTab(id); if (id !== 'providers') setProviderDetail('') }
          }, label))),
        panel)
    }

    /**
     * The composer control.
     *
     * @param {{ sessionId?: string, t?: (key: string) => string }} props - slot props.
     */
    function SessionIdCopy(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const t = typeof props.t === 'function' ? props.t : (key) => FALLBACK[key] ?? key
      const capabilities = useCapabilities(props.capabilities)
      const copyCap = featureCapability(capabilities, 'composer.idCopy')
      const [state, setState] = React.useState('idle')
      const [hover, setHover] = React.useState(false)
      const [confirming, setConfirming] = React.useState(false)

      React.useEffect(() => {
        if (state === 'idle') return undefined
        const timer = setTimeout(() => setState('idle'), 1600)
        return () => clearTimeout(timer)
      }, [state])

      const label = confirming ? t('ui.gate.confirm') : state === 'copied' ? t('copied') : state === 'failed' ? t('failed') : t('copy')
      const text = confirming ? t('ui.gate.confirm') : state === 'copied' ? t('copied') : state === 'failed' ? t('failed') : t('button')
      const color = state === 'failed'
        ? 'var(--dsw-alias-state-error-primary)'
        : state === 'copied'
          ? 'var(--dsw-alias-state-success-primary)'
          : 'var(--dsw-alias-label-secondary)'

      const onClick = (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (sessionId.length === 0) return
        if (copyCap.approval && confirming !== true) {
          setConfirming(true)
          return
        }
        setConfirming(false)
        Promise.resolve()
          .then(() => copyText(sessionId))
          .then(() => setState('copied'), () => setState('failed'))
      }

      if (!copyCap.available) return null
      return h(
        'button',
        {
          type: 'button',
          title: confirming ? t('ui.gate.clickAgain') : `${label}\n${sessionId}`,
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

    /* ------------------------------------------------------------------ */
    /* Composer controls (ported from four standalone plugins)             */
    /* ------------------------------------------------------------------ */

    /** Stand-in for a slot that does not expose its session hook. */
    function noSession() {
      return undefined
    }

    /* --- Pause switch (from `@local/dsh-agent-stop`) -------------------- */

    /** How long a failed flip stays visible before the switch retries cleanly. */
    const PAUSE_FAILURE_MS = 2400

    /** Ghost button matching the composer tool row. */
    const PAUSE_CSS = [
      '.session-utils-pause-button{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 9px;margin:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:18px;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease}',
      '.session-utils-pause-button:hover:not([aria-disabled="true"]){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.session-utils-pause-button:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.session-utils-pause-button[aria-disabled="true"]{cursor:default;opacity:.7}',
      '.session-utils-pause-button[data-state="paused"]{background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-state-business-primary)}',
      '.session-utils-pause-button[data-phase="error"]{color:var(--dsw-alias-state-error-primary)}',
      '.session-utils-pause-icon{flex:none;display:block}',
      '.session-utils-pause-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary);animation:session-utils-pause-pulse 1.1s ease-in-out infinite}',
      '.session-utils-pause-dot[data-tone="held"]{animation:none;opacity:1}',
      '@keyframes session-utils-pause-pulse{0%,100%{opacity:.2}50%{opacity:1}}',
      '@media (prefers-reduced-motion: reduce){.session-utils-pause-dot{animation:none;opacity:.9}}'
    ].join('\n')

    /** Draw the pause mark: two rounded bars. */
    function PauseGlyph() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 13,
        height: 13,
        fill: 'currentColor',
        'aria-hidden': true,
        className: 'session-utils-pause-icon'
      },
        h('rect', { x: 4, y: 3, width: 3, height: 10, rx: 1.2 }),
        h('rect', { x: 9, y: 3, width: 3, height: 10, rx: 1.2 }))
    }

    /**
     * The pause switch: reads the Host's gate for this Session and flips it.
     *
     * The label distinguishes the states the switch can really be in, because
     * they look identical otherwise:
     *
     * - `暂停` — the switch is off;
     * - `暂停中` — on, but the current step has not reached its boundary yet;
     * - `已挂起` — on and the Host reports a parked step boundary;
     * - `已暂停` — on while the Session is not running, i.e. armed for the next
     *   message (and what remains after Stop ended the current turn).
     *
     * `running` comes from the slot's own session hook, so "still working" is
     * the host's fact, not a Client timer.
     *
     * @param {object} props - locale translator, the slot's Session id, and the
     *   slot's session hooks (`useSession` reads the live snapshot, including
     *   `running`).
     * @returns {object | null} the switch, or null until the Host answers.
     */
    function PauseSwitch(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      // Called unconditionally: the slot provides this hook for every
      // session-scoped entry, and hook order must not depend on the payload.
      const useSession = typeof props.useSession === 'function' ? props.useSession : noSession
      const running = useSession((state) => state?.running === true) === true

      const capabilities = useCapabilities(props.capabilities)
      const pauseCap = featureCapability(capabilities, 'composer.pause')
      const [gate, setGate] = React.useState({ paused: false, held: 0 })
      const [available, setAvailable] = React.useState(false)
      const [phase, setPhase] = React.useState('idle')
      const [confirming, setConfirming] = React.useState(false)
      // Whether the Host has answered at least once. One failed poll must not
      // make the switch vanish; only a Host that never answers means this
      // plugin's package half is not composed.
      const reachable = React.useRef(false)
      // A poll that lands mid-flip would overwrite the optimistic value with the
      // pre-flip one, so clicks are the authority until the Host answers.
      const flipping = React.useRef(false)
      flipping.current = phase === 'busy'

      // The Host pushes this Session's gate snapshot on connect and whenever
      // the pause flag or a live hold changes; the shared EventSource replaces
      // periodic reads. Clicks still apply the Host's POST answer immediately.
      React.useEffect(() => {
        if (sessionId.length === 0) return undefined
        let alive = true
        // Never flash the previous Session's gate while the new feed connects.
        reachable.current = false
        setAvailable(false)
        setGate({ paused: false, held: 0 })
        const unsubscribe = subscribeSessionLive(sessionId, (payload) => {
          if (!alive) return
          reachable.current = true
          setAvailable(true)
          if (flipping.current) return
          setGate(() => ({
            paused: payload?.paused === true,
            held: Number.isFinite(payload?.held) ? Math.max(0, payload.held) : 0
          }))
        })
        return () => {
          alive = false
          unsubscribe()
        }
      }, [sessionId])

      if (!available || sessionId.length === 0 || !pauseCap.available) return null
      // The switch belongs to a turn that is running. While the Session is idle
      // it stays visible only when it is still latched on, so a pause left over
      // from Stop can always be switched off again — and an idle conversation
      // does not carry a control it has no use for.
      if (!running && !gate.paused) return null

      const busy = phase === 'busy'
      const failed = phase === 'error'
      // A hold only exists inside a running turn; an idle latch must not keep
      // rendering the stale "suspended" state from the previous turn.
      const held = running && gate.held > 0

      const label = confirming
        ? t('ui.gate.confirm')
        : busy
        ? t('pause.busy')
        : failed
          ? t('pause.failed')
          : !gate.paused
            ? t('pause.pause')
            : held
              ? t('pause.held')
              : running
                ? t('pause.arming')
                : t('pause.paused')
      const hint = confirming
        ? t('ui.gate.clickAgain')
        : !gate.paused
        ? t('pause.pauseHint')
        : held
          ? t('pause.heldHint')
          : running
            ? t('pause.armedHint')
            : t('pause.idleHint')

      const onClick = () => {
        if (busy) return
        if (pauseCap.approval && confirming !== true) {
          setConfirming(true)
          return
        }
        setConfirming(false)
        const next = !gate.paused
        setPhase('busy')
        // Optimistic: the switch must feel like a switch. The Host's answer
        // replaces this state a moment later.
        setGate((current) => ({ ...current, paused: next }))
        apiPost(PAUSE_SET_URL, { sessionId, paused: next, ...(pauseCap.approval ? { confirm: true } : {}) }).then(
          (payload) => {
            setGate((current) => ({
              ...current,
              paused: payload?.paused === true,
              held: Number.isFinite(payload?.held) ? payload.held : 0
            }))
            setPhase('idle')
          },
          (error) => {
            console.error('[session-utils] pause', error)
            setGate((current) => ({ ...current, paused: !next }))
            setPhase('error')
            setTimeout(() => setPhase('idle'), PAUSE_FAILURE_MS)
          }
        )
      }

      return h(React.Fragment, null,
        h('style', { key: 'session-utils-pause-style' }, PAUSE_CSS),
        h('button', {
          key: 'session-utils-pause-button',
          type: 'button',
          className: 'session-utils-pause-button',
          'data-state': gate.paused ? 'paused' : 'active',
          'data-phase': failed ? 'error' : 'idle',
          'data-held': held ? 'true' : undefined,
          'aria-pressed': gate.paused ? 'true' : 'false',
          'aria-disabled': busy ? 'true' : undefined,
          // Contains the visible text, so "click pause" works by voice; the
          // explanation stays in `title` and the state in `aria-pressed`.
          'aria-label': `${label} · ${t('pause.switchName')}`,
          title: hint,
          onClick
        },
          h(PauseGlyph),
          h('span', { className: 'session-utils-pause-label', 'aria-live': 'polite' }, label),
          gate.paused ? h('span', {
            className: 'session-utils-pause-dot',
            'data-tone': held ? 'held' : 'armed',
            'aria-hidden': true
          }) : null))
    }

    /* --- Continue / acquiesce split control (from `@local/dsh-continue-task`) -- */

    /**
     * Ask the Host to wake one Session with one of the two messages.
     *
     * @param {string} sessionId - Session shown by the control.
     * @param {'continue' | 'acquiesce'} mode - which half was pressed.
     * @returns {Promise<void>} resolves once the Host accepted the message.
     */
    async function requestNudge(sessionId, mode, confirmed) {
      const payload = await apiPost(CONTINUE_TRIGGER_URL, { sessionId, mode, ...(confirmed === true ? { confirm: true } : {}) })
      if (payload?.ok !== true) {
        throw new Error(typeof payload?.error === 'string' ? payload.error : 'nudge request was refused')
      }
    }

    /** A play mark inside a rounded frame: "carry on from here". */
    function ContinueGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': true, style: { display: 'block', flex: 'none' } },
        h('rect', {
          x: 1.7, y: 2.6, width: 12.6, height: 10.8, rx: 3,
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.4
        }),
        h('path', { d: 'M6.4 5.4 10.4 8l-4 2.6z', fill: 'currentColor', stroke: 'none' })
      )
    }

    /** A check mark: the message reached the agent. */
    function ContinueCheckGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': true, style: { display: 'block', flex: 'none' } },
        h('path', {
          d: 'M3 8.4 6.2 11.6 13 4.6',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round'
        })
      )
    }

    /** Text colour for one half, from its own phase. */
    function nudgeColor(state) {
      if (state === 'failed') return 'var(--dsw-alias-state-error-primary)'
      if (state === 'sent') return 'var(--dsw-alias-state-success-primary)'
      return 'var(--dsw-alias-label-secondary)'
    }

    /**
     * The split control: left is Continue (carry on with the work), right is
     * Approve (accept what the agent last proposed). Two halves rather than one
     * button because a single press was being read as consent to whatever the
     * agent had just asked.
     *
     * @param {{ sessionId?: string, t?: (key: string, params?: object) => string }} props - slot props.
     */
    function ContinueNudge(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      // `side` is the half that owns the current phase; `state` is that phase.
      const capabilities = useCapabilities(props.capabilities)
      const continueCap = featureCapability(capabilities, 'composer.continue')
      const [phase, setPhase] = React.useState({ side: null, state: 'idle' })
      const [hovered, setHovered] = React.useState(null)
      const [confirmingMode, setConfirmingMode] = React.useState(null)

      const groupRef = React.useRef(null)
      const [compact, setCompact] = React.useState(false)
      const compactRef = React.useRef(false)
      compactRef.current = compact
      React.useEffect(() => {
        // Pick a layout-stable ancestor: the immediate slots are `display: contents`
        // and the toolbar row is content-sized, so it shrinks when the labels hide —
        // measuring it fed the compact decision back into its own input and made the
        // control flicker between icon and label forms. Only a container that spans
        // most of its parent is independent of this button's own width.
        const resolveContainer = () => {
          let node = groupRef.current?.parentElement
          let fallback
          while (node !== null && node !== undefined && node !== document.body) {
            const display = window.getComputedStyle(node).display
            const width = node.clientWidth
            if (display !== 'contents' && display !== 'inline' && width > 0) {
              fallback = node
              const parentWidth = node.parentElement?.clientWidth ?? 0
              if (parentWidth === 0 || width >= parentWidth * 0.9) return node
            }
            node = node.parentElement
          }
          return fallback
        }
        const container = resolveContainer()
        if (container === undefined) return undefined
        let lastWidth = 0
        const update = () => {
          const width = container.clientWidth > 0 ? container.clientWidth : window.innerWidth
          if (Math.abs(width - lastWidth) < 2) return
          lastWidth = width
          // Hysteresis: 380/392 is a dead band so a one-pixel jitter cannot toggle us.
          const next = width < 380 ? true : width > 392 ? false : compactRef.current
          if (next !== compactRef.current) setCompact(next)
        }
        update()
        window.addEventListener('resize', update)
        let observer
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(update)
          observer.observe(container)
        }
        return () => {
          window.removeEventListener('resize', update)
          if (observer !== undefined) observer.disconnect()
        }
      }, [])

      React.useEffect(() => {
        if (phase.state !== 'sent' && phase.state !== 'failed') return undefined
        const timer = setTimeout(() => setPhase({ side: null, state: 'idle' }), 1800)
        return () => clearTimeout(timer)
      }, [phase])

      if (!continueCap.available) return null
      const busy = phase.state === 'busy'
      const inert = busy || sessionId.length === 0

      const press = (mode) => (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (inert) return
        if (continueCap.approval && confirmingMode !== mode) {
          setConfirmingMode(mode)
          return
        }
        setConfirmingMode(null)
        setPhase({ side: mode, state: 'busy' })
        Promise.resolve()
          .then(() => requestNudge(sessionId, mode, continueCap.approval))
          .then(() => setPhase({ side: mode, state: 'sent' }), (error) => {
            console.error('[session-utils] continue', error)
            setPhase({ side: mode, state: 'failed' })
          })
      }

      /** One half's label: its own outcome while it owns the phase, else its name. */
      const labelOf = (side, key) => {
        if (confirmingMode === side && phase.state === 'idle') return t('ui.gate.confirm')
        if (phase.side !== side) return t(key)
        if (phase.state === 'busy') return t('continue.busy')
        if (phase.state === 'sent') return t('continue.sent')
        if (phase.state === 'failed') return t('continue.failed')
        return t(key)
      }

      const segment = (side, key, titleKey, glyph) => {
        const state = phase.side === side ? phase.state : 'idle'
        const label = labelOf(side, key)
        const title = confirmingMode === side && phase.state === 'idle' ? t('ui.gate.clickAgain') : t(titleKey)
        const active = hovered === side && !inert
        return h(
          'button',
          {
            type: 'button',
            title,
            'aria-label': title,
            'aria-disabled': inert ? 'true' : undefined,
            disabled: inert,
            onClick: press(side),
            onMouseEnter: () => setHovered(side),
            onMouseLeave: () => setHovered((current) => (current === side ? null : current)),
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              height: 26,
              padding: '0 7px',
              border: 0,
              borderLeft: side === 'acquiesce' ? '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))' : 0,
              background: active ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.12))' : 'transparent',
              color: nudgeColor(state),
              font: 'inherit',
              fontSize: 12,
              lineHeight: 1,
              cursor: inert ? 'default' : 'pointer',
              opacity: busy && phase.side !== side ? 0.55 : 1,
              userSelect: 'none',
              whiteSpace: 'nowrap',
              transition: 'background 120ms ease, color 120ms ease'
            }
          },
          phase.side === side && phase.state === 'sent' ? h(ContinueCheckGlyph) : glyph(),
          h('span', { className: 'session-utils-continue-label' }, label)
        )
      }

      return h(
        'span',
        {
          ref: groupRef,
          role: 'group',
          className: 'session-utils-continue-group',
          'data-compact': compact ? 'true' : undefined,
          'data-confirming': confirmingMode === null ? undefined : 'true',
          'aria-label': `${t('continue.continue')} / ${t('continue.acquiesce')}`,
          style: {
            display: 'inline-flex',
            alignItems: 'stretch',
            border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))',
            borderRadius: 7,
            overflow: 'hidden'
          }
        },
        h('style', { key: 'session-utils-continue-style' }, '.session-utils-continue-group[data-compact="true"] .session-utils-continue-label{display:none} .session-utils-continue-group[data-confirming="true"] .session-utils-continue-label{display:inline!important}'),
        segment('continue', 'continue.continue', 'continue.continueTitle', ContinueGlyph),
        segment('acquiesce', 'continue.acquiesce', 'continue.acquiesceTitle', ContinueCheckGlyph)
      )
    }

    /* --- Interrupt wait (from `@local/dsh-job-wait`) -------------------- */

    /** How long a failure stays on the button before it resets. */
    const WAIT_FAILURE_MS = 2400

    /** Ghost button matching the composer tool row. */
    const WAIT_CSS = [
      '.session-utils-wait-button{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 9px;margin:0;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease}',
      '.session-utils-wait-button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.session-utils-wait-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.session-utils-wait-button:disabled{cursor:default;opacity:.7}',
      '.session-utils-wait-button[data-phase="error"]{color:var(--dsw-alias-state-error-primary)}',
      '.session-utils-wait-count{min-width:15px;height:15px;padding:0 4px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:10px;line-height:15px;text-align:center}',
      '.session-utils-wait-icon{flex:none;display:block}',
      '.session-utils-wait-group{display:inline-flex;align-items:stretch;border:1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28));border-radius:7px;overflow:hidden}',
      '.session-utils-wait-button{border-radius:0}',
      '.session-utils-wait-background{border-left:1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28))}',
      '.session-utils-wait-group[data-phase="error"] .session-utils-wait-button{color:var(--dsw-alias-state-error-primary)}',
      '@media (max-width: 720px){.session-utils-wait-label{display:none}.session-utils-wait-button{padding:0 6px}}'
    ].join('\n')

    /**
     * Render the "leave the wait" glyph: an open clock ring with an arrow
     * escaping to the upper right.
     * @param {{ className?: string }} props - optional className.
     * @returns {object} the SVG element.
     */
    function SkipWaitIcon(props) {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: 16,
        height: 16,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        className: props.className
      },
        h('path', { d: 'M20.5 12a8.5 8.5 0 1 1-4.1-7.3' }),
        h('path', { d: 'M12 7.8V12l3 1.9' }),
        h('path', { d: 'M16.5 3.6h4.2v4.2' }),
        h('path', { d: 'M20.7 3.6 15.6 8.7' }))
    }

    function BackgroundIcon(props) {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: 16,
        height: 16,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        className: props.className
      },
        h('path', { d: 'M12 3.5v10' }),
        h('path', { d: 'M8 10l4 3.8 4-3.8' }),
        h('path', { d: 'M4 16.5v2A2 2 0 0 0 6 20.5h12a2 2 0 0 0 2-2v-2' }))
    }

    /**
     * Toolbar control that exists only while this Session is blocked on a wait.
     * @param {object} props - locale translator and the slot's session id.
     * @returns {object | null} the button, or null when nothing is waiting.
     */
    function InterruptWaitButton(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const capabilities = useCapabilities(props.capabilities)
      const cancelCap = featureCapability(capabilities, 'composer.waitCancel')
      const backgroundCap = featureCapability(capabilities, 'composer.waitBackground')
      const [waits, setWaits] = React.useState([])
      const [tool, setTool] = React.useState(null)
      const [shellEnabled, setShellEnabled] = React.useState(true)
      const [phase, setPhase] = React.useState('idle')
      const [confirming, setConfirming] = React.useState('')

      React.useEffect(() => {
        if (sessionId.length === 0) return undefined
        let alive = true
        // Clear the previous Session's toolbar until its own snapshot arrives.
        setWaits([])
        setTool(null)
        setShellEnabled(true)
        // The Host pushes this Session's waits and active tool call on connect
        // and on every change. The shared feed reconnects without polling.
        const unsubscribe = subscribeSessionLive(sessionId, (payload) => {
          if (!alive) return
          setWaits(Array.isArray(payload?.waits) ? payload.waits : [])
          setTool(payload?.runningTool ?? null)
          setShellEnabled(payload?.shellEnabled !== false)
        })
        return () => {
          alive = false
          unsubscribe()
        }
      }, [sessionId])

      const count = waits.length
      const showTool = tool !== null && shellEnabled === true
      if (count === 0 && !showTool) return null
      const showCancel = count > 0 && cancelCap.available
      const showBackground = (count > 0 || showTool) && backgroundCap.available
      if (!showCancel && !showBackground) return null

      const busy = phase === 'busy'
      const toolOnly = count === 0
      const hint = toolOnly
        ? t('wait.background.toolHint')
        : count === 1
        ? t('wait.button.hint')
        : interpolate(t('wait.button.hintMany'), { count })

      const onCancel = () => {
        if (busy) return
        if (cancelCap.approval && confirming !== 'cancel') {
          setConfirming('cancel')
          return
        }
        setConfirming('')
        setPhase('busy')
        apiPost(WAIT_CANCEL_URL, { sessionId, ...(cancelCap.approval ? { confirm: true } : {}) })
          .then((payload) => {
            if (payload?.ok !== true) {
              throw new Error(typeof payload?.error === 'string' ? payload.error : 'interrupt request was refused')
            }
            setWaits([])
            setPhase('idle')
          })
          .catch((error) => {
            setPhase('error')
            setTimeout(() => setPhase('idle'), WAIT_FAILURE_MS)
            console.error('[session-utils] wait', error)
          })
      }

      const onBackground = () => {
        if (busy) return
        if (backgroundCap.approval && confirming !== 'background') {
          setConfirming('background')
          return
        }
        setConfirming('')
        setPhase('busy')
        const targetUrl = toolOnly ? TOOL_BACKGROUND_URL : WAIT_BACKGROUND_URL
        const targetBody = toolOnly ? { sessionId, callId: tool.callId, ...(backgroundCap.approval ? { confirm: true } : {}) } : { sessionId, ...(backgroundCap.approval ? { confirm: true } : {}) }
        apiPost(targetUrl, targetBody)
          .then((payload) => {
            if (payload?.ok !== true) {
              throw new Error(typeof payload?.error === 'string' ? payload.error : 'background request was refused')
            }
            setWaits([])
            setTool(null)
            setPhase('idle')
          })
          .catch((error) => {
            setPhase('error')
            setTimeout(() => setPhase('idle'), WAIT_FAILURE_MS)
            console.error('[session-utils] wait background', error)
          })
      }

      return h(React.Fragment, null,
        h('style', { key: 'session-utils-wait-style' }, WAIT_CSS),
        h('span', {
          key: 'session-utils-wait-group',
          role: 'group',
          className: 'session-utils-wait-group',
          'data-phase': phase,
          'aria-label': hint,
          title: hint
        },
          !showCancel ? null : h('button', {
            type: 'button',
            className: 'session-utils-wait-button',
            disabled: busy,
            'aria-busy': busy ? 'true' : undefined,
            title: confirming === 'cancel' ? t('ui.gate.clickAgain') : undefined,
            onClick: onCancel
          },
            h(SkipWaitIcon, { className: 'session-utils-wait-icon' }),
            h('span', { className: 'session-utils-wait-label' }, confirming === 'cancel' ? t('ui.gate.confirm') : busy ? t('wait.button.busy') : phase === 'error' ? t('wait.button.failed') : t('wait.button.label')),
            count > 1 ? h('span', { className: 'session-utils-wait-count' }, String(count)) : null),
          !showBackground ? null : h('button', {
            type: 'button',
            className: 'session-utils-wait-button session-utils-wait-background',
            disabled: busy,
            'aria-label': confirming === 'background' ? t('ui.gate.clickAgain') : toolOnly ? t('wait.background.toolHint') : t('wait.background.hint'),
            title: confirming === 'background' ? t('ui.gate.clickAgain') : toolOnly ? t('wait.background.toolHint') : t('wait.background.hint'),
            onClick: onBackground
          },
            h(BackgroundIcon, { className: 'session-utils-wait-icon' }),
            h('span', { className: 'session-utils-wait-label' }, confirming === 'background' ? t('ui.gate.confirm') : busy ? t('wait.background.busy') : phase === 'error' ? t('wait.background.failed') : t('wait.background.label')))
        ))
    }

    /* --- Grand token total in the composer dock (from `@local/dsh-usage-total`) -- */

    /** Portal seeded by the platform; a missing seed degrades to in-place rendering. */
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (typeof reactDom?.createPortal === 'function') createPortal = reactDom.createPortal
    } catch {
      createPortal = null
    }

    /** The pill list this control joins; the shipped entries use 0 and 1. */
    const DOCK_SLOT = 'conversation.composer.dock'
    const USAGE_ENTRY_ID = 'session-utils-usage-total'
    const USAGE_ENTRY_ORDER = 2

    /** Chat settings namespace owned by the Chat target (`ui-chat`). */
    const CHAT_SETTINGS_NAMESPACE = 'ui-chat'
    /** Detail level that owns dialogs and token totals; the Host default. */
    const DETAILED = 'detailed'

    /** Panel sizing: content width, floored so rows stay aligned, capped to the viewport. */
    const PANEL_MIN_WIDTH = 260
    const PANEL_MAX_WIDTH = 360
    const PANEL_MAX_HEIGHT = 340
    /** Space the panel keeps from the viewport edges. */
    const PANEL_INSET = 12

    /** The pill copies the shipped statistics pill: same metrics, same surfaces. */
    const USAGE_CSS = [
      '.session-utils-usage-anchor{display:inline-flex;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary, 0px))}',
      '.session-utils-usage-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm, 6px);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;cursor:pointer}',
      '.session-utils-usage-pill svg{width:14px;height:14px;flex:none}',
      '@media (hover:hover){.session-utils-usage-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
      '.session-utils-usage-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '.session-utils-usage-pill:focus-visible{outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));outline-offset:2px}',
      '.session-utils-usage-label{min-width:0;overflow:hidden;text-overflow:ellipsis}',
      // Menu material, matching the shipped statistics dialog: the translucent
      // specific-menu fill, the frost backdrop, and the panel elevation.
      '.session-utils-usage-panel{position:fixed;z-index:1100;box-sizing:border-box;width:max-content;min-width:min(260px, calc(100vw - 24px));padding:16px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg, 12px);background:var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1));backdrop-filter:var(--dsw-menu-backdrop-filter, blur(40px) saturate(150%));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter, blur(40px) saturate(150%));box-shadow:var(--dsw-elevation-panel, 0 12px 32px rgba(0,0,0,.18));color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain}',
      '.session-utils-usage-title{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin-bottom:8px;color:var(--dsw-alias-label-primary);font-weight:500}',
      '.session-utils-usage-title-label{display:inline-flex;align-items:center;gap:6px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.session-utils-usage-title-label svg{width:14px;height:14px;flex:none}',
      '.session-utils-usage-title-value{flex:none;white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.session-utils-usage-rule{margin-bottom:10px;border-top:.5px solid var(--dsw-alias-border-l2)}',
      '.session-utils-usage-details{display:grid;grid-template-columns:minmax(76px,auto) minmax(0,1fr);gap:6px 16px;margin:0;color:var(--dsw-alias-label-tertiary)}',
      '.session-utils-usage-details dt,.session-utils-usage-details dd{min-width:0;margin:0}',
      '.session-utils-usage-details dt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.session-utils-usage-details dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.session-utils-usage-details dd[data-total]{color:var(--dsw-alias-label-primary);font-weight:500}',
      '.session-utils-usage-note{margin-top:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}'
    ].join('\n')

    /** The pill glyph: a summation sign, sized and coloured like a shipped pill icon. */
    function SumIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true' },
        h('path', {
          d: 'M12.5 3.5H4.5L8 8l-3.5 4.5h8',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round'
        })
      )
    }

    /** Sum the four disjoint provider-usage buckets, or undefined when there is no reading. */
    function usageTotal(usage) {
      if (usage === null || typeof usage !== 'object') return undefined
      const bucket = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
      return bucket(usage.uncachedInputTokens)
        + bucket(usage.cacheReadTokens)
        + bucket(usage.cacheWriteTokens)
        + bucket(usage.outputTokens)
    }

    /**
     * Walk the subagent tree below one Session.
     * @param {string} rootId - the viewed Session.
     * @param {object | undefined} byId - Session list rows keyed by id.
     * @param {object | undefined} projections - per-Session projection snapshots.
     * @returns {string[]} descendant Session ids in breadth-first order.
     */
    function descendantIds(rootId, byId, projections) {
      const children = new Map()
      const link = (parentId, childId) => {
        if (typeof parentId !== 'string' || parentId === '' || typeof childId !== 'string' || childId === '') return
        if (parentId === childId) return
        const list = children.get(parentId)
        if (list === undefined) children.set(parentId, [childId])
        else if (!list.includes(childId)) list.push(childId)
      }
      for (const summary of Object.values(byId ?? {})) {
        if (summary === null || typeof summary !== 'object') continue
        if (summary.origin !== 'subagent') continue
        link(summary.parentId, summary.id)
      }
      for (const [parentId, snapshot] of Object.entries(projections ?? {})) {
        const catalog = snapshot !== null && typeof snapshot === 'object' && snapshot.values !== undefined
          ? snapshot.values.subagentCatalog
          : undefined
        if (!Array.isArray(catalog)) continue
        for (const entry of catalog) {
          if (entry === null || typeof entry !== 'object' || entry.mode === 'external') continue
          link(parentId, entry.id)
        }
      }
      const seen = new Set([rootId])
      const queue = [rootId]
      const found = []
      while (queue.length > 0) {
        const parentId = queue.shift()
        for (const childId of children.get(parentId) ?? []) {
          if (seen.has(childId)) continue
          seen.add(childId)
          found.push(childId)
          queue.push(childId)
        }
      }
      return found
    }

    /**
     * Fold the viewed Session and its descendants into one display total.
     * @param {object} input - viewed Session id, list rows, projection snapshots, main usage.
     * @returns {{sessions: number, running: number, recorded: number, mainTokens: number, subagentTokens: number, total: number} | null}
     *   the aggregate, or null when no subagent Session exists.
     */
    function summarizeUsage(input) {
      const { sessionId, byId, projections, mainUsage } = input
      if (typeof sessionId !== 'string' || sessionId === '') return null
      const ids = descendantIds(sessionId, byId, projections)
      if (ids.length === 0) return null

      let running = 0
      let recorded = 0
      let subagentTokens = 0
      for (const id of ids) {
        const summary = byId?.[id]
        if (summary !== null && typeof summary === 'object' && summary.running === true) running += 1
        const summaryUsage = summary !== null && typeof summary === 'object'
          && summary.projectionValues !== undefined
          ? summary.projectionValues.tokenUsage
          : undefined
        const snapshotUsage = projections?.[id]?.values?.tokenUsage
        const total = usageTotal(summaryUsage) ?? usageTotal(snapshotUsage)
        if (total === undefined) continue
        recorded += 1
        subagentTokens += total
      }

      const mainTokens = usageTotal(mainUsage) ?? 0
      return {
        sessions: ids.length,
        running,
        recorded,
        mainTokens,
        subagentTokens,
        total: mainTokens + subagentTokens
      }
    }

    /**
     * Normalize the Host usage response for the viewed Session.
     * @param {unknown} payload - JSON from /session-utils/api/usage.
     * @param {string} sessionId - the viewed Session id.
     * @returns {{sessionId: string, sessions: number, recorded: number, running: number, mainTokens: number | undefined, subagentTokens: number} | null}
     *   the authoritative descendants aggregate, or null when unusable.
     */
    function hostUsageSummary(payload, sessionId) {
      if (payload === null || typeof payload !== 'object' || payload.ok !== true) return null
      if (payload.sessionId !== sessionId) return null
      const raw = payload.subagents
      if (raw === null || typeof raw !== 'object') return null
      const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)
      const sessions = count(raw.sessions)
      const main = payload.main !== null && typeof payload.main === 'object'
        ? usageTotal({
          uncachedInputTokens: payload.main.inputTokens,
          cacheReadTokens: payload.main.cacheReadTokens,
          cacheWriteTokens: payload.main.cacheWriteTokens,
          outputTokens: payload.main.outputTokens
        })
        : undefined
      return {
        sessionId,
        sessions,
        recorded: Math.min(sessions, count(raw.recorded)),
        running: Math.min(sessions, count(raw.running)),
        mainTokens: main,
        subagentTokens: count(raw.tokens)
      }
    }

    /**
     * Merge Host-authoritative subagent usage with the Client's live projections.
     * The Host fills descendants whose list rows/projections never reached the
     * Client; the Client keeps the live main reading and any fresher local totals.
     * @param {object | null} summary - client-side aggregate.
     * @param {object | null | undefined} hostUsage - normalized Host aggregate.
     * @param {object | undefined} mainUsage - live main tokenUsage projection.
     * @returns {object | null} the display aggregate.
     */
    function mergeUsageSummary(summary, hostUsage, mainUsage) {
      if (summary === null) return null
      if (hostUsage === null || hostUsage === undefined) return summary
      const liveMain = usageTotal(mainUsage)
      const mainTokens = liveMain !== undefined && liveMain > 0
        ? liveMain
        : (hostUsage.mainTokens ?? summary.mainTokens)
      const sessions = Math.max(summary.sessions, hostUsage.sessions)
      const recorded = Math.min(sessions, Math.max(summary.recorded, hostUsage.recorded))
      const running = Math.min(sessions, Math.max(summary.running, hostUsage.running))
      const subagentTokens = Math.max(summary.subagentTokens, hostUsage.subagentTokens)
      return {
        sessions,
        recorded,
        running,
        mainTokens,
        subagentTokens,
        total: mainTokens + subagentTokens
      }
    }

    /** Compact token count with the platform's own number vocabulary. */
    function formatTokens(value, t) {
      const scaled = (next) => (next >= 100 ? String(Math.round(next)) : String(Math.round(next * 10) / 10))
      const safe = Math.max(0, Math.round(value))
      if (safe < 1_000) return String(safe)
      if (safe < 1_000_000) return t('number.thousand', { value: scaled(safe / 1_000) })
      return t('number.million', { value: scaled(safe / 1_000_000) })
    }

    /** Exact integer token count with this namespace's digit grouping. */
    function formatExactTokens(value, t) {
      const digits = String(Math.max(0, Math.round(value)))
      const groups = []
      for (let end = digits.length; end > 0; end -= 3) {
        groups.unshift(digits.slice(Math.max(0, end - 3), end))
      }
      return groups.join(t('usage.tokens.groupSeparator'))
    }

    /**
     * A live snapshot of the accepted performance-and-usage detail level.
     * @param {string} initial - the value to serve before Host settings arrive.
     * @returns {{getSnapshot: () => string, subscribe: (listener: () => void) => () => void, set: (next: string) => void}}
     *   the observable the slot hook reads.
     */
    function createModeStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot() { return value },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set(next) {
          if (next === value) return
          value = next
          for (const listener of [...listeners]) listener()
        }
      }
    }

    /**
     * One pill below the composer that opens the main-session / subagent split.
     * It exists only while 性能与用量 is Detailed, because Compact deliberately
     * keeps its two small readings and no dialogs.
     *
     * Every number comes from projections the Client already holds, so there is
     * no Host request, no polling, and no extra model work:
     *
     * - this Session: the `tokenUsage` projection (`useProjection`);
     * - descendants: each Session list row's `tokenUsage` summary
     *   (`useSessions(state => state.byId)`);
     * - membership: the union of the list rows' `parentId` chain and every
     *   `subagentCatalog` projection.
     *
     * @param {object} props - dock standard props plus this registration's hook seat.
     * @returns {object | null} the reading and its panel, or null when there is nothing to add.
     */
    function UsageTotalPill(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const useSessions = props.useSessions
      const useProjection = props.useProjection

      const capabilities = useCapabilities(props.capabilities)
      const usageCap = featureCapability(capabilities, 'composer.usage')
      const [confirming, setConfirming] = React.useState(false)
      const [usageApproved, setUsageApproved] = React.useState(false)
      const mode = props.usePerformanceUsage((value) => value)
      const mainUsage = useProjection('tokenUsage')
      const byId = useSessions((state) => state.byId)
      const projections = useSessions((state) => state.projectionsBySession)

      const summary = React.useMemo(
        () => summarizeUsage({ sessionId, byId, projections, mainUsage }),
        [sessionId, byId, projections, mainUsage]
      )

      const [open, setOpen] = React.useState(false)
      const [box, setBox] = React.useState(null)
      const [hostUsage, setHostUsage] = React.useState(null)
      const [usageRefresh, setUsageRefresh] = React.useState(0)
      const discoveredSessions = summary === null ? 0 : summary.sessions
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)

      // Old/cold subagent rows and projections may never reach the Client, so
      // ask the Host for the authoritative tree aggregate when descendants exist.
      React.useEffect(() => {
        if (sessionId === '' || discoveredSessions === 0 || (usageCap.approval && usageApproved !== true)) {
          setHostUsage(null)
          return undefined
        }
        let cancelled = false
        apiGet(`${USAGE_URL}?session_id=${encodeURIComponent(sessionId)}${usageCap.approval ? '&confirm=1' : ''}`)
          .then((payload) => {
            if (cancelled) return
            const next = hostUsageSummary(payload, sessionId)
            if (next !== null) setHostUsage(next)
          })
          .catch(() => {})
        return () => { cancelled = true }
      }, [sessionId, discoveredSessions, usageRefresh, usageCap.approval, usageApproved])

      const activeUsage = hostUsage !== null && hostUsage.sessionId === sessionId
        ? mergeUsageSummary(summary, hostUsage, mainUsage)
        : summary
      const visible = mode === DETAILED && activeUsage !== null && activeUsage.total > 0

      // A different Session, a detail-level change, or a total that dropped to
      // zero retires the panel instead of leaving a reading that no longer
      // describes what the dock shows.
      React.useEffect(() => { setOpen(false) }, [sessionId, mode])
      React.useEffect(() => { if (!visible && open) setOpen(false) }, [visible, open])

      /** Anchor box above the pill, falling back to below when the viewport is short. */
      const place = React.useCallback(() => {
        const rect = rootRef.current === null ? null : rootRef.current.getBoundingClientRect()
        if (rect === null) return null
        const maxWidth = Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, window.innerWidth - PANEL_INSET * 2))
        const left = Math.max(PANEL_INSET, Math.min(rect.left, window.innerWidth - maxWidth - PANEL_INSET))
        const spaceAbove = rect.top - PANEL_INSET
        const spaceBelow = window.innerHeight - rect.bottom - PANEL_INSET
        const maxHeight = Math.max(120, Math.min(PANEL_MAX_HEIGHT, Math.max(spaceAbove, spaceBelow)))
        if (spaceAbove >= 160 || spaceAbove >= spaceBelow) {
          return { left, maxWidth, maxHeight, bottom: window.innerHeight - rect.top + 8 }
        }
        return { left, maxWidth, maxHeight, top: rect.bottom + 8 }
      }, [])

      // Dismiss on outside click or Escape. Scroll and resize re-anchor the
      // panel instead of closing it: a streaming Turn scrolls the conversation
      // constantly, and the composer itself can resize as the draft grows.
      React.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (rootRef.current !== null && rootRef.current.contains(event.target)) return
          if (panelRef.current !== null && panelRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      // Keep the fixed-position panel glued to the pill while the page scrolls.
      React.useEffect(() => {
        if (!open) return undefined
        let frame = 0
        const sync = () => {
          frame = 0
          const rect = rootRef.current === null ? null : rootRef.current.getBoundingClientRect()
          if (rect === null) return
          if (rect.bottom < 0 || rect.top > window.innerHeight) {
            setOpen(false)
            return
          }
          const next = place()
          if (next === null) return
          setBox((previous) => (
            previous !== null
              && previous.left === next.left
              && previous.maxWidth === next.maxWidth
              && previous.maxHeight === next.maxHeight
              && previous.top === next.top
              && previous.bottom === next.bottom
              ? previous
              : next
          ))
        }
        const schedule = () => {
          if (frame === 0) frame = requestAnimationFrame(sync)
        }
        const onScroll = (event) => {
          if (event.target instanceof Node && panelRef.current !== null && panelRef.current.contains(event.target)) return
          schedule()
        }
        document.addEventListener('scroll', onScroll, true)
        window.addEventListener('resize', schedule)
        return () => {
          document.removeEventListener('scroll', onScroll, true)
          window.removeEventListener('resize', schedule)
          if (frame !== 0) cancelAnimationFrame(frame)
        }
      }, [open, place])

      if (!visible || !usageCap.available) return null

      const totalText = formatTokens(activeUsage.total, t)
      const exactTotal = formatExactTokens(activeUsage.total, t)
      const pending = activeUsage.sessions - activeUsage.recorded

      const toggle = () => {
        if (usageCap.approval && usageApproved !== true) {
          if (confirming !== true) {
            setConfirming(true)
            return
          }
          setConfirming(false)
          setUsageApproved(true)
        }
        if (open) {
          setOpen(false)
          return
        }
        setBox(place() ?? {
          left: PANEL_INSET, top: 8, maxWidth: PANEL_MAX_WIDTH, maxHeight: PANEL_MAX_HEIGHT
        })
        setOpen(true)
        setUsageRefresh((value) => value + 1)
      }

      const panel = open && box !== null
        ? h(
          'div',
          {
            className: 'session-utils-usage-panel',
            role: 'dialog',
            'aria-label': t('usage.dialog.title'),
            ref: panelRef,
            // Shipped menus tag their surface so the theme can pick the stroke
            // colour that belongs to the menu material.
            'data-menu-material': '',
            style: {
              left: box.left,
              maxWidth: box.maxWidth,
              maxHeight: box.maxHeight,
              ...(box.bottom === undefined ? { top: box.top } : { bottom: box.bottom })
            }
          },
          h(
            'div',
            { className: 'session-utils-usage-title' },
            h('span', { className: 'session-utils-usage-title-label' }, SumIcon(), t('usage.dialog.title')),
            h('span', { className: 'session-utils-usage-title-value' }, exactTotal)
          ),
          h('div', { className: 'session-utils-usage-rule', 'aria-hidden': 'true' }),
          h(
            'dl',
            { className: 'session-utils-usage-details' },
            h('dt', null, t('usage.dialog.main')),
            h('dd', null, formatExactTokens(activeUsage.mainTokens, t)),
            h('dt', null, activeUsage.running > 0
              ? t('usage.dialog.subagentsRunning', { count: activeUsage.sessions, running: activeUsage.running })
              : t('usage.dialog.subagents', { count: activeUsage.sessions })),
            h('dd', null, formatExactTokens(activeUsage.subagentTokens, t)),
            h('dt', null, t('usage.dialog.total')),
            h('dd', { 'data-total': '' }, exactTotal)
          ),
          pending > 0 ? h('div', { className: 'session-utils-usage-note' }, t('usage.dialog.pending', { count: pending })) : null,
          h('div', { className: 'session-utils-usage-note' }, t('usage.dialog.note'))
        )
        : null

      const portalled = panel !== null && createPortal !== null ? createPortal(panel, document.body) : panel
      // Styles belong in the document head: a <style> child of the dock would
      // otherwise sit inside the composer's flex row and in its text content.
      const styles = createPortal !== null
        ? createPortal(h('style', { key: 'session-utils-usage-style' }, USAGE_CSS), document.head)
        : h('style', { key: 'session-utils-usage-style' }, USAGE_CSS)

      return h(
        React.Fragment,
        null,
        styles,
        h(
          'span',
          { className: 'session-utils-usage-anchor', 'data-composer-stat': USAGE_ENTRY_ID, ref: rootRef },
          h(
            'button',
            {
              type: 'button',
              className: 'session-utils-usage-pill',
              'aria-haspopup': 'dialog',
              'aria-expanded': open ? 'true' : 'false',
              'aria-label': t('usage.pill.aria', { value: totalText }),
              title: confirming ? t('ui.gate.clickAgain') : undefined,
              onClick: toggle
            },
            SumIcon(),
            h('span', { className: 'session-utils-usage-label' }, confirming ? t('ui.gate.confirm') : t('usage.pill.total', { value: totalText }))
          )
        ),
        portalled
      )
    }

    /* ------------------------------------------------------------------ */
    /* Keyed ToolViews                                                     */
    /* ------------------------------------------------------------------ */

    const TOOLVIEW_MAX_PREVIEW = 24000
    const TOOLVIEW_PURPOSE_MAX = 500

    /** Read a string field from the streaming PartialArguments view without throwing. */
    function toolviewArgText(args, key) {
      if (!args || typeof args.text !== 'function') return undefined
      try {
        const value = args.text(key)
        if (typeof value !== 'string') return undefined
        const trimmed = value.trim()
        return trimmed === '' ? undefined : trimmed
      } catch {
        return undefined
      }
    }

    function toolviewShort(value, max) {
      const text = String(value ?? '').replace(/\s+/g, ' ').trim()
      const limit = max ?? 64
      return text.length > limit ? text.slice(0, limit - 1) + '…' : text
    }

    /** The folded row shows the caller's purpose, collapsed to one line. */
    function toolviewPurpose(args) {
      const purpose = toolviewArgText(args, 'description')
      return purpose ? toolviewShort(purpose, TOOLVIEW_PURPOSE_MAX) : ''
    }

    /**
     * Icons and titles for every registered model tool. The one-line ToolView
     * summary is the call's own purpose (required `description`), resolved in
     * toolviewModel: argument values and result fields are operation content
     * and belong only in the expandable input/output inspector.
     */
    const TOOLVIEW_SPECS = {
      workspace_list: { icon: 'IconWorkspaceTreeOutlineRegular' },
      workspace_create: { icon: 'IconProjectAddOutlineRegular' },
      workspace_rename: { icon: 'IconEditOutlineRegular' },
      workspace_delete: { icon: 'IconTrashOutlineRegular' },
      workspace_move: { icon: 'IconChevronsUpDownOutlineRegular' },
      session_mark: { icon: 'IconMailReadOutlineRegular' },
      session_info: { icon: 'IconInfoOutlineRegular' },
      session_list: { icon: 'IconFlatListOutlineRegular' },
      session_active: { icon: 'IconGaugeOutlineRegular' },
      session_stop: { icon: 'IconStopFillRegular' },
      session_cancel: { icon: 'IconCloseOutlineRegular' },
      session_acquiesce_and_continue: { icon: 'IconPlayOutlineRegular' },
      session_jump_wait: { icon: 'IconChevronRightOutlineRegular' },
      session_pause: { icon: 'IconStopFillRegular' },
      session_background: { icon: 'IconDownloadOutlineRegular' },
      session_model_catalog: { icon: 'IconDataOutlineRegular' },
      session_last_step: { icon: 'IconClockOutlineRegular' },
      session_total_usage: { icon: 'IconDataOutlineRegular' },
      session_subagent_list: { icon: 'IconAgentsOutlineRegular' },
      session_search: { icon: 'IconSearchOutlineRegular' },
      session_search_stream_start: { icon: 'IconSearchOutlineRegular' },
      session_search_stream_next: { icon: 'IconPlayOutlineRegular' },
      session_search_stream_cancel: { icon: 'IconStopFillRegular' },
      session_exists: { icon: 'IconQuestionOutlineRegular' },
      session_create: { icon: 'IconNewChatOutlineRegular' },
      session_set_info: { icon: 'IconEditOutlineRegular' },
      session_model: { icon: 'IconSlidersTwoOutlineRegular' },
      session_compact: { icon: 'IconChevronsUpDownOutlineRegular' },
      session_send: { icon: 'IconSendOutlineRegular' },
      session_wait: { icon: 'IconAlarmClockOutlineRegular' },
      session_cancel_sleep: { icon: 'IconAlarmClockOutlineRegular' },
      session_cancel_wait: { icon: 'IconStopFillRegular' },
      session_archive: { icon: 'IconArchiveOutlineRegular' },
      session_unarchive: { icon: 'IconUnarchiveOutlineRegular' },
      session_remove: { icon: 'IconTrashOutlineRegular' },
      session_remove_archived: { icon: 'IconTrashOutlineRegular' },
      session_history: { icon: 'IconFlatListOutlineRegular' },
      session_state: { icon: 'IconGaugeOutlineRegular' },
      session_projections: { icon: 'IconDataOutlineRegular' },
      session_queue: { icon: 'IconChecklistOutlineRegular' },
      session_queue_update: { icon: 'IconListPenOutlineRegular' },
      session_command_list: { icon: 'IconSkillOutlineRegular' },
      session_command_run: { icon: 'IconChevronRightOutlineRegular' },
      session_attachment: { icon: 'IconDownloadOutlineRegular' },
      session_reorder: { icon: 'IconChevronsUpDownOutlineRegular' },
      session_ungroup: { icon: 'IconWorkspaceTreeOutlineRegular' },
      session_pin: { icon: 'IconPinOutlineRegular' },
      workspace_archive_sessions: { icon: 'IconArchiveOutlineRegular' },
      session_fork: { icon: 'IconBranchOutlineRegular' },
      session_move: { icon: 'IconWorkspaceTreeOutlineRegular' },
      workspace_resolve: { icon: 'IconSearchOutlineRegular' },
      workspace_info: { icon: 'IconInfoOutlineRegular' },
      workspace_check_resources: { icon: 'IconChecklistOutlineRegular' },
      workspace_update_environment: { icon: 'IconWorkspaceTreeOutlineRegular' },
      workspace_initialize_default: { icon: 'IconProjectAddOutlineRegular' },
      session_access: { icon: 'IconShieldOutlineRegular' },
      session_export: { icon: 'IconDownloadOutlineRegular' },
      session_import: { icon: 'IconUploadOutlineRegular' },
      workspace_team_task_create: { icon: 'IconListPenOutlineRegular' },
      workspace_team_task_get: { icon: 'IconInfoOutlineRegular' },
      workspace_team_task_list: { icon: 'IconChecklistOutlineRegular' },
      workspace_team_task_update: { icon: 'IconListPenOutlineRegular' },
      workspace_team_task_archive: { icon: 'IconArchiveOutlineRegular' },
      session_approval_pass: { icon: 'IconShieldOutlineRegular' },
      session_utils_docs: { icon: 'IconSkillOutlineRegular' },
      session_utils_tools: { icon: 'IconChecklistOutlineRegular' }
    }

    const TOOLVIEW_NAMES = Object.keys(TOOLVIEW_SPECS)
    for (const toolName of TOOLVIEW_NAMES) TOOLVIEW_SPECS[toolName].name = toolName

    /** Result blocks are ToolResultNode ({ kind: 'tool-result' }), not a phase field. */
    function toolviewIsResult(block) {
      return !!block && (block.kind === 'tool-result' || block.phase === 'result')
    }

    function toolviewState(block) {
      if (!block || typeof block !== 'object') return 'preparing'
      if (block.phase === 'preparing') return 'preparing'
      if (block.phase === 'start') return 'running'
      if (toolviewIsResult(block)) {
        if (block.error && block.error.code === 'interrupted') return 'stopped'
        const stopped = block.meta !== null && typeof block.meta === 'object' && !Array.isArray(block.meta) && block.meta.stopped === true
        return block.isError === true || stopped ? 'error' : 'ok'
      }
      return 'preparing'
    }

    function toolviewRawArgs(block) {
      if (!block || typeof block !== 'object') return null
      if (block.phase === 'start' && typeof block.argsRaw === 'string') return block.argsRaw
      if (toolviewIsResult(block)) {
        if (block.call && typeof block.call.argsRaw === 'string') return block.call.argsRaw
        const args = block.args
        if (args && typeof args.keys === 'function') {
          try {
            const keys = args.keys()
            if (Array.isArray(keys) && keys.length > 0) {
              const value = {}
              for (const key of keys) {
                const field = args.value(key)
                if (field !== undefined) value[key] = field
              }
              return JSON.stringify(value)
            }
          } catch {
            return null
          }
        }
      }
      return null
    }

    function toolviewRawOutput(block) {
      if (!toolviewIsResult(block)) return null
      const content = block.content
      if (typeof content === 'string') return content.length > 0 ? content : null
      if (!Array.isArray(content)) return null
      const pieces = []
      for (const part of content) {
        if (typeof part === 'string') {
          pieces.push(part)
        } else if (part && typeof part === 'object') {
          if (part.type === 'text' && typeof part.text === 'string') pieces.push(part.text)
          else if (part.type === 'image') pieces.push('[image]')
          else if (part.type !== 'text' && typeof part.text === 'string') pieces.push(part.text)
        }
      }
      const text = pieces.join('\n')
      return text.length > 0 ? text : null
    }

    function toolviewPretty(raw) {
      if (typeof raw !== 'string') return ''
      try {
        const parsed = JSON.parse(raw)
        const pretty = JSON.stringify(parsed, null, 2)
        return typeof pretty === 'string' ? pretty : raw
      } catch {
        return raw
      }
    }

    function toolviewCap(text, t) {
      if (typeof text !== 'string') return null
      if (text.length <= TOOLVIEW_MAX_PREVIEW) return text
      return text.slice(0, TOOLVIEW_MAX_PREVIEW) + '\n' + t('tv.more', { count: text.length - TOOLVIEW_MAX_PREVIEW })
    }

    /** Pure render model for one ToolView; React below only maps it to elements. */
    function toolviewModel(block, spec, t) {
      const tr = typeof t === 'function' ? t : fallbackTranslate
      const state = toolviewState(block)
      const rawArgs = toolviewRawArgs(block)
      const rawOutput = toolviewRawOutput(block)
      const toolName = (spec && spec.name) || (block && block.name) || ''
      const purpose = toolviewPurpose(block && block.args)
      const summaryText = purpose !== ''
        ? purpose
        : state === 'preparing' ? tr('tv.preparing') : tr('tv.noDescription')
      const statusKey = state === 'preparing' ? 'tv.statusPreparing'
        : state === 'running' ? 'tv.statusRunning'
          : state === 'error' ? 'tv.statusError'
            : state === 'stopped' ? 'tv.statusStopped'
              : null
      return {
        state,
        titleKey: 'tv.title.' + toolName,
        running: state === 'preparing' || state === 'running',
        summaryText,
        expandable: state !== 'preparing' && (rawArgs !== null || rawOutput !== null),
        inputText: rawArgs === null ? null : toolviewCap(toolviewPretty(rawArgs), tr),
        outputText: rawOutput === null ? null : toolviewCap(toolviewPretty(rawOutput), tr),
        statusKey
      }
    }

    const TOOLVIEW_CSS = [
      '.su-tv-root{display:flex;flex-direction:column;min-width:0}',
      '.su-tv-title{font-weight:400}',
      '.su-tv-sep{flex:none;width:2px;height:2px;border-radius:1px;margin:0 8px;background:var(--dsw-alias-label-caption)}',
      '.su-tv-summary{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px))}',
      '.su-tv-error{color:var(--dsw-alias-state-error-primary)}',
      '.su-tv-stopped{color:var(--dsw-alias-state-warn-label)}',
      '.su-tv-body{display:flex;flex-direction:column}',
      '.su-tv-io{display:grid;grid-template-columns:max-content minmax(0,1fr);column-gap:14px;margin:4px 0 4px 4px;border:0.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-markdown-code-block);font:var(--dsw-font-markdown-code-block-small)}',
      '.su-tv-section{display:grid;grid-column:1 / -1;grid-template-columns:subgrid;align-items:baseline;padding:12px 16px;max-height:150px;overflow-y:auto}',
      '.su-tv-section::-webkit-scrollbar-thumb{border:2px solid transparent;background-clip:padding-box;border-radius:var(--dsw-radius-sm)}',
      '.su-tv-section::-webkit-scrollbar-track{margin:6px 0}',
      '.su-tv-label{position:sticky;top:0;align-self:start;color:var(--dsw-alias-label-caption)}',
      '.su-tv-divider{grid-column:1 / -1;height:0.5px;background:var(--dsw-alias-border-l2)}',
      '.su-tv-text{min-width:0;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary)}',
      '.su-tv-text[data-error]{color:var(--dsw-alias-state-error-primary)}',
      '.su-tv-visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}'
    ].join('\n')

    function SessionUtilsToolView(props) {
      const disclosure = props.useDisclosure()
      const spec = props.spec
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const block = props.block
      const model = toolviewModel(block, spec, t)
      const title = t(model.titleKey)
      const open = Boolean(disclosure.expanded) && model.expandable
      const Icon = Primitives[spec.icon]
      const icon = primitiveComponent(Icon) ? h(Icon, { size: 14 }) : null
      const DisclosureRow = Primitives.DisclosureRow
      const InspectButton = Primitives.InspectButton
      const statusText = model.statusKey !== null ? t(model.statusKey) : null
      const stateClass = model.state === 'error' ? ' su-tv-error' : model.state === 'stopped' ? ' su-tv-stopped' : ''
      const collapsedContent = model.summaryText !== ''
        ? h(
          React.Fragment,
          null,
          h('span', { className: 'su-tv-sep', 'data-shimmer-decoration': true, 'aria-hidden': true }),
          h('span', { className: 'su-tv-summary' + stateClass }, model.summaryText)
        )
        : null

      if (!primitiveComponent(DisclosureRow)) {
        return h(
          'div',
          { className: 'su-tv-root', 'data-tool': props.toolName, 'data-state': model.state },
          h('span', { className: 'su-tv-title' }, title),
          model.summaryText !== '' ? h('span', { className: 'su-tv-summary' }, ' · ' + model.summaryText) : null
        )
      }

      let expandedContent = null
      if (open) {
        const sections = []
        if (model.inputText !== null) {
          sections.push(h(
            'div',
            { key: 'input', className: 'su-tv-section' },
            h('span', { className: 'su-tv-label' }, t('tv.input')),
            h('span', { className: 'su-tv-text' }, model.inputText)
          ))
        }
        if (model.inputText !== null && model.outputText !== null) {
          sections.push(h('span', { key: 'divider', className: 'su-tv-divider', 'aria-hidden': true }))
        }
        if (model.outputText !== null) {
          sections.push(h(
            'div',
            { key: 'output', className: 'su-tv-section' },
            h('span', { className: 'su-tv-label' }, t('tv.output')),
            h('span', { className: 'su-tv-text', 'data-error': model.state === 'error' || undefined }, model.outputText)
          ))
        }
        expandedContent = h(
          'div',
          { className: 'su-tv-body' },
          h('div', { className: 'su-tv-io' }, sections),
          typeof props.inspect === 'function' && primitiveComponent(InspectButton)
            ? h(InspectButton, { label: t('tv.inspect'), onClick: props.inspect })
            : null
        )
      }

      return h(
        'div',
        {
          className: 'su-tv-root',
          'data-inspect-scope': true,
          'data-tool': props.toolName,
          'data-state': model.state
        },
        statusText !== null ? h('span', { className: 'su-tv-visually-hidden' }, statusText) : null,
        h(
          DisclosureRow,
          {
            rowClassName: 'su-tv-row',
            leadingClassName: 'su-tv-leading',
            titleClassName: 'su-tv-title',
            icon,
            title,
            running: model.running,
            open,
            expandable: model.expandable,
            expandOnRowClick: true,
            keepContentWhenOpen: true,
            onToggle: disclosure.toggle,
            collapsedContent
          },
          expandedContent
        )
      )
    }


    /* ------------------------------------------------------------------ */
    /* Workspace lifecycle & scoped session search panel                    */
    /* ------------------------------------------------------------------ */

    /** Global sidebar panel id shared by the sidebar icon and the main view. */
    const UI_PANEL_ID = 'session-utils'
    /** Host UI search endpoint; the same read-only core backs session_search. */
    const UI_SEARCH_URL = '/session-utils/api/search'
    /** Host UI streamed search endpoint (Server-Sent Events per completed session). */
    const UI_SEARCH_STREAM_URL = '/session-utils/api/search/stream'
    /** Host endpoints backing the session management dialog. */
    const UI_SESSION_DETAIL_URL = '/session-utils/api/session/detail'
    const UI_SESSION_MODELS_URL = '/session-utils/api/session/models'
    const UI_SESSION_ACTION_URL = '/session-utils/api/session/action'
    /** Matches collected per UI search; total still counts every match. */
    const UI_SEARCH_LIMIT = 50
    /** Session rows shown per page in the management tab. */
    const UI_SESSION_PAGE = 30
    /** The eight session_search scopes, in documentation order. */
    const UI_SEARCH_SCOPES = ['title', 'context', 'thinking', 'tool_calls', 'user_input', 'context_inject', 'non_user_input', 'session_log']

    /** Readable message from a Host/Remote failure or a plain Error. */
    function uiErrorMessage(error) {
      if (error !== null && typeof error === 'object') {
        if (error.rpcError !== null && typeof error.rpcError === 'object' && typeof error.rpcError.message === 'string' && error.rpcError.message.length > 0) {
          return error.rpcError.message
        }
        if (typeof error.message === 'string' && error.message.length > 0) return error.message
      }
      return String(error)
    }

    /** Workspace Controller error code when a folder lies inside the application installation directory. */
    const INSTALLATION_DIRECTORY_ERROR = 'workspace/installation-directory'

    /**
     * Recognize a Workspace Controller installation-directory refusal across
     * client error shapes: the official WorkspaceCreateError carries rpcError
     * with code and details.path; the preflight check below throws the same
     * code/details fields directly.
     *
     * @param {unknown} failure - rejected create result.
     * @returns {{ code: string, path: string, message: string } | null} structured refusal, or null for other failures.
     */
    function uiInstallationDirectoryError(failure) {
      if (failure === null || typeof failure !== 'object') return null
      const rpc = failure.rpcError !== null && typeof failure.rpcError === 'object' ? failure.rpcError : failure
      if (rpc.code !== INSTALLATION_DIRECTORY_ERROR) return null
      const details = rpc.details !== null && typeof rpc.details === 'object'
        ? rpc.details
        : (failure.details !== null && typeof failure.details === 'object' ? failure.details : {})
      const path = typeof details.path === 'string' && details.path.length > 0 ? details.path : ''
      return { code: INSTALLATION_DIRECTORY_ERROR, path, message: uiErrorMessage(failure) }
    }

    /** Stable workspace id across DSH 0.4 (workspaceId) and older client views. */
    function uiWorkspaceId(workspace) {
      if (workspace === null || typeof workspace !== 'object') return ''
      return String(workspace.workspaceId ?? workspace.id ?? '')
    }

    /**
     * UI-facing actions over the official Workspace Controller and Host search.
     *
     * Creation uses the same controller as the built-in sidebar, then applies an
     * optional title only to a newly registered Workspace (never renaming an
     * existing one). Rename, delete and reorder use the controller's authorized
     * commands so permissions and the live workspace stream stay authoritative.
     */
    function createPanelActions(workspaces, openSession, post, get, stream) {
      return {
        async createWorkspace(input) {
          const path = typeof input?.path === 'string' ? input.path.trim() : ''
          if (path.length === 0) throw new Error('path is required')
          const acceptInstallationDirectory = input?.acceptInstallationDirectory === true
          const snapshotItems = workspaces.list.getSnapshot()?.items ?? []
          const before = new Set(snapshotItems.map(uiWorkspaceId))
          if (!acceptInstallationDirectory && typeof workspaces.insideInstallationDirectory === 'function') {
            // DSH 0.4.1+ can answer before the create RPC. Skip already registered
            // folders because the Host resolves them without the installation check.
            const key = path.replace(/[\\/]+$/u, '').toLowerCase()
            const known = Array.isArray(snapshotItems) && snapshotItems.some((workspace) => {
              const candidate = typeof workspace?.path === 'string' ? workspace.path : ''
              return candidate !== '' && candidate.replace(/[\\/]+$/u, '').toLowerCase() === key
            })
            let inside = false
            if (!known) {
              try {
                inside = (await workspaces.insideInstallationDirectory(path)) === true
              } catch {
                inside = false
              }
            }
            if (inside) {
              const failure = new Error('"' + path + '" is inside the installation directory, which an application update replaces')
              failure.code = INSTALLATION_DIRECTORY_ERROR
              failure.details = { path }
              throw failure
            }
          }
          const created = await workspaces.create(acceptInstallationDirectory
            ? { path, acceptInstallationDirectory: true }
            : { path })
          const id = uiWorkspaceId(created)
          const wasNew = id !== '' && !before.has(id)
          const title = typeof input?.title === 'string' ? input.title.trim() : ''
          let workspace = created
          let titleApplied = false
          if (wasNew && title.length > 0 && title !== String(created.title ?? '')) {
            workspace = await workspaces.rename(id, title)
            titleApplied = true
          }
          return { workspace, created: wasNew, titleApplied }
        },
        renameWorkspace(workspaceId, title) {
          return workspaces.rename(workspaceId, title)
        },
        deleteWorkspace(workspaceId) {
          return workspaces.delete(workspaceId)
        },
        moveWorkspace(workspaceId, beforeWorkspaceId) {
          return beforeWorkspaceId === undefined
            ? workspaces.insertBefore(workspaceId)
            : workspaces.insertBefore(workspaceId, beforeWorkspaceId)
        },
        openSession(sessionId) {
          return openSession(sessionId)
        },
        searchSessions(payload) {
          return post(UI_SEARCH_URL, payload)
        },
        searchSessionsStream(payload, options = {}) {
          if (typeof stream === 'function') return stream(UI_SEARCH_STREAM_URL, payload, options)
          const onFrame = typeof options?.onFrame === 'function' ? options.onFrame : () => {}
          return Promise.resolve(post(UI_SEARCH_URL, payload)).then((result) => {
            onFrame({ type: 'done', result })
            return result
          }, (failure) => {
            onFrame({ type: 'error', error: uiErrorMessage(failure) })
            throw failure
          })
        },
        archiveAllSessions(workspaceId) {
          if (typeof workspaces.archiveAllSessions !== 'function') {
            return Promise.reject(new Error('archiving all workspace sessions is unavailable in this client'))
          }
          return workspaces.archiveAllSessions(workspaceId)
        },
        sessionDetail(sessionId, options) {
          if (typeof get !== 'function') return Promise.reject(new Error('session detail endpoint is unavailable'))
          const confirmed = options !== null && typeof options === 'object' && options.confirmed === true ? '&confirm=1' : ''
          return get(UI_SESSION_DETAIL_URL + '?session_id=' + encodeURIComponent(sessionId) + confirmed)
        },
        sessionModels(options) {
          if (typeof get !== 'function') return Promise.reject(new Error('session model endpoint is unavailable'))
          const confirmed = options !== null && typeof options === 'object' && options.confirmed === true ? '?confirm=1' : ''
          return get(UI_SESSION_MODELS_URL + confirmed)
        },
        uiCapabilities() {
          if (typeof get !== 'function') return Promise.reject(new Error('capability endpoint is unavailable'))
          return get(CAPABILITIES_URL)
        },
        sessionAction(sessionId, action, payload) {
          return post(UI_SESSION_ACTION_URL, { ...(payload ?? {}), sessionId, action })
        }
      }
    }

    const UI_PANEL_CSS = "\n.su-console{height:100%;width:100%;min-width:0;box-sizing:border-box;overflow-y:auto;background-color:var(--dsw-alias-bg-base);background-image:radial-gradient(900px 360px at 8% -10%,color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent),transparent 70%);background-repeat:no-repeat;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55}\n.su-console *{box-sizing:border-box}\n.su-console [hidden]{display:none!important}\n.su-console-inner{display:flex;flex-direction:column;gap:20px;width:100%;max-width:1040px;min-height:100%;margin:0 auto;padding:32px clamp(24px,4vw,52px) 56px}\n.su-console-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px 20px}\n.su-console-brand{display:flex;align-items:center;gap:14px;min-width:0}\n.su-console-mark{display:flex;flex:none;align-items:center;justify-content:center;width:46px;height:46px;border-radius:14px;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground,#fff);box-shadow:0 12px 26px -14px color-mix(in srgb,var(--dsw-alias-state-business-primary) 65%,transparent)}\n.su-console-heading{display:flex;flex-direction:column;gap:3px;min-width:0}\n.su-console-title{margin:0;font-size:24px;line-height:30px;font-weight:650;letter-spacing:-.025em}\n.su-console-sub{margin:0;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary)}\n.su-console-meta{display:flex;align-items:center;gap:8px;flex:none}\n.su-console-badge{display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)) 80%,transparent);color:var(--dsw-alias-label-secondary);font-size:11.5px;font-weight:500;backdrop-filter:blur(8px)}\n.su-console-badge::before{content:'';width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent)}\n.su-console-tabs{display:inline-flex;align-self:flex-start;align-items:center;gap:4px;padding:4px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:15px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)) 78%,transparent);box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent);backdrop-filter:blur(10px)}\n.su-console-tab{display:inline-flex;align-items:center;gap:7px;min-height:34px;padding:6px 16px;border:0;border-radius:11px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;transition:background .16s ease,color .16s ease,box-shadow .16s ease}\n.su-console-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}\n.su-console-tab[data-active=\"true\"]{background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-state-business-primary);font-weight:650;box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent)}\n.su-console-tab-icon{display:inline-flex;align-items:center;justify-content:center}\n.su-console button:focus-visible,.su-console input:focus-visible,.su-console select:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}\n.su-ui-view{display:flex;flex-direction:column;gap:16px;min-width:0}\n.su-ui-card{display:flex;flex-direction:column;gap:14px;min-width:0;padding:20px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:18px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent),0 14px 34px -28px color-mix(in srgb,var(--dsw-alias-label-primary) 42%,transparent)}\n.su-ui-add-card,.su-ui-search-hero{background:linear-gradient(145deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base))),var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)) 58%)}\n.su-ui-card-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 16px}\n.su-ui-card-heading{display:flex;align-items:flex-start;gap:10px;min-width:0}\n.su-ui-icon-tile{display:inline-flex;flex:none;align-items:center;justify-content:center;width:34px;height:34px;border-radius:11px;background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-state-business-primary)}\n.su-ui-icon-tile-sm{width:28px;height:28px;border-radius:9px}\n.su-ui-card-title{margin:0;font-size:14px;line-height:1.45;font-weight:650;letter-spacing:-.005em}\n.su-ui-desc{margin:3px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}\n.su-ui-muted{font-size:12px;color:var(--dsw-alias-label-secondary)}\n.su-ui-loading{display:inline-flex;align-items:center;gap:8px}\n.su-ui-loading::before{content:'';flex:none;width:13px;height:13px;border-radius:50%;border:2px solid color-mix(in srgb,var(--dsw-alias-label-primary) 16%,transparent);border-top-color:var(--dsw-alias-state-business-primary);animation:su-ui-spin .8s linear infinite}\n@keyframes su-ui-spin{to{transform:rotate(360deg)}}\n.su-ui-notice{display:flex;align-items:flex-start;gap:8px;padding:10px 13px;border:1px solid transparent;border-radius:12px;font-size:12.5px;line-height:1.5;overflow-wrap:anywhere}\n.su-ui-notice[data-tone=\"ok\"]{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 9%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 24%,transparent)}\n.su-ui-notice[data-tone=\"error\"]{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 24%,transparent)}\n.su-ui-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:6px 13px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:10px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;font-weight:500;line-height:1.3;white-space:nowrap;cursor:pointer;box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent);transition:background .14s ease,border-color .14s ease,color .14s ease,transform .14s ease,box-shadow .14s ease}\n.su-ui-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);transform:translateY(-1px)}\n.su-ui-btn:active:not(:disabled){transform:translateY(0)}\n.su-ui-btn:disabled{opacity:.46;cursor:default;box-shadow:none}\n.su-ui-btn-primary{border-color:transparent;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:650;box-shadow:0 8px 18px -10px color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,transparent)}\n.su-ui-btn-primary:hover:not(:disabled){background:var(--dsw-alias-state-business-primary);filter:brightness(1.06)}\n.su-ui-btn-danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 38%,transparent)}\n.su-ui-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 11%,transparent)}\n.su-ui-btn-sm{min-height:30px;padding:4px 10px;border-radius:9px;font-size:12px}\n.su-ui-icon-btn{flex:none;width:30px;height:30px;min-height:30px;padding:0}\n.su-ui-ws-actions>.su-ui-btn:not(.su-ui-btn-primary),.su-ui-session-actions>.su-ui-btn:not(.su-ui-btn-primary){border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary);box-shadow:none}\n.su-ui-ws-actions>.su-ui-btn:hover:not(:disabled),.su-ui-session-actions>.su-ui-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}\n.su-ui-ws-actions>.su-ui-btn.su-ui-btn-danger:not(:disabled):hover{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}\n.su-ui-form-row{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) auto;align-items:end;gap:10px}\n.su-ui-field{display:flex;flex-direction:column;gap:6px;min-width:0;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}\n.su-ui-input{width:100%;min-width:0;height:38px;padding:7px 12px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:10px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.3;transition:border-color .14s ease,box-shadow .14s ease,background .14s ease}\n.su-ui-input:hover{border-color:color-mix(in srgb,var(--dsw-alias-label-primary) 24%,transparent)}\n.su-ui-input:focus-visible{box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent)}\n.su-ui-input::placeholder{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));opacity:.82}\n.su-ui-ws-list{display:flex;flex-direction:column;gap:2px;margin:0 -10px -6px}\n.su-ui-ws{display:flex;flex-wrap:wrap;align-items:flex-start;gap:12px 16px;padding:11px 10px;border-radius:13px;transition:background .14s ease}\n.su-ui-ws:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent)}\n.su-ui-ws-icon{display:inline-flex;flex:none;align-items:center;justify-content:center;width:36px;height:36px;border-radius:11px;background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-state-business-primary)}\n.su-ui-ws-main{display:flex;flex:1 1 260px;flex-direction:column;gap:3px;min-width:0}\n.su-ui-ws-title-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;min-width:0}\n.su-ui-ws-title{font-size:13.5px;font-weight:650;letter-spacing:-.005em;overflow-wrap:anywhere}\n.su-ui-ws-meta{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap}\n.su-ui-path{display:block;max-width:100%;overflow:hidden;color:var(--dsw-alias-label-secondary);font:11.5px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;text-overflow:ellipsis;white-space:nowrap}\n.su-ui-ws-actions{display:flex;flex:none;flex-wrap:wrap;align-items:center;gap:3px;margin-left:auto}\n.su-ui-ws-rename,.su-ui-session-rename{display:flex;flex:1 1 240px;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}\n.su-ui-ws-rename .su-ui-input,.su-ui-session-rename .su-ui-input{flex:1 1 180px;height:30px;min-width:0;max-width:320px;padding:4px 9px;font-size:12.5px}\n.su-ui-confirm,.su-ui-session-confirm{display:flex;flex:1 0 100%;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);font-size:12px}\n.su-ui-confirm-actions{display:flex;flex-wrap:wrap;gap:6px}\n.su-ui-search-card{gap:16px;padding:22px}\n.su-ui-search-main{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px}\n.su-ui-search-field{display:flex;flex:1 1 320px;flex-direction:column;gap:6px;min-width:0;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}\n.su-ui-search-box{position:relative;display:flex;align-items:center}\n.su-ui-search-glyph{position:absolute;left:13px;display:flex;color:var(--dsw-alias-label-secondary);pointer-events:none;transition:color .14s ease}\n.su-ui-search-box:focus-within .su-ui-search-glyph{color:var(--dsw-alias-state-business-primary)}\n.su-ui-search-input{width:100%;height:46px;padding:8px 14px 8px 40px;border-radius:14px;font-size:14px;background:var(--dsw-alias-bg-base)}\n.su-ui-search-main>.su-ui-btn-primary{min-height:46px;padding:0 24px;border-radius:14px;font-size:13.5px}\n.su-ui-search-controls{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.5fr);gap:10px}\n.su-ui-flags{display:flex;flex-wrap:wrap;gap:8px 18px}\n.su-ui-check{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer}\n.su-ui-check input{width:15px;height:15px;margin:0;accent-color:var(--dsw-alias-state-business-primary)}\n.su-ui-scope-hint{margin:0;padding:7px 11px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 6%,transparent);font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}\n.su-ui-results{display:flex;flex-direction:column;gap:12px;min-width:0}\n.su-ui-summary{display:flex;flex-wrap:wrap;align-items:center;gap:5px 14px;padding:10px 13px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));border-radius:13px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}\n.su-ui-summary strong{color:var(--dsw-alias-label-primary);font-weight:650}\n.su-ui-result{display:flex;flex-direction:column;gap:10px;min-width:0;padding:15px 16px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:15px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-label-primary) 3%,transparent);transition:border-color .15s ease,box-shadow .15s ease,transform .15s ease}\n.su-ui-result:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 32%,var(--dsw-alias-border-l1,rgba(127,127,127,.22)));box-shadow:0 12px 26px -22px color-mix(in srgb,var(--dsw-alias-label-primary) 38%,transparent);transform:translateY(-1px)}\n.su-ui-result-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;width:100%;padding:2px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}\n.su-ui-result-leading{display:inline-flex;flex:none;align-items:center;justify-content:center;width:32px;height:32px;border-radius:10px;background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-state-business-primary)}\n.su-ui-result-head>.su-ui-result-count{margin-top:2px}\n.su-ui-result-head:hover .su-ui-result-title{color:var(--dsw-alias-state-business-primary)}\n.su-ui-result-title{font-size:13.5px;font-weight:650;letter-spacing:-.005em;overflow-wrap:anywhere;transition:color .14s ease}\n.su-ui-result-meta{display:flex;flex-wrap:wrap;gap:3px 10px;margin-top:3px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}\n.su-ui-result-count{flex:none;padding:3px 9px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));border-radius:999px;font-size:11px;font-weight:500;white-space:nowrap;color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,var(--dsw-alias-label-primary) 3%,transparent)}\n.su-ui-matches{display:flex;flex-direction:column;gap:6px;margin:0;padding:0;list-style:none}\n.su-ui-match{display:flex;flex-wrap:wrap;align-items:flex-start;gap:6px;padding:7px 9px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent)}\n.su-ui-badge{flex:none;padding:1px 6px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));border-radius:6px;font:10.5px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--dsw-alias-label-secondary);white-space:nowrap}\n.su-ui-snippet{flex:1 1 220px;min-width:0;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;white-space:pre-wrap}\n.su-ui-empty-card{align-items:center;justify-content:center;padding:30px 20px;text-align:center}\n.su-ui-empty-icon{display:inline-flex;align-items:center;justify-content:center;width:42px;height:42px;border-radius:13px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent);color:var(--dsw-alias-label-secondary)}\n.su-ui-filter-grid{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:10px}\n.su-ui-session-list{display:flex;flex-direction:column;gap:2px;margin:0 -10px -6px}\n.su-ui-session{display:flex;flex-wrap:wrap;align-items:flex-start;gap:12px 14px;padding:11px 10px;border-radius:13px;transition:background .14s ease}\n.su-ui-session:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent)}\n.su-ui-session-avatar{display:inline-flex;flex:none;align-items:center;justify-content:center;width:36px;height:36px;border-radius:11px;background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-state-business-primary);transition:box-shadow .14s ease,background .14s ease,color .14s ease}\n.su-ui-session-avatar[data-running=\"true\"]{box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent)}\n.su-ui-session-avatar[data-archived=\"true\"]{background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);color:var(--dsw-alias-label-secondary)}\n.su-ui-session-main{display:flex;flex:1 1 260px;flex-direction:column;gap:3px;min-width:0}\n.su-ui-session-title-row{display:flex;flex-wrap:wrap;align-items:center;gap:5px 8px;min-width:0}\n.su-ui-session-title{font-size:13.5px;font-weight:650;letter-spacing:-.005em;overflow-wrap:anywhere}\n.su-ui-session-rename{flex:1 1 100%}\n.su-ui-session-meta{display:flex;flex-wrap:wrap;gap:2px 8px;min-width:0;font-size:11.5px;color:var(--dsw-alias-label-secondary)}\n.su-ui-session-id{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}\n.su-ui-session-actions{display:flex;flex:none;flex-wrap:wrap;align-items:center;gap:3px;margin-left:auto;justify-content:flex-end}\n.su-ui-state{display:inline-flex;align-items:center;padding:1px 8px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:999px;font-size:10.5px;font-weight:500;line-height:1.55;color:var(--dsw-alias-label-secondary);white-space:nowrap}\n.su-ui-state[data-tone=\"running\"]{color:var(--dsw-alias-state-business-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 38%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,transparent)}\n.su-ui-state[data-tone=\"unread\"]{color:var(--dsw-alias-state-business-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,transparent)}\n.su-ui-state[data-tone=\"failed\"]{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 38%,transparent)}\n.su-ui-pager{display:flex;justify-content:center;margin-top:10px}\n\n.su-ui-row-menu{position:relative;flex:none}\n.su-ui-kebab{color:var(--dsw-alias-label-secondary)}\n.su-ui-kebab:hover:not(:disabled){color:var(--dsw-alias-label-primary)}\n.su-ui-menu{position:absolute;right:0;top:calc(100% + 6px);z-index:60;display:flex;flex-direction:column;gap:2px;min-width:170px;padding:5px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.26));border-radius:13px;background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(18px));box-shadow:var(--dsw-elevation-panel,0 16px 38px -20px rgba(0,0,0,.45));animation:su-ui-menu-in .12s ease}\n.su-ui-menu-item{display:flex;align-items:center;width:100%;min-height:32px;padding:6px 10px;border:0;border-radius:9px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;line-height:1.35;text-align:left;white-space:nowrap;cursor:pointer;transition:background .12s ease,color .12s ease}\n.su-ui-menu-item:hover:not(:disabled),.su-ui-menu-item:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}\n.su-ui-menu-item:disabled{opacity:.42;cursor:default}\n.su-ui-menu-item[data-danger=\"true\"]{color:var(--dsw-alias-state-error-primary)}\n.su-ui-menu-item[data-danger=\"true\"]:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}\n.su-ui-drag-handle{display:inline-flex;flex:none;align-items:center;justify-content:center;width:20px;height:30px;margin-left:-6px;border-radius:7px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));cursor:grab;user-select:none;transition:background .12s ease,color .12s ease,opacity .12s ease}\n.su-ui-drag-handle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}\n.su-ui-drag-handle:active{cursor:grabbing}\n.su-ui-drag-handle[data-disabled=\"true\"]{opacity:.35;cursor:default;pointer-events:none}\n.su-ui-ws[data-su-dragging=\"true\"]{opacity:.52}\n.su-ui-ws[data-su-drop=\"before\"]{box-shadow:inset 0 2px 0 var(--dsw-alias-state-business-primary)}\n.su-ui-ws[data-su-drop=\"after\"]{box-shadow:inset 0 -2px 0 var(--dsw-alias-state-business-primary)}\n.su-ui-select{position:relative;min-width:0;width:100%}\n.su-ui-select-trigger{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;height:38px;padding:7px 10px 7px 12px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.3;text-align:left;cursor:pointer;transition:border-color .14s ease,background .14s ease,box-shadow .14s ease}\n.su-ui-select-trigger:hover{border-color:color-mix(in srgb,var(--dsw-alias-label-primary) 24%,transparent);background:var(--dsw-alias-interactive-bg-hover)}\n.su-ui-select-trigger[data-open=\"true\"]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent)}\n.su-ui-select-value{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.su-ui-select-chevron{display:inline-flex;flex:none;color:var(--dsw-alias-label-secondary);transition:transform .16s ease}\n.su-ui-select-trigger[data-open=\"true\"] .su-ui-select-chevron{transform:rotate(180deg)}\n.su-ui-select-menu{position:absolute;top:calc(100% + 6px);left:0;right:0;z-index:50;display:flex;flex-direction:column;gap:2px;max-height:260px;overflow:auto;padding:5px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.26));border-radius:14px;background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(18px));box-shadow:var(--dsw-elevation-panel,0 16px 38px -20px rgba(0,0,0,.45));animation:su-ui-menu-in .12s ease}\n@keyframes su-ui-menu-in{from{opacity:0;transform:translateY(-3px)}to{opacity:1;transform:translateY(0)}}\n.su-ui-select-option{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:32px;padding:6px 9px 6px 11px;border:0;border-radius:9px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;line-height:1.35;text-align:left;cursor:pointer;transition:background .12s ease,color .12s ease}\n.su-ui-select-option:hover,.su-ui-select-option[data-active=\"true\"]{background:var(--dsw-alias-interactive-bg-hover)}\n.su-ui-select-option[aria-selected=\"true\"]{background:var(--dsw-alias-state-business-tertiary,color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent));color:var(--dsw-alias-state-business-primary);font-weight:600}\n.su-ui-select-option-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.su-ui-select-check{display:inline-flex;flex:none;color:var(--dsw-alias-state-business-primary)}\n\n.su-ui-modal-backdrop{position:fixed;inset:0;z-index:120;display:flex;align-items:center;justify-content:center;padding:24px;background:color-mix(in srgb,#000000 38%,transparent);backdrop-filter:blur(2px)}\n.su-ui-modal{display:flex;flex-direction:column;gap:14px;width:min(880px,100%);max-height:min(86vh,860px);overflow:auto;padding:20px 22px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.26));border-radius:20px;background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(18px));box-shadow:var(--dsw-elevation-panel,0 24px 60px -24px rgba(0,0,0,.45));color:var(--dsw-alias-label-primary);animation:su-ui-menu-in .14s ease}\n.su-ui-manage-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}\n.su-ui-manage-heading{display:flex;align-items:center;gap:12px;min-width:0}\n.su-ui-manage-titles{display:flex;flex-direction:column;gap:2px;min-width:0}\n.su-ui-manage-title{margin:0;font-size:16px;line-height:1.4;font-weight:650;letter-spacing:-.015em;overflow-wrap:anywhere}\n.su-ui-manage-head-actions{display:flex;flex:none;align-items:center;gap:6px}\n.su-ui-manage-tabs{align-self:flex-start;display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px;padding:4px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:13px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)) 78%,transparent)}\n.su-ui-manage-tab{display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:6px 14px;border:0;border-radius:10px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;transition:background .14s ease,color .14s ease}\n.su-ui-manage-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}\n.su-ui-manage-tab[data-active=\"true\"]{background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-state-business-primary);font-weight:650}\n.su-ui-manage-body{display:flex;flex-direction:column;gap:12px;min-width:0}\n.su-ui-manage-stack{display:flex;flex-direction:column;gap:12px;min-width:0}\n.su-ui-manage-section{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:14px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)) 86%,transparent)}\n.su-ui-manage-section-title{display:flex;align-items:center;gap:7px;margin:0;font-size:12.5px;font-weight:650;letter-spacing:.01em;color:var(--dsw-alias-label-primary)}\n.su-ui-manage-section-title::before{content:'';flex:none;width:3px;height:12px;border-radius:999px;background:var(--dsw-alias-state-business-primary)}\n.su-ui-manage-meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px 18px}\n.su-ui-manage-meta-row{display:flex;flex-direction:column;gap:2px;min-width:0}\n.su-ui-manage-meta-label{font-size:11px;color:var(--dsw-alias-label-secondary)}\n.su-ui-manage-meta-value{font-size:12.5px;line-height:1.5;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}\n.su-ui-manage-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(104px,1fr));gap:8px}\n.su-ui-manage-stat{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 3%,transparent)}\n.su-ui-manage-stat-label{font-size:11px;color:var(--dsw-alias-label-secondary)}\n.su-ui-manage-stat-value{font-size:14px;font-weight:650;color:var(--dsw-alias-label-primary)}\n.su-ui-manage-usage{display:flex;flex-direction:column;gap:4px;font-size:12px}\n.su-ui-manage-metric{display:flex;align-items:baseline;justify-content:space-between;gap:10px;font-size:12px}\n.su-ui-manage-metric strong{font-size:14px;font-weight:650}\n.su-ui-manage-list{display:flex;flex-direction:column;gap:6px;min-width:0}\n.su-ui-manage-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0;padding:8px 10px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent)}\n.su-ui-manage-row-main{display:flex;flex-direction:column;gap:2px;min-width:0}\n.su-ui-manage-row-title{font-size:12.5px;font-weight:600;overflow-wrap:anywhere}\n.su-ui-manage-row-badges{display:flex;flex:none;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px}\n.su-ui-manage-events{display:flex;flex-direction:column;gap:5px;margin:0;padding:0;list-style:none}\n.su-ui-manage-event{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 3%,transparent);font-size:12px}\n.su-ui-manage-badges{display:flex;flex-wrap:wrap;align-items:center;gap:6px}\n.su-ui-manage-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}\n.su-ui-manage-action-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}\n.su-ui-manage-form{display:flex;flex-direction:column;gap:10px}\n.su-ui-manage-form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;align-items:end}\n.su-ui-manage-form-note{align-self:end;margin:0 0 9px}\n.su-ui-queue-item{display:flex;flex-direction:column;gap:6px;min-width:0;padding:9px 10px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:11px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 3%,transparent)}\n.su-ui-queue-head{display:flex;align-items:center;gap:8px;min-width:0}\n.su-ui-queue-text{font-size:12.5px;line-height:1.5;overflow-wrap:anywhere;white-space:pre-wrap}\n.su-ui-queue-edit{display:flex;flex-wrap:wrap;align-items:center;gap:6px}\n.su-ui-queue-edit .su-ui-input{flex:1 1 200px;min-width:0;height:32px}\n.su-ui-queue-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}\n.su-ui-danger-zone{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,var(--dsw-alias-border-l1,rgba(127,127,127,.22)));background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 5%,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)))}\n.su-ui-danger-zone .su-ui-manage-section-title::before{background:var(--dsw-alias-state-error-primary)}\n@media (max-width:767px){\n.su-console-inner{padding:24px 18px 38px}\n.su-console-title{font-size:21px}\n.su-console-tabs{align-self:stretch;justify-content:space-between}\n.su-console-tab{flex:1;justify-content:center;padding-inline:10px}\n.su-ui-card{padding:16px;border-radius:16px}\n.su-ui-search-card{padding:18px}\n.su-ui-form-row,.su-ui-search-controls,.su-ui-filter-grid{grid-template-columns:1fr}\n.su-ui-ws-actions,.su-ui-session-actions{margin-left:0;justify-content:flex-start}\n.su-ui-ws-icon,.su-ui-session-avatar{width:32px;height:32px;border-radius:10px}\n}\n@media (pointer:coarse){\n.su-ui-input,.su-ui-search-input,.su-ui-select-trigger{font-size:16px}\n}\n@media (prefers-reduced-motion:reduce){\n.su-ui-loading::before{animation:none}\n.su-ui-btn,.su-ui-ws,.su-ui-session,.su-ui-result,.su-ui-input,.su-ui-select-trigger,.su-ui-select-chevron,.su-ui-menu,.su-ui-select-menu,.su-console-tab{transition:none!important;animation:none!important}\n.su-ui-btn:hover:not(:disabled),.su-ui-result:hover{transform:none!important}\n}\n@media (max-width:767px){\n.su-ui-modal-backdrop{padding:12px}\n.su-ui-modal{max-height:92vh;padding:16px;border-radius:16px}\n.su-ui-manage-tabs{align-self:stretch}\n.su-ui-manage-tab{flex:1}\n.su-ui-manage-row{align-items:flex-start;flex-wrap:wrap}\n.su-ui-manage-meta{grid-template-columns:1fr}\n}\n@media (prefers-reduced-motion:reduce){\n.su-ui-modal,.su-ui-manage-tab{animation:none!important;transition:none!important}\n}\n"


    /** Sidebar glyph for the Session Utils panel: two list rows and a magnifier. */
    function SessionUtilsPanelGlyph(props) {
      const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 18
      return h('svg', { viewBox: '0 0 16 16', width: size, height: size, fill: 'none', 'aria-hidden': true },
        h('rect', { x: 1.7, y: 2.1, width: 8.8, height: 3.1, rx: 1.15, stroke: 'currentColor', strokeWidth: 1.25 }),
        h('rect', { x: 1.7, y: 6.7, width: 7.2, height: 3.1, rx: 1.15, stroke: 'currentColor', strokeWidth: 1.25 }),
        h('path', { d: 'M1.9 12.4h5.9', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }),
        h('circle', { cx: 11.4, cy: 11.3, r: 2.2, stroke: 'currentColor', strokeWidth: 1.25 }),
        h('path', { d: 'm13 12.9 1.5 1.5', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }))
    }

    /** Small magnifier inside the search box. */
    function SessionUtilsSearchGlyph() {
      return h('svg', { viewBox: '0 0 16 16', width: 15, height: 15, fill: 'none', 'aria-hidden': true },
        h('circle', { cx: 7, cy: 7, r: 4.3, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', { d: 'm10.2 10.2 3.2 3.2', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }))
    }

    /** Tiny folder glyph for workspace surfaces. */
    function UiIconWorkspace() {
      return h('svg', { viewBox: '0 0 16 16', width: 17, height: 17, fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M2 4.2c0-.7.5-1.2 1.2-1.2h3l1.3 1.4h5.3c.7 0 1.2.5 1.2 1.2v5.2c0 .7-.5 1.2-1.2 1.2H3.2c-.7 0-1.2-.5-1.2-1.2V4.2Z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }),
        h('path', { d: 'M2.3 6.2h11.4', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }))
    }

    /** Tiny chat glyph for session surfaces. */
    function UiIconChat() {
      return h('svg', { viewBox: '0 0 16 16', width: 17, height: 17, fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M2.2 4.4c0-1 .8-1.8 1.8-1.8h8c1 0 1.8.8 1.8 1.8v5c0 1-.8 1.8-1.8 1.8H7.3L4 13.4v-2.2h-.1c-.9 0-1.7-.8-1.7-1.8v-5Z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }),
        h('path', { d: 'M5 6.2h6M5 8.5h4', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }))
    }

    /** Plus glyph for add forms. */
    function UiIconPlus() {
      return h('svg', { viewBox: '0 0 16 16', width: 17, height: 17, fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M8 3.2v9.6M3.2 8h9.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }))
    }

    /** Grip glyph used by the workspace drag handle. */
    function UiIconGrip() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'currentColor', 'aria-hidden': true },
        h('circle', { cx: 5.5, cy: 4, r: 1.15 }),
        h('circle', { cx: 10.5, cy: 4, r: 1.15 }),
        h('circle', { cx: 5.5, cy: 8, r: 1.15 }),
        h('circle', { cx: 10.5, cy: 8, r: 1.15 }),
        h('circle', { cx: 5.5, cy: 12, r: 1.15 }),
        h('circle', { cx: 10.5, cy: 12, r: 1.15 }))
    }

    /** Horizontal ellipsis glyph for row action menus. */
    function UiIconMore() {
      return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'currentColor', 'aria-hidden': true },
        h('circle', { cx: 3.2, cy: 8, r: 1.25 }),
        h('circle', { cx: 8, cy: 8, r: 1.25 }),
        h('circle', { cx: 12.8, cy: 8, r: 1.25 }))
    }

    /** Down chevron for custom selects. */
    function UiIconChevron() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': true },
        h('path', { d: 'm4.2 6.2 3.8 3.8 3.8-3.8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    /** Check glyph for the selected dropdown option. */
    function UiIconCheck() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': true },
        h('path', { d: 'm3.4 8.3 2.9 2.9 6.3-6.4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    /**
     * Three-dot row action menu. The trigger is the only visible control on the
     * row's right side; options open in a host-material popover.
     * @param {object} props - label, items ({label, onSelect, danger?, disabled?}), busy.
     * @returns {object | null} the menu, or null when no option is available.
     */
    /** Inline secondary confirmation for a UI feature whose mirrored tool needs approval. */
    function UiApprovalPrompt(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      return h('div', { className: 'su-ui-confirm', role: 'group', 'data-su-approval-confirm': props.feature ?? 'true' },
        h('span', null, t('ui.gate.approval', { tool: props.tool })),
        h('div', { className: 'su-ui-confirm-actions' },
          h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-primary', disabled: props.busy === true, onClick: props.onConfirm }, t('ui.gate.confirm')),
          h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: props.busy === true, onClick: props.onCancel }, t('ui.gate.cancel'))))
    }
    function RowMenu(props) {
      const items = (Array.isArray(props.items) ? props.items : []).filter((item) => item !== null && item !== undefined)
      const [open, setOpen] = React.useState(false)
      const rootRef = React.useRef(null)
      React.useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined
        const onPointerDown = (event) => {
          if (rootRef.current !== null && rootRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])
      if (items.length === 0) return null
      return h('div', { className: 'su-ui-row-menu', ref: rootRef },
        h('button', {
          type: 'button',
          className: 'su-ui-btn su-ui-btn-sm su-ui-icon-btn su-ui-kebab',
          'aria-haspopup': 'menu',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': props.label,
          title: props.label,
          disabled: props.busy === true,
          onClick: () => setOpen((value) => !value)
        }, h(UiIconMore)),
        open
          ? h('div', {
              className: 'su-ui-menu',
              role: 'menu',
              'aria-label': props.label,
              'data-menu-material': '',
              onClick: (event) => { if (event !== undefined && typeof event.stopPropagation === 'function') event.stopPropagation() }
            }, items.map((item, index) => h('button', {
              key: String(index),
              type: 'button',
              role: 'menuitem',
              className: 'su-ui-menu-item',
              'data-danger': item.danger === true ? 'true' : 'false',
              disabled: props.busy === true || item.disabled === true,
              onClick: () => {
                setOpen(false)
                item.onSelect()
              }
            }, item.label)))
          : null)
    }

    /**
     * Rounded custom select matching the host menu material. Native <select>
     * popups are rectangular and OS-styled, so the panel renders its own listbox
     * trigger and popover with keyboard and outside-click dismissal.
     * @param {object} props - value, options ({value,label}), onChange, ariaLabel.
     * @returns {object} the select control.
     */
    function UiSelect(props) {
      const options = Array.isArray(props.options) ? props.options : []
      const value = props.value
      const selectedIndex = options.findIndex((option) => option.value === value)
      const selected = selectedIndex >= 0 ? options[selectedIndex] : options[0]
      const [open, setOpen] = React.useState(false)
      const [activeIndex, setActiveIndex] = React.useState(-1)
      const rootRef = React.useRef(null)
      const menuRef = React.useRef(null)
      const close = () => {
        setOpen(false)
        setActiveIndex(-1)
      }
      React.useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined
        const onPointerDown = (event) => {
          if (rootRef.current !== null && rootRef.current.contains(event.target)) return
          close()
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape' && event.defaultPrevented !== true) close()
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])
      const choose = (next) => {
        close()
        if (next !== value && typeof props.onChange === 'function') props.onChange(next)
      }
      React.useEffect(() => {
        if (!open) return undefined
        const list = menuRef.current
        if (list === null || typeof list.querySelector !== 'function') return undefined
        const active = list.querySelector('[data-active="true"]')
        if (active !== null && typeof active.scrollIntoView === 'function') {
          active.scrollIntoView({ block: 'nearest' })
        }
        return undefined
      }, [open, activeIndex])
      const onTriggerKeyDown = (event) => {
        if (event.key === 'Escape') {
          if (open) {
            event.preventDefault()
            close()
          }
          return
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          if (!open) {
            setOpen(true)
            setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0)
            return
          }
          if (options.length === 0) return
          const delta = event.key === 'ArrowDown' ? 1 : -1
          setActiveIndex((previous) => {
            const base = previous < 0 ? Math.max(0, selectedIndex) : previous
            return (base + delta + options.length) % options.length
          })
          return
        }
        if (event.key === 'Enter' && open && activeIndex >= 0 && activeIndex < options.length) {
          event.preventDefault()
          choose(options[activeIndex].value)
        }
      }
      const onMenuKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          close()
          return
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          if (options.length === 0) return
          const delta = event.key === 'ArrowDown' ? 1 : -1
          setActiveIndex((previous) => {
            const base = previous < 0 ? Math.max(0, selectedIndex) : previous
            return (base + delta + options.length) % options.length
          })
          return
        }
        if (event.key === 'Enter' && activeIndex >= 0 && activeIndex < options.length) {
          event.preventDefault()
          choose(options[activeIndex].value)
        }
      }
      return h('div', { className: 'su-ui-select', 'data-su-select': props['aria-label'] ?? '', ref: rootRef },
        h('button', {
          type: 'button',
          className: 'su-ui-select-trigger',
          'aria-haspopup': 'listbox',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': props['aria-label'],
          'aria-describedby': props['aria-describedby'],
          'data-open': open ? 'true' : 'false',
          onClick: () => {
            if (open) {
              close()
              return
            }
            setOpen(true)
            setActiveIndex(selectedIndex)
          },
          onKeyDown: onTriggerKeyDown
        },
          h('span', { className: 'su-ui-select-value' }, selected === undefined ? '' : String(selected.label)),
          h('span', { className: 'su-ui-select-chevron', 'aria-hidden': true }, h(UiIconChevron))),
        open
          ? h('div', {
              className: 'su-ui-select-menu',
              role: 'listbox',
              'aria-label': props['aria-label'],
              'data-menu-material': '',
              ref: menuRef,
              tabIndex: -1,
              onKeyDown: onMenuKeyDown
            }, options.map((option, index) => h('button', {
              key: String(option.value),
              type: 'button',
              role: 'option',
              'aria-selected': option.value === value ? 'true' : 'false',
              'data-value': String(option.value),
              'data-active': index === activeIndex ? 'true' : 'false',
              className: 'su-ui-select-option',
              tabIndex: -1,
              onMouseEnter: () => setActiveIndex(index),
              onClick: () => choose(option.value)
            },
              h('span', { className: 'su-ui-select-option-label' }, String(option.label)),
              option.value === value ? h('span', { className: 'su-ui-select-check', 'aria-hidden': true }, h(UiIconCheck)) : null)))
          : null)
    }

    /** One registered workspace row with inline rename, reorder and delete confirmation. */
    function WorkspaceRow(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const capabilities = useCapabilities(props.capabilities)
      const cap = (id) => featureCapability(capabilities, id)
      const workspace = props.workspace ?? {}
      const items = Array.isArray(props.items) ? props.items : [workspace]
      const index = typeof props.index === 'number' ? props.index : 0
      const id = uiWorkspaceId(workspace)
      const title = String(workspace.title ?? '') || id
      const path = String(workspace.path ?? '')
      const actions = props.actions ?? {}
      const canRename = typeof props.useWorkspaceAccess === 'function' ? props.useWorkspaceAccess(id, 'workspace/rename') : true
      const canDelete = typeof props.useWorkspaceAccess === 'function' ? props.useWorkspaceAccess(id, 'workspace/delete') : true
      const canReorder = typeof props.useWorkspaceAccess === 'function' ? props.useWorkspaceAccess(id, 'workspace/insertBefore') : true
      const canStartSession = typeof props.useWorkspaceAccess === 'function' ? props.useWorkspaceAccess(id, 'session/create') : true
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState(title)
      const [confirming, setConfirming] = React.useState(false)
      const [confirmingAll, setConfirmingAll] = React.useState(false)
      const [pending, setPending] = React.useState('')
      const [error, setError] = React.useState('')
      const [approvalRequest, setApprovalRequest] = React.useState(null)
      const busy = pending !== ''

      const runGuarded = (featureId, action) => {
        const c = cap(featureId)
        if (!c.available) {
          setError(t('ui.gate.unavailable', { tool: c.tool }))
          return
        }
        if (c.approval) {
          setApprovalRequest({ featureId, tool: c.tool, run: action })
          return
        }
        action()
      }

      const beginRename = () => {
        setDraft(title)
        setError('')
        setConfirming(false)
        setConfirmingAll(false)
        setEditing(true)
      }
      const cancelRename = () => {
        setDraft(title)
        setError('')
        setEditing(false)
      }
      const performRename = async (next) => {
        setPending('rename')
        setError('')
        try {
          await actions.renameWorkspace(id, next)
          setEditing(false)
          props.onNotice('ok', t('ui.workspaces.renamed', { title: next }))
        } catch (failure) {
          setError(t('ui.workspaces.failed', { message: uiErrorMessage(failure) }))
        } finally {
          setPending('')
        }
      }
      const saveRename = () => {
        if (busy) return
        const next = draft.trim()
        if (next.length === 0) {
          setError(t('ui.workspaces.titleRequired'))
          return
        }
        if (next === String(workspace.title ?? '')) {
          setEditing(false)
          setError('')
          return
        }
        runGuarded('panel.workspace.rename', () => { void performRename(next) })
      }
      const moveTo = async (beforeId) => {
        if (busy) return
        setPending('move')
        setError('')
        try {
          await actions.moveWorkspace(id, beforeId)
          props.onNotice('ok', t('ui.workspaces.moved'))
        } catch (failure) {
          setError(t('ui.workspaces.failed', { message: uiErrorMessage(failure) }))
        } finally {
          setPending('')
        }
      }
      const moveUp = () => {
        if (index <= 0) return
        const beforeId = uiWorkspaceId(items[index - 1])
        runGuarded('panel.workspace.move', () => { void moveTo(beforeId) })
      }
      const moveDown = () => {
        if (index >= items.length - 1) return
        const anchor = index + 2 < items.length ? uiWorkspaceId(items[index + 2]) : undefined
        runGuarded('panel.workspace.move', () => { void moveTo(anchor) })
      }
      const remove = async () => {
        if (busy) return
        setPending('delete')
        setError('')
        try {
          await actions.deleteWorkspace(id)
          props.onNotice('ok', t('ui.workspaces.deleted', { title }))
        } catch (failure) {
          setConfirming(false)
          setError(t('ui.workspaces.failed', { message: uiErrorMessage(failure) }))
        } finally {
          setPending('')
        }
      }

      const archiveAll = async () => {
        if (busy) return
        setPending('archiveAll')
        setError('')
        try {
          const archivedIds = await actions.archiveAllSessions(id)
          setConfirmingAll(false)
          const count = Array.isArray(archivedIds) ? archivedIds.length : 0
          props.onNotice('ok', t('ui.workspaces.archiveAllDone', { count }))
        } catch (failure) {
          setConfirmingAll(false)
          setError(t('ui.workspaces.failed', { message: uiErrorMessage(failure) }))
        } finally {
          setPending('')
        }
      }

      const startSession = () => {
        if (busy) return
        if (typeof actions.newSessionInWorkspace !== 'function') {
          props.onNotice('error', t('ui.workspaces.newSessionFailed'))
          return
        }
        const opened = actions.newSessionInWorkspace(id)
        if (opened === false) props.onNotice('error', t('ui.workspaces.newSessionFailed'))
      }
      const requestStartSession = () => runGuarded('panel.workspace.newSession', startSession)

      const canMove = canReorder && cap('panel.workspace.move').available
      const canDrag = canMove && typeof props.onHandleDragStart === 'function'
      const dragLocked = busy || editing || confirming || confirmingAll || approvalRequest !== null || props.moving === true
      const menuItems = [
        canStartSession && cap('panel.workspace.newSession').available ? { label: t('ui.workspaces.newSession'), disabled: busy, onSelect: requestStartSession } : null,
        canRename && cap('panel.workspace.rename').available ? { label: t('ui.workspaces.rename'), disabled: busy, onSelect: beginRename } : null,
        canMove ? { label: t('ui.workspaces.up'), disabled: busy || index <= 0, onSelect: moveUp } : null,
        canMove ? { label: t('ui.workspaces.down'), disabled: busy || index >= items.length - 1, onSelect: moveDown } : null,
        typeof actions.archiveAllSessions === 'function' && cap('panel.workspace.archiveAll').available ? {
          label: t('ui.workspaces.archiveAll'),
          disabled: busy || (Number(props.sessionCount) || 0) <= 0,
          onSelect: () => { setError(''); setEditing(false); setConfirming(false); setConfirmingAll(true) }
        } : null,
        canDelete && cap('panel.workspace.delete').available ? { label: t('ui.workspaces.delete'), disabled: busy, danger: true, onSelect: () => { setError(''); setEditing(false); setConfirmingAll(false); setConfirming(true) } } : null
      ].filter((item) => item !== null)

      return h('div', {
        className: 'su-ui-ws',
        'data-su-workspace-row': id,
        'data-su-drop': props.dragMarker === 'before' || props.dragMarker === 'after' ? props.dragMarker : undefined,
        'data-su-dragging': props.dragging === true ? 'true' : undefined,
        onDragOver: (event) => {
          if (typeof props.onRowDragOver === 'function') props.onRowDragOver(id, event)
        },
        onDrop: (event) => {
          if (typeof props.onRowDrop === 'function') props.onRowDrop(id, event)
        }
      },
        canMove
          ? h('span', {
              className: 'su-ui-drag-handle',
              role: 'img',
              'data-su-drag-handle': id,
              'data-disabled': dragLocked || !canDrag ? 'true' : 'false',
              draggable: canDrag && !dragLocked,
              'aria-label': t('ui.row.drag'),
              title: t('ui.row.drag'),
              onDragStart: (event) => {
                if (!canDrag || dragLocked) return
                if (event !== undefined && typeof event.stopPropagation === 'function') event.stopPropagation()
                props.onHandleDragStart(id, event)
              },
              onDragEnd: (event) => {
                if (typeof props.onHandleDragEnd === 'function') props.onHandleDragEnd(id, event)
              }
            }, h(UiIconGrip))
          : null,
        h('span', { className: 'su-ui-ws-icon', 'aria-hidden': true }, h(UiIconWorkspace)),
        h('div', { className: 'su-ui-ws-main' },
          editing
            ? h('div', { className: 'su-ui-ws-rename' },
                h('input', {
                  type: 'text',
                  className: 'su-ui-input',
                  value: draft,
                  disabled: busy,
                  maxLength: 200,
                  autoFocus: true,
                  'aria-label': t('ui.workspaces.renameLabel', { title }),
                  onChange: (event) => setDraft(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      saveRename()
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      if (!busy) cancelRename()
                    }
                  }
                }),
                h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-primary', disabled: busy, onClick: saveRename }, pending === 'rename' ? t('ui.workspaces.save') + '…' : t('ui.workspaces.save')),
                h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy, onClick: cancelRename }, t('ui.workspaces.cancel')))
            : h('div', { className: 'su-ui-ws-title-row' },
                h('span', { className: 'su-ui-ws-title' }, title),
                h('span', { className: 'su-ui-ws-meta' }, t('ui.workspaces.sessions', { count: props.sessionCount ?? 0 }))),
          h('code', { className: 'su-ui-path', title: path }, path)),
        !editing && !confirming && !confirmingAll && approvalRequest === null ? h('div', { className: 'su-ui-ws-actions' },
          h(RowMenu, { label: t('ui.row.more'), busy: busy || props.moving === true, items: menuItems })) : null,
        approvalRequest !== null ? h(UiApprovalPrompt, {
          t,
          feature: approvalRequest.featureId,
          tool: approvalRequest.tool,
          busy,
          onConfirm: () => { const req = approvalRequest; setApprovalRequest(null); req.run() },
          onCancel: () => setApprovalRequest(null)
        }) : null,
        confirmingAll ? h('div', { className: 'su-ui-confirm', role: 'group', 'aria-label': t('ui.workspaces.archiveAll') },
          h('span', null, t('ui.workspaces.archiveAllConfirm')),
          h('div', { className: 'su-ui-confirm-actions' },
            h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-primary', disabled: busy, onClick: () => { void archiveAll() } }, pending === 'archiveAll' ? t('ui.manage.working') : t('ui.workspaces.archiveAllAction')),
            h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy, onClick: () => setConfirmingAll(false) }, t('ui.workspaces.cancel')))) : null,
        confirming ? h('div', { className: 'su-ui-confirm', role: 'group', 'aria-label': t('ui.workspaces.delete') },
          h('span', null, t('ui.workspaces.deleteConfirm')),
          h('div', { className: 'su-ui-confirm-actions' },
            h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-danger', disabled: busy, onClick: () => { void remove() } }, pending === 'delete' ? t('ui.workspaces.deleteAction') + '…' : t('ui.workspaces.deleteAction')),
            h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy, onClick: () => setConfirming(false) }, t('ui.workspaces.cancel')))) : null,
        error === '' ? null : h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert', style: { flexBasis: '100%' } }, error))
    }

    /** Workspaces tab: register, rename, reorder and remove registrations. */
    function WorkspacesView(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const capabilities = useCapabilities(props.capabilities)
      const cap = (id) => featureCapability(capabilities, id)
      const snapshot = props.snapshot ?? {}
      const items = Array.isArray(snapshot.items) ? snapshot.items : []
      const archived = new Set(Array.isArray(snapshot.archivedSessionIds) ? snapshot.archivedSessionIds.map(String) : [])
      const actions = props.actions ?? {}
      const canCreate = props.canCreate !== false
      const [path, setPath] = React.useState('')
      const [title, setTitle] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [drag, setDrag] = React.useState(null)
      const [movingId, setMovingId] = React.useState('')
      const [approvalRequest, setApprovalRequest] = React.useState(null)
      const [installationConfirm, setInstallationConfirm] = React.useState(null)
      const [listApproved, setListApproved] = React.useState(false)
      const notify = (tone, text) => setNotice({ tone, text })
      const requestApproval = (featureId, tool, run) => setApprovalRequest({ featureId, tool, run })
      const handleDragStart = (id, event) => {
        if (id === '' || movingId !== '') return
        try {
          if (event?.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData('text/plain', id)
          }
        } catch {
          // Synthetic events in tests may not implement dataTransfer fully.
        }
        setDrag({ sourceId: id, targetId: '', half: '' })
      }
      const handleDragEnd = () => setDrag(null)
      const handleDragOver = (targetId, event) => {
        if (drag === null || drag.sourceId === targetId || movingId !== '') return
        if (event !== undefined && typeof event.preventDefault === 'function') event.preventDefault()
        try {
          if (event?.dataTransfer) event.dataTransfer.dropEffect = 'move'
        } catch {
          // Ignore read-only dataTransfer shims.
        }
        let half = 'before'
        try {
          const rect = event?.currentTarget?.getBoundingClientRect?.()
          if (rect !== undefined && rect !== null && typeof event?.clientY === 'number') {
            half = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
          }
        } catch {
          // Fall back to inserting before the hovered row.
        }
        if (drag.targetId !== targetId || drag.half !== half) setDrag({ ...drag, targetId, half })
      }
      const commitDragMove = async (sourceId, targetId, half, confirmed) => {
        if (sourceId === targetId || movingId !== '' || typeof actions.moveWorkspace !== 'function') return
        const order = items.map(uiWorkspaceId)
        const targetIndex = order.indexOf(targetId)
        if (targetIndex < 0) return
        const beforeId = half === 'after' ? order[targetIndex + 1] : targetId
        if (beforeId === sourceId) return
        const rest = order.filter((workspaceId) => workspaceId !== sourceId)
        const insertAt = beforeId === undefined ? rest.length : rest.indexOf(beforeId)
        if (insertAt < 0) return
        const nextOrder = [...rest.slice(0, insertAt), sourceId, ...rest.slice(insertAt)]
        if (nextOrder.join('\u0000') === order.join('\u0000')) return
        const c = cap('panel.workspace.move')
        if (!c.available) {
          notify('error', t('ui.gate.unavailable', { tool: c.tool }))
          return
        }
        if (c.approval && confirmed !== true) {
          requestApproval('panel.workspace.move', c.tool, () => { void commitDragMove(sourceId, targetId, half, true) })
          return
        }
        setMovingId(sourceId)
        setNotice(null)
        try {
          await actions.moveWorkspace(sourceId, beforeId)
          notify('ok', t('ui.workspaces.moved'))
        } catch (failure) {
          notify('error', t('ui.workspaces.failed', { message: uiErrorMessage(failure) }))
        } finally {
          setMovingId('')
        }
      }
      const handleDrop = (targetId, event) => {
        if (drag === null) return
        if (event !== undefined && typeof event.preventDefault === 'function') event.preventDefault()
        const half = drag.targetId === targetId ? (drag.half === 'after' ? 'after' : 'before') : 'before'
        const sourceId = drag.sourceId
        setDrag(null)
        void commitDragMove(sourceId, targetId, half, false)
      }
      const performCreate = async (absolutePath, titleValue, acceptInstallationDirectory = false) => {
        setBusy(true)
        setNotice(null)
        setInstallationConfirm(null)
        try {
          const payload = { path: absolutePath, title: titleValue }
          if (acceptInstallationDirectory) payload.acceptInstallationDirectory = true
          const result = await actions.createWorkspace(payload)
          const workspaceTitle = String(result?.workspace?.title ?? '') || absolutePath
          if (result?.created === true) {
            setPath('')
            setTitle('')
            notify('ok', t('ui.workspaces.added', { title: workspaceTitle }))
          } else {
            notify('ok', t('ui.workspaces.exists', { title: workspaceTitle }))
          }
        } catch (failure) {
          const installation = uiInstallationDirectoryError(failure)
          if (installation !== null && !acceptInstallationDirectory) {
            setInstallationConfirm({
              path: absolutePath,
              title: titleValue,
              reportedPath: installation.path || absolutePath
            })
            return
          }
          notify('error', t('ui.workspaces.failed', { message: uiErrorMessage(failure) }))
        } finally {
          setBusy(false)
        }
      }
      const confirmInstallation = () => {
        if (installationConfirm === null || busy) return
        const pending = installationConfirm
        setInstallationConfirm(null)
        void performCreate(pending.path, pending.title, true)
      }
      const create = () => {
        if (busy) return
        const absolutePath = path.trim()
        if (absolutePath.length === 0) {
          notify('error', t('ui.workspaces.pathRequired'))
          return
        }
        const c = cap('panel.workspace.create')
        if (!c.available) {
          notify('error', t('ui.gate.unavailable', { tool: c.tool }))
          return
        }
        if (c.approval) {
          requestApproval('panel.workspace.create', c.tool, () => { void performCreate(absolutePath, title) })
          return
        }
        void performCreate(absolutePath, title)
      }

      const loading = snapshot.state === 'loading' && items.length === 0
      const loadError = snapshot.state === 'error'
        ? String(uiErrorMessage(snapshot.error))
        : ''
      const createCap = cap('panel.workspace.create')
      const listCap = cap('panel.workspaces')

      return h('div', { className: 'su-ui-view', 'data-su-view': 'workspaces' },
        canCreate && createCap.available
          ? h('form', { className: 'su-ui-card su-ui-add-card', 'aria-label': t('ui.workspaces.addTitle'), onSubmit: (event) => { event.preventDefault(); create() } },
              h('div', { className: 'su-ui-card-heading' },
                h('span', { className: 'su-ui-icon-tile', 'aria-hidden': true }, h(UiIconPlus)),
                h('div', null,
                  h('h2', { className: 'su-ui-card-title' }, t('ui.workspaces.addTitle')),
                  h('p', { className: 'su-ui-desc' }, t('ui.workspaces.addDesc')))),
              h('div', { className: 'su-ui-form-row' },
                h('label', { className: 'su-ui-field' },
                  h('span', null, t('ui.workspaces.pathLabel')),
                  h('input', { type: 'text', className: 'su-ui-input', value: path, disabled: busy, placeholder: t('ui.workspaces.pathPlaceholder'), autoComplete: 'off', spellCheck: false, onChange: (event) => { setInstallationConfirm(null); setPath(event.target.value) } })),
                h('label', { className: 'su-ui-field' },
                  h('span', null, t('ui.workspaces.titleLabel')),
                  h('input', { type: 'text', className: 'su-ui-input', value: title, disabled: busy, placeholder: t('ui.workspaces.titlePlaceholder'), onChange: (event) => { setInstallationConfirm(null); setTitle(event.target.value) } })),
                h('button', { type: 'submit', className: 'su-ui-btn su-ui-btn-primary', disabled: busy }, busy ? t('ui.workspaces.adding') : t('ui.workspaces.add'))))
          : h('div', { className: 'su-ui-card' }, h('div', { className: 'su-ui-muted' }, canCreate ? t('ui.gate.unavailable', { tool: createCap.tool }) : t('ui.workspaces.noPermissionCreate'))),
        approvalRequest !== null ? h('div', { className: 'su-ui-card' }, h(UiApprovalPrompt, {
          t,
          feature: approvalRequest.featureId,
          tool: approvalRequest.tool,
          busy,
          onConfirm: () => { const req = approvalRequest; setApprovalRequest(null); req.run() },
          onCancel: () => setApprovalRequest(null)
        })) : null,
        installationConfirm !== null ? h('div', { className: 'su-ui-card su-ui-installation-confirm', 'data-su-installation-confirm': 'true' },
          h('div', { className: 'su-ui-card-heading' },
            h('span', { className: 'su-ui-icon-tile su-ui-icon-tile-sm', 'aria-hidden': true }, h(UiIconWorkspace)),
            h('div', null,
              h('h2', { className: 'su-ui-card-title' }, t('ui.workspaces.installationTitle')),
              h('p', { className: 'su-ui-desc', role: 'alert' }, t('ui.workspaces.installationWarning', { path: installationConfirm.reportedPath })))),
          h('div', { className: 'su-ui-confirm-actions' },
            h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-primary', disabled: busy, onClick: confirmInstallation }, t('ui.workspaces.installationConfirm')),
            h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy, onClick: () => setInstallationConfirm(null) }, t('ui.workspaces.installationCancel')))) : null,
        notice === null ? null : h('div', { className: 'su-ui-notice', 'data-tone': notice.tone, role: notice.tone === 'error' ? 'alert' : 'status' }, notice.text),
        h('div', { className: 'su-ui-card', 'aria-busy': loading ? 'true' : 'false' },
          h('div', { className: 'su-ui-card-head' },
            h('div', { className: 'su-ui-card-heading' },
              h('span', { className: 'su-ui-icon-tile su-ui-icon-tile-sm', 'aria-hidden': true }, h(UiIconWorkspace)),
              h('h2', { className: 'su-ui-card-title' }, t('ui.workspaces.count', { count: items.length }))),
            h('span', { className: 'su-ui-muted' }, t('ui.workspaces.footer'))),
          !listCap.available
            ? h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: listCap.tool }))
            : listCap.approval && listApproved !== true
              ? h(UiApprovalPrompt, { t, feature: 'panel.workspaces', tool: listCap.tool, onConfirm: () => setListApproved(true), onCancel: () => {} })
              : loading
                ? h('div', { className: 'su-ui-muted su-ui-loading', role: 'status' }, t('ui.workspaces.loading'))
                : loadError !== ''
                  ? h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert' }, t('ui.workspaces.loadError', { message: loadError }))
                  : items.length === 0
                    ? h('div', { className: 'su-ui-muted' }, t('ui.workspaces.empty'))
                    : h('div', { className: 'su-ui-ws-list', role: 'list' },
                        items.map((workspace, index) => {
                          const id = uiWorkspaceId(workspace)
                          const sessionIds = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
                          const sessionCount = sessionIds.filter((sessionId) => !archived.has(String(sessionId))).length
                          const dragging = drag !== null && drag.sourceId === id
                          const dropMarker = drag !== null && drag.targetId === id ? drag.half : ''
                          return h('div', { key: id || String(index), role: 'listitem' },
                            h(WorkspaceRow, {
                              workspace,
                              items,
                              index,
                              sessionCount,
                              t,
                              actions,
                              capabilities,
                              useWorkspaceAccess: props.useWorkspaceAccess,
                              onNotice: notify,
                              dragMarker: dropMarker,
                              dragging,
                              moving: movingId === id,
                              onHandleDragStart: handleDragStart,
                              onHandleDragEnd: handleDragEnd,
                              onRowDragOver: handleDragOver,
                              onRowDrop: handleDrop
                            }))
                        }))))
    }

    /** Search tab: one search box with an explicit, user-selected search scope. */
    function SessionSearchView(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const capabilities = useCapabilities(props.capabilities)
      const cap = (id) => featureCapability(capabilities, id)
      const actions = props.actions ?? {}
      const workspaces = Array.isArray(props.workspaces) ? props.workspaces : []
      const [query, setQuery] = React.useState('')
      const [mode, setMode] = React.useState('session_log')
      const [workspaceId, setWorkspaceId] = React.useState('')
      const [regexMode, setRegexMode] = React.useState(false)
      const [caseSensitive, setCaseSensitive] = React.useState(false)
      const [includeArchived, setIncludeArchived] = React.useState(false)
      const [includeSubagents, setIncludeSubagents] = React.useState(false)
      const [searching, setSearching] = React.useState(false)
      const [result, setResult] = React.useState(null)
      const [partial, setPartial] = React.useState(null)
      const [progress, setProgress] = React.useState(null)
      const [error, setError] = React.useState('')
      const [approvalPayload, setApprovalPayload] = React.useState(null)
      const requestSeq = React.useRef(0)
      const abortRef = React.useRef(null)
      const searchCap = cap('panel.search')

      const abortActive = () => {
        if (abortRef.current === null) return
        try {
          abortRef.current.abort()
        } catch {
          // Already aborted.
        }
        abortRef.current = null
      }
      const cancelPending = () => {
        requestSeq.current += 1
        abortActive()
        setSearching(false)
        setResult(null)
        setPartial(null)
        setProgress(null)
        setError('')
        setApprovalPayload(null)
      }
      React.useEffect(() => () => {
        requestSeq.current += 1
        abortActive()
      }, [])
      React.useEffect(() => {
        if (workspaceId !== '' && !workspaces.some((workspace) => uiWorkspaceId(workspace) === workspaceId)) {
          setWorkspaceId('')
          requestSeq.current += 1
          abortActive()
          setSearching(false)
          setResult(null)
          setPartial(null)
          setProgress(null)
        }
      }, [workspaceId, workspaces])

      const runSearch = async (payload) => {
        if (searching) return
        const ticket = ++requestSeq.current
        abortActive()
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller
        setSearching(true)
        setError('')
        setResult(null)
        setPartial(null)
        setProgress(null)
        let sawDone = false
        const isCurrent = () => ticket === requestSeq.current
        const onFrame = (frame) => {
          if (!isCurrent() || frame === null || typeof frame !== 'object') return
          if (frame.type === 'start') {
            setProgress({
              completedSessions: 0,
              totalSessions: typeof frame.totalSessions === 'number' ? frame.totalSessions : 0,
              foundMatches: 0,
              elapsedMs: 0
            })
            return
          }
          if (frame.type === 'session') {
            const entry = {
              sessionId: frame.sessionId,
              ...(frame.title === undefined ? {} : { title: frame.title }),
              ...(frame.workspace === undefined ? {} : { workspace: frame.workspace }),
              count: frame.count,
              matches: Array.isArray(frame.matches) ? frame.matches : [],
              index: typeof frame.index === 'number' ? frame.index : 0
            }
            setPartial((previous) => {
              const next = Array.isArray(previous) ? previous.filter((row) => row.sessionId !== entry.sessionId) : []
              next.push(entry)
              next.sort((a, b) => a.index - b.index)
              return next
            })
            return
          }
          if (frame.type === 'progress') {
            setProgress({
              completedSessions: typeof frame.completedSessions === 'number' ? frame.completedSessions : 0,
              totalSessions: typeof frame.totalSessions === 'number' ? frame.totalSessions : 0,
              foundMatches: typeof frame.foundMatches === 'number' ? frame.foundMatches : 0,
              matchedSessions: typeof frame.matchedSessions === 'number' ? frame.matchedSessions : 0,
              elapsedMs: typeof frame.elapsedMs === 'number' ? frame.elapsedMs : 0
            })
            return
          }
          if (frame.type === 'done') {
            sawDone = true
            if (frame.result !== null && typeof frame.result === 'object') setResult(frame.result)
            setPartial(null)
            setProgress(null)
            return
          }
          if (frame.type === 'error') {
            throw new Error(typeof frame.error === 'string' && frame.error.length > 0 ? frame.error : 'search stream failed')
          }
        }
        try {
          let body
          if (typeof actions.searchSessionsStream === 'function') {
            body = await actions.searchSessionsStream(payload, {
              onFrame,
              ...(controller === null ? {} : { signal: controller.signal })
            })
          } else {
            body = await actions.searchSessions(payload)
          }
          if (!isCurrent()) return
          if (!sawDone && body !== null && typeof body === 'object') {
            setResult(body)
            setPartial(null)
            setProgress(null)
          }
        } catch (failure) {
          if (!isCurrent()) return
          if (controller?.signal?.aborted === true || (failure !== null && typeof failure === 'object' && failure.name === 'AbortError')) return
          setPartial(null)
          setProgress(null)
          setError(t('ui.search.failed', { message: uiErrorMessage(failure) }))
        } finally {
          if (isCurrent()) {
            setSearching(false)
            if (abortRef.current === controller) abortRef.current = null
          }
        }
      }
      const performSearch = () => {
        if (searching) return
        if (query.length === 0) {
          setError(t('ui.search.required'))
          return
        }
        const payload = {
          pattern: query,
          mode,
          regex: regexMode,
          case_sensitive: caseSensitive,
          include_archived: includeArchived,
          include_subagents: includeSubagents,
          limit: UI_SEARCH_LIMIT
        }
        if (workspaceId !== '') payload.workspace_id = workspaceId
        if (!searchCap.available) {
          setError(t('ui.gate.unavailable', { tool: searchCap.tool }))
          return
        }
        if (searchCap.approval) {
          setError('')
          setApprovalPayload({ payload, tool: searchCap.tool })
          return
        }
        void runSearch(payload)
      }
      const confirmSearch = () => {
        if (approvalPayload === null) return
        const payload = { ...approvalPayload.payload, confirm: true }
        setApprovalPayload(null)
        void runSearch(payload)
      }

      const openSession = (sessionId) => {
        if (typeof actions.openSession !== 'function') {
          setError(t('ui.search.openFailed'))
          return
        }
        const opened = actions.openSession(String(sessionId))
        if (opened === false) setError(t('ui.search.openFailed'))
      }

      const sessions = result !== null && Array.isArray(result.sessions)
        ? result.sessions
        : (Array.isArray(partial) ? partial : [])
      const notes = []
      if (result !== null) {
        if (result.truncated === true) notes.push(t('ui.search.truncated', { returned: result.returned ?? 0 }))
        if (result.stoppedEarly === true) notes.push(t('ui.search.stoppedEarly'))
        if (result.capped === true) notes.push(t('ui.search.capped'))
        if (typeof result.unreadable === 'number' && result.unreadable > 0) notes.push(t('ui.search.unreadable', { count: result.unreadable }))
      }

      const renderSessions = (list) => list.map((session, sessionIndex) => h('section', { key: session.sessionId || String(sessionIndex), className: 'su-ui-result' },
        h('button', { type: 'button', className: 'su-ui-result-head', title: t('ui.search.openHint'), onClick: () => openSession(session.sessionId) },
          h('span', { className: 'su-ui-result-leading', 'aria-hidden': true }, h(SessionUtilsSearchGlyph)),
          h('span', { style: { minWidth: 0 } },
            h('span', { className: 'su-ui-result-title', style: { display: 'block' } }, String(session.title ?? '') || t('ui.search.untitled')),
            h('span', { className: 'su-ui-result-meta' },
              session.workspace ? h('span', null, String(session.workspace)) : null,
              h('span', null, String(session.sessionId ?? '')))),
          h('span', { className: 'su-ui-result-count' }, t('ui.search.matchCount', { count: session.count ?? (Array.isArray(session.matches) ? session.matches.length : 0) }))),
        Array.isArray(session.matches) && session.matches.length > 0
          ? h('ul', { className: 'su-ui-matches' },
              session.matches.map((match, matchIndex) => h('li', { key: String(matchIndex), className: 'su-ui-match' },
                h('span', { className: 'su-ui-badge' }, String(match?.type ?? 'match')),
                typeof match?.role === 'string' && match.role.length > 0 ? h('span', { className: 'su-ui-badge' }, match.role) : null,
                typeof match?.seq === 'number' ? h('span', { className: 'su-ui-badge' }, '#' + match.seq) : null,
                h('span', { className: 'su-ui-snippet' }, String(match?.snippet ?? match?.match ?? '')))))
          : null))

      return h('div', { className: 'su-ui-view', 'data-su-view': 'search' },
        !searchCap.available
          ? h('div', { className: 'su-ui-card su-ui-empty-card', 'data-su-gate': 'unavailable' }, h('div', { className: 'su-ui-muted' }, t('ui.gate.unavailable', { tool: searchCap.tool })))
          : h('form', { className: 'su-ui-card su-ui-search-card su-ui-search-hero', role: 'search', 'aria-label': t('ui.search.inputLabel'), onSubmit: (event) => { event.preventDefault(); performSearch() } },
              h('div', { className: 'su-ui-search-main' },
                h('label', { className: 'su-ui-search-field' },
                  h('span', null, t('ui.search.inputLabel')),
                  h('span', { className: 'su-ui-search-box' },
                    h('span', { className: 'su-ui-search-glyph' }, h(SessionUtilsSearchGlyph)),
                    h('input', {
                      type: 'search',
                      role: 'searchbox',
                      className: 'su-ui-input su-ui-search-input',
                      value: query,
                      placeholder: t('ui.search.placeholder'),
                      autoComplete: 'off',
                      spellCheck: false,
                      'aria-label': t('ui.search.inputLabel'),
                      onChange: (event) => {
                        cancelPending()
                        setQuery(event.target.value)
                      },
                      onKeyDown: (event) => {
                        if (event.key === 'Escape' && query.length > 0) {
                          event.preventDefault()
                          cancelPending()
                          setQuery('')
                        }
                      }
                    }))),
                h('button', { type: 'submit', className: 'su-ui-btn su-ui-btn-primary', disabled: searching || query.length === 0 }, searching ? t('ui.search.searching') : t('ui.search.submit'))),
              h('div', { className: 'su-ui-search-controls' },
                h('div', { className: 'su-ui-field' },
                  h('span', null, t('ui.search.scopeLabel')),
                  h(UiSelect, {
                    value: mode,
                    'aria-label': t('ui.search.scopeLabel'),
                    'aria-describedby': 'su-ui-search-scope-hint',
                    options: UI_SEARCH_SCOPES.map((scope) => ({ value: scope, label: t('ui.search.scope.' + scope) })),
                    onChange: (next) => {
                      cancelPending()
                      setMode(next)
                    }
                  })),
                h('div', { className: 'su-ui-field' },
                  h('span', null, t('ui.search.workspaceLabel')),
                  h(UiSelect, {
                    value: workspaceId,
                    'aria-label': t('ui.search.workspaceLabel'),
                    options: [
                      { value: '', label: t('ui.search.allWorkspaces') },
                      ...workspaces.map((workspace) => {
                        const id = uiWorkspaceId(workspace)
                        const workspaceTitle = String(workspace.title ?? '') || id
                        const workspacePath = String(workspace.path ?? '')
                        return { value: id, label: workspacePath === '' ? workspaceTitle : workspaceTitle + ' — ' + workspacePath }
                      })
                    ],
                    onChange: (next) => {
                      cancelPending()
                      setWorkspaceId(next)
                    }
                  }))),
              h('p', { className: 'su-ui-scope-hint', id: 'su-ui-search-scope-hint' }, t('ui.search.scopeHint.' + mode)),
              h('div', { className: 'su-ui-flags' },
                h('label', { className: 'su-ui-check', title: t('ui.search.regexHint') },
                  h('input', { type: 'checkbox', checked: regexMode, onChange: (event) => { cancelPending(); setRegexMode(event.target.checked) } }),
                  h('span', null, t('ui.search.regex'))),
                h('label', { className: 'su-ui-check' },
                  h('input', { type: 'checkbox', checked: caseSensitive, onChange: (event) => { cancelPending(); setCaseSensitive(event.target.checked) } }),
                  h('span', null, t('ui.search.caseSensitive'))),
                h('label', { className: 'su-ui-check' },
                  h('input', { type: 'checkbox', checked: includeArchived, onChange: (event) => { cancelPending(); setIncludeArchived(event.target.checked) } }),
                  h('span', null, t('ui.search.includeArchived'))),
                h('label', { className: 'su-ui-check' },
                  h('input', { type: 'checkbox', checked: includeSubagents, onChange: (event) => { cancelPending(); setIncludeSubagents(event.target.checked) } }),
                  h('span', null, t('ui.search.includeSubagents'))))),
        approvalPayload === null
          ? null
          : h('div', { className: 'su-ui-card' }, h(UiApprovalPrompt, {
              t,
              feature: 'panel.search',
              tool: approvalPayload.tool,
              onConfirm: confirmSearch,
              onCancel: () => setApprovalPayload(null)
            })),
        error === '' ? null : h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert' }, error),
        searching
          ? h('div', { className: 'su-ui-card su-ui-empty-card' },
              h('div', { className: 'su-ui-muted su-ui-loading', role: 'status' }, t('ui.search.searching')),
              progress !== null
                ? h('div', { className: 'su-ui-muted', 'data-su-search-progress': 'true' },
                    t('ui.search.progress', {
                      completed: progress.completedSessions ?? 0,
                      total: progress.totalSessions ?? 0,
                      found: progress.foundMatches ?? 0
                    }))
                : null,
              h('button', { type: 'button', className: 'su-ui-btn', onClick: cancelPending }, t('ui.search.cancel')))
          : null,
        result !== null
          ? h('div', { className: 'su-ui-results', 'data-su-search-results': 'true' },
              h('div', { className: 'su-ui-summary', role: 'status' },
                h('span', null, t('ui.search.summary', {
                  total: result.total ?? 0,
                  returned: result.returned ?? 0,
                  sessions: sessions.length,
                  ms: result.durationMs ?? 0
                })),
                notes.length > 0 ? h('span', { className: 'su-ui-muted' }, notes.join(' · ')) : null),
              sessions.length === 0
                ? h('div', { className: 'su-ui-card su-ui-empty-card' }, h('span', { className: 'su-ui-empty-icon', 'aria-hidden': true }, h(SessionUtilsSearchGlyph)), h('div', { className: 'su-ui-muted' }, t('ui.search.empty')))
                : renderSessions(sessions))
          : sessions.length > 0
            ? h('div', { className: 'su-ui-results', 'data-su-search-results': 'partial' },
                h('div', { className: 'su-ui-summary', role: 'status' },
                  h('span', null, t('ui.search.partialSummary', { sessions: sessions.length }))),
                renderSessions(sessions))
            : (searching ? null : (error === '' ? h('div', { className: 'su-ui-card su-ui-empty-card' }, h('span', { className: 'su-ui-empty-icon', 'aria-hidden': true }, h(SessionUtilsSearchGlyph)), h('div', { className: 'su-ui-muted' }, t('ui.search.hint'))) : null))
      )
    }

    /** Title shown for one session row, falling back to the client display title. */
    function uiSessionTitle(session, t) {
      const title = String(session?.title ?? '').trim()
      if (title.length > 0) return title
      const displayTitle = String(session?.displayTitle ?? '').trim()
      if (displayTitle.length > 0) return displayTitle
      return t('ui.search.untitled')
    }

    /** One session row with open, pin, read-state, rename and archive controls. */
    /** Compact numeric display for management details. */
    function uiManageCount(value) {
      const n = Number(value)
      return Number.isFinite(n) ? n.toLocaleString() : '0'
    }

    /** Readable local timestamp for management details. */
    function uiManageTime(value) {
      if (typeof value !== 'string' || value.length === 0) return ''
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
    }

    /** Plain text of one queued inbox item, without truncation. */
    function uiQueueRawText(item) {
      const content = Array.isArray(item?.content) ? item.content : []
      const parts = []
      for (const part of content) {
        if (part === null || typeof part !== 'object') continue
        if (typeof part.text === 'string' && part.text.length > 0) parts.push(part.text)
        else if (typeof part.type === 'string' && part.type.length > 0) parts.push('[' + part.type + ']')
      }
      return parts.join(' ').replace(/\s+/g, ' ').trim()
    }

    /** Short preview of one queued inbox item. */
    function uiQueueText(item) {
      const text = uiQueueRawText(item)
      return text.length > 180 ? text.slice(0, 177) + '…' : text
    }

    /** Localized label for a sandbox permission mode. */
    function uiAccessLabel(mode, t) {
      const key = mode === 'read-only'
        ? 'ui.manage.access.readOnly'
        : mode === 'danger-full-access'
          ? 'ui.manage.access.dangerFull'
          : 'ui.manage.access.workspaceWrite'
      return t(key)
    }

    /** Localized label for one pending interaction kind. */
    function uiPendingLabel(kind, t) {
      if (kind === 'approval') return t('ui.manage.pending.approval')
      if (kind === 'plan-review') return t('ui.manage.pending.planReview')
      if (kind === 'question') return t('ui.manage.pending.question')
      return String(kind ?? '')
    }

    /** Localized label for one queue placement. */
    function uiPlacementLabel(placement, t) {
      if (placement === 'steering') return t('ui.manage.runtime.placement.steering')
      if (placement === 'context') return t('ui.manage.runtime.placement.context')
      return t('ui.manage.runtime.placement.queued')
    }

    /**
     * Session management dialog: everything that is not a one-click row verb.
     *
     * Read data comes from the token-protected Host detail endpoint; every
     * mutation posts to the same panel action endpoint (which re-validates the
     * target and settings gates). The dialog never opens or switches Sessions
     * except when the operator explicitly presses an Open button.
     */
    function SessionManageDialog(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const session = props.session ?? {}
      const sessionId = String(session.id ?? session.sessionId ?? props.sessionId ?? '')
      const actions = props.actions ?? {}
      const workspaces = Array.isArray(props.workspaces) ? props.workspaces : []
      const [tab, setTab] = React.useState('overview')
      const [detail, setDetail] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [reload, setReload] = React.useState(0)
      const [models, setModels] = React.useState(null)
      const [modelsLoading, setModelsLoading] = React.useState(false)
      const [modelsError, setModelsError] = React.useState('')
      const [providerChoice, setProviderChoice] = React.useState('')
      const [modelChoice, setModelChoice] = React.useState('')
      const [effortChoice, setEffortChoice] = React.useState('__default__')
      const [accessChoice, setAccessChoice] = React.useState('')
      const [accessConfirm, setAccessConfirm] = React.useState(false)
      const [moveTarget, setMoveTarget] = React.useState('')
      const [stopConfirm, setStopConfirm] = React.useState(false)
      const [removeConfirm, setRemoveConfirm] = React.useState(false)
      const [editingItemId, setEditingItemId] = React.useState('')
      const [editDraft, setEditDraft] = React.useState('')
      const [forkedId, setForkedId] = React.useState('')
      const [detailApproved, setDetailApproved] = React.useState(false)
      const [modelsApproved, setModelsApproved] = React.useState(false)
      const [approvalRequest, setApprovalRequest] = React.useState(null)
      const [allowedSections, setAllowedSections] = React.useState({})
      const modelsRequested = React.useRef(false)
      const toolCapabilities = useCapabilities(props.capabilities)
      const cap = (id) => featureCapability(toolCapabilities, id)
      const detailCap = cap('panel.session.manage')
      const catalogCap = cap('panel.session.modelCatalog')

      /** Read-section gate: unavailable hides, approval asks once. */
      const gateSection = (featureId, content) => {
        const c = cap(featureId)
        if (!c.available) {
          return h('p', { className: 'su-ui-muted', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: c.tool }))
        }
        if (c.approval && allowedSections[featureId] !== true) {
          return h(UiApprovalPrompt, {
            t,
            feature: featureId,
            tool: c.tool,
            onConfirm: () => setAllowedSections((current) => ({ ...current, [featureId]: true })),
            onCancel: () => {}
          })
        }
        return content()
      }

      React.useEffect(() => {
        let cancelled = false
        setLoading(true)
        setError('')
        if (!detailCap.available) {
          setLoading(false)
          setError(t('ui.gate.unavailable', { tool: detailCap.tool }))
          return undefined
        }
        if (detailCap.approval && detailApproved !== true) {
          setLoading(false)
          return undefined
        }
        if (typeof actions.sessionDetail !== 'function') {
          setLoading(false)
          setError(t('ui.manage.failed', { message: 'session detail is unavailable' }))
          return undefined
        }
        Promise.resolve(actions.sessionDetail(sessionId, detailCap.approval ? { confirmed: true } : undefined)).then((next) => {
          if (cancelled) return
          setDetail(next)
          setLoading(false)
          const model = next !== null && next !== undefined ? next.model : undefined
          if (model !== null && model !== undefined && model.available === true) {
            setProviderChoice(String(model.provider ?? ''))
            setModelChoice(String(model.model ?? ''))
            setEffortChoice(model.source === 'selected' ? String(model.currentEffort ?? '__default__') : '__default__')
          }
          const access = next !== null && next !== undefined ? next.access : undefined
          if (access !== undefined && typeof access.mode === 'string') setAccessChoice(access.mode)
          if (next !== null && next !== undefined && typeof next.workspaceId === 'string') setMoveTarget(next.workspaceId)
          setAccessConfirm(false)
          setRemoveConfirm(false)
          setStopConfirm(false)
          setEditingItemId('')
          setEditDraft('')
        }, (failure) => {
          if (cancelled) return
          setDetail(null)
          setLoading(false)
          setError(t('ui.manage.loadError', { message: uiErrorMessage(failure) }))
        })
        return () => { cancelled = true }
      }, [sessionId, reload, detailCap.available, detailCap.approval, detailCap.tool, detailApproved])

      React.useEffect(() => {
        if (tab !== 'config' || models !== null || modelsRequested.current) return undefined
        if (typeof actions.sessionModels !== 'function') return undefined
        if (!catalogCap.available) return undefined
        if (catalogCap.approval && modelsApproved !== true) return undefined
        modelsRequested.current = true
        let cancelled = false
        setModelsLoading(true)
        setModelsError('')
        Promise.resolve(actions.sessionModels(catalogCap.approval ? { confirmed: true } : undefined)).then((value) => {
          if (cancelled) return
          setModels(value !== null && typeof value === 'object' ? value : { providers: [], models: [] })
          setModelsLoading(false)
        }, (failure) => {
          if (cancelled) return
          setModelsError(uiErrorMessage(failure))
          setModelsLoading(false)
          setModels({ providers: [], models: [] })
        })
        return () => { cancelled = true }
      }, [tab, models, catalogCap.available, catalogCap.approval, modelsApproved])

      React.useEffect(() => {
        if (typeof document === 'undefined' || document === null || typeof document.addEventListener !== 'function') return undefined
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented === true) return
          if (typeof document.querySelector === 'function' && document.querySelector('.su-ui-modal .su-ui-select-menu') !== null) return
          if (typeof props.onClose === 'function') props.onClose()
        }
        document.addEventListener('keydown', onKeyDown)
        return () => {
          if (typeof document.removeEventListener === 'function') document.removeEventListener('keydown', onKeyDown)
        }
      }, [])

      const modelInfo = detail !== null && detail !== undefined && detail.model !== undefined ? detail.model : null
      const catalogModels = models !== null && Array.isArray(models.models) ? models.models : []
      const catalogProviders = models !== null && Array.isArray(models.providers) ? models.providers : []
      const currentModel = modelInfo !== null && modelInfo.available === true
        ? { provider: String(modelInfo.provider ?? ''), model: String(modelInfo.model ?? '') }
        : null
      const providerIds = []
      for (const provider of catalogProviders) {
        if (provider !== null && typeof provider === 'object' && typeof provider.id === 'string' && !providerIds.includes(provider.id)) providerIds.push(provider.id)
      }
      for (const model of catalogModels) {
        if (model !== null && typeof model === 'object' && typeof model.provider === 'string' && !providerIds.includes(model.provider)) providerIds.push(model.provider)
      }
      if (currentModel !== null && !providerIds.includes(currentModel.provider)) providerIds.push(currentModel.provider)
      const providerOptions = providerIds.map((id) => {
        const found = catalogProviders.find((provider) => provider !== null && provider.id === id)
        return { value: id, label: found !== undefined && typeof found.name === 'string' && found.name.length > 0 ? found.name : id }
      })
      const chosenProvider = providerChoice !== '' ? providerChoice : (currentModel !== null ? currentModel.provider : '')
      const providerModels = catalogModels.filter((model) => model !== null && model.provider === chosenProvider)
      const modelOptions = providerModels.map((model) => ({
        value: model.model,
        label: typeof model.name === 'string' && model.name.length > 0 && model.name !== model.model ? model.name + ' — ' + model.model : model.model
      }))
      if (currentModel !== null && currentModel.provider === chosenProvider && !modelOptions.some((option) => option.value === currentModel.model)) {
        modelOptions.unshift({ value: currentModel.model, label: currentModel.model })
      }
      const chosenModelId = modelChoice !== '' ? modelChoice : (currentModel !== null ? currentModel.model : '')
      const chosenModelOption = providerModels.find((model) => model !== null && model.model === chosenModelId)
      const reasoningSupported = chosenModelOption !== undefined
        ? chosenModelOption.reasoningSupported === true
        : (modelInfo !== null && modelInfo.reasoningSupported === true)
      const rawEfforts = chosenModelOption !== undefined && Array.isArray(chosenModelOption.efforts)
        ? chosenModelOption.efforts
        : (modelInfo !== null && Array.isArray(modelInfo.supported) ? modelInfo.supported : [])
      const defaultEffort = chosenModelOption !== undefined
        ? chosenModelOption.defaultEffort
        : (modelInfo !== null ? modelInfo.defaultEffort : null)
      const effortOptions = [{
        value: '__default__',
        label: typeof defaultEffort === 'string' && defaultEffort.length > 0
          ? t('ui.manage.config.effortDefault', { effort: defaultEffort })
          : t('ui.manage.config.effortDefaultPlain')
      }].concat(rawEfforts.map((effort) => ({
        value: effort.id,
        label: typeof effort.name === 'string' && effort.name.length > 0 && effort.name !== effort.id ? effort.name + ' — ' + effort.id : effort.id
      })))
      const isRunning = detail !== null && detail !== undefined && detail.running === true
      const capabilities = detail !== null && detail !== undefined && detail.capabilities !== null && typeof detail.capabilities === 'object' ? detail.capabilities : {}
      const archived = detail !== null && detail !== undefined && detail.archived === true

      const notifyParent = (tone, text) => {
        if (typeof props.onNotice === 'function') props.onNotice(tone, text)
      }

      const runAction = async (key, actionName, payload, describe, options) => {
        if (busy !== '') return null
        if (typeof actions.sessionAction !== 'function') {
          setError(t('ui.manage.failed', { message: 'session actions are unavailable' }))
          return null
        }
        const requestPayload = { ...(payload ?? {}) }
        if (options !== undefined && options !== null && options.confirmed === true) requestPayload.confirm = true
        setBusy(key)
        setError('')
        setNotice(null)
        try {
          const result = await actions.sessionAction(sessionId, actionName, requestPayload)
          const message = typeof describe === 'function' ? describe(result ?? {}) : ''
          if (actionName === 'remove') {
            if (message !== '') notifyParent('ok', message)
            if (typeof actions.refreshSessions === 'function') {
              try { await actions.refreshSessions() } catch { /* best effort */ }
            }
            if (typeof props.onClose === 'function') props.onClose()
            return result
          }
          if (message !== '') setNotice({ tone: 'ok', text: message })
          setStopConfirm(false)
          setAccessConfirm(false)
          setRemoveConfirm(false)
          setEditingItemId('')
          setEditDraft('')
          if (typeof actions.refreshSessions === 'function') {
            try { await actions.refreshSessions() } catch { /* best effort */ }
          }
          setReload((value) => value + 1)
          return result
        } catch (failure) {
          setError(t('ui.manage.failed', { message: uiErrorMessage(failure) }))
          return null
        } finally {
          setBusy('')
        }
      }

      /** Run a write action when its tool is registered; ask first when approval is on. */
      const runGuarded = (featureId, key, actionName, payload, describe) => {
        const c = cap(featureId)
        if (!c.available) {
          setError(t('ui.gate.unavailable', { tool: c.tool }))
          return
        }
        if (c.approval) {
          setApprovalRequest({ featureId, tool: c.tool, run: () => { void runAction(key, actionName, payload, describe, { confirmed: true }) } })
          return
        }
        void runAction(key, actionName, payload, describe)
      }

      const forkSession = async (confirmed) => {
        setForkedId('')
        const result = await runAction('fork', 'fork', {}, (payload) => t('ui.manage.organize.forked', { id: String(payload.newSessionId ?? '') }), { confirmed: confirmed === true })
        if (result !== null && result !== undefined && typeof result.newSessionId === 'string' && result.newSessionId.length > 0) {
          setForkedId(result.newSessionId)
        }
      }
      const requestFork = () => {
        const c = cap('panel.session.fork')
        if (!c.available) {
          setError(t('ui.gate.unavailable', { tool: c.tool }))
          return
        }
        if (c.approval) {
          setApprovalRequest({ featureId: 'panel.session.fork', tool: c.tool, run: () => { void forkSession(true) } })
          return
        }
        void forkSession(false)
      }
      const exportSession = () => runGuarded('panel.session.export', 'export', 'export', {}, (payload) => t('ui.manage.organize.exported', {
        path: String(payload.path ?? ''),
        bytes: uiManageCount(payload.bytes),
        events: uiManageCount(payload.events)
      }))
      const compactSession = () => runGuarded('panel.session.compact', 'compact', 'compact', {}, (payload) => payload.compacted === true
        ? t('ui.manage.organize.compacted', { count: uiManageCount(payload.shadowedCount), tokens: uiManageCount(payload.shadowedTokenCount) })
        : t('ui.manage.organize.compactNoop'))
      const cancelTurn = () => runGuarded('panel.session.cancel', 'cancel', 'cancel', {}, (payload) => payload.cancelled === true
        ? t('ui.manage.runtime.cancelSuccess')
        : t('ui.manage.runtime.cancelNone'))
      const stopSession = () => runAction('stop', 'stop', {}, () => t('ui.manage.runtime.stopSuccess'), { confirmed: cap('panel.session.stop').approval })
      const continueSession = (mode) => runGuarded('panel.session.continue', mode, mode, {}, () => mode === 'continue'
        ? t('ui.manage.runtime.continueSuccess')
        : t('ui.manage.runtime.acquiesceSuccess'))
      const endWaits = () => runGuarded('panel.session.jumpWait', 'jump_wait', 'jump_wait', {}, (payload) => payload.cancelled === true
        ? t('ui.manage.runtime.waitSuccess', { count: uiManageCount(payload.cancelledCount) })
        : t('ui.manage.runtime.waitNone'))
      const queueAction = (operation, itemId, text) => runGuarded('panel.session.queueUpdate', 'queue_' + operation, 'queue_update', {
        queueAction: operation,
        ...(itemId === undefined ? {} : { itemId }),
        ...(text === undefined ? {} : { text })
      }, () => operation === 'resume' ? t('ui.manage.runtime.queueResumeSuccess') : t('ui.manage.runtime.queueSuccess'))
      const saveQueueEdit = () => {
        const next = editDraft.trim()
        if (next.length === 0) {
          setError(t('ui.manage.runtime.editEmpty'))
          return
        }
        const itemId = editingItemId
        setEditingItemId('')
        queueAction('edit', itemId, next)
      }
      const applyModel = async (confirmed) => {
        if (modelInfo === null || modelInfo.available !== true) return
        const payload = { provider: chosenProvider, model: chosenModelId }
        if (reasoningSupported) payload.reasoning_effort = effortChoice === '__default__' ? null : effortChoice
        await runAction('model', 'model', payload, (result) => result.changed === true
          ? t('ui.manage.config.modelChanged')
          : t('ui.manage.config.modelUnchanged'), { confirmed: confirmed === true })
      }
      const requestModel = () => {
        const c = cap('panel.session.model')
        if (!c.available) {
          setError(t('ui.gate.unavailable', { tool: c.tool }))
          return
        }
        if (c.approval) {
          setApprovalRequest({ featureId: 'panel.session.model', tool: c.tool, run: () => { void applyModel(true) } })
          return
        }
        void applyModel(false)
      }
      const performAccess = (confirmed) => runAction('access', 'access', { permission: accessChoice }, (result) => result.changed === true
        ? t('ui.manage.config.accessChanged', { mode: uiAccessLabel(result.mode, t) })
        : t('ui.manage.config.accessUnchanged'), { confirmed: confirmed === true })
      const requestAccess = () => {
        if (detail === null || detail === undefined) return
        if (accessChoice === detail.access?.mode) {
          setNotice({ tone: 'ok', text: t('ui.manage.config.accessUnchanged') })
          return
        }
        const c = cap('panel.session.access')
        if (!c.available) {
          setError(t('ui.gate.unavailable', { tool: c.tool }))
          return
        }
        if (accessChoice === 'danger-full-access') {
          setAccessConfirm(true)
          return
        }
        if (c.approval) {
          setApprovalRequest({ featureId: 'panel.session.access', tool: c.tool, run: () => { void performAccess(true) } })
          return
        }
        void performAccess(false)
      }
      const moveSession = () => runGuarded('panel.session.move', 'move', 'move', { workspaceId: moveTarget }, (result) => result.unchanged === true
        ? t('ui.manage.organize.moveUnchanged')
        : t('ui.manage.organize.moved', { workspace: String(result.workspace ?? '') }))
      const ungroupSession = () => runGuarded('panel.session.ungroup', 'ungroup', 'ungroup', {}, (result) => result.changed === true
        ? t('ui.manage.organize.ungrouped')
        : t('ui.manage.organize.ungroupNone'))
      const reorderSession = (direction) => runGuarded('panel.session.reorder', 'reorder', 'reorder', { direction }, (result) => result.changed === true
        ? t('ui.manage.organize.orderChanged')
        : t('ui.manage.organize.orderUnchanged'))
      const removeSession = () => runAction('remove', 'remove', {}, () => t('ui.manage.organize.removed', { id: sessionId }), { confirmed: cap('panel.session.remove').approval })
      const openSessionById = (id) => {
        if (typeof actions.openSession !== 'function') return
        const opened = actions.openSession(id)
        if (opened === false) setError(t('ui.manage.failed', { message: t('ui.sessions.openFailed') }))
      }

      const tabButton = (id, label) => h('button', {
        key: id,
        type: 'button',
        role: 'tab',
        id: 'su-ui-manage-tab-' + id,
        'aria-controls': 'su-ui-manage-panel-' + id,
        'aria-selected': tab === id,
        'data-active': tab === id ? 'true' : 'false',
        className: 'su-ui-manage-tab',
        onClick: () => setTab(id)
      }, label)

      const renderOverview = () => {
        const stats = detail.stats ?? {}
        const usage = detail.usage ?? null
        const metaRows = []
        metaRows.push([t('ui.manage.workspace'), detail.workspace ?? t('ui.manage.ungrouped')])
        if (typeof detail.cwd === 'string' && detail.cwd.length > 0) metaRows.push([t('ui.manage.cwd'), detail.cwd])
        if (typeof detail.agentPreset === 'string' && detail.agentPreset.length > 0) metaRows.push([t('ui.manage.preset'), detail.agentPreset])
        if (modelInfo !== null && modelInfo.available === true) {
          metaRows.push([t('ui.manage.model'), String(modelInfo.provider) + ' / ' + String(modelInfo.model)])
          metaRows.push([t('ui.manage.effort'), modelInfo.currentEffort === null || modelInfo.currentEffort === undefined ? '—' : String(modelInfo.currentEffort)])
        }
        metaRows.push([t('ui.manage.access'), uiAccessLabel(detail.access?.mode, t)])
        if (typeof detail.origin === 'string' && detail.origin.length > 0) {
          metaRows.push([t('ui.manage.origin'), detail.origin === 'subagent' ? t('ui.manage.originSubagent') : detail.origin === 'side' ? t('ui.manage.originSide') : detail.origin])
        }
        if (typeof detail.parentSessionId === 'string' && detail.parentSessionId.length > 0) metaRows.push([t('ui.manage.parent'), detail.parentSessionId])
        if (typeof detail.createdAt === 'string') metaRows.push([t('ui.manage.created'), uiManageTime(detail.createdAt)])
        if (typeof detail.updatedAt === 'string') metaRows.push([t('ui.manage.updatedAt'), uiManageTime(detail.updatedAt)])
        if (typeof detail.pendingInteraction === 'string') metaRows.push([t('ui.manage.pending'), uiPendingLabel(detail.pendingInteraction, t)])
        if (Array.isArray(detail.schedules) && detail.schedules.length > 0) metaRows.push([t('ui.manage.schedules'), String(detail.schedules.length)])
        const statCards = [
          [t('ui.manage.events'), stats.events],
          [t('ui.manage.turns'), stats.turns],
          [t('ui.manage.userMessages'), stats.userMessages],
          [t('ui.manage.assistantMessages'), stats.assistantMessages],
          [t('ui.manage.toolCalls'), stats.toolCalls],
          [t('ui.manage.toolResults'), stats.toolResults],
          [t('ui.manage.textChars'), stats.textChars]
        ]
        return h('div', { className: 'su-ui-manage-stack', 'data-su-manage-panel': 'overview' },
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.overview.identity')),
            h('div', { className: 'su-ui-manage-meta' },
              metaRows.map((row, index) => h('div', { key: 'meta-' + index, className: 'su-ui-manage-meta-row' },
                h('span', { className: 'su-ui-manage-meta-label' }, row[0]),
                h('span', { className: 'su-ui-manage-meta-value' }, row[1]))))),
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.overview.stats')),
            h('div', { className: 'su-ui-manage-stats' },
              statCards.map((card, index) => h('div', { key: 'stat-' + index, className: 'su-ui-manage-stat' },
                h('span', { className: 'su-ui-manage-stat-label' }, card[0]),
                h('strong', { className: 'su-ui-manage-stat-value' }, uiManageCount(card[1])))))),
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.overview.usage')),
            !cap('panel.session.usage').available
              ? h('p', { className: 'su-ui-muted', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: cap('panel.session.usage').tool }))
              : cap('panel.session.usage').approval && allowedSections['panel.session.usage'] !== true
                ? h(UiApprovalPrompt, { t, feature: 'panel.session.usage', tool: cap('panel.session.usage').tool, onConfirm: () => setAllowedSections((current) => ({ ...current, 'panel.session.usage': true })), onCancel: () => {} })
                : usage === null
              ? h('p', { className: 'su-ui-muted' }, '—')
              : h('div', { className: 'su-ui-manage-usage' },
                  h('div', { className: 'su-ui-manage-metric' },
                    h('span', null, t('ui.manage.tokensTotal')),
                    h('strong', null, uiManageCount(usage.totals?.totalTokens))),
                  h('p', { className: 'su-ui-muted' }, t('ui.manage.tokensBreakdown', {
                    input: uiManageCount(usage.totals?.inputTokens),
                    output: uiManageCount(usage.totals?.outputTokens),
                    cacheRead: uiManageCount(usage.totals?.cacheReadTokens),
                    cacheWrite: uiManageCount(usage.totals?.cacheWriteTokens)
                  })),
                  h('p', { className: 'su-ui-muted' }, t('ui.manage.usageScope', {
                    sessions: uiManageCount(usage.scope?.sessions),
                    readable: uiManageCount(usage.scope?.readable),
                    unreadable: uiManageCount(usage.scope?.unreadable)
                  })),
                  usage.scope?.truncated === true ? h('p', { className: 'su-ui-muted' }, t('ui.manage.usageTruncated')) : null)),
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.overview.subagents')),
            !cap('panel.session.subagents').available
              ? h('p', { className: 'su-ui-muted', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: cap('panel.session.subagents').tool }))
              : cap('panel.session.subagents').approval && allowedSections['panel.session.subagents'] !== true
                ? h(UiApprovalPrompt, { t, feature: 'panel.session.subagents', tool: cap('panel.session.subagents').tool, onConfirm: () => setAllowedSections((current) => ({ ...current, 'panel.session.subagents': true })), onCancel: () => {} })
                : Array.isArray(detail.subagents) && detail.subagents.length > 0
              ? h('div', { className: 'su-ui-manage-list' }, detail.subagents.map((subagent) => h('div', { key: subagent.sessionId, className: 'su-ui-manage-row', 'data-su-manage-subagent': subagent.sessionId },
                  h('div', { className: 'su-ui-manage-row-main' },
                    h('span', { className: 'su-ui-manage-row-title' }, subagent.title ?? subagent.label ?? subagent.name ?? subagent.sessionId),
                    h('span', { className: 'su-ui-session-id', title: subagent.sessionId }, subagent.sessionId)),
                  h('div', { className: 'su-ui-manage-row-badges' },
                    subagent.running === true ? h('span', { className: 'su-ui-state', 'data-tone': 'running' }, t('ui.manage.subagentRunning')) : null,
                    subagent.archived === true ? h('span', { className: 'su-ui-state' }, t('ui.manage.subagentArchived')) : null,
                    h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', onClick: () => openSessionById(subagent.sessionId) }, t('ui.manage.openSubagent'))))))
              : h('p', { className: 'su-ui-muted' }, t('ui.manage.noSubagents'))),
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.overview.recent')),
            !cap('panel.session.recent').available
              ? h('p', { className: 'su-ui-muted', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: cap('panel.session.recent').tool }))
              : cap('panel.session.recent').approval && allowedSections['panel.session.recent'] !== true
                ? h(UiApprovalPrompt, { t, feature: 'panel.session.recent', tool: cap('panel.session.recent').tool, onConfirm: () => setAllowedSections((current) => ({ ...current, 'panel.session.recent': true })), onCancel: () => {} })
                : Array.isArray(detail.recentSteps) && detail.recentSteps.length > 0
              ? h('ul', { className: 'su-ui-manage-events' }, detail.recentSteps.map((step, index) => h('li', { key: 'step-' + index, className: 'su-ui-manage-event' },
                  h('span', { className: 'su-ui-badge' }, step.type ?? 'event'),
                  h('span', { className: 'su-ui-snippet' }, step.summary ?? ''))))
              : h('p', { className: 'su-ui-muted' }, t('ui.manage.noRecent'))))
      }

      const renderRuntime = () => {
        const queue = detail.queue ?? { available: false, queue: [], pendingInput: [], running: false }
        const queueItems = Array.isArray(queue.queue) ? queue.queue : []
        const waits = Array.isArray(detail.waits) ? detail.waits : []
        const pendingInput = Array.isArray(queue.pendingInput) ? queue.pendingInput : []
        return h('div', { className: 'su-ui-manage-stack', 'data-su-manage-panel': 'runtime' },
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.runtime.state')),
            h('div', { className: 'su-ui-manage-badges' },
              h('span', { className: 'su-ui-state', 'data-tone': isRunning ? 'running' : '' }, isRunning ? t('ui.manage.runtime.running') : t('ui.manage.runtime.idle')),
              h('span', { className: 'su-ui-state' }, t('ui.manage.runtime.queueCount', { count: uiManageCount(queueItems.length) })),
              h('span', { className: 'su-ui-state' }, t('ui.manage.runtime.waitsCount', { count: uiManageCount(waits.length) })),
              archived ? h('span', { className: 'su-ui-state' }, t('ui.sessions.archivedBadge')) : null),
            pendingInput.length > 0 ? h('p', { className: 'su-ui-muted' }, t('ui.manage.runtime.pendingInput', { items: pendingInput.join(', ') })) : null),
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.runtime.controls')),
            h('div', { className: 'su-ui-manage-actions' },
              h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || !isRunning || !cap('panel.session.cancel').available, title: t('ui.manage.runtime.cancelHint'), onClick: () => { void cancelTurn() } }, busy === 'cancel' ? t('ui.manage.working') : t('ui.manage.runtime.cancel')),
              h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-danger', disabled: busy !== '' || !isRunning || !cap('panel.session.stop').available, title: t('ui.manage.runtime.stopHint'), onClick: () => setStopConfirm(true) }, busy === 'stop' ? t('ui.manage.working') : t('ui.manage.runtime.stop')),
              h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || archived || detail.live !== true || typeof actions.sessionAction !== 'function' || !cap('panel.session.continue').available, title: t('ui.manage.runtime.continueHint'), onClick: () => { void continueSession('continue') } }, busy === 'continue' ? t('ui.manage.working') : t('ui.manage.runtime.continue')),
              h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || archived || detail.live !== true || typeof actions.sessionAction !== 'function' || !cap('panel.session.continue').available, title: t('ui.manage.runtime.acquiesceHint'), onClick: () => { void continueSession('acquiesce') } }, busy === 'acquiesce' ? t('ui.manage.working') : t('ui.manage.runtime.acquiesce'))),
            stopConfirm
              ? h('div', { className: 'su-ui-confirm', role: 'group' },
                  h('span', null, t('ui.manage.runtime.stopConfirm')),
                  h('div', { className: 'su-ui-confirm-actions' },
                    h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-danger', disabled: busy !== '', onClick: () => { void stopSession() } }, t('ui.manage.runtime.stopConfirmAction')),
                    h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '', onClick: () => setStopConfirm(false) }, t('ui.manage.runtime.cancelConfirm'))))
              : null,
            detail.live !== true ? h('p', { className: 'su-ui-muted' }, t('ui.manage.runtime.notLoaded')) : null,
            h('p', { className: 'su-ui-muted' }, t('ui.manage.runtime.cancelHint')),
            h('p', { className: 'su-ui-muted' }, t('ui.manage.runtime.stopHint'))),
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.runtime.waits')),
            !cap('panel.session.state').available
              ? h('p', { className: 'su-ui-muted', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: cap('panel.session.state').tool }))
              : cap('panel.session.state').approval && allowedSections['panel.session.state'] !== true
                ? h(UiApprovalPrompt, { t, feature: 'panel.session.state', tool: cap('panel.session.state').tool, onConfirm: () => setAllowedSections((current) => ({ ...current, 'panel.session.state': true })), onCancel: () => {} })
                : waits.length === 0
              ? h('p', { className: 'su-ui-muted' }, t('ui.manage.runtime.noWaits'))
              : h('div', { className: 'su-ui-manage-list' }, waits.map((wait, index) => h('div', { key: 'wait-' + index, className: 'su-ui-manage-row' },
                  h('div', { className: 'su-ui-manage-row-main' },
                    h('span', { className: 'su-ui-manage-row-title' }, t('ui.manage.runtime.waitItem', { kind: wait.kind ?? 'wait', id: wait.id ?? '' })),
                    typeof wait.requestedMs === 'number'
                      ? h('span', { className: 'su-ui-muted' }, t('ui.manage.runtime.waitTime', { ms: uiManageCount(wait.requestedMs), elapsed: uiManageCount(wait.elapsedMs ?? 0) }))
                      : null)))),
            h('div', { className: 'su-ui-manage-actions' },
              h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || waits.length === 0 || !cap('panel.session.jumpWait').available, title: t('ui.manage.runtime.endWaitsHint'), onClick: () => { void endWaits() } }, busy === 'jump_wait' ? t('ui.manage.working') : t('ui.manage.runtime.endWaits')),
              h('span', { className: 'su-ui-muted' }, t('ui.manage.runtime.endWaitsHint')))),
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.runtime.queue')),
            !cap('panel.session.queue').available
              ? h('p', { className: 'su-ui-muted', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: cap('panel.session.queue').tool }))
              : cap('panel.session.queue').approval && allowedSections['panel.session.queue'] !== true
                ? h(UiApprovalPrompt, { t, feature: 'panel.session.queue', tool: cap('panel.session.queue').tool, onConfirm: () => setAllowedSections((current) => ({ ...current, 'panel.session.queue': true })), onCancel: () => {} })
                : queue.available !== true
              ? h('p', { className: 'su-ui-muted' }, t('ui.manage.runtime.queueUnavailable'))
              : queueItems.length === 0
                ? h('p', { className: 'su-ui-muted' }, t('ui.manage.runtime.queueEmpty'))
                : h('div', { className: 'su-ui-manage-list' }, queueItems.map((item) => h('div', { key: item.id || String(item.placement), className: 'su-ui-queue-item', 'data-su-queue-item': item.id ?? '' },
                    h('div', { className: 'su-ui-queue-head' },
                      h('span', { className: 'su-ui-badge' }, uiPlacementLabel(item.placement, t)),
                      h('span', { className: 'su-ui-session-id', title: item.id ?? '' }, item.id ?? '')),
                    editingItemId === item.id
                      ? h('div', { className: 'su-ui-queue-edit' },
                          h('input', {
                            type: 'text',
                            className: 'su-ui-input',
                            value: editDraft,
                            'aria-label': t('ui.manage.runtime.editLabel'),
                            onChange: (event) => setEditDraft(event.target.value),
                            onKeyDown: (event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault()
                                saveQueueEdit()
                              } else if (event.key === 'Escape') {
                                event.preventDefault()
                                setEditingItemId('')
                                setEditDraft('')
                              }
                            }
                          }),
                          h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-primary', disabled: busy !== '' || !cap('panel.session.queueUpdate').available, onClick: saveQueueEdit }, t('ui.manage.runtime.save')),
                          h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '', onClick: () => { setEditingItemId(''); setEditDraft('') } }, t('ui.manage.runtime.cancelEdit')))
                      : h('div', { className: 'su-ui-queue-text' }, uiQueueText(item) || t('ui.manage.runtime.queueEmptyText')),
                    editingItemId === item.id
                      ? null
                      : h('div', { className: 'su-ui-queue-actions' },
                          h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || !cap('panel.session.queueUpdate').available, onClick: () => { void queueAction('steer', item.id) } }, t('ui.manage.runtime.steer')),
                          h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || !cap('panel.session.queueUpdate').available, onClick: () => { setEditingItemId(item.id); setEditDraft(uiQueueRawText(item)) } }, t('ui.manage.runtime.edit')),
                          h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-danger', disabled: busy !== '' || !cap('panel.session.queueUpdate').available, onClick: () => { void queueAction('remove', item.id) } }, t('ui.manage.runtime.remove')))))),
            queue.available === true && queueItems.length > 0
              ? h('div', { className: 'su-ui-manage-actions' },
                  h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || isRunning || !cap('panel.session.queueUpdate').available, title: t('ui.manage.runtime.resumeHint'), onClick: () => { void queueAction('resume') } }, busy === 'queue_resume' ? t('ui.manage.working') : t('ui.manage.runtime.resume')),
                  h('span', { className: 'su-ui-muted' }, t('ui.manage.runtime.resumeHint')))
              : null))
      }

      const renderConfig = () => {
        const modes = Array.isArray(detail.access?.modes) ? detail.access.modes : ['read-only', 'workspace-write', 'danger-full-access']
        const accessOptions = modes.map((mode) => ({ value: mode, label: uiAccessLabel(mode, t) }))
        return h('div', { className: 'su-ui-manage-stack', 'data-su-manage-panel': 'config' },
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.config.modelSection')),
            !cap('panel.session.modelCatalog').available
              ? h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: cap('panel.session.modelCatalog').tool }))
              : catalogCap.approval && modelsApproved !== true
                ? h(UiApprovalPrompt, { t, feature: 'panel.session.modelCatalog', tool: catalogCap.tool, onConfirm: () => setModelsApproved(true), onCancel: () => {} })
                : !cap('panel.session.model').available
                  ? h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: cap('panel.session.model').tool }))
                  : modelInfo === null || modelInfo.available !== true
              ? h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert' }, t('ui.manage.config.modelUnavailable', { reason: String(modelInfo?.reason ?? '—') }))
              : h('div', { className: 'su-ui-manage-form' },
                  modelsLoading ? h('p', { className: 'su-ui-muted su-ui-loading', role: 'status' }, t('ui.manage.config.modelsLoading')) : null,
                  modelsError !== '' ? h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert' }, t('ui.manage.config.modelsError', { message: modelsError })) : null,
                  h('div', { className: 'su-ui-manage-form-grid' },
                    h('div', { className: 'su-ui-field' },
                      h('span', null, t('ui.manage.config.provider')),
                      h(UiSelect, {
                        value: chosenProvider,
                        'aria-label': t('ui.manage.config.provider'),
                        options: providerOptions.length > 0 ? providerOptions : [{ value: chosenProvider, label: chosenProvider }],
                        onChange: (next) => {
                          setProviderChoice(next)
                          const candidates = catalogModels.filter((model) => model !== null && model.provider === next)
                          const nextModel = candidates.some((model) => model.model === chosenModelId)
                            ? chosenModelId
                            : (candidates.length > 0 ? candidates[0].model : '')
                          setModelChoice(nextModel)
                          setEffortChoice('__default__')
                        }
                      })),
                    h('div', { className: 'su-ui-field' },
                      h('span', null, t('ui.manage.config.model')),
                      h(UiSelect, {
                        value: chosenModelId,
                        'aria-label': t('ui.manage.config.model'),
                        options: modelOptions.length > 0 ? modelOptions : [{ value: chosenModelId, label: chosenModelId }],
                        onChange: (next) => {
                          if (next !== chosenModelId) setEffortChoice('__default__')
                          setModelChoice(next)
                        }
                      })),
                    reasoningSupported
                      ? h('div', { className: 'su-ui-field' },
                          h('span', null, t('ui.manage.config.effort')),
                          h(UiSelect, {
                            value: effortChoice,
                            'aria-label': t('ui.manage.config.effort'),
                            options: effortOptions,
                            onChange: (next) => setEffortChoice(next)
                          }))
                      : h('p', { className: 'su-ui-muted su-ui-manage-form-note' }, t('ui.manage.config.noEffort'))),
                  models !== null && catalogModels.length === 0 ? h('p', { className: 'su-ui-muted' }, t('ui.manage.config.modelsEmpty')) : null,
                  h('div', { className: 'su-ui-manage-actions' },
                    h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-primary', disabled: busy !== '', onClick: requestModel }, busy === 'model' ? t('ui.manage.config.applying') : t('ui.manage.config.applyModel')),
                    h('span', { className: 'su-ui-muted' }, t('ui.manage.config.modelChanged') + ' / ' + t('ui.manage.config.modelUnchanged'))))),
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.config.accessSection')),
            h('p', { className: 'su-ui-muted' }, t('ui.manage.config.accessCurrent', { mode: uiAccessLabel(detail.access?.mode, t) })),
            !cap('panel.session.access').available
              ? h('p', { className: 'su-ui-muted', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: cap('panel.session.access').tool }))
              : null,
            h('div', { className: 'su-ui-manage-form' },
              h('div', { className: 'su-ui-field' },
                h('span', null, t('ui.manage.access')),
                h(UiSelect, {
                  value: accessChoice,
                  'aria-label': t('ui.manage.access'),
                  options: accessOptions,
                  onChange: (next) => { setAccessChoice(next); setAccessConfirm(false) }
                })),
              h('p', { className: 'su-ui-muted' }, t('ui.manage.config.accessHint')),
              accessConfirm
                ? h('div', { className: 'su-ui-confirm', role: 'group' },
                    h('span', null, t('ui.manage.config.accessConfirm')),
                    h('div', { className: 'su-ui-confirm-actions' },
                      h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-danger', disabled: busy !== '', onClick: () => { void performAccess(cap('panel.session.access').approval) } }, t('ui.manage.config.confirmAccess')),
                      h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '', onClick: () => setAccessConfirm(false) }, t('ui.manage.config.accessCancel'))))
                : h('div', { className: 'su-ui-manage-actions' },
                    h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-primary', disabled: busy !== '' || accessChoice === '' || !cap('panel.session.access').available, onClick: requestAccess }, busy === 'access' ? t('ui.manage.working') : t('ui.manage.config.applyAccess'))))))
      }

      const renderOrganize = () => {
        const workspaceOptions = [{ value: '', label: t('ui.manage.organize.chooseWorkspace') }]
        for (const workspace of workspaces) {
          const id = uiWorkspaceId(workspace)
          if (id === '' || workspaceOptions.some((option) => option.value === id)) continue
          const title = String(workspace.title ?? '') || id
          const path = String(workspace.path ?? '')
          workspaceOptions.push({ value: id, label: path === '' ? title : title + ' — ' + path })
        }
        if (typeof detail.workspaceId === 'string' && detail.workspaceId.length > 0 && !workspaceOptions.some((option) => option.value === detail.workspaceId)) {
          workspaceOptions.push({ value: detail.workspaceId, label: detail.workspace ?? detail.workspaceId })
        }
        const orderIndex = typeof detail.orderIndex === 'number' ? detail.orderIndex : -1
        const orderTotal = typeof detail.orderTotal === 'number' ? detail.orderTotal : 0
        const canMove = detail.workspaceId !== undefined && orderTotal > 1
        return h('div', { className: 'su-ui-manage-stack', 'data-su-manage-panel': 'organize' },
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.organize.workspaceSection')),
            h('p', { className: 'su-ui-muted' }, detail.workspaceId ? t('ui.manage.organize.currentWorkspace', { workspace: String(detail.workspace ?? detail.workspaceId) }) : t('ui.manage.organize.currentWorkspaceNone')),
            h('div', { className: 'su-ui-manage-form' },
              h('div', { className: 'su-ui-field' },
                h('span', null, t('ui.manage.organize.chooseWorkspace')),
                h(UiSelect, {
                  value: moveTarget,
                  'aria-label': t('ui.manage.organize.chooseWorkspace'),
                  options: workspaceOptions,
                  onChange: (next) => setMoveTarget(next)
                })),
              h('p', { className: 'su-ui-muted' }, t('ui.manage.organize.moveHint')),
              h('div', { className: 'su-ui-manage-actions' },
                h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-primary', disabled: busy !== '' || moveTarget === '' || moveTarget === detail.workspaceId || archived || detail.origin === 'subagent' || !cap('panel.session.move').available, onClick: () => { void moveSession() } }, busy === 'move' ? t('ui.manage.working') : t('ui.manage.organize.move')),
                h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || typeof detail.workspaceId !== 'string' || detail.workspaceId.length === 0 || detail.origin === 'subagent' || !cap('panel.session.ungroup').available, onClick: () => { void ungroupSession() } }, busy === 'ungroup' ? t('ui.manage.working') : t('ui.manage.organize.ungroup'))))),
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.organize.orderSection')),
            !cap('panel.session.order').available
              ? h('p', { className: 'su-ui-muted', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: cap('panel.session.order').tool }))
              : cap('panel.session.order').approval && allowedSections['panel.session.order'] !== true
                ? h(UiApprovalPrompt, { t, feature: 'panel.session.order', tool: cap('panel.session.order').tool, onConfirm: () => setAllowedSections((current) => ({ ...current, 'panel.session.order': true })), onCancel: () => {} })
                : typeof detail.workspaceId !== 'string' || detail.workspaceId.length === 0
              ? h('p', { className: 'su-ui-muted' }, t('ui.manage.organize.orderNone'))
              : orderTotal <= 1
                ? h('p', { className: 'su-ui-muted' }, t('ui.manage.organize.orderSingle'))
                : h('div', null,
                    h('p', { className: 'su-ui-muted' }, t('ui.manage.organize.orderPosition', { position: uiManageCount(orderIndex + 1), total: uiManageCount(orderTotal) }) + ' · ' + t('ui.manage.organize.orderHint')),
                    h('div', { className: 'su-ui-manage-actions' },
                      h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || !canMove || orderIndex <= 0 || !cap('panel.session.reorder').available, onClick: () => { void reorderSession('top') } }, t('ui.manage.organize.moveTop')),
                      h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || !canMove || orderIndex <= 0 || !cap('panel.session.reorder').available, onClick: () => { void reorderSession('up') } }, t('ui.manage.organize.moveUp')),
                      h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || !canMove || orderIndex < 0 || orderIndex >= orderTotal - 1 || !cap('panel.session.reorder').available, onClick: () => { void reorderSession('down') } }, t('ui.manage.organize.moveDown')),
                      h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || !canMove || orderIndex < 0 || orderIndex >= orderTotal - 1 || !cap('panel.session.reorder').available, onClick: () => { void reorderSession('bottom') } }, t('ui.manage.organize.moveBottom'))))),
          h('section', { className: 'su-ui-manage-section' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.organize.dataSection')),
            h('div', { className: 'su-ui-manage-action-row' },
              h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || archived || detail.origin === 'subagent' || !cap('panel.session.fork').available, onClick: requestFork }, busy === 'fork' ? t('ui.manage.working') : t('ui.manage.organize.fork')),
              h('span', { className: 'su-ui-muted' }, archived ? t('ui.manage.organize.forkDisabledArchived') : t('ui.manage.organize.forkHint')),
              forkedId !== '' ? h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-primary', onClick: () => openSessionById(forkedId) }, t('ui.manage.organize.openFork') + ' · ' + forkedId) : null),
            h('div', { className: 'su-ui-manage-action-row' },
              h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || !cap('panel.session.export').available, onClick: () => { void exportSession() } }, busy === 'export' ? t('ui.manage.working') : t('ui.manage.organize.export')),
              h('span', { className: 'su-ui-muted' }, t('ui.manage.organize.exportHint'))),
            cap('panel.session.compact').available && capabilities.compactEnabled === true
              ? capabilities.compactionMounted === true
                ? h('div', { className: 'su-ui-manage-action-row' },
                    h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '' || isRunning || detail.origin === 'subagent', onClick: () => { void compactSession() } }, busy === 'compact' ? t('ui.manage.working') : t('ui.manage.organize.compact')),
                    h('span', { className: 'su-ui-muted' }, t('ui.manage.organize.compactHint')))
                : h('p', { className: 'su-ui-muted' }, t('ui.manage.organize.compactNotMounted'))
              : h('p', { className: 'su-ui-muted' }, t('ui.manage.organize.compactDisabled'))),
          h('section', { className: 'su-ui-manage-section su-ui-danger-zone' },
            h('h3', { className: 'su-ui-manage-section-title' }, t('ui.manage.organize.dangerSection')),
            capabilities.removeEnabled !== true
              ? h('p', { className: 'su-ui-muted' }, t('ui.manage.organize.removeDisabled'))
              : capabilities.removeSupported !== true
                ? h('p', { className: 'su-ui-muted' }, t('ui.manage.organize.removeUnsupported'))
                : removeConfirm
                  ? h('div', { className: 'su-ui-confirm', role: 'group' },
                      h('span', null, t('ui.manage.organize.removeConfirm')),
                      h('div', { className: 'su-ui-confirm-actions' },
                        h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-danger', disabled: busy !== '', onClick: () => { void removeSession() } }, busy === 'remove' ? t('ui.manage.working') : t('ui.manage.organize.removeConfirmAction')),
                        h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy !== '', onClick: () => setRemoveConfirm(false) }, t('ui.manage.organize.cancel'))))
                  : h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-danger', disabled: busy !== '', onClick: () => setRemoveConfirm(true) }, t('ui.manage.organize.remove'))))
      }

      const title = detail !== null && detail !== undefined && typeof detail.title === 'string' && detail.title.length > 0
        ? detail.title
        : (uiSessionTitle(session, t) || t('ui.manage.untitled'))
      const canShowBody = detail !== null && detail !== undefined
      return h('div', {
        className: 'su-ui-modal-backdrop',
        onMouseDown: (event) => {
          if (event !== undefined && event.target === event.currentTarget && typeof props.onClose === 'function') props.onClose()
        }
      },
        h('div', {
          className: 'su-ui-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'su-ui-manage-title',
          'data-su-manage-dialog': sessionId
        },
          h('div', { className: 'su-ui-manage-head' },
            h('div', { className: 'su-ui-manage-heading' },
              h('span', { className: 'su-ui-session-avatar', 'aria-hidden': true, 'data-running': isRunning ? 'true' : 'false', 'data-archived': archived ? 'true' : 'false' }, h(UiIconChat)),
              h('div', { className: 'su-ui-manage-titles' },
                h('h2', { id: 'su-ui-manage-title', className: 'su-ui-manage-title' }, t('ui.manage.titleFor', { title })),
                h('span', { className: 'su-ui-session-id', title: sessionId }, sessionId))),
            h('div', { className: 'su-ui-manage-head-actions' },
              h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: loading || busy !== '', onClick: () => setReload((value) => value + 1) }, t('ui.manage.refresh')),
              h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-icon-btn', 'aria-label': t('ui.manage.close'), title: t('ui.manage.close'), onClick: () => { if (typeof props.onClose === 'function') props.onClose() } }, '×'))),
          error !== '' ? h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert' }, error) : null,
          notice !== null ? h('div', { className: 'su-ui-notice', 'data-tone': notice.tone, role: notice.tone === 'error' ? 'alert' : 'status' }, notice.text) : null,
          approvalRequest !== null ? h('div', { className: 'su-ui-notice', role: 'group' }, h(UiApprovalPrompt, { t, feature: approvalRequest.featureId, tool: approvalRequest.tool, busy: busy !== '', onConfirm: () => { const req = approvalRequest; setApprovalRequest(null); req.run() }, onCancel: () => setApprovalRequest(null) })) : null,
          !canShowBody && loading
            ? h('div', { className: 'su-ui-muted su-ui-loading', role: 'status' }, t('ui.manage.loading'))
            : !canShowBody && detailCap.available && detailCap.approval && detailApproved !== true
              ? h('div', { className: 'su-ui-manage-body' },
                  h(UiApprovalPrompt, { t, feature: 'panel.session.manage', tool: detailCap.tool, onConfirm: () => setDetailApproved(true), onCancel: () => {} }))
              : !canShowBody
              ? h('div', { className: 'su-ui-manage-body' },
                  h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', onClick: () => setReload((value) => value + 1) }, t('ui.manage.retry')))
              : h('div', { className: 'su-ui-manage-body' },
                  h('div', { className: 'su-ui-manage-tabs', role: 'tablist', 'aria-label': t('ui.manage.title') },
                    tabButton('overview', t('ui.manage.tab.overview')),
                    tabButton('runtime', t('ui.manage.tab.runtime')),
                    tabButton('config', t('ui.manage.tab.config')),
                    tabButton('organize', t('ui.manage.tab.organize'))),
                  h('div', { role: 'tabpanel', id: 'su-ui-manage-panel-overview', 'aria-labelledby': 'su-ui-manage-tab-overview', hidden: tab !== 'overview' }, tab === 'overview' ? renderOverview() : null),
                  h('div', { role: 'tabpanel', id: 'su-ui-manage-panel-runtime', 'aria-labelledby': 'su-ui-manage-tab-runtime', hidden: tab !== 'runtime' }, tab === 'runtime' ? renderRuntime() : null),
                  h('div', { role: 'tabpanel', id: 'su-ui-manage-panel-config', 'aria-labelledby': 'su-ui-manage-tab-config', hidden: tab !== 'config' }, tab === 'config' ? renderConfig() : null),
                  h('div', { role: 'tabpanel', id: 'su-ui-manage-panel-organize', 'aria-labelledby': 'su-ui-manage-tab-organize', hidden: tab !== 'organize' }, tab === 'organize' ? renderOrganize() : null))))
    }

    function SessionRow(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const capabilities = useCapabilities(props.capabilities)
      const cap = (id) => featureCapability(capabilities, id)
      const session = props.session ?? {}
      const id = String(session.id ?? session.sessionId ?? '')
      const title = uiSessionTitle(session, t)
      const actions = props.actions ?? {}
      const archived = props.archived === true
      const pinned = props.pinned === true
      const status = props.status ?? {}
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState(title)
      const [pending, setPending] = React.useState('')
      const [error, setError] = React.useState('')
      const [stopPrompt, setStopPrompt] = React.useState(false)
      const [approvalRequest, setApprovalRequest] = React.useState(null)
      const busy = pending !== ''
      const canRename = typeof props.useSessionAccess === 'function' ? props.useSessionAccess(id, 'session/rename') : true
      const canPin = typeof props.useSessionAccess === 'function' ? props.useSessionAccess(id, pinned ? 'workspace/unpinSession' : 'workspace/pinSession') : true
      const canArchive = typeof props.useSessionAccess === 'function' ? props.useSessionAccess(id, archived ? 'workspace/unarchiveSession' : 'workspace/archiveSession') : true
      const canMark = typeof props.useSessionAccess === 'function' ? props.useSessionAccess(id, 'sessionStatus/mark') : true
      const running = status.running === true || session.running === true
      const unread = status.completionUnread === true
      const failed = status.completionFailed === true
      const failureText = (failure) => t('ui.sessions.failed', { message: uiErrorMessage(failure) })
      const pinCap = cap('panel.session.pin')
      const markCap = cap('panel.session.mark')
      const renameCap = cap('panel.session.rename')
      const archiveCap = cap(archived ? 'panel.session.unarchive' : 'panel.session.archive')

      const runGuarded = (featureId, action) => {
        const c = cap(featureId)
        if (!c.available) {
          setError(t('ui.gate.unavailable', { tool: c.tool }))
          return
        }
        if (c.approval) {
          setApprovalRequest({ featureId, tool: c.tool, run: action })
          return
        }
        action()
      }

      const open = () => {
        if (typeof actions.openSession !== 'function') {
          setError(t('ui.sessions.openFailed'))
          return
        }
        const opened = actions.openSession(id)
        if (opened === false) setError(t('ui.sessions.openFailed'))
      }
      const beginRename = () => {
        if (typeof actions.renameSession !== 'function') {
          setError(t('ui.sessions.failed', { message: 'session rename is unavailable' }))
          return
        }
        setDraft(title)
        setError('')
        setStopPrompt(false)
        setEditing(true)
      }
      const cancelRename = () => {
        setDraft(title)
        setError('')
        setEditing(false)
      }
      const performRename = async (next) => {
        setPending('rename')
        setError('')
        try {
          await actions.renameSession(id, next)
          setEditing(false)
          props.onNotice('ok', t('ui.sessions.renamed', { title: next }))
        } catch (failure) {
          setError(failureText(failure))
        } finally {
          setPending('')
        }
      }
      const saveRename = () => {
        if (busy) return
        const next = draft.trim()
        if (next.length === 0) {
          setError(t('ui.sessions.titleRequired'))
          return
        }
        if (next === title) {
          setEditing(false)
          setError('')
          return
        }
        runGuarded('panel.session.rename', () => { void performRename(next) })
      }
      const togglePin = async () => {
        if (busy) return
        setPending('pin')
        setError('')
        try {
          if (pinned) {
            await actions.unpinSession(id)
            props.onNotice('ok', t('ui.sessions.unpinned', { title }))
          } else {
            await actions.pinSession(id)
            props.onNotice('ok', t('ui.sessions.pinned', { title }))
          }
        } catch (failure) {
          setError(failureText(failure))
        } finally {
          setPending('')
        }
      }
      const toggleRead = async () => {
        if (busy) return
        if (typeof actions.markSession !== 'function') {
          setError(t('ui.sessions.statusUnavailable'))
          return
        }
        setPending('read')
        setError('')
        try {
          await actions.markSession(id, !unread)
          props.onNotice('ok', unread
            ? t('ui.sessions.markedRead', { title })
            : t('ui.sessions.markedUnread', { title }))
        } catch (failure) {
          setError(failureText(failure))
        } finally {
          setPending('')
        }
      }
      const toggleArchive = async () => {
        if (busy) return
        setPending('archive')
        setError('')
        setStopPrompt(false)
        try {
          if (archived) {
            await actions.unarchiveSession(id)
            props.onNotice('ok', t('ui.sessions.unarchived', { title }))
          } else {
            await actions.archiveSession(id)
            props.onNotice('ok', t('ui.sessions.archived', { title }))
          }
        } catch (failure) {
          if (!archived && failure?.rpcError?.code === 'workspace/session-active') {
            setStopPrompt(true)
          } else {
            setError(failureText(failure))
          }
        } finally {
          setPending('')
        }
      }
      const stopAndArchive = async () => {
        if (busy) return
        setPending('stop')
        setError('')
        try {
          await actions.archiveSession(id, { stopActivity: true })
          setStopPrompt(false)
          props.onNotice('ok', t('ui.sessions.archived', { title }))
        } catch (failure) {
          setStopPrompt(false)
          setError(failureText(failure))
        } finally {
          setPending('')
        }
      }

      const badges = []
      if (running) badges.push(h('span', { key: 'running', className: 'su-ui-state', 'data-tone': 'running' }, t('ui.sessions.running')))
      if (failed) badges.push(h('span', { key: 'failed', className: 'su-ui-state', 'data-tone': 'failed' }, t('ui.sessions.failedBadge')))
      else if (unread) badges.push(h('span', { key: 'unread', className: 'su-ui-state', 'data-tone': 'unread' }, t('ui.sessions.unread')))
      if (pinned) badges.push(h('span', { key: 'pinned', className: 'su-ui-state' }, t('ui.sessions.pinnedBadge')))
      if (archived) badges.push(h('span', { key: 'archived', className: 'su-ui-state' }, t('ui.sessions.archivedBadge')))

      const menuItems = [
        { label: t('ui.sessions.open'), disabled: archived, onSelect: open },
        typeof props.onManage === 'function' ? { label: t('ui.sessions.manage'), onSelect: props.onManage } : null,
        !archived && canPin && pinCap.available ? { label: pinned ? t('ui.sessions.unpin') : t('ui.sessions.pin'), onSelect: () => runGuarded('panel.session.pin', () => { void togglePin() }) } : null,
        !archived && canMark && typeof actions.markSession === 'function' && markCap.available ? { label: unread ? t('ui.sessions.markRead') : t('ui.sessions.markUnread'), onSelect: () => runGuarded('panel.session.mark', () => { void toggleRead() }) } : null,
        canRename && typeof actions.renameSession === 'function' && renameCap.available ? { label: t('ui.sessions.rename'), onSelect: beginRename } : null,
        canArchive && archiveCap.available ? { label: archived ? t('ui.sessions.unarchive') : t('ui.sessions.archive'), onSelect: () => runGuarded(archived ? 'panel.session.unarchive' : 'panel.session.archive', () => { void toggleArchive() }) } : null
      ].filter((item) => item !== null)

      return h('div', { className: 'su-ui-session', 'data-su-session-row': id },
        h('span', { className: 'su-ui-session-avatar', 'aria-hidden': true, 'data-running': running ? 'true' : 'false', 'data-archived': archived ? 'true' : 'false' }, h(UiIconChat)),
        h('div', { className: 'su-ui-session-main' },
          editing
            ? h('div', { className: 'su-ui-session-rename' },
                h('input', {
                  type: 'text',
                  className: 'su-ui-input',
                  value: draft,
                  disabled: busy,
                  maxLength: 500,
                  autoFocus: true,
                  'aria-label': t('ui.sessions.renameLabel', { title }),
                  onChange: (event) => setDraft(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      saveRename()
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      if (!busy) cancelRename()
                    }
                  }
                }),
                h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-primary', disabled: busy, onClick: saveRename }, pending === 'rename' ? t('ui.sessions.save') + '…' : t('ui.sessions.save')),
                h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy, onClick: cancelRename }, t('ui.sessions.cancel')))
            : h('div', { className: 'su-ui-session-title-row' },
                h('span', { className: 'su-ui-session-title' }, title),
                badges),
          h('div', { className: 'su-ui-session-meta' },
            h('span', null, String(props.workspaceTitle ?? '') || t('ui.sessions.ungrouped')),
            h('span', { className: 'su-ui-session-id', title: id }, id))),
        !editing && !stopPrompt && approvalRequest === null ? h('div', { className: 'su-ui-session-actions' },
          h(RowMenu, { label: t('ui.row.more'), busy, items: menuItems })) : null,
        approvalRequest !== null ? h(UiApprovalPrompt, {
          t,
          feature: approvalRequest.featureId,
          tool: approvalRequest.tool,
          busy,
          onConfirm: () => { const req = approvalRequest; setApprovalRequest(null); req.run() },
          onCancel: () => setApprovalRequest(null)
        }) : null,
        stopPrompt ? h('div', { className: 'su-ui-session-confirm', role: 'group', 'aria-label': t('ui.sessions.archive') },
          h('span', null, t('ui.sessions.archiveActive')),
          h('div', { className: 'su-ui-confirm-actions' },
            h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm su-ui-btn-danger', disabled: busy, onClick: () => { void stopAndArchive() } }, pending === 'stop' ? t('ui.sessions.stopping') : t('ui.sessions.stopAndArchive')),
            h('button', { type: 'button', className: 'su-ui-btn su-ui-btn-sm', disabled: busy, onClick: () => { setStopPrompt(false); setError('') } }, t('ui.sessions.cancel')))) : null,
        error === '' ? null : h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert', style: { flexBasis: '100%' } }, error))
    }

    /** Sessions tab: filter the live session catalog and manage common verbs. */
    function SessionsView(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const capabilities = useCapabilities(props.capabilities)
      const cap = (id) => featureCapability(capabilities, id)
      const actions = props.actions ?? {}
      const workspacesSnapshot = props.workspacesSnapshot ?? {}
      const workspaceItems = Array.isArray(workspacesSnapshot.items) ? workspacesSnapshot.items : []
      const archived = new Set(Array.isArray(workspacesSnapshot.archivedSessionIds) ? workspacesSnapshot.archivedSessionIds.map(String) : [])
      const pinnedIds = Array.isArray(workspacesSnapshot.pinnedSessionIds) ? workspacesSnapshot.pinnedSessionIds.map(String) : []
      const pinnedRank = new Map(pinnedIds.map((id, index) => [id, index]))
      const ownerBySession = new Map()
      const workspaceTitleById = new Map()
      for (const workspace of workspaceItems) {
        const workspaceId = uiWorkspaceId(workspace)
        workspaceTitleById.set(workspaceId, String(workspace.title ?? '') || workspaceId)
        for (const sessionId of Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []) {
          if (!ownerBySession.has(String(sessionId))) ownerBySession.set(String(sessionId), workspaceId)
        }
      }
      const sessionState = typeof props.useSessions === 'function' ? props.useSessions((value) => value) : null
      const statusMap = typeof props.useSessionStatus === 'function' ? props.useSessionStatus((value) => value) : null
      const byId = sessionState !== null && sessionState.byId !== null && typeof sessionState?.byId === 'object' ? sessionState.byId : {}
      const ids = Array.isArray(sessionState?.ids) && sessionState.ids.length > 0 ? sessionState.ids : Object.keys(byId)
      const rows = []
      for (const id of ids) {
        const row = byId[String(id)]
        if (row !== null && typeof row === 'object') rows.push(row)
      }
      const [query, setQuery] = React.useState('')
      const [workspaceFilter, setWorkspaceFilter] = React.useState('')
      const [includeArchived, setIncludeArchived] = React.useState(false)
      const [includeSubagents, setIncludeSubagents] = React.useState(false)
      const [visibleCount, setVisibleCount] = React.useState(UI_SESSION_PAGE)
      const [notice, setNotice] = React.useState(null)
      const [manageId, setManageId] = React.useState('')
      const [listApproved, setListApproved] = React.useState(false)
      const notify = (tone, text) => setNotice({ tone, text })
      const listCap = cap('panel.sessions')
      const manageCap = cap('panel.session.manage')

      React.useEffect(() => {
        if (workspaceFilter !== '' && workspaceFilter !== '__ungrouped__' && !workspaceTitleById.has(workspaceFilter)) {
          setWorkspaceFilter('')
          setVisibleCount(UI_SESSION_PAGE)
        }
      }, [workspaceFilter, workspaceItems])

      const normalizedQuery = query.trim().toLowerCase()
      const filtered = rows.filter((row) => {
        const id = String(row.id ?? row.sessionId ?? '')
        if (!includeArchived && archived.has(id)) return false
        if (!includeSubagents && (row.origin === 'subagent' || row.origin === 'side')) return false
        const owner = ownerBySession.get(id) ?? '__ungrouped__'
        if (workspaceFilter !== '' && owner !== workspaceFilter) return false
        if (normalizedQuery.length > 0) {
          const haystack = (String(row.title ?? '') + ' ' + String(row.displayTitle ?? '') + ' ' + id).toLowerCase()
          if (!haystack.includes(normalizedQuery)) return false
        }
        return true
      }).sort((left, right) => {
        const leftId = String(left.id ?? left.sessionId ?? '')
        const rightId = String(right.id ?? right.sessionId ?? '')
        const leftPinned = pinnedRank.has(leftId)
        const rightPinned = pinnedRank.has(rightId)
        if (leftPinned && !rightPinned) return -1
        if (!leftPinned && rightPinned) return 1
        if (leftPinned && rightPinned) return pinnedRank.get(leftId) - pinnedRank.get(rightId)
        return (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0) || leftId.localeCompare(rightId)
      })
      const visible = filtered.slice(0, visibleCount)
      const remaining = filtered.length - visible.length
      const loading = sessionState === null || (sessionState.phase === 'pending' && rows.length === 0)
      const canManage = manageCap.available && typeof actions.sessionDetail === 'function'

      return h('div', { className: 'su-ui-view', 'data-su-view': 'sessions' },
        h('div', { className: 'su-ui-card su-ui-filter-card' },
          h('div', { className: 'su-ui-card-heading' },
            h('span', { className: 'su-ui-icon-tile', 'aria-hidden': true }, h(UiIconChat)),
            h('div', null,
              h('h2', { className: 'su-ui-card-title' }, t('ui.sessions.heading')),
              h('p', { className: 'su-ui-desc' }, t('ui.sessions.desc')))),
          h('div', { className: 'su-ui-filter-grid' },
            h('label', { className: 'su-ui-search-field' },
              h('span', null, t('ui.sessions.searchLabel')),
              h('span', { className: 'su-ui-search-box' },
                h('span', { className: 'su-ui-search-glyph' }, h(SessionUtilsSearchGlyph)),
                h('input', {
                  type: 'search',
                  className: 'su-ui-input su-ui-search-input',
                  value: query,
                  placeholder: t('ui.sessions.searchPlaceholder'),
                  autoComplete: 'off',
                  spellCheck: false,
                  'aria-label': t('ui.sessions.searchLabel'),
                  onChange: (event) => {
                    setQuery(event.target.value)
                    setVisibleCount(UI_SESSION_PAGE)
                  }
                }))),
            h('div', { className: 'su-ui-field' },
              h('span', null, t('ui.search.workspaceLabel')),
              h(UiSelect, {
                value: workspaceFilter,
                'aria-label': t('ui.search.workspaceLabel'),
                options: [
                  { value: '', label: t('ui.search.allWorkspaces') },
                  { value: '__ungrouped__', label: t('ui.sessions.ungrouped') },
                  ...workspaceItems.map((workspace) => {
                    const id = uiWorkspaceId(workspace)
                    const workspaceTitle = String(workspace.title ?? '') || id
                    const workspacePath = String(workspace.path ?? '')
                    return { value: id, label: workspacePath === '' ? workspaceTitle : workspaceTitle + ' — ' + workspacePath }
                  })
                ],
                onChange: (next) => {
                  setWorkspaceFilter(next)
                  setVisibleCount(UI_SESSION_PAGE)
                }
              }))),
          h('div', { className: 'su-ui-flags' },
            h('label', { className: 'su-ui-check' },
              h('input', {
                type: 'checkbox',
                checked: includeArchived,
                onChange: (event) => {
                  setIncludeArchived(event.target.checked)
                  setVisibleCount(UI_SESSION_PAGE)
                }
              }),
              h('span', null, t('ui.search.includeArchived'))),
            h('label', { className: 'su-ui-check' },
              h('input', {
                type: 'checkbox',
                checked: includeSubagents,
                onChange: (event) => {
                  setIncludeSubagents(event.target.checked)
                  setVisibleCount(UI_SESSION_PAGE)
                }
              }),
              h('span', null, t('ui.search.includeSubagents'))))),
        notice === null ? null : h('div', { className: 'su-ui-notice', 'data-tone': notice.tone, role: notice.tone === 'error' ? 'alert' : 'status' }, notice.text),
        h('div', { className: 'su-ui-card', 'aria-busy': loading ? 'true' : 'false' },
          h('div', { className: 'su-ui-card-head' },
            h('div', { className: 'su-ui-card-heading' },
              h('span', { className: 'su-ui-icon-tile su-ui-icon-tile-sm', 'aria-hidden': true }, h(UiIconChat)),
              h('h2', { className: 'su-ui-card-title' }, t('ui.sessions.count', { shown: visible.length, total: filtered.length })))),
          !listCap.available
            ? h('div', { className: 'su-ui-notice', 'data-tone': 'error', role: 'alert', 'data-su-gate': 'unavailable' }, t('ui.gate.unavailable', { tool: listCap.tool }))
            : listCap.approval && listApproved !== true
              ? h(UiApprovalPrompt, { t, feature: 'panel.sessions', tool: listCap.tool, onConfirm: () => setListApproved(true), onCancel: () => {} })
              : loading
                ? h('div', { className: 'su-ui-muted su-ui-loading', role: 'status' }, t('ui.sessions.loading'))
                : filtered.length === 0
                  ? h('div', { className: 'su-ui-muted' }, t('ui.sessions.empty'))
                  : h('div', { className: 'su-ui-session-list', role: 'list' },
                      visible.map((session) => {
                        const id = String(session.id ?? session.sessionId ?? '')
                        const owner = ownerBySession.get(id)
                        const status = statusMap !== null && typeof statusMap?.get === 'function' ? statusMap.get(id) : statusMap?.[id]
                        return h('div', { key: id, role: 'listitem' },
                          h(SessionRow, {
                            session,
                            t,
                            actions,
                            capabilities,
                            workspaceTitle: owner === undefined ? '' : workspaceTitleById.get(owner) ?? '',
                            archived: archived.has(id),
                            pinned: pinnedRank.has(id),
                            status,
                            useSessionAccess: props.useSessionAccess,
                            onNotice: notify,
                            onManage: canManage ? () => setManageId(id) : undefined
                          }))
                      }),
                      remaining > 0
                        ? h('div', { className: 'su-ui-pager' },
                            h('button', {
                              type: 'button',
                              className: 'su-ui-btn su-ui-btn-sm',
                              onClick: () => setVisibleCount((current) => current + UI_SESSION_PAGE)
                            }, t('ui.sessions.showMore', { count: Math.min(UI_SESSION_PAGE, remaining) })))
                        : null)),
        manageId === '' ? null : h(SessionManageDialog, {
          t,
          sessionId: manageId,
          session: rows.find((row) => String(row.id ?? row.sessionId ?? '') === manageId) ?? { id: manageId },
          actions,
          capabilities,
          workspaces: workspaceItems,
          onClose: () => setManageId(''),
          onNotice: notify
        }))
    }
    /** Root of the Session Utils global panel, opened from its sidebar icon. */
    function SessionUtilsPanel(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const [tab, setTab] = React.useState('workspaces')
      const snapshot = typeof props.useWorkspaces === 'function'
        ? props.useWorkspaces((value) => value)
        : { items: [], archivedSessionIds: [], state: 'ready', error: null }
      const canCreate = typeof props.useRemoteAccess === 'function' ? props.useRemoteAccess('workspace/create') : true
      const items = Array.isArray(snapshot?.items) ? snapshot.items : []
      const tabButton = (id, label, icon) => h('button', {
        key: id,
        type: 'button',
        role: 'tab',
        id: 'su-ui-tab-' + id,
        'aria-selected': tab === id,
        'aria-controls': 'su-ui-panel-' + id,
        'data-active': tab === id ? 'true' : 'false',
        className: 'su-console-tab',
        onClick: () => setTab(id)
      }, h('span', { className: 'su-console-tab-icon', 'aria-hidden': true }, h(icon)), h('span', null, label))
      return h('div', { className: 'su-console', 'data-su-panel': 'root' },
        h('style', { key: 'su-console-style' }, UI_PANEL_CSS),
        h('div', { className: 'su-console-inner' },
          h('header', { className: 'su-console-head' },
            h('div', { className: 'su-console-brand' },
              h('div', { className: 'su-console-mark', 'aria-hidden': true }, h(SessionUtilsPanelGlyph, { size: 22 })),
              h('div', { className: 'su-console-heading' },
                h('h1', { className: 'su-console-title' }, t('ui.heading')),
                h('p', { className: 'su-console-sub' }, t('ui.subtitle')))),
            h('div', { className: 'su-console-meta' },
              h('span', { className: 'su-console-badge' }, t('ui.workspaces.count', { count: items.length })))),
          h('div', { className: 'su-console-tabs', role: 'tablist', 'aria-label': t('ui.heading') },
            tabButton('workspaces', t('ui.tab.workspaces'), UiIconWorkspace),
            tabButton('sessions', t('ui.tab.sessions'), UiIconChat),
            tabButton('search', t('ui.tab.search'), SessionUtilsSearchGlyph)),
          h('div', { role: 'tabpanel', id: 'su-ui-panel-workspaces', 'aria-labelledby': 'su-ui-tab-workspaces', hidden: tab !== 'workspaces' },
            h(WorkspacesView, { ...props, t, snapshot, canCreate })),
          h('div', { role: 'tabpanel', id: 'su-ui-panel-sessions', 'aria-labelledby': 'su-ui-tab-sessions', hidden: tab !== 'sessions' },
            h(SessionsView, { ...props, t, workspacesSnapshot: snapshot })),
          h('div', { role: 'tabpanel', id: 'su-ui-panel-search', 'aria-labelledby': 'su-ui-tab-search', hidden: tab !== 'search' },
            h(SessionSearchView, { ...props, t, workspaces: items }))))
    }

    const plugin = {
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
          // One namespace, four prefixed key groups: the ported controls keep
          // their original texts without owning a namespace each.
          Object.assign(dict, SETTINGS, PAUSE_ZH, CONTINUE_ZH, WAIT_ZH, USAGE_ZH, TOOLVIEW_ZH, PANEL_ZH)
          Object.assign(en, SETTINGS_EN, PAUSE_EN, CONTINUE_EN, WAIT_EN, USAGE_EN, TOOLVIEW_EN, PANEL_EN)
          ctx.effect(() => locale.register('session-utils', 'zh', dict))
          ctx.effect(() => locale.register('session-utils', 'zh-CN', dict))
          ctx.effect(() => locale.register('session-utils', 'en', en))
          ctx.effect(() => locale.register('session-utils', 'en-US', en))
        }
        const t = locale !== undefined && typeof locale.bind === 'function'
          ? locale.bind('session-utils')
          : fallbackTranslate

        /** Every control receives this plugin's translator, overriding the slot's own. */
        const withT = (props) => ({ ...props, t })

        // The keyed renderer uses the official DisclosureRow primitive; its
        // scoped stylesheet is supplied once here because this plain client
        // bundle has no CSS-module import.
        ctx.effect(() => {
          if (typeof document === 'undefined') return undefined
          const styleId = 'session-utils-toolview-style'
          const token = String(Date.now()) + '-' + Math.random().toString(36).slice(2)
          let style = document.getElementById(styleId)
          if (style === null) {
            style = document.createElement('style')
            style.id = styleId
            document.head.appendChild(style)
          }
          style.dataset.owner = token
          style.textContent = TOOLVIEW_CSS
          return () => {
            if (style && style.parentNode && style.dataset.owner === token) style.parentNode.removeChild(style)
          }
        }, 'session-utils: toolview styles')

        // A lower priority shadows the built-in recorded-result rows (notably
        // session_search), so every session-utils tool gets this presentation.
        ctx.slots.inject('tool.call.toolview', function* () {
          for (const toolName of TOOLVIEW_NAMES) {
            const spec = TOOLVIEW_SPECS[toolName]
            yield ctx.slots.register({
              name: 'tool.call.toolview',
              key: toolName,
              priority: -10
            }, (props) => h(SessionUtilsToolView, { ...props, spec, t }))
          }
        })

        /** Register one compact control at the left of the composer tool row. */
        const control = (id, order, Component) => {
          ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
            name: 'conversation.input.left',
            id,
            order
          }, (props) => h(Component, withT(props))))
        }

        control('session-utils-id-copy', 10, SessionIdCopy)
        // Two-segment nudge, ported from `@local/dsh-continue-task`.
        control('session-utils-continue', 20, ContinueNudge)
        // Blocking-wait interruption, ported from `@local/dsh-job-wait`.
        control('session-utils-wait', 30, InterruptWaitButton)
        // Agent-loop pause switch, ported from `@local/dsh-agent-stop`.
        control('session-utils-pause', 40, PauseSwitch)

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'session-utils',
          order: 22,
          label: () => t('section')
        }, (props) => h(SettingsPage, withT(props))))

        // Settings navigation glyph: a Session branch — one trunk with a fork,
        // matching what this plugin manipulates.
        function SessionUtilsIcon() {
          return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true },
            h('circle', { cx: 3.6, cy: 3.4, r: 1.7, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
            h('circle', { cx: 3.6, cy: 12.6, r: 1.7, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
            h('circle', { cx: 12.4, cy: 5.4, r: 1.7, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
            h('path', { d: 'M3.6 5.1v5.8', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
            h('path', { d: 'M5.2 4.6c1.7 2.2 4.1 1.3 5.6 1', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', fill: 'none' }))
        }

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'session-utils'
        }, SessionUtilsIcon))

        // Session read/unread marks come from the optional status service. The
        // actions bag is built when workspaces are available, so keep the sink
        // mutable and clear it again when the status plugin unloads.
        let markSessionStatus
        ctx.inject(['uiSession', 'uiSession:sessionStatus'], (statusScope) => {
          const uiSession = statusScope.get('uiSession')
          const status = uiSession?.sessionStatus
          if (status === undefined || typeof status.mark !== 'function') return
          markSessionStatus = (sessionId, unread) => status.mark(sessionId, unread)
          statusScope.effect(() => () => {
            markSessionStatus = undefined
          }, 'session-utils: panel read status')
        })

        // Workspace / session management and the scoped search box live in one
        // root panel. It registers only once the Client workspace controller is
        // present; every mutation goes through its authorized commands so the
        // sidebar, this panel, and other windows stay in sync.
        ctx.inject(['workspaces'], (scope) => {
          const workspaces = scope.get('workspaces')
          if (workspaces === undefined || typeof workspaces.create !== 'function') return
          const actions = createPanelActions(
            workspaces,
            (sessionId) => {
              const ui = ctx.get('uiWorkspace')
              if (ui === undefined || typeof ui.openSession !== 'function') return false
              ui.openSession(sessionId)
              return true
            },
            (url, body) => apiPost(url, body),
            (url) => apiGet(url),
            (url, body, options) => apiStream(url, body, options)
          )
          /** Resolve an optional Client UI bridge at call time. */
          const bridge = (method) => {
            const ui = ctx.get('uiWorkspace')
            if (ui === undefined || typeof ui[method] !== 'function') return undefined
            return (...args) => ui[method](...args)
          }
          Object.assign(actions, {
            refreshSessions() {
              const sessions = ctx.get('sessions')
              return sessions !== undefined && typeof sessions.refresh === 'function'
                ? Promise.resolve(sessions.refresh())
                : Promise.resolve()
            },
            newSessionInWorkspace(workspaceId) {
              const start = bridge('startSession')
              if (start === undefined) return false
              start(workspaceId)
              return true
            },
            pinSession(sessionId) {
              const pin = bridge('pinSession')
              return pin === undefined
                ? Promise.reject(new Error('workspace pinning is unavailable in this client'))
                : pin(sessionId)
            },
            unpinSession(sessionId) {
              const unpin = bridge('unpinSession')
              return unpin === undefined
                ? Promise.reject(new Error('workspace pinning is unavailable in this client'))
                : unpin(sessionId)
            },
            archiveSession(sessionId, options) {
              const archive = bridge('archiveSession')
              if (archive === undefined) return Promise.reject(new Error('session archiving is unavailable in this client'))
              return options === undefined ? archive(sessionId) : archive(sessionId, options)
            },
            unarchiveSession(sessionId) {
              const unarchive = bridge('unarchiveSession')
              return unarchive === undefined
                ? Promise.reject(new Error('session archiving is unavailable in this client'))
                : unarchive(sessionId)
            },
            renameSession(sessionId, title) {
              const sessions = ctx.get('sessions')
              if (sessions === undefined || typeof sessions.using !== 'function') {
                return Promise.reject(new Error('session renaming is unavailable in this client'))
              }
              return sessions.using(sessionId, { source: 'workspaceOperation' }, async (reference) => {
                const result = await reference.binding.session.rename(title)
                if (result !== null && typeof result === 'object' && result.ok === false) {
                  throw new Error(result.error?.message ?? 'session rename failed')
                }
                return result
              })
            },
            markSession(sessionId, unread) {
              return markSessionStatus === undefined
                ? Promise.reject(new Error(t('ui.sessions.statusUnavailable')))
                : markSessionStatus(sessionId, unread)
            }
          })
          scope.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
            name: 'main',
            key: UI_PANEL_ID,
            inject: () => ({ actions })
          }, (props) => h(SessionUtilsPanel, withT(props)))), 'session-utils: management panel')
          scope.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist',
            id: UI_PANEL_ID,
            order: 20,
            label: () => t('ui.panel')
          }, SessionUtilsPanelGlyph)), 'session-utils: sidebar panel entry')
        })

        // Grand token total, ported from `@local/dsh-usage-total`. Its detail
        // level lives in the Chat plugin's settings namespace, so registration
        // waits for `configForms` rather than reading it once during apply: a
        // provider whose own apply is deferred would otherwise leave the pill
        // silently absent.
        ctx.inject(['configForms'], (scope) => {
          const forms = scope.get('configForms')
          if (forms === undefined) return
          const mode = createModeStore(DETAILED)
          scope.effect(() => {
            const settings = forms.get(CHAT_SETTINGS_NAMESPACE)
            const adopt = () => {
              const accepted = settings.getSnapshot().value?.performanceUsage
              mode.set(accepted === 'compact' ? 'compact' : DETAILED)
            }
            const unsubscribe = settings.subscribe(adopt)
            adopt()
            return unsubscribe
          }, 'session-utils: performance usage preference')
          scope.effect(() => ctx.slots.inject(DOCK_SLOT, () => ctx.slots.register({
            name: DOCK_SLOT,
            id: USAGE_ENTRY_ID,
            order: USAGE_ENTRY_ORDER,
            inject: () => ({ hooks: { performanceUsage: mode } })
          }, (props) => h(UsageTotalPill, withT(props)))), 'session-utils: usage total pill')
        })
      }
    }
    Object.defineProperty(plugin, '__sessionUtilsUiTest', {
      value: {
        UI_PANEL_ID,
        UI_SEARCH_URL,
        UI_SEARCH_STREAM_URL,
        apiStream,
        UI_SEARCH_LIMIT,
        UI_SEARCH_SCOPES,
        UI_SESSION_PAGE,
        UI_PANEL_ZH: PANEL_ZH,
        UI_PANEL_EN: PANEL_EN,
        UI_PANEL_CSS,
        SettingsPage,
        SETTINGS_ZH: SETTINGS,
        SETTINGS_EN,
        TOOL_GROUPS,
        toolGroupOf,
        groupTools,
        groupToolsPayload,
        groupTurningOn,
        PanelGlyph: SessionUtilsPanelGlyph,
        SearchGlyph: SessionUtilsSearchGlyph,
        WorkspaceRow,
        WorkspacesView,
        SessionsView,
        SessionRow,
        SessionSearchView,
        SessionUtilsPanel,
        createPanelActions,
        uiErrorMessage,
        uiInstallationDirectoryError,
        uiWorkspaceId,
        USAGE_ENTRY_ID,
        usageTotal,
        descendantIds,
        summarizeUsage,
        hostUsageSummary,
        mergeUsageSummary,
        formatTokens,
        formatExactTokens,
        UsageTotalPill,
        USAGE_ZH,
        USAGE_EN,
        UiSelect,
        RowMenu,
        UiApprovalPrompt,
        SessionIdCopy,
        ContinueNudge,
        InterruptWaitButton,
        PauseSwitch,
        SessionManageDialog,
        UI_SESSION_DETAIL_URL,
        UI_SESSION_MODELS_URL,
        UI_SESSION_ACTION_URL
      }
    })
    Object.defineProperty(plugin, '__sessionUtilsToolviewTest', {
      value: {
        TOOLVIEW_NAMES,
        TOOLVIEW_SPECS,
        TOOLVIEW_ZH,
        TOOLVIEW_EN,
        TOOLVIEW_MAX_PREVIEW,
        TOOLVIEW_PURPOSE_MAX,
        primitiveComponent,
        toolviewModel,
        toolviewState,
        toolviewIsResult,
        toolviewRawArgs,
        toolviewRawOutput,
        toolviewPretty,
        toolviewCap,
        toolviewPurpose,
        toolviewArgText
      }
    })
    Object.defineProperty(plugin, '__sessionUtilsLiveTest', {
      value: {
        LIVE_EVENTS_URL,
        liveSessionFeeds,
        subscribeSessionLive,
        LIVE_RECONNECT_MIN_MS,
        LIVE_RECONNECT_MAX_MS
      }
    })
    return plugin
  }
})
