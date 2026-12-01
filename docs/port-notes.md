# 移植说明：`pause.js` / `wait-hub.js`

本文件记录从两个已安装插件移植进 `@qeggs-dev/dsh-session-utils` 的两个**纯逻辑**模块：

| 新模块 | 来源 | 职责 |
|---|---|---|
| `pause.js` | `dsh_plugins/dsh-agent-stop/gate.js` | 每个 Session 一个暂停闸门 + step 边界 hold 计数 |
| `wait-hub.js` | `dsh_plugins/dsh-job-wait/index.js` | 可取消等待的统一注册表 + 两个官方适配器 |

两者都不 `import` Cordis、不注册工具、不挂 HTTP 路由、不执行 I/O，因此可以直接用 `node --test` 验证；Cordis 相关的接线全部留在宿主（`host.js` 或另一个插件行）里。`host.js`、`client.js`、`package.json` 未改动。

---

## 1. `pause.js`

### 导出签名

```js
import { createPauseGate } from '../pause.js' // 包外：'@qeggs-dev/dsh-session-utils/pause'（见「差异」第 10 条）

const gate = createPauseGate()
```

`createPauseGate()` 返回对象（与旧 `gate.js` 完全一致）：

| 成员 | 签名 | 说明 |
|---|---|---|
| `isPaused(sessionId)` | `(string) => boolean` | 该 Session 当前是否上锁 |
| `heldCount(sessionId)` | `(string) => number` | 当前挂起的 step 边界数 |
| `pause(sessionId)` | `(string) => boolean` | 上锁；返回是否真的改变了状态（已暂停时 `false`） |
| `resume(sessionId)` | `(string) => number` | 解锁并释放该 Session 的全部 hold，返回释放数 |
| `releaseAll()` | `() => number` | 清掉所有锁定并释放所有 hold（卸载用），返回释放数 |
| `wait(sessionId, signal?)` | `(string, AbortSignal?) => Promise<boolean>` | 暂停时挂起；`resume`/`releaseAll` 释放后 resolve `true`，未暂停立即 resolve `false`，`signal` abort 时以 `AbortError` reject |
| `pausedSessions()` | `() => string[]` | 诊断用快照 |

语义要点（保留自旧模块注释）：

- 暂停只在 **step 边界**被观察；hold 不 abort、不取消、不追加任何消息，turn 保持打开，释放后从同一个 step 继续。
- 同一 Session 可以同时有多个挂起的边界，一次 `resume` 全部释放。
- 取消一个正在暂停的 turn 时，hold 以 `AbortError` 拒绝；`message` 保留旧插件原文 `agent-stop: the turn was cancelled while the loop was paused`，`cause` 带上 `signal.reason`。abort **不会**清除锁定（用户并没有执行 resume）。
- `pause`/`resume` 对非空字符串以外的 `sessionId` 抛 `TypeError('agent-stop: sessionId must be a non-empty string')`；错误文案刻意保留 `agent-stop:` 前缀。

### 宿主接线

1. **`agent/pre-step` 闸门**：必须在调用 `next()` **之前** `await`，这样暂停期间内层 pre-step 监听器不会执行；key 取 `payload.agent.id`，信号取 `payload.signal`：

```js
const gate = createPauseGate()

ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
  const id = payload?.agent?.id
  if (typeof id === 'string' && id.length > 0) await gate.wait(id, payload?.signal)
  return next()
}), 'agent-stop: hold the loop at a step boundary')
```

2. **`ctx.provide('agentStop', gate)`**：gate 的成员集合就是旧插件提供的 `agentStop` 服务接口（`pause` / `resume` / `isPaused` / `heldCount` / `pausedSessions` / `releaseAll` / `wait`），其它插件可以原样调用，包括 `wait(sessionId, signal)` 自己在该服务的边界上等待。

3. **卸载兜底**：`ctx.effect(() => () => gate.releaseAll(), 'agent-stop: release held steps on unload')`，避免 turn 永远挂在无人能关的闸门上。

---

## 2. `wait-hub.js`

### 导出签名

```js
import { createWaitHub, attachJobProvider, attachAgentWaitProvider } from '../wait-hub.js'

const hub = createWaitHub()
const detachJobs = attachJobProvider(ctx, hub)        // () => void，幂等
const detachAgent = attachAgentWaitProvider(ctx, hub) // () => void，幂等
```

`createWaitHub()` 返回对象（形状即 `waitControl` 服务）：

