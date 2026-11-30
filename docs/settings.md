# 设置页（@qeggs-dev/dsh-session-utils）

在 **设置 → 会话工具** 打开，横向三个标签页。

## 权限

按工具切换「非完全权限的会话里是否需要审批」：

| 工具 | 默认 |
|---|---|
| `session_create` | 每次审批 |
| `session_send`（发给别人） | 每次审批 |
| `session_title` | 每次审批 |
| `session_cancel_sleep` | 每次审批 |
| `session_cancel_wait` | 每次审批 |
| `session_archive` | 每次审批 |
| `session_fork` | 每次审批 |
| `session_move` | 每次审批 |

- 关掉开关后，该工具不再弹审批；`danger-full-access` 的会话本来就不弹（只读工具从不弹）。
- 保存后立即生效，写入当前 profile 的 `session-utils.json`（`DSH_PROFILE_DIR` 下）；插件配置里的 `approvalSkips`（逗号分隔的工具名）是文件缺失时的兜底。

## 提供方

列出 `sessionProviders` 注册表里的命名空间：

- 每行显示 `namespace:`、title、能力数量；
- 内置 `local` 标「内置」，不能移除；
- 第三方命名空间可以「移除」，但只是从当前进程的注册表里移除；提供方插件重新加载或 DSH 重启后会重新注册。

## 关于

显示插件版本与写工具数量；命名空间提供方的接口说明见 [providers.md](providers.md)。
