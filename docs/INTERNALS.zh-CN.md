# 深入实现

候选漂移、服务访问、成员清单、Lead 解析、隔离 harness 与 Bridge 内部实现。

### 候选漂移：哪些自动处理，哪些仍需人工

候选在评审时构建，合并却发生在测试通过之后，中间目标分支几乎总会前进。漂移由宿主 sweep（不是 worker）处理：

- **仅 base 漂移**（目标前进，分支 head 仍等于已验证提交）：sweep 以当前 target head 重建候选并直接合并，evidence 记「仅 base 变化，diff 与已验证提交一致」，**不新增评审/测试轮次**。
- **构建期冲突**：候选与目标冲突时不再直接抛 candidate-conflict，而是把卡片标为 candidate-stale 并附冲突文件清单，自动重建；再次冲突升级为 needs-rebase（保留文件清单），等待 worker/Lead 处理，**不阻塞其他卡**。
- **内容变化**（分支超过已验证提交）：绝不盲目合并；卡片标 candidate-stale（diff changed）并走 refreshMerge 重开评审，重新评审 + 测试。
- **已知边界**：自动漂移判定只认真实 hex commit base；夹具/手写板里的 "base-sha" 之类标签保持旧行为。真实仓库始终是 hex commit。
- 冲突文件写入卡片的 waitingDetail，面板可以直接显示等待原因。

### 服务访问规则（Cordis 激活守卫）

Cordis 规定：**未在 `inject` 中声明的服务，读取即抛异常**。曾经的 `ctx.agent` 裸读让整行任务中心静默死亡（工具消失、接口 404），而测试全绿——因为测试 ctx 是普通对象。规则：

- **inject 声明的服务**（`fs`、`sandboxPolicy`、`tools`、`webServer`）可以直接读。
- **其它服务**一律通过 `ctx.get(name)` 或带 try/catch 的 `optionalContextValue` 读取；`serviceOf(injected, name)` 的属性读取也有守卫。
- **可选身份**（`agent`、`sessionId`、`session`）不进 inject：拿不到就返回 `null`，绝不拖死整行。
- 可选能力服务（`skills`、`systemPrompt`、`agents`、`agentTeams`、`subagents`、`subprocess`）用 `ctx.inject([name], ...)` 或 `ctx.get(name)`，存在才用。
- **测试使用严格 ctx**（`scripts/test/support/fixtures.mjs` 的 `createStrictCtx`）：读未声明属性会抛同样的 Cordis 错误，这类 bug 会在测试里失败。
- **激活失败可见**：apply 失败与模块加载失败都会追加到 `~/.dsh/godot-bridge/activation-error.log`（可用 `GODOT_BRIDGE_ACTIVATION_LOG` 覆盖），并通过 `ctx.logger.error` 上报。

### 三份成员清单：面板该用哪一份

- `team.members` —— **请求会话自己的团队**（Lead + roster，带 `project`、`projectRoot`，以及相对请求会话项目的 `matchesSession`）。面板成员表、角色页与抽屉的名字解析都读这一份。
- `teams` —— 全宿主诊断清单（每个 Lead 及其槽位）。槽位项目不是请求会话项目时 `matchesSession: false`，面板渲染为「遗留实例（来自 X）」。
- `agents.inventory` —— 全宿主只读 agent 清单（`id/name/role/session/project/matchesSession`），仅用于展示，绝不混入成员表。

`agents.members` 保留为会话成员列表的兼容别名，新面板代码请用 `team.members`。

### Lead 解析：按会话，或显式 \`resolveAnyLead\`

权限路径（派发、裁决、合并、角色 provision）必须用 `resolveLead(ctx, { sessionId })` 在调用者/卡片的会话内解析 Lead。裸 `resolveLead(ctx)` 会直接抛错：历史上“第一个 Lead”两次静默选错团队，导致派发挂错和裁决被拒。

- `resolveLead(ctx, { sessionId })` —— 唯一的权限形式，按会话解析。
- `resolveAnyLead(ctx)` —— 显式的**只读/展示/预检**用途（worker 池清单、预览名、诊断），禁止用于权限、派发或裁决。
- 静态测试会扫描 `plugin/task-center/*.mjs`，出现裸 `resolveLead(ctx)` 即失败并打印文件与行号。

## 隔离 DSH 测试 harness

