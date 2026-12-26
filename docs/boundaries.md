# 已知边界（@qeggs-dev/dsh-session-utils）

- 读的是**已提交**日志：`session_wait` 返回的是本轮的助手消息，不含未提交的流式增量。
- `session_move` 在 DSH 0.4 中只改工作区归属，不因目录不同而更换 id；只有兼容 DSH 0.3 的跨目录重建分支才会换 id（旧版 header.cwd 约束）。
- `session_model` 只改 DSH 的持久模型选择（provider / model / 显式 reasoning effort），不改全局默认、已准备好的当前步骤，也不能设置 temperature/maxTokens 等非会话字段；切换路由会改用新模型默认等级，显式 `null` 可清除旧覆盖。
- `session_compact` 依赖可选的 `compaction` 服务且目标必须空闲（非自己的运行中目标会先等完成，自己在活跃 turn 中会被拒绝）；它是模型摘要，不是本地截断，成功与否以 DSH 压缩事件/结果为准，调用方上下文不会在本轮立即变短。
- `session_archive` 归档后，目标会话的排队消息不会被执行（其 turn 以 `blocked` 结束）。
- 工作区边界是进程级配置，不按会话记忆。
- 新版会话管理器里仍属浏览器本地的状态不由 Host 工具代管：手动拖拽排序、分组/平铺与归档筛选、
  “最近更新/手动排序”视图模式与快捷键。`session_list` 对齐的是默认“最近更新”顺序
  （置顶先行，再按最后活跃时间）；Host 持久的置顶列表、归档集合、工作区归属与工作区顺序由
  `session_pin` / `session_archive` / `session_unarchive` / `workspace_archive_sessions` /
  `workspace_create` / `workspace_rename` / `workspace_delete` / `workspace_move` 与
  `session_list` / `session_info` 覆盖。
- 已读/未读提醒保存在 Host `sessionStatus` 的内存记录中（所有客户端共享），**Host 重启后重置为已读**；
  `session_mark` 的 `read` 把已读位置推进到 `through_turn`（Host 会限制到已知 `completedTurn`），
  只影响提醒状态，不改会话历史。`session_list` / `session_info` 的 `unread` / `failed` 来自同一记录；
  历史里早于本 Host 的记录读为已读。
- `pendingInteraction` 是只读证据：`approval` 来自网关挂起的 `approval/request` 帧，
  `plan-review` / `question` 来自在线会话的 `userQuestions` 投影（挂起的 `user-questions/request` 帧作兜底）。
  仅客户端插件自行注册、未落到上述来源的交互不会显示；冷会话没有挂起的实时交互。
- `schedules` 来自可选的 Host `schedule` 服务的 `catalog()`：只列 `status: active` 且固定投递到该会话
  的任务（`target.kind === 'new'` 不列）；读取不会激活会话或任务；没有安装 schedule 服务时为空数组。
  `nextRunAt` 取 `scheduledAt` 与 `deliveryFloorEndsAt` 的较晚者（与网页端时钟一致）。
- `session_create` 的空白会话复用需要显式 `reuse_blank: true`，只对已注册工作区按管理器规则选
  “列表首个满足条件的空白会话”（未归档、属于该工作区、cwd 等于工作区默认环境主目录、preset 兼容）；默认仍然总是新建。
  Host 若判定不可复用会新建并返回另一个 id，结果 `reused: false`。
- 工作区生命周期工具只操作注册表：`workspace_delete` 保留目录、会话日志与历史（会话变为无工作区归属，
  重新创建会得到新的工作区 id）；`workspace_rename` 要求标题非空白，但 DSH 0.4 允许与其他工作区同名（按 id 精确寻址；同名或共享主目录时按名称/路径解析取注册表顺序第一个）；`workspace_move` 调整的是
  持久工作区顺序（DOM insertBefore 语义），不会改变管理器里浏览器本地的临时视图状态。
- 置顶是注册表全局的（最近置顶在前）。归档会在同一次持久写入里移除置顶；取消归档与取消置顶都不会恢复置顶。
- `workspace_archive_sessions` 对应管理器的“归档所有会话”，**从不停止工作**：任一成员活跃就整体拒绝。
  要停止活动并归档，先对单个会话用 `session_archive` 的 `stop_activity: true`。
  调用方自身跑工具时也是活跃回合，因此通常无法用它归档“自己所在的工作区”；错误会明确指出这一点。
- `session_archive` 默认不再在 `WorkspaceActiveSessionError` 后自动停止活动（旧版本的行为）；只列出活跃项并报错。
  `stop_activity: true` 才会停止进行中的回合、子代理、后台任务与定时提醒，审批卡会写明这一点。
- `session_pin` / `session_unarchive` / `workspace_archive_sessions` 依赖 DSH 0.3+ 的 `workspaceRegistry`
  置顶与取消归档接口；在旧 Host 上调用会得到明确的 unsupported 错误。
- `session_search` 的并行 worker 池用 SharedArrayBuffer 停止标志协作取消，**绝不调用 `worker.terminate()`**：
  Electron / Node 24 在 worker 构造 zstd 解压上下文期间被 terminate 会触发原生断言
  `init_done_ && "close before init"`（Host 进程 exit 134）。worker 在读帧、切块与任务之间检查停止标志并自然退出；
  `findAll` 也按剩余匹配预算截断，避免 `pattern: "."` 这类通配正则在大文本上生成海量匹配对象。
- 专属管理面板需要 Client `workspaces` 服务；缺少时不注册入口，工具与设置页不受影响。会话已读/未读按钮依赖可选的 `uiSession:sessionStatus` 服务，缺失时给出不可用提示；归档、置顶与打开依赖 `uiWorkspace`，对应操作在缺失时失败并显示原因。面板不提供删除会话；管理员仍需保留的合成或历史会话只能归档。
- 管理面板的 UI 搜索接口 `POST /session-utils/api/search` 只读、需页面令牌与浏览器准入，不经过 Agent 工具审批；它与 `session_search` 一样扫描最近活跃的会话（默认 50 个，扫描预算由设置决定），因此不会自动穷举所有历史。面板每次只显示前 50 条匹配，`total` 不受显示条数影响。
