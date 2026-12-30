# 专属管理面板（侧栏「会话工具」）

插件的 Client half 在左侧栏注册全局面板 **会话工具 / Session Utils**（`sidebar.panellist` id `session-utils`，主视图 `main` key `session-utils`），打开后有 **工作区 / 会话 / 搜索会话** 三个页签。刷新 DSH Web 页面后生效；Host 的 UI 搜索接口随 Host 插件加载。

界面采用现代卡片式布局：品牌图标页头、带矢量图标的胶囊页签、柔和边框与层次阴影、圆角输入与图标块、行左侧拖拽手柄与右侧三点菜单、圆角主题化自定义下拉、行悬停与按钮反馈、加载转圈、分组结果卡与空态图标。全部颜色、边框、阴影与状态色来自宿主主题 token，不写死亮暗配色；支持 `prefers-reduced-motion`（关闭过渡与旋转动画）和键盘 `:focus-visible` 聚焦环。中英文文案经 `ctx.locale` 注册，不依赖宿主私有组件。三个页签保持挂载，切换页签不会丢失筛选或搜索结果。每个操作都按当前 Peer 的权限门控；同时按**对应工具的注册与审批状态**门控（见下节「工具门控与二次确认」）；即使按钮被隐藏，Host / DSH Controller 仍会再次校验。

## 工作区

- 按 Host 注册表顺序列出所有工作区：标题、主目录路径、未归档会话数。
- **添加工作区**：输入本机已存在目录的绝对路径与可选显示标题。已注册的路径直接复用（`WorkspaceCommand.create` 的幂等结果），不会重命名已有工作区；只有新建的工作区才应用标题。`DSH 0.4.1-alpha.1` 起，若 Host 配置了 `installationDirectory`（Windows 安装版 desktop profile），位于该安装目录内且尚未注册的目录会被 `workspace/create` 以 `workspace/installation-directory` 拒绝（`WorkspaceCreateError.rpcError.code`，`rpcError.details.path` 为目录路径）：面板捕获后显示风险确认卡片，明确提示「该目录位于 DSH 安装目录内，应用更新会整体替换该目录，其中的文件可能被删除」，在用户点击 **仍要添加** 之前不会再次调用创建；点击取消、修改目录或标题会清除提示。确认后以 `{ path, acceptInstallationDirectory: true }` 重试。创建前若 `ctx.workspaces.insideInstallationDirectory` 可用，会提前探测并直接进入同一确认；探测失败、路径未预检命中或旧 Host 没有该方法时仍走创建 RPC 的错误识别，旧 Host 保持原来的 `{ path }` 请求。快照中已注册的路径跳过预检，也不触发确认，既有标题语义不变。
- **新建会话**：调用 `ctx.uiWorkspace.startSession(workspaceId)` 打开该工作区的空白会话，与侧栏新建按钮同一条路径；需要该工作区上的 `session/create`。
- **重命名**：行内编辑，非空白；允许与其他工作区同名（DSH 0.4）。Enter 保存、Escape 取消；空白标题留在行内报错，不发请求。
- **拖动排序与菜单**：每行左侧有点阵拖拽手柄，按住手柄拖到另一行可在其上半区（之前）或下半区（之后）插入，通过 `ctx.workspaces.insertBefore(id, beforeId)` 持久化工作区顺序；拖到原位置不调用接口。右侧三点按钮展开主题化菜单，包含 **新建会话 / 重命名 / 上移 / 下移 / 删除**（首尾方向禁用）。菜单与下拉均支持点击外部或 Escape 关闭，拖拽时显示前后插入线与拖动行降低透明度。
- **归档全部会话**：右侧菜单还提供「归档全部会话」；行内确认后调用 `ctx.workspaces.archiveAllSessions(workspaceId)`，只归档该工作区中未归档的会话，遇到活动工作会整体拒绝并显示原因。
- **删除**：先显示行内确认，明确只注销工作区、目录与会话日志均保留；确认后调用 `ctx.workspaces.delete(workspaceId)`。删除后属于原工作区的会话变为未分组。
- 权限：创建表单由 `useRemoteAccess('workspace/create')` 门控；行内新建会话、重命名、排序、删除分别由 `useWorkspaceAccess(id, 'session/create' | 'workspace/rename' | 'workspace/insertBefore' | 'workspace/delete')` 门控。
- 所有写操作走 DSH 官方 Workspace Controller，因此侧栏、其他窗口和本面板会同步更新；失败时显示 Host 返回的可读消息，不吞异常（安装目录拒绝在确认前被转化为风险确认，其他失败仍显示可读错误）。

