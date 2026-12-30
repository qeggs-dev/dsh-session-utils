# 已知边界（@qeggs-dev/dsh-session-utils）

- 读的是**已提交**日志：`session_wait` 返回的是本轮的助手消息，不含未提交的流式增量。
- `session_move` 在 DSH 0.4 中只改工作区归属，不因目录不同而更换 id；只有兼容 DSH 0.3 的跨目录重建分支才会换 id（旧版 header.cwd 约束）。
- `session_model` 只改 DSH 的持久模型选择（provider / model / 显式 reasoning effort），不改全局默认、已准备好的当前步骤，也不能设置 temperature/maxTokens 等非会话字段；切换路由会改用新模型默认等级，显式 `null` 可清除旧覆盖。
- `session_compact` 已归入「归档」分组并默认关闭、不注册；在设置页显式启用后才注册。执行依赖当前 Host 上下文里可用的可选 `compaction` 服务且目标必须空闲（DSH 0.4 中 compaction 属于 agent preset 作用域，Host 级插件可能看不到；非自己的运行中目标会先等完成，自己在活跃 turn 中会被拒绝）；服务缺失时返回可读错误。它是模型摘要，不是本地截断，成功与否以 DSH 压缩事件/结果为准，调用方上下文不会在本轮立即变短。
- `session_archive` 归档后，目标会话的排队消息不会被执行（其 turn 以 `blocked` 结束）。
- 工作区边界是进程级配置，不按会话记忆。
- 新版会话管理器里仍属浏览器本地的状态不由 Host 工具代管：手动拖拽排序、分组/平铺与归档筛选、
  “最近更新/手动排序”视图模式与快捷键。`session_list` 对齐的是默认“最近更新”顺序
  （置顶先行，再按最后活跃时间）；Host 持久的置顶列表、归档集合、工作区归属与工作区顺序由
  `session_pin` / `session_archive` / `session_unarchive` / `workspace_archive_sessions` /
  `workspace_create` / `workspace_rename` / `workspace_delete` / `workspace_move` 与
  `session_list` / `session_info` 覆盖。
- 已读/未读提醒保存在 Host `sessionStatus` 的内存记录中（所有客户端共享），**Host 重启后重置为已读**；
  `session_mark` 的 `read` 把已读位置推进到 `through_turn`（Host 会限制到已知 `completedTurn`），
  只影响提醒状态，不改会话历史。`session_list` / `session_info` 的 `unread` / `failed` 来自同一记录；
  历史里早于本 Host 的记录读为已读。
- `pendingInteraction` 是只读证据：`approval` 来自网关挂起的 `approval/request` 帧，
  `plan-review` / `question` 来自在线会话的 `userQuestions` 投影（挂起的 `user-questions/request` 帧作兜底）。
  仅客户端插件自行注册、未落到上述来源的交互不会显示；冷会话没有挂起的实时交互。
- `schedules` 来自可选的 Host `schedule` 服务的 `catalog()`：只列 `status: active` 且固定投递到该会话
  的任务（`target.kind === 'new'` 不列）；读取不会激活会话或任务；没有安装 schedule 服务时为空数组。
  `nextRunAt` 取 `scheduledAt` 与 `deliveryFloorEndsAt` 的较晚者（与网页端时钟一致）。
- `session_create` 的空白会话复用需要显式 `reuse_blank: true`，只对已注册工作区按管理器规则选
  “列表首个满足条件的空白会话”（未归档、属于该工作区、cwd 等于工作区默认环境主目录、preset 兼容）；默认仍然总是新建。
  Host 若判定不可复用会新建并返回另一个 id，结果 `reused: false`。
