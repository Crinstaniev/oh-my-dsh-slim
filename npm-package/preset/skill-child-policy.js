// Deliberately excludes PTC, delegation, cwd changes, jobs and plugin/MCP management.
// This is a capability allowlist, not a shell command or filesystem path filter.
import { TASK_ROLE_IDS } from './role-ids.js';

export const SKILL_TOOLS = Object.freeze(['read', 'glob', 'grep', 'bash', 'write', 'edit']);
const READ_TOOLS = Object.freeze(['read', 'glob', 'grep']);
export function skillToolCeiling(roleId) {
  if (!TASK_ROLE_IDS.includes(roleId)) return [];
  return ['fixer','designer'].includes(roleId) ? SKILL_TOOLS : READ_TOOLS;
}

export function skillTaskParameters(roleId) {
  return {type:'object', additionalProperties:false, required:['skill','goal','acceptance','allowedTools'],
    properties:{skill:{type:'string',description:'Exact installed, model-invocable skill name.'},
      goal:{type:'string'}, acceptance:{type:'string'},
      allowedTools:{type:'array',items:{type:'string',enum:skillToolCeiling(roleId)}}}};
}
