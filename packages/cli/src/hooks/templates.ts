/**
 * Файлы, которые генерирует `myc wire` (§6.4–6.6, решение D10).
 *
 * Правило D10 одно и оно жёсткое: myc пишет ЦЕЛИКОМ только свои файлы —
 * helper и skill. Чужие конфиги мержатся точечно, `CLAUDE.md` не трогается
 * вообще, `AGENTS.md` — только блок между маркерами и только с согласия
 * пользователя. Урок graft: чужой `CLAUDE.md` — территория пользователя,
 * переписать его значит сломать доверие один раз навсегда.
 *
 * Второе правило — нулевой ущерб при отсутствии myc: helper обязан отработать
 * и выйти с кодом 0, даже если бинаря нет вовсе. Хук, который валит сессию
 * агента, удаляют вместе с инструментом.
 */

export type HookEvent = "session-start" | "pre-compact" | "post-edit" | "stop";

/**
 * Все события списком. Нужен именно список, а не тип: `MYC_HOOK` приходит
 * строкой из окружения, и проверить её принадлежность типу в рантайме нечем —
 * а отметку хука ставит только известное событие (см. hooks/counters.ts).
 */
export const HOOK_EVENTS: readonly HookEvent[] = [
  "session-start",
  "pre-compact",
  "post-edit",
  "stop",
];

export type ClaudeEvent = "SessionStart" | "PreCompact" | "PostToolUse" | "Stop";

export interface HookSpec {
  readonly event: HookEvent;
  readonly claudeEvent: ClaudeEvent;
  readonly matcher?: string;
  /** Таймаут, который видит хост, в мс; в конфиг хоста уходит секундами (все три хоста считают в секундах). */
  readonly timeoutMs: number;
  /** Таймаут внутри helper'а — на 500 мс меньше хостового (§6.4). */
  readonly innerMs: number;
  /** Команда myc; хук не ставится, если её нет в реестре этой сборки. */
  readonly command: string;
  /**
   * Команды ЕЩЁ НЕТ, и вот задача, которая её заведёт.
   *
   * Имя команды здесь — такое же обещание пользователю, как в подсказке
   * отказа, только через другую дверь: `myc wire` печатает его в WARN
   * «команды `myc X` нет в этой сборке». Сторож советов эту дверь не видел
   * (имя доезжает подстановкой, а не литералом), и опечатка в спеке жила бы
   * молча (memory-gbp45ytdv6e6). Теперь он сверяет `command` с реестром, а
   * это поле — единственный способ сказать «знаю, что нет, вот задача».
   * Когда команда появится, сторож потребует убрать пометку.
   */
  readonly planned?: string;
  /** Выражение аргументов на JS — подставляется в helper как есть. */
  readonly argsExpr: string;
  /** Блокирует агента и обязан вернуть текст в контекст. */
  readonly injectsContext: boolean;
}

/**
 * Таблица §6.1 целиком. `user-prompt` отсутствует намеренно: он платит
 * латентностью на КАЖДОМ сообщении, а попадает редко, и включается отдельно.
 */
export const HOOK_SPECS: readonly HookSpec[] = [
  {
    event: "session-start",
    claudeEvent: "SessionStart",
    timeoutMs: 3000,
    innerMs: 2500,
    command: "prime",
    // --session: личность сессии хоста (S58). Без неё сессионная память в
    // контекст не попадает вовсе, а prime честно печатает «сессия не указана».
    argsExpr: `["prime", "--budget", "2000", "--format", "agent", "--session", payload.session_id ?? ""]`,
    injectsContext: true,
  },
  {
    event: "pre-compact",
    claudeEvent: "PreCompact",
    matcher: "manual|auto",
    timeoutMs: 8000,
    innerMs: 7500,
    command: "absorb-session",
    argsExpr: `["absorb-session", "--reason", payload.trigger ?? "auto", "--transcript", payload.transcript_path ?? "-", "--budget", payload.trigger === "manual" ? "2000" : "1200", "--agent", "claude", "--session", payload.session_id ?? "", "--hook-output", HOOK_OUTPUT]`,
    injectsContext: true,
  },
  {
    event: "post-edit",
    claudeEvent: "PostToolUse",
    matcher: "Write|Edit|MultiEdit|NotebookEdit",
    timeoutMs: 1500,
    innerMs: 1000,
    command: "anchor",
    argsExpr: `["anchor", "touch", payload?.tool_input?.file_path ?? ""]`,
    injectsContext: false,
  },
  {
    event: "stop",
    claudeEvent: "Stop",
    timeoutMs: 2000,
    innerMs: 1500,
    command: "close-session",
    // Команды в сборке нет: memory-2v4kzpg90a5b. `myc wire` говорит об этом
    // вслух и хук не ставит — а сторож советов теперь знает, что это
    // названное отсутствие, а не опечатка.
    planned: "memory-2v4kzpg90a5b",
    argsExpr: `["close-session", "--transcript", payload.transcript_path ?? "-"]`,
    injectsContext: false,
  },
];

const GENERATED = "сгенерирован `myc wire`; правки будут перезаписаны";

/** Один и тот же поиск бинаря во всех трёх helper'ах — чтобы не разъехались. */
const BIN_LOOKUP = (directory = "DIR") => [
  "function bin() {",
  "  const env = process.env.MYC_BIN;",
  "  if (env && existsSync(env)) return env;",
  '  for (const p of ["node_modules/.bin/myc", "dist/myc", ".myc/bin/myc"]) {',
  `    const abs = join(${directory}, p);`,
  "    if (existsSync(abs)) return abs;",
  "  }",
  '  const home = join(process.env.HOME ?? "", ".myc/bin/myc");',
  "  if (existsSync(home)) return home;",
  '  return "myc"; // PATH; если и там нет — spawnSync вернёт ошибку, и мы выйдем 0',
  "}",
].join("\n");

export interface HelperOptions {
  readonly events: readonly HookEvent[];
  /** json — структурный вывод для Claude Code; text — обычный stdout (§6.2). */
  readonly hookOutput: "json" | "text";
}

export function claudeHelper(opts: HelperOptions): string {
  const specs = HOOK_SPECS.filter((s) => opts.events.includes(s.event));
  const limits = specs.map((s) => `  "${s.event}": ${s.innerMs},`).join("\n");
  const args = specs.map((s) => `  "${s.event}": ${s.argsExpr},`).join("\n");
  return `#!/usr/bin/env node
// .claude/helpers/myc-hooks.mjs — ${GENERATED}.
//
// Правило одно: myc НИКОГДА не валит сессию агента. Любая ошибка, любой
// таймаут, отсутствие бинаря — выход 0 и пустой stdout.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const EV = process.argv[2];
const DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const HOOK_OUTPUT = ${JSON.stringify(opts.hookOutput)};

const LIMIT = {
${limits}
}[EV] ?? 2000;

${BIN_LOOKUP()}

let payload = {};
try {
  payload = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {}

const ARGS = {
${args}
}[EV];

// post-edit без пути файла — работы нет; выходим до spawn.
if (!ARGS || (EV === "post-edit" && !ARGS[2])) process.exit(0);

try {
  const r = spawnSync(bin(), ARGS, {
    cwd: DIR,
    timeout: LIMIT,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, MYC_HOOK: EV, MYC_HOOK_AGENT: "claude" },
  });
  if (r.status === 0 && r.stdout) process.stdout.write(r.stdout);
} catch {}

process.exit(0);
`;
}

/**
 * Пользовательский слой Claude Code (`myc wire --scope user`,
 * memory-bh5pbp4nyjwk).
 *
 * ЗАЧЕМ. orca создаёт агентам git worktree вложенных репозиториев вне дерева
 * воркспейса (`~/orca/workspaces/<repo>/<ветка>`). Для Claude Code проект такого
 * агента — сам worktree, а в нём только файлы командного репозитория: ни
 * хуков myc, ни MCP. Единственный слой, который Claude Code читает там и
 * который не принадлежит команде, — пользовательский (`~/.claude`).
 *
 * ЦЕНА ЭТОГО СЛОЯ. Файл отсюда зовёт КАЖДАЯ сессия на машине — и в проектах
 * без myc. Поэтому до всего остального стоит сторож без единого процесса:
 *   1. есть ли здесь воркспейс myc — тот же подъём, что у самого myc
 *      (commands/wsfind.ts): первый `.myc/myc.db` вверх, домашний каталог —
 *      только как стартовый (его `.myc` — личный ярус); из git worktree —
 *      тот же подъём от того же места в основном дереве (`.git` — файл
 *      `gitdir: …`, внутри служебного каталога — `commondir`);
 *   2. не проводит ли проект myc сам: его `.claude/settings.json` (или
 *      `.local`) зовёт СВОЙ `.claude/helpers/<mark>`, и этот helper на месте —
 *      тогда работу делает он, а этот молчит, иначе prime попал бы в контекст
 *      дважды (хуки пользовательского и проектного слоя Claude Code запускает
 *      оба, одинаковые команды схлопывает, а наши разные).
 * Нет воркспейса или проводка своя — выход 0 и пустой вывод, myc не
 * запускается: хук стоит один старт node.
 *
 * Сторож — текст, который вклеивается в начало helper'а: так же он встаёт и
 * перед helper'ом очереди (его текст живёт в queue-hook.ts и здесь не
 * меняется). Импорты и имена — с префиксом `__myc`, чтобы не столкнуться с
 * именами того, перед чем он стоит; импорты ESM поднимаются, так что
 * `process.exit(0)` сторожа срабатывает раньше любого кода helper'а.
 */
export function userScopeGuard(selfDir: string, mark: string): string {
  return `${GUARD_IMPORTS}
// ---- user-layer guard: decides first and starts no process ----------------
// This helper lives in the user layer, so every Claude Code session on the
// machine runs it, with myc or without. It goes on only when (1) there is a
// myc workspace here and (2) the project does not wire myc itself.
const __MYC_SELF_DIR = ${JSON.stringify(selfDir)};
const __MYC_MARK = ${JSON.stringify(mark)};

${WORKSPACE_WALK}
// The project's own myc wiring: its settings run its own helper (not this
// file), and that helper exists — then it does the work.
function __mycProjectWired(dir) {
  if (!__mycFs.existsSync(__mycPath.join(dir, ".claude", "helpers", __MYC_MARK))) return false;
  for (const name of ["settings.json", "settings.local.json"]) {
    let settings;
    try {
      settings = JSON.parse(__mycFs.readFileSync(__mycPath.join(dir, ".claude", name), "utf8"));
    } catch {
      continue;
    }
    const hooks = settings !== null && typeof settings === "object" ? settings.hooks : null;
    if (hooks === null || typeof hooks !== "object") continue;
    for (const list of Object.values(hooks)) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const handlers = entry !== null && typeof entry === "object" && Array.isArray(entry.hooks) ? entry.hooks : [];
        for (const h of handlers) {
          const cmd = h !== null && typeof h === "object" ? h.command : undefined;
          if (typeof cmd === "string" && cmd.includes(__MYC_MARK) && !cmd.includes(__MYC_SELF_DIR)) return true;
        }
      }
    }
  }
  return false;
}

{
  let go = false;
  try {
    const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    go = __mycWorkspace(dir) !== "" && !__mycProjectWired(dir);
  } catch {}
  if (!go) process.exit(0);
}
// ---- end of the user-layer guard -------------------------------------------
`;
}

