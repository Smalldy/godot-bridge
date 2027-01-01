/**
 * godot-bridge — DSH ↔ Godot 运行时控制桥（标准 DSH 插件形态）
 * ==============================================================
 * 标准 DSH 插件：命名导出 name / inject / apply，工具经官方
 * @deepseek-ai/dsh-tools 的 defineTool 构造，通过 ctx.tools.register 注册。
 * 通过 `dsh plugin add` 安装（bundle 装进 profile 的 node_modules，
 * harness 启动时 heal 共享 @deepseek-ai/* 依赖层，因此可以正常 import）。
 *
 * 组合行（bundle cordis.patch.yml）：
 *   - id: tool-godot-bridge
 *     name: godot-bridge
 *
 * 配置（官方 cordis Config，面向用户）：
 *   godotPath —— Godot 可执行文件完整路径，可选、面向用户。Godot 是便携
 *   exe，可能位于任意位置，因此插件作者/部署层不预设该路径（cordis.patch.yml
 *   的 row config 留空）。该字段为 volatile：DSH ≥ 0.2 会把它投影到设置文档，
 *   由浏览器半 client/client.js 注册组合包页上的配置区（keyed slot
 *   `plugins.bundle.config`，以包名 `godot-bridge` 为键），因此插件页
 *   godot-bridge 卡片页上直接出现 `Godot 可执行文件路径` 字段；表单写入经设置
 *   服务落到与本插件工具 godot_set_engine_path 相同的 profile cordis.patch.yml
 *   层（立即生效、无需重启）。DSH 0.1.6–0.1.x 已有该 slot，但没有表单服务，
 *   因此浏览器半注入不到 configForms 时不注册，行为与没有 GUI 字段时一致。
 *   DSH 0.1.x 上插件侧走旧的 settings.register 作用域兜底。未设置时 Godot 相关
 *   工具回退到从 PATH 解析 `godot`，再失败才返回指引。语义校验（路径存在）由
 *   写入工具 godot_set_engine_path 在写前承担，而非 apply 里 throw。
 * 工具参数 godot_path 优先于配置值，其次 PATH 解析兜底。
 */

import { defineTool as defineToolOfficial } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { runHeadless } from './headless.mjs'
import { projectFiles } from './project-files.mjs'
import { settingsOf, setSetting, editInput, editPresets, serializeGodotValue } from './project-config.mjs'
import { buildConfig } from './config-schema.mjs'
import {
  buildLaunchArgv,
  classifyDebuggerExit,
  classifyProbe,
  debuggerNote,
  debuggerRecoveryPlan,
  detectDebuggerTrap,
  evalTimeoutResult,
  launchEnv,
  logSizeWarning,
  parseDebuggerTrace,
} from './debug-guard.mjs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'godot-bridge'

export const inject = ['subprocess', 'tools', 'fs', 'sandboxPolicy']

/**
 * Runtime configuration schema (official cordis Config).
 * `godotPath` is USER-facing and OPTIONAL: Godot is a portable exe that can
 * live anywhere, so the plugin author never presets it (cordis.patch.yml stays
 * empty). The field is volatile: DSH >= 0.2 projects it into the settings
 * document, and the browser half (client/client.js) registers the bundle's
 * configuration section (keyed slot `plugins.bundle.config`, keyed by the
 * package name), which is what puts the `Godot engine path` field on the
 * godot-bridge card's page of the Plugins page. Form saves go through the
 * settings service into the SAME profile cordis.patch.yml layer this plugin's
 * godot_set_engine_path tool writes, applied immediately. When unset,
 * Godot-needing tools fall back to resolving `godot` on PATH. (Plain ESM — no
 * TS interface.)
 */
// `godotPath` is VOLATILE when the host supports it. Build the exported
// Config through the injectable helper so an older schemastery copy cannot
// throw at import; the live value is read through the frozen { get() } ref.
const runtimeConfig = buildConfig(Schema)
const supportsVolatile = runtimeConfig.supportsVolatile
export const Config = runtimeConfig.Config

