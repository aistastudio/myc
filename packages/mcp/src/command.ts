/**
 * Команда `myc mcp` — регистрируется в CLI одной строкой (main.ts).
 * Команда и весь сервер живут здесь; CLI передаёт свой реестр, чтобы
 * диспетчер ходил в тот же движок команд, что и человек.
 */

import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { run, CLI_VERSION } from "@myc/cli";
import type { RunOptions, RunResult } from "@myc/cli";
import { ensureSqliteLibrary, ensureSqliteRuntime } from "@myc/store-sqlite";
import { createDispatcher, UnknownToolError, type CliOutcome } from "./dispatch.ts";
import { McpServer, serveStdio } from "./server.ts";
import { openMcpStore } from "./store.ts";
import { findMcpWorkspace } from "./workspace.ts";
import {
  AGENT_TOOLS,
  CODE_TOOLS,
  WORK_TOOLS,
  toolsForProfile,
  type McpToolDef,
  type McpProfile,
} from "./tools.ts";

type Registry = NonNullable<RunOptions["registry"]>;

/** Структурный минимум CommandContext — cli экспортирует только run(). */
interface McpCommandContext {
  readonly args: readonly string[];
  readonly flags: Readonly<Record<string, string | number | boolean>>;
  readonly globals: { readonly directory?: string | undefined; readonly db?: string | undefined };
}

const SERVER_RULES =
  "myc — this project's memory and tasks. Rules: start the session with myc_prime " +
  "and repeat it right after context compaction; take work with myc_ready{claim:true} " +
  "(one call — the task is yours, with all its context); before changing code, look " +
  "for context with myc_recall; write conclusions and decisions right away with myc_remember — " +
  "otherwise the next session won't know them. Ask the code tools about the code itself " +
  "instead of reading whole files: myc_code_map — orientation, myc_code_search and " +
  "myc_code_symbol — find, myc_skeleton — a file's API, myc_callers — blast radius " +
  "of an edit, myc_code_grep — every occurrence. WARN/degraded in an answer is not noise, " +
  "it means part of the system is down. Tools always operate the workspace of THIS server's " +
  "directory; the team server is reached only by an explicit myc sync from the repository — " +
  "its address and token live in the repository's config, never in your profile.";

/** "prime/ready/update" — имена без префикса, тот же вид, что был в справке. */
function toolList(tools: readonly McpToolDef[]): string {
  return tools.map((t) => t.name.replace(/^myc_/, "")).join("/");
}

/** Инструкции initialize: правила + свежий bootstrap-блок воркспейса (§4.4). */
async function buildInstructions(runCli: (argv: readonly string[]) => Promise<CliOutcome>): Promise<string> {
  try {
    const out = await runCli(["bootstrap", "--budget", "1500", "--json"]);
    const env = JSON.parse(out.stdout) as { ok: boolean; data?: { text?: string } };
    if (env.ok && typeof env.data?.text === "string" && env.data.text.trim().length > 0) {
      return `${SERVER_RULES}\n\n${env.data.text}`;
    }
  } catch {
    // без воркспейса агент всё равно обязан получить правила
  }
  return SERVER_RULES;
}

function makeRunCli(
  registry: Registry | undefined,
  globals: { directory?: string | undefined; db?: string | undefined },
): (argv: readonly string[], includeHumanOutput?: boolean) => Promise<CliOutcome> {
  // -C/--db внешнего вызова наследуется всеми туловыми прогонами — иначе
  // `myc -C /proj mcp` обслуживал бы чужой cwd
  const prefix: string[] = [];
  if (globals.directory !== undefined) prefix.push("-C", globals.directory);
  if (globals.db !== undefined) prefix.push("--db", globals.db);
  return async (argv, includeHumanOutput) => {
    // ПРОФИЛЬ НЕ ДЕЙСТВУЕТ НА ИНСТРУМЕНТЫ (memory-2kvd3z9et5nj): сервер
    // наследует окружение хоста, и MYC_SERVER в нём уводил remote-capable
    // команды на СЕРВЕР профиля, пока close/remember оставались локальными —
    // записи одного агента расходились на два места (инцидент 2026-10-17:
    // myc_create на сервере, его close — в локальной базе). Инструменты
    // пишут в репозиторию, которую обслуживает этот сервер; обмен остаётся
    // явным шагом человека (myc sync), и цель у него — конфиг репозитории.
    const env = { ...process.env, MYC_SERVER: "", MYC_TOKEN: "", MYC_WS: "" };
    const result: RunResult = await run(
      [...prefix, ...argv],
      { ...(registry !== undefined ? { registry } : {}), env, ...(includeHumanOutput ? { includeHumanOutput } : {}) },
    );
    const stdout =
      typeof result.stdout === "string" ? result.stdout : [...result.stdout].join("");
    return { code: result.code, stdout, stderr: result.stderr, human: result.human };
  };
}

