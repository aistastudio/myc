export type LifecycleHooks = "default" | "none";

export const LIFECYCLE_HOOKS_FLAG = {
  name: "hooks",
  value: "string",
  description: "project lifecycle hooks: default or none (skip installing them)",
} as const;

const CODEX_CONFIRMATIONS = [
  {
    harness: "codex", step: "project_trust", requires_hooks: false,
    instruction: "Trust this project in Codex to load its project configuration and MCP server.",
  },
  {
    harness: "codex", step: "hook_review", requires_hooks: true,
    instruction: "Review and approve the new or changed myc hooks in Codex before they can run.",
  },
] as const;

const CLAUDE_CONFIRMATIONS = [
  {
    harness: "claude", step: "project_trust", requires_hooks: false,
    instruction: "Accept the workspace trust prompt when opening the project interactively in Claude Code.",
  },
  {
    harness: "claude", step: "mcp_approval", requires_hooks: false,
    instruction: "Approve the project-scoped myc MCP server in Claude Code if prompted.",
  },
] as const;

const CONFIRMATIONS = [...CODEX_CONFIRMATIONS, ...CLAUDE_CONFIRMATIONS] as const;

export type SetupConfirmation = (typeof CONFIRMATIONS)[number];

export function setupConfirmations(agents: readonly string[], hooks: LifecycleHooks): readonly SetupConfirmation[] {
  return CONFIRMATIONS.filter(({ harness, requires_hooks }) => agents.includes(harness) && (!requires_hooks || hooks === "default"));
}

export function setupConfirmationNotes(confirmations: readonly SetupConfirmation[], hooks: LifecycleHooks): string[] {
  // The Codex hook planner already includes both steps in one review note.
  return confirmations.filter(({ harness }) => harness !== "codex" || hooks === "none").map(({ instruction }) => instruction);
}
