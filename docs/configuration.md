# 配置（@qeggs-dev/dsh-session-utils）

插件行的 config 字段，写进 profile 的 patch 或在插件详情页里改。

数值会被夹取到安全范围：`waitTimeoutMs` 1s–600s、`wakeGraceMs` 0–30s、`maxListedSessions` ≤100、`maxChars` 为正整数；未知工具名会被忽略。

```yaml
- insert:
    - id: session-utils
      name: '@qeggs-dev/dsh-session-utils'
      config:
        allowCrossWorkspace: false      # 允许操作别的工作区的会话
        markSender: true                # 发送时加 [来自会话 <id>] 前缀
        waitTimeoutMs: 300000           # 隐式等待运行中会话的上限
        wakeGraceMs: 2000               # session_wait 对「刚 send 还没醒」的宽限
        maxListedSessions: 30           # session_list 默认行数
        maxChars: 12000                 # session_wait 结果字符预算
        maxSearchMatches: 500           # session_search 总匹配预算（0 = 不限）
        approvalSkips: ''                # 逗号分隔：强制关闭这些工具的审批
        approvalForce: ''                # 逗号分隔：强制打开这些工具的审批
```

