import { join } from "node:path";
import { DEFAULT_MODEL_ID, isModelPresent, MODELS } from "@myc/embed";
import { grammarStates, resolveGrammarName } from "@myc/code-intel/grammars";
import { langOf, L1_LANGS, listFiles } from "@myc/code-intel/langs";
import { HARNESSES } from "@myc/swarm";
import { ExitCode } from "../exit.ts";
import type { FlagSpec } from "../flags.ts";
import { LIFECYCLE_HOOKS_FLAG, setupConfirmations } from "../hooks/setup.ts";
import type { CommandContext, CommandFailure } from "../registry.ts";
import type { WizardPlan } from "./init-wizard.ts";
import { flagBool, flagStr } from "./store.ts";

export const INIT_SETUP_FLAGS: readonly FlagSpec[] = [
  { name: "plan", description: "inspect the project and list setup choices, without writing or downloading" },
  { name: "grammars", value: "string", list: true, description: "fetch grammars: auto, none, or comma-separated language/grammar ids" },
  { name: "embed-model", value: "string", description: "download an embedding model: default, none, or a model id" },
  { name: "agents", value: "string", list: true, description: `wire harnesses: all, none, or ${HARNESSES.join(", ")}` },
  { name: "agents-md", description: "with --agents: insert the myc instructions into AGENTS.md" },
  LIFECYCLE_HOOKS_FLAG,
  { name: "status-line", description: "with --agents: install the Claude Code status line" },
  { name: "queue-hook", description: "with --agents: route supported heavy commands through myc run" },
];

function invalid(msg: string): CommandFailure {
  return { ok: false, code: "usage.setup", msg, exit: ExitCode.USAGE, hint: "myc --json init --plan" };
}

function choices(raw: string): string[] {
  return [...new Set(raw.split(",").map((id) => id.trim().toLowerCase()).filter(Boolean))];
}

export function setupFromFlags(ctx: CommandContext): WizardPlan | CommandFailure | undefined {
  const options = INIT_SETUP_FLAGS.slice(1).filter(({ name }) => ctx.flags[name] !== undefined);
  if (flagBool(ctx, "plan")) {
    const conflicting = ["global", "force", "interactive", "wipe-memory"].find((name) => flagBool(ctx, name));
    if (conflicting !== undefined || options.length > 0) {
      return invalid("--plan only inspects the project. Apply your choices in a separate init command.");
    }
  }
  if (options.length === 0) return undefined;
  if (flagBool(ctx, "global")) return invalid("setup options require a project workspace");
  if (flagBool(ctx, "interactive")) return invalid("use setup options or --interactive in a single init command");

  const rawGrammars = flagStr(ctx, "grammars")?.trim().toLowerCase();
  const grammars = rawGrammars === "auto" ? true
    : rawGrammars === undefined || rawGrammars === "none" ? undefined : choices(rawGrammars);
  if (Array.isArray(grammars) && (grammars.length === 0 || grammars.some((id) =>
    resolveGrammarName(id) === undefined))) {
    return invalid(`invalid --grammars value "${rawGrammars}"`);
  }

  const rawModel = flagStr(ctx, "embed-model")?.trim().toLowerCase();
  const embedModel = rawModel === "default" ? DEFAULT_MODEL_ID : rawModel === "none" ? undefined : rawModel;
  if (embedModel !== undefined && !Object.hasOwn(MODELS, embedModel)) {
    return invalid(`unknown model "${embedModel}"`);
  }

  const rawAgents = flagStr(ctx, "agents")?.trim().toLowerCase();
  const agents = rawAgents === "all" ? HARNESSES
    : rawAgents === undefined || rawAgents === "none" ? undefined : choices(rawAgents);
  if (agents !== undefined && (agents.length === 0 || agents.some((id) => !(HARNESSES as readonly string[]).includes(id)))) {
    return invalid(`invalid --agents value "${rawAgents}"`);
  }
  const agentsMd = flagBool(ctx, "agents-md");
  const hooks = flagStr(ctx, "hooks");
  if (hooks !== undefined && hooks !== "default" && hooks !== "none") {
    return invalid("--hooks takes default or none");
  }
  const statusline = flagBool(ctx, "status-line");
  const queueHook = flagBool(ctx, "queue-hook");
  if (agents === undefined && (agentsMd || hooks !== undefined || statusline || queueHook)) {
    return invalid("--agents-md, --hooks, --status-line and --queue-hook require selected harnesses via --agents");
  }
  return { grammars, embedModel, agents, agentsMd, hooks, statusline, queueHook };
}

