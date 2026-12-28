# 提供方（@qeggs-dev/dsh-session-utils）

默认的 `local` 命名空间由本插件内置；其它插件可以注册自己的命名空间，把同一组 `session_*` 工具接到远程主机、中继或数据库。

**两个等价入口**：`sessionProviders` 服务，或插件接口 `sessionUtils.providers`（同一注册表，见 [api.md](api.md)）。

## 注册

插件启动后由本插件提供 `sessionProviders` 服务：

```js
export const inject = ['sessionProviders']

export function apply(ctx) {
  const report = ctx.sessionProviders.register('ssh', provider, { title: 'SSH host' })
  // report = { namespace: 'ssh', title: 'SSH host', capabilities: ['info', 'send', ...] }
}
```

- `namespace`：小写字母开头，可含数字 / `.` / `_` / `-`；传入大写会被归一化为小写；
- 同一个命名空间只能注册一次：重复注册会**失败且不替换**已有 provider（包括内置 `local`），错误信息会带出已有 provider 的 title；
- 返回的 `capabilities` 是 provider 上实际实现了的操作列表。

## Provider 接口

`resolve(ref, context)` 是唯一必填的方法，负责把**去掉命名空间后的引用**解析成目标：

```js
async resolve(ref, { signal, tool, namespace, agent }) {
  // ref 例如 "host-a/session-1"；返回解析后的目标
  return { sessionId: 'remote-1', kind: 'session', parentId: 'remote-0', path: ['host-a', 'session-1'] }
}
```

当调用来自一个 Agent 工具时，`context.agent` 是发起者的 Agent（与工具 `exec.agent` 相同），可用作可读名 /
相对引用的解析上下文；外部直接调用时可能没有该字段。内置 `local` provider 的 `resolve(ref, context)` 也接受
`context.agent`，因此外部插件可直接解析可读 agent 名与 `local:parent` 系列（去掉命名空间的 `ref` 如 `parent`、
`parent/<同级>`；不传 agent 时这些字面量仍按普通 id 处理）。其它命名空间的 `resolve` 只收到去掉前缀的引用，
不会被本地相对引用规则改写。

之后框架对每个操作调用**独立的方法**，参数是框架解析后的结果（`sessionId` 已由 `resolve()` 得到，原始 `session_id` 仍在 `args` 里），第二个参数是本次工具运行的上下文：

| 方法 | 对应工具 | 额外参数 | 返回 |
|---|---|---|---|
| `exists(args, exec)` | `session_exists` | — | 该工具的 `output.schema` |
| `info(args, exec)` | `session_info` | — | 同上 |
| `list(args, exec)` | `session_list` | 工具输入 | 同上 |
| `subagents(args, exec)` | `session_subagent_list` | — | 同上 |
| `search(args, exec)` | `session_search` | 工具输入 | 同上 |
| `create(args, exec)` | `session_create`（`parent_session_id` 带命名空间时） | `parentSessionId` | 同上 |
| `setInfo(args, exec)` | `session_set_info` | `title` / `model` / `reasoning_effort` / `agent_preset` | 同上 |
| `model(args, exec)` | `session_model` | `provider` / `model` / `reasoning_effort`（全省略读取） | 同上 |
| `compact(args, exec)` | `session_compact`（默认关闭；启用后暴露，执行仍需 Host `compaction`） | `workspace_id` | 同上 |
| `send(args, exec)` | `session_send` | `text` / `delivery` 等 | 同上 |
| `wait(args, exec)` | `session_wait` | `timeout_ms` | 同上 |
| `fork(args, exec)` | `session_fork` | `at_seq` | 同上 |
| `archive(args, exec)` | `session_archive` | — | 同上 |
| `unarchive(args, exec)` | `session_unarchive` | `workspace_id`（作为授权参数） | 同上 |
| `remove(args, exec)` | `session_remove` | `workspace_id`（作为授权参数）；仅 Host 提供 `deleteSession` 时出现 | 同上 |
| `reorder(args, exec)` | `session_reorder` | `before_session_id`、`workspace_id` | 同上 |
| `ungroup(args, exec)` | `session_ungroup` | `workspace_id` | 同上 |
| `history(args, exec)` | `session_history` | `before_seq` / `through_seq` / `max_messages` / `min_messages` / `min_turns` | 同上 |
| `state(args, exec)` | `session_state` | — | 同上 |
| `projections(args, exec)` | `session_projections` | `keys` | 同上 |
| `queue(args, exec)` | `session_queue` | — | 同上 |
| `queueUpdate(args, exec)` | `session_queue_update` | `action` / `item_id` / `text` | 同上 |
| `commandList(args, exec)` | `session_command_list` | — | 同上 |
| `commandRun(args, exec)` | `session_command_run` | `line` | 同上 |
| `attachment(args, exec)` | `session_attachment` | `seq` / `index` / `path` / `overwrite` | 同上 |
| `pin(args, exec)` | `session_pin` | `action`: `"pin"` / `"unpin"` | 同上 |
| `mark(args, exec)` | `session_mark` | `action`: `"read"` / `"unread"`、`through_turn` | 同上 |
| `move(args, exec)` | `session_move` | `workspace*` | 同上 |
| `access(args, exec)` | `session_access` | `permission` | 同上 |
| `cancelSleep(args, exec)` | `session_cancel_sleep` | — | 同上 |
| `cancelWait(args, exec)` | `session_cancel_wait` | `kind` | 同上 |