export function apply(ctx, config) {
  const subprocess = ctx.subprocess
  const tools = ctx.tools
  if (subprocess === undefined || tools === undefined) return

  const PORT = 9090
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  function delay(ms, signal) {
    return sleep(ms, undefined, { signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal })
  }

  if (!supportsVolatile) {
    try {
      ctx.logger.warn('[godot-bridge] schemastery.volatile is unavailable. Configuration changes may require a reload.')
    } catch (e) {}
  }

  // ── engine-path configuration (user-owned) ─────────────────────────────
  // godotPath is OPTIONAL and user-owned. Godot is a portable exe that can live
  // anywhere, so neither the plugin author nor the deployment presets a path.
  // DSH 0.2 removed `settings.register`; configuration lives in this plugin's
  // Config and is persisted through @deepseek-ai/dsh-config-editor, which
  // rewrites the active profile's cordis.patch.yml and reconciles the Loader.
  // A missing service degrades to guidance and never disables the pure-file
  // tools. When unset, Godot-needing tools fall back to resolving `godot` on
  // PATH.
  function readField(value) {
    return value && typeof value.get === 'function' ? value.get() : value
  }
  let migrationAttempted = false
  let engineWriter = null
  function current() {
    return config
  }
  ctx.inject(['configEditor'], function (cctx) {
    try {
      const editor = cctx.configEditor
      if (!editor || typeof editor.edit !== 'function') return
      engineWriter = async function (p) {
        const own = ctx.fiber && ctx.fiber.entry ? ctx.fiber.entry : null
        const rows = typeof editor.entries === 'function' ? editor.entries() : []
        const entry = rows.find(function (row) { return row === own })
          || rows.find(function (row) { return row && row.options && row.options.name === 'godot-bridge' })
        if (!entry) {
          throw new Error('cannot locate this plugin\'s configuration entry (a home patch or command-line overlay may own it); set `godotPath` by hand in the `tool-godot-bridge` row config of the profile\'s cordis.patch.yml instead')
        }
        await editor.edit(entry, function (previous) {
          return Object.assign({}, previous, { godotPath: p })
        })
      }
      // Runs after engineWriter is set, so the restore goes through the same
      // writer (and the same profile-patch path) as an explicit tool call.
      restoreLegacyGodotPath()
    } catch (e) {
      try { ctx.logger.warn('[godot-bridge] configEditor wiring skipped: ' + String((e && e.message) || e)) } catch (e2) {}
    }
  })

  const GODOT_PATH_GUIDANCE = 'No Godot executable configured. Set the engine path on the godot-bridge plugin page, call godot_set_engine_path, or pass godot_path.'

  // ── legacy-config migration ─────────────────────────────────────────────
  // DSH 0.2 imports a leftover settings.yaml by plugin ENTRY ID, and this
  // plugin's row id is `tool-godot-bridge` while the 0.1.x section was named
  // `godot-bridge` — so a path configured before the upgrade is silently NOT
  // carried over. That matters because the fallback is `godot` on PATH, which
  // is typically a version-manager shim (this plugin's own tool docs warn
  // against shims): the plugin would quietly run a different engine build than
  // the one the user configured. So the recorded value is read here and written
  // back into the runtime that actually owns the setting — see
  // restoreLegacyGodotPath below, plus the warning in resolveGodotPath for the
  // case where the restore could not be performed.
  function legacySettingsFiles() {
    const files = []
    try { files.push(join(homedir(), '.dsh', 'settings.yaml.imported')) } catch (e) {}
    try { files.push(join(homedir(), '.dsh', 'settings.yaml')) } catch (e) {}
    if (process.env.DSH_HOME) files.push(join(process.env.DSH_HOME, 'settings.yaml.imported'))
    return files
  }
  function findLegacyGodotPath() {
    for (const file of legacySettingsFiles()) {
      if (!file || !existsSync(file)) continue
      try {
        // Section-style lookup: a `godot-bridge:` line followed by an indented
        // `godotPath:` key. Avoids a YAML dependency for one optional hint.
        const section = readFileSync(file, 'utf8').match(/^godot-bridge:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m)
        if (!section) continue
        const value = section[1].match(/^[ \t]+godotPath:[ \t]*(.+?)[ \t]*$/m)
        if (value && value[1].trim().length > 0) {
          return { path: value[1].trim().replace(/^['"]|['"]$/g, ''), file }
        }
      } catch (e) {}
    }
    return null
  }

  // One-shot repair of the drop described above: when this runtime has no
  // configured path and a pre-0.2 file still records one, write it back through
  // the same writer godot_set_engine_path uses, so the value is restored where
  // this runtime actually reads it (and, through the profile-patch write path,
  // takes effect without a restart). Only ever fills an EMPTY field: an
  // explicit runtime value is the user's current intent and is never replaced
  // by a stale file. Best-effort: a rejected write leaves the PATH fallback
  // (plus the warning in resolveGodotPath) exactly as before.
  async function restoreLegacyGodotPath() {
    if (migrationAttempted) return
    migrationAttempted = true
    try {
      const c = current()
      const raw = c ? readField(c.godotPath) : ''
      if (typeof raw === 'string' && raw.trim().length > 0) return
      const legacy = findLegacyGodotPath()
      if (!legacy || !legacy.path || !existsSync(legacy.path)) return
      if (!engineWriter) return
      await engineWriter(legacy.path)
      try {
        ctx.logger.info(
          '[godot-bridge] restored the engine path recorded in ' + legacy.file
          + ' ("' + legacy.path + '"): DSH 0.2 migrates that file by plugin entry id '
          + 'and this plugin\'s row id is "tool-godot-bridge", so the value was not carried over.',
        )
      } catch (e) {}
    } catch (e) {
      try {
        ctx.logger.warn(
          '[godot-bridge] could not restore the pre-0.2 engine path; run godot_set_engine_path to set it. '
          + String((e && e.message) || e),
        )
      } catch (e2) {}
    }
  }

  // ── update notice state (manual checks only) ──────────
  // The installed version comes from this bundle's own package.json; the
  // "latest" version is fetched from the repo's main branch package.json.
  // Forks: point `repository` in package.json at the fork and the check
  // follows it automatically (fallback: Smalldy/godot-bridge).
  let INSTALLED_VERSION = null
  let UPDATE_SOURCE = 'Smalldy/godot-bridge'
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
    if (pkg && typeof pkg.version === 'string') INSTALLED_VERSION = pkg.version
    const repo = pkg && pkg.repository
    const repoUrl = typeof repo === 'string' ? repo : (repo && repo.url)
    if (typeof repoUrl === 'string') {
      const m = repoUrl.match(/github\.com[/:]([^/]+)\/([^/.#]+)/)
      if (m) UPDATE_SOURCE = m[1] + '/' + m[2]
    }
  } catch (e) {}

  let nodePath = null
  // godot = { handle, outOffset, errOffset, projectPath, scene, port, token, external, externalPid }
  //   port: the port the instance's interaction server listens on
  //   token: the ownership token injected at spawn ("" for adopted external)
  //   external: true when the answering instance was NOT spawned by this plugin
  //   externalPid: pid of the adopted external instance
  const instances = new Map()
  const busy = new Set()
  let launching = false
  function ownerOf(exec) {
    return exec?.agent?.session ?? exec?.agent?.id ?? null
  }

  async function stopManaged(exec) {
    const signal = exec.signal
    const instance = instances.get(ownerOf(exec))
    const handle = instance.handle
    try {
      signal?.throwIfAborted()
      if (!handleExited(handle)) {
        await handle.terminate()
        await handle.waitForExit(signal)
      }
      instances.delete(ownerOf(exec))
      return { stopped: true, managed: true, pid: handle.pid, project_path: instance.projectPath }
    } catch (error) {
      return { stopped: false, pid: handle.pid, error: 'Could not confirm Godot exit: ' + String(error.message || error) }
    }
  }

  // Random per-spawn ownership token: lets the plugin tell its own spawned
  // instances from user/editor-launched ones (whose autoload reports "").
  function newToken() {
    return 'dsb' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
  }

  function normalizeAbs(p) {
    if (!p) return ''
    const path = resolve(String(p)).replace(/\\/g, '/').replace(/\/+$/, '')
    return process.platform === 'win32' ? path.toLowerCase() : path
  }

  // Defensive lossless-JSON guard for tool return values. The DSH tool layer
  // rejects ANY `undefined`, non-finite number, or -0 anywhere in the returned
  // object ("value is not lossless JSON") and does NOT name the offending
  // field — JSON.stringify would silently drop undefined, which is why a
  // returned object can LOOK fine yet fail the framework's strict walker. This
  // walker finds and neutralizes the offending value, and logs the exact path
  // so the drift is never silent again.
  function sanitizeLossless(root) {
    const bad = []
    const seen = new Set()
    function walk(o, path) {
      if (o === null || typeof o !== 'object') return
      if (seen.has(o)) return
      seen.add(o)
      for (const k of Object.keys(o)) {
        const v = o[k]
        const p = path + k
        if (v === undefined) { bad.push(p + ' = undefined'); delete o[k] }
        else if (typeof v === 'number') {
          if (!Number.isFinite(v) || Object.is(v, -0)) { bad.push(p + ' = ' + v); o[k] = null }
        } else if (typeof v === 'object' && v !== null) walk(v, p + '.')
      }
    }
    walk(root, '')
    if (bad.length > 0) {
      try { console.error('[godot-bridge] sanitized non-lossless return fields: ' + bad.join(' | ')) } catch (e) {}
    }
    return root
  }

  async function getNodePath() {
    if (nodePath) return nodePath
    try {
      nodePath = await subprocess.resolveExecutable('node')
    } catch (e) {
      nodePath = 'node'
    }
    return nodePath
  }

  async function getWorkspaceRoot(exec) {
    try {
      const policy = ctx.sandboxPolicy
      if (!policy) return null
      const resolved = exec && exec.agent
        ? policy.resolve({ session: exec.agent.session })
        : policy.resolve()
      if (resolved && typeof resolved.workspaceRoot === 'string' && resolved.workspaceRoot.length > 0) {
        return resolved.workspaceRoot
      }
    } catch (e) {}
    return null
  }

  // Godot exe resolution: explicit tool arg > configured godotPath > PATH.
  // A configured path is used only when it exists: godot_set_engine_path
  // refuses a nonexistent path at write time, and this is the runtime backstop
  // for a value that slipped in via cordis.patch.yml or an external edit. On a
  // missing/exhausted explicit path we keep falling through to PATH, and
  // return null only when every source fails so callers can guide.
  async function resolveGodotPath(explicit) {
    if (explicit && String(explicit).trim().length > 0) return String(explicit).trim()
    let configured = ''
    try {
      const c = current()
      const raw = c ? readField(c.godotPath) : ''
      configured = typeof raw === 'string' ? raw.trim() : ''
    } catch (e) {}
    if (configured.length > 0 && existsSync(configured)) return configured
    try {
      const resolved = await subprocess.resolveExecutable('godot')
      // Warn only when the fallback actually wins and a pre-0.2 value was left
      // behind: that combination means the user's configured engine build was
      // silently replaced by whatever `godot` resolves to (often a shim).
      const legacy = findLegacyGodotPath()
      if (legacy && legacy.path !== resolved) {
        try {
          ctx.logger.warn(
            '[godot-bridge] no godotPath is configured on this runtime, but '
            + legacy.file + ' still records one: "' + legacy.path + '". '
            + 'DSH 0.2 migrates that file by plugin entry id, and this plugin\'s row id is '
            + '"tool-godot-bridge", so the value was not carried over. Falling back to "'
            + resolved + '". Re-set the engine path with godot_set_engine_path to use the recorded build.',
          )
        } catch (e) {}
      }
      return resolved
    } catch (e) {}
    return null
  }

  // Keep remote checks in a short-lived Node process. Only a successful
  // comparison can answer whether an update is available.
  const versionScript = String.raw`
    fetch(process.argv[1], { cache: 'no-store' }).then(async response => {
      if (!response.ok) return 'unavailable'
      const version = (await response.json())?.version
      return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : 'invalid_response'
    }).catch(error => error instanceof SyntaxError ? 'invalid_response' : 'unreachable')
      .then(result => process.stdout.write(result))
  `

  async function fetchLatestVersion() {
    const controller = new AbortController()
    let timer
    try {
      const url = 'https://raw.githubusercontent.com/' + UPDATE_SOURCE + '/main/package.json'
      const handle = subprocess.spawn({
        argv: [await getNodePath(), '-e', versionScript, url],
        cwd: '.', signal: controller.signal, graceMs: 1000,
        stdio: { stdin: 'ignore', stdout: { collect: { maxBytes: 1024 } }, stderr: 'ignore' },
      })
      // A host may take longer to reap the process than the check can wait.
      const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 5000) })
      const outcome = await Promise.race([handle.done, deadline])
      if (outcome === null) {
        controller.abort()
        return { status: 'timeout' }
      }
      if (outcome.exitCode !== 0) return { status: 'unavailable' }
      const latest = handle.collected.stdout.readFrom(0).text.trim()
      if (latest === 'unreachable' || latest === 'unavailable') return { status: latest }
      const valid = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) && value.split('.').every(n => Number.isSafeInteger(Number(n)))
      if (!valid(latest) || !valid(INSTALLED_VERSION)) return { status: 'invalid_response' }
      const installed = INSTALLED_VERSION.split('.').map(Number)
      const delta = latest.split('.').map((part, i) => Number(part) - installed[i]).find(n => n !== 0)
      const available = delta > 0
      return { status: available ? 'available' : 'current', latest, available }
    } catch {
      return { status: 'unavailable' }
    } finally {
      clearTimeout(timer)
    }
  }

  // Share only in-flight work. A later ping reports its own result.
  let checking = null
  function updateInfo(requested) {
    if (readField(config?.updateNotice) === 'off') return { status: 'disabled' }
    if (!requested) return { status: 'not_checked' }
    checking ??= fetchLatestVersion().finally(() => { checking = null })
    return checking
  }

  // One-shot node bridge: connect to the in-game TCP server, send one
  // newline-delimited JSON command, print the first complete response line.
  // NOTE: with `node -e <script> <cmd> <paramsJson> <timeoutMs>`, the extra
  // args land at process.argv[1..3] (argv[0] is node itself).
  const BRIDGE = [
    "var NL=String.fromCharCode(10);",
    "var net=require('net');",
    "var cmd=process.argv[1]||'';",
    "var params={};",
    "try{params=JSON.parse(process.argv[2]||'{}');}catch(e){}",
    "var to=parseInt(process.argv[3]||'20000',10);if(!(to>0)){to=20000;}",
    "var prt=parseInt(process.argv[4]||'9090',10);if(!(prt>0&&prt<=65535)){prt=9090;}",
    "var sock=net.connect(prt,'127.0.0.1');",
    "var buf='',done=false;",
    "function fin(obj){if(done){return;}done=true;clearTimeout(t);try{sock.destroy();}catch(e){}process.stdout.write(JSON.stringify(obj));}",
    "var t=setTimeout(function(){fin({error:'bridge timeout'});},to);",
    "sock.on('connect',function(){sock.write(JSON.stringify({command:cmd,params:params,id:1})+NL);});",
    "sock.on('data',function(d){buf+=d.toString();for(;;){var i=buf.indexOf(NL);if(i<0){break;}var line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line){continue;}try{fin(JSON.parse(line));return;}catch(e){}}});",
    "sock.on('error',function(e){fin({error:'tcp:'+e.message});});",
    "sock.on('close',function(){fin({error:'connection closed'});});",
  ].join('')

  async function runGameCommand(command, params, timeoutMs, signal, port) {
    const node = await getNodePath()
    const root = await getWorkspaceRoot()
    const targetPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : PORT
    let handle
    try {
      handle = subprocess.spawn({
        argv: [node, '-e', BRIDGE, String(command), JSON.stringify(params || {}), String(timeoutMs || 20000), String(targetPort)],
        cwd: root || '.',
        stdio: {
          stdin: 'ignore',
          stdout: { collect: { maxBytes: 8 * 1024 * 1024 } },
          stderr: 'inherit',
        },
        graceMs: 3000,
        signal: signal,
      })
    } catch (e) {
      return { error: 'bridge spawn failed: ' + (e && e.message) }
    }
    let outcome
    try {
      outcome = await handle.done
    } catch (e) {
      return { error: 'bridge spawn failed: ' + (e && e.message) }
    }
    let text = ''
    try {
      if (handle.collected && handle.collected.stdout) {
        text = handle.collected.stdout.readFrom(0).text || ''
      }
    } catch (e) {}
    const line = text.split('\n')[0].trim()
    if (!line) return { error: 'no response from bridge (exit ' + outcome.exitCode + ')' }
    try {
      return JSON.parse(line)
    } catch (e) {
      return { error: 'unparsable bridge output', raw: line.slice(0, 500) }
    }
  }

  // Probe one port for an answering McpInteractionServer; returns the parsed
  // get_instance_info (identity) or null when nothing answers there, or an
  // { unknown: true } marker when something answers but does not report
  // identity (e.g. an instance running the OLD autoload without
  // get_instance_info). Unknown occupancy must never be treated as empty —
  // spawning would create the duplicate that fails to bind.
  async function probeInstance(port, signal) {
    const resp = await runGameCommand('get_instance_info', {}, 3000, signal, port)
    if (!resp) return null
    if (resp.error || !resp.success) {
      // Something answered but doesn't speak get_instance_info. Liveness check:
      // if get_performance works, it's an unidentified live server → unknown.
      const perf = await runGameCommand('get_performance', {}, 3000, signal, port)
      if (perf && !perf.error) return { unknown: true, port: port }
      return null
    }
    return {
      pid: resp.pid,
      port: port,
      token: String(resp.token || ''),
      projectAbs: normalizeAbs(resp.project_abs),
      engine: resp.engine,
    }
  }

  async function waitForGame(signal, maxMs, port, project, token) {
    const start = Date.now()
    await delay(1500, signal)
    while (Date.now() - start < maxMs) {
      if (signal && signal.aborted) return false
      const peer = await probeInstance(port, signal)
      if (peer?.token === token && peer.projectAbs === normalizeAbs(project)) return true
      await delay(800, signal)
    }
    return false
  }

  // Scan Godot stdout/stderr for the file-sandbox crash signature. Launched
  // through a sandboxed shell (pwsh/bash), Godot's user:// log writes are
  // denied and it dies with signal 11; launched through this plugin's
  // unconfined subprocess, it never hits that. Detect the signature so the
  // model gets the root cause instead of digging through logs.
  //
  // Two confidence tiers: a *confident* sandbox crash (explicit permission/
  // signal markers) vs a *suspect* one (Godot hit an I/O failure but no hard
  // signal text yet). Both return an actionable `hint`; the difference only
  // steers how strongly the model should trust the root cause.
  function diagnoseCrash(out, err) {
    const text = String(out || '') + '\n' + String(err || '')
    if (!text.trim()) return null
    const confident = /user:\/\/|Permission denied|access denied|EPERM|error\s+13|EACCES|signal\s*11|SIGSEGV|segmentation fault|could not (open|create|write) .*log/i
    const suspect = /Failed to open|Failed to write|Cannot (open|create|write)|not permission|Operation not permitted|read-only file system/i
    if (confident.test(text)) {
      return {
        diagnosis: 'sandbox-crash',
        confidence: 'high',
        hint: 'Godot crashed because its user:// log/config writes were denied by the file sandbox (typical signal 11 / segmentation fault). You almost certainly launched Godot via pwsh/bash, which file-sandboxes child processes. Re-run through the godot_* tools instead: godot_run_project for an interactive run, godot_run_headless for a headless scene/logic run, godot_headless_op for static operations, or godot_export_project for exports — those all spawn Godot through the unconfined subprocess service and never hit this. Do NOT keep retrying the shell command.',
      }
    }
    if (suspect.test(text)) {
      return {
        diagnosis: 'sandbox-crash',
        confidence: 'low',
        hint: 'Godot reported an I/O failure that is consistent with a file-sandbox denial (its user:// log/config writes are blocked when launched through pwsh/bash). Prefer the godot_* tools (godot_run_project / godot_run_headless / godot_headless_op / godot_export_project), which spawn Godot through the unconfined subprocess service, before assuming a project bug.',
      }
    }
    return null
  }

  // ── headless static operations (godot_operations.gd / validate_script.gd) ──

  async function resolveScriptFile(name, explicit) {
    if (explicit) return explicit
    try {
      if (typeof import.meta !== 'undefined' && import.meta.url) {
        const u = new URL('./' + name, import.meta.url)
        return decodeURIComponent(u.pathname).replace(/^\/([A-Za-z]:)/, '$1')
      }
    } catch (e) {}
    return name
  }

  // ── Godot project-edit helpers (pure file logic + Godot format knowledge) ──

  async function ensureDir(dir) {
    if (!dir) throw Error('Missing directory path')
    const node = await getNodePath()
    const handle = subprocess.spawn({
      argv: [node, '-e', "require('fs').mkdirSync(process.argv[1], { recursive: true })", resolve(dir)],
      cwd: process.cwd(),
      stdio: { stdin: 'ignore', stdout: 'ignore', stderr: { collect: { maxBytes: 4096 } } },
      graceMs: 3000,
    })
    const outcome = await handle.done
    if (outcome.exitCode !== 0) throw Error('Cannot create ' + dir + ': ' + (handle.collected?.stderr?.readFrom(0).text || 'mkdir failed'))
  }

  const {read: readProjectFile, edit: editProjectFile, create: writeProjectFile} = projectFiles(ctx.fs)
  function editConfig(project, transform) {
    return editProjectFile(project, 'project.godot', content => {
      if (content === null) throw Error('project.godot not found at ' + project)
      return transform(content)
    })
  }

  async function ensureInteractionAutoload(projectPath) {
    const path = 'autoload/mcp_interaction_server.gd'
    const value = '"*res://' + path + '"'
    const source = readFileSync(new URL('./mcp_interaction_server.gd', import.meta.url), 'utf8')
    const content = await readProjectFile(projectPath, 'project.godot')
    if (content === null) throw Error('project.godot not found at ' + projectPath)
    function registration(text) {
      const current = settingsOf(text,'autoload').McpInteractionServer
      if (current && current !== value) throw Error('McpInteractionServer already points to another script. Check project.godot before continuing.')
      return current
    }
    registration(content)
    await ensureDir(projectPath + '/autoload')
    const installed = await editProjectFile(projectPath, path, existing => {
      if (existing !== null && existing.replaceAll('\r\n','\n') !== source.replaceAll('\r\n','\n')) {
        throw Error('Existing ' + path + ' differs from the bundled server. Back it up and reconcile it before launching.')
      }
      return {text: existing ?? source, result: existing === null}
    })
    const registered = await editConfig(projectPath, text => {
      if (registration(text)) return {text, result:false}
      return {text:setSetting(text,'autoload','McpInteractionServer',value), result:true}
    })
    return { status: installed || registered ? 'fixed' : 'ok', present:true, registered:true, path:'res://' + path }
  }

  // Spawn Godot for a project and wait for the interaction server. Returns the
  // same shape as godot_run_project's response.
  //
  // Port/ownership handling (never spawn a duplicate that cannot bind):
  //  1. Probe the requested port (default 9090) for an answering instance.
  //  2. If one answers:
  //     - same project as requested → ADOPT it: no new process, mark external.
  //     - different project → try the next port (9091..9093); spawn there.
  //  3. Nothing answers → spawn normally on the requested port, injecting a
  //     fresh ownership token via GODOT_BRIDGE_TOKEN/GODOT_BRIDGE_PORT so the
  //     autoload reports identity we can verify later.
  // Serialize port selection with spawning, without blocking commands in other projects.
  async function launchProject(projectPath, opts, exec) {
    if (launching) return { error: 'A Godot launch is already in progress. Retry when it finishes.' }
    launching = true
    try {
      const workspace = normalizeAbs(await getWorkspaceRoot(exec))
      return await selectInstance(projectPath, { ...opts, workspace }, exec)
    } finally {
      launching = false
    }
  }

  async function selectInstance(projectPath, opts, exec) {
    const gp = await resolveGodotPath(opts.godot_path)
    if (!gp) return { error: GODOT_PATH_GUIDANCE }
    const wantPort = Number.isInteger(opts.port) && opts.port > 0 && opts.port <= 65535 ? opts.port : PORT
    const wantAbs = normalizeAbs(projectPath)

    // ── Step 1: what is already on the requested port? ──
    const existing = await probeInstance(wantPort, exec.signal)
    if (existing && existing.unknown) {
      // Something live answers but reports no identity (old autoload). Never
      // spawn a duplicate over it — that is exactly the crash scenario. Try an
      // alternate port, or explain.
      if (opts.allowAltPort !== false) {
        for (let alt = wantPort + 1; alt <= Math.min(65535, wantPort + 5); alt++) {
          const other = await probeInstance(alt, exec.signal)
          if (other) continue
          return await spawnOwnInstance(gp, projectPath, alt, opts, exec, {
            adopted: false,
            conflictNote: 'port ' + wantPort + ' is occupied by an unidentified instance; this instance listens on ' + alt,
          })
        }
      }
      return {
        error: 'Port ' + wantPort + ' is occupied by a live Godot instance that does not report identity (it is running an older McpInteractionServer autoload). The plugin will not spawn a duplicate over it. Restart that instance with the current autoload, pass godot_run_project(port=<free>) to use another port, or stop the other project first.',
      }
    }
    if (existing) {
      const sameProject = existing.projectAbs !== '' && wantAbs !== '' && existing.projectAbs === wantAbs
      if (sameProject) {
        // A user-launched (or foreign-session) instance of OUR project is
        // already running. Adopt it: drive it, never spawn a duplicate, and
        // never let godot_stop_project terminate what we didn't start.
        const godot = {
          handle: null,
          outOffset: 0,
          errOffset: 0,
          projectPath: projectPath,
          scene: opts.scene || null,
          port: existing.port || wantPort,
          token: existing.token,
          external: true,
          externalPid: existing.pid,
          workspace: opts.workspace,
        }
        instances.set(ownerOf(exec), godot)
        return {
          pid: existing.pid,
          project_path: projectPath,
          godot_path: gp,
          scene: opts.scene || null,
          autoload: opts.autoload,
          game_ready: true,
          managed: false,
          external: true,
          port: godot.port,
          note: 'A Godot instance of this project is already running (pid ' + existing.pid
            + ', launched by you in the editor or by another session). The plugin ADOPTED it instead of'
            + ' starting a duplicate — you can drive it with godot_command now. The plugin will NOT terminate'
            + ' this instance (godot_stop_project refuses external processes); to stop it, press F8 in the'
            + ' Godot editor or quit the game in-game.',
        }
      }
      // Different project on the port: not ours, not our target. Try a fresh
      // port instead of failing or colliding.
      if (opts.allowAltPort !== false) {
        for (let alt = wantPort + 1; alt <= Math.min(65535, wantPort + 5); alt++) {
          const other = await probeInstance(alt, exec.signal)
          if (other) continue
          return await spawnOwnInstance(gp, projectPath, alt, opts, exec, {
            adopted: false,
            conflictNote: 'port ' + wantPort + ' was occupied by another Godot project; this instance listens on ' + alt,
          })
        }
      }
      return {
        error: 'Port ' + wantPort + ' is occupied by a different Godot project; pass godot_run_project(port=<free>) to pick another port, or stop the other project first.',
      }
    }
    // ── Step 2/3: nothing there — spawn our own instance. ──
    return await spawnOwnInstance(gp, projectPath, wantPort, opts, exec, { adopted: false })
  }

  /** Write to a spawned process's stdin through whichever handle API exists. */
  function writeStdinTo(handle, text) {
    if (!handle) return false
    try {
      if (handle.stdin && typeof handle.stdin.write === 'function') {
        handle.stdin.write(text)
        return true
      }
      if (typeof handle.write === 'function') {
        handle.write(text)
        return true
      }
      if (typeof handle.writeStdin === 'function') {
        handle.writeStdin(text)
        return true
      }
    } catch (e) {}
    return false
  }

  /** The process exit code, when the handle exposes one. */
  function exitCodeOf(handle) {
    if (!handle) return null
    if (Number.isFinite(handle.exitCode)) return handle.exitCode
    if (Number.isFinite(handle.code)) return handle.code
    if (handle.result && Number.isFinite(handle.result.exitCode)) return handle.result.exitCode
    return null
  }

  /** True when the handle reports its process already exited. */
  function handleExited(handle) {
    if (!handle) return true
    if (handle.exited === true) return true
    if (typeof handle.exitCode === 'number') return true
    return false
  }

  /**
   * Diagnostic-mode watchdog: watch stdout for the interactive debugger, write
   * exactly one "quit" (never "continue" - a syntax error breaks again), wait up
   * to 3s, then terminate our own instance. Returns the captured trace so the
   * stack information is not lost.
   */
  async function watchForDebugger(handle, exec, timeoutMs) {
    const plan = debuggerRecoveryPlan()
    const deadline = Date.now() + (Number.isFinite(timeoutMs) ? timeoutMs : 20000)
    let trapText = ''
    while (Date.now() < deadline) {
      let out = ''
      try {
        if (handle.collected && handle.collected.stdout) out = handle.collected.stdout.readFrom(0).text || ''
      } catch (e) {}
      if (detectDebuggerTrap(out)) {
        trapText = out
        break
      }
      if (handleExited(handle)) return null
      await delay(250, exec.signal)
    }
    if (trapText === '') return null
    const trace = parseDebuggerTrace(trapText)
    const wroteQuit = writeStdinTo(handle, plan.input)
    const exited = await Promise.race([
      Promise.resolve(handle.waitForExit(exec.signal)).then(function () { return true }),
      delay(plan.waitMs, exec.signal).then(function () { return false }),
    ])
    if (exited !== true) {
      try { handle.terminate() } catch (e) {}
      try { await handle.waitForExit(exec.signal) } catch (e) {}
    }
    return {
      trace: trace,
      wroteQuit: wroteQuit,
      quitInput: plan.input,
      exited: exited === true,
      killed: exited !== true,
      exitCode: exitCodeOf(handle),
    }
  }

  /**
   * Describe a managed instance that is sitting in the local debugger. Called
   * when a command times out, so a debugger trap reads as one instead of a bare
   * "bridge timeout". Best effort: writes quit and stops our own instance, keeps
   * the parsed trace.
   */
  function debuggerTrapResult(command, godot) {
    if (!godot || godot.external || !godot.handle) return null
    let text = ''
    try {
      if (godot.handle.collected && godot.handle.collected.stdout) text = godot.handle.collected.stdout.readFrom(0).text || ''
    } catch (e) {
      return null
    }
    if (text === '' || !detectDebuggerTrap(text)) return null
    const plan = debuggerRecoveryPlan()
    const wroteQuit = writeStdinTo(godot.handle, plan.input)
    try { godot.handle.terminate() } catch (e) {}
    return {
      error: 'bridge timeout',
      diagnosis: 'debugger-trap',
      command: String(command),
      debuggerTrace: parseDebuggerTrace(text),
      quit_written: wroteQuit,
      next: 'The instance entered the local debugger (a script error) and was stopped; the stack is in debuggerTrace. Restart without debug:true, or run code with godot_run_headless --script.',
    }
  }

  /** Best-effort user:// log size warning; never deletes anything. */
  async function userLogWarning(projectPath) {
    try {
      if (!ctx.fs || typeof ctx.fs.stat !== 'function') return null
      const appData = process.env.APPDATA
      if (!appData) return null
      const name = String(projectPath).split(/[\\/]/).filter(Boolean).slice(-1)[0]
      const path = join(appData, 'Godot', 'app_userdata', name, 'logs', 'godot.log')
      const info = await ctx.fs.stat(path)
      if (!info || typeof info.size !== 'number') return null
      return logSizeWarning(info.size)
    } catch (e) {
      return null
    }
  }

  // Spawn one Godot process on a concrete port (managed, owned by us).
  async function spawnOwnInstance(gp, projectPath, port, opts, exec, extra) {
    const token = newToken()
    const debugMode = opts.debug === true
    const argv = buildLaunchArgv(gp, projectPath, { debug: debugMode, scene: opts.scene })
    let handle
    try {
      handle = subprocess.spawn({
        argv: argv,
        cwd: projectPath,
        env: {
          GODOT_BRIDGE_PORT: String(port),
          GODOT_BRIDGE_TOKEN: token,
          ...launchEnv(opts.debug === true),
        },
        stdio: {
          // Diagnostic mode keeps a stdin pipe so the watchdog can write "quit";
          // the default instance has no debugger and needs no stdin at all.
          stdin: debugMode ? 'pipe' : 'ignore',
          stdout: { collect: { maxBytes: 4 * 1024 * 1024, spill: { maxBytes: 32 * 1024 * 1024 } } },
          stderr: { collect: { maxBytes: 4 * 1024 * 1024, spill: { maxBytes: 32 * 1024 * 1024 } } },
        },
        graceMs: 3000,
        signal: exec.signal,
      })
    } catch (e) {
      return { error: 'failed to spawn Godot: ' + (e && e.message) }
    }
    const godot = {
      handle: handle,
      outOffset: 0,
      errOffset: 0,
      projectPath: projectPath,
      scene: opts.scene || null,
      port: port,
      token: token,
      external: false,
      externalPid: null,
      workspace: opts.workspace,
    }
    instances.set(ownerOf(exec), godot)
    const ready = await waitForGame(exec.signal, opts.wait_ms || 20000, port, projectPath, token)
    let debuggerWatch = null
    if (debugMode) debuggerWatch = await watchForDebugger(handle, exec, opts.wait_ms || 20000)
    let diagnosis = null
    if (!ready && debuggerWatch === null) {
      let out = ''
      let err = ''
      try {
        if (handle.collected && handle.collected.stdout) out = handle.collected.stdout.readFrom(0).text || ''
        if (handle.collected && handle.collected.stderr) err = handle.collected.stderr.readFrom(0).text || ''
      } catch (e) {}
      diagnosis = diagnoseCrash(out, err)
    }
    const debugNote = debuggerNote(debugMode)
    const logWarning = debugMode ? await userLogWarning(projectPath) : null
    let scriptErrorText = ''
    try {
      if (handle.collected && handle.collected.stdout) scriptErrorText += handle.collected.stdout.readFrom(0).text || ''
      if (handle.collected && handle.collected.stderr) scriptErrorText += handle.collected.stderr.readFrom(0).text || ''
    } catch (e) {}
    const scriptErrorHint = /SCRIPT ERROR/.test(scriptErrorText)
      ? 'A SCRIPT ERROR was captured: read it here first (file and line are included). Only if you need the multi-frame stack, restart with debug:true (diagnostic mode: eval is disabled, and the run ends with a debuggerTrace).'
      : null
    const watchResult = debuggerWatch === null
      ? null
      : (function () {
          const classified = classifyDebuggerExit({ exited: debuggerWatch.exited, exitCode: debuggerWatch.exitCode, killed: debuggerWatch.killed })
          return {
            diagnosis: classified.diagnosis,
            exitCode: classified.exitCode,
            crash: classified.crash,
            killed: classified.killed,
            debuggerTrace: debuggerWatch.trace,
            next:
              classified.diagnosis === 'debugger-quit'
                ? 'The local debugger exited cleanly (exit 0). The script error is in debuggerTrace; fix it and restart without debug:true, or run code with godot_run_headless --script.'
                : 'The instance did not exit cleanly after quit (exit ' + String(classified.exitCode) + (classified.crash ? ', access violation / crash' : ', killed') + '). The script error is in debuggerTrace; fix it and restart without debug:true, and run code with godot_run_headless --script because eval is disabled in diagnostic mode.',
            debugger: { quit_written: debuggerWatch.wroteQuit, input: debuggerWatch.quitInput, killed: classified.killed },
          }
        })()
    return {
      pid: handle.pid,
      project_path: projectPath,
      godot_path: gp,
      scene: opts.scene || null,
      autoload: opts.autoload,
      game_ready: ready && debuggerWatch === null,
      managed: true,
      external: false,
      port: port,
      debug: debugMode,
      ...(scriptErrorHint ? { hint: scriptErrorHint } : {}),
      ...(debugNote ? debugNote : {}),
      ...(logWarning ? { log_warning: logWarning } : {}),
      ...(extra.conflictNote ? { conflict: extra.conflictNote } : {}),
      ...(diagnosis || {}),
      ...(watchResult || {}),
      note: ready && debuggerWatch === null
        ? 'Game interaction server reachable on 127.0.0.1:' + port
        : watchResult !== null
          ? 'The instance entered the local debugger (diagnostic mode); it was stopped and the trace is in debuggerTrace.'
          : (diagnosis
            ? diagnosis.hint
            : 'Game process started but the interaction server did not answer in time; call godot_get_debug_output to diagnose'),
    }
  }

  // A responsive port alone is insufficient. Bind both the preflight and the
  // actual call to this session's project and to the same concrete port.
  async function ensureGameService(args, exec) {
    const godot = instances.get(ownerOf(exec))
    const root = await getWorkspaceRoot(exec)
    let project = args.project_path ? resolve(root || '.', args.project_path) : null
    if (!project && godot && normalizeAbs(root) === godot.workspace) project = godot.projectPath
    if (!project && root && await readProjectFile(root, 'project.godot') !== null) project = root
    if (!project) return { error: 'Cannot determine the target Godot project. Pass project_path or call godot_run_project.' }
    const wanted = normalizeAbs(project)
    if (godot && normalizeAbs(godot.projectPath) !== wanted) {
      return { error: 'The active instance belongs to another project. Select the project with godot_run_project.' }
    }
    const port = godot?.port ?? PORT
    const peer = await probeInstance(port, exec.signal)
    if (peer) {
      if (peer.unknown || !peer.projectAbs || peer.projectAbs !== wanted) {
        return { error: 'Cannot confirm the requested project on port ' + port + '. Use godot_run_project to select it.' }
      }
      if (godot && (godot.external ? godot.externalPid !== peer.pid : godot.token !== peer.token)) {
        return { error: 'The running Godot instance changed. Select it again with godot_run_project.' }
      }
      return { port }
    }
    if (godot) return { error: 'The selected Godot instance is not responding on port ' + port + '. Check godot_get_debug_output or restart it.' }
    exec.signal?.throwIfAborted()
    const autoload = await ensureInteractionAutoload(project)
    if (autoload.status === 'error') return { error: 'autoload setup failed: ' + autoload.reason }
    const launched = await launchProject(project, { autoload }, exec)
    if (launched.error) return launched
    if (!launched.game_ready) return { error: 'The game did not confirm its identity in time. Check godot_get_debug_output.' }
    return { port: launched.port }
  }

  function outputStamp(path) {
    try {
      const stat = statSync(path, { bigint: true })
      return stat.isFile() && stat.size > 0n ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/') : null
    } catch { return null }
  }

  // Official-shape wrapper: the defs below still carry the legacy
  // { type:'object', properties, required:[] } parameter shape; convert to the
  // official per-property map ({ prop: { ..., required: true } }) and let
  // @deepseek-ai/dsh-tools' defineTool build the registry-ready definition.
  function defineTool(opt) {
    const parameters = {}
    const required = opt.required || []
    for (const key of Object.keys(opt.properties || {})) {
      const spec = Object.assign({}, opt.properties[key])
      if (required.includes(key)) spec.required = true
      parameters[key] = spec
    }
    const def = {
      name: opt.name,
      description: opt.description,
      parameters: parameters,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: function (_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
    }
    if (opt.timeoutMs) def.timeoutMs = opt.timeoutMs
    const usesInstance = opt.runtime || opt.name === 'godot_run_project' || opt.name === 'godot_stop_project'
    def.execute = async function (args, exec) {
      const owner = ownerOf(exec)
      if (usesInstance && busy.has(owner)) return { error: 'A Godot operation is in progress. Retry after it finishes.' }
      if (usesInstance) busy.add(owner)
      try {
        const target = opt.runtime ? await ensureGameService(args, exec) : null
        if (target?.error) return sanitizeLossless(target)
        return sanitizeLossless(await opt.execute(args, exec, target?.port))
      } catch (e) {
        return { error: String((e && e.message) || e) }
      } finally {
        if (usesInstance) busy.delete(owner)
      }
    }
    return defineToolOfficial(def)
  }

  const COMMANDS = [
    'screenshot', 'click', 'key_press', 'eval', 'wait', 'mouse_move',
    'get_ui_elements', 'get_scene_tree', 'get_property', 'set_property',
    'call_method', 'get_node_info', 'instantiate_scene', 'remove_node',
    'change_scene', 'pause', 'get_performance', 'get_instance_info', 'connect_signal',
    'disconnect_signal', 'emit_signal', 'play_animation', 'tween_property',
    'get_nodes_in_group', 'find_nodes_by_class', 'reparent_node', 'key_hold',
    'key_release', 'scroll', 'mouse_drag', 'gamepad', 'get_camera',
    'set_camera', 'raycast', 'get_audio', 'spawn_node', 'set_shader_param',
    'audio_play', 'audio_bus', 'navigate_path', 'tilemap', 'add_collision',
    'environment', 'manage_group', 'create_timer', 'set_particles',
    'create_animation', 'serialize_state', 'physics_body', 'create_joint',
    'bone_pose', 'ui_theme', 'viewport', 'debug_draw', 'http_request',
    'websocket', 'multiplayer', 'rpc', 'touch', 'input_state', 'input_action',
    'list_signals', 'await_signal', 'script', 'window', 'os_info', 'time_scale',
    'process_mode', 'world_settings', 'csg', 'multimesh', 'procedural_mesh',
    'light_3d', 'mesh_instance', 'gridmap', '3d_effects', 'gi', 'path_3d',
    'sky', 'camera_attributes', 'navigation_3d', 'physics_3d', 'canvas',
    'canvas_draw', 'light_2d', 'parallax', 'shape_2d', 'path_2d', 'physics_2d',
    'animation_tree', 'animation_control', 'skeleton_ik', 'audio_effect',
    'audio_bus_layout', 'audio_spatial', 'locale', 'ui_control', 'ui_text',
    'ui_popup', 'ui_tree', 'ui_item_list', 'ui_tabs', 'ui_menu', 'ui_range',
    'render_settings', 'resource', 'video', 'terrain',
  ]

  const HEADLESS_OPS = [
    'create_scene', 'add_node', 'load_sprite', 'export_mesh_library',
    'save_scene', 'get_uid', 'resave_resources', 'read_scene',
    'modify_node', 'remove_node', 'attach_script', 'create_resource',
    'manage_resource', 'manage_scene_signals', 'manage_theme_resource',
    'manage_scene_structure',
  ]

  const defs = [
    defineTool({
      name: 'godot_set_engine_path',
      description: 'Persist the Godot engine executable path into this plugin\'s configuration so subsequent godot_* tools can launch the project or run headless operations. Use this when the user tells you where their Godot executable is (or right after you asked them for it). The path must exist; it is written through the DSH profile configuration service. Older hosts may require a reload.',
      required: ['godot_path'],
      properties: {
        godot_path: { type: 'string', description: 'Absolute path to the Godot executable (the real exe, never a version-manager shim)' },
      },
      async execute(args, exec) {
        const p = String(args.godot_path || '').trim()
        if (!p) return { error: 'godot_path is required' }
        if (!existsSync(p)) return { error: 'godot_path does not exist: "' + p + '". Ask the user for the correct path to their Godot executable.' }
        if (engineWriter) {
          try {
            await engineWriter(p)
          } catch (e) {
            return { error: 'failed to save engine path: ' + String((e && e.message) || e) }
          }
          return { success: true, godot_path: p, persisted: 'profile-patch', note: supportsVolatile ? 'Engine path saved and applied.' : 'Engine path saved. Reload this profile to apply the change.' }
        }
        return { error: 'no configuration service is available in this session, so the engine path cannot be persisted. Ask the user to set it in the GUI (Plugins -> godot-bridge -> the "Godot engine path" field on that card\'s page) or by hand on the `tool-godot-bridge` row of the profile\'s cordis.patch.yml, or to pass godot_path per call.' }
      },
    }),

    defineTool({
      name: 'godot_ping',
      description: 'Probe whether a Godot game is accepting commands on its in-game interaction server (default port 9090; routed to the port of the instance most recently launched/adopted by godot_run_project when one is active). Returns game_running plus the probe detail, the probed port, plugin version info, and - when nothing is running - a hint to start the game with godot_run_project.',
      properties: {
        timeout_ms: { type: 'number', description: 'Probe timeout in ms (default 5000)' },
        check_update: { type: 'boolean', description: 'Check the remote version only when explicitly requested (default false). See update_status. update_available is null unless comparison succeeded.' },
      },
      async execute(args, exec) {
        const probePort = instances.get(ownerOf(exec))?.port ?? PORT
        const resp = await runGameCommand('get_performance', {}, args.timeout_ms || 5000, exec.signal, probePort)
        const classified = classifyProbe(resp)
        const versions = await updateInfo(args.check_update === true)
        return {
          game_running: classified.game_running,
          responsive: classified.responsive,
          port: probePort,
          plugin_version: INSTALLED_VERSION,
          update_status: versions.status,
          latest_version: versions.latest ?? null,
          update_available: versions.available ?? null,
          detail: resp,
          ...(classified.diagnosis ? { diagnosis: classified.diagnosis } : {}),
          ...(classified.note ? { note: classified.note } : {}),
          ...(classified.game_running ? {} : {
            note: 'No game is answering on 127.0.0.1:' + probePort + '. Call godot_run_project with the project path to start it (it auto-installs the McpInteractionServer autoload when missing).',
          }),
        }
      },
    }),

    defineTool({
      name: 'godot_run_project',
      description: 'Launch the Godot project (godot --path <project>; NO local debugger by default, so godot_command eval works) and wait for the in-game interaction server. debug:true is DIAGNOSTIC mode: it starts with the local debugger (-d), eval is DISABLED on that instance, and a script error returns a debuggerTrace plus a next step and ends the run instead of hanging in the debugger. Automatically installs the McpInteractionServer autoload when the project lacks it — no manual setup needed. Port/ownership handling: if a game instance of THIS project is already answering on the port (e.g. you started a scene in the editor), the plugin ADOPTS it (returns external:true) instead of starting a duplicate; if a DIFFERENT project occupies the port it falls back to the next free port (9091+) or takes the port you pass. Returns process info, ownership (managed/external), port, and game_ready. IMPORTANT: do NOT launch Godot via the pwsh/bash shell tools — the file sandbox blocks Godot\'s user:// log writes and it crashes (signal 11); this plugin spawns Godot through the unconfined subprocess service, so godot_run_project is the safe way to start it. For a NON-interactive headless scene/logic/test run, use godot_run_headless instead. To stop a user/editor-launched (external) instance, press F8 in the editor or quit in-game — godot_stop_project refuses external processes.',
      properties: {
        project_path: { type: 'string', description: 'Path to the Godot project (default: current session workspace)' },
        scene: { type: 'string', description: 'Optional scene to run relative to the project, e.g. scenes/main/main_menu.tscn' },
        godot_path: { type: 'string', description: "Godot executable. Default: the plugin's Godot engine path setting, then the godot command on PATH. Use the REAL exe full path - never a shim." },
        debug: { type: 'boolean', description: 'Diagnostic mode: run with -d (local debugger). Default false. In this mode eval is disabled and script errors return debuggerTrace; use godot_run_headless --script to run code.' },
        wait_ms: { type: 'number', description: 'How long to wait for the interaction server before giving up (default 20000)' },
        port: { type: 'number', description: 'Interaction-server port for the spawned instance (default 9090; auto-falls back to 9091+ when occupied by a different project)' },
      },
      timeoutMs: 60000,
      async execute(args, exec) {
        const root = await getWorkspaceRoot(exec)
        const godot = instances.get(ownerOf(exec))
        const projectPath = args.project_path ? resolve(root || '.', args.project_path) : root
        if (!projectPath) return { error: 'project_path is required (workspace root unavailable)' }
        const autoload = await ensureInteractionAutoload(projectPath)
        if (autoload.status === 'error') {
          return { error: 'autoload setup failed: ' + autoload.reason }
        }
        // Only a managed (plugin-started) instance is terminated here. An
        // external/user instance is adopted by launchProject, never killed.
        if (godot && !godot.external && godot.handle) {
          const stopped = await stopManaged(exec)
          if (!stopped.stopped) return stopped
        }
        return await launchProject(projectPath, {
          scene: args.scene,
          godot_path: args.godot_path,
          debug: args.debug,
          wait_ms: args.wait_ms,
          port: args.port,
          autoload: autoload,
        }, exec)
      },
    }),

    defineTool({
      name: 'godot_stop_project',
      description: 'Terminate the Godot process started by godot_run_project (tree-scoped kill, like MCP stop_project). Only terminates plugin-managed instances; for user/editor-launched (external) instances it refuses and explains how to stop safely (F8 in the editor / quit in-game) — the plugin never kills processes it did not start.',
      properties: {},
      async execute(args, exec) {
        const godot = instances.get(ownerOf(exec))
        if (!godot) return { stopped: false, reason: 'no Godot process was started by this plugin' }
        if (godot.external) {
          return {
            stopped: false,
            external: true,
            pid: godot.externalPid,
            reason: 'This instance was launched by you (in the editor) or by another session — the plugin did NOT start it and will NOT terminate it; killing it could take down your Godot editor. To stop the running project, press F8 in the Godot editor, or quit the game in-game. If you want a plugin-managed instance instead, use godot_run_project with a different port.',
          }
        }
        return await stopManaged(exec)
      },
    }),

    defineTool({
      name: 'godot_get_debug_output',
      description: 'Read stdout/stderr collected from the Godot process launched by godot_run_project. Incremental: returns only output new since the previous call.',
      properties: {},
      async execute(args, exec) {
        const godot = instances.get(ownerOf(exec))
        if (!godot) return { running: false, reason: 'no Godot process started by this plugin' }
        if (godot.external || !godot.handle) {
          return {
            running: true,
            external: true,
            pid: godot.externalPid,
            reason: 'This instance was adopted (user/editor-launched), so the plugin has no captured stdout/stderr for it; drive it with godot_command.',
          }
        }
        let out = ''
        let err = ''
        const collected = godot.handle.collected
        if (collected && collected.stdout) {
          const r = collected.stdout.readFrom(godot.outOffset)
          out = r.text
          godot.outOffset = r.nextOffset
        }
        if (collected && collected.stderr) {
          const r = collected.stderr.readFrom(godot.errOffset)
          err = r.text
          godot.errOffset = r.nextOffset
        }
        return { running: true, pid: godot.handle.pid, stdout: out, stderr: err, ...(diagnoseCrash(out, err) || {}) }
      },
    }),

    defineTool({
      name: 'godot_command',
      description: 'Send one command to the running Godot game via its in-game interaction server (McpInteractionServer autoload; default port 9090, routed to the port of the instance most recently launched/adopted by godot_run_project when one is active). If no game is answering, this tool automatically starts the derivable Godot project (workspace project.godot or project_path) first — with the autoload auto-installed — and waits for the server, then sends the command; pass project_path when the project is not the session workspace. Returns the game response JSON verbatim. Core commands: get_scene_tree (scene graph), get_ui_elements (visible UI with positions), screenshot (PNG base64), eval (run GDScript, return value), get_property / set_property / call_method / get_node_info (inspect & mutate nodes), click / key_press / key_hold / key_release / mouse_move / scroll (input), play_animation / tween_property, get_performance, pause, change_scene, instantiate_scene, remove_node, connect_signal / emit_signal / await_signal, raycast, spawn_node, serialize_state, and more. Do NOT launch Godot via pwsh/bash (the file sandbox blocks its user:// log writes and crashes it, signal 11); use godot_run_project, which spawns Godot via the unconfined subprocess service.',
      required: ['command'],
      properties: {
        command: { type: 'string', enum: COMMANDS, description: 'Command to execute in the game' },
        params: { type: 'object', additionalProperties: true, description: 'Command parameters as documented for that command (node_path, property, code, x/y, etc.)' },
        timeout_ms: { type: 'number', description: 'Timeout in ms (default 15000; async commands like screenshot/eval/await_signal may need more)' },
        project_path: { type: 'string', description: 'Godot project path to start when no game is running (default: session workspace if it holds project.godot)' },
      },
      timeoutMs: 60000,
      runtime: true,
      async execute(args, exec, port) {
        const command = String(args.command)
        const timeoutMs = args.timeout_ms || 15000
        const resp = await runGameCommand(command, args.params || {}, timeoutMs, exec.signal, port)
        if (resp && typeof resp.error === 'string' && /timeout|timed out/i.test(resp.error)) {
          const trapped = debuggerTrapResult(command, instances.get(ownerOf(exec)))
          if (trapped !== null) return trapped
          return evalTimeoutResult(command, timeoutMs)
        }
        if (command === 'eval' && resp && resp.diagnosis === 'debugger-trap') {
          resp.next = 'eval is disabled on an instance started with debug:true; use godot_run_headless --script, or restart without debug:true.'
        }
        return resp
      },
    }),

    defineTool({
      name: 'godot_screenshot',
      description: 'Capture the current game viewport as a PNG. Returns { success, width, height, data } where data is the base64-encoded PNG. Save and decode it to view the game state. If no game is answering, automatically starts the derivable Godot project first (same behavior as godot_command).',
      properties: {
        project_path: { type: 'string', description: 'Godot project path to start when no game is running (default: session workspace if it holds project.godot)' },
      },
      timeoutMs: 60000,
      runtime: true,
      async execute(args, exec, port) {
        const resp = await runGameCommand('screenshot', {}, 20000, exec.signal, port)
        if (resp && resp.success) return resp
        return { error: (resp && resp.error) || 'screenshot failed' }
      },
    }),

    defineTool({
      name: 'godot_run_headless',
      description: 'Run the Godot project (or a scene, or a test script) headlessly as a NON-INTERACTIVE batch run, through the unconfined subprocess service: `godot --headless --path <project> [--quit-after N] [--script <script.gd>]`. This is the safe tool for "headlessly run scenes / main-loop logic / tests and hand back stdout-stderr" — it SOLELY spawns Godot via the unconfined subprocess service, so Godot\'s user:// log writes never hit the file sandbox (unlike launching godot --headless through pwsh/bash, which crashes it with signal 11). IMPORTANT: pass --quit-after (Godot-bundled arg that quits after N frames) or use a script that calls get_tree().quit(), otherwise a headless scene loops forever and this tool kills it on timeout. Returns stdout, stderr, exit code, and a sandbox-crash diagnosis when applicable.',
      properties: {
        project_path: { type: 'string', description: 'Godot project path (default: current session workspace)' },
        scene: { type: 'string', description: 'Optional scene to run relative to the project, e.g. scenes/main/main_menu.tscn' },
        script: { type: 'string', description: 'Optional GDScript (project-relative; with or without res:// prefix) to run instead of the project, e.g. tests/run_logic.gd. The script must call get_tree().quit() when done.' },
        quit_after: { type: 'number', description: 'Forward `--quit-after N` to Godot: quit after N frames (Godot 4.x). Use this for a bounded main-loop smoke test.' },
        timeout_ms: { type: 'number', description: 'How long to wait for the run before killing it (default 30000).' },
        godot_path: { type: 'string', description: 'Godot executable. Default: the godotPath setting, then the godot command on PATH.' },
      },
      timeoutMs: 130000,
      async execute(args, exec) {
        const root = await getWorkspaceRoot(exec)
        const projectPath = args.project_path || root
        if (!projectPath) return { error: 'project_path is required (workspace root unavailable)' }
        const gp = await resolveGodotPath(args.godot_path)
        if (!gp) return { error: GODOT_PATH_GUIDANCE }
        const argv = []
        if (args.quit_after && Number(args.quit_after) > 0) argv.push('--quit-after', String(Math.floor(Number(args.quit_after))))
        if (args.scene) argv.push(String(args.scene))
        if (args.script) {
          const script = String(args.script)
          if (args.scene) return { error: 'pass either scene or script, not both' }
          argv.push('--script', script.startsWith('res://') ? script : 'res://' + script.replace(/^res:\/\//, ''))
        }
        const run = await runHeadless(subprocess, gp, projectPath, argv, exec.signal, Number(args.timeout_ms) || 30000)
        if (run.spawnError) return { error: 'headless spawn failed: ' + run.spawnError }
        const { timedOut, exitCode, out, err } = run
        const diagnosis = diagnoseCrash(out, err)
        const result = {
          cancelled: run.cancelled,
          success: !timedOut && exitCode === 0,
          timed_out: timedOut,
          project_path: projectPath,
          exit_code: exitCode,
          argv: run.argv,
          stdout: out,
          stderr: err,
          ...(diagnosis || {}),
        }
        if (timedOut) {
          result.note = 'The headless run did not exit within the timeout. Termination was requested. Add --quit-after to bound a scene/main-loop run, or make the script call get_tree().quit().'
        }
        return result
      },
    }),

    defineTool({
      name: 'godot_headless_op',
      description: 'Run a headless Godot static operation (no running game needed): spawns `godot --headless --path <project> --script godot_operations.gd <operation> <paramsJson>`. Operations: create_scene, add_node, load_sprite, export_mesh_library, save_scene, get_uid, resave_resources, read_scene (parse a .tscn to JSON), modify_node, remove_node, attach_script, create_resource, manage_resource, manage_scene_signals, manage_theme_resource, manage_scene_structure.',
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: HEADLESS_OPS, description: 'Operation to run' },
        params: { type: 'object', additionalProperties: true, description: 'Operation parameters (project-relative paths; see godot_operations.gd)' },
        project_path: { type: 'string', description: 'Godot project path (default: current session workspace)' },
        godot_path: { type: 'string', description: 'Godot executable (default: the godotPath setting, then the godot command on PATH)' },
        ops_script: { type: 'string', description: 'Override path to godot_operations.gd' },
      },
      timeoutMs: 60000,
      async execute(args, exec) {
        const root = await getWorkspaceRoot(exec)
        const projectPath = args.project_path || root
        if (!projectPath) return { error: 'project_path is required (workspace root unavailable)' }
        const gp = await resolveGodotPath(args.godot_path)
        if (!gp) return { error: GODOT_PATH_GUIDANCE }
        const ops = await resolveScriptFile('godot_operations.gd', args.ops_script)
        const res = await runHeadless(subprocess, gp, projectPath, ['--script', ops, String(args.operation), JSON.stringify(args.params || {})], exec.signal)
        if (res.spawnError) return { error: 'headless spawn failed: ' + res.spawnError }
        if (res.timedOut || res.cancelled) return { error: res.timedOut ? 'Godot timed out' : 'Godot cancelled', timed_out: res.timedOut, cancelled: res.cancelled }
        const text = (res.out || '').trim()
        let parsed = null
        let producedJson = false
        const sj = text.indexOf('SCENE_JSON_START')
        if (sj >= 0) {
          producedJson = true
          const start = sj + 'SCENE_JSON_START'.length
          const end = text.indexOf('SCENE_JSON_END', start)
          if (end > start) {
            const raw = text.slice(start, end).trim()
            try { parsed = JSON.parse(raw) } catch (e) {}
          }
        }
        if (parsed === null && text && (text[0] === '{' || text[0] === '[')) {
          try { parsed = JSON.parse(text) } catch (e) {}
        }
        // stderr may carry benign dependency-load warnings (scene scripts
        // referencing autoloads fail to compile in headless script mode);
        // fail only when the operation produced no usable output.
        const failed = res.err.indexOf('Failed to') >= 0 && !producedJson && parsed === null
        const diagnosis = diagnoseCrash(res.out, res.err)
        return {
          success: !failed && res.exitCode === 0,
          operation: args.operation,
          project_path: projectPath,
          exit_code: res.exitCode,
          output: parsed !== null ? parsed : res.out,
          stderr: res.err,
          ...(diagnosis || {}),
        }
      },
    }),

    defineTool({
      name: 'godot_validate_script',
      description: 'Headlessly compile-check one GDScript file: `godot --headless --path <project> --script validate_script.gd <res://path>`. Returns { valid, script_path, error_count, errors: [{message, file, line}] }.',
      required: ['script_path'],
      properties: {
        script_path: { type: 'string', description: 'GDScript path relative to project, e.g. scripts/player.gd' },
        project_path: { type: 'string', description: 'Godot project path (default: current session workspace)' },
        godot_path: { type: 'string', description: 'Godot executable (default: the godotPath setting, then the godot command on PATH)' },
        validate_script: { type: 'string', description: 'Override path to validate_script.gd' },
      },
      timeoutMs: 60000,
      async execute(args, exec) {
        const root = await getWorkspaceRoot(exec)
        const projectPath = args.project_path || root
        if (!projectPath) return { error: 'project_path is required (workspace root unavailable)' }
        const scriptPath = String(args.script_path || '')
        if (!/\.gd$/i.test(scriptPath)) return { error: 'validate_script only checks GDScript (.gd) files' }
        const gp = await resolveGodotPath(args.godot_path)
        if (!gp) return { error: GODOT_PATH_GUIDANCE }
        const vs = await resolveScriptFile('validate_script.gd', args.validate_script)
        const res = await runHeadless(subprocess, gp, projectPath, ['--script', vs, 'res://' + scriptPath.replace(/^res:\/\//, '')], exec.signal)
        if (res.spawnError) return { error: 'headless spawn failed: ' + res.spawnError }
        if (res.timedOut || res.cancelled) return { error: res.timedOut ? 'Godot timed out' : 'Godot cancelled', timed_out: res.timedOut, cancelled: res.cancelled }
        const diagnosis = diagnoseCrash(res.out, res.err)
        const errors = []
        const lines = (res.err || '').split(/\r?\n/)
        const locRe = /\((res:\/\/.+):(\d+)\)/
        for (let i = 0; i < lines.length; i++) {
          const m = lines[i].match(/SCRIPT ERROR:\s*(.+?)\s*$/)
          if (!m) continue
          const message = m[1].replace(/^Parse Error:\s*/, '')
          let file = null
          let line = null
          for (const j of [i + 1, i]) {
            if (j >= lines.length) continue
            const loc = lines[j].match(locRe)
            if (loc) { file = loc[1]; line = parseInt(loc[2], 10); break }
          }
          errors.push({ message: message, file: file, line: line })
        }
        return {
          valid: res.exitCode === 0 && errors.length === 0 && res.out.split(/\r?\n/).includes('GB_SCRIPT_VALID'),
          script_path: scriptPath,
          error_count: errors.length,
          errors: errors,
          exit_code: res.exitCode,
          stderr: res.err,
          ...(diagnosis || {}),
        }
      },
    }),

    defineTool({
      name: 'godot_set_project_setting',
      description: 'Set one key inside a project.godot section (creates the section when missing). Covers modify_project_settings; set_main_scene (application / run/main_scene); manage_layers (layer_names / 2d_render/layer_1); manage_plugins (editor_plugins / enabled); manage_translations (internationalization / ...). value_type serializes the JSON value into Godot syntax: string (quoted), string_array (PackedStringArray), bool, int/float, vector2i; raw passes it through unchanged.',
      required: ['section', 'key', 'value'],
      properties: {
        section: { type: 'string', description: 'project.godot section, e.g. application, rendering, layer_names, editor_plugins, internationalization' },
        key: { type: 'string', description: 'Setting key inside the section, e.g. run/main_scene, 2d_render/layer_1' },
        value: { type: 'string', description: 'Value: JSON (e.g. ["a","b"] for string_array, true, 5) or plain text' },
        value_type: { type: 'string', enum: ['auto', 'raw', 'string', 'bool', 'int', 'float', 'string_array', 'vector2i'], description: 'How to serialize value (default auto-detects JSON)' },
        project_path: { type: 'string', description: 'Godot project path (default: current session workspace)' },
      },
      async execute(args, exec) {
        const root = await getWorkspaceRoot(exec)
        const projectPath = args.project_path || root
        if (!projectPath) return { error: 'project_path is required (workspace root unavailable)' }
        let parsed = args.value
        if (args.value_type !== 'raw' && args.value_type !== 'string') {
          try { parsed = JSON.parse(args.value) } catch { /* plain text */ }
        }
        const value = serializeGodotValue(parsed, args.value_type === 'auto' ? undefined : args.value_type)
        await editConfig(projectPath, text => ({text: setSetting(text,args.section,args.key,value)}))
        return { success:true, section:args.section, key:args.key, value, project_path:projectPath }
      },
    }),

    defineTool({
      name: 'godot_manage_autoloads',
      description: 'List / add / remove autoload singletons in project.godot. Add writes Name="*res://path.gd" (the "*" prefix marks the singleton enabled).',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'Operation' },
        name: { type: 'string', description: 'Autoload singleton name (add/remove)' },
        script_path: { type: 'string', description: 'Script path with res:// prefix (add), e.g. res://autoload/game_state.gd' },
        enabled: { type: 'boolean', description: 'Singleton enabled ("*" prefix). Default true.' },
        project_path: { type: 'string', description: 'Godot project path (default: current session workspace)' },
      },
      async execute(args, exec) {
        const root = await getWorkspaceRoot(exec)
        const projectPath = args.project_path || root
        if (!projectPath) return { error: 'project_path is required (workspace root unavailable)' }
        const key = args.name
        if (args.action === 'list') {
          const text = await readProjectFile(projectPath, 'project.godot')
          if (text === null) return { error: 'project.godot not found' }
          return { success:true, autoloads:settingsOf(text,'autoload') }
        }
        if (!key) return { error:'name is required' }
        return editConfig(projectPath, text => {
          const result = { success:true, name:key }
          if (args.action === 'remove') {
            const next = setSetting(text,'autoload',key,null)
            return { text:next, result:{...result,removed:next !== text} }
          }
          if (!args.script_path) throw Error('script_path is required')
          const path = (args.enabled === false ? '' : '*') + args.script_path
          return { text:setSetting(text,'autoload',key,JSON.stringify(path)), result:{...result,path} }
        })
      },
    }),

    defineTool({
      name: 'godot_manage_input_map',
      description: 'List / add / remove input actions in project.godot [input]. Add serializes an InputEventKey with the correct Godot 4 physical_keycode (KEY_SPECIAL=4194304; ASCII keys use their ASCII value) — godot-mcp used the Godot 3 baseline (16777216), which silently broke special-key bindings.',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'Operation' },
        action_name: { type: 'string', description: 'Input action name (add/remove), e.g. jump' },
        key: { type: 'string', description: 'Key name for add, e.g. W, SPACE, ENTER, SHIFT, F3' },
        keycode: { type: 'number', description: 'Explicit physical_keycode override (overrides key)' },
        deadzone: { type: 'number', description: 'Action deadzone (default 0.5)' },
        project_path: { type: 'string', description: 'Godot project path (default: current session workspace)' },
      },
      async execute(args, exec) {
        const root = await getWorkspaceRoot(exec)
        const projectPath = args.project_path || root
        if (!projectPath) return { error: 'project_path is required (workspace root unavailable)' }
        const key = args.action_name
        if (args.action === 'list') {
          const text = await readProjectFile(projectPath, 'project.godot')
          if (text === null) return { error: 'project.godot not found' }
          return { success:true, actions:settingsOf(text,'input') }
        }
        if (!key) return { error:'action_name is required' }
        return editConfig(projectPath, text => {
          const result = { success:true, action:key }
          if (args.action === 'remove') {
            const next = setSetting(text,'input',key,null)
            return { text:next, result:{...result,removed:next !== text} }
          }
          const {value, code} = editInput(settingsOf(text,'input')[key], args)
          return { text:setSetting(text,'input',key,value), result:{...result,keycode:code} }
        })
      },
    }),

    defineTool({
      name: 'godot_manage_export_presets',
      description: 'List / add / remove export presets in export_presets.cfg. Add creates a numbered preset and its options. Configure platform-specific fields in the editor.',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'Operation' },
        name: { type: 'string', description: 'Preset name (add/remove)' },
        platform: { type: 'string', description: 'Platform id for add, e.g. Windows Desktop, Linux, macOS, Web' },
        runnable: { type: 'boolean', description: 'runnable flag (default false)' },
        project_path: { type: 'string', description: 'Godot project path (default: current session workspace)' },
      },
      async execute(args, exec) {
        const root = await getWorkspaceRoot(exec)
        const projectPath = args.project_path || root
        if (!projectPath) return { error: 'project_path is required (workspace root unavailable)' }
        const file = 'export_presets.cfg'
        if (args.action === 'list') {
          const text = await readProjectFile(projectPath,file)
          return { success:true, ...editPresets(text ?? '',args).result }
        }
        const result = await editProjectFile(projectPath,file,text => editPresets(text ?? '',args))
        return { success:true, ...result }
      },
    }),

    defineTool({
      name: 'godot_create_script',
      description: 'Create a GDScript file from a template (extends, optional class_name, method stubs) or from explicit source.',
      required: ['script_path'],
      properties: {
        script_path: { type: 'string', description: 'Script path relative to project, e.g. scripts/player.gd' },
        extends: { type: 'string', description: 'Base class (default Node)' },
        class_name: { type: 'string', description: 'Optional class_name' },
        methods: { type: 'array', items: { type: 'string' }, description: 'Method stubs to include' },
        source: { type: 'string', description: 'Full source code (overrides template)' },
        project_path: { type: 'string', description: 'Godot project path (default: current session workspace)' },
      },
      async execute(args, exec) {
        const root = await getWorkspaceRoot(exec)
        const projectPath = args.project_path || root
        if (!projectPath) return { error: 'project_path is required (workspace root unavailable)' }
        const scriptPath = String(args.script_path || '')
        if (!/\.gd$/i.test(scriptPath)) return { error: 'script_path must end with .gd' }
        let source = args.source
        if (!source) {
          const ext = args.extends || 'Node'
          const lines = ['extends ' + ext, '']
          if (args.class_name) lines.splice(1, 0, 'class_name ' + args.class_name)
          if (Array.isArray(args.methods)) {
            const overrides = {
              '_ready': 'func _ready() -> void:',
              '_process': 'func _process(delta: float) -> void:',
              '_physics_process': 'func _physics_process(delta: float) -> void:',
              '_input': 'func _input(event: InputEvent) -> void:',
              '_unhandled_input': 'func _unhandled_input(event: InputEvent) -> void:',
              '_enter_tree': 'func _enter_tree() -> void:',
              '_exit_tree': 'func _exit_tree() -> void:',
            }
            for (const m of args.methods) { lines.push('', overrides[m] || ('func ' + m + '():'), '\tpass') }
          }
          source = lines.join('\n') + '\n'
        }
        const slash = scriptPath.lastIndexOf('/')
        const dir = slash > 0 ? projectPath + '/' + scriptPath.slice(0, slash) : projectPath
        await ensureDir(dir)
        try {
          await writeProjectFile(projectPath, scriptPath, source)
        } catch (e) {
          return { error: 'write failed: ' + String((e && e.message) || e) }
        }
        return { success: true, script_path: scriptPath }
      },
    }),

    defineTool({
      name: 'godot_create_project',
      description: 'Scaffold a new Godot project: creates the directory and a minimal project.godot (optionally a Godot .NET C# project with .csproj).',
      required: ['project_path', 'project_name'],
      properties: {
        project_path: { type: 'string', description: 'Directory to create the project in (must be writable by this session)' },
        project_name: { type: 'string', description: 'Project name (also used as config/name)' },
        dotnet: { type: 'boolean', description: 'Scaffold a Godot .NET (C#) project' },
        features: { type: 'string', description: 'config/features value override (default PackedStringArray("4.7") or with "C#")' },
      },
      async execute(args, exec) {
        const projectPath = String(args.project_path || '')
        const projectName = String(args.project_name || '')
        if (!projectPath || !projectName) return { error: 'project_path and project_name are required' }
        await ensureDir(projectPath)
        const existing = await readProjectFile(projectPath, 'project.godot')
        if (existing !== null) return { error: 'project.godot already exists at ' + projectPath }
        const isDotnet = args.dotnet === true
        const features = args.features || (isDotnet ? 'PackedStringArray("4.7", "C#")' : 'PackedStringArray("4.7")')
        const asm = projectName.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[0-9]/, '_')
        let content = '; Engine configuration file.\n; Generated by godot-bridge.\n\nconfig_version=5\n\n[application]\n\nconfig/name="' + projectName + '"\nconfig/features=' + features + '\n'
        if (isDotnet) content += '\n[dotnet]\n\nproject/assembly_name="' + asm + '"\n'
        try {
          await writeProjectFile(projectPath, 'project.godot', content)
          if (isDotnet) {
            const csproj = '<Project Sdk="Godot.NET.Sdk/4.4.0">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n    <EnableDynamicLoading>true</EnableDynamicLoading>\n    <Nullable>enable</Nullable>\n    <RootNamespace>' + asm + '</RootNamespace>\n  </PropertyGroup>\n</Project>\n'
            await writeProjectFile(projectPath, asm + '.csproj', csproj)
          }
        } catch (e) {
          return { error: 'write failed: ' + String((e && e.message) || e) }
        }
        return { success: true, project_path: projectPath, project_name: projectName, dotnet: isDotnet }
      },
    }),

    defineTool({
      name: 'godot_export_project',
      description: 'Export the project headlessly: godot --headless --path <project> --export-debug|--export-release <preset> <output>. Requires an export preset (see godot_manage_export_presets).',
      required: ['preset_name', 'output_path'],
      properties: {
        preset_name: { type: 'string', description: 'Export preset name' },
        output_path: { type: 'string', description: 'Output file path' },
        debug: { type: 'boolean', description: 'Use --export-debug (default false → --export-release)' },
        project_path: { type: 'string', description: 'Godot project path (default: current session workspace)' },
        godot_path: { type: 'string', description: 'Godot executable (default: the godotPath setting, then the godot command on PATH)' },
      },
      timeoutMs: 130000,
      async execute(args, exec) {
        const root = await getWorkspaceRoot(exec)
        const projectPath = args.project_path || root
        if (!projectPath) return { error: 'project_path is required (workspace root unavailable)' }
        const gp = await resolveGodotPath(args.godot_path)
        if (!gp) return { error: GODOT_PATH_GUIDANCE }
        const flag = args.debug ? '--export-debug' : '--export-release'
        const output = resolve(projectPath, args.output_path)
        const before = outputStamp(output)
        const res = await runHeadless(subprocess, gp, projectPath, [flag, String(args.preset_name), String(args.output_path)], exec.signal, 120000)
        if (res.spawnError) return { error: 'export spawn failed: ' + res.spawnError }
        if (res.timedOut || res.cancelled) return { error: res.timedOut ? 'Godot timed out' : 'Godot cancelled', timed_out: res.timedOut, cancelled: res.cancelled }
        const after = outputStamp(output)
        const written = after !== null && after !== before
        const diagnosis = diagnoseCrash(res.out, res.err)
        return {
          success: res.exitCode === 0 && written,
          output_written: written,
          preset: args.preset_name,
          output: args.output_path,
          exit_code: res.exitCode,
          stdout: res.out,
          stderr: res.err,
          ...(diagnosis || {}),
        }
      },
    }),
  ]

  // Clean up the Godot child on plugin stop (matches MCP server cleanup).
  // Only a plugin-managed process is terminated; adopted external instances
  // are left alone (they belong to the user/editor or another session).
  ctx.effect(function () {
    return function () {
      for (const instance of instances.values()) {
        if (!instance.external && instance.handle) {
          try { instance.handle.terminate() } catch {}
        }
      }
      instances.clear()
    }
  })

  for (let i = 0; i < defs.length; i++) {
    const def = defs[i]
    ctx.effect(function () {
      try {
        return tools.register(def)
      } catch (e) {
        // One tool failing to register must not take the whole plugin down.
        try { ctx.logger.warn('[godot-bridge] tool registration failed for ' + def.name + ': ' + String((e && e.message) || e)) } catch (e2) {}
        return function () {}
      }
    })
  }
}
