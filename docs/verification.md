# 安装后验证（@qeggs-dev/dsh-session-utils）

> 安装步骤与「什么时候才需要重启 DSH」见 [install.md](install.md)。

- Host：`workspace_list` 能列出工作区（标题 / 路径 / id）；`session_exists` 能判定 id 是否存在；
  `session_create` 能按参数建出会话（带 `text` 时会开始一轮）；`session_list` 能列出本工作区会话；
  `session_send` + `session_wait` 能拿到回复；`session_fork` 会产生子会话；
  `session_archive` 会让会话从列表消失；`session_move` 能跨工作区重建且新会话可读（标题不丢）。
- 新版会话管理器适配：`session_pin`（action=pin）后侧栏置顶区出现该会话、`session_list` 里它排在最前且
  `pinned: true`；`session_unarchive` 后已归档会话回到列表原位（不恢复置顶）；
  `workspace_archive_sessions` 只归档该工作区未归档成员，遇到活跃成员整体拒绝；
  `session_archive` 遇到残留活动会报错并列出活动，只有 `stop_activity: true` 才停止并归档。
- 提权：完全权限的会话直接写；把某个会话切到 workspace-write / read-only 后，四种写工具
  每次都会先弹一次审批（`approval=never` 时自动拒绝并报「未获批准」）。
- Client：**刷新页面**后，`conversation.input.left` 的 occupants 里应出现 `session-utils-id-copy`；
  点击它应把当前 Session ID 写入剪贴板并显示「已复制」（悬停可见完整 id）。