/** Импорты сторожа — одни и те же у helper'а Claude Code и у плагина opencode. */
const GUARD_IMPORTS = `import * as __mycFs from "node:fs";
import * as __mycPath from "node:path";
import { homedir as __mycHomedir } from "node:os";
`;

/**
 * Поиск воркспейса myc без единого процесса — тот же подъём, что у самого myc
 * (commands/wsfind.ts). Один текст на два хоста пользовательского слоя: helper
 * Claude Code (исполняет node) и плагин opencode (исполняет Bun, встроенный в
 * opencode), поэтому это чистый JS без типов: такой текст годится обоим.
 */
const WORKSPACE_WALK = `// The walk-up of myc itself: the first .myc/myc.db upwards. The home
// directory counts only as the starting point: its .myc is the personal
// tier, not a project's workspace.
function __mycClimb(start) {
  const boundary = __mycPath.resolve(process.env.MYC_HOME ?? __mycHomedir());
  const dirs = [];
  let dir = __mycPath.resolve(start);
  for (let climbed = false; ; climbed = true) {
    if (climbed && dir === boundary) break;
    dirs.push(dir);
    if (__mycFs.existsSync(__mycPath.join(dir, ".myc", "myc.db"))) return { hit: dir, dirs };
    const parent = __mycPath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { hit: "", dirs };
}

// A git worktree: .git is a file "gitdir: <dir>", and <dir>/commondir names
// the shared .git of the main tree. undefined — not a worktree; "" — the
// worktree's main tree is gone.
function __mycMainTree(dir) {
  let text;
  try {
    text = __mycFs.readFileSync(__mycPath.join(dir, ".git"), "utf8");
  } catch {
    return undefined;
  }
  const m = /^gitdir:\\s*(.+?)\\s*$/m.exec(text);
  if (m === null) return undefined;
  const gitDir = __mycPath.resolve(dir, m[1]);
  let common;
  try {
    common = __mycPath.resolve(gitDir, __mycFs.readFileSync(__mycPath.join(gitDir, "commondir"), "utf8").trim());
  } catch {
    // No commondir: a submodule, or a worktree whose main tree was taken away.
    if (__mycPath.basename(__mycPath.dirname(gitDir)) !== "worktrees") return undefined;
    common = __mycPath.dirname(__mycPath.dirname(gitDir));
    if (__mycPath.basename(common) !== ".git") return undefined;
  }
  const main = __mycPath.dirname(common);
  return __mycFs.existsSync(main) ? main : "";
}

// The same search myc runs: here, else from the same place in the main tree.
function __mycWorkspace(start) {
  const local = __mycClimb(start);
  if (local.hit !== "") return local.hit;
  for (const dir of local.dirs) {
    const main = __mycMainTree(dir);
    if (main === undefined) continue;
    if (main === "") return "";
    const rest = __mycPath.relative(dir, __mycPath.resolve(start));
    const from = rest.startsWith("..") || __mycPath.isAbsolute(rest) ? __mycPath.resolve(start) : rest === "" ? main : __mycPath.join(main, rest);
    return __mycClimb(from).hit;
  }
  return "";
}
`;

export interface UserHelperOptions extends HelperOptions {
  /** Абсолютный каталог helper'ов пользовательского слоя: по нему сторож отличает себя от проектного. */
  readonly selfDir: string;
  /** myc, выбранный при wire: абсолютный путь или `myc` (PATH). */
  readonly mycBin: string;
}

/**
 * `~/.claude/helpers/myc-hooks.mjs`. Тело — то же, что у проектного helper'а
 * (claudeHelper): те же события, аргументы, внутренние таймауты и правило
 * «myc никогда не валит сессию»; отличий три — сторож (userScopeGuard) в
 * начале, myc, выбранный при wire, и поиск бинаря БЕЗ путей от каталога
 * проекта: в пользовательском слое проект — чужой репозиторий, и его
 * `node_modules/.bin/myc` или `dist/myc` к myc отношения не имеют.
 */
export function claudeUserHelper(opts: UserHelperOptions): string {
  const specs = HOOK_SPECS.filter((s) => opts.events.includes(s.event));
  const limits = specs.map((s) => `  "${s.event}": ${s.innerMs},`).join("\n");
  const args = specs.map((s) => `  "${s.event}": ${s.argsExpr},`).join("\n");
  return `#!/usr/bin/env node
// ${opts.selfDir}/myc-hooks.mjs — generated by \`myc wire --scope user\`; edits will be overwritten.
//
// The rule of every myc hook: myc NEVER breaks the agent's session. Any error,
// any timeout, a missing binary — exit 0 and empty stdout.
${userScopeGuard(opts.selfDir, "myc-hooks.mjs")}
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const EV = process.argv[2];
const DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const HOOK_OUTPUT = ${JSON.stringify(opts.hookOutput)};
const WIRED_BIN = ${JSON.stringify(opts.mycBin)};

const LIMIT = {
${limits}
}[EV] ?? 2000;

// MYC_BIN, then the myc chosen by wire, then ~/.myc/bin, then PATH. Nothing
// relative to the project: in the user layer it is someone else's repository.
function bin() {
  const env = process.env.MYC_BIN;
  if (env && existsSync(env)) return env;
  if (WIRED_BIN !== "myc" && existsSync(WIRED_BIN)) return WIRED_BIN;
  const home = join(process.env.HOME ?? "", ".myc/bin/myc");
  if (existsSync(home)) return home;
  return "myc";
}

let payload = {};
try {
  payload = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {}

const ARGS = {
${args}
}[EV];

// post-edit with no file path has nothing to do: exit before spawning.
if (!ARGS || (EV === "post-edit" && !ARGS[2])) process.exit(0);

try {
  const r = spawnSync(bin(), ARGS, {
    cwd: DIR,
    timeout: LIMIT,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, MYC_HOOK: EV, MYC_HOOK_AGENT: "claude" },
  });
  if (r.status === 0 && r.stdout) process.stdout.write(r.stdout);
} catch {}

process.exit(0);
`;
}

/**
 * Helper очереди для пользовательского слоя: сторож + текст queueHelper()
 * без изменений (без его первой строки — shebang у файла один). Текст
 * helper'а очереди принадлежит queue-hook.ts; здесь он только оборачивается.
 */
export function withUserScopeGuard(helper: string, selfDir: string, mark: string, header: string): string {
  const nl = helper.indexOf("\n");
  if (!helper.startsWith("#!") || nl === -1) throw new Error("helper text without a shebang line: the user-scope guard has nowhere to go");
  return `${helper.slice(0, nl + 1)}${header}\n${userScopeGuard(selfDir, mark)}${helper.slice(nl + 1)}`;
}

/**
 * Codex (`.codex/myc-hooks.mjs` + `.codex/hooks.json`).
 *
 * Всё ниже установлено ЧТЕНИЕМ бинаря codex-cli 0.153.4
 * (`/Applications/ChatGPT.app/Contents/Resources/codex`) И ЖИВЫМ ПРОГОНОМ
 * `codex exec` на изолированном `CODEX_HOME`, а не догадкой. Локальный
 * `/opt/homebrew/bin/codex` сломан (`spawn …/codex-darwin-arm64/vendor/…
 * ENOENT`), рабочий бинарь — только в ChatGPT.app.
 *
 * 1. `notify` МЁРТВ И ОСТАЁТСЯ МЁРТВЫМ. Единственное его событие —
 *    `agent-turn-complete`, а поля payload перечислены в
 *    `hooks/src/legacy_notify.rs` целиком: `thread-id`, `turn-id`, `cwd`,
 *    `client`, `input-messages`, `last-assistant-message`. Ни стенограммы, ни
 *    события сжатия там нет. Хук эпизода через `notify` звал
 *    `absorb-session --transcript "-"` на пустой stdin, получал `empty`, и
 *    единственным его следом был счётчик, выдававший пустоту за здоровье.
 *
 * 2. РАБОЧИЙ ПУТЬ — СИСТЕМА ХУКОВ, и она ЕСТЬ В ПРОЕКТЕ. Прежняя запись в
 *    этом файле утверждала, что конфиг у неё только пользовательский
 *    (`~/.codex/hooks.json`), и это оказалось неверно: `codex` читает ОБА
 *    слоя, и проектный тоже. Живой ответ `hooks/list` app-server'а на проект
 *    с файлом `<проект>/.codex/hooks.json` перечисляет наши записи с
 *    `"source": "project"`, а до доверия проекту тот же codex печатает
 *    `configWarning`: «Project-local config, hooks, and exec policies are
 *    disabled in the following folders until the project is trusted» и
 *    называет `<проект>/.codex`. Значит положение у Codex НЕ как у Kimi:
 *    писать блок человеку в `$HOME` не нужно, D10 соблюдается — файл лежит
 *    внутри проекта.
 *
 * 3. ФОРМА ФАЙЛА — форма Claude Code: `hooks.<Event>[] = {matcher?, hooks:
 *    [{type:"command", command, timeout}]}`. События: `PreToolUse,
 *    PermissionRequest, PostToolUse, PreCompact, PostCompact, SessionStart,
 *    SessionEnd, UserPromptSubmit, SubagentStart, SubagentStop, Stop,
 *    Interrupt`. `timeout` — СЕКУНДЫ (внутри это `hook.timeout_sec`, а
 *    app-server отдаёт его как `timeoutSec`; у Claude Code 2.1.267 то же
 *    поле тоже в секундах — прежде здесь стояло «в миллисекундах», и wire
 *    писал Claude Code хуки с таймаутом в 1000 раз длиннее задуманного,
 *    см. hostTimeoutSeconds в commands/wire.ts). Команда исполняется ЧЕРЕЗ SHELL и с
 *    cwd = рабочий каталог сессии, в том числе подкаталог. Команда
 *    ищет helper от корня git, затем в основном дереве linked worktree.
 *    Подстановка
 *    `\${…}` в команде для SessionStart НЕ работает («hook input placeholder
 *    was not found», хук молча не запускается), поэтому путь относительный.
 *
 * 4. ВХОД — JSON на stdin. Схемы вкомпилированы в бинарь
 *    (`*.command.input`), и живой прогон их подтвердил дословно:
 *    SessionStart — `session_id, transcript_path, cwd, hook_event_name,
 *    model, permission_mode, source(startup|resume|clear|compact)`;
 *    PreCompact — `session_id, turn_id, transcript_path, cwd,
 *    hook_event_name, model, trigger(manual|auto)`.
 *
 * 5. КУДА ВОЗВРАЩАТЬ ПАКЕТ. `session-start.command.output` содержит
 *    `hookSpecificOutput.additionalContext` — и он ДОХОДИТ ДО МОДЕЛИ:
 *    в живом прогоне маркер, отданный хуком, вернулся дословно в ответе
 *    модели и лежит в rollout как `developer`-сообщение. А
 *    `pre-compact.command.output` — это ровно `continue, stopReason,
 *    suppressOutput, systemMessage`, и `additionalContext` там НЕТ. Поэтому
 *    helper печатает пакет только на session-start, а на pre-compact молчит.
 *    Потери нет: codex зовёт SessionStart СНОВА сразу после сжатия, с
 *    `source: "compact"` — это видно в том же прогоне, где PreCompact
 *    сработал дважды. То есть эпизод пишет pre-compact, а отдаёт его в
 *    контекст следующий за ним session-start, через обычный `myc prime`.
 *
 * 6. СТЕНОГРАММА ЕСТЬ И ОНА ФАЙЛОМ: `transcript_path` — путь к rollout JSONL
 *    (`<CODEX_HOME>/sessions/<Y>/<M>/<D>/rollout-*.jsonl`), в живом прогоне
 *    непустой и у SessionStart, и у PreCompact. Формат — свой:
 *    `{"type":"response_item","payload":{…}}`, блоки текста называются
 *    `input_text`/`output_text`, вызовы инструментов —
 *    `custom_tool_call`/`function_call`. Его понимает `parseTranscript`
 *    (см. hooks/transcript.ts): без этого absorb-session разобрал бы ноль
 *    ходов и вернул `empty` — та же тихая пустота, что у notify.
 *
 * 7. ЧЕЛОВЕК ВСЁ РАВНО НУЖЕН, ДВАЖДЫ, и молчать об этом нельзя. Проект
 *    должен быть доверенным (`[projects."<путь>"] trust_level = "trusted"`
 *    в `~/.codex/config.toml` — codex просит это сам при первом запуске), а
 *    новый или изменённый хук — просмотренным: `hooks/list` отдаёт
 *    `trustStatus: "untrusted"` для нового и `"modified"` для изменённого, и
 *    TUI встречает такую сессию экраном «N hooks are new or changed» /
 *    «hooks need review before they can run». До этого хук НЕ ЗАПУСКАЕТСЯ и
 *    ничего об этом не печатает — в `codex exec` он просто молча пропущен
 *    (проверено: тот же файл до доверия не сработал ни разу, после — сработал).
 */