| 成员 | 签名 | 说明 |
|---|---|---|
| `register(provider)` | `({ kind, list, cancel }) => () => void` | 注册 provider，返回注销函数；重复 `kind` 抛 `Error('waitControl.register: kind "…" is already registered')`；`kind`/`list`/`cancel` 校验失败抛 `TypeError('waitControl.register: …')`（文案与旧插件一致） |
| `active()` | `() => WaitEntry[]` | 聚合所有 provider 的 `list()`，每条加 `kind`；`list()` 抛异常、返回非数组、条目非对象时跳过该 provider/条目，不影响其它 provider |
| `cancel(selector, reason?)` | `(selector, string \| Error) => { cancelled, cancelledCount, waits }` | 见下 |
| `providers` | **getter** `string[]` | 按注册顺序返回已注册的 kind 列表（与旧插件一致） |
| `agentWaitHooked` | **getter** `boolean` | 官方 `wait_agent` 适配器当前是否真的包住了 definition，见下 |

`WaitEntry`：`{ id, sessionId?, jobId?, requestedMs, elapsedMs, remainingMs }`，由 provider 自行投影。

`selector` 与 `cancel()` 语义：

- 支持的 selector：`{ all: true }`、`{ id }`、`{ jobId }`、`{ sessionId }`，可选 `kind` 只取消某一类；匹配顺序 `all` → `id` → `jobId` → `sessionId`（与旧插件相同），无法识别的 selector 不匹配任何等待。
- 返回值固定三个键（宿主可直接展开进工具结果）：`cancelled`（是否至少取消了一个）、`cancelledCount`（`provider.cancel` 返回 `true` 的条目数）、`waits`（**取消前**匹配到的条目快照，带 `kind`）。provider 抛错或返回非 `true` 不计入 `cancelledCount`，但条目仍在 `waits` 里。
- `reason` 归一化：非空字符串 `trim()`；`Error` 取 `message`；其它用 `interrupted by the user`。
- 旧插件 HTTP 路由里的 `byKind` **不再返回**（路由已移出，见「差异」第 4 条）。

### 宿主接线：provide `waitControl`

```js
const hub = createWaitHub()
ctx.provide('waitControl', hub)          // hub 形状就是服务接口，无需包装
const detachJobs = attachJobProvider(ctx, hub)
const detachAgent = attachAgentWaitProvider(ctx, hub)
// 卸载：detachAgent(); detachJobs();（或把 detach 放进 ctx.effect）
```

- `providers` / `agentWaitHooked` 是 getter，`ctx.provide` 直接传 hub 引用即可保持动态值。
- 其它想发布等待的插件仍然调用 `ctx.waitControl.register({ kind, list, cancel })`，语义不变；本插件自己的 `session-wait` provider 也照旧注册到同一个 hub。
- hub 不挂在 Cordis scope 上，不会随 scope 自动销毁：宿主负责在卸载时调用两个 detach；其它 provider 由各自插件用 `ctx.effect` 注销（与旧插件一致）。

### 两个官方适配器

- `attachJobProvider(ctx, hub)`：只依赖 `jobs`。包装 `ctx.jobs.wait`，把 hub 的取消变成**提前正常返回**（取 `jobs.get(id, caller)`，即超时会给出的视图）；调用方自己的 `signal` abort 与其它错误照原样抛出。注册 provider `kind: 'job'`。detach 幂等：先以原文 `job-wait plugin unloading` 中止本适配器尚未结束的 job 等待，再恢复 `jobs.wait`（原本是自有属性就还原，否则 `delete`）。
- `attachAgentWaitProvider(ctx, hub)`：硬依赖 `tools`（`ctx.tools.get('wait_agent', agent)`）。`agents` / `on` 可选：缺省时仍可通过 `agent/created` 追新 Agent；存在时 `agents.list()` 覆盖 profile reload 场景。为每个 Agent 找到的 definition 包装 `execute` 记录挂起调用，注册 provider `kind: 'agent-wait'`；取消时用 `agent.inject({ ... source: { kind: 'cordis-host-runner' } })` 投递 `<wait_interrupted>` 备注，让 `wait_agent` 自己醒来，而不是 abort 它（与旧插件一致）。为 preset 晚组装工具保留了最多 3 次、150 ms 递增的 `unref` 重试定时器。detach 恢复 `definition.execute`、清定时器、注销 provider、把 `agentWaitHooked` 置回 `false`。
- 两个适配器在 `ctx` 有 `ctx.inject([...])` 时经 inject 延迟到依赖就绪，否则直接读取传入 `ctx` 的可选依赖，**缺失时静默跳过**并返回 no-op detach；有 `ctx.effect` 时 detach 也会登记到 scope 上。它们**不注册任何新工具**。

