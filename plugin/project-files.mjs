import { resolve } from 'node:path'

// Serialize by absolute file across sessions. A version conflict from another
// writer replays the transformation against fresh text, never the old output.
const pending = new Map()
export function projectFiles(fs) {
  async function snapshot(root, name) {
    const target = await fs.resolve(name, { cwd: root })
    try {
      const stat = await fs.stat(target)
      if (!stat) return { target, text: null, expected: { kind: 'createIfAbsent' } }
      const text = await fs.readText(target)
      if (typeof text !== 'string') throw Error('No file contents for ' + name)
      return { target, text, expected: { kind: 'replaceIfVersion', version: stat.version } }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return { target, text: null, expected: { kind: 'createIfAbsent' } }
    }
  }
  async function read(root, name) { return (await snapshot(root,name)).text }
  async function edit(root, name, transform) {
    const path = resolve(root, name)
    const key = process.platform === 'win32' ? path.toLowerCase() : path
    const previous = pending.get(key) ?? Promise.resolve()
    const operation = previous.catch(() => {}).then(async () => {
      const policy = { mode: 'workspace-write', workspaceRoot: root }
      for (let attempt = 1; ; attempt++) {
        const {target,text,expected} = await snapshot(root,name)
        const next = transform(text)
        if (typeof next.text !== 'string') throw Error('Invalid edit for ' + name)
        if (next.text === text) return next.result
        try {
          await fs.writeText(target,next.text,expected,undefined,policy)
          return next.result
        } catch (error) {
          if (attempt >= 3 || error.code !== 'FS_STALE_VERSION') throw error
        }
      }
    })
    pending.set(key,operation)
    try { return await operation } finally {
      if (pending.get(key) === operation) pending.delete(key)
    }
  }
  function create(root, name, text) {
    return edit(root,name,old => {
      if (old !== null) throw Error('File already exists: ' + name)
      return { text }
    })
  }
  return { read, edit, create }
}