## 会话

- 实时读取 `useSessions` 与 `useWorkspaceAccess` 同源的 Workspace 快照；默认隐藏已归档会话，以及 `origin` 为 `subagent` / `side` 的会话。可勾选 **包含已归档会话**、**包含子代理会话**。
- 筛选：输入框按标题、显示标题或会话 ID 做不区分大小写的包含匹配；工作区下拉为自绘圆角主题化列表（`role=listbox`，支持方向键/Enter/Escape 与点击外部关闭），支持全部工作区、未分组和逐个工作区（0.4 以工作区 `sessionIds` 记账为准，不使用 cwd 猜测）。
- 排序：已置顶会话按置顶顺序置前，其余按 `updatedAt` 倒序；每次显示 30 条，可继续“再显示 30 个”。筛选条件变化时重置分页。
- 行右侧三点菜单提供以下操作（选中后菜单关闭，均在失败时显示可读错误）：
  - **打开**：`ctx.uiWorkspace.openSession(sessionId)`；归档行的打开按钮禁用，先取消归档。
  - **置顶 / 取消置顶**：`ctx.uiWorkspace.pinSession / unpinSession`。
  - **标为未读 / 已读**：`ctx.uiSession.sessionStatus.mark(sessionId, unread)`；状态来自 `useSessionStatus`，归档行不显示该操作。阅读状态服务不存在时给出本地化不可用提示。
  - **重命名**：`ctx.sessions.using(id, { source: 'workspaceOperation' }, ref => ref.binding.session.rename(title))`；与侧栏一致写持久标题投影。
  - **归档 / 取消归档**：`ctx.uiWorkspace.archiveSession / unarchiveSession`。归档活跃会话时 Host 抛出 `workspace/session-active`，行内显示警告并提供 **停止并归档** 与 **取消**；确认后再次调用 `archiveSession(id, { stopActivity: true })`，与官方管理器的两步确认语义一致。
- 权限动作：`session/rename`、`workspace/pinSession` / `workspace/unpinSession`、`workspace/archiveSession` / `workspace/unarchiveSession`、`sessionStatus/mark` 分别由 `useSessionAccess(id, action)` 门控；被拒绝的按钮不渲染。打开可见会话不额外要求写权限。
- 状态徽章：运行中、未读、未读 · 失败、已置顶、已归档。失败徽章仅在未读完成 turn 失败时出现（宿主阅读状态的能力边界见 `ui-session-status` 文档）。

## 会话管理弹窗

会话行右侧三点菜单在存在详情接口时多出 **管理…**，打开居中的主题化弹窗（`role="dialog"`，支持点击遮罩、关闭按钮与 Esc 关闭；内层下拉打开时 Esc 只关闭下拉、不关闭弹窗；窄屏自动铺满）。弹窗顶部显示会话标题与 ID，可刷新；标签页切换时保持表单状态，数据来自 `GET /session-utils/api/session/detail`，操作统一发到 `POST /session-utils/api/session/action`，四个分区如下：

