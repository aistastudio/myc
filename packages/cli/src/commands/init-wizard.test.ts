/**
 * Мастер `myc init` (memory-43q5mmra1cfg): вопросы — только терминал или
 * `--interactive`; без терминала init остаётся «zero questions» — от этого
 * свойства зависят агенты и все скрипты, запускающие init без stdin.
 *
 * Две среды, один код: в терминале отвечает readline, в тестах — очередь
 * строк через `ask`. E2E ниже гоняет НАСТОЯЩИЙ init --interactive под
 * пайпом: это единственная проверка readline-пути.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODEL_ID } from "@myc/embed";
import { findGrammar, GRAMMARS } from "@myc/code-intel/grammars";
import type { CommandContext, CommandResult } from "../registry.ts";
import {
  applyWizardPlan,
  runInitWizard,
  wizardEnabled,
  type Ask,
  type WizardDeps,
  type WizardPlan,
} from "./init-wizard.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function mycDir(): string {
  const d = mkdtempSync(join(tmpdir(), "myc-wiz-"));
  dirs.push(d);
  return d;
}

function ctx(flags: Record<string, string | boolean> = {}, globals: Partial<CommandContext["globals"]> = {}): CommandContext {
  return {
    args: [],
    flags,
    globals: { json: false, ndjson: false, strict: false, quiet: false, color: false, ...globals },
    warn: () => {},
    diagnostics: { add: () => {} } as unknown as CommandContext["diagnostics"],
  };
}

function scripted(answers: readonly string[]): { ask: Ask; asked: string[] } {
  const queue = [...answers];
  const asked: string[] = [];
  const ask: Ask = async (q) => {
    asked.push(q);
    return queue.shift() ?? "";
  };
  return { ask, asked };
}

const ALL = ["claude", "codex", "opencode", "kimi", "mcode", "mimo"];

describe("wizardEnabled: терминал решает, не привычка", () => {
  test("без терминала и без флага — выключен (агенты и скрипты не зависают)", () => {
    // В bun test stdin/stdout — не TTY.
    expect(wizardEnabled(ctx())).toBe(false);
  });

  test("--interactive включает; --json/--ndjson выключают даже его", () => {
    expect(wizardEnabled(ctx({ interactive: true }))).toBe(true);
    expect(wizardEnabled(ctx({ interactive: true }, { json: true }))).toBe(false);
    expect(wizardEnabled(ctx({ interactive: true }, { ndjson: true }))).toBe(false);
  });

  test("--interactive сильнее quiet: явный запрос важнее фонового шума", () => {
    // quiet без интерактива в тестах и так выключен (stdin не TTY); флаг же —
    // явное «отвечай», и он побеждает.
    expect(wizardEnabled(ctx({ interactive: true }, { quiet: true }))).toBe(true);
  });
});

describe("runInitWizard: план по ответам", () => {
  const input = (answers: readonly string[], over: Partial<Parameters<typeof runInitWizard>[0]> = {}) => {
    const { ask, asked } = scripted(answers);
    return {
      asked,
      run: () =>
        runInitWizard({
          ask,
          askSlug: true,
          defaultSlug: "defname",
          askCodeIntel: true,
          graftFound: false,
          ...over,
        }),
    };
  };

  test("свежий воркспейс: всё по цепочке, каждое поле по явному выбору", async () => {
    const i = input([
      "myslug", // slug
      "2", // code intel = auto
      "1", // модель: первая в списке = DEFAULT (multilingual)
      "y", // грамматики
      "myc.example.com/ws", // сервер (без схемы — допишется)
      "myc_token", // токен
      "", // фоновый обмен: Enter = дефолт Y = auto
      "2", // wire: choose
      "claude,codex,нет-такого", // агенты: мусор отфильтруется
      "y", // AGENTS.md
      "n", // statusline
      "y", // queue hook
    ]);
    const plan = await i.run();
    expect(plan).toEqual({
      slug: "myslug",
      codeIntel: "auto",
      embedModel: DEFAULT_MODEL_ID,
      grammars: true,
      server: { url: "https://myc.example.com/ws", token: "myc_token" },
      sync: "auto",
      agents: ["claude", "codex"],
      agentsMd: true,
      statusline: false,
      queueHook: true,
    });
  });

  test("всё по Enter — безопасные умолчания: ни сети, ни файлов, ни хуков", async () => {
    const i = input(["", "", "", "", "", "", ""]);
    const plan = await i.run();
    expect(plan).toEqual({ slug: "defname", codeIntel: "builtin" });
  });

  test("существующий воркспейс: о слаге и code_intel не спрашивают", async () => {
    const i = input(["0", "n", "", "3"], { askSlug: false, askCodeIntel: false, graftFound: true });
    const plan = await i.run();
    expect(plan).toEqual({});
    for (const q of i.asked) {
      expect(q).not.toContain("Slug");
      expect(q).not.toContain("Code intelligence");
    }
  });

  test("мусорный слаг пере-спрашивается, после трёх попыток — умолчание", async () => {
    const bad = input(["BAD", "тоже-нет", "!!!", "", "", "", "", ""]);
    expect((await bad.run()).slug).toBe("defname");
    const ok = input(["BAD", "good1", "", "", "", "", "", ""]);
    expect((await ok.run()).slug).toBe("good1");
  });

  test("code intel off подавляет вопрос о грамматиках", async () => {
    const i = input(["slug1", "off", "0", "", "", "3"]);
    const plan = await i.run();
    expect(plan.codeIntel).toBe("off");
    expect(plan.grammars).toBeUndefined();
    expect(i.asked.some((q) => q.includes("grammars"))).toBe(false);
  });

  test("сервер без схемы получает https://; пустой токен — без файла", async () => {
    const i = input(["slug1", "1", "0", "n", "myc.host.example/ws", "", "n", "3"]);
    const plan = await i.run();
    expect(plan.server).toEqual({ url: "https://myc.host.example/ws" });
    expect(plan.sync).toBe("manual");
  });
});

describe("applyWizardPlan: записывает и зовёт, ничего не роняя", () => {
  const okResult: CommandResult = { ok: true, data: null };
  const deps = (over: Partial<WizardDeps> = {}): { deps: WizardDeps; calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        runModelsFetch: async (_c, id) => (calls.push(`model:${id}`), okResult),
        runCodeFetch: async () => (calls.push("grammars"), okResult),
        runWire: async (_c, f) => (calls.push(`wire:${JSON.stringify(f)}`), okResult),
        ...over,
      },
    };
  };

  test("сервер и токен — в конфиг и в .myc/token; sync — рядом", async () => {
    const dir = mycDir();
    const { deps: d } = deps();
    const plan: WizardPlan = {
      server: { url: "https://s.example/ws", token: "myc_t" },
      sync: "auto",
    };
    const r = await applyWizardPlan(ctx(), plan, { mycDir: dir }, d);
    expect(readFileSync(join(dir, "workspace.toml"), "utf8")).toContain('server = "https://s.example/ws"');
    expect(readFileSync(join(dir, "workspace.toml"), "utf8")).toContain('sync = "auto"');
    expect(readFileSync(join(dir, "token"), "utf8")).toBe("myc_t\n");
    expect(r.applied).toEqual(['server = "https://s.example/ws"', ".myc/token", 'sync = "auto"']);
    expect(r.next).toContain("myc sync");
    expect(r.warnings).toEqual([]);
  });

  test("без токена — WARN, а не отказ: воркспейс уже создан", async () => {
    const dir = mycDir();
    const { deps: d } = deps();
    const r = await applyWizardPlan(ctx(), { server: { url: "https://s.example" } }, { mycDir: dir }, d);
    expect(r.warnings.map((w) => w.code)).toEqual(["wizard.token"]);
    expect(readFileSync(join(dir, "workspace.toml"), "utf8")).toContain("server");
  });

  test("модель, грамматики и wire зовутся теми же обработчиками, с правильными флагами", async () => {
    const dir = mycDir();
    const { deps: d, calls } = deps();
    const plan: WizardPlan = {
      embedModel: "bge-small-en-v1.5-q8",
      grammars: true,
      agents: ["claude", "opencode"],
      agentsMd: true,
      queueHook: true,
    };
    const r = await applyWizardPlan(ctx(), plan, { mycDir: dir }, d);
    expect(calls[0]).toBe("model:bge-small-en-v1.5-q8");
    expect(calls[1]).toBe("grammars");
    expect(JSON.parse(calls[2]!.slice(5))).toEqual({
      agents: "claude,opencode",
      "agents-md": true,
      "queue-hook": true,
    });
    expect(r.applied).toContain("wired: claude,opencode");
    expect(r.next).toContain("myc ready");
  });

  test("явные языки, модель и харнесс применяются из корня целевого проекта", async () => {
    const root = mycDir();
    const dir = join(root, ".myc");
    const calls: unknown[] = [];
    const d: WizardDeps = {
      runModelsFetch: async (c, model) => (calls.push([c.globals.directory, model]), okResult),
      runCodeFetch: async (c, langs) => (calls.push([c.globals.directory, langs]), okResult),
      runWire: async (c, flags) => (calls.push([c.globals.directory, flags["agents"]]), okResult),
    };
    await applyWizardPlan(ctx(), { embedModel: DEFAULT_MODEL_ID, grammars: ["rust"], agents: ["codex"] }, { mycDir: dir }, d);
    expect(calls).toEqual([[root, DEFAULT_MODEL_ID], [root, ["rust"]], [root, "codex"]]);
  });

  test("сбой пост-шага — в warnings, applied его не содержит, init не падает", async () => {
    const dir = mycDir();
    const fail: CommandResult = { ok: false, code: "usage.invalid", msg: "нет сети", exit: 2 };
    const { deps: d } = deps({ runModelsFetch: async () => fail });
    const r = await applyWizardPlan(ctx(), { embedModel: DEFAULT_MODEL_ID }, { mycDir: dir }, d);
    expect(r.warnings.map((w) => w.code)).toEqual(["wizard.model"]);
    expect(r.applied).toEqual([]);
  });

  test("пустой план — тишина", async () => {
    const { deps: d, calls } = deps();
    const r = await applyWizardPlan(ctx(), {}, { mycDir: mycDir() }, d);
    expect(calls).toEqual([]);
    expect(r).toEqual({ applied: [], next: [], warnings: [] });
  });
});

// ---------------------------------------------------------------------------
// E2E: настоящий init --interactive под пайпом (проверяет readline-путь)
// ---------------------------------------------------------------------------

const CLI_ENTRY = join(import.meta.dir, "..", "main.ts");

test("agent setup: plan is read-only and init applies the selected Rust grammar and harness", async () => {
  const root = mycDir();
  const project = join(root, "project");
  const cache = join(root, "grammars");
  mkdirSync(project);
  mkdirSync(cache);
  writeFileSync(join(project, "lib.rs"), "pub fn ready() {}\n");
  writeFileSync(join(project, "tests.py"), "def helper():\n    pass\n");
  copyFileSync(findGrammar("rust", {})!, join(cache, GRAMMARS.rust.file));
  const env = { ...spawnEnv(), MYC_HOME: root, MYC_MODELS_DIR: join(root, "models"), MYC_GRAMMARS_DIR: cache, MYC_DRAIN: "0" };
  const run = async (...flags: string[]) => {
    const proc = Bun.spawn([process.execPath, CLI_ENTRY, "--json", "init", "project", ...flags], {
      cwd: root, env, stdout: "pipe", stderr: "pipe",
    });
    const [exit, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    return { exit, envelope: JSON.parse(out) };
  };

  const plan = await run("--plan");
  expect(plan.exit).toBe(0);
  expect(plan.envelope.data.detected_languages).toEqual([{ id: "py", files: 1 }, { id: "rust", files: 1 }]);
  expect(plan.envelope.data.harnesses).toContain("codex");
  expect(plan.envelope.data.models).toContainEqual(expect.objectContaining({ id: DEFAULT_MODEL_ID, used_by_default: true }));
  expect(plan.envelope.data.verification).toEqual({ tool: "myc_prime", arguments: { diagnostics: true } });
  expect(plan.envelope.data.agent_options).toMatchObject({
    agents_md: { flag: "--agents-md", default: false },
    hooks: { flag: "--hooks", choices: ["default", "none"] },
    queue_hook: { flag: "--queue-hook", harness: "claude" },
  });
  expect(existsSync(join(project, ".myc"))).toBe(false);

  const invalid = await run("--grammars", "rust,unrecognized-language");
  expect(invalid.envelope.error.code).toBe("usage.setup");
  expect(existsSync(join(project, ".myc"))).toBe(false);

  const applied = await run("--grammars", "rust", "--grammars", "rs", "--agents", "codex", "--embed-model", "none", "--agents-md", "--hooks", "default");
  expect(applied.exit).toBe(0);
  expect(applied.envelope.data.wizard.applied).toEqual(["code grammars: rust,rs", "wired: codex"]);
  expect(applied.envelope.data.wizard.next).toContain("myc code index");
  expect(applied.envelope.data.wizard.wiring.confirmation_required.map(({ step }: { step: string }) => step))
    .toEqual(["project_trust", "hook_review"]);
  expect(applied.envelope.data.wizard.wiring.actions.map(({ path }: { path: string }) => path)).toContain(".codex/hooks.json");
  expect(existsSync(join(project, ".myc", "myc.db"))).toBe(true);
  expect(existsSync(join(project, ".codex", "config.toml"))).toBe(true);
  expect(existsSync(join(project, "AGENTS.md"))).toBe(true);
  expect(existsSync(join(cache, GRAMMARS.python.file))).toBe(false);

  unlinkSync(join(project, "tests.py"));
  const repeated = await run("--grammars", "auto", "--embed-model", "none");
  expect(repeated.exit).toBe(0);
  expect(repeated.envelope.data.idempotent).toBe(true);
  expect(repeated.envelope.data.wizard.applied).toEqual(["code grammars"]);
}, 15_000);

test("agent setup: MCP and skills can be wired without lifecycle hooks or edits to AGENTS.md", async () => {
  const project = mycDir();
  const instructions = "# Existing instructions\n";
  writeFileSync(join(project, "AGENTS.md"), instructions);
  const env = { ...spawnEnv(), HOME: project, MYC_HOME: project, MYC_DRAIN: "0" };
  const run = (...flags: string[]) => Bun.spawnSync([process.execPath, CLI_ENTRY, "--json", "init", ...flags], { cwd: project, env });
  expect(JSON.parse(run("--hooks", "none").stdout.toString()).error.code).toBe("usage.setup");
  const result = run("--agents", "claude,codex", "--hooks", "none");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const { data: { wizard } } = JSON.parse(result.stdout.toString());
  expect(wizard.wiring.events).toEqual([]);
  expect(wizard.wiring.skipped_events).toEqual([]);
  expect(wizard.wiring.confirmation_required.map(({ step }: { step: string }) => step))
    .toEqual(["project_trust", "project_trust", "mcp_approval"]);
  expect(existsSync(join(project, ".codex", "config.toml"))).toBe(true);
  expect(existsSync(join(project, ".mcp.json"))).toBe(true);
  expect(existsSync(join(project, ".claude", "skills", "myc", "SKILL.md"))).toBe(true);
  expect(existsSync(join(project, ".codex", "hooks.json"))).toBe(false);
  expect(existsSync(join(project, ".claude", "helpers", "myc-hooks.mjs"))).toBe(false);
  expect(readFileSync(join(project, "AGENTS.md"), "utf8")).toBe(instructions);
}, 15_000);

test("agent setup: worktree gets agent files and keeps the shared workspace database", () => {
  const root = realpathSync(mycDir());
  const main = join(root, "main");
  const linked = join(root, "linked");
  mkdirSync(main);
  const env = { ...spawnEnv(), HOME: root, MYC_HOME: root, MYC_DRAIN: "0" };
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@example.test", ...args], { cwd: main, env });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "Initial commit");
  git("worktree", "add", "-qb", "linked", linked);
  const sub = join(linked, "src");
  mkdirSync(sub);
  writeFileSync(join(sub, "main.go"), "package main\n");

  function init(...flags: string[]) {
    const result = Bun.spawnSync([process.execPath, CLI_ENTRY, "--json", "init", ...flags], { cwd: sub, env });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString()).data;
  }
  expect(init("--plan")).toMatchObject({ dir: main, agent_dir: linked, detected_languages: [{ id: "go", files: 1 }] });
  expect(init("--agents", "codex,claude", "--agents-md", "--hooks", "default")).toMatchObject({
    dir: main,
    db: { path: join(main, ".myc", "myc.db") },
    wizard: { wiring: { root: linked } },
  });
  for (const path of ["AGENTS.md", ".codex/hooks.json", ".claude/settings.json"]) {
    expect(existsSync(join(linked, path))).toBe(true);
    expect(existsSync(join(main, path))).toBe(false);
  }
  expect(existsSync(join(linked, ".myc", "myc.db"))).toBe(false);
}, 15_000);

function spawnEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    NO_COLOR: "1",
    MYC_SERVER: "",
    MYC_TOKEN: "",
  };
}

async function runInit(dir: string, argv: readonly string[], answers?: string): Promise<number> {
  const child = Bun.spawn([process.execPath, CLI_ENTRY, ...argv], {
    cwd: dir,
    env: spawnEnv(),
    stdin: answers === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (answers !== undefined) {
    const input = child.stdin;
    if (input !== null && input !== undefined) {
      input.write(answers);
      input.end();
    }
  }
  return await child.exited;
}

describe("E2E: init --interactive под пайпом", () => {
  test("мастер отвечает через stdin и создаёт воркспейс по ответам", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myc-wiz-e2e-"));
    dirs.push(dir);
    // slug, code intel, модель, грамматики, сервер (пропуск), wire (пропуск)
    const code = await runInit(dir, ["init", "--interactive"], "e2eslug\n1\n0\nn\n\n3\n");
    expect(code).toBe(0);
    const toml = readFileSync(join(dir, ".myc", "workspace.toml"), "utf8");
    expect(toml).toContain('slug = "e2eslug"');
    expect(toml).toContain('code_intel = "builtin"');
  }, 30_000);

  test("без --interactive и без терминала init задаёт ноль вопросов", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myc-wiz-e2e-"));
    dirs.push(dir);
    // stdin закрыт, ответов нет: если бы init ждал ответ — он бы завис и упал по таймауту.
    const code = await runInit(dir, ["init"]);
    expect(code).toBe(0);
    const toml = readFileSync(join(dir, ".myc", "workspace.toml"), "utf8");
    expect(toml).toContain("code_intel");
  }, 30_000);
});