- DSH 0.4.1-alpha.1 的安装目录约束（`installationDirectory` 仅 Windows 安装版 desktop profile 配置）：Workspace Controller 的 `workspace/create` 拒绝位于安装目录内且尚未注册的目录，错误形状为 `WorkspaceCreateError`，其中 `rpcError.code === 'workspace/installation-directory'`、`rpcError.details.path` 为目录路径；`workspace/updateEnvironment` 对新增的安装目录内目录同样拒绝。Session Utils 管理面板在 `createPanelActions` 中 feature-detect `typeof workspaces.insideInstallationDirectory === 'function'` 做创建前预检（已注册路径跳过，失败静默回退），并在 `WorkspacesView` 捕获拒绝后展示风险确认；只有用户确认后才携带 `acceptInstallationDirectory: true` 重试，确认前不重试、不创建。旧 Host 缺少新方法时保持 `{ path }` 原请求，完全回退现有流程。Session Utils 没有 `workspaces.updateEnvironment` 调用点；Host 工具 `workspace_create` / `workspace_update_environment` 仍直接调用 `workspaceRegistry`（不经过控制器命令层的安装目录校验，也没有该确认参数）。
- 工作区生命周期工具只操作注册表：`workspace_delete` 保留目录、会话日志与历史（会话变为无工作区归属，
  重新创建会得到新的工作区 id）；`workspace_rename` 要求标题非空白，但 DSH 0.4 允许与其他工作区同名（按 id 精确寻址；同名或共享主目录时按名称/路径解析取注册表顺序第一个）；`workspace_move` 调整的是
  持久工作区顺序（DOM insertBefore 语义），不会改变管理器里浏览器本地的临时视图状态。
- 置顶是注册表全局的（最近置顶在前）。归档会在同一次持久写入里移除置顶；取消归档与取消置顶都不会恢复置顶。
- `workspace_archive_sessions` 对应管理器的“归档所有会话”，**从不停止工作**：任一成员活跃就整体拒绝。
  要停止活动并归档，先对单个会话用 `session_archive` 的 `stop_activity: true`。
  调用方自身跑工具时也是活跃回合，因此通常无法用它归档“自己所在的工作区”；错误会明确指出这一点。
- `session_archive` 默认不再在 `WorkspaceActiveSessionError` 后自动停止活动（旧版本的行为）；只列出活跃项并报错。
  `stop_activity: true` 才会停止进行中的回合、子代理、后台任务与定时提醒，审批卡会写明这一点。
- `session_pin` / `session_unarchive` / `workspace_archive_sessions` 依赖 DSH 0.3+ 的 `workspaceRegistry`
  置顶与取消归档接口；在旧 Host 上调用会得到明确的 unsupported 错误。
- `session_search` 的并行 worker 池用 SharedArrayBuffer 停止标志协作取消，**绝不调用 `worker.terminate()`**：
  Electron / Node 24 在 worker 构造 zstd 解压上下文期间被 terminate 会触发原生断言
  `init_done_ && "close before init"`（Host 进程 exit 134）。worker 在读帧、切块与任务之间检查停止标志并自然退出；
  `findAll` 也按剩余匹配预算截断，避免 `pattern: "."` 这类通配正则在大文本上生成海量匹配对象。