export const CODEX_NEEDS_REVIEW =
  "Set project trust in Codex (`trust_level = \"trusted\"`), then review the myc hooks on the " +
  "\"hooks are new or changed\" screen or with `/hooks`. Check `myc doctor --hooks` after the first session.";

export const CODEX_NO_EPISODE =
  "the Codex episode hook no longer goes through `notify`: the only `notify` event " +
  "is `agent-turn-complete`, and its payload (thread-id, turn-id, cwd, " +
  "client, input-messages, last-assistant-message) has neither a transcript nor a " +
  "compaction event — absorb-session always returned `empty` there. The hooks now " +
  "live in `.codex/hooks.json` (SessionStart and PreCompact events, the transcript " +
  "comes in the `transcript_path` field)";

/**
 * Что Codex проверяет у записи хука: `timeout` в СЕКУНДАХ (см. пункт 3 выше).
 * Событий два, и это не лень: `post-edit` не ставится, потому что подтвердить
 * чтением форму `tool_input` у правящих инструментов Codex не удалось, а хук,
 * который не сработает ни разу, хуже отсутствующего — он создаёт уверенность.
 * Ровно по той же причине его нет и у Kimi.
 */
export const CODEX_EVENTS: ReadonlyMap<HookEvent, ClaudeEvent> = new Map([
  ["session-start", "SessionStart"],
  ["pre-compact", "PreCompact"],
]);

export const CODEX_HELPER_REL = ".codex/myc-hooks.mjs";

/** Сначала дерево сессии; Codex может унаследовать конфиг из основного checkout. */
export function codexHookCommand(event: HookEvent): string {
  return [
    'root=$(git rev-parse --show-toplevel 2>/dev/null) || { root=$PWD; ' +
      'while [ "$root" != / ] && [ ! -f "$root/.myc/myc.db" ]; do root=$(dirname "$root"); done; ' +
      '[ "$root" != / ] || root=$PWD; }',
    `hook="$root/${CODEX_HELPER_REL}"`,
    `if [ ! -f "$hook" ] && [ -f "$root/.git" ]; then ` +
      `main=$(git worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p'); ` +
      `[ -n "$main" ] && hook="$main/${CODEX_HELPER_REL}"; fi`,
    `if [ -f "$hook" ]; then exec node "$hook" ${event}; else cat >/dev/null 2>&1 || true; fi`,
  ].join("; ");
}

export function codexHelper(opts: HelperOptions): string {
  const specs = HOOK_SPECS.filter(
    (s) => opts.events.includes(s.event) && CODEX_EVENTS.has(s.event),
  );
  const limits = specs.map((s) => `  "${s.event}": ${s.innerMs},`).join("\n");
  const args = specs
    .map((s) =>
      s.event === "session-start"
        ? `  "session-start": ["prime", "--budget", "2000", "--format", "agent", "--session", payload.session_id ?? ""],`
        : `  "pre-compact": ["absorb-session", "--reason", payload.trigger ?? "auto", "--transcript", payload.transcript_path ?? "-", "--budget", payload.trigger === "manual" ? "2000" : "1200", "--agent", "codex", "--session", payload.session_id ?? "", "--hook-output", "text"],`,
    )
    .join("\n");
  return `#!/usr/bin/env node
// ${CODEX_HELPER_REL} — ${GENERATED}.
//
// Правило то же, что у Claude Code, opencode и Kimi: myc НИКОГДА не валит
// сессию агента. Любая ошибка, любой таймаут, отсутствие бинаря — выход 0 и
// пустой stdout. Кодом 2 Codex блокирует ход, поэтому им мы не выходим никогда.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EV = process.argv[2];

let payload = {};
try {
  payload = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {}

// myc запускается в каталоге сессии, в том числе в связанном worktree.
// Как и MCP Codex, сначала ищем myc в PATH. Дерево helper'а нужно для
// локальной сборки без установленного бинаря.
const DIR = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
const INSTALL_ROOT = fileURLToPath(new URL("../", import.meta.url));

const LIMIT = {
${limits}
}[EV] ?? 2000;

${BIN_LOOKUP("INSTALL_ROOT")}

const ARGS = {
${args}
}[EV];

if (!ARGS) process.exit(0);

try {
  const options = {
    cwd: DIR,
    timeout: LIMIT,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, MYC_HOOK: EV, MYC_HOOK_AGENT: "codex" },
  };
  const explicit = process.env.MYC_BIN;
  const override = explicit && existsSync(explicit);
  let r = spawnSync(override ? explicit : "myc", ARGS, options);
  if (!override && r.error?.code === "ENOENT") r = spawnSync(bin(), ARGS, options);
  // additionalContext есть ТОЛЬКО у SessionStart: в схеме
  // pre-compact.command.output его нет вовсе (continue, stopReason,
  // suppressOutput, systemMessage — и всё). Печатать туда пакет значило бы
  // отдавать его в /dev/null; за сжатием codex сам зовёт SessionStart с
  // source:"compact", и пакет приходит оттуда.
  if (EV === "session-start" && r.status === 0 && r.stdout && r.stdout.trim()) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: r.stdout },
      }) + "\\n",
    );
  }
} catch {}

process.exit(0);
`;
}

/**
 * opencode (`.opencode/plugin/myc.ts`).
 *
 * Всё ниже установлено ЧТЕНИЕМ opencode 1.18.26 (единый бинарь Bun,
 * `/opt/homebrew/Cellar/opencode/1.18.26/bin/opencode`), его же типов
 * `@opencode-ai/plugin@1.18.21` (`~/.config/opencode/node_modules`) и ЖИВЫМ
 * прогоном `opencode serve` — а не догадкой по имени события. Прошлая версия
 * этого файла была собрана из догадок, и все три её половины молчали:
 *
 * 1. СОБЫТИЙ `session.start`, `session.end` И `session.compacting` У OPENCODE
 *    НЕТ. Полный список типов шины (все определения `{type:"…",schema:…}` в
 *    бинаре) содержит `session.created`, `session.updated`, `session.idle`,
 *    `session.compacted` — и ни одного из тех трёх. Хук на несуществующее имя
 *    не «иногда не срабатывает», он не срабатывает НИКОГДА.
 * 2. `client.session.appendContext` НЕ СУЩЕСТВУЕТ: ноль вхождений строки
 *    `appendContext` в 144-мегабайтном бинаре и ноль в SDK. Прошлая версия
 *    звала его через `?.`, то есть весь вывод myc молча падал на пол.
 *    Единственная дверь в контекст при сжатии — `output.context` хука
 *    `experimental.session.compacting`: opencode подклеивает эти строки к
 *    промпту суммаризации (`to = […qh(previousSummary, context), …Ve.context]`).
 * 3. СТЕНОГРАММА ЕСТЬ, но только через `client`, и её надо просить:
 *    `client.session.messages({path:{id}, query:{directory}})` →
 *    `[{info, parts}]`. Замер на живом сервере (три сообщения, 3145 байт):
 *    4 мс на вызов из хука сжатия и 2 мс из события `session.compacted`.
 *    Бюджет хука 7500 мс — влезает с тысячекратным запасом. Именно этого
 *    вызова здесь не было, и потому `absorb-session` одиннадцать сжатий
 *    подряд получал пустой ввод и писал `empty` (memory-pqtyqnej23b7).
 *
 * ФОРМА ЖИЗНИ. `Plugin.trigger` зовёт хуки как `Effect.promise(() => M(K,U))`
 * — БЕЗ catch и БЕЗ таймаута. Отброшенный промис плагина становится дефектом
 * в файбере сжатия, а зависший — вешает сжатие насмерть. Поэтому здесь всё в
 * `try/catch`, а у каждого вызова myc свой дедлайн и `proc.kill()`.
 *
 * ПОЧЕМУ ДВА ОБРАБОТЧИКА НА ОДНО СЖАТИЕ. `experimental.session.compacting`
 * — основной: он идёт ДО сжатия и умеет вернуть спасательный пакет. Но он
 * экспериментальный, и в сборке без него хук просто не позовут — молча.
 * Поэтому `session.compacted` (событие стабильное, оно и тикало те 11 раз)
 * остаётся страховкой и пишет эпизод, если основной не отработал. Двойной
 * записи нет: страховка смотрит на отметку `handled`.
 *
 * ДВА ИЗДАНИЯ ОДНИМ ФАЙЛОМ (`api: "dual"`, только opencode; mimo остаётся
 * на "v1", его грузит свой бинарь). opencode 2.0.25 отказался от именованных
 * экспортов: `PluginModule.LoadError: Plugin must export a default definition
 * with an id and an effect or setup function` — плагин на v2 не грузился ВООБЩЕ
 * (лог `~/.local/share/opencode/log/opencode.log`, ref err_0115e516 и ещё три).
 * Прочитано в бинарях и проверено живыми прогонами обоих:
 *   - 2.0.25: default — объект `{id, setup}`; функция-дефолт не проходит
 *     (`Expected object at ["default"]`), именованные экспорты не читаются,
 *     `server()` игнорируется. Внутри setup хуки регистрируются через
 *     `ctx.session.hook("context"|"compaction")`, `ctx.tool.hook
 *     ("execute.after")`, страховка — через `ctx.event.subscribe()`;
 *   - 1.18.31: зовёт `default.server()` (именованный экспорт — та же функция,
 *     дедупликация по значению даёт РОВНО один вызов) и дополнительно
 *     `setup()` СВОИМ контекстом, где `session.hook` нет, — ранний выход.
 */
