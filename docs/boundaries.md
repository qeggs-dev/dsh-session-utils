# 已知边界（@qeggs-dev/dsh-session-utils）

- 读的是**已提交**日志：`session_wait` 返回的是本轮的助手消息，不含未提交的流式增量。
- `session_move` 的跨路径迁移一定换 id——这是 DSH 的 header.cwd 约束，不是本插件的选择。
- `session_archive` 归档后，目标会话的排队消息不会被执行（其 turn 以 `blocked` 结束）。
- 工作区边界是进程级配置，不按会话记忆。

