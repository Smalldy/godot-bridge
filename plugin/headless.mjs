// All non-interactive launches share one deadline and cancellation contract.
// Individual tools decide whether the exit code and output prove success.
export async function runHeadless(subprocess, executable, project, args, signal, timeoutMs = 55000) {
  const argv = [executable, '--headless', '--path', project, ...args]
  let handle, timer, stop
  const limit = Math.min(120000, Math.max(1, timeoutMs))
  const collect = () => ({ collect: { maxBytes: 8 * 1024 * 1024 } })
  function output(stream) {
    try { return handle.collected?.[stream]?.readFrom(0).text ?? '' } catch { return '' }
  }
  try {
    signal?.throwIfAborted?.()
    handle = subprocess.spawn({
      argv, cwd: project, signal, graceMs: 1000,
      stdio: { stdin: 'ignore', stdout: collect(), stderr: collect() },
    })
    const deadline = new Promise(resolve => {
      stop = () => resolve({ exitCode: null, cancelled: true })
      timer = setTimeout(() => resolve({ exitCode: null, timedOut: true }), limit)
      if (signal?.aborted) stop()
      else signal?.addEventListener('abort', stop, { once: true })
    })
    const outcome = await Promise.race([handle.done, deadline])
    const timedOut = outcome.timedOut === true
    const cancelled = outcome.cancelled === true || signal?.aborted === true
    if (timedOut || cancelled) {
      try { Promise.resolve(handle.terminate()).catch(() => {}) } catch {}
    }
    return {
      argv, out: output('stdout'), err: output('stderr'), timedOut, cancelled,
      exitCode: !timedOut && !cancelled && Number.isFinite(outcome.exitCode) ? outcome.exitCode || 0 : null,
    }
  } catch (error) {
    return { out: '', err: '', exitCode: null, spawnError: String(error?.message ?? error) }
  } finally {
    clearTimeout(timer)
    if (stop) signal?.removeEventListener('abort', stop)
  }
}