- `session_search` 的日志扫描按有界批次解压拼接的 zstd 帧（每次最多 512 KB 压缩字节 / 2048 帧），逐批解析、匹配后释放，不把整份日志解压成大字符串或事件/文本块数组；达到匹配预算后不再读取后续帧。每个 worker 设置 `maxOldGenerationSizeMb: 128` 的堆上限，worker 失败时其未完成会话回到主线程的同一流式扫描器，避免整份日志回退到 Host 主堆导致 OOM。内存上界仍包含每个并发 worker 当前持有的压缩日志字节与本批次解码结果，因此默认并发限制为 8（可手动调高），不是按整份解压后体积增长。
- `session_search` 默认按字面普通文本搜索，只有 `regex: true` 才把输入当正则表达式解析（非法正则仅在该模式下报错）；两种模式共享同一套全局匹配、`snippet` 与预算逻辑。字面模式的原始行预过滤是保守优化：文本含控制字符、双引号或反斜杠时不做（JSON 转义后原文不在行内）；`tool_calls` / `session_log` 含空白时不做；`session_log` 含 `{` / `}` 时不做；`session/title` 行始终解析。不满足条件自动回退逐行解析，不改变匹配结果。
- 搜索查询索引（`search-index.js` / `search-index-worker.js`）：索引旁路缓存在 `<profile>/search-index/`，不复制原始日志内容；Host 默认只索引 256 KB–256 MB 的冷磁盘日志，缓存默认上限 256 MB（按最旧 mtime 淘汰），单块 Bloom 上限为 32 KB trigram / 16 KB bigram，超出按候选字节比例回退原扫描。current live 会话、未定位到磁盘日志的会话与远端 `ssh-dshcli` 不使用该本地索引。索引头部预读 + 探针 SHA-256 + 尾部校验和保护读取；任何读/写/校验/解析错误、索引目录不可写或候选区间超过已覆盖字节 65% 都回退原始流式扫描，不改变结果或预算语义。后台构建是单 worker 队列（已 `unref`，资源上限 128 MB），只会为字面搜索上报的缺失/失效/损坏冷日志建索引；`regex: true` 不触发构建。
- 专属管理面板需要 Client `workspaces` 服务；缺少时不注册入口，工具与设置页不受影响。会话已读/未读按钮依赖可选的 `uiSession:sessionStatus` 服务，缺失时给出不可用提示；归档、置顶与打开依赖 `uiWorkspace`，对应操作在缺失时失败并显示原因。会话管理弹窗在详情或操作接口不可用时显示可读错误；冷会话不会因打开弹窗而被激活（只读投影/日志），但执行模型、权限、继续或压缩等写操作会按需恢复目标 Agent。面板的永久删除与压缩入口严格跟随设置开关：`session_remove` / `session_compact` 默认关闭时只显示说明不显示按钮；完全权限切换必须行内二次确认；移动仅改工作区记账，旧 Host 的跨目录迁移请用 `session_move`。
- UI 与工具一致：管理面板与输入区每个功能映射到一个工具（`UI_FEATURES` 单一表），`GET /session-utils/api/capabilities` 暴露实时 `available` / `approval`。工具未注册或已停用时，客户端隐藏/禁用入口并说明原因，所有插件 UI 路由服务端返回 409（`tool-unavailable`）；工具开启审批时，UI 先二次确认（POST `confirm: true` / GET `?confirm=1`），未带确认的路由返回 428（`approval-required`）。已有破坏性二次确认（删除工作区、停止并归档、完全权限切换、永久删除、停止并清空队列）视为满足确认。设置页是工具开关本身的控制面，不属于工具门控的功能 UI。走 DSH 官方 Controller 的行操作（工作区创建/重命名/删除/排序、会话置顶/标记/重命名/归档、新建会话）由客户端能力表门控，DSH 自身权限模型仍是权威。
- 管理面板的 UI 搜索接口 `POST /session-utils/api/search` 只读、需页面令牌与浏览器准入，不经过 Agent 工具审批；它与 `session_search` 一样扫描最近活跃的会话（默认 50 个，扫描预算由设置决定），因此不会自动穷举所有历史。面板每次只显示前 50 条匹配，`total` 不受显示条数影响。流式路由 `POST /session-utils/api/search/stream` 复用同一套鉴权、请求校验与 `session_search` 工具门控；SSE 分块写出 `start`/`session`/`progress`/`done`/`error`，`session` 帧是裁剪前临时结果，客户端以 `done` 结果为准；连接关闭或请求中止会 abort 搜索与 worker，并清理 15 秒心跳定时器。分块响应依赖 Host 的 HTTP 响应支持流式写出（与既有 `/api/events` 相同路径）；若中间层整体缓冲则退化为连接结束时一次性到达，但结果与语义不变。
- 流式搜索工具 `session_search_stream_start` / `next` / `cancel` 只读会话数据，但 start 会在 Host 内存创建任务：`searchId` 为随机 UUID，仅创建它的调用者会话可读写；任务空闲 5 分钟自动清理并中止扫描；全局最多 16 个、每会话最多 4 个并发任务；`next` 串行执行，返回最多 `batch_size` 个匹配会话（完成顺序，带原始 `index`）并等待最多 `wait_ms`；`done: true` 时给出权威汇总并使 `searchId` 失效；`cancel` 或插件释放会 abort worker/live 扫描并清空缓冲；正在等待的 `next` 在取消时返回 `cancelled: true`。流式与同步工具共用同一扫描核心，`session_search` 的筛选/预算/索引回退语义不变；流式没有 `limit` 切片，每会话匹配仍受预算与全局 20000 条收集上限约束。live 会话扫描每 256 个 chunk 让出一次事件循环并检查 abort，避免阻塞 SSE/工具调度；首次无索引冷日志仍先走原始扫描并后台建索引。

