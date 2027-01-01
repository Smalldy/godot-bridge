#!/usr/bin/env node
/**
 * Generate the task center's reference resource from the live action registry.
 * The reference is a plain resource file under plugin/task-center/skills/; it
 * is not a skill. Run after changing actions/registry.mjs.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ACTIONS, AGENT_ACTIONS, READ_ACTIONS, USER_ONLY_ACTIONS } from '../plugin/task-center/actions/registry.mjs'
import { buildReferenceContent, SKILL_RESOURCE_DIR } from '../plugin/task-center/skill.mjs'

const markdown = buildReferenceContent({
  actions: ACTIONS,
  agentActions: AGENT_ACTIONS,
  readActions: READ_ACTIONS,
  userOnlyActions: USER_ONLY_ACTIONS,
})
const target = join(SKILL_RESOURCE_DIR, 'reference.md')
const content = markdown.endsWith('\n') ? markdown : markdown + '\n'
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8').replace(/\r\n/g, '\n') !== content) {
    throw Error('Stale task reference. Run npm run build:skills')
  }
} else {
  writeFileSync(target, content)
  console.log('wrote ' + target)
}