### `agentWaitHooked` 的含义

旧插件中它表示「官方 `wait_agent` 适配器当前是否真的包住了至少一个 `wait_agent` definition」——不是「hub 是否加载」。现在由 `attachAgentWaitProvider` 驱动：找到并包住第一个 definition 时置 `true`，detach 时置 `false`。宿主的 state 接口可以原样返回它，表示「对 `wait_agent` 的取消是否真的生效」。

---

## 3. 与旧插件的差异 / 未移植项

1. **HTTP 路由未移植**：`GET /job-wait/state`、`POST /job-wait/cancel`、`x-dsh-job-wait` token 签发、同源校验、请求体读取全部删除；`agent-stop` 的 `/agent-stop/state`、`/agent-stop/set` 同样未移植。这些由宿主（或主会话）负责。
2. **`apply` / `name` / `inject` 导出未移植**：这两个模块不是 Cordis 插件行，不导出插件对象；宿主自己 mount。
3. **`ctx.provide('waitControl', ...)` 未包含**：改由宿主 provide；hub 形状兼容，无需包装。
4. **`cancel()` 返回形状变化**：旧 `waitControl.cancel(selector, reason)` 返回**数字**（总数），HTTP 路由另外返回 `{ ok, cancelled, byKind }`；现在返回 `{ cancelled, cancelledCount, waits }`。宿主的 `session_cancel_wait` 如果仍把返回值当数字用（`cancelledCount > 0`），必须改成展开该对象，并把 `waits` 投影成工具 `output.schema` 允许的字段（只允许 `kind`/`id`/`jobId`/`requestedMs`/`elapsedMs`，`sessionId`/`remainingMs` 等需要剔除）。`byKind` 不再出现。
5. **jobs 服务形状异常不再抛异常**：旧插件在 `ctx.jobs.wait` 不是函数时抛出 `job-wait: ctx.jobs.wait is not a function; the jobs service shape changed`；现在记录一条 warn 后静默跳过，避免拖垮宿主。
6. **卸载时只中止自己创建的 job 等待**（原因原文 `job-wait plugin unloading`）；`agent-wait` 与其它 provider 拥有的等待不主动中止，由各自所有者处理（与旧插件一致）。
7. **计数器拆分**：旧插件 job 与 agent-wait 共用一个 `sequence`；现在每个适配器各自计数（`wait-N` / `agent-wait-N`），跨 kind 可能重号——取消是逐 provider 匹配 id 的，不受影响。
8. **`pause.js` 错误文案保留 `agent-stop:` 前缀**（兼容旧调试/测试），仅模块路径改为 `@qeggs-dev/dsh-session-utils/pause`。
9. **客户端未移植**：`dsh-job-wait` 的工具栏按钮（`client.js`）与 `dsh-agent-stop` 的 composer 开关仍留在旧插件，需要宿主决定是否改指向新服务。
10. **`package.json` 未改**（约束）：包外要用 `import '@qeggs-dev/dsh-session-utils/pause'` / `'/wait-hub'`，需要之后在 `exports` 里登记 `./pause`、`./wait-hub`；宿主在 `apply` 内用相对路径 import 则不受影响。

---

## 4. 测试

```bash
node --test --test-isolation=none tests/pause.test.mjs tests/wait-hub.test.mjs
```

- `tests/pause.test.mjs`：初始状态、`pause` 幂等与多会话、`resume` 释放计数、参数校验、未暂停不挂起、暂停挂起/恢复、多 hold 一次释放、`releaseAll` 全清、abort → `AbortError`（含 `message`/`cause`）、已 abort 立即拒绝、已释放的 hold 忽略后续 abort。
- `tests/wait-hub.test.mjs`：register 校验与重复 kind、注销函数只删自己、`active` 加 kind 且跳过坏 provider、按 `id`/`jobId`/`sessionId`/`all` 取消、`kind` 过滤、`cancel` 结果形状与空结果、原因归一化与拒绝取消的计数、job 适配器（包装、提前返回、caller abort 透传、其它错误透传、detach 释放与还原、缺失 `jobs` 静默跳过、`ctx.inject` 路径）、agent 适配器（按 Agent 包装、注入 `<wait_interrupted>`、已有 Agent、同一 definition 只包一次、缺失 `tools` 跳过、`ctx.inject` 路径、`agentWaitHooked` 前后状态）。
