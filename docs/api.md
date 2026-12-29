# 插件接口（sessionUtils service）

其它 DSH 插件可以通过 Host 服务 `sessionUtils` 触发本插件的操作，或注册自己的会话后端。**同一批操作实现同时供模型工具和插件接口使用**，所以审批策略、审计描述、工作区校验、命名空间路由完全一致。

- 服务名：`sessionUtils`（在插件 `apply` 中 `ctx.provide('sessionUtils', …)`）
- 旧服务：`sessionProviders` 保持不变；`sessionUtils.providers` 是同一注册表的别名，两个入口注册的后端等价。
- 版本：`sessionUtils.version`

## 触发操作

```js
ctx.inject(['sessionUtils'], (scope) => {
  const api = scope.get('sessionUtils')
  return scope.effect(() => {
    // 异步执行，返回和对应工具完全相同的结果（含 purpose）
    void api.execute('session_list', {
      description: '列出会话以挑选目标',   // 必填，审计用，≤500 字符且单行
      limit: 10
    }, {
      agent: myAgent,                    // 必填：发起调用的 Agent（决定作者、权限与审批主体）
      signal: mySignal                   // 可选：AbortSignal
    }).then((value) => {
      // value 与 session_list 工具的返回一致
    })
  })
})
```

约定：

| 字段 | 说明 |
|---|---|
| `name` | 操作名，与工具名一致：`session_list`、`session_send`、`session_archive`、`session_approval_pass` … |
| `args` | 与工具的入参完全一致；`description` 仍由框架强制校验 |
| `options.agent` | 必填。用调用方自己的 Agent（带 `session`）；不传会直接报错，避免用错会话身份 |
| `options.signal` | 可选，取消长操作（如 `session_wait`） |
| `options.callId` | 可选，审批卡需要关联工具调用时传入 |

行为与工具一致：

- 写操作在非 `danger-full-access` 会话仍会弹审批（可在设置页按工具关闭）；
- 工作区、归档、子代理、命名空间等校验一致；
- 结果对象与工具结果相同（含 `purpose`），失败抛 `Error`（英文短句）。

### 发现操作

```js
api.operations()          // ['session_active', 'session_archive', …] 全部操作名
api.describe('session_send')
// { name, description, parameters, output? } 与工具 schema 一致；未知名字返回 undefined
```

插件还注册模型文档入口 `session_utils_docs`（也出现在 `api.operations()` 中）：执行后返回
`{ ok, initialPrompt, skills: [{ name, description, whenToUse? }], purpose }`。同一份概念内容
（`concepts.js` 的 `INITIAL_PROMPT` 与 `CONCEPT_SKILLS`）在 skill 服务存在时通过
`ctx.inject(['skills'], scope => scope.skills.register(...))` 注册为独立运行时 skill，正文由内置
`skill` 工具读取；服务缺失时 docs 工具仍可返回初始提示词与索引。工具本身不读取会话上下文（无需 `callerSession`），
但通过 `api.execute('session_utils_docs', …)` 调用仍按统一约定需要 `options.agent`，并需要 `description`。

工具目录入口 `session_utils_tools` 同样出现在 `api.operations()` 中：只读、无需审批，返回全部插件工具（含未注册/不可用项）、状态与属性，详见 [usage.md](usage.md)。

### 流式搜索接口 `searchStream`

```js
for await (const frame of api.searchStream({ pattern: 'needle', mode: 'context' }, { signal })) {
  // frame.type: 'start' | 'session' | 'progress' | 'done' | 'error'
  if (frame.type === 'done') frame.result // 与 session_search 工具结果相同
}
```

`searchStream(input, { signal })` 接受与 `session_search` 相同的筛选参数（含 `limit` 切片），按发生顺序产出：`start`（`totalSessions`/`pattern`/`mode`/`regex`）、每个匹配会话的 `session`（`index`/`sessionId`/`title?`/`workspace?`/`count`/`matches`，按完成顺序）、`progress`（`completedSessions`/`totalSessions`/`foundMatches`/`scanned`/`unreadable`/`matchedSessions`/`elapsedMs`）、`done`（`result` 与同步工具结果一致）或 `error`（`error`）。调用方 `signal` abort 或提前退出迭代都会中止后台扫描；`session_search` 被设置停用时抛错。

## 注册提供方

`providers` 与 [providers.md](providers.md) 里的 `sessionProviders` 是同一注册表：

```js
const api = ctx.get('sessionUtils')
const report = api.providers.register('relay', {
  title: 'Relay backend',
  async resolve(ref, context) { /* 返回 { id, ... } */ },
  async list(context) { /* … */ },
  async send(context) { /* … */ }
}, { title: 'Relay backend' })
// report = { namespace: 'relay', title, capabilities: ['list', 'send', …] }
```

可用方法：`register`、`unregister`、`get`、`has`、`list`、`namespaces`、`local`。