function opencodeFamilyPlugin(opts: HelperOptions, agent: string, relPath: string, api: "v1" | "dual" = "v1"): string {
  const sessionStart = opts.events.includes("session-start");
  const preCompact = opts.events.includes("pre-compact");
  const postEdit = opts.events.includes("post-edit");
  const opener =
    api === "dual"
      ? "const __mycServer = async ({ client, directory }: { client: any; directory?: string }) => {"
      : "export const MycPlugin = async ({ client, directory }: { client: any; directory?: string }) => {";
  /**
   * opencode 2.x: default.setup(ctx). Один файл обслуживает ОБА издания, и это
   * не пожелание, а устройство загрузчика (прочитано в бинарях и проверено
   * живым прогоном обоих):
   *   - 2.0.25 требует default — ОБЪЕКТ с id и setup (`SchemaError(Missing key
   *     at ["default"])`, `Expected object at ["default"]` у функции-дефолта);
   *     именованные экспорты не смотрит вовсе, server() игнорирует;
   *   - 1.18.31 зовёт и server() (свои хуки, ровно один раз — именованный
   *     экспорт и default.server ОДНА И ТА ЖЕ функция, дедупликация по
   *     значению), и setup() СВОИМ контекстом, где session.hook нет, — ранний
   *     выход в setup это и делает.
   */
  const setup2 =
    api === "dual"
      ? `
/**
 * opencode 2.x. ctx здесь — клиент (ctx.session/ctx.tool/ctx.event), хуки
 * регистрируются, а не возвращаются. На 1.x сюда приходит его собственный
 * контекст без session.hook: выход без единой регистрации.
 */
const __mycSetup = async (ctx: any): Promise<(() => void) | void> => {
  try {
    if (typeof ctx?.session?.hook !== "function") return;
    const where = ctx?.location?.directory;
    if (typeof where === "string" && where.length > 0) DIR = where;
    ${sessionStart ? `// prime: opencode 2.x пересобирает систему на КАЖДЫЙ запрос, поэтому
    // кладём каждый раз, а текст кешируем на сессию — как в 1.x.
    await ctx.session.hook("context", async (event: any) => {
      try {
        const id = event?.sessionID;
        if (typeof id !== "string" || id.length === 0) return;
        const head = typeof event?.system?.[0] === "string" ? event.system[0] : (event?.system?.[0]?.text ?? "");
        if (SERVICE_PROMPT.test(head)) return;
        let text = primed.get(id);
        if (text === undefined) {
          text = await run(["prime", "--budget", "2000", "--format", "agent", "--session", id], 2500, "session-start");
          primed.set(id, text);
        }
        if (text.trim().length > 0 && Array.isArray(event.system)) event.system.push({ type: "text", text });
      } catch {}
    });` : ""}
    ${preCompact ? `// Единственная дверь в контекст при сжатии: opencode приклеивает
    // систему этого запроса к промпту суммаризации.
    await ctx.session.hook("compaction", async (event: any) => {
      try {
        const id = event?.sessionID;
        if (typeof id !== "string" || id.length === 0) return;
        const packet = await absorb(await transcriptV2(ctx, id), id);
        handled.set(id, Date.now());
        if (packet.trim().length > 0 && Array.isArray(event.system)) event.system.push({ type: "text", text: packet });
      } catch {}
    });` : ""}
    ${postEdit ? `await ctx.tool.hook("execute.after", async (event: any) => {
      try {
        if (typeof event?.status === "string" && event.status !== "completed") return;
        const file = event?.input?.filePath ?? event?.input?.path;
        if (!["write", "edit", "patch"].includes(event?.tool) || typeof file !== "string") return;
        if (file.length === 0) return;
        await run(["anchor", "touch", file], 1000, "post-edit");
      } catch {}
    });` : ""}
    ${preCompact ? `// Страховка тем же способом, что в 1.x: событие стабильное, стенограмма
    // после сжатия ещё целиком. Поток живёт до выгрузки плагина, чистка — в
    // cleanup, который opencode зовёт при выгрузке.
    const ctrl = new AbortController();
    const stream = ctx?.event?.subscribe?.({ signal: ctrl.signal });
    if (stream != null && typeof stream[Symbol.asyncIterator] === "function") {
      void (async () => {
        for await (const ev of stream as AsyncIterable<any>) {
          try {
            if (ev?.type !== "session.compacted") continue;
            const id = ev?.data?.sessionID ?? ev?.properties?.sessionID;
            if (typeof id !== "string" || id.length === 0) continue;
            const at = handled.get(id);
            if (at !== undefined && Date.now() - at < HANDLED_MS) continue;
            await absorb(await transcriptV2(ctx, id), id);
          } catch {}
        }
      })().catch(() => {});
    }
    return () => {
      try {
        ctrl.abort();
      } catch {}
    };` : ""}
  } catch {}
};
`
      : "";
  const tail =
    api === "dual"
      ? `export default { id: "myc", setup: __mycSetup, server: __mycServer };
export const MycPlugin = __mycServer;
`
      : "";
  return `// ${relPath} — ${GENERATED}.
//
// Правило то же, что у helper'ов Claude Code, Codex и Kimi: myc НИКОГДА не
// валит сессию агента. Любая ошибка, любой таймаут, отсутствие бинаря —
// тишина и пустая строка, а не исключение из хука.
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Каталог проекта: его даёт opencode в PluginInput, cwd сервера тут чужой. */
let DIR = process.cwd();

${BIN_LOOKUP()}

/**
 * Один вызов myc: свой дедлайн, свой kill, ни одного проброшенного отказа.
 *
 * \`ev\` — ИМЯ СОБЫТИЯ, а не имя харнесса, и это не косметика. По \`MYC_HOOK\`
 * myc ставит отметку срабатывания в \`.myc/hooks.json\`, и она обязана означать
 * ровно то, что на ней написано. Пока здесь стояло \`MYC_HOOK: "opencode"\`,
 * \`myc doctor --hooks\` не мог отличить старт сессии от сжатия — обе отметки
 * назывались бы одинаково.
 */
const run = async (args: string[], ms: number, ev: string, stdin?: string): Promise<string> => {
  try {
    const proc = Bun.spawn([bin(), ...args], {
      cwd: DIR,
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, MYC_HOOK: ev, MYC_HOOK_AGENT: ${JSON.stringify(agent)} },
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {}
    }, ms);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    return out;
  } catch {
    return "";
  }
};

/**
 * Результат тулзы в строку. Форма 2.x: \`state.content\` — список блоков, как у
 * MCP; в \`state.output\` лежит строка у собранных 1.x-тулз, ошибки — в
 * \`state.error\`. Пустая строка — блока \`tool_result\` не бывает.
 */
const toolResultText = (state: any): string => {
  if (typeof state?.output === "string") return state.output;
  if (Array.isArray(state?.content)) {
    const parts = state.content
      .filter((p: any) => p != null && p.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text as string);
    if (parts.length > 0) return parts.join("\\n");
  }
  if (typeof state?.error === "string") return state.error;
  if (state?.error != null && typeof state.error.message === "string") return state.error.message;
  return "";
};

/**
 * Стенограмма сессии в JSONL, который разбирает \`myc absorb-session\`.
 * Один узел сообщения — одна строка; блоки \`text\`/\`tool_use\`/\`tool_result\`
 * названы так же, как у Claude Code, потому что их и ждёт parseTranscript.
 *
 * Две формы opencode читаются здесь, и это не осторожность, а факт чтения
 * обоих бинарей: 1.18.31 отдаёт \`client.session.messages\` → \`[{info, parts}]\`,
 * 2.0.25 — \`ctx.session.context\` → ПЛОСКИЕ сообщения \`{type, text|content}\`,
 * где у tool-блока имя в \`name\`, а результат в \`state.content\`.
 */
const transcriptFrom = (list: any, sessionID: string): string => {
  const rows: any[] = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : [];
  const lines: string[] = [];
  for (const m of rows) {
    const content: any[] = [];
    let role = "system";
    let model: string | undefined;
    if (m?.info !== undefined || Array.isArray(m?.parts)) {
      const info: any = m?.info ?? {};
      role = info.role ?? "system";
      model = info.modelID;
      for (const part of m?.parts ?? []) {
        if (part?.type === "text" && typeof part.text === "string" && part.text.length > 0) {
          content.push({ type: "text", text: part.text });
        } else if (part?.type === "tool") {
          const state: any = part.state ?? {};
          content.push({ type: "tool_use", name: part.tool ?? "tool", input: state.input ?? {} });
          if (typeof state.output === "string" && state.output.length > 0) {
            content.push({ type: "tool_result", content: state.output });
          }
        }
      }
    } else {
      role = m?.type === "assistant" ? "assistant" : m?.type === "user" ? "user" : "system";
      model = m?.model?.id;
      if (typeof m?.text === "string" && m.text.length > 0) content.push({ type: "text", text: m.text });
      for (const item of m?.content ?? []) {
        if (item?.type === "text" && typeof item.text === "string" && item.text.length > 0) {
          content.push({ type: "text", text: item.text });
        } else if (item?.type === "tool") {
          const state: any = item.state ?? {};
          content.push({ type: "tool_use", name: item.name ?? item.tool ?? "tool", input: state.input ?? {} });
          const out = toolResultText(state);
          if (out.length > 0) content.push({ type: "tool_result", content: out });
        }
      }
    }
    if (content.length === 0) continue;
    lines.push(
      JSON.stringify({
        type: role,
        sessionId: sessionID,
        cwd: DIR,
        message: { role, model, content },
      }),
    );
  }
  return lines.length === 0 ? "" : lines.join("\\n") + "\\n";
};

/** Стенограмма 1.x: \`client.session.messages\` с \`{path, query}\` (замер: 4 мс). */
const transcript = async (client: any, sessionID: string): Promise<string> => {
  try {
    const res: any = await client.session.messages({
      path: { id: sessionID },
      query: { directory: DIR },
    });
    return transcriptFrom(res, sessionID);
  } catch {
    return "";
  }
};

${api === "dual" ? `/** Стенограмма 2.x: \`ctx.session.context\` — та же API-модель, что у клиента. */
const transcriptV2 = async (ctx: any, sessionID: string): Promise<string> => {
  try {
    const res: any = await ctx.session.context({ sessionID });
    return transcriptFrom(res, sessionID);
  } catch {
    return "";
  }
};
` : ""}

/**
 * Эпизод сжатия. \`--transcript -\` со стенограммой на stdin: без неё
 * absorb-session честно возвращает \`empty\`, и это ровно та поломка, которую
 * \`myc doctor --hooks\` показывает как расхождение. Поэтому даже при неудачном
 * запросе вызов ДЕЛАЕТСЯ: пустой статус видно, тишину — нет.
 */
const absorb = async (jsonl: string, sessionID: string): Promise<string> =>
  run(
    [
      "absorb-session",
      "--reason",
      "compact",
      "--transcript",
      "-",
      "--budget",
      "1200",
      "--agent",
      ${JSON.stringify(agent)},
      "--session",
      sessionID,
      "--hook-output",
      "text",
    ],
    7500,
    "pre-compact",
    jsonl,
  );

/** Сжатия, уже записанные основным хуком: страховка их не переписывает. */
const handled = new Map<string, number>();
const HANDLED_MS = 60000;
/** Текст prime на сессию: считается один раз, кладётся в каждый запрос. */
const primed = new Map<string, string>();
/**
 * Признак служебного запроса opencode. Отличить его больше нечем: на вход
 * хука приходит только {sessionID, model}. Проверено на настоящем запуске
 * opencode: у генератора заголовка первый системный промпт начинается с
 * "You are a title generator" (memory-synef5yh4xf2).
 */
const SERVICE_PROMPT = /^\s*you are a (title|summary)/i;

${opener}
  if (typeof directory === "string" && directory.length > 0) DIR = directory;
  return {
    // Единственная дверь в контекст при сжатии (см. шапку шаблона).
    "experimental.session.compacting": async (
      input: { sessionID: string },
      output: { context: string[] },
    ): Promise<void> => {
      if (!${preCompact ? "true" : "false"}) return;
      try {
        const packet = await absorb(await transcript(client, input.sessionID), input.sessionID);
        handled.set(input.sessionID, Date.now());
        if (packet.trim().length > 0) output.context.push(packet);
      } catch {}
    },
    event: async ({ event }: { event: { type: string; properties?: any } }): Promise<void> => {
      try {
        // Страховка на сборку без экспериментального хука: событие стабильное,
        // стенограмма после сжатия ещё целиком на месте (замер: 4 сообщения,
        // 6180 байт против 3 и 3145 до сжатия — сводка добавлена, история нет).
        if (${preCompact ? "true" : "false"} && event.type === "session.compacted") {
          const id = event.properties?.sessionID;
          if (typeof id !== "string" || id.length === 0) return;
          const at = handled.get(id);
          if (at !== undefined && Date.now() - at < HANDLED_MS) return;
          await absorb(await transcript(client, id), id);
        }
      } catch {}
    },
    /**
     * prime вместо несуществующего session.start. Системный промпт — тот
     * единственный канал, который у плагина есть.
     *
     * КЛАДЁТСЯ В КАЖДЫЙ ЗАПРОС, А НЕ ОДИН РАЗ НА СЕССИЮ (memory-synef5yh4xf2,
     * замерено на настоящем запуске opencode 1.18.31 с записью тел запросов).
     * opencode зовёт этот хук на КАЖДЫЙ запрос к модели и собирает системный
     * промпт заново — в историю он не пишется. А первым запросом новой
     * сессии идёт ГЕНЕРАТОР ЗАГОЛОВКА, с тем же sessionID: «один раз на
     * сессию» уезжал именно туда, и оба шага основного агента приходили без
     * prime. В TUI агент не видел его практически никогда.
     *
     * Текст считается один раз и кешируется на сессию (запускать myc prime
     * на каждый запрос к модели нельзя), а кладётся всегда.
     */
    "experimental.chat.system.transform": async (
      input: { sessionID?: string },
      output: { system: string[] },
    ): Promise<void> => {
      if (!${sessionStart ? "true" : "false"}) return;
      try {
        const id = input?.sessionID;
        if (typeof id !== "string" || id.length === 0) return;
        // Служебный вызов (генератор заголовка, сводка) — не агент: контекст
        // ему не нужен, а прежняя логика уезжала ровно сюда.
        if (SERVICE_PROMPT.test(output?.system?.[0] ?? "")) return;
        let text = primed.get(id);
        if (text === undefined) {
          text = await run(["prime", "--budget", "2000", "--format", "agent", "--session", id], 2500, "session-start");
          primed.set(id, text);
        }
        if (text.trim().length > 0) output.system.push(text);
      } catch {}
    },
    "tool.execute.after": async (input: { tool: string; args?: any }): Promise<void> => {
      if (!${postEdit ? "true" : "false"}) return;
      try {
        const file = input?.args?.filePath ?? input?.args?.path;
        if (!["write", "edit", "patch"].includes(input?.tool) || typeof file !== "string") return;
        if (file.length === 0) return;
        await run(["anchor", "touch", file], 1000, "post-edit");
      } catch {}
    },
  };
};
${setup2}${tail}`;
}

