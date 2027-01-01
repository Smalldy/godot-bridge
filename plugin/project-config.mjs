// Keep untouched Godot text verbatim. Only rewrite a complete value or a
// complete preset section. Refuse ambiguous input before touching the file.
function linesOf(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) || []
}

function valueEnd(text, start) {
  let quote = false
  let escaped = false
  const pending = []
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') quote = false
    } else if (c === '"') quote = true
    else if (c === ';' && pending.length) {
      while (i < text.length && text[i] !== '\n') i++
    } else if (!pending.length && (c === '\n' || c === ';')) return i
    else if ('([{'.includes(c)) pending.push(')]}'['([{'.indexOf(c)])
    else if (')]}'.includes(c) && pending.pop() !== c) throw Error('Unbalanced Godot value')
  }
  if (quote || pending.length) throw Error('Incomplete Godot value')
  return text.length
}

function parse(text) {
  const sections = new Map()
  let current = null
  let offset = 0
  let skip = 0
  for (const line of linesOf(text)) {
    const at = offset
    offset += line.length
    if (at < skip) continue
    const header = /^\s*\[([^\]\r\n]+)\]\s*(?:;.*)?\s*$/.exec(line)
    if (header) {
      if (sections.has(header[1])) throw Error('Duplicate section: ' + header[1])
      if (current) current.end = at
      current = { name: header[1], start: at, end: text.length, headerEnd: offset, entries: new Map() }
      sections.set(current.name, current)
      continue
    }
    if (!current || /^\s*(?:;|$)/.test(line)) continue
    const pair = /^\s*([^=\r\n]+?)\s*=[ \t]*/.exec(line)
    if (!pair) throw Error('Cannot safely edit section ' + current.name)
    const key = pair[1].trim()
    if (current.entries.has(key)) throw Error('Duplicate key: ' + key)
    const start = at + pair[0].length
    const end = valueEnd(text, start)
    const value = text.slice(start,end).trimEnd()
    skip = end
    current.entries.set(key, { at, start, end: start + value.length, value })
  }
  return sections
}

function newline(text) { return text.includes('\r\n') ? '\r\n' : '\n' }

export function settingsOf(text, section) {
  const entries = parse(text).get(section)?.entries || []
  return Object.fromEntries(Array.from(entries, ([key, item]) => [key, item.value]))
}

export function setSetting(text, section, key, value) {
  if (!section || !key || /[\r\n;\[\]]/.test(section) || /[\r\n;=]/.test(key)) throw Error('Invalid section or key')
  const group = parse(text).get(section)
  const item = group?.entries.get(key)
  if (value === null) {
    if (!item) return text
    const tail = text.slice(item.end)
    return text.slice(0,item.at) + tail.replace(/^[ \t]*\r?\n/, '')
  }
  if (!value || valueEnd(value,0) !== value.length) throw Error('Expected a single Godot value')
  let result
  if (item) result = text.slice(0,item.start) + value + text.slice(item.end)
  else {
    const nl = newline(text)
    const pos = group?.end ?? text.length
    const prev = text.slice(0,pos)
    const prefix = (prev && !prev.endsWith('\n') ? nl : '') + (group ? '' : nl + '[' + section + ']' + nl)
    result = prev + prefix + key + '=' + value + nl + text.slice(pos)
  }
  if (settingsOf(result,section)[key] !== value.trimEnd()) throw Error('Setting did not round-trip')
  return result
}

function presetGroups(text) {
  const sections = [...parse(text).values()]
  const presets = []
  for (const section of sections) {
    const match = /^preset\.(\d+)$/.exec(section.name)
    if (!match) continue
    const name = JSON.parse(section.entries.get('name')?.value || 'null')
    const platform = JSON.parse(section.entries.get('platform')?.value || 'null')
    if (typeof name !== 'string' || typeof platform !== 'string') throw Error('Missing preset name or platform')
    presets.push({ name, platform, id: match[1] })
  }
  return { sections, presets }
}

