# 设置页（@qeggs-dev/dsh-session-utils）

在 **设置 → 会话工具** 打开，横向四个标签页：常规 / 权限 / 提供方 / 关于。

## 常规

插件运行时的几个常量，可以在这里直接改，保存后立即生效（持久化到 profile 的 `session-utils.json`）：

| 字段 | 默认 | 范围 |
|---|---|---|
| `allowCrossWorkspace` | false | 布尔；允许操作其它工作区的会话 |
| `markSender` | true | 布尔；发送消息时加 `[来自会话 <id>]` 前缀 |
| `waitTimeoutMs` | 300000 | 1000–600000 ms；写操作前等待运行中会话的上限 |
| `wakeGraceMs` | 2000 | 0–30000 ms；`session_wait` 等刚 send 的会话醒来的宽限 |
| `maxListedSessions` | 30 | 1–100；`session_list` 默认返回行数 |
| `maxChars` | 12000 | ≥1；`session_wait` 结果的字符预算 |
| `workspaceTasksEnabled` | true | 布尔；工作区任务板总开关（关闭后 `workspace_team_task_*` 返回 `TASK_DISABLED`，数据保留） |
| `allowCrossSessionApproval` | false | 布尔；允许 `session_approval_pass` 查看/通过其它会话的待审批请求。关闭时该工具直接拒绝执行 |
| `toolShellEnabled` | true | 布尔；工具调用中间层（“转后台”外壳）。关闭后所有工具恢复普通同步调用，工具栏不再出现“转后台” |
| `maxTasksPerBoard` | 500 | 1–5000；单块工作区任务板上限 |
| `maxSearchScan` | 500 | 0–20000；`session_search` 的默认扫描预算（0 = 不限） |
| `maxUsageSessions` | 200 | 1–1000；`session_total_usage` 最多统计的会话数 |

这些值同时也是插件行 `config` 的默认值；`config` 只在没有保存过设置文件时生效。
## 权限

列表包含**全部工具**并按下表用途分组（会话查询 / 会话管理 / 工作区 / 工作区任务板 / 文档 / 审批 / 归档 / 永久删除（高危））；未在映射内的新工具会回落到「其他」。每组标题行两个开关与单行含义一致但作用于整组，可**批量管理**：

- **分组启用开关**：整组全部启用时显示开；任意成员关闭（含部分启用）时显示关。点击后若组内有成员关闭则一次性启用整组，否则一次性停用整组；启用类变更立即调用一次 `/session-utils/api/tools` 保存并对组内每个工具生效，对默认关闭的高危组可一键显式启用/停用。
- **分组审批开关**：整组全部需审批时显示开；任意成员免审批时显示关。点击后若组内有成员免审批则整组设为需审批，否则整组设为免审批；与单行审批开关一样先更新页面，点击「保存」后一次 `/session-utils/api/approval` 持久化。
- 组标题右侧显示 `启用 x/y · 审批 x/y` 计数；点击组标题展开/收起单个工具行，顶部提供「全部展开 / 全部收起」。

管理面板与输入区控件按同一组工具状态门控：关闭「启用」会立即隐藏/禁用对应 UI 入口，打开「审批」会让对应 UI 操作需要二次确认。

每行两个开关：左侧「启用」决定该工具是否注册给模型（关闭后模型完全看不到它，Host 立即注销、本地 provider 也拒绝执行；再次打开后恢复），右侧「审批」决定非完全权限时是否每次操作先弹审批。默认：读工具启用且不审批，写工具启用且每次审批；**例外：两个永久删除高危工具 `session_remove` 与 `session_remove_archived`，以及已归档的 `session_compact` 默认关闭（未注册），必须由用户在设置页显式启用；它们的审批默认仍为每次审批**。`session_compact` 启用后仍需 Host 挂载 `compaction` 服务才能成功执行。其余工具是否启用、是否开启审批由用户自行决定。