export function opencodePlugin(opts: HelperOptions): string {
  return opencodeFamilyPlugin(opts, "opencode", ".opencode/plugin/myc.ts", "dual");
}

/**
 * MiMo Code (`.mimocode/plugin/myc.ts`) — то же тело, что у opencode.
 *
 * mimo — ФОРК opencode, и здесь это не аналогия, а прочитанный факт
 * (бинарь @mimo-ai/mimocode-darwin-arm64 0.1.15 плюс исходники
 * XiaomiMiMo/MiMo-Code на теге v0.1.15):
 *
 * 1. ШИНА СОБЫТИЙ ОДНА В ОДИН: `experimental.chat.system.transform`,
 *    `experimental.session.compacting`, `session.compacted`,
 *    `tool.execute.after`, `client.session.messages` — всё, на что
 *    опирается шаблон выше, в бинаре mimo есть; `appendContext`
 *    отсутствует (0 вхождений), как и у opencode — дверь в контекст та же.
 * 2. ПЛАГИН АВТОЗАГРУЖАЕТСЯ ИЗ `.mimocode/plugin/`: ConfigPlugin.load
 *    гоняет `{plugin,plugins}/*.{ts,js}` по каталогам конфига, а
 *    ConfigPaths.directories ведёт проектный `.mimocode` вверх от cwd до
 *    worktree — отдельная запись в mimocode.json не нужна. Проверено
 *    живым прогоном: `mimo debug config` в изолированном проекте показал
 *    файл из `.mimocode/plugin/` в разрешённом списке `plugin[]`.
 * 3. Скиллы проекта mimo читает из `.mimocode/skills/<имя>/SKILL.md`
 *    (и `.mimocode/skill/`), фронтматтер name+description — общий с Claude
 *    Code формат, конфиг
 *    проекта — `.mimocode/mimocode.json`; это planMimo ставит рядом.
 *
 * Агент в атрибутах эпизода — `mimo` (MYC_HOOK_AGENT и `--agent`): имя
 * попадает в ростер той же миграцией CHECK, что и mcode.
 */
export function mimoPlugin(opts: HelperOptions): string {
  return opencodeFamilyPlugin(opts, "mimo", ".mimocode/plugin/myc.ts");
}

/**
 * Пользовательский слой opencode (`myc wire --scope user --agents opencode`,
 * memory-n1tt0dy8t4e9): `<конфиг opencode>/plugin/myc.ts`.
 *
 * ЗАЧЕМ — тот же, что у claudeUserHelper: orca запускает opencode в git
 * worktree командного репозитория, проект такого агента — сам worktree, и
 * проектной проводки myc (`opencode.json` + `.opencode/plugin/myc.ts`) там нет и
 * быть не может. Единственный слой, который opencode читает там и который не
 * принадлежит команде, — его глобальный конфиг.
 *
 * ЧТО ПРОВЕРЕНО живым прогоном opencode 1.18.30 и 1.18.31 на изолированных
 * HOME и XDG_*_HOME (заглушка MCP-сервера пишет свои cwd и env в файл;
 * плагин-проба — то, что ему передал opencode; `opencode run` против
 * фальшивого провайдера на 127.0.0.1) и чтением его бинаря:
 *   - глобальный каталог — `$XDG_CONFIG_HOME/opencode`, без переменной —
 *     `~/.config/opencode` (`opencode debug paths`); плагины opencode ищет
 *     маской `{plugin,plugins}/*.{ts,js}` в КАЖДОМ каталоге конфига: в
 *     глобальном, в `.opencode` от каталога запуска до корня worktree, в
 *     `~/.opencode`. Проба из глобального `plugin/` загрузилась в worktree;
 *   - плагин исполняется в Bun, встроенном в opencode (`Bun.version` 1.3.14,
 *     `Bun.spawn` и `Bun.JSONC` есть), и зовётся как `fn({client, project,
 *     worktree, directory, …})`: `directory` — каталог инстанса, `worktree` —
 *     корень git worktree (не основной копии). Каждый ЭКСПОРТ модуля обязан
 *     быть функцией (иначе «Plugin export is not a function»);
 *   - проектный `.opencode/plugin/probe.ts` и глобальный `plugin/probe.ts`
 *     грузятся ОБА: одинаковое имя файла дубль не снимает. Отсюда второе
 *     условие сторожа — у проекта своя проводка, и этот плагин молчит;
 *   - плагин зовётся ОДИН раз на инстанс, а модуль импортируется один раз на
 *     процесс; `opencode serve` держит несколько каталогов в одном процессе.
 *     Поэтому каталог живёт в замыкании (`__mycHooks`), а не в переменной
 *     модуля, как у проектного плагина, где каталог всегда один.
 * Про MCP того же прогона — в шапке пользовательского слоя opencode в
 * commands/wire.ts.
 *
 * Хуки — те же, что у проектного opencodePlugin (события, аргументы myc,
 * дедлайны, стенограмма из client.session.messages); паритет держит тест
 * wire-user.opencode.test.ts. Сторож — тот же подъём по воркспейсу, что у
 * helper'а Claude Code (WORKSPACE_WALK), и своя проверка проводки проекта.
 * Решение принимается ОДИН раз на инстанс и без единого процесса: нет
 * воркспейса или проводка своя — плагин не отдаёт ни одного хука.
 *
 * ИЗВЕСТНОЕ ОГРАНИЧЕНИЕ, общее с проектным плагином (memory-synef5yh4xf2):
 * prime «один раз на сессию» через `experimental.chat.system.transform`
 * доходит до модели лишь в одном запросе, а на первом сообщении новой сессии
 * — в запрос генератора заголовка (e2e `opencode run` 1.18.31). Паритет здесь
 * сознательный: чинить — оба плагина вместе.
 */
export interface OpencodeUserPluginOptions extends HelperOptions {
  /** Абсолютный путь самого плагина: сторож не должен принять себя за проводку проекта. */
  readonly selfPath: string;
  /** myc, выбранный при wire: абсолютный путь или `myc` (PATH). */
  readonly mycBin: string;
}

