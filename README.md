<div align="center">

<img src="docs/logo.png" alt="Session Utils Logo" width="128">

<h1>会话工具</h1>

<p>以 git 方式操作 DeepSeek Harness 会话的 Agent 工具集</p>

<p>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2f5fc4?style=flat-square"></a>
  <a href="https://github.com/qeggs-dev/dsh-session-utils"><img alt="DSH plugin" src="https://img.shields.io/badge/DSH-plugin-2f5fc4?style=flat-square"></a>
  <img alt="Version" src="https://img.shields.io/badge/version-0.24.0-informational?style=flat-square">
  <img alt="Tools" src="https://img.shields.io/badge/tools-42-2f5fc4?style=flat-square">
  <img alt="GitHub stars" src="https://img.shields.io/github/stars/qeggs-dev/dsh-session-utils?style=flat-square">
  <img alt="Issues" src="https://img.shields.io/github/issues/qeggs-dev/dsh-session-utils?style=flat-square">
</p>

<img src="docs/banner.png" alt="会话树与工具面板" width="100%">

</div>

> English: a git-like Session control toolkit for DeepSeek Harness agents — list, inspect, create, send to, wait for, fork, archive/unarchive, pin, archive a whole workspace, move, and change the permission of Sessions; manage workspaces, sessions, and scoped regex search from a dedicated sidebar panel; address subagents with nested or flattened paths; configure per-tool approvals in Settings; and copy the current Session ID from the composer.

## 能力

- **工作区与会话**：`workspace_list`、`workspace_create` / `workspace_rename` / `workspace_delete` / `workspace_move`（新版管理器的工作区生命周期与排序）、`session_list`（支持 offset；对齐置顶优先排序与默认可见性，并带 unread / failed / pendingInteraction / schedules 行状态）、`session_active`、`session_exists`、`session_info`、`session_mark`（已读/未读提醒，与侧栏共享）
- **新建与整理**：`session_create`（可 `reuse_blank: true` 复用可用的空白会话，也可按父会话派生子代理）、`session_set_info`（改标题/模型/推理强度/preset）、`session_fork`、`session_archive`（可选 `stop_activity` 停止并归档）、`session_unarchive`、`session_pin`（置顶/取消置顶）、`workspace_archive_sessions`（按工作区归档全部未归档会话）、`session_move`（DSH 0.4 只改工作区归属、保留会话 id 与日志；DSH 0.3 跨目录仍按原规则重建）
- **DSH 0.4 工作区环境适配**：同时支持 0.4 的 `defaultEnvironmentId` + `workspaceRegistry.environments.mainDirectory()` 与旧 0.3 的 `Workspace.path` / `Workspace.status()`；`workspace_list.path` 表示默认环境主目录、`pathOk` 实时检查目录，工作区匹配与会话归属优先按 `sessionIds` 记账，多个工作区可同名或共享主目录；`workspace_rename` 不再人为限制同名
- **模型设置**：`session_model` 读取或修改任意会话的模型设置（`provider` / `model` / `reasoning_effort`；不传任何设置项即获取，`reasoning_effort: null` 清除显式等级覆盖）；按当前 provider 目录校验路由、按目标模型枚举校验推理等级，只写目标会话的持久模型选择，不改全局默认；用于替代 `session_reasoning_effort`。ToolView 折叠行显示调用时填写的 `description`（操作目的），修改值只在展开的原始输出中查看
- **上下文压缩**：`session_compact` 让给定空闲会话调用 DSH 手动压缩（同 `/compact`），把较早历史总结并替换为持久摘要；仅当 Host 挂载 `compaction` 服务时注册。返回是否实际压缩、事件序号与 shadowed 数量/token 数；忙碌、取消、历史变化、摘要/提交/持久化错误分别报告
- **协作**：`session_send`、`session_wait`、`session_stop`、`session_cancel`、`session_cancel_sleep`、`session_cancel_wait`、`session_approval_pass`、`session_access`（修改目标会话权限）
- **检索与子代理**：`session_search`（8 种搜索范围）、`session_subagent_list`
- **备份与迁移**：`session_export`（打包成 zip）、`session_import`（从 zip 还原成新会话）
- **工作区任务板**：`workspace_team_task_create/get/list/update/archive`，同工作区会话共享任务（数据在 DSH storages，不进仓库）
- **子代理可读 ID**：直接使用 DSH 可读 agent 名（`lead`、`agent-1`、`agent-1/worker`）；同时保留嵌套 `<根>/<子>/<孙>`、平铺 `<根>/<后代>` 与可选的 `<namespace>:` 前缀（`local` 为内置）
- **相对引用**：`local:self` 展开为发起者；子代理可用 `local:parent` 访问父会话、`local:parent/<同级>` 按可读名或 id 访问同级；顶层访问父级会明确报「当前会话已是顶层会话」
- **概念 skill 与入口**：注册 4 个独立 skill（`session-utils-sessions` / `session-utils-references` / `session-utils-subagents` / `session-utils-approvals`）；`session_utils_docs` 返回初始提示词与 skill 索引，正文由内置 `skill` 工具加载
- **命名空间提供方**：`local` 内置；其它插件可通过 `sessionProviders` 或 `sessionUtils.providers` 注册后端，`session_id` 写成 `ns:...` 即会路由过去
- **插件接口**：`sessionUtils` 服务让其它插件直接触发同一批操作（`execute(name, args, { agent })` + `operations()` / `describe()`），与模型工具共用实现、审批与审计，详见 [docs/api.md](docs/api.md)
- **ToolView**：42 个模型工具全部注册自定义会话行视图：官方图标 + 中英双语标题，折叠行只显示本次调用的 `description`（操作目的），不回显参数值、消息正文或结果字段；展开后是格式化输入/输出卡片，失败时保留目的摘要并标成错误色、原始错误输出在展开区可见，复用宿主 `DisclosureRow` 与主题 token，并覆盖内置 `session_search` 行
- **事件驱动工具栏**：暂停开关、等待/转后台按钮通过每会话共享的 SSE 事件流接收 Host 推送（暂停闸门、等待中心、工具外壳只在状态变化时通知）；首帧快照、事件去重、25 秒心跳与断线退避重连，替代原先两个 1.2 秒轮询
- **专属管理面板**：侧栏「会话工具」进入三页签管理面板——**工作区**（列表/添加/行内重命名/上下移动/确认删除/新建会话）、**会话**（实时列表，按标题或 ID、工作区、归档/子代理筛选，打开/置顶/已读未读/重命名/归档/取消归档，活跃会话先确认停止再归档）、**搜索会话**（专用搜索框，自选 8 种搜索范围与工作区范围，区分大小写/归档/子代理开关，分组结果点击打开）。工作区与会话操作走 DSH 官方授权 Controller，搜索复用 `session_search` 的只读核心与页面令牌接口，详见 [docs/panel.md](docs/panel.md)
- **设置页**：设置 → 会话工具，横向四个标签页（常规 / 权限 / 提供方 / 关于）
- 写操作在非完全权限下逐次审批（默认开启，可在设置页按工具关闭）；结果统一为 JSON，错误统一为英文短句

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
| [docs/boundaries.md](docs/boundaries.md) | 已知边界 |
| [docs/verification.md](docs/verification.md) | 安装后的验证清单 |

## 许可证

MIT