- **概览**：工作区、目录、Agent 预设、当前模型与推理强度、权限、来源 / 父会话 / 创建与更新时间 / 等待交互 / 活动定时任务；事件、回合、用户与助手消息、工具调用与结果、字符数统计；主会话 + 全部后代的 Token 用量（总量、输入/输出/缓存读/缓存写、会话数、截断提示）；直接子代理列表（运行中/归档徽章，可打开子代理）；最近 6 条事件摘要。
- **运行**：当前运行状态、队列与等待数量、待处理输入类型；**取消当前回合**（保留队列）、**停止并清空队列**（行内二次确认）、**继续任务**、**接受当前结果**、**结束全部等待**；阻塞等待列表；待处理队列逐项显示位置与文本，支持 **引导当前回合 / 编辑 / 移除**，空闲且队列非空时可 **恢复队列**。会话未加载时继续/接受按钮禁用并说明原因；归档会话不能继续。
- **配置**：从模型目录（Provider / 模型 / 推理强度）选择并应用，支持「跟随模型默认」清除显式覆盖；模型目录按需加载并短暂缓存。会话权限可切换 `read-only` / `workspace-write` / `danger-full-access`；升级到完全权限必须再点一次行内确认。权限变更写入 `sandbox/mode` 事件。
- **整理**：所属工作区显示与 **移动到该工作区 / 移出工作区**（只改工作区归属，不迁移目录，目录不同的旧 Host 迁移请用 `session_move` 工具）；工作区手动顺序的 **移到最前 / 上移 / 下移 / 移到底部**；**分叉会话**（显示副本 ID 与打开按钮）、**导出为 zip**（默认写到所属工作区目录下的 `session-<id>.zip`）；**压缩上下文** 仅在设置启用 `session_compact` 且 Host 挂载压缩服务时可用；**永久删除会话** 仅在设置启用 `session_remove` 且持久化后端支持删除时出现，必须二次确认，成功后面板刷新并关闭弹窗。两个高危工具默认关闭时只显示说明文字，不提供按钮。

## 搜索会话

- 顶部是专用搜索框（`input[type=search]`、`role="searchbox"`），下方可自行选择 **搜索范围**、**工作区范围**（两者均为圆角主题化自定义下拉），以及区分大小写 / 包含已归档 / 包含子代理三个开关。Enter 或“搜索”提交，Esc 清空并收起结果；任意输入或范围变化都会清除旧结果并让仍在进行的旧请求响应失效。搜索中提供「取消搜索」按钮，卸载面板或切换查询时也会中止在途请求。
- 搜索范围覆盖 `session_search` 的全部 8 种：

  | 范围 | 界面文案 | 搜索内容 |
  |---|---|---|
  | `title` | 仅标题 | `session/title` 标题 |
  | `context` | 助手输出与工具结果 | 助手文本块与 `tool/result` 文本 |
  | `thinking` | 思考过程 | 助手 reasoning 块 |
  | `tool_calls` | 工具调用 | 工具名与参数 |
  | `user_input` | 用户输入 | 用户本人发送的消息 |
  | `context_inject` | 注入的上下文 | 系统、运行时、技能等注入上下文 |
  | `non_user_input` | 其他消息 | 其他会话/插件发来的非用户消息 |
  | `session_log` | 整个会话日志 | 所有事件类型及原始数据（默认，最广） |