export function opencodeUserPlugin(opts: OpencodeUserPluginOptions): string {
  const hooks: string[] = [];
  if (opts.events.includes("pre-compact")) {
    hooks.push(`    // The only door into the context at compaction: opencode appends
    // output.context to the summarising prompt.
    "experimental.session.compacting": async (
      input: { sessionID: string },
      output: { context: string[] },
    ): Promise<void> => {
      try {
        const packet = await absorb(input.sessionID);
        handled.set(input.sessionID, Date.now());
        if (packet.trim().length > 0) output.context.push(packet);
      } catch {}
    },
    // The fallback for a build without the experimental hook: the event is
    // stable, and the transcript is still whole after compaction.
    event: async ({ event }: { event: { type: string; properties?: any } }): Promise<void> => {
      try {
        if (event.type !== "session.compacted") return;
        const id = event.properties?.sessionID;
        if (typeof id !== "string" || id.length === 0) return;
        const at = handled.get(id);
        if (at !== undefined && Date.now() - at < HANDLED_MS) return;
        await absorb(id);
      } catch {}
    },`);
  }
  if (opts.events.includes("session-start")) {
    hooks.push(`    // prime in place of the session.start opencode does not have: the system
    // prompt is the one channel a plugin has. Added to EVERY request, not once
    // per session: opencode rebuilds the system prompt for each model call and
    // the first call of a new session is the title generator, which is where
    // "once per session" used to go (memory-synef5yh4xf2). The text itself is
    // computed once and cached.
    "experimental.chat.system.transform": async (
      input: { sessionID?: string },
      output: { system: string[] },
    ): Promise<void> => {
      try {
        const id = input?.sessionID;
        if (typeof id !== "string" || id.length === 0) return;
        if (SERVICE_PROMPT.test(output?.system?.[0] ?? "")) return;
        let text = primed.get(id);
        if (text === undefined) {
          text = await run(["prime", "--budget", "2000", "--format", "agent", "--session", id], 2500, "session-start");
          primed.set(id, text);
        }
        if (text.trim().length > 0) output.system.push(text);
      } catch {}
    },`);
  }
  if (opts.events.includes("post-edit")) {
    hooks.push(`    "tool.execute.after": async (input: { tool: string; args?: any }): Promise<void> => {
      try {
        const file = input?.args?.filePath ?? input?.args?.path;
        if (!["write", "edit", "patch"].includes(input?.tool) || typeof file !== "string" || file.length === 0) return;
        await run(["anchor", "touch", file], 1000, "post-edit");
      } catch {}
    },`);
  }
  /**
   * Те же четыре решения, но на API opencode 2.x: хуки не возвращаются, а
   * регистрируются на ctx. Форма default-экспорта и оба живых прогона — в
   * шапке шаблона проектного плагина (opencodeFamilyPlugin), тело здесь то же.
   */
  const setupHooks: string[] = [];
  if (opts.events.includes("session-start")) {
    setupHooks.push(`    // prime in place of the session.start opencode does not have: 2.x rebuilds
    // the system of EVERY request, so it is added every request and the text
    // itself is computed once per session.
    await ctx.session.hook("context", async (event: any) => {
      try {
        const id = event?.sessionID;
        if (typeof id !== "string" || id.length === 0) return;
        const head = typeof event?.system?.[0] === "string" ? event.system[0] : (event?.system?.[0]?.text ?? "");
        if (SERVICE_PROMPT.test(head)) return;
        let text = primed.get(id);
        if (text === undefined) {
          text = await run(["prime", "--budget", "2000", "--format", "agent", "--session", id], 2500, "session-start");
          primed.set(id, text);
        }
        if (text.trim().length > 0 && Array.isArray(event.system)) event.system.push({ type: "text", text });
      } catch {}
    });`);
  }
  if (opts.events.includes("pre-compact")) {
    setupHooks.push(`    // The only door into the context at compaction: opencode appends the
    // system of this request to the summarising prompt.
    await ctx.session.hook("compaction", async (event: any) => {
      try {
        const id = event?.sessionID;
        if (typeof id !== "string" || id.length === 0) return;
        const packet = await absorb(id);
        handled.set(id, Date.now());
        if (packet.trim().length > 0 && Array.isArray(event.system)) event.system.push({ type: "text", text: packet });
      } catch {}
    });
    // The fallback, same as in 1.x: the event is stable and the transcript is
    // still whole right after compaction. The stream lives until unload.
    (() => {
      const ctrl = new AbortController();
      const stream = ctx?.event?.subscribe?.({ signal: ctrl.signal });
      if (stream != null && typeof stream[Symbol.asyncIterator] === "function") {
        void (async () => {
          for await (const ev of stream as AsyncIterable<any>) {
            try {
              if (ev?.type !== "session.compacted") continue;
              const sid = ev?.data?.sessionID ?? ev?.properties?.sessionID;
              if (typeof sid !== "string" || sid.length === 0) continue;
              const at = handled.get(sid);
              if (at !== undefined && Date.now() - at < HANDLED_MS) continue;
              await absorb(sid);
            } catch {}
          }
        })().catch(() => {});
      }
      cleanups.push(() => {
        try {
          ctrl.abort();
        } catch {}
      });
    })();`);
  }
  if (opts.events.includes("post-edit")) {
    setupHooks.push(`    await ctx.tool.hook("execute.after", async (event: any) => {
      try {
        if (typeof event?.status === "string" && event.status !== "completed") return;
        const file = event?.input?.filePath ?? event?.input?.path;
        if (!["write", "edit", "patch"].includes(event?.tool) || typeof file !== "string" || file.length === 0) return;
        await run(["anchor", "touch", file], 1000, "post-edit");
      } catch {}
    });`);
  }
  return `// ${opts.selfPath} — generated by \`myc wire --scope user --agents opencode\`; edits will be overwritten.
//
// The rule of every myc hook: myc NEVER breaks the agent's session. Any error,
// any timeout, a missing binary — silence and an empty string, never an
// exception out of a hook.
//
// This plugin lives in opencode's global config, so opencode loads it in every
// project on the machine, with myc or without. It does anything only when
// (1) there is a myc workspace here — the walk-up of myc itself, and from a
// git worktree the same walk from the same place in the main tree — and
// (2) the project does not wire myc for opencode itself. Both are decided once
// per opencode instance (a project directory) and start no process; otherwise
// the plugin returns no hooks at all.
${GUARD_IMPORTS}import { existsSync } from "node:fs";
import { join } from "node:path";

const __MYC_SELF = ${JSON.stringify(opts.selfPath)};
const WIRED_BIN = ${JSON.stringify(opts.mycBin)};

${WORKSPACE_WALK}
// A myc server in an opencode config file, read as opencode reads it (JSONC).
function __mycHasServer(file) {
  let text;
  try {
    text = __mycFs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  let config;
  try {
    config = typeof Bun !== "undefined" && Bun.JSONC ? Bun.JSONC.parse(text) : JSON.parse(text);
  } catch {
    return false;
  }
  const mcp = config !== null && typeof config === "object" ? config.mcp : null;
  return mcp !== null && typeof mcp === "object" && mcp.myc !== undefined && mcp.myc !== null;
}

// The project's own opencode wiring, where opencode itself looks for it — from
// the directory up to the worktree root: opencode.json[c] (in the directory or
// in its .opencode/) with an mcp.myc server, or a myc plugin in
// .opencode/plugin(s)/. opencode loads plugins from EVERY config directory, so
// with the project's own plugin both would run and prime would reach the
// system prompt twice; a project's mcp.myc overrides this layer's server anyway.
function __mycOpencodeWired(start, stop) {
  const top = typeof stop === "string" && stop.length > 0 ? __mycPath.resolve(stop) : "";
  let dir = __mycPath.resolve(start);
  for (;;) {
    const own = __mycPath.join(dir, ".opencode");
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      if (__mycHasServer(__mycPath.join(dir, name)) || __mycHasServer(__mycPath.join(own, name))) return true;
    }
    for (const sub of ["plugin", "plugins"]) {
      for (const name of ["myc.ts", "myc.js"]) {
        const p = __mycPath.join(own, sub, name);
        if (p !== __MYC_SELF && __mycFs.existsSync(p)) return true;
      }
    }
    if (dir === top) return false;
    const parent = __mycPath.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// MYC_BIN, then the myc chosen by wire, then ~/.myc/bin, then PATH. Nothing
// relative to the project: in the user layer it is someone else's repository.
function bin(): string {
  const env = process.env.MYC_BIN;
  if (env && existsSync(env)) return env;
  if (WIRED_BIN !== "myc" && existsSync(WIRED_BIN)) return WIRED_BIN;
  const home = join(process.env.HOME ?? "", ".myc/bin/myc");
  if (existsSync(home)) return home;
  return "myc";
}

/** Compactions the main hook already recorded: the fallback leaves them alone. */
const handled = new Map<string, number>();
const HANDLED_MS = 60000;
/** Sessions that already got prime: it costs a request, not every request. */
/** The prime text per session: computed once, added to every request. */
const primed = new Map<string, string>();
/**
 * How a service request of opencode is told apart. There is nothing else to
 * go by: the hook receives only {sessionID, model}. Measured on a real
 * opencode run — the title generator's first system prompt starts with
 * "You are a title generator" (memory-synef5yh4xf2).
 */
const SERVICE_PROMPT = /^\s*you are a (title|summary)/i;

// The transcript as JSONL for \`myc absorb-session\`: one line per message,
// text/tool_use/tool_result blocks named as Claude Code names them.
// BOTH editions of opencode are read here — not caution but the fact of
// reading both binaries: 1.18.31 answers client.session.messages with
// [{info, parts}], 2.0.25 answers ctx.session.context with FLAT messages
// {type, text|content} whose tool block carries its name in \`name\` and its
// result in \`state.content\`.
const toolResultText = (state: any): string => {
  if (typeof state?.output === "string") return state.output;
  if (Array.isArray(state?.content)) {
    const parts = state.content
      .filter((p: any) => p != null && p.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text as string);
    if (parts.length > 0) return parts.join("\\n");
  }
  if (typeof state?.error === "string") return state.error;
  if (state?.error != null && typeof state.error.message === "string") return state.error.message;
  return "";
};

const transcriptFrom = (DIR: string, list: any, sessionID: string): string => {
  const rows: any[] = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : [];
  const lines: string[] = [];
  for (const m of rows) {
    const content: any[] = [];
    let role = "system";
    let model: string | undefined;
    if (m?.info !== undefined || Array.isArray(m?.parts)) {
      const info: any = m?.info ?? {};
      role = info.role ?? "system";
      model = info.modelID;
      for (const part of m?.parts ?? []) {
        if (part?.type === "text" && typeof part.text === "string" && part.text.length > 0) {
          content.push({ type: "text", text: part.text });
        } else if (part?.type === "tool") {
          const state: any = part.state ?? {};
          content.push({ type: "tool_use", name: part.tool ?? "tool", input: state.input ?? {} });
          if (typeof state.output === "string" && state.output.length > 0) {
            content.push({ type: "tool_result", content: state.output });
          }
        }
      }
    } else {
      role = m?.type === "assistant" ? "assistant" : m?.type === "user" ? "user" : "system";
      model = m?.model?.id;
      if (typeof m?.text === "string" && m.text.length > 0) content.push({ type: "text", text: m.text });
      for (const item of m?.content ?? []) {
        if (item?.type === "text" && typeof item.text === "string" && item.text.length > 0) {
          content.push({ type: "text", text: item.text });
        } else if (item?.type === "tool") {
          const state: any = item.state ?? {};
          content.push({ type: "tool_use", name: item.name ?? item.tool ?? "tool", input: state.input ?? {} });
          const out = toolResultText(state);
          if (out.length > 0) content.push({ type: "tool_result", content: out });
        }
      }
    }
    if (content.length === 0) continue;
    lines.push(
      JSON.stringify({
        type: role,
        sessionId: sessionID,
        cwd: DIR,
        message: { role, model, content },
      }),
    );
  }
  return lines.length === 0 ? "" : lines.join("\\n") + "\\n";
};

// One set of hooks per opencode instance. A server process may serve several
// directories and imports this module once, so the project directory lives in
// this closure, not in a module variable. \`v2\` selects the transcript door:
// 1.x — client.session.messages, 2.x — ctx.session.context (the same ctx that
// is passed in as the client).
function __mycHooks(api: any, DIR: string, v2: boolean) {
  // One myc call: its own deadline, its own kill, no rejection let through.
  // \`ev\` is the EVENT name: by MYC_HOOK myc marks which hook fired, and
  // \`myc doctor --hooks\` tells session start from compaction by it.
  const run = async (args: string[], ms: number, ev: string, stdin?: string): Promise<string> => {
    try {
      const proc = Bun.spawn([bin(), ...args], {
        cwd: DIR,
        stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
        stdout: "pipe",
        stderr: "ignore",
        env: { ...process.env, MYC_HOOK: ev, MYC_HOOK_AGENT: "opencode" },
      });
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {}
      }, ms);
      const out = await new Response(proc.stdout).text();
      clearTimeout(timer);
      return out;
    } catch {
      return "";
    }
  };

  const transcript = async (sessionID: string): Promise<string> => {
    try {
      const res: any = v2
        ? await api.session.context({ sessionID })
        : await api.session.messages({
            path: { id: sessionID },
            query: { directory: DIR },
          });
      return transcriptFrom(DIR, res, sessionID);
    } catch {
      return "";
    }
  };

  // The compaction episode: \`--transcript -\` with the transcript on stdin.
  // The call is made even when the request failed: an empty status is seen
  // by \`myc doctor --hooks\`, silence is not.
  const absorb = async (sessionID: string): Promise<string> =>
    run(
      ["absorb-session", "--reason", "compact", "--transcript", "-", "--budget", "1200", "--agent", "opencode", "--session", sessionID, "--hook-output", "text"],
      7500,
      "pre-compact",
      await transcript(sessionID),
    );

  const hooks = {
${hooks.join("\n")}
  };
  return { hooks, run, absorb };
}

const __mycServer = async ({ client, directory, worktree }: { client: any; directory?: string; worktree?: string }) => {
  const dir = typeof directory === "string" && directory.length > 0 ? directory : process.cwd();
  let go = false;
  try {
    go = __mycWorkspace(dir) !== "" && !__mycOpencodeWired(dir, worktree);
  } catch {}
  if (!go) return {};
  return __mycHooks(client, dir, false).hooks;
};

/**
 * opencode 2.x: default.setup(ctx) is the whole plugin. ctx is the client
 * itself (ctx.session / ctx.tool / ctx.event), hooks are REGISTERED instead of
 * returned. On 1.x this same setup is called with ITS context, where
 * session.hook does not exist — the early return above is exactly that case,
 * verified on a live 1.18.31 run: it calls both entries, server once and
 * setup once.
 *
 * The guard is the same walk-up, decided once per location and starting no
 * process. On 2.x there is no worktree in the input, so the wiring walk is not
 * bounded: finding an ancestor's wiring silences this layer, which is the safe
 * direction (silence instead of prime twice).
 */
const __mycSetup = async (ctx: any): Promise<(() => void) | void> => {
  try {
    if (typeof ctx?.session?.hook !== "function") return;
    const where = ctx?.location?.directory;
    const dir = typeof where === "string" && where.length > 0 ? where : process.cwd();
    let go = false;
    try {
      go = __mycWorkspace(dir) !== "" && !__mycOpencodeWired(dir, "");
    } catch {}
    if (!go) return;
    const { run, absorb } = __mycHooks(ctx, dir, true);
    const cleanups: (() => void)[] = [];
${setupHooks.join("\n")}
    if (cleanups.length > 0) {
      return () => {
        for (const stop of cleanups) {
          try {
            stop();
          } catch {}
        }
      };
    }
  } catch {}
};

export default { id: "myc.user", setup: __mycSetup, server: __mycServer };
export const MycPlugin = __mycServer;
`;
}

