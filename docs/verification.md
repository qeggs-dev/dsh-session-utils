# 安装后验证（@qeggs-dev/dsh-session-utils）

- Host：`workspace_list` 能列出工作区（标题 / 路径 / id）；`session_exists` 能判定 id 是否存在；
  `session_create` 能按参数建出会话（带 `text` 时会开始一轮）；`session_list` 能列出本工作区会话；
  `session_send` + `session_wait` 能拿到回复；`session_fork` 会产生子会话；
  `session_archive` 会让会话从列表消失；`session_move` 能跨工作区重建且新会话可读（标题不丢）。
- 提权：完全权限的会话直接写；把某个会话切到 workspace-write / read-only 后，四种写工具
  每次都会先弹一次审批（`approval=never` 时自动拒绝并报「未获批准」）。
- Client：新增 `dsh.client` 声明后**刷新页面**；若 boot graph 没更新则重启 DSH 一次。
  `conversation.input.left` 的 occupants 里应出现 `session-utils-id-copy`。
