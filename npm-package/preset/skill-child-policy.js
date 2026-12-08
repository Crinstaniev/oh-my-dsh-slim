// Deliberately excludes PTC, delegation, cwd changes, jobs and plugin/MCP management.
// This is a capability allowlist, not a shell command or filesystem path filter.
export const SKILL_TOOLS = Object.freeze(['read', 'glob', 'grep', 'bash', 'write', 'edit']);