| 页面分组 | 包含工具 |
|---|---|
| 会话查询 | `session_list`、`session_exists`、`session_info`、`session_active`、`session_subagent_list`、`session_last_step`、`session_search`、`session_search_stream_start`、`session_search_stream_next`、`session_search_stream_cancel`、`session_history`、`session_state`、`session_queue`、`session_projections`、`session_command_list`、`session_model_catalog`、`session_total_usage` |
| 会话管理 | `session_create`、`session_set_info`、`session_model`、`session_send`、`session_wait`、`session_cancel_sleep`、`session_cancel_wait`、`session_cancel`、`session_stop`、`session_jump_wait`、`session_acquiesce_and_continue`、`session_pin`、`session_pause`、`session_background`、`session_mark`、`session_reorder`、`session_ungroup`、`session_fork`、`session_move`、`session_archive`、`session_unarchive`、`session_export`、`session_import`、`session_access`、`session_queue_update`、`session_command_run`、`session_attachment` |
| 工作区 | `workspace_list`、`workspace_resolve`、`workspace_info`、`workspace_check_resources`、`workspace_create`、`workspace_rename`、`workspace_delete`、`workspace_move`、`workspace_update_environment`、`workspace_initialize_default`、`workspace_archive_sessions` |
| 工作区任务板 | `workspace_team_task_list`、`workspace_team_task_get`、`workspace_team_task_create`、`workspace_team_task_update`、`workspace_team_task_archive` |
| 文档 | `session_utils_docs`、`session_utils_tools` |
| 审批 | `session_approval_pass` |
| 归档 | `session_compact`（默认关闭） |
| 永久删除（高危） | `session_remove`、`session_remove_archived` |

| 分组 | 工具 | 默认 |
|---|---|---|
| 读 | `workspace_list` | 不审批 |
| 读 | `session_mark`（只改已读/未读提醒） | 不审批（可在设置中开启） |
| 读 | `session_exists` | 不审批 |
| 读 | `session_info` | 不审批 |
| 读 | `session_list` | 不审批 |
| 读 | `session_subagent_list` | 不审批 |
| 读 | `session_search` | 不审批 |
| 读 | `session_search_stream_start` / `session_search_stream_next` / `session_search_stream_cancel` | 不审批 |
| 读 | `session_active` | 不审批 |
| 读 | `workspace_team_task_get` | 不审批 |
| 读 | `workspace_team_task_list` | 不审批 |
| 读 | `session_wait` | 不审批 |
| 读 | `session_history` | 不审批 |
| 读 | `session_state` | 不审批 |
| 读 | `session_projections` | 不审批 |
| 读 | `session_queue` | 不审批 |
| 读 | `session_command_list` | 不审批 |
| 读 | `session_utils_tools`（文档 / 工具目录） | 不审批（只读、默认启用） |
| 读 | `workspace_resolve` | 不审批 |
| 读 | `workspace_info` | 不审批 |
| 读 | `workspace_check_resources` | 不审批 |
| 写 | `session_create` | 每次审批 |
| 写 | `session_send`（发给别人） | 每次审批 |
| 写 | `session_set_info` | 每次审批 |
| 写 | `session_cancel_sleep` | 每次审批 |
| 写 | `session_cancel_wait` | 每次审批 |
| 写 | `session_archive` | 每次审批 |
| 写 | `session_unarchive` | 每次审批（未归档的 no-op 不审批） |
| 写 | `session_remove` | **默认关闭**（需手动启用；未启用时不注册、本地 provider 不提供 `remove` 且拒绝调用）；启用后每次审批；仅当 Host 提供 `deleteSession` 时可用 |
| 写 | `session_remove_archived` | **默认关闭**（需手动启用）；启用后 `dry_run: false` 且确有候选时每次审批，默认预览不审批 |
| 写 | `session_queue_update` | 每次审批 |
| 写 | `session_command_run` | 每次审批 |
| 写 | `session_attachment` | 每次审批（写入文件） |
| 写 | `session_reorder` | 次序实际变化时审批；无变化不审批 |
| 写 | `session_ungroup` | 实际移除归属时审批；已未分组不审批 |
| 写 | `workspace_update_environment` | 每次审批 |
| 写 | `workspace_initialize_default` | 每次审批 |
| 写 | `session_pin` | 每次审批（已置顶/未置顶的 no-op 不审批） |
| 写 | `workspace_archive_sessions` | 每次审批（空工作区不审批） |
| 写 | `workspace_create` | 每次审批（路径已注册时复用已有工作区、不审批） |
| 写 | `workspace_rename` | 每次审批（标题未变化不审批） |
| 写 | `workspace_delete` | 每次审批（只移除注册表项，不删除目录与日志） |
| 写 | `workspace_move` | 每次审批（位置未变化不审批） |
| 写 | `session_fork` | 每次审批 |
| 写 | `session_move` | 每次审批 |
| 写 | `session_access` | 每次审批 |
| 写 | `workspace_team_task_create` | 每次审批 |
| 写 | `workspace_team_task_update` | 每次审批 |
| 写 | `workspace_team_task_archive` | 每次审批 |
| 写 | `session_stop` | 每次审批 |
| 写 | `session_cancel` | 每次审批 |
| 写 | `session_export` | 每次审批 |
| 写 | `session_import` | 每次审批 |