/**
 * Kimi Code (`~/.kimi-code/bin/kimi`) — helper и блок хуков.
 *
 * Всё ниже установлено ЧТЕНИЕМ САМОГО БИНАРЯ (сборка 2026-09-04), а не
 * догадкой; выдуманный конфиг здесь хуже отсутствия, потому что молча не
 * работает:
 *
 * 1. КОНФИГ ХУКОВ У KIMI ТОЛЬКО ПОЛЬЗОВАТЕЛЬСКИЙ. `resolveConfigPath()`
 *    внутри kimi — это `join(KIMI_CODE_HOME ?? ~/.kimi-code, "config.toml")`
 *    и ничего больше: проектного config.toml нет. Поэтому `myc wire`, который
 *    по D10 пишет только внутрь проекта, поставить хук Kimi НЕ МОЖЕТ и не
 *    делает вид, что может. Он ставит исполняемую половину — этот helper — и
 *    печатает блок, который человек один раз вставляет себе в
 *    `~/.kimi-code/config.toml`.
 * 2. Схема записи хука (HookDefSchema, strict): `event` из закрытого списка
 *    (SessionStart, PreToolUse, PostToolUse, UserPromptSubmit, Stop,
 *    PreCompact, …), необязательный `matcher` — РЕГУЛЯРКА по строке события,
 *    `command` — строка, запускаемая через shell, `timeout` — целые СЕКУНДЫ
 *    1..600 (как у Claude Code и Codex; перепутать с миллисекундами — значит получить хук,
 *    который живёт в 1000 раз дольше или короче задуманного).
 * 3. Вход хука — JSON на stdin, ключи snake_case (`toHookInputData`
 *    приводит camelCase к snake_case на ВЕРХНЕМ уровне): `hook_event_name`,
 *    `session_id`, `cwd`, плюс поля события — `source` у SessionStart,
 *    `trigger` и `token_count` у PreCompact.
 * 4. Выход: код 0 и stdout, РАЗОБРАННЫЙ КАК JSON; в контекст попадает
 *    `message` (или `hookSpecificOutput.message`). Обычный текст на stdout
 *    Kimi молча игнорирует — поэтому helper заворачивает вывод myc в
 *    `{"message": …}` сам и зовёт absorb-session с `--hook-output text`:
 *    форма `hookSpecificOutput.additionalContext`, которую понимает Claude
 *    Code, для Kimi пустая. Код 2 — блокировка, поэтому helper не выходит
 *    им никогда.
 *
 * Событий здесь ДВА, и это не лень. `session-start` и `pre-compact` — те, чей
 * вход проверен по коду. Хук на правку файла (`myc anchor touch`) не ставится:
 * его матчер — имя инструмента Kimi, а форма `tool_input` зависит от схемы
 * инструмента, и ни того ни другого подтвердить чтением не удалось. Хук,
 * который не сработает ни разу, хуже отсутствующего: он создаёт уверенность.
 */
export function kimiHelper(opts: HelperOptions): string {
  const wanted: readonly HookEvent[] = ["session-start", "pre-compact"];
  const specs = HOOK_SPECS.filter((s) => opts.events.includes(s.event) && wanted.includes(s.event));
  const limits = specs.map((s) => `  "${s.event}": ${s.innerMs},`).join("\n");
  const args = specs
    .map((s) =>
      s.event === "session-start"
        ? `  "session-start": ["prime", "--budget", "2000", "--format", "agent", "--session", payload.session_id ?? ""],`
        : `  "pre-compact": ["absorb-session", "--reason", payload.trigger ?? "auto", "--transcript", transcriptPath(payload.session_id) ?? "-", "--budget", payload.trigger === "manual" ? "2000" : "1200", "--agent", "kimi", "--session", payload.session_id ?? "", "--hook-output", "text"],`,
    )
    .join("\n");
  return `#!/usr/bin/env node
// .kimi-code/myc-hooks.mjs — ${GENERATED}.
//
// Правило то же, что у Claude Code и Codex: myc НИКОГДА не валит сессию
// агента. Любая ошибка, таймаут, отсутствие бинаря — выход 0 и пустой
// stdout. Кодом 2 Kimi блокирует ход, поэтому им мы не выходим никогда.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const EV = process.argv[2];

let payload = {};
try {
  payload = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {}

// Kimi запускает хук из каталога сессии и кладёт его же в payload.cwd.
const DIR = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();

// СТЕНОГРАММА У KIMI: её нет во входе хука, но она есть на диске.
// Прочитано в бинаре (сборка 2026-09-04): PreCompact зовётся как
// \`trigger("PreCompact", {inputData: withSessionFacts({trigger, tokenCount})})\`,
// а \`withSessionFacts\` добавляет ровно \`sessionTitle\`; строка
// \`transcript_path\` не встречается в бинаре НИ РАЗУ. Значит \`--transcript -\`
// читал пустоту: stdin к этому моменту уже вычерпан разбором payload выше.
// Зато сессия лежит файлом: \`~/.kimi-code/session_index.jsonl\` сопоставляет
// \`sessionId\` → \`sessionDir\`, а внутри \`agents/main/wire.jsonl\` — тот самый
// JSONL, где \`{"type":"context.append_message","message":{role,content}}\`
// читается parseTranscript как ход без единой поправки.
function transcriptPath(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length === 0) return null;
  const home = process.env.KIMI_CODE_HOME || join(process.env.HOME ?? "", ".kimi-code");
  const index = join(home, "session_index.jsonl");
  if (!existsSync(index)) return null;
  try {
    for (const line of readFileSync(index, "utf8").split("\\n")) {
      if (!line.includes(sessionId)) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec?.sessionId !== sessionId || typeof rec?.sessionDir !== "string") continue;
      const wire = join(rec.sessionDir, "agents", "main", "wire.jsonl");
      return existsSync(wire) ? wire : null;
    }
  } catch {}
  return null;
}

const LIMIT = {
${limits}
}[EV] ?? 2000;

${BIN_LOOKUP()}

const ARGS = {
${args}
}[EV];

if (!ARGS) process.exit(0);

try {
  const r = spawnSync(bin(), ARGS, {
    cwd: DIR,
    timeout: LIMIT,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, MYC_HOOK: EV, MYC_HOOK_AGENT: "kimi" },
  });
  // В контекст Kimi попадает только JSON с полем message — обычный stdout
  // он разбирает и молча выбрасывает.
  if (r.status === 0 && r.stdout && r.stdout.trim()) {
    process.stdout.write(JSON.stringify({ message: r.stdout }) + "\\n");
  }
} catch {}

process.exit(0);
`;
}

/** Что Kimi проверяет у записи хука: секунды, не миллисекунды (schema выше). */
export const KIMI_EVENTS: ReadonlyMap<HookEvent, string> = new Map([
  ["session-start", "SessionStart"],
  ["pre-compact", "PreCompact"],
]);

/**
 * Блок для `~/.kimi-code/config.toml`. Команда ОТНОСИТЕЛЬНАЯ и защищена
 * проверкой существования файла: конфиг у Kimi один на все проекты, и хук,
 * прибитый к абсолютному пути одного репозитория, срабатывал бы в каждой
 * чужой сессии. `cat >/dev/null` в ветке else — чтобы Kimi не ждал на
 * незакрытом stdin.
 */
export function kimiHooksToml(events: readonly HookEvent[]): string {
  const lines: string[] = ["# myc:kimi:start"];
  for (const [event, kimiEvent] of KIMI_EVENTS) {
    if (!events.includes(event)) continue;
    const spec = HOOK_SPECS.find((s) => s.event === event);
    const seconds = Math.max(1, Math.ceil((spec?.timeoutMs ?? 3000) / 1000));
    lines.push(
      "[[hooks]]",
      `event = "${kimiEvent}"`,
      `command = "if [ -f .kimi-code/myc-hooks.mjs ]; then node .kimi-code/myc-hooks.mjs ${event}; else cat >/dev/null 2>&1 || true; fi"`,
      `timeout = ${seconds}`,
      "",
    );
  }
  lines.push("# myc:kimi:end");
  return lines.join("\n");
}

export const MCODE_HELPER_REL = ".minimax/myc-hooks.mjs";

