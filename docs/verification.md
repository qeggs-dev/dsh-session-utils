# 安装后验证（@qeggs-dev/dsh-session-utils）

> 安装步骤与「什么时候才需要重启 DSH」见 [install.md](install.md)。

- Host：`workspace_list` 能列出工作区（标题 / 路径 / id）；`session_exists` 能判定 id 是否存在；
  `session_create` 能按参数建出会话（带 `text` 时会开始一轮）；`session_list` 能列出本工作区会话；
  `session_send` + `session_wait` 能拿到回复；`session_fork` 会产生子会话；
  `session_archive` 会让会话从列表消失；`session_move` 能迁移工作区归属（DSH 0.4 保持同一 sessionId 与历史，`rehomed: false`；DSH 0.3 兼容重建时新会话可读、标题不丢）。
- 新版会话管理器适配：`session_pin`（action=pin）后侧栏置顶区出现该会话、`session_list` 里它排在最前且
  `pinned: true`；`session_unarchive` 后已归档会话回到列表原位（不恢复置顶）；
  `workspace_archive_sessions` 只归档该工作区未归档成员，遇到活跃成员整体拒绝；
  `session_archive` 遇到残留活动会报错并列出活动，只有 `stop_activity: true` 才停止并归档。
- **DSH 0.4.1-alpha.1 安装目录约束（升级后待实机验证）**：在 Windows 安装版 desktop profile（Host 配置了 `installationDirectory`）上升级并重启后验证：在管理面板输出安装目录内的临时目录，**不**带确认直接提交时，若 Host 先返回 `workspace/installation-directory`，界面显示风险文案与「仍要添加/取消」；点取消不创建，点「仍要添加」会带 `acceptInstallationDirectory: true` 成功创建（新目录应用标题；已注册目录复用且不改名）。若 `insideInstallationDirectory` 预检命中，则不产生首次失败的创建请求，直接出现同一确认。编辑目录/标题会清除旧确认。另验证旧 Host（当前 0.4.0-rc.1 没有该方法/错误码）行为不变；Host 端当前错误码形状以官方 `WorkspaceCreateError.rpcError.code` / `details.path` 为准，实机上确认一次。升级后也回归 `workspace_update_environment` 工具（它直接走注册表 API，不经过控制器的安装目录校验）。
- 工作区生命周期（用临时目录验证，不拿真实项目试删）：`workspace_create` 后新工作区出现在
  `workspace_list` 最前；`workspace_rename` 后标题更新且允许与其他工作区同名（id 仍唯一）；`workspace_move` 调整顺序；
  `workspace_delete` 只移除注册项，目录与会话日志仍在。