/**
 * Подъём рантайма расширений для долгоживущего сервера (решение S45,
 * дефект myc-6lc).
 *
 * ЧЕМ ЭТО ОТЛИЧАЕТСЯ ОТ CLI И ПОЧЕМУ. В CLI команда известна заранее и
 * процесс одноразовый: `recall` просит vec0, `show` — нет. MCP-сервер живёт
 * долго и обслуживает ЛЮБОЙ инструмент своего профиля в любом порядке, а
 * `Database.setCustomSQLite` работает только до первого `new Database` в
 * процессе. Первый же `myc_prime` открыл бы базу и закрыл дорогу своей
 * библиотеке SQLite (а с ней и вектору) навсегда — ровно это и наблюдалось.
 *
 * Поэтому БИБЛИОТЕКА выбирается на старте любого сервера с воркспейсом —
 * до первого открытия базы кем угодно в процессе (включая команды CLI,
 * которые сервер прогоняет сам): это дёшево, и без неё запись на macOS 14
 * падает (memory-yxzsp11cpv6x). vec0 поднимается там же, но только если в
 * профиле есть инструмент с needsVector; профиль без них за vec0 не платит.
 *
 * Отказ подъёма сервер не убивает (И2): работа идёт без вектора, причина
 * возвращается вызывающему и попадает в degraded-строку; SQLite ниже
 * минимума откажет каждому инструменту precond-отказом с лекарством.
 */
export function vectorNeeded(tools: readonly McpToolDef[]): boolean {
  return tools.some((t) => t.needsVector === true);
}