export async function detectSetupLanguages(dir: string) {
  const { readWireJournal, WIRE_JOURNAL } = await import("./wire.ts");
  const entries = readWireJournal(join(dir, ".myc", WIRE_JOURNAL))?.entries ?? [];
  const helpers = new Set(entries.filter((entry) => entry?.created && entry.kind === "new").map(({ path }) => path));
  const { files, unignored } = await listFiles(dir);
  const counts = new Map<string, number>();
  for (const path of files) {
    if (helpers.has(path)) continue;
    const lang = langOf(path);
    if (L1_LANGS.has(lang)) counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  return {
    languages: [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([id, count]) => ({ id, files: count })),
    unignored,
  };
}

export async function inspectSetup(dir: string, slug: string, existing: boolean, agentDir = dir) {
  const [{ languages, unignored }, grammars, models] = await Promise.all([
    detectSetupLanguages(agentDir),
    grammarStates(),
    Promise.all(Object.values(MODELS).map(async (model) => ({
      id: model.id, languages: model.languages, bytes: model.files.reduce((sum, file) => sum + file.bytes, 0),
      installed: await isModelPresent(model.id), used_by_default: model.id === DEFAULT_MODEL_ID,
    }))),
  ]);
  return {
    setup_plan: true as const,
    dir, slug, existing, agent_dir: agentDir,
    detected_languages: languages,
    grammars: grammars.map(({ grammar, langs, bytes, status }) => ({ id: grammar, languages: langs, bytes, status })),
    models,
    harnesses: HARNESSES,
    agent_options: {
      agents_md: { flag: "--agents-md", default: false },
      hooks: { flag: "--hooks", choices: ["default", "none"], default: "default" },
      queue_hook: { flag: "--queue-hook", default: false, harness: "claude" },
      confirmation_required: setupConfirmations(HARNESSES, "default"),
    },
    ignored_rules_unavailable_in: unignored.map(({ dir }) => dir),
    verification: { tool: "myc_prime", arguments: { diagnostics: true } },
    next: "Ask which languages, agent harnesses and embedding model to set up. For the selected harnesses, " +
      "ask whether to write the myc block in AGENTS.md and install project lifecycle hooks. " +
      "For Claude Code, also offer the optional build and test queue hook. " +
      "Explain the host confirmations for the selected setup. Run myc --json init with --grammars, --agents " +
      "and --embed-model. With selected harnesses, pass --agents-md, --hooks default or none, and --queue-hook " +
      "according to the confirmed choices. " +
      `Semantic search uses ${DEFAULT_MODEL_ID}; select default to prepare that model. ` +
      "Reconnect MCP if it was started before init. Check the connection with myc_prime {\"diagnostics\":true}.",
  };
}

export function renderSetup(data: Awaited<ReturnType<typeof inspectSetup>>): string {
  const languages = data.detected_languages.map(({ id, files }) => `${id} (${files})`).join(", ");
  return `${data.dir} · slug=${data.slug}\n` +
    (data.agent_dir === data.dir ? "" : `Agent files and language detection: ${data.agent_dir}\n`) +
    `Detected languages: ${languages || "none"}\n` +
    `Harnesses: ${data.harnesses.join(", ")}\n` +
    `Models: ${data.models.map(({ id, used_by_default }) => `${id}${used_by_default ? " (default)" : ""}`).join(", ")}\n` +
    data.agent_options.confirmation_required.map(({ instruction }) => `  ! ${instruction}\n`).join("") +
    `${data.next}\n`;
}
