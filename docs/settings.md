# 设置页（@qeggs-dev/dsh-session-utils）

在 **设置 → 会话工具** 打开，横向三个标签页。

## 权限

列表包含**全部工具**，每行一个开关：

| 分组 | 工具 | 默认 |
|---|---|---|
| 读 | `workspace_list` | 不审批 |
| 读 | `session_exists` | 不审批 |
| 读 | `session_info` | 不审批 |
| 读 | `session_list` | 不审批 |
| 读 | `session_subagent_list` | 不审批 |
| 读 | `session_search` | 不审批 |
| 读 | `session_wait` | 不审批 |
| 写 | `session_create` | 每次审批 |
| 写 | `session_send`（发给别人） | 每次审批 |
| 写 | `session_title` | 每次审批 |
| 写 | `session_cancel_sleep` | 每次审批 |
| 写 | `session_cancel_wait` | 每次审批 |
| 写 | `session_archive` | 每次审批 |
| 写 | `session_fork` | 每次审批 |
| 写 | `session_move` | 每次审批 |
| 写 | `session_access` | 每次审批 |

- 把只读工具打开 = 每次调用前也要一次授权；把写工具关掉 = 不再弹审批（`danger-full-access` 的会话本来就不弹）。
- 保存后立即生效，写入当前 profile 的 `session-utils.json`（目录优先取 `DSH_PROFILE_DIR`，否则取 settings 服务 `prepareDocument()` 的 profile patch 所在目录；`approval` 字段是 `{ 工具名: 布尔 }`）。
- 插件配置里的 `approvalSkips`（逗号分隔、强制关闭）与 `approvalForce`（逗号分隔、强制打开）是 patch 层的兜底；旧版只写 `approvalSkips` 的文件会自动迁移。

## 提供方

列出 `sessionProviders` 注册表里的命名空间：

- 每行显示 `namespace:`、title、能力数量；
- 内置 `local` 标「内置」，不能移除；
- 第三方命名空间可以「移除」，但只是从当前进程的注册表里移除；提供方插件重新加载或 DSH 重启后会重新注册。

## 关于

显示插件版本与工具数量；命名空间提供方的接口说明见 [providers.md](providers.md)。
