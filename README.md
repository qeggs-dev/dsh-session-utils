<div align="center">

<img src="docs/logo.png" alt="Session Utils Logo" width="128">

<h1>会话工具</h1>

<p>以 git 方式操作 DeepSeek Harness 会话的 Agent 工具集</p>

<p>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2f5fc4?style=flat-square"></a>
  <a href="https://github.com/qeggs-dev/dsh-session-utils"><img alt="DSH plugin" src="https://img.shields.io/badge/DSH-plugin-2f5fc4?style=flat-square"></a>
  <img alt="Version" src="https://img.shields.io/badge/version-0.36.0-informational?style=flat-square">
  <img alt="Tools" src="https://img.shields.io/badge/tools-66-2f5fc4?style=flat-square">
  <img alt="GitHub stars" src="https://img.shields.io/github/stars/qeggs-dev/dsh-session-utils?style=flat-square">
  <img alt="Issues" src="https://img.shields.io/github/issues/qeggs-dev/dsh-session-utils?style=flat-square">
</p>

<img src="docs/banner.png" alt="会话树与工具面板" width="100%">

</div>

> English: a git-like Session control toolkit for DeepSeek Harness agents — list, inspect, create, send to, wait for, fork, archive/unarchive, permanently remove, pin, order, move, and change the permission of Sessions; read paged history, passive state, projections and queues, manage pending input, run slash commands, export image attachments, and manage workspace environments; show the combined token total of the current Session and all subagents beside the composer usage reading (merged from the former Total usage plugin); search Session history and organize workspaces and sessions from a dedicated sidebar panel; address subagents with nested or flattened paths; configure per-tool enable/approval switches in Settings; and copy the current Session ID from the composer.

## 能力

