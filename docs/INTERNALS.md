# Internals

Implementation notes for candidate drift, service access, member lists, Lead resolution, the isolated harness, and the bridge internals.

### Candidate drift: automatic vs. manual

The candidate is built at review time, but the merge happens after the tests; the target usually advances in between. The host sweep (not the worker) handles drift:

- **Base-only drift** (target moved, the branch head still equals the verified commit): the sweep rebuilds the candidate against the current target head and merges it directly. Evidence records "only the base changed, diff identical to the verified commit"; **no new review or test round** is created.
- **Build-time conflict**: a candidate that conflicts with the target is no longer thrown back as candidate-conflict. The card is marked candidate-stale with the conflicted file list and rebuilt automatically; a second conflict becomes needs-rebase (file list kept) and waits for the worker/Lead, while other cards keep running.
- **Changed content** (the branch moved past the verified commit): the drift is never merged blindly. The card is marked candidate-stale ("diff changed") and refreshMerge re-opens review, so review + tests run again.
- **Known boundary**: automatic drift detection only recognises real hex commit bases; synthetic labels such as "base-sha" in fixtures or hand-written boards keep the historical behaviour. Real repositories always carry hex commits.
- The conflicted files are kept in the task's waitingDetail, so the panel can show exactly why a card is waiting.

### Service access rules (Cordis activation guard)

Cordis THROWS when a plugin reads a service it did not declare in `inject`. A bare `ctx.agent` read once killed the whole task-center row (tool missing, routes 404) while every test stayed green, because the test context was a plain object. The rules:

- **Declared services** (`inject = ['fs', 'sandboxPolicy', 'tools', 'webServer']`) may be read directly.
- **Every other service** is read through `ctx.get(name)` or the guarded `optionalContextValue` helper (try/catch), and `serviceOf(injected, name)` also guards its property read.
- **Optional identity** (`agent`, `sessionId`, `session`) is never injected: the guarded helper returns `null` when the host cannot provide it, instead of dragging the row down.
- Optional feature services (`skills`, `systemPrompt`, `agents`, `agentTeams`, `subagents`, `subprocess`) are requested with `ctx.inject([name], ...)` or `ctx.get(name)` and only used when present.
- **Tests use a strict ctx** (`createStrictCtx` in `scripts/test/support/fixtures.mjs`): reading an undeclared property throws the same Cordis message, so this class of bug fails in the suite.
- **Activation failures are diagnostics, not silence**: apply errors and load failures are appended to `~/.dsh/godot-bridge/activation-error.log` (override with `GODOT_BRIDGE_ACTIVATION_LOG`) and reported through `ctx.logger.error`.

### Three member lists: which one the panel renders

- `team.members` — the **requesting session's own team** (Lead + roster, with `project`, `projectRoot` and `matchesSession` relative to the requesting session's project). The panel member table, the roles view and the drawer name resolution read THIS list.
- `teams` — host-wide diagnostic inventory of every Lead/roster slot. Rows whose slot project is not the requesting session's project carry `matchesSession: false` and render as "leftover instance (from X)".
- `agents.inventory` — host-wide, read-only agent list (`id/name/role/session/project/matchesSession`). Display-only; it is never mixed into the member table.

`agents.members` stays as a compatibility alias of the session-scoped member list, but new panel code should use `team.members`.

### Lead resolution: session or explicit `resolveAnyLead`

Authority code (dispatch, verdicts, merge, role provisioning) must resolve a Lead with `resolveLead(ctx, { sessionId })`. A bare `resolveLead(ctx)` throws on purpose: "the first Lead" silently picked the wrong team twice and broke dispatch and verdicts.

- `resolveLead(ctx, { sessionId })` — the only authority form; resolves inside that session's team.
- `resolveAnyLead(ctx)` — explicit **read-only / display / preflight** lookup (worker-pool inventory, preview names, diagnostics). It must never gate a permission, a dispatch or a verdict.
- A static test scans `plugin/task-center/*.mjs` and fails on any bare `resolveLead(ctx)`, printing file and line.

## Isolated DSH test harness

The task center also ships a real-DSH smoke for the candidate plugin: `plugin/task-center/harness.mjs` starts a **disposable DSH instance** and proves that the candidate loads and answers — without touching the production profile, session or port. Only the tester role (or the user) drives it through `task_center` `harnessStart` / `harnessStatus` / `harnessSmoke` / `harnessRestart` / `harnessStop`; `POST /godot-bridge/task-center/action` exposes the same actions to the GUI.

One `harnessStart` creates, under a single OS-temp root that `harnessStop` removes:

- its own `DSH_HOME` (`<root>/home`) and a fresh `web` profile, with the candidate plugin installed via `dsh plugin --profile web add <candidatePlugin>`;
- its own copy of the project (`<root>/project`, without `.git`, `.worktrees`, `node_modules`, `dist`, `coverage`);
- its own free port from `portBase` (a configured `productionPort` is never a candidate) and a fresh web process token.

### Configuration