/**
 * Что ставится mcode (`.minimax/myc-hooks.mjs` + плагин для человека).
 *
 * Всё ниже установлено ЧТЕНИЕМ бинаря @minimax-ai/code 0.6.2
 * (`~/.minimax-code/releases/0.6.2/lib`, chunks) и его README/CHANGELOG, а
 * не догадкой по имени харнесса:
 *
 * 1. ХУКИ У MCODE ЖИВУТ ТОЛЬКО В ПЛАГИНАХ. Регистр возможностей внутри
 *    бинаря прямо говорит: standalone user hooks — `status: "retired"`,
 *    «Custom hooks belong to Plugins». Проектных плагинов нет:
 *    `scanLocalPackages()` сканирует ЕДИНСТВЕННЫЙ каталог
 *    `join(dataDir, "plugins")` — это `~/.minimax/plugins`
 *    (MINIMAX_DATA_DIR ?? ~/.minimax, symlink ~/.mavis). Поэтому, как у
 *    Kimi, wire ставит исполняемую половину — helper в проекте — и печатает
 *    готовые файлы плагина, которые человек один раз кладёт себе в
 *    `~/.minimax/plugins/myc/`.
 * 2. МАНИФЕСТ mcode читает трёх видов: свой `plugin.json`, а также
 *    `.claude-plugin/plugin.json` и `.codex-plugin/plugin.json`. Берём
 *    CLAUDE-формат: хуки лежат в `hooks/hooks.json` (defaultPath
 *    загрузчика), форма записи — та же, что у настроек Claude Code.
 * 3. СОБЫТИЯ ЕСТЬ: полный список событий бинаря (`npe`) содержит
 *    SessionStart, SessionEnd, UserPromptSubmit, PreToolUse, PostToolUse,
 *    Stop, SubagentStart, SubagentStop, PreCompact, PostCompact. Событий
 *    ДВА — session-start и pre-compact — по той же причине, что у Codex и
 *    Kimi: post-edit не ставится, пока форма tool_input mcode не подтверждена
 *    чтением (хук, который не сработает, хуже отсутствующего).
 * 4. ВЫХОД SessionStart: разрешённый набор ключей (функция BJe,
 *    sourceFormat CLAUDE) включает `hookSpecificOutput`, а разбор
 *    additionalContext отдельной функцией (LJe) совпадает с Claude Code —
 *    поэтому вывод myc заворачивается в additionalContext, как у Codex.
 * 5. ВЫХОД PreCompact: набор ключей — continue/stopReason/suppressOutput/
 *    systemMessage/terminalSequence плюс decision/reason; канала для
 *    контекста НЕТ, а неверный JSON уходит в разбор решений (перед
 *    сжатием мcode проверяет decision.continue). Значит вывод absorb-session
 *    на pre-compact helper молча отбрасывает: эпизод уже записан самим
 *    absorb (побочный эффект), а спасательный пакет контекст не примет —
 *    это свойство харнесса, а не упущение wire.
 * 6. ВХОД: у CLAUDE-формата исполнитель требует transcriptPath на входе
 *    (проверка в FSn: `sourceFormat==="CLAUDE" && transcriptPath==null`
 *    валит запуск хука), а PreCompact обязан содержать `trigger` — поля
 *    приходят в snake_case, как у Claude Code: session_id, transcript_path,
 *    cwd, trigger. Аргументы ниже написаны под эту схему.
 * 7. Таймаут в записи хука — секунды (как у Claude Code и Kimi).
 */
export const MCODE_EVENTS: ReadonlyMap<HookEvent, ClaudeEvent> = new Map([
  ["session-start", "SessionStart"],
  ["pre-compact", "PreCompact"],
]);

/**
 * Команда для печатаемого hooks/hooks.json: относительная (cwd хука —
 * проект) и под защитой существования файла: плагин-то пользовательский,
 * а проект может быть без wire — чужая сессия не должна спотыкаться.
 */
function mcodeHookCommand(event: HookEvent): string {
  return (
    `if [ -f ${MCODE_HELPER_REL} ]; then node ${MCODE_HELPER_REL} ${event}; ` +
    "else cat >/dev/null 2>&1 || true; fi"
  );
}

export function mcodeHelper(opts: HelperOptions): string {
  const wanted = [...MCODE_EVENTS.keys()];
  const specs = HOOK_SPECS.filter((s) => opts.events.includes(s.event) && wanted.includes(s.event));
  const limits = specs.map((s) => `  "${s.event}": ${s.innerMs},`).join("\n");
  const args = specs
    .map((s) =>
      s.event === "session-start"
        ? `  "session-start": ["prime", "--budget", "2000", "--format", "agent", "--session", payload.session_id ?? ""],`
        : `  "pre-compact": ["absorb-session", "--reason", payload.trigger ?? "auto", "--transcript", payload.transcript_path ?? "-", "--budget", payload.trigger === "manual" ? "2000" : "1200", "--agent", "mcode", "--session", payload.session_id ?? "", "--hook-output", "text"],`,
    )
    .join("\n");
  return `#!/usr/bin/env node
// ${MCODE_HELPER_REL} — ${GENERATED}.
//
// Правило то же, что у helper'ов Claude Code, Codex и Kimi: myc НИКОГДА не
// валит сессию агента. Любая ошибка, любой таймаут, отсутствие бинаря —
// выход 0 и пустой stdout. Кодом 2 mcode блокирует ход, поэтому им мы не
// выходим никогда.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const EV = process.argv[2];

let payload = {};
try {
  payload = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {}

// mcode кладёт cwd проекта в payload (runEvent передаёт его отдельным
// полем); нет его — работаем из текущего каталога.
const DIR = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();

const LIMIT = {
${limits}
}[EV] ?? 2000;

${BIN_LOOKUP()}

const ARGS = {
${args
  .split("\n")
  .map((l) => `  ${l.trim()}`)
  .join("\n")}
}[EV];

if (!ARGS) process.exit(0);

try {
  const r = spawnSync(bin(), ARGS, {
    cwd: DIR,
    timeout: LIMIT,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, MYC_HOOK: EV, MYC_HOOK_AGENT: "mcode" },
  });
  // SessionStart: контекст у mcode только через hookSpecificOutput
  // (набор ключей CLAUDE-формата), обычный текст он не подмешивает.
  if (EV === "session-start" && r.status === 0 && r.stdout && r.stdout.trim()) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: r.stdout },
      }) + "\\n",
    );
  }
  // pre-compact: stdout НЕ печатаем — у PreCompact у mcode нет канала для
  // контекста, а неразобранный JSON идёт в разбор решений перед сжатием.
} catch {}

process.exit(0);
`;
}

/**
 * Два файла, которые печатает planMcode для ручной установки плагина в
 * `~/.minimax/plugins/myc/`. Форма — CLAUDE-совместимая (см. докстроку
 * MCODE_EVENTS): манифест с обязательным name, хуки — в hooks/hooks.json,
 * который загрузчик берёт по умолчанию, если манифест не указал путь.
 */
export function mcodePluginFiles(opts: HelperOptions): { manifest: string; hooks: string } {
  const byEvent: Record<string, unknown[]> = {};
  for (const spec of HOOK_SPECS) {
    if (!opts.events.includes(spec.event) || !MCODE_EVENTS.has(spec.event)) continue;
    const claudeEvent = MCODE_EVENTS.get(spec.event)!;
    const timeout = Math.max(1, Math.ceil(spec.timeoutMs / 1000));
    const entry: Record<string, unknown> = {
      hooks: [{ type: "command", command: mcodeHookCommand(spec.event), timeout }],
    };
    if (spec.matcher !== undefined) entry["matcher"] = spec.matcher;
    byEvent[claudeEvent] = [entry];
  }
  const manifest = JSON.stringify(
    { name: "myc", version: "1", description: "MiniMax Code hooks for the myc workspace" },
    null,
    2,
  );
  const hooks = JSON.stringify({ hooks: byEvent }, null, 2);
  return { manifest, hooks };
}

/** Вся инструкция агенту живёт в скилле, а не в CLAUDE.md (D10). */
export function skillMd(): string {
  return `---
name: myc
description: Project memory, tasks and links. Use it when you need to learn
  the state of the project, take the next task, recall a past decision, record
  a finding, see which tasks relate to the file you are editing, or find where
  code lives and who calls it. Only in projects with a myc workspace (a .myc
  directory here, in a parent, or in the main tree of this git worktree).
---

# myc

One graph: tasks with dependencies, project memory, links to code.

## Workflow

1. \`myc prime\` — what is going on (the hook does this itself at session start).
2. \`myc ready --claim\` — take work atomically.
3. \`myc recall "<question>"\` — before inventing: maybe this was already solved.
4. \`myc remember "<finding>"\` — after every non-trivial finding.
5. \`myc close <id> --reason "<what and why>"\` — when closing, explain.

## Rules

- One fact = one \`remember\`: the claim and its reason.
- Don't record code or secrets — record findings.
- A contradiction does not overwrite the old note: \`myc link A supersedes B --reason "..."\`.
- A \`WARN degraded.*\` line in a response means part of the index is not working
  and the search is incomplete — don't treat an empty answer as proof of absence.
- Heavy commands (the full test suite, a build) go through \`myc run -- <cmd>\`:
  agents on one machine take turns instead of fighting for the cores; \`myc queue\` shows who is ahead.
  \`myc run\` runs what it is given, so Claude Code asks about it unless your rules allow the command itself.

## Code

Ask the code index before grepping or reading whole files:

- \`myc code map\` — orientation: directory clusters, their hubs, who depends on them.
- \`myc code search "<question>"\` — ranked, by meaning; \`myc code symbol <name>\` — where it is defined.
- \`myc code grep "<literal>"\` — every occurrence with its owner; \`--in <dir>\` narrows it.
- \`myc skeleton <file>\` — a file's API in a fraction of its bytes.
- \`myc callers <name>\` — who calls it; run it before renaming or changing a signature.

After large changes refresh the index: \`myc code index\` (incremental).

## Context compaction

Before compaction the \`pre-compact\` hook writes an episode itself and returns a rescue
packet. If you see a block starting with "# myc:" that says the context is being
compacted — that is exactly what must not be lost; everything else can be restored
with \`myc show <episode>\`.
`;
}

export const AGENTS_START = "<!-- myc:start -->";
export const AGENTS_END = "<!-- myc:end -->";

export function agentsBlock(): string {
  return `${AGENTS_START}
## myc — project memory and tasks

\`myc_*\` tools (MCP) or the \`myc\` CLI.

**Loop:** \`myc prime\` → \`myc ready --claim\` → \`myc recall\` before a decision →
\`myc remember\` after a finding → \`myc close --reason\`, with \`myc attempt\` around
the work itself.

**One line per capability** — details live in \`myc --help\`:

- **Tasks:** \`myc task\`, \`myc bug\`, \`myc epic\` with \`--parent\`/\`--dep\`; \`myc link\`
  and \`myc dep\` for relations; \`myc claim\` takes a lease, and \`myc ready\` shows
  blockers with the reason they block.
- **Memory:** \`myc remember "why X, not Y"\`, \`myc recall "…"\` (hybrid BM25 + vectors),
  \`myc absorb\` and \`myc review\` for session episodes; layers L0–L3, \`--global\`
  targets the personal \`~/.myc\`.
- **Code, before reading whole files:** \`myc code map\`, \`myc code search\`,
  \`myc code grep\`, \`myc callers <name>\`, \`myc skeleton <file>\` — anchors tie
  lines of code to knowledge.
- **Exchange:** \`myc sync\` — the local database stays the source of truth and the
  server only meets replicas; the address and token live in the repository
  (\`server\` in .myc/workspace.toml, .myc/token), and \`sync = "auto"\` raises the
  exchange in the background.
- **Heavy commands:** \`myc run -- <cmd>\` goes through one machine-wide queue;
  \`myc queue\` shows its slots.
- **Integration:** \`myc wire\` installs hooks, the MCP server and the statusline
  (\`--dry-run\` previews every change; \`--agents-md\` maintains this block).
- **Diagnostics:** \`myc doctor\` recounts claims, anchors and hooks against the
  graph; \`myc statusline\` prints the prompt widget.
- **Through git:** \`myc export\` and \`myc import\` carry the oplog between
  machines; the merge driver unions operations by id.
- **Launch rules:** \`myc bootstrap set <key> "<text>"\` records what automatic
  detection cannot see.
- **Messages:** \`myc msg\` and \`myc comment\` leave attributed notes in the graph.

Full instructions: \`myc --help\`, \`.claude/skills/myc/SKILL.md\`.
${AGENTS_END}`;
}