export function editPresets(text, args) {
  const { sections, presets } = presetGroups(text)
  if (args.action === 'list') return { text, result: { presets: presets.map(({name,platform}) => ({name,platform})) } }
  if (!args.name) throw Error('Preset name is required')
  const matches = presets.filter(item => item.name === args.name)
  if (args.action === 'add') {
    if (!args.platform || matches.length) throw Error('A platform and a unique preset name are required')
  } else if (args.action !== 'remove' || matches.length !== 1) throw Error('Expected exactly one matching preset')
  const kept = presets.filter(item => item.name !== args.name)
  const ids = new Map(kept.map(({id},index) => [id, index]))
  let next = text.slice(0,sections[0]?.start ?? text.length)
  for (const section of sections) {
    const match = /^preset\.(\d+)(?:\..+)?$/.exec(section.name)
    const raw = text.slice(section.start,section.end)
    if (!match) { next += raw; continue }
    if (matches[0]?.id === match[1]) continue
    if (!ids.has(match[1])) throw Error('Orphan preset options: ' + section.name)
    next += raw.replace(/\[preset\.\d+/, '[preset.' + ids.get(match[1]))
  }
  if (args.action === 'add') {
    const id = kept.length
    next += ['', `[preset.${id}]`, 'name=' + JSON.stringify(args.name), 'platform=' + JSON.stringify(args.platform),
      'runnable=' + Boolean(args.runnable), 'advanced_options=false', 'dedicated_server=false', 'custom_features=""',
      'export_filter="all_resources"', 'include_filter=""', 'exclude_filter=""', 'export_path=""',
      'encryption_include_filters=""', 'encryption_exclude_filters=""', 'encrypt_pck=false', 'encrypt_directory=false',
      '', `[preset.${id}.options]`, 'custom_template/debug=""', 'custom_template/release=""', ''].join(newline(text))
  }
  presetGroups(next)
  return { text: next, result: { preset: args.name, ...(args.action === 'add' ? { platform: args.platform } : { removed: true }) } }
}

// Serialize a JSON value into Godot's project.godot value syntax.
export function serializeGodotValue(value, type) {
  if (type === 'string' || (type === undefined && typeof value === 'string')) {
    return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
  }
  if (type === 'string_array' || (type === undefined && Array.isArray(value))) {
    return 'PackedStringArray(' + value.map(function (s) { return '"' + String(s).replace(/"/g, '\\"') + '"' }).join(', ') + ')'
  }
  if (type === 'bool' || (type === undefined && typeof value === 'boolean')) return value ? 'true' : 'false'
  if (type === 'vector2i') {
    const p = value && typeof value === 'object' ? value : {}
    return 'Vector2i(' + (p.x || 0) + ', ' + (p.y || 0) + ')'
  }
  return String(value)
}

// Godot 4 physical keycodes (KEY_SPECIAL = 4194304; ASCII keys are their ASCII value).
// godot-mcp used the Godot 3 baseline (16777216) here, silently breaking special-key bindings.
const GODOT_KEYCODES = {
  'SPACE': 32, 'ENTER': 4194309, 'RETURN': 4194309, 'ESCAPE': 4194305, 'ESC': 4194305,
  'TAB': 4194306, 'CAPSLOCK': 4194307, 'CAPS_LOCK': 4194307, 'BACKSPACE': 4194308,
  'INSERT': 4194310, 'DELETE': 4194311, 'HOME': 4194312, 'END': 4194313,
  'PAGEUP': 4194314, 'PAGE_UP': 4194314, 'PAGEDOWN': 4194315, 'PAGE_DOWN': 4194315,
  'LEFT': 4194319, 'UP': 4194320, 'RIGHT': 4194321, 'DOWN': 4194322,
  'SHIFT': 4194325, 'CTRL': 4194326, 'CONTROL': 4194326, 'META': 4194327, 'ALT': 4194328,
  'F1': 4194332, 'F2': 4194333, 'F3': 4194334, 'F4': 4194335, 'F5': 4194336, 'F6': 4194337,
  'F7': 4194338, 'F8': 4194339, 'F9': 4194340, 'F10': 4194341, 'F11': 4194342, 'F12': 4194343,
}

function keyToGodotKeycode(key) {
  if (!key) return 0
  const upper = String(key).toUpperCase()
  if (GODOT_KEYCODES[upper]) return GODOT_KEYCODES[upper]
  if (upper.length === 1) return upper.charCodeAt(0)
  return 0
}

function inputEventObject(keycode) {
  return 'Object(InputEventKey,"resource_local_to_scene":false,"resource_name":"","device":-1,"window_id":0,'
    + '"alt_pressed":false,"shift_pressed":false,"ctrl_pressed":false,"meta_pressed":false,"pressed":false,'
    + '"keycode":0,"physical_keycode":' + keycode + ',"key_label":0,"unicode":0,"location":0,"echo":false,"script":null)'
}


export function editInput(current, args) {
  const code = args.keycode ?? keyToGodotKeycode(args.key)
  if (!Number.isInteger(code) || code <= 0) throw Error('Unknown key. Pass a physical keycode.')
  const event = inputEventObject(code)
  let value = current
  if (value === undefined) value = '{"deadzone": ' + (args.deadzone ?? 0.5) + ', "events": [' + event + ']}'
  else {
    const events = /"events"\s*:\s*\[([\s\S]*)\]\s*\}\s*$/.exec(value)
    if (!events) throw Error('Cannot safely edit this input action')
    if (!Array.from(events[1].matchAll(/"physical_keycode"\s*:\s*(\d+)/g)).some(m => Number(m[1]) === code)) {
      const pos = value.lastIndexOf(']')
      value = value.slice(0,pos) + (events[1].trim() ? ', ' : '') + event + value.slice(pos)
    }
  }
  return { value, code }
}