- 搜索方式：默认按普通文本（字面子串）搜索；勾选 **正则表达式** 后 `pattern` 按正则解析（请求体 `regex: true`）。`区分大小写`、`包含已归档会话`、`包含子代理会话` 固定发送对应布尔值。
- 选择范围后会显示一行范围说明；工作区范围支持全部工作区与逐个工作区。
- 流式展示：优先调用 `POST /session-utils/api/search/stream`（SSE）。收到 `start`/`session`/`progress` 帧时立即显示「已扫描 N/M 个会话，已找到 K 条匹配」与已返回的会话卡片（标为临时结果、按原始扫描 `index` 排序）；`session` 帧先于预算/切片裁剪，因此卡片与计数以 `done` 帧结果为准，收到 `done` 后替换为最终权威汇总。`error` 帧展示为搜索失败并清除临时结果。旧 Host 没有流式动作时自动回退到一次性 `POST /session-utils/api/search`。
- 结果按会话分组：显示总匹配数、已显示条数、会话数、耗时、扫描预算/截断/未读取提示；每组列出标题、工作区、会话 ID、匹配数以及匹配的事件类型、角色、序号与片段。点击会话标题通过 `ctx.uiWorkspace.openSession` 打开会话。
- UI 每次最多显示前 50 条匹配（`limit: 50`）；`total` 仍统计所有匹配，超出时提示仅显示前 N 条。页面发出的请求带页面令牌（`x-dsh-session-utils`），校验浏览器准入、Origin 与令牌；这是用户在界面里手动执行的只读操作，不经过 Agent 工具审批，也不写会话日志。

## 工具门控与二次确认

面板与输入区的每一项能力都映射到一个插件工具（单一映射表同时驱动客户端能力载荷和 Host 路由校验）：

- **未注册 / 已停用 = 不可用**：Host 的 `GET /session-utils/api/capabilities` 返回每个功能对应的工具及 `available` / `approval` / `reason`；客户端据此隐藏或禁用入口（页签内容区显示不可用说明，行菜单省略不可用项，输入区控件直接不渲染）。设置页里关闭工具、工具因可选 Host 服务缺失而未注册，都会立即反映到 UI。失败时回退为「全部可用」仅用于旧 Host / 离线测试，真实路由仍会拒绝。
- **需要审批 = 二次确认**：当对应工具的审批开关打开时，面板写操作、搜索结果、详情读取、模型目录读取、读取区块（用量 / 子代理 / 最近事件 / 队列 / 等待 / 排序）都会先出现确认条或切换为「确认」态，再次确认后才发送请求；已有的破坏性二次确认（删除工作区、停止并归档、完全权限切换、永久删除、停止并清空队列）同样算作第二次确认。请求携带确认标记（POST `confirm: true`，GET `?confirm=1`）。
- **Host 服务端强制**：所有插件 UI 路由校验镜像工具——未注册或停用返回 409（`code: "tool-unavailable"`），审批开启但未带确认返回 428（`code: "approval-required"`）。覆盖搜索、会话详情、模型目录、用量、全部 `session/action` 动作（取消 / 停止 / 继续 / 结束等待 / 队列 / 移动 / 出组 / 重排 / 权限 / 模型 / 分叉 / 压缩 / 移除 / 导出）、暂停开关、等待取消与转后台、继续触发。工作区与会话列表中的行操作走 DSH 官方 Controller，由客户端能力表门控并保留 DSH 自身权限校验。
- **设置页是控制面**：设置页负责启用/停用工具与切换审批本身（以及通用配置与 provider 注册表），不属于被工具门控的「功能 UI」。
- **输入区控件对应工具**：复制会话 ID → `session_info`；继续 / 接受结果 → `session_acquiesce_and_continue`；打断等待 → `session_jump_wait`；转后台 → `session_background`；暂停开关 → `session_pause`；总用量 → `session_total_usage`。未注册即隐藏控件，开启审批时首次点击进入确认态、再次点击才执行。

### Host UI 接口：`GET /session-utils/api/capabilities`

鉴权同其他只读接口（浏览器准入、Origin 与 `x-dsh-session-utils` 页面令牌）。返回 `{ ok, tools, features }`：`tools[toolName] = { tool, registered, enabled, available, approval, reason? }`，`features[featureId] = { feature, ...同名工具状态 }`。功能 id 包括 `panel.workspaces`、`panel.workspace.*`、`panel.sessions`、`panel.session.*`、`panel.search` 与 `composer.idCopy` / `composer.continue` / `composer.waitCancel` / `composer.waitBackground` / `composer.pause` / `composer.usage`。

### Host UI 接口：`POST /session-utils/api/search`

