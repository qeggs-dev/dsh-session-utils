# 已知边界（@qeggs-dev/dsh-session-utils）

- 读的是**已提交**日志：`session_wait` 返回的是本轮的助手消息，不含未提交的流式增量。
- `session_move` 的跨路径迁移一定换 id——这是 DSH 的 header.cwd 约束，不是本插件的选择。
- `session_archive` 归档后，目标会话的排队消息不会被执行（其 turn 以 `blocked` 结束）。
- 工作区边界是进程级配置，不按会话记忆。
- 新版会话管理器里属于浏览器本地或内存的状态不由 Host 工具代管：手动拖拽排序、分组/平铺与归档筛选、
  “最近更新/手动排序”视图模式、已读/未读提醒。`session_list` 对齐的是默认“最近更新”顺序
  （置顶先行，再按最后活跃时间）；Host 持久的置顶列表、归档集合与工作区归属由
  `session_pin` / `session_archive` / `session_unarchive` / `workspace_archive_sessions` 与
  `session_list` / `session_info` 覆盖。
- 置顶是注册表全局的（最近置顶在前）。归档会在同一次持久写入里移除置顶；取消归档与取消置顶都不会恢复置顶。
- `workspace_archive_sessions` 对应管理器的“归档所有会话”，**从不停止工作**：任一成员活跃就整体拒绝。
  要停止活动并归档，先对单个会话用 `session_archive` 的 `stop_activity: true`。
  调用方自身跑工具时也是活跃回合，因此通常无法用它归档“自己所在的工作区”；错误会明确指出这一点。
- `session_archive` 默认不再在 `WorkspaceActiveSessionError` 后自动停止活动（旧版本的行为）；只列出活跃项并报错。
  `stop_activity: true` 才会停止进行中的回合、子代理、后台任务与定时提醒，审批卡会写明这一点。
- `session_pin` / `session_unarchive` / `workspace_archive_sessions` 依赖 DSH 0.3 的 `workspaceRegistry`
  置顶与取消归档接口；在旧 Host 上调用会得到明确的 unsupported 错误。
- `session_search` 的并行 worker 池用 SharedArrayBuffer 停止标志协作取消，**绝不调用 `worker.terminate()`**：
  Electron / Node 24 在 worker 构造 zstd 解压上下文期间被 terminate 会触发原生断言
  `init_done_ && "close before init"`（Host 进程 exit 134）。worker 在读帧、切块与任务之间检查停止标志并自然退出；
  `findAll` 也按剩余匹配预算截断，避免 `pattern: "."` 这类通配正则在大文本上生成海量匹配对象。