- **工作区与会话**：`workspace_list`、`workspace_create` / `workspace_rename` / `workspace_delete` / `workspace_move`（新版管理器的工作区生命周期与排序）、`session_list`（支持 offset；对齐置顶优先排序与默认可见性，并带 unread / failed / pendingInteraction / schedules 行状态）、`session_active`、`session_exists`、`session_info`、`session_mark`（已读/未读提醒，与侧栏共享）
- **新建与整理**：`session_create`（可 `reuse_blank: true` 复用可用的空白会话，也可按父会话派生子代理）、`session_set_info`（改标题/模型/推理强度/preset）、`session_fork`、`session_archive`（可选 `stop_activity` 停止并归档）、`session_unarchive`、`session_remove`（**高危、默认关闭**，需在设置页手动启用；通过官方 `deleteSession` 永久移除，保留普通 fork，级联子代理/side 后代）、`session_remove_archived`（**高危、默认关闭**，需在设置页手动启用；按工作区或全局 `dry_run` 预览并批量清理已归档会话）、`session_pin`（置顶/取消置顶）、`workspace_archive_sessions`（按工作区归档全部未归档会话）、`session_move`（DSH 0.4 只改工作区归属、保留会话 id 与日志）、`session_reorder`（工作区内手动排序）、`session_ungroup`（detach 为未分组）
- **会话数据与队列**：`session_history`（完整分页历史）、`session_state`（被动状态）、`session_projections`（按 key 读投影）、`session_queue`（待处理队列）与 `session_queue_update`（编辑/移除/steer/恢复排队消息）、`session_command_list` / `session_command_run`（可选 `commands` 服务的斜杠命令）、`session_attachment`（按事件导出图片附件）
- **工作区环境**：`workspace_resolve`（目录/会话解析，返回共享目录的全部工作区）、`workspace_info`（环境资源、会话记账与计数）、`workspace_check_resources`（目录可用性）、`workspace_update_environment`（替换默认环境目录，只影响后续回合）、`workspace_initialize_default`（首次使用默认工作区）
- **DSH 0.4 工作区环境适配**：同时支持 0.4 的 `defaultEnvironmentId` + `workspaceRegistry.environments.mainDirectory()` 与旧 0.3 的 `Workspace.path` / `Workspace.status()`；`workspace_list.path` 表示默认环境主目录、`pathOk` 实时检查目录，工作区匹配与会话归属优先按 `sessionIds` 记账，多个工作区可同名或共享主目录；`workspace_rename` 不再人为限制同名
- **模型设置**：`session_model` 读取或修改任意会话的模型设置（`provider` / `model` / `reasoning_effort`；不传任何设置项即获取，`reasoning_effort: null` 清除显式等级覆盖）；按当前 provider 目录校验路由、按目标模型枚举校验推理等级，只写目标会话的持久模型选择，不改全局默认；用于替代 `session_reasoning_effort`。ToolView 折叠行显示调用时填写的 `description`（操作目的），修改值只在展开的原始输出中查看
- **上下文压缩（已归档）**：`session_compact` 让给定空闲会话调用 DSH 手动压缩（同 `/compact`），把较早历史总结并替换为持久摘要。它已归入设置的「归档」分组，**默认关闭、不注册给模型**，需要在设置页显式启用后才会注册；执行时仍要求 Host 挂载可选 `compaction` 服务，未挂载会返回可读错误。返回是否实际压缩、事件序号与 shadowed 数量/token 数；忙碌、取消、历史变化、摘要/提交/持久化错误分别报告
- **协作**：`session_send`、`session_wait`、`session_stop`、`session_cancel`、`session_cancel_sleep`、`session_cancel_wait`、`session_approval_pass`、`session_access`（修改目标会话权限）
- **UI 与工具一致**：管理面板和输入区控件按对应工具门控——工具未注册/已停用时入口隐藏或禁用并说明原因；工具开启审批时操作需要二次确认（GET 带 `confirm=1`，POST 带 `confirm: true`），Host 路由同样以 409/428 拒绝未授权的 UI 调用；设置页是工具开关本身的控制面
- **检索与子代理**：`session_search`（8 种搜索范围；默认按普通文本（字面子串）搜索，`regex: true` 时才把输入当正则表达式解析；关闭正则时可用更激进的原始行字面预过滤跳过不相关事件；冷日志字面搜索在已有轻量查询索引时先按帧对齐块粗筛再回读候选块精确校验，索引缺失/失效/失败自动回退原扫描并在后台构建；日志按 zstd 帧分批解压、按搜索范围只解析相关事件类型，达到匹配预算即提前停止，worker 堆有上限）；`session_search_stream_start` / `session_search_stream_next` / `session_search_stream_cancel` 把同一次搜索拆成可分批读取的任务，`next` 支持 `batch_size`（每次最多返回的匹配会话数）与 `wait_ms`，可在 PTC 程序或多次步骤中边取边判断并提前取消；插件接口 `sessionUtils.searchStream()` 与管理面板搜索框（SSE `/session-utils/api/search/stream`）共用同一事件流，界面实时显示进度与已找到会话、可取消、以 `done` 帧结果校准；`session_subagent_list`
- **备份与迁移**：`session_export`（打包成 zip）、`session_import`（从 zip 还原成新会话）
- **工作区任务板**：`workspace_team_task_create/get/list/update/archive`，同工作区会话共享任务（数据在 DSH storages，不进仓库）
- **子代理可读 ID**：直接使用 DSH 可读 agent 名（`lead`、`agent-1`、`agent-1/worker`）；同时保留嵌套 `<根>/<子>/<孙>`、平铺 `<根>/<后代>` 与可选的 `<namespace>:` 前缀（`local` 为内置）
- **相对引用**：`local:self` 展开为发起者；子代理可用 `local:parent` 访问父会话、`local:parent/<同级>` 按可读名或 id 访问同级；顶层访问父级会明确报「当前会话已是顶层会话」
- **概念 skill 与入口**：注册 4 个独立 skill（`session-utils-sessions` / `session-utils-references` / `session-utils-subagents` / `session-utils-approvals`）；`session_utils_docs` 返回初始提示词与 skill 索引，正文由内置 `skill` 工具加载
- **命名空间提供方**：`local` 内置；内置 `ssh-dshcli` 仅在安装并启用 `dsh-ssh` 插件时可用，复用其已保存目标做鉴权与 SSH 通信，经远端 `dsh` CLI / 会话存储提供 `list` / `exists` / `info` / `history` / `send` / `wait`；其它插件可通过 `sessionProviders` 或 `sessionUtils.providers` 注册后端，`session_id` 写成 `ns:...` 即会路由过去；设置 → 会话工具 → 提供方里点击卡片进入详情页配置
- **插件接口**：`sessionUtils` 服务让其它插件直接触发同一批操作（`execute(name, args, { agent })` + `operations()` / `describe()`），与模型工具共用实现、审批与审计，详见 [docs/api.md](docs/api.md)
- **文档与工具目录**：`session_utils_docs` 返回概念提示词与技能索引；`session_utils_tools` 是只读、无需审批的工具目录查询，返回全部 66 个插件工具（包括未注册：设置中关闭的、因可选 Host 服务缺失而不可用的）及其分组、active/registered/enabled/status、approval（`false` 即无需审批）、write/readOnly、defaultEnabled、timeout、description 与未激活原因，可选 `group` / `status` 过滤和 `include_schemas` 输出参数与返回 schema。设置页把它们统一归入「文档」分类
- **输入框 Token 总用量（合并自 `@local/dsh-usage-total`）**：在输入框下方的 Token 用量旁显示本会话 + 全部子代理（含嵌套）的「总计」读数；仅在 设置 → 通用设置 → 性能与用量 为 **详细** 时出现，简洁模式隐藏。点击展开主会话 / 子代理（个数、运行中个数）/ 合计三行：主会话与已知子代理先读客户端 `tokenUsage` 投影与 `subagentCatalog`，发现子代理后再用页面令牌调用只读 `GET /session-utils/api/usage?session_id=...` 从 Host 读取完整后代树，补齐客户端列表中缺失的旧/冷子代理（不再把实际有用的子代理误报为 0 或「尚无用量记录」）。仅在加载、目录变化或重新打开面板时请求，**没有轮询或额外模型调用**；接口失败时保留客户端聚合回退。旧 `dsh-usage-total` 插件不再需要启用（entry id 为 `session-utils-usage-total`，避免重复读数）。
- **ToolView**：66 个工具视图全部注册自定义会话行视图（Host 实际注册数随可选服务/接口略有增减，完整清单见设置页）：官方图标 + 中英双语标题，折叠行只显示本次调用的 `description`（操作目的），不回显参数值、消息正文或结果字段；展开后是格式化输入/输出卡片，失败时保留目的摘要并标成错误色、原始错误输出在展开区可见，复用宿主 `DisclosureRow` 与主题 token，并覆盖内置 `session_search` 行
- **事件驱动工具栏**：暂停开关、等待/转后台按钮通过每会话共享的 SSE 事件流接收 Host 推送（暂停闸门、等待中心、工具外壳只在状态变化时通知）；首帧快照、事件去重、25 秒心跳与断线退避重连，替代原先两个 1.2 秒轮询
- **专属管理面板**：侧栏「会话工具」进入三页签管理面板——**工作区**（列表/添加/行内重命名/确认删除/新建会话；添加位于 DSH 安装目录内的目录时会提示「应用更新会整体替换该目录」并等待确认，确认后才带 `acceptInstallationDirectory: true` 重试；每行左侧有拖拽手柄可拖动排序，右侧三点菜单展开新建会话/重命名/上移/下移/归档全部会话/删除）、**会话**（实时列表，按标题或 ID、工作区、归档/子代理筛选；行右侧三点菜单提供打开/管理…/置顶/已读未读/重命名/归档/取消归档，活跃会话先确认停止再归档；「管理…」打开会话管理弹窗，内含概览（统计、Token 用量、子代理、最近事件）、运行（取消回合、停止并清空队列、继续任务、接受当前结果、结束阻塞等待、待处理队列的编辑/移除/引导/恢复）、配置（模型与推理强度、会话权限并确认完全权限升级）、整理（移动到工作区/移出工作区、工作区手动顺序上移/下移/置顶/置底、分叉、导出 zip、启用后压缩上下文与永久删除）四个分区）、**搜索会话**（专用搜索框，自选 8 种搜索范围与工作区范围，区分大小写/归档/子代理开关，分组结果点击打开）。工作区筛选与搜索范围/工作区使用圆角主题化自定义下拉，不再使用原生直角 select。工作区与会话基础写操作走 DSH 官方授权 Controller；会话管理弹窗通过页面令牌调用 Host 详情/模型目录/操作接口，搜索复用 `session_search` 的只读核心与页面令牌接口，详见 [docs/panel.md](docs/panel.md)
- **设置页**：设置 → 会话工具，横向四个标签页（常规 / 权限 / 提供方 / 关于）；工具列表按用途分组（会话查询 / 会话管理 / 工作区 / 工作区任务板 / 文档 / 审批 / 归档 / 永久删除（高危）），每组标题行提供批量「启用」与批量「审批」开关，可折叠或全部展开/收起。提供方页卡片可点击进入详情页：`ssh-dshcli` 配置 dsh-ssh 目标、远端命令前缀与 DSH 主目录并测试连接、查看远端会话；第三方提供方在详情页移除。归档组默认包含 `session_compact`（默认关闭不注册）
- 写操作在非完全权限下逐次审批（默认开启）；**每个工具都能在设置页单独启用/停用并开关审批**（读工具默认无需审批，写工具默认需审批，具体开关由用户自行调整）；结果统一为 JSON，错误统一为英文短句