搜索框的 Host 入口，复用 `session_search` 的只读核心，不是第二套搜索逻辑；有界批次解压、类型前置过滤、预算提前停止与 worker 堆上限对工具和搜索框同时生效。

- 鉴权：先 `GET /session-utils/api/token`（浏览器准入）取页面令牌；POST 必须带 `x-dsh-session-utils`，且 Origin 须为同源/桌面页或省略。禁止来源返回 403。
- 请求 JSON：`pattern`（必填非空文本）、可选 `regex`（默认 false；为 true 时 `pattern` 是正则表达式）、`mode`（8 种枚举之一，默认 `session_log`）、`workspace_id`、`case_sensitive`、`include_archived`、`include_subagents`、`limit`、`max_sessions`、`max_scan`、`concurrency`、`confirm`（工具 `session_search` 开启审批时须为 true）。
- 响应：与 `session_search` 结果相同（`ok`、`pattern`、`mode`、`regex`、`total`、`returned`、`truncated`、`sessions` 等）；空 pattern、非法 mode/JSON、`regex: true` 时的非法正则、未知工作区返回 400 与可读 `error`（默认文本模式下 `([` 等输入按字面处理，不会报非法正则）。该接口不注册给模型，只是 UI 的只读传输层。

### Host UI 接口：`POST /session-utils/api/search/stream`

与 `/api/search` 相同的鉴权、请求体校验与工具门控（`session_search` 停用返回 409 `tool-unavailable`，审批开启而未确认返回 428 `approval-required`，校验失败仍返回 400 JSON），成功后以 `text/event-stream` 分块返回：

- `event: start` —— `{ totalSessions, pattern, mode, regex }`
- `event: session` —— 每个匹配会话：`{ index, sessionId, title?, workspace?, count, matches }`（按完成顺序；临时结果，最终以 `done` 为准）
- `event: progress` —— `{ completedSessions, totalSessions, foundMatches, scanned, unreadable, matchedSessions, elapsedMs }`
- `event: done` —— `{ result }`，`result` 与同参数 `/api/search` 的结果一致，随后连接结束
- `event: error` —— 响应头已发出后的运行期错误（如非法正则）：`{ error }`
- 每 15 秒写一行 `: keep-alive` 注释；客户端断开（`response close` / `request abort`）会中止后台搜索与 worker。

### Host UI 接口：会话管理详情 / 模型目录 / 操作

三个接口都需要浏览器准入与 Origin 检查（令牌来自 `GET /session-utils/api/token`，请求头带 `x-dsh-session-utils`）；缺令牌或错误令牌返回 403，错误方法 405。它们是用户手动操作面板的传输层，不注册给模型，也不弹出 Agent 工具审批。