任务中心同时提供「真实 DSH 冒烟」：`plugin/task-center/harness.mjs` 启动一个**用完即弃的 DSH 实例**，证明候选插件能装、能加载、能应答，而完全不碰生产 profile、会话与端口。只有 tester 角色（或用户）能通过 `task_center` 的 `harnessStart` / `harnessStatus` / `harnessSmoke` / `harnessRestart` / `harnessStop` 驱动；`POST /godot-bridge/task-center/action` 对 GUI 暴露同一组动作。

一次 `harnessStart` 会在同一个系统临时根目录下创建（`harnessStop` 会整个删除）:

- 独立的 `DSH_HOME`（`<root>/home`）与全新的 `web` profile，候选插件由 `dsh plugin --profile web add <candidatePlugin>` 装入；
- 独立的项目副本（`<root>/project`，不含 `.git`、`.worktrees`、`node_modules`、`dist`、`coverage`）；
- 从 `portBase` 起挑一个空闲端口（配置的 `productionPort` 永不入选），以及全新的 web 进程 token。

### 配置

`<project>/.agents/test-harness.json` 保存机器本地路径（与模块默认的 `dshSource` 同类）；所有字段可选，`DSH_TEST_HARNESS_*` 环境变量优先：

| 字段 | 环境变量 | 含义 |
| --- | --- | --- |
| `dshSource` | `DSH_TEST_HARNESS_SOURCE` | 用于与运行中安装版比版本的 DSH checkout |
| `dshCommand` | `DSH_TEST_HARNESS_DSH` | CLI 可执行文件（`argv[0]`）。**不经 shell** 启动，因此带空格的绝对路径可用，但 `.cmd` 不行——请指向真正的可执行文件 |
| `dshArgs` | `DSH_TEST_HARNESS_DSH_ARGS` | 该可执行文件的前置参数，如 `["--import", "<tsx loader>", "<checkout>/apps/cli/src/bin.ts"]` 或 `["<checkout>/apps/cli/lib/bin.js"]`；环境变量形式是 JSON 数组 |
| `dshEnv` | `DSH_TEST_HARNESS_DSH_ENV` | 两次 CLI 调用的额外环境（JSON 对象）。每个实例的 `DSH_HOME`/`DSH_PROFILE` 始终单独设置 |
| `candidatePlugin` | `DSH_TEST_HARNESS_CANDIDATE` | 装入测试 profile 的包，默认是本包 |
| `profile` | `DSH_TEST_HARNESS_PROFILE` | profile 名（默认 `web`） |
| `portBase` / `portRange` | `DSH_TEST_HARNESS_PORT_BASE` / `…_PORT_RANGE` | 端口搜索区间（默认 39000 + 100） |
| `healthPath` / `healthTimeoutMs` / `healthIntervalMs` | 对应的 `…_HEALTH_*` | 就绪探测与预算 |
| `installTimeoutMs` / `stopTimeoutMs` | `DSH_TEST_HARNESS_INSTALL_TIMEOUT_MS` / `…_STOP_TIMEOUT_MS` | `dsh plugin add` 预算与 terminate/等待预算 |
| `productionPort` / `productionVersion` | `DSH_TEST_HARNESS_PRODUCTION_PORT` / `…_PRODUCTION_VERSION` | 永不占用的端口，以及显式的生产版本覆盖 |

### 它遵守的 web 契约

真实 `dsh web` 带 token 鉴权：launcher 打印 `dsh web: http://127.0.0.1:<port>/?token=<一次性>`；该 URL 返回 **303 + Set-Cookie**，而 `/` 在没有 cookie 时返回 401。Node 的 `fetch` 没有 cookie jar，因此 harness 先从头日志里取出 token、自行完成交换，再用 cookie 探测 health/页面。任务中心插件路由不鉴权，smoke 直接访问。生产版本探测顺序：显式配置 → `DSH_VERSION` → 打包目录里的 manifest → Electron `app.asar` 头部（普通 `fs` 无法穿过 asar 路径）；都拿不到时结果为 `unknown`，smoke **失败**而不是算通过。

### 视觉验证

隔离实例同时也是 UI/面板工作「对真实渲染」验收的地方——截图绝不用生产页面。`harnessStatus` 在顶层直接镜像 `port`、`token`、`url` 与 `cookie`，截图工具可以直接拿到实例地址，不必翻嵌套记录：