`providers.local()` 直接返回内置 `local` 后端对象（工具实际调用的同一个对象），便于其它插件复用它组合自己的操作；注册表不存在该命名空间时返回 `undefined`。注册后模型即可用 `relay:<ref>` 寻址；capability 由实现了哪些操作方法自动计算。

## 内置 `ssh-dshcli` 提供方

- 仅在 `dsh-ssh` 插件加载并提供 `dshSsh` 服务时通过 `ctx.inject(['dshSsh'], …)` 注册；服务不可用时该命名空间不存在。
- 实现的操作：`resolve`、`list`、`exists`、`info`、`history`、`send`、`wait`；`send` 调用 `session_send` 的写审批路径，其余为只读。
- 配置字段保存在 `session-utils.json` 的 `providerSettings.sshDshcli = { target, commandPrefix, dshHome }`；设置页接口：
  - `GET /session-utils/api/providers/targets`：转发 dsh-ssh `listTargets()`（返回目标元数据与凭据是否可用，不返回凭据）；
  - `POST /session-utils/api/providers/config`：`{ namespace: "ssh-dshcli", config }`，校验并持久化配置；
  - `POST /session-utils/api/providers/test`：`{ namespace: "ssh-dshcli", config? }`，运行远端 helper 与 `dsh --version`，返回版本与远端会话数；
  - `GET /session-utils/api/providers/sessions?namespace=ssh-dshcli`：调用 provider 的 `list` 供详情页显示远端会话；
  - `POST /session-utils/api/providers/remove`：移除第三方提供方；内置 `local` / `ssh-dshcli` 返回 400。
- `session_list` 新增可选参数 `namespace`，非 `local` 时调用对应 provider 的 `list`（见 [usage.md](usage.md)）。

## 错误语义

| 情况 | 表现 |
|---|---|
| 未知操作名 | `Error: Unknown session-utils operation "…"`，附全部可用操作名 |
| 缺 `args` 或不是对象 | `Error: … requires an argument object` |
| 缺 `options.agent` | `Error: … requires the caller's Agent in options.agent` |
| `description` 缺失/非法 | 与工具相同：`description is required` 等 |
| 操作内部失败 | 原样抛错，不吞异常 |

## UI 接口（只读搜索、Total 用量与会话管理）

Client 半侧的专属管理面板除直接使用 DSH 官方 Workspace Controller 与 Session Controller 外，还通过本插件 Host 的 `POST /session-utils/api/search` 与流式 `POST /session-utils/api/search/stream` 提供搜索框接口：先用同源浏览器准入的 `GET /session-utils/api/token` 取页面令牌，再在 POST 上携带 `x-dsh-session-utils` 与 JSON 请求体（`pattern` 必填、默认按普通文本搜索；可选 `regex`（默认 false，true 时把 pattern 当正则表达式）、`mode` / `workspace_id` / `case_sensitive` / `include_archived` / `include_subagents` / `limit` 等）。两者与 `session_search` 共用同一搜索核心和结果结构，只接受 8 种 `mode`，需要浏览器准入、同源 Origin 与页面令牌，不修改任何会话；`/api/search/stream` 以 SSE 依次推送 `start` / `session` / `progress` / `done` / `error` 帧，请求体与鉴权相同，客户端断开即中止扫描。面板与输入区功能另外通过 `GET /session-utils/api/capabilities` 获取工具注册/审批状态：工具未注册/停用时功能不可用（Host 路由返回 409），工具开启审批时先二次确认再带 `confirm` 请求（Host 路由未确认返回 428）。输入框 Total 用量面板另有只读 `GET /session-utils/api/usage?session_id=<id>`：同样用 `GET /session-utils/api/token` 取令牌并在请求头带 `x-dsh-session-utils`，与 `session_total_usage` 共用 `collectSessionUsageTree()` 聚合核心，返回 `main`、`subagents`（`sessions` / `recorded` / `pending` / `running` / `tokens`）、`scope` 与 `totals`；缺 `session_id` 返回 400，未知/不可读会话返回 404，错误令牌返回 403。它只读日志、不审批、不修改任何会话，也不注册给模型。工作区生命周期与基础会话动作（重命名/置顶/归档/标记已读）使用 DSH Client 的 `ctx.workspaces`、`ctx.uiWorkspace`、`ctx.uiSession.sessionStatus`、`ctx.sessions` 官方授权通道；管理弹窗的其余能力使用页面令牌保护的 `GET /session-utils/api/session/detail`、`GET /session-utils/api/session/models` 与 `POST /session-utils/api/session/action`（取消/强停/继续/等待/队列/模型/权限/移动/移出/排序/分叉/导出/压缩/删除），详见 [panel.md](panel.md)。完整 UI 行为与请求/响应说明见 [panel.md](panel.md)。

## 与工具的关系

工具注册时包装过的 `execute`（校验 description、记录 purpose、审批卡关联）就是接口调用的入口；`sessionUtils.execute` 只是把它以「调用方 Agent」身份跑一遍。因此不存在第二套实现，新增工具时会自动出现在接口里。