- `GET /session-utils/api/session/detail?session_id=<id>`：返回会话标题、工作区与目录、归档/置顶/运行/加载/未读/失败状态、来源/父会话/preset、统计、事件类型计数、最近事件摘要、模型状态（provider/model/currentEffort/source/defaultEffort/supported）、权限模式、队列（available/queue/pendingInput）、活动等待、直接子代理、Token 用量（总量与范围）、工作区手动顺序、活动定时任务及能力开关（`fork`、`compactEnabled`、`compactionMounted`、`removeEnabled`、`removeSupported`、`exportEnabled`）。缺 `session_id` 400；未知会话 404。读取不会激活冷会话 Agent：模型选择、权限与预设来自 Session 投影，事件/统计来自日志或 live store。
- `GET /session-utils/api/session/models`：返回 `providers` 与 `models`（provider、providerName、model、name、description），每个模型附带 `reasoningSupported`、`defaultEffort` 与 `efforts`（id/name/description）；按 Provider 目录短暂缓存，单个 Provider 目录读取失败只省略该 Provider 的模型。
- `POST /session-utils/api/session/action`：JSON `{ sessionId, action, ..., confirm? }`；对应工具开启审批时必须带 `confirm: true`，工具未注册/停用时返回 409，未确认返回 428。`action` 支持：
  - `cancel`：`sessionController.cancel`（保留队列）；`stop`：`agent.cancel({ kind: 'user' })` 并等待空闲（最多 30 秒，丢弃排队工作）；`continue` / `acquiesce`：向已加载会话投递继续/接受消息（未加载 409，归档拒绝）。
  - `jump_wait`：结束该会话全部阻塞等待，返回取消数量与等待列表；`queue_update`：`queueAction` 为 `edit`（`itemId` + 非空 `text`）/ `remove` / `steer` / `resume`，对应 `updateQueue` / `resumeQueue`。
  - `move`（`workspaceId`）：仅修改 DSH 0.4 工作区记账归属，失败会回滚旧归属；目录不同且非 environment 的旧 Host 返回 409 并指向 `session_move` 工具。`ungroup`：从所属工作区 detach；`reorder`（`direction`：`up`/`down`/`top`/`bottom`）：调整工作区内手动顺序，原位返回 `changed:false`。
  - `access`（`permission`）：校验枚举后向 live Session 或恢复的 Agent 追加 `sandbox/mode`，同权限返回 `changed:false`；`model`（`provider`/`model`/`reasoning_effort`，`null` 清除显式覆盖）：与 `session_model` 同一套模型目录校验与选择计划，校验目录可用性、写入后回读确认；无变化返回 `changed:false`。
  - `fork`：调用 `sessionController.fork` 创建副本；`export`：把 header + 事件写成 `session-<id>.zip`（可传 `path`/`overwrite`），默认位于所属工作区目录；`compact`：仅当 `session_compact` 已在设置启用且 Host 挂载 `compaction.compactNow` 时执行（运行中拒绝，409）；`remove`：仅当 `session_remove` 已启用、Host 暴露 `deleteSession` 且持久化后端支持删除时执行。
  - 预期校验失败返回 400/404/409 与可读 `error`，成功返回 200 与对应结果；每次操作只作用于显式 `sessionId`。

### Host UI 接口：`GET /session-utils/api/usage`

输入框 Total 用量面板的只读 Host 入口，复用 `session_total_usage` 的 `collectSessionUsageTree()` 聚合核心，用来补齐客户端会话列表/投影中缺失的旧或冷子代理用量。

- 鉴权：与 `GET /session-utils/api/state` 相同，需要浏览器准入与 `x-dsh-session-utils` 页面令牌（令牌同样来自 `GET /session-utils/api/token`）；缺令牌或错误令牌返回 403。
- 请求：`GET /session-utils/api/usage?session_id=<id>`；`session_id` 必填（缺失返回 400）。
- 响应：`{ ok, sessionId, mode, scope, main, subagents: { sessions, recorded, pending, running, tokens }, totals }`；`main` 与 `totals` 的桶定义与 `session_total_usage` 相同；`subagents.sessions` 只统计后代会话，`recorded` 为其中总用量 > 0 的后代数，`pending = sessions - recorded`，`tokens` 为后代总用量。未知或不可读会话返回 404。
- 该接口不注册给模型，只读日志聚合，不修改会话、不审批、不调用模型；面板仅在加载、发现子代理数量变化或重新打开面板时请求，不轮询。

## 兼容与边界

- 面板需要 Client `workspaces` 服务；缺少时不注册面板入口，其余工具与设置页仍可用。
- 归档保存的是合成会话历史；面板本身不提供永久删除按钮。Host 侧提供 `session_remove` 与 `session_remove_archived` 工具用于永久移除（仅当 Host 提供官方删除接口且持久化后端支持时），工作区删除仍只注销注册表。
- 阅读状态服务与 `uiWorkspace` 动作是可选运行依赖：缺失时对应按钮显示不可用或隐藏，不影响其它页签。
- 0.4 的工作区同名/共享主目录由 id 识别；下拉选项的标签带路径便于区分。