规则：

- 每个操作独立；没实现的操作为缺失能力，调用时报 `Provider "<ns>" does not implement <op>`，不会退回到本地实现；
- 参数是**框架解析后**的：`sessionId` 来自 `resolve()`，`session_id` 原样保留；
- 返回对象按对应工具的 `output.schema` 组织，`purpose` 由框架补；
- provider 内部可以组合（例如 `send` 里调用自己的 `wait`），框架只调用一次；
- `session_search` 没有 `session_id`，仍只在本地执行；`session_list` 支持可选的 `namespace` 参数，会调用对应 provider 的 `list`（`local` 或省略仍走本地）；provider 的 `search` 供外部调用。
- `session_pin` / `session_unarchive` / `session_remove` / `session_reorder` / `session_ungroup` / `session_history` / `session_state` / `session_projections` / `session_queue` / `session_queue_update` / `session_command_list` / `session_command_run` / `session_attachment` 以 `session_id` 为目标，走命名空间派发（provider 实现对应方法）；
  `workspace_archive_sessions`、`session_remove_archived` 以及 `workspace_resolve` / `workspace_info` / `workspace_check_resources` / `workspace_update_environment` / `workspace_initialize_default` 操作本地工作区注册表或本地清理集合，没有远程派发。
- `session_mark` 走命名空间派发（provider 实现 `mark`，参数 `action` 为 `"read"` / `"unread"`）；
  `workspace_create` / `workspace_rename` / `workspace_delete` / `workspace_move` 只操作本地工作区注册表，
  没有远程派发。

## 内置 `local`

插件启动时注册：

```js
{ namespace: 'local', title: 'This machine', capabilities: [最多 38 个操作] }
```

它的每个操作都委托给本插件自己的工具实现；外部可以直接通过 `ctx.sessionProviders.get('local').provider` 调用。工具处理本地引用时仍走直接路径，不经过 provider 这一跳。`resolve` 返回 `{ sessionId, parentId?, path, kind: 'session'|'subagent', flat? }`，支持普通 id、`root/child` / `root/descendant` 路径与可读 agent 名（外部消费者应传入不带命名空间前缀的 ref）。单元测试覆盖能力清单与顺序、可选能力同步、禁用 `remove` 拒绝、引用解析及与模型工具结果的一致性。

`remove` 只在 Host 的 `workspaceRegistry.deleteSession` 可用且用户启用 `session_remove` 后出现在 `local` 能力中（禁用时调用会被拒绝）；`compact` 对应已归档的 `session_compact`，默认关闭时不广告也不执行，在设置页启用后暴露（仍需 Host 挂载 `compaction` 才能成功）；`cancelSleep` / `cancelWait` 只在对应可选工具注册后暴露（`sleepControl` / `waitControl` 服务缺失时不广告，服务晚挂载后自动补齐）；所有能力按 `PROVIDER_OPERATIONS` 顺序排列。`session_remove_archived` 与工作区环境类工具只提供模型工具入口，不列入 provider 操作。