1. `harnessStart`（tester 或用户），取 `url`（`http://127.0.0.1:<port>/?token=<一次性>`）与 `cookie`。
2. 打开页面：token URL 返回 303 + `Set-Cookie`，后面加载的就是插件面板。
3. 用稳定选择器导航：点 `[data-panel="task-center"]`，等 `[data-panel-root="task-center"]`，用 `[data-view="board|queue|workers|status|roles"]` 切页签，角色页内用 `[data-roles-tab="worker|tester|reviewer"]` / `[data-roles-pane="raw|injected"]`；任务详情浮层带 `[data-detail]`。
4. 按 1440×900 截图。每次开新页面的截图工具都会丢掉面板的内存态，所以**每一张**都要重走一遍导航前缀；输出放在普通（非隐藏）目录。
5. 结束时 `harnessStop`。

首次启动可能有一个弹窗挡在面板前面：预览版用 `click text="继续"`；登录版先聚焦再 Escape（`click text="开始使用"; key Escape`）。完整流程见 `.agents/notes/design/visual-check.md`。

### 真实冒烟证据（本工作区）

`J:\workspace\HARNESS\deepseek-harness` 的版本是 `0.2.1-rc.2`，但其已构建的 `apps/cli/lib` 早于多 patch 的 bundle manifest（`@deepseek-ai/dsh-web-app` 的 `dsh.bundle.patch` 是数组），因此 `node apps/cli/lib/bin.js --profile web` 会在 `loadProfileDirectory` 里报错退出；改走 tsx 跑源码又缺该 checkout 未安装的 `semver`。所以 `.agents/test-harness.json` 直接驱动**安装版运行时 CLI**（与桌面应用自己的 `dsh.cmd` 同一条入口），完全不依赖 PATH 上那个坏掉的 `npm\dsh.ps1` 壳。若该 checkout 重新 `pnpm run build`，更简单的写法是 `dshCommand: "node"` 加 `dshArgs: ["<checkout>/apps/cli/lib/bin.js"]`。

```text
POST …/action {"action":"harnessStart","project":"J:\…\godot-bridge"}
{"ok":true,"status":"running","port":39000,
 "home":"C:\Users\…\Temp\godot-bridge-harness-Uid58s\home",
 "projectCopy":"C:\Users\…\Temp\godot-bridge-harness-Uid58s\project",
 "profile":"web","pluginInstalled":true,
 "sourceVersion":"0.2.1-rc.2","productionVersion":"0.2.1-rc.2","versionStatus":"match",
 "token":"<printed>","cookie":true,"healthUrl":"http://127.0.0.1:39000/"}

POST …/action {"action":"harnessSmoke"}
{"ok":true,"versionStatus":"match",
 "checks":{"page":{"ok":true,"status":200,"html":true,"token":true,"cookie":true},
           "health":{"ok":true,"status":200},
           "pluginRow":{"ok":true,"status":200},
           "taskCenterAction":{"ok":true,"status":200}}}

POST …/action {"action":"harnessStop"}
{"ok":true,"stopped":true,"processExited":true}
```

整个序列前后还会校验隔离边界：stop 后嵌套端口无监听、临时根目录已删除、生产端口仍可访问、生产 `~/.dsh/profiles` 的 mtime 未变、没有实例进程残留（`netstat`/进程扫描）。版本不匹配（或无法确定）时 `harnessSmoke` 返回 `ok:false, code:"version-mismatch"` 并同时给出两侧版本；实例不可达则返回 `health-timeout` 附带最后的 health 状态与日志尾巴——绝不算通过。

## 工作原理

```
DSH 会话
  └─ godot-bridge（Host 插件）
       ├─ godot_run_project ──────► subprocess.spawn(Godot -d --path <project>)
       ├─ godot_get_debug_output ─► collect 模式输出（增量 offset）
       └─ godot_command / godot_screenshot / godot_ping
            └─ subprocess.spawn(node -e <bridge> <command> <paramsJson>)
                 └─ TCP 127.0.0.1:9090 ◄── 游戏内 McpInteractionServer autoload
```

- 游戏内协议（`{command, params, id}` + 换行）与 godot-mcp **完全一致**，游戏侧与既有工作流无需任何改动。
- 每条命令拉起一个一次性 `node -e` 桥：连接 → 发一行 → 打印第一行响应 → 退出。游戏服务器是单连接/单命令（`_busy`），短连接模型完美匹配。
- 通过 harness 的**原始 `subprocess` 服务**启动（而非受沙箱限制的 shell 执行器），Godot 得以正常写 `user://` 文件，不会被 DSH 文件沙箱杀掉（见"坑"）。