## 快速开始

```text
session_send  →  session_id: session-xxxx, text: "跑一下测试"
session_wait  →  session_id: session-xxxx
```

## 安装

```text
plugin_manager → install_bundle → github:qeggs-dev/dsh-session-utils
```

装完**不需要重启 DSH**：Host 工具立即生效，客户端按钮刷新页面后出现；只有插件管理器提示「请重启 DSH 使更改生效」时才重启。完整说明见 [docs/install.md](docs/install.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/install.md](docs/install.md) | 安装步骤、生效方式、何时才需要重启 DSH |
| [docs/usage.md](docs/usage.md) | 工具参数、通用规则、子代理寻址与示例 |
| [docs/panel.md](docs/panel.md) | 侧栏专属管理面板：工作区生命周期、会话管理与可选范围的搜索框 |
| [docs/providers.md](docs/providers.md) | 注册自己的命名空间后端（provider 接口与示例） |
| [docs/api.md](docs/api.md) | 插件接口：`sessionUtils` 执行操作与注册提供方 |
| [docs/settings.md](docs/settings.md) | 设置页：权限审批开关、提供方管理、关于 |
| [docs/configuration.md](docs/configuration.md) | 插件配置项 |
| [docs/search-index.md](docs/search-index.md) | 会话搜索轻量查询索引：两级筛选、格式、增量/失效与边界 |
| [docs/boundaries.md](docs/boundaries.md) | 已知边界 |
| [docs/verification.md](docs/verification.md) | 安装后的验证清单 |

## 许可证

MIT