- 把只读工具打开 = 每次调用前也要一次授权；把写工具关掉 = 不再弹审批（`danger-full-access` 的会话本来就不弹）。
- 保存后立即生效，写入当前 profile 的 `session-utils.json`（目录优先取 `DSH_PROFILE_DIR`，否则取 settings 服务 `prepareDocument()` 的 profile patch 所在目录；`approval` 字段是 `{ 工具名: 布尔 }`）。
- 插件配置里的 `approvalSkips`（逗号分隔、强制关闭）与 `approvalForce`（逗号分隔、强制打开）是 patch 层的兜底；旧版只写 `approvalSkips` 的文件会自动迁移。

## 提供方

列出 `sessionProviders` 注册表里的命名空间（卡片式）：

- 每张卡片显示 `namespace`、title、能力数量、内置 / 已配置标记；**点击卡片进入提供方详情页**（左上角「返回提供方」回到列表）；
- 详情页展示 namespace、title 与能力列表；内置 `local` 与 `ssh-dshcli` 标「内置」，不能移除；
- 第三方命名空间在详情页「移除」，只是从当前进程注册表移除；提供方插件重新加载或 DSH 重启后会重新注册；
- `ssh-dshcli` 仅在安装并启用 dsh-ssh 插件后可用（复用 dsh-ssh 的鉴权与 SSH 通信）；未安装时提供方页显示说明。详情页包含：
  - **SSH 目标**：从 dsh-ssh 已保存目标里选择（缺少凭据的目标会标注）；
  - **远端命令前缀**（可选）：执行远端 `dsh` / `node` 前加的前缀，如 `docker exec -i dsh-web`；
  - **远端 DSH 主目录**（可选）：默认 `~/.dsh`；
  - **保存配置**：写入 `session-utils.json` 的 `providerSettings.sshDshcli`；**测试连接**：运行远端 helper 与 `dsh --version`，返回远端 DSH 版本与会话数；
  - **远端会话**：列出远端会话 id / 标题 / 更新时间，用 `ssh-dshcli:<会话 id>` 在 `session_*` 工具中操作。
- 设置页的提供方接口（与其他设置接口一样需要浏览器准入、Origin 检查与 `x-dsh-session-utils` 页面令牌）：`GET /session-utils/api/providers/targets`、`POST /session-utils/api/providers/config`、`POST /session-utils/api/providers/test`、`GET /session-utils/api/providers/sessions?namespace=ssh-dshcli`、`POST /session-utils/api/providers/remove`；`GET /session-utils/api/state` 额外返回 `dshSshAvailable` 与 `providerSettings`。

## 关于

显示插件版本与工具数量；命名空间提供方的接口说明见 [providers.md](providers.md)。

## 工具列表

设置 → 工具列表 每行有两个开关：左侧决定该工具是否注册（关闭后模型完全看不到它，Host 立即注销），右侧是原来的审批开关。悬停工具名显示描述，点击工具名展开描述、参数 schema 与返回 schema。前者的状态保存在 `session-utils.json` 的 `tools` 映射里。