export function raiseVectorRuntime(tools: readonly McpToolDef[]): string | undefined {
  try {
    ensureSqliteLibrary();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (!vectorNeeded(tools)) return undefined;
  try {
    ensureSqliteRuntime();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Какой проект обслуживает сервер: `-C`, иначе CLAUDE_PROJECT_DIR, иначе cwd.
 *
 * CLAUDE_PROJECT_DIR — не удобство, а единственный способ узнать проект у
 * сервера ПОЛЬЗОВАТЕЛЬСКОГО слоя: такой сервер Claude Code запускает с cwd =
 * своему каталогу настроек (`~/.claude`), а проект передаёт в этой переменной
 * (code.claude.com/docs/en/mcp: «Claude Code sets CLAUDE_PROJECT_DIR in the
 * spawned server's environment to the project root»; таблица рабочих
 * каталогов: user scope — «Your configuration directory, ~/.claude»). Для
 * проектного `.mcp.json` это тот же каталог, что и cwd.
 */
export function mcpProjectDir(
  globals: { readonly directory?: string | undefined },
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (globals.directory !== undefined) return globals.directory;
  const fromHost = env.CLAUDE_PROJECT_DIR;
  return fromHost !== undefined && fromHost.length > 0 ? fromHost : undefined;
}

/**
 * Воркспейс, который обслужит сервер, — тем же правилом, что у CLI: явный
 * `--db` — это база И её воркспейс (конфиг `workspace.toml` рядом с ней),
 * иначе подъём с разрешением git worktree в основное дерево (workspace.ts).
 * `undefined` — воркспейса нет.
 *
 * `dbPath` — файл, который откроет ПРЯМОЙ стор (myc_link, заметки, аренда).
 * Прежде при `--db` сервер отдавал `wsDir = cwd`, прямой стор открывал
 * `<cwd>/.myc/myc.db`, и при воркспейсе вокруг cwd заметки и связи уезжали
 * в его базу, а не в названную (memory-dyjt6fafz8j9).
 */
export function mcpWorkspace(
  globals: { readonly db?: string | undefined },
  startDir: string,
): { readonly wsDir: string; readonly dbPath: string } | undefined {
  if (globals.db !== undefined) {
    const dbPath = resolve(globals.db);
    if (!existsSync(dbPath)) return undefined;
    const mycDir = dirname(dbPath);
    return { wsDir: basename(mycDir) === ".myc" ? dirname(mycDir) : mycDir, dbPath };
  }
  const wsDir = findMcpWorkspace(startDir);
  return wsDir !== undefined ? { wsDir, dbPath: join(wsDir, ".myc", "myc.db") } : undefined;
}

export function createMcpCommand(registry?: Registry) {
  return {
    name: "mcp",
    summary: "start MCP server on stdio (agent tool profile)",
    flags: [
      {
        name: "profile",
        value: "string" as const,
        description: "agent (default); leader/full — separate task myc-zdk",
      },
    ],
    help:
      `Starts the MCP server on stdio (NDJSON JSON-RPC 2.0). Profile agent — ` +
      `${AGENT_TOOLS.length} tools: work — ${toolList(WORK_TOOLS)}; ` +
      `code — ${toolList(CODE_TOOLS)} (\`myc code index\` builds the index). ` +
      "Working rules and the bootstrap block reach the client in initialize.instructions.",
    handler: async (ctx: McpCommandContext) => {
      const profileRaw = ctx.flags["profile"];
      const profile = (typeof profileRaw === "string" ? profileRaw : "agent") as McpProfile;
      let tools;
      try {
        tools = toolsForProfile(profile);
      } catch (e) {
        return {
          ok: false as const,
          code: "usage.invalid",
          msg: e instanceof Error ? e.message : String(e),
          exit: 2 as RunResult["code"],
        };
      }

      // ВНЕ ВОРКСПЕЙСА — НИ ОДНОГО ИНСТРУМЕНТА И НИ СТРОКИ ИНСТРУКЦИЙ
      // (memory-bh5pbp4nyjwk). Прежде такой сервер отдавал весь профиль, каждый
      // инструмент отвечал ws.not_initialized, а instructions «myc — this
      // project's memory…» ехали в системный промпт. Пока сервер жил только в
      // `.mcp.json` проектов с myc, это был редкий случай; сервер
      // пользовательского слоя (`myc wire --scope user`) стартует в КАЖДОЙ
      // сессии на машине. Сервер при этом жив: упавший виден в /mcp как
      // сломанный. Решение принимается один раз, на старте: `myc init` посреди
      // сессии инструменты не добавит — нужен перезапуск сессии.
      const directory = mcpProjectDir(ctx.globals);
      const ws = mcpWorkspace(ctx.globals, directory ?? process.cwd());
      if (ws === undefined) {
        const idle = new McpServer({
          tools: [],
          version: CLI_VERSION,
          dispatch: async (name) => {
            throw new UnknownToolError(`unknown tool '${name}': no myc workspace here`);
          },
        });
        process.stderr.write(
          ctx.globals.db !== undefined
            ? `myc mcp: no database at ${resolve(ctx.globals.db)} (--db) — 0 tools, stdio\n`
            : `myc mcp: no myc workspace at ${resolve(directory ?? process.cwd())} — 0 tools, stdio\n`,
        );
        await serveStdio(idle, Bun.stdin.stream(), (chunk) => {
          process.stdout.write(chunk);
        });
        return { ok: true as const, data: null };
      }

      // СТРОГО ДО первого `new Database` в процессе — до buildInstructions,
      // который прогоняет `bootstrap` и тем самым открывает базу. Выбор
      // библиотеки SQLite — здесь же, для любого профиля.
      const wantsVector = vectorNeeded(tools);
      const vectorFailure = raiseVectorRuntime(tools);

      // Каталог проекта из CLAUDE_PROJECT_DIR доезжает до команд как `-C`:
      // процесс сервера пользовательского слоя стоит в ~/.claude.
      const runCli = makeRunCli(registry, { directory, db: ctx.globals.db });
      const server = new McpServer({
        tools,
        // Версия объявляется клиенту в serverInfo и это ЕДИНСТВЕННОЕ место,
        // где агент видит, какой myc к нему подключён: `myc --version` он не
        // запускает. Без неё сервер представлялся дефолтом "0.0.0" — то есть
        // врал про версию всякому клиенту, включая проверку обновлений.
        version: CLI_VERSION,
        dispatch: createDispatcher({
          runCli,
          // Прямой стор открывает ТУ ЖЕ базу, что и команды CLI этого
          // сервера: найденную подъёмом (из git worktree или вложенного
          // репозитория экосистемы myc_link и заметки иначе отказывали бы)
          // или названную `--db` — вместе с конфигом рядом с ней.
          openStore: () => openMcpStore(ws.wsDir, { extensions: wantsVector, dbPath: ws.dbPath }),
        }),
        instructions: () => buildInstructions(runCli),
      });
      // stderr — единственный легальный канал логов в stdio-транспорте
      process.stderr.write(`myc mcp: profile ${profile}, ${tools.length} tools, stdio\n`);
      if (vectorFailure !== undefined) {
        process.stderr.write(
          `myc mcp: SQLite / extension runtime failed to load, vector search unavailable: ${vectorFailure}\n`,
        );
      }
      await serveStdio(server, Bun.stdin.stream(), (chunk) => {
        process.stdout.write(chunk);
      });
      // stdout — чистый транспорт: после EOF ничего не печатаем (data:null → пустой вывод)
      return { ok: true as const, data: null };
    },
  };
}
