import * as model from './service.mjs'
import { failure, ok, messageOf } from './api-result.mjs'
import { ROLE_KINDS, ROLE_STAGE, ROLE_TEMPLATE_VARIABLES, profileForKind } from './schema.mjs'
import { dispatchPort } from './dispatch-port.mjs'

const {
  roster: { ROLE_SAMPLE_TASK },
  brief: { briefFor, roleBriefFor, briefPartsFor, roleBriefPartsFor, roleTemplateValuesFor, roleContextPreview },
} = dispatchPort

export function createRolePreview({
  readBoardOrFail, ctx,
}) {
  /** The statuses a prompt preview prefers: the work the Team is doing right now. */
  const ACTIVE_PREVIEW_STATUSES = ['running', 'reviewing', 'testing']

  /**
   * Which task a role preview injects. The named task wins; otherwise the most
   * recently updated ACTIVE task (running/reviewing/testing), then the most
   * recently updated task of any status, and only when the board is empty the
   * built-in sample. A task id the board does not hold is a readable refusal —
   * never a silent fall back to the sample, which would look like a real task.
   */
  async function previewTaskFor(projectPath, taskId) {
    const requested = typeof taskId === 'string' && taskId !== '' ? taskId : null
    const read = await readBoardOrFail(projectPath)
    if (read.failed !== undefined) return { failed: read.failed }
    const tasks = Array.isArray(read.board.tasks) ? read.board.tasks : []
    if (requested !== null) {
      const found = model.findTask(read.board, requested)
      if (found === undefined) return { failed: failure('unknown-task', 'no task with id ' + requested) }
      return { task: found, real: true }
    }
    const updatedAtOf = (task) => {
      const ms = Date.parse(task === null || task === undefined ? '' : task.updatedAt)
      return Number.isFinite(ms) ? ms : 0
    }
    const newestFirst = (left, right) => updatedAtOf(right) - updatedAtOf(left) || String(right.id).localeCompare(String(left.id))
    const active = tasks.filter((task) => ACTIVE_PREVIEW_STATUSES.indexOf(task.status) >= 0).sort(newestFirst)[0]
    if (active !== undefined) return { task: active, real: true }
    const latest = tasks.slice().sort(newestFirst)[0]
    if (latest !== undefined) return { task: latest, real: true }
    return { task: ROLE_SAMPLE_TASK, real: false }
  }

  /**
   * The injected text the host really sends a role teammate, for the panel's
   * read-only preview. It NEVER composes copy of its own: text and sections come
   * straight from the same builders the dispatch path uses (roleBriefFor /
   * briefFor), so the panel cannot drift from what an agent wakes with.
   *
   * Implementing (worker) previews the per-task brief the WorkAgent actually
   * receives, because the implement stage is carried per task, not by a role
   * profile; the other kinds preview the role brief for the named/bound profile.
   */
  async function rolePreviewFor(projectPath, config, input) {
    const profileName = typeof input.profile === 'string' && input.profile !== '' ? input.profile : null
    const profiles = config !== null && config !== undefined && config.profiles !== null && config.profiles !== undefined ? config.profiles : {}
    const named = profileName === null ? null : profiles[profileName]
    if (profileName !== null && (named === undefined || named === null)) {
      return failure('unknown-role-profile', 'no role profile named ' + profileName)
    }
    const requestedKind = typeof input.kind === 'string' && input.kind !== '' ? input.kind : null
    const kind = requestedKind !== null ? requestedKind : named !== null && typeof named.role === 'string' ? named.role : 'worker'
    // the Lead is not a provisioned role kind, but its Skills boundary
    // (the host runtime skill) must be previewable from the same builder.
    const previewKinds = ROLE_KINDS.concat(['lead'])
    if (previewKinds.indexOf(kind) < 0) {
      return failure('invalid-role-kind', 'a role kind must be one of ' + previewKinds.join(', ') + ' (got ' + String(kind) + ')')
    }
    const stage = named !== null && typeof named.stage === 'string' ? named.stage : kind === 'lead' ? 'lead' : ROLE_STAGE[kind]
    // Bind the named profile to its own stage in a scoped copy: the builders
    // resolve a profile through the stage binding, and the preview must show
    // THIS profile's text even when another one owns the stage.
    const scoped =
      named === null
        ? config
        : Object.assign({}, config, { stages: Object.assign({}, config.stages, { [stage]: profileName }) })
    const picked = await previewTaskFor(projectPath, input.taskId)
    if (picked.failed !== undefined) return picked.failed
    const task = picked.task
    // v3: the preview speaks as the card's root Agent, which is the dispatcher's
    // only "lead" name; a role profile is configuration, not a Team slot.
    const leadName = typeof input.session === 'string' && input.session !== '' ? input.session : null
    const briefOptions = { projectPath: projectPath, leadName: leadName }
    const worker = kind === 'worker'
    // One generation path per kind: the exact function the dispatch path calls.
    // The worker preview passes the role config too, so the panel shows precisely
    // what a per-task implementer receives (prompt and skills included).
    const text = worker ? briefFor(task, projectPath, leadName, scoped) : roleBriefFor(kind, task, scoped, briefOptions)
    const parts = worker ? briefPartsFor(task, projectPath, leadName, scoped) : roleBriefPartsFor(kind, task, scoped, briefOptions)
    const values = roleTemplateValuesFor(kind, task, scoped, briefOptions)
    const tokens = ROLE_TEMPLATE_VARIABLES.map((entry) => ({
      name: entry.name,
      value: values[entry.name] === undefined || values[entry.name] === null ? '' : String(values[entry.name]),
    }))
    const bound = scoped !== null && scoped !== undefined ? profileForKind(scoped, kind) : null
    return ok({
      kind: kind,
      stage: stage,
      profile: named !== null ? String(profileName) : bound !== null && bound !== undefined && typeof bound.name === 'string' ? bound.name : String(kind),
      task: { id: task.id, title: task.title, real: picked.real === true, sample: picked.real !== true },
      text: text,
      tokens: tokens,
      sections: parts.map((part) => ({ key: part.key, group: part.group, text: part.text })),
    })
  }

  /** Read-only brief previews for every configured role profile. */
  function rolePreviewsFor(projectPath, config) {
    if (config === null || config === undefined || config.profiles === null || config.profiles === undefined || typeof config.profiles !== 'object') return []
    return Object.keys(config.profiles).map(function (name) {
      const profile = config.profiles[name]
      const kind = profile !== null && profile !== undefined && typeof profile.role === 'string' ? profile.role : 'worker'
      try {
        return roleContextPreview(config, kind, { projectPath: projectPath, profileName: name })
      } catch (error) {
        return { name: name, kind: kind, stage: null, error: messageOf(error), placeholder: true, entries: [] }
      }
    })
  }

  /**
   * The host skill registry, read-only. A profile's skills are chosen from the
   * real catalog instead of typed blind, so this returns the same summaries the
   * skill tool advertises: name, description and the invocation policy. A
   * missing or failing service is a readable 'skills-unavailable', never a throw.
   */
  async function skillsCatalog(projectPath) {
    let service = null
    try {
      service = typeof ctx.get === 'function' ? ctx.get('skills') : null
    } catch (error) {
      service = null
    }
    if (service === null || service === undefined || typeof service.list !== 'function') {
      return failure('skills-unavailable', 'the host skill registry is not available in this profile')
    }
    try {
      const listed = await service.list({ cwd: projectPath })
      const skills = (Array.isArray(listed) ? listed : [])
        .filter((skill) => skill !== null && typeof skill === 'object' && typeof skill.name === 'string' && skill.name !== '')
        .map((skill) => {
          const invocation = skill.invocation !== null && typeof skill.invocation === 'object' ? skill.invocation : {}
          return {
            name: skill.name,
            description: typeof skill.description === 'string' ? skill.description : '',
            whenToUse: typeof skill.whenToUse === 'string' ? skill.whenToUse : null,
            invocation: { modelInvocable: invocation.modelInvocable === true, userInvocable: invocation.userInvocable === true },
          }
        })
        .sort((left, right) => left.name.localeCompare(right.name))
      return ok({ skills: skills, count: skills.length, project: projectPath })
    } catch (error) {
      return failure('skills-unavailable', 'the host skill registry could not list skills: ' + messageOf(error))
    }
  }

  return {
    skillsCatalog, rolePreviewFor, rolePreviewsFor,
  }
}