- 永久删除：`session_remove` / `session_remove_archived` 仅在 Host 暴露 `workspaceRegistry.deleteSession` 时注册，并且实际删除要求当前会话持久化后端 `capabilities().delete === true`（本机 profile 的 JSONL 后端支持；SQLite 后端不支持时会明确报错且不删数据）。`deleteSession` 会停止活跃工作并永久移除存储历史；只级联 `origin` 为 `subagent` / `side` 的后代，普通 fork 保留；父会话仍存在的子代理不能单独删除。删除根后其归档、置顶和工作区记账会被清除；失败时可能已有部分成员被删，错误与批量结果的 `failed` 会列出剩余或失败会话，不能当作原子事务。进程退出打断的删除不恢复，数据库/搜索索引等派生数据由 Host 的索引对账清理。
- `session_remove_archived` 默认 `dry_run: true` 只预览；真正删除必须显式传 `dry_run: false` 且指定 `workspace_id` 或 `all_workspaces: true`（两者互斥）。候选来自 Host 归档集合；按工作区范围时只取该工作区记账中的归档成员，`all_workspaces` 才覆盖全局（含未分组与孤儿归档）。批量删除逐个根执行，不是原子操作；若级联成员同时是候选，会在结果中去重。
- `session_history` 走 Host `sessionController.events` 的消息对齐分页；游标/事件结构由 Host 决定。只读已提交日志，不包含流式中间态；子代理地址要求可确定直接父会话，父链缺失时会报错。`before_seq` 是排他上界，`through_seq` 是包含切点；`min_messages` / `min_turns` 必须同时提供，且 `min_messages ≤ max_messages`。
- `session_state` / `session_queue` 是被动快照：不等待、不恢复冷会话；没有活 Agent 时 `queue` 为 `null`（`session_queue` 用 `available: false` 表示），`pendingInput` 是采样时挂起请求的类型。`session_queue_update` 依赖 Host 的 `updateQueue` / `resumeQueue`：`edit` 只接受纯文本非空替换，`remove` / `steer` 需要队列项 id，`resume` 不插入新消息；Host 对 subagent/continuable 队列有自身限制，拒绝时按 Host 错误返回。
- `session_projections` 返回 Host 注册投影；迁移未完成时是 `migration-required` 缓存提示（无 `asOfSeq`），会话不存在时 `kind: "none"`。返回值由各投影提供方决定，不保证包含任意插件私有字段。
- `session_command_list` / `session_command_run` 依赖可选 Host `commands` 服务；服务缺失时明确报错。命令是面向人类 UI 的处理器，可能带输入提示、附件要求或修改会话状态；执行前会检查目标 Agent 是否存在该命令并请求审批，`run` 不把命令文本作为模型消息发送。冷普通会话会被解析/恢复以取得精确 Agent；无法解析的冷子代理可能失败。
- `session_attachment` 只导出事件数据中 `type: "image"` 的图片附件到文件，不把 base64 返回给模型；按事件 `seq` 与 `index` 选取，第一项为 0。工具需要 Host `sessionController.attachment`，写文件默认审批，已有文件必须 `overwrite: true`。非图片文件附件不在该工具范围内；无法读取事件日志或不存在的索引会报错。
- `workspace_resolve` 的目录查询按 Host `findByMainDirectory` 返回全部匹配（DSH 0.4 允许多个工作区共享同名/共享目录），不创建、不改名；会话查询遵守默认工作区边界，跨工作区需显式 `workspace_id`。`workspace_info` 的资源可用性是本次调用时实时检查的结果。`workspace_check_resources` 只描述调用瞬间，Host 不监视目录。
- `workspace_update_environment` 只替换默认环境的目录资源，不改写任何会话日志或归属；跟随该环境的会话从下一回合开始使用新目录。列表为空、重复目录或新条目不是现有目录时拒绝；已存储但暂时缺失的旧目录可以保留。`workspace_initialize_default` 依赖可选 `workspaceController.initializeDefault`，目录策略由 Host 配置和资格决定；不创建会话或消息。
- `session_reorder` 只改工作区手动 `sessionIds` 顺序（`Workspace.insertSessionBefore`），不会改变浏览器本地拖拽状态、全局“最近更新”视图排序、归档/置顶或工作区归属；不在任何工作区记账中的会话需先用 `session_move` 挂靠。`session_ungroup` 只 detach 归属，保留会话/日志/归档/置顶，不能操作调用者自身或子代理。
- 远端提供方 `ssh-dshcli` 依赖 dsh-ssh 的 `dshSsh` 服务（鉴权、主机密钥固定与 SSH 传输由 dsh-ssh 负责），dsh-ssh 未加载时不注册；远端需要通过 SSH 可执行 `node`（Node 24+）与 `dsh`，且 `dsh --profile headless --json` 可用；远端运行状态只保存在当前 DSH 进程，`callback` 不支持，未实现的操作按 provider 规则报错。
- 设置页按工具的两个开关（启用 / 审批）对 66 个工具入口生效（`session_utils_tools` 为只读、默认启用、默认无需审批；文档类工具统一归入「文档」分组）（`session_remove` 系列在旧 Host 不注册；`session_compact` 定义始终存在但默认关闭（归档）；`session_cancel_*` 在对应可选服务缺失时不注册；命令工具运行时要求 `commands` 服务）。`session_remove` / `session_remove_archived` 与归档的 `session_compact` 默认不注册（设置页「启用」为关），其余工具默认注册；本地 provider 在禁用时不广告也不执行 `remove` / `compact`，必须由用户在设置页显式启用；本地 provider 的能力随实际注册工具同步：可选服务缺失时不暴露 `cancelSleep` / `cancelWait`（晚挂载后按 `PROVIDER_OPERATIONS` 顺序恢复）；读/写审批默认按分类设置，是否调整审批由用户自行决定。
- `session_utils_tools` 只读、默认启用、默认无需审批（`approval:false`）；列表包含被设置关闭而 `inactive` 的工具（包括归档组默认关闭的 `session_compact`），以及因可选 Host 服务/接口缺失而 `unavailable` 的工具（如无 `deleteSession` 时的 `session_remove*`、无 `sleepControl`/`waitControl` 时的 `session_cancel_*`），并给出未激活原因；`include_schemas:true` 才返回大型 schema。
- 输入框 Token 总用量先用客户端已经收到的投影/会话列表行即时渲染，再用只读 `GET /session-utils/api/usage` 的 Host 权威聚合补齐旧/冷子代理（同一会话树与桶定义复用 `session_total_usage` 核心）；接口要求页面令牌与浏览器准入，只按请求的 `session_id` 读取日志，不写会话/配置、不审批、不调用模型。`mode: external` 的外部子代理不计入；只有可读但没有任何 token 用量的子代理（含读取失败的后代）才计入「尚无用量记录」，未读日志不展示，接口失败时回退客户端结果并标记可能偏小。必须保持 设置 → 性能与用量 为「详细」，简洁模式有意隐藏；如果旧的独立 `dsh-usage-total` 仍在 profile 启用会重复显示，应仅保留 Session Utils。

- **永久删除与 live 会话（DSH 0.4.0-rc.1 实测）**：官方 `deleteSession` 可成功删除冷会话（存储日志目录删除、`session_exists=false`、搜索不再命中）；但对当前 Host 进程里仍有 live Agent 写句柄的普通会话，会因为 rc.1 只安装了取消回合/任务/定时/子代理的 `workspace/session-stop` 监听器、没有释放普通 Agent 写句柄的提供方而抛 `SessionAlreadyOwnedError`。工具对同进程 live 占用给出「重启 DSH 使其变冷后重试」的可读错误；批量清理会把它记入 `failed` 且不把它当作已删除。归档/置顶等注册表操作本身不受此影响。