`<project>/.agents/test-harness.json` holds machine-local paths (like the module's default `dshSource`); every field is optional and `DSH_TEST_HARNESS_*` environment variables win:

| Field | Env | Meaning |
| --- | --- | --- |
| `dshSource` | `DSH_TEST_HARNESS_SOURCE` | DSH checkout whose `package.json` version is compared with the running install |
| `dshCommand` | `DSH_TEST_HARNESS_DSH` | The CLI executable (`argv[0]`). It is spawned **without a shell**, so an absolute path containing spaces is fine; a `.cmd` shim is not — point at the real executable |
| `dshArgs` | `DSH_TEST_HARNESS_DSH_ARGS` | Prefix argv for that executable, e.g. `["--import", "<tsx loader>", "<checkout>/apps/cli/src/bin.ts"]` or `["<checkout>/apps/cli/lib/bin.js"]`. The env form is a JSON array |
| `dshEnv` | `DSH_TEST_HARNESS_DSH_ENV` | Extra environment for both CLI calls (JSON object). `DSH_HOME`/`DSH_PROFILE` are always set per instance |
| `candidatePlugin` | `DSH_TEST_HARNESS_CANDIDATE` | Package installed into the test profile; defaults to this package |
| `profile` | `DSH_TEST_HARNESS_PROFILE` | Profile name (default `web`) |
| `portBase` / `portRange` | `DSH_TEST_HARNESS_PORT_BASE` / `…_PORT_RANGE` | Port search window (default 39000 + 100) |
| `healthPath` / `healthTimeoutMs` / `healthIntervalMs` | matching `…_HEALTH_*` | Readiness probe and its budget |
| `installTimeoutMs` / `stopTimeoutMs` | `DSH_TEST_HARNESS_INSTALL_TIMEOUT_MS` / `…_STOP_TIMEOUT_MS` | `dsh plugin add` budget and terminate/wait budget |
| `productionPort` / `productionVersion` | `DSH_TEST_HARNESS_PRODUCTION_PORT` / `…_PRODUCTION_VERSION` | The port to never take, and an explicit production version override |

### The web contract it speaks

A real `dsh web` is **token-gated**: the launcher prints `dsh web: http://127.0.0.1:<port>/?token=<one-shot>`; that URL answers **303 + Set-Cookie**, and `/` answers 401 without the cookie. Node's `fetch` keeps no cookie jar, so the harness copies the token out of the collected stdout, performs the exchange itself and then polls health/page with the cookie. The task-center plugin routes are not gated, so the smoke reaches them directly. Production version detection is explicit config → `DSH_VERSION` → a packaged manifest → the Electron `app.asar` header (plain `fs` cannot follow a path *through* an asar); when none answers, the result is `unknown` and the smoke **fails** rather than passing.

### Visual verification

The isolated instance is also the place where panel/UI work is verified against real renders — the production page is never used for screenshots. `harnessStatus` mirrors `port`, `token`, `url` and `cookie` at the top level so a screenshot tool can be pointed straight at the instance without digging into the nested record:

1. `harnessStart` (tester or user) and take `url` — `http://127.0.0.1:<port>/?token=<one-shot>` — plus `cookie`.
2. Open the page: the token URL answers 303 + `Set-Cookie`, and the plugin panel is what loads behind it.
3. Navigate with stable selectors: click `[data-panel="task-center"]`, wait for `[data-panel-root="task-center"]`, switch with `[data-view="board|queue|workers|status|roles"]`, and inside roles with `[data-roles-tab="worker|tester|reviewer"]` / `[data-roles-pane="raw|injected"]`. Task detail overlays are marked `[data-detail]`.
4. Capture at 1440×900. Every screenshot tool that opens a fresh page loses the panel's in-memory view, so re-walk the navigation prefix for **each** shot; write shots to a normal (non-hidden) directory.
5. `harnessStop` when done.

A first-launch dialog may sit in front of the panel: close the "preview / continue" variant with `click text="继续"`, or focus-then-Escape the login variant with `click text="开始使用"; key Escape`. See `.agents/notes/design/visual-check.md` for the full runbook.

### Real smoke evidence (this workspace)

The source checkout at `J:\workspace\HARNESS\deepseek-harness` is `0.2.1-rc.2`, but its built `apps/cli/lib` predates the multi-patch bundle manifest (`@deepseek-ai/dsh-web-app` declares an array `dsh.bundle.patch`), so `node apps/cli/lib/bin.js --profile web` dies in `loadProfileDirectory`; the source-through-tsx variant also hits that checkout's missing `semver`. `.agents/test-harness.json` therefore drives the **installed runtime CLI** explicitly — the same entry the desktop app's own `dsh.cmd` uses — so no PATH shim (the broken `npm\dsh.ps1`) is involved. After a successful `pnpm run build` in that checkout, `dshCommand: "node"` plus `dshArgs: ["<checkout>/apps/cli/lib/bin.js"]` is the simpler choice.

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

Isolation checks run around that sequence: the nested port has no listener after stop, the temp root is removed, the production port still answers, the production `~/.dsh/profiles` mtimes are unchanged and no instance process survives (`netstat`/process sweep). A version mismatch (or an unverifiable version) makes `harnessSmoke` return `ok:false, code:"version-mismatch"` naming both sides; an unreachable instance returns `health-timeout` with the last health status and log tail — never a pass.

## How it works

```
DSH session
  └─ godot-bridge (Host plugin)
       ├─ godot_run_project ──────► subprocess.spawn(Godot -d --path <project>)
       ├─ godot_get_debug_output ─► collect-mode output (incremental offsets)
       └─ godot_command / godot_screenshot / godot_ping
            └─ subprocess.spawn(node -e <bridge> <command> <paramsJson>)
                 └─ TCP 127.0.0.1:9090 ◄── in-game McpInteractionServer autoload
```

- The in-game protocol (`{command, params, id}` + newline) is **identical** to godot-mcp, so the game side and any existing workflows keep working.
- Each command spawns a one-shot `node -e` bridge that connects, sends one line, prints the first response line, and exits. The game server is single-connection/single-command (`_busy`), so short-lived connections are a perfect fit.
- Spawning uses the harness's raw `subprocess` service (not the sandboxed shell executor), so Godot can write its `user://` files without the DSH file sandbox killing it (see Pitfalls).