## 示例

```js
const provider = {
  async resolve(ref) {
    return { sessionId: ref, kind: 'session' }
  },
  async info(args) {
    return {
      ok: true,
      sessionId: args.sessionId,
      namespace: 'demo',
      self: false,
      running: true,
      live: true,
      blank: false,
      archived: false,
      readable: true,
      stats: { events: 0, turns: 0, assistantMessages: 0, userMessages: 0, toolCalls: 0, toolResults: 0, textChars: 0 }
    }
  },
  async send(args) {
    return {
      ok: true,
      sessionId: args.sessionId,
      delivery: 'queue',
      messageId: 'demo-1',
      resumed: false,
      self: false,
      callback: false,
      interrupt: false
    }
  }
}

ctx.sessionProviders.register('demo', provider, { title: 'Demo backend' })
```

之后 `session_info` 的 `session_id: "demo:abc"` 会调用 `provider.resolve('abc')` 再调用 `provider.info({ sessionId: 'abc', ... })`。

## 内置 `ssh-dshcli`

仅当 `dsh-ssh` 插件已安装并加载（提供 `dshSsh` 服务）时注册；`dsh-ssh` 不存在时不会出现该命名空间，设置页会提示需要安装 `dsh-ssh`。它复用 dsh-ssh 已保存的目标与凭据、主机密钥固定、SSH 传输和审计，不自己保存密码或密钥；配置由 **设置 → 会话工具 → 提供方 → ssh-dshcli** 详情页保存到 `session-utils.json` 的 `providerSettings.sshDshcli`：

| 字段 | 说明 |
|---|---|
| `target` | dsh-ssh 已保存的目标 id（必选；保存时会校验目标仍存在） |
| `commandPrefix` | 远端执行 `dsh` / `node` 前的命令前缀（可选，例如 `docker exec -i dsh-web`；留空直接在目标主机执行） |
| `dshHome` | 远端 DSH 主目录（可选，默认 `~/.dsh`） |

远端环境需要 `node`（Node 24+；helper 用 `zlib.zstdDecompressSync` 读取会话日志）与 `dsh`，并且远端 `dsh --profile headless --json` 可用（凭据对 headless 有效）。

能力（`capabilities`）：`list`、`exists`、`info`、`history`、`send`、`wait`，以及必填的 `resolve`：

| 工具 | 远端行为 |
|---|---|
| `session_list`（`namespace: "ssh-dshcli"`） | 读取远端 `DSH_HOME/sessions` 并返回最近会话列表 |
| `session_exists` / `session_info` / `session_history` | 读取远端 `session-*.jsonl(.zstd)` 日志；`history` 按事件序号分页返回原始事件 |
| `session_send` | 通过远端 `dsh --profile headless --json --session-id <id>` 在后台发起一轮；走 `session_send` 的写审批（可在设置页调整） |
| `session_wait` | 等待该轮结束并解析 NDJSON 事件里的最终回复 |

示例：先 `session_list({ namespace: "ssh-dshcli" })` 取远端 id，再用 `session_info({ session_id: "ssh-dshcli:<id>" })`、`session_send({ session_id: "ssh-dshcli:<id>", text: "..." })`、`session_wait({ session_id: "ssh-dshcli:<id>" })`。

已知边界：

- 远端运行的跟踪只保存在当前 DSH 进程内，DSH 重启后无法再 `wait` 重启前发起的运行；同一会话同时只允许一个未完成运行，新的 `send` 会要求先 `wait`；
- `callback` 不支持；`delivery` 为顺序执行（queue）；远端会话必须在远端 `DSH_HOME` 内；
- 远端 `live` / `running` 不反映远端 Web 进程的实时状态，统一按冷会话读取；`info` / `exists` 在会话不存在时分别报错 / 返回 `exists: false`；
- 其它操作（`fork` / `archive` / `model` 等）未实现，调用会报 `Provider "ssh-dshcli" does not implement <op>`。
