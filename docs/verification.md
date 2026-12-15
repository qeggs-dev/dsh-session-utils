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
- 工作区生命周期（用临时目录验证，不拿真实项目试删）：`workspace_create` 后新工作区出现在
  `workspace_list` 最前；`workspace_rename` 后标题更新且重名被拒；`workspace_move` 调整顺序；
  `workspace_delete` 只移除注册项，目录与会话日志仍在。
- 已读/未读：`session_mark`（action=unread）后 `session_list` / `session_info` 该会话 `unread: true`，
  侧栏行出现未读标记；再 action=read 后消失；`failed` 只在该未读完成 turn 失败时为 true。
- 行状态：有挂起审批的会话 `session_list` 带 `pendingInteraction: "approval"`；有活动定时任务固定投递
  到该会话时带 `schedules` 与 `nextRunAt`；`session_create({ reuse_blank: true })` 复用可用的空白会话，
  结果 `reused: true`，默认仍新建。
- `local:self`：`session_info({ session_id: "local:self" })` 返回 `sessionId` 等于当前调用者、`self: true`；
  `session_mark({ session_id: "local:self", action: "unread" })` 改的是当前会话的提醒；`session_send` 用别名发给
  自己同样不审批；`session_create({ parent_session_id: "local:self", text: "..." })` 的 `parentSessionId` 是当前会话。
- 提权：完全权限的会话直接写；把某个会话切到 workspace-write / read-only 后，四种写工具
  每次都会先弹一次审批（`approval=never` 时自动拒绝并报「未获批准」）。
- Client：**刷新页面**后，`conversation.input.left` 的 occupants 里应出现 `session-utils-id-copy`；
  点击它应把当前 Session ID 写入剪贴板并显示「已复制」（悬停可见完整 id）。
