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

## 开发自测

`scripts/lib/harness.mjs` 仅供开发自测。通过 `DSH_TEST_HARNESS_SOURCE` 或 `.agents/test-harness.json` 的 `dshSource` 指定本地 DSH 源码。安装包不包含该管理器，默认工具不提供 `harness*` 动作。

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