- DSH 0.4.0-alpha.1 工作区环境：升级并重启后（本插件不自行重启），`workspace_list` 的 `path` 来自 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`，`pathOk` 实时反映该主目录是否存在；工作区同名或共享主目录时 `workspace_list` 只标真正记账的 `[你]`，`session_list({ workspace_id })` / `session_info` / `session_exists` 按 `sessionIds` 归属而不是 cwd 误匹配。`session_move` 把会话迁到不同目录的工作区时返回 `rehomed: false`、同一 `sessionId`、不新建或归档日志；`session_import` 未显式指定工作区时把导入会话通过 `workspaceId` 挂到调用者工作区；工作区任务板显式指定工作区时可用默认环境主目录作为板键。
- 管理面板（侧栏 **会话工具**，刷新页面并重新加载插件后可见）：三个页签 **工作区 / 会话 / 搜索会话** 可切换且保持筛选状态。工作区页用临时目录验证：表单添加后出现在最前、行内重命名、删除先显示“只注销、保留目录与日志”的确认且确认后目录仍在；每行左侧拖拽手柄可拖动到另一行前后完成排序，右侧三点菜单展开新建会话/重命名/上移/下移/删除，行内操作全部收进菜单；点击菜单中的“新建会话”会打开属于该工作区的新会话。会话页每行右侧同样只有三点菜单（打开/管理…/置顶/已读未读/重命名/归档），工作区筛选为圆角自绘下拉；工作区菜单新增「归档全部会话」行内确认。点「管理…」打开会话管理弹窗：概览显示统计、Token 用量、子代理与最近事件；运行页可取消/强停（行内确认）/继续/接受结果/结束等待，队列项可编辑（空文本本地拦截）/移除/引导/恢复；配置页可切换推理强度并确认完全权限升级，模型目录来自 Host；整理页可移动到工作区、移出工作区、调整工作区手动顺序（上移/下移/置顶/置底）、分叉并打开副本、导出 zip；默认关闭时显示 session_compact / session_remove 说明而不显示操作按钮，启用后分别可压缩与二次确认永久删除；弹窗可用关闭按钮、遮罩与 Esc 关闭，窄屏与主题 token 正常。搜索页的范围与工作区选择也是圆角自绘下拉；菜单与下拉点击外部或 Esc 关闭，亮/暗主题下使用主题菜单材质。会话页选择临时工作区可只看到它的会话：可按标题/ID 与工作区筛选，分页每次 30 条；重命名、置顶/取消置顶、标为未读/已读与 Host 状态一致；归档后默认隐藏，勾选“包含已归档会话”可见已归档徽章且打开按钮禁用，取消归档恢复操作；对活跃会话归档时出现“停止并归档 / 取消”确认。搜索页的范围下拉必须列出 8 种范围并随选择切换说明；选 `title` 搜合成会话唯一关键字能命中并显示分组与匹配片段，改为 `user_input` 搜同一关键字为 0 条；工作区范围、区分大小写、包含已归档、包含子代理均可组合；空输入、非法正则、无匹配给出对应提示，Esc 清空并收起结果；旧查询的迟到响应不得覆盖新输入。页面不得出现 `[data-slot-error]`；切到深色外观与浅色外观各检查一次，页头品牌块、页签选中态、卡片、输入、主按钮、结果卡与状态徽章文字均清晰、无透明穿底，桌面宽度下 `.su-console` 无横向溢出。
- 已读/未读：`session_mark`（action=unread）后 `session_list` / `session_info` 该会话 `unread: true`，
  侧栏行出现未读标记；再 action=read 后消失；`failed` 只在该未读完成 turn 失败时为 true。
- 行状态：有挂起审批的会话 `session_list` 带 `pendingInteraction: "approval"`；有活动定时任务固定投递
  到该会话时带 `schedules` 与 `nextRunAt`；`session_create({ reuse_blank: true })` 复用可用的空白会话，
  结果 `reused: true`，默认仍新建。
- `local:self`：`session_info({ session_id: "local:self" })` 返回 `sessionId` 等于当前调用者、`self: true`；
  `session_mark({ session_id: "local:self", action: "unread" })` 改的是当前会话的提醒；`session_send` 用别名发给
  自己同样不审批；`session_create({ parent_session_id: "local:self", text: "..." })` 的 `parentSessionId` 是当前会话。
- 子代理可读 ID：对发起者的树调用 `session_info({ session_id: "agent-1" })` / `"agent-1/worker"` 分别返回对应
  子代理 / 孙代理的 `sessionId`；`session_subagent_list` 的 `name`、`path` 可直接作为地址；
  `session_send` 也可用可读名发给子代理。根可读名 `lead` 指向树根；不存在的斜杠路径报错。
- 相对引用（由子代理发起）：`session_info({ session_id: "local:parent" })` 返回直接父会话；
  `session_info({ session_id: "local:parent/agent-2" })`（可读名）与 `"local:parent/<同级 Session id>"` 返回同级；
  孙代理用 `local:parent/<同一父级下的名字>` 找到同父兄弟。顶层调用 `session_info({ session_id: "local:parent" })`
  报错含 `top-level Session` 与 `has no parent`；`local:parent/` 空后缀报错。
- 概念 skill 与 docs：DSH skill 目录出现 `session-utils-sessions` / `session-utils-references` /
  `session-utils-subagents` / `session-utils-approvals`，用 `skill` 可按名读到正文；
  `session_utils_docs({ description: "..." })` 返回 `initialPrompt` 与只含路由字段的 `skills` 索引
  （`sessionId` 不适用；结果带 `purpose`）。`sessionUtils.operations()` 含 `session_utils_docs`。
- 提权：完全权限的会话直接写；把某个会话切到 workspace-write / read-only 后，四种写工具
  每次都会先弹一次审批（`approval=never` 时自动拒绝并报「未获批准」）。
- 会话搜索回归：`session_search` 对拼接 zstd 日志的每种 `mode` 结果与「逐事件 `collectChunks` + `findAll`」逐条一致；被单行拆到不同 zstd 帧/批次的 JSONL 仍能解析；达到 `max_scan`/会话预算后不会解码后面的损坏帧；大日志在受限 worker 堆（如 64 MB）下返回全部会话结果。
- 正则开关回归：`session_search` 默认按字面文本匹配（`.`、`*`、`(` 等按字面处理，`([` 不报错），返回 `regex: false`；传 `regex: true` 恢复正则语义（非法正则报错），返回 `regex: true`；`case_sensitive` 在两种模式下都生效；字面模式启用原始行预过滤后结果与完整解析逐条一致（含转义字符、短语与跨字段匹配的回退），且预过滤确实跳过了不相关行的 `JSON.parse`。管理面板搜索页「正则表达式」开关默认未勾选，默认请求体带 `regex: false`，勾选后才发送 `regex: true`；UI 搜索接口默认文本模式 200、`regex: true` 时非法正则 400。
- UI 与工具一致：在设置 → 会话工具 → 工具列表里停用某个工具（如 `session_search`、`session_pin`、`session_archive`、`session_model`）后，面板对应入口 / 输入区控件隐藏或禁用并显示「工具 X 未注册或已停用」；直接请求对应 UI 路由返回 409 `tool-unavailable`。打开某工具审批（如 `session_search`、`session_cancel`、`session_info`、`session_pause`）后，第一次点击 / 提交只进入确认态（或出现确认条），再次确认才执行并携带 `confirm`；未确认直接请求 GET 路由或 POST 体不带 `confirm: true` 返回 428 `approval-required`。`GET /session-utils/api/capabilities` 返回的 `features` 与工具注册/审批状态一致；输入区控件（暂停、继续、打断等待、转后台、用量、复制 ID）在对应工具停用时消失，开启审批时首次点击显示「确认」。
- ToolView：**刷新页面**后工具调用不再显示通用的「工具调用」行，而是各自的中英双语标题与本次调用的操作描述（`description`）。例如用目的「查找发布计划相关讨论」调用 `session_search({ pattern: "needle", mode: "context", description: "查找发布计划相关讨论" })`，折叠行应显示 `搜索会话 · 查找发布计划相关讨论`，不出现 `needle`、正则、模式或目标 id；调用 `session_model` / `session_compact` 后也只显示目的，不出现等级变化或压缩计数。
  点击行可展开格式化输入/输出，原始参数值、消息正文、结果字段只在该处可见；执行中/失败时状态与颜色正确，失败行保留目的描述（错误色）而不是把首条错误当摘要，展开输出仍含完整错误；缺少描述的调用显示「未提供操作描述」。`session_search` 也使用本插件视图；控制台没有 `already has an entry` 等 slot 冲突错误。
- Client：**刷新页面**后，`conversation.input.left` 的 occupants 里应出现 `session-utils-id-copy`；
  点击它应把当前 Session ID 写入剪贴板并显示「已复制」（悬停可见完整 id）。
- 事件驱动工具栏：打开 DevTools 的 Network 后，当前会话只建立一条 `/session-utils/api/events?session=...` 长连接，**没有**每 1.2 秒重复的 `pause/state` / `wait/state` 请求；暂停/恢复、工具执行/结束与等待出现/取消都会在界面上随 SSE `state` 事件即时更新；切换或关闭会话后旧连接被关闭（无残留心跳）。
- 模型设置：`session_reasoning_effort` 已不再出现在工具列表，改由 `session_model` 承担。`session_model({ session_id: "local:self" })` 只读返回当前 `provider` / `model`、`currentEffort`、来源及完整 `supported` 列表且不写日志、不审批；传模型枚举内的另一个 `reasoning_effort` 后返回 `changed: true`，再次读取为新值；传非法值或不可用模型报错且不改状态；传 `reasoning_effort: null` 可清除显式覆盖并回到模型默认。对一次性测试会话切换 provider/model 时，未显式给 effort 应回到新模型默认；其它会话/子代理/冷会话同样可设置，且不改变全局默认。展开后的输入/输出保持 JSON 内容。
- 模型设置 ToolView：无论读取还是设置、运行中还是已结算，折叠摘要都只显示本次调用的 `description`（目的描述）；不得把目标会话、provider/model、`high → max` 或「默认」等内容拼进摘要。展开输入/输出仍能查看这些值。
- 上下文压缩：`session_compact` 位于设置页「归档」分组，默认 `enabled:false`、未注册给模型；显式启用后才会注册，且只有当前 Host 上下文能访问 `compaction` 服务时才可执行（DSH 0.4 中 compaction 属于 agent preset 作用域，Host 级插件可能报 compaction service is not mounted）。对一个有足够历史的一次性空闲测试会话调用 `session_compact({ session_id })`，应返回 `compacted: true` 与 `compactionId`、起止/summary 序号、`shadowedCount`/`shadowedTokenCount`，且目标日志新增 `compaction/*` 与摘要消息；历史不足时返回 `compacted: false`。运行中的非自己目标先等待空闲再开始，自己活跃 turn 中调用被拒绝；忙碌/取消等失败给出可读错误。在卸载 `compaction` 的部署里该工具不出现。ToolView 折叠摘要只显示调用时的 `description`，不显示 `压缩 N 条 · ~T tokens`、「无需压缩」、序号或其他结果内容；这些内容只在展开输出中查看。

- 永久删除（使用**合成会话**验证，绝不拿真实会话试删）：先核对默认状态——`session_remove` / `session_remove_archived` 默认不在模型工具列表中，设置页显示 `enabled: false`、`approval: true`，本地 provider 能力不含 `remove` 且禁用时调用 `remove` 会被拒绝；在设置页临时启用后，二者才会注册（provider 恢复 `remove` 能力），测完可再关闭。启用后先 `session_exists` 确认目标存在并记下其日志位置；`session_remove` 在非完全权限下弹出写明不可撤销/级联范围的审批，通过后返回 root 在首位的 `deletedSessionIds`；之后 `session_exists` 为 `false`、`session_list` 不再出现、`session_info` 不可读、工作区/归档/置顶引用消失，JSONL 日志目录已移除，派生搜索不再命中。删除带子代理/ side 后代的合成根会一并清理；普通 fork 保留；父会话仍存在的子代理单独删除会报原因为 `parent Session still exists`；错误 Host/后端返回明确 unsupported。`session_remove_archived` 默认 `dry_run: true` 不删且不审批，传 `dry_run: false` 才在单次审批后逐个删除，部分失败时结果 `ok: false` 并带 `failed`。
- 新数据与队列工具：`session_history` 对合成会话返回完整消息页、`cursor`、`hasMore`，传入 `before_seq`/`max_messages` 可继续翻页，子代理地址返回 `addressKind: "subagent"`；`session_state` / `session_queue` 对活会话返回 `queue` 与 `pendingInput`，对冷会话 `available: false`；`session_queue_update` 的 edit/remove/steer/resume 分别调用 Host 对应接口且审批卡不泄漏替换正文；`session_projections` 支持 key 过滤/迁移提示/不存在；`session_command_list` 返回该会话可用命令，`session_command_run` 执行成功/失败/未知命令符合 Host 结果；`session_attachment` 从包含图片事件的合成会话导出正确字节到文件且不把 base64 放进结果，重复写需 `overwrite: true`。
- 工作区环境与排序：`workspace_resolve` 对共享目录返回全部工作区、对会话返回归属且跨工作区需授权；`workspace_info` 显示环境资源/目录可用性/归档置顶计数；`workspace_check_resources` 正确区分存在与缺失目录；`workspace_update_environment` 用合成目录替换后 `workspace_list.path` 变化、既有会话日志不变；`workspace_initialize_default` 在无 `workspaceController` 时明确报错，有服务时返回初始化结果。`session_reorder` 只调整工作区内顺序且次序未变不审批；`session_ungroup` 只移除归属、重复调用为 no-op 且拒绝自己；设置 → 会话工具 → 工具列表 按 8 个分组展示（会话查询 / 会话管理 / 工作区 / 工作区任务板 / 文档 / 审批 / 归档 / 永久删除（高危）），其中「文档」组仅含 `session_utils_docs` 与 `session_utils_tools`，「归档」组仅含默认关闭的 `session_compact`；`session_compact` 未启用时在 `session_utils_tools` 中为 inactive；`session_utils_tools({ description })` 无需审批，返回 60 个工具（含 `active:false` 的未注册项如默认关闭的 `session_remove*` 与缺失可选服务的 `unavailable` 项），自身 `active:true`、`approval:false`，支持 `group`/`status` 过滤与 `include_schemas`（默认折叠、可全部展开/收起）：组头计数为 `启用 x/y · 审批 x/y`；切换组启用开关只发一次 `/session-utils/api/tools` 并把整组设为开/关（组内部分启用时点击转全开，全开时点击转全关）；切换组审批开关更新整组待保存状态，点击「保存」一次 `/session-utils/api/approval` 持久化整组；单独行的启用/审批、启用后模型工具出现/消失均仍正常。
- 输入框 Token 总用量（合并自 `@local/dsh-usage-total`）：确认旧 `dsh-usage-total` 不再出现在 profile 的激活 bundle 列表，页面输入框下方只出现一个 `data-composer-stat="session-utils-usage-total"` 读数（不再有旧的 `usage-total` 条目）。在 设置 → 通用设置 → 性能与用量 选择 **详细** 时，有子代理的会话显示「总计 …」读数；点击后展开主会话 / 子代理（含运行中个数）/ 合计三行，数字与分析器的 `tokenUsage` 投影一致；客户端拿不到旧子代理用量时，面板自动请求 `GET /session-utils/api/usage?session_id=...` 并由 Host 聚合补齐，不再把 9 个实际有用的子代理显示为 0 / 9 个尚无用量记录（本地复现会话的 Host 子代理合计约 5,248 万 Token，页面合计应与 `session_total_usage` 一致）；在 `compact` 模式下读数与面板消失；切回 `detailed` 即时恢复且无需刷新；浅色/深色下菜单材质与主题 token 正常。单元测试覆盖 Host 用法接口的鉴权/缺参/未知会话/统计字段、`local` 提供方完整能力清单与晚挂载同步、客户端归一化/合并及面板拉取刷新；真实页面刷新验证需在重载或重启 DSH 后执行。

- 永久删除实测注意：先验证冷合成会话可成功 `session_remove` 并清除日志/搜索；若用 `session_create` 刚创建的合成会话，DSH 0.4.0-rc.1 仍持有该 live Agent 写句柄，`deleteSession` 会报 `SessionAlreadyOwnedError`。工具应返回明确说明同进程 live 占用并提示重启 DSH 后再删的错误；不要把它误报成另一个 DSH 进程。重启 DSH 后这些会话变冷，才能完成删除。

- 远端提供方 `ssh-dshcli`：安装并启用 dsh-ssh 后，设置 → 会话工具 → 提供方出现 `ssh-dshcli` 卡片且点击进入详情页；未安装 dsh-ssh 时显示不可用说明且不注册命名空间。详情页选择 dsh-ssh 目标（例如指向装有 DSH CLI / Docker 容器的测试机）、填写远端命令前缀与 DSH 主目录后保存，测试连接返回远端 DSH 版本与会话数；远端会话区列出会话。用 `session_list({ namespace: "ssh-dshcli" })` 能列出远端会话，`session_info` / `session_history` / `session_exists` 读取远端会话，`session_send` + `session_wait` 能拿到远端回复；写发送仍走 `session_send` 的审批路径。第三方提供方的移除入口只在详情页。

- 流式搜索工具：在合成会话上调用 `session_search_stream_start({ pattern, mode, description })` 立即得到 `searchId`；循环调用 `session_search_stream_next({ searchId, batch_size, wait_ms, description })`，每批最多返回 `batch_size` 个匹配会话、每项带原始 `index` 与完整 `matches`；无结果可返回时 `wait_ms` 到期返回 `timedOut:true` 与 `progress`；最终 `done:true` 那次的 `total`/`scanned`/`unreadable`/`capped`/`stoppedEarly` 与同条件 `session_search`（全量切片）一致，随后同一 `searchId` 的 next/cancel 报未知或过期。用另一个会话调用 next/cancel 必须被拒绝。`session_search_stream_cancel` 后等待中的 next 返回 `cancelled:true`；同一会话第 5 个并发任务与第 17 个全局任务报并发上限。
- 流式事件流与 SSE：通过 `sessionUtils.searchStream()` 迭代应看到 `start` → `session`/`progress` → `done`，`done.result` 与同步结果一致；预先 abort 的 signal 不产出帧也不抛错，中途 abort 或提前 break 会尽快结束并取消后台扫描。用页面令牌请求 `POST /session-utils/api/search/stream` 应返回 `text/event-stream`，帧序列以 `start` 开头、以 `done` 结尾且结果与同参数 `/api/search` 一致；非法正则等运行期错误写 `event: error`；停用 `session_search` 返回 409，开启审批未确认返回 428；断开连接后不再写帧且服务端结束扫描。
- UI 流式搜索：在搜索页提交查询后，结果区先显示「搜索中…」与「已扫描 N/M 个会话，已找到 K 条匹配」，每收到一个会话即出现临时结果卡片（按原始顺序排列）；点击「取消搜索」、修改查询或离开页面会中止请求且旧帧不再上屏；收到 `done` 后临时卡片替换为最终汇总。流式动作不可用时仍回退到一次性搜索。
- 搜索查询索引：对一份合成的冷 zstd 日志（内容足以超过 Host 的索引阈值）执行字面 `session_search`，应返回与无索引扫描相同的结果；稍候 profile 的 `search-index/` 下出现对应 `.sui` 索引文件（带校验和），再次搜索同一日志结果不变且索引文件不被重写。把日志截短/重写后搜索应检测失效并重建；向索引文件写入垃圾字节时搜索仍成功（回退原扫描）。对无换行结尾的日志追加剩余 JSONL 与后续事件后，结果应与原始扫描一致；索引测试可通过 `node --test --test-isolation=none tests/search-index.test.mjs` 单独验证。
