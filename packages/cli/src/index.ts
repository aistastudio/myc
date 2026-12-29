import { SCHEMA_VERSION } from "@myc/core";
import { ExitCode } from "./exit.ts";
import { Diagnostics } from "./diagnostics.ts";
import { envelopeLine, errorEnvelope, okEnvelope } from "./envelope.ts";
import { GLOBAL_FLAGS, type FlagSpec } from "./flags.ts";
import { parseArgv, peekCommandName, type ParseResult } from "./parse.ts";
import {
  defaultRegistry,
  Registry,
  type Command,
  type CommandContext,
  type CommandFailure,
  type CommandResult,
  type Globals,
} from "./registry.ts";
import { MYC_VERSION } from "@myc/core";
import {
  isIterable,
  renderDataHuman,
  renderErrorHuman,
  renderWarnLines,
} from "./render.ts";

/** Версия одна на весь проект и живёт в ядре (packages/core/src/version.ts). */
export const CLI_VERSION = MYC_VERSION;

export type RunResult = {
  code: ExitCode;
  /** строка или ленивый Iterable строк — стриминг --ndjson без буферизации */
  stdout: string | Iterable<string>;
  stderr?: string;
  human?: string;
};

export type RunOptions = {
  registry?: Registry;
  /** stdout является TTY; только тогда разрешён цвет */
  tty?: boolean;
  env?: Record<string, string | undefined>;
  /** Include the human rendering of the same result alongside the JSON envelope. */
  includeHumanOutput?: boolean;
};

function flagTrue(parsed: ParseResult, name: string): boolean {
  const flags = parsed.ok ? parsed.argv.flags : parsed.failure.flags;
  return flags[name] === true;
}

function flagString(parsed: ParseResult, name: string): string | undefined {
  const flags = parsed.ok ? parsed.argv.flags : parsed.failure.flags;
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function flagLabel(flag: FlagSpec): string {
  const short = flag.short !== undefined ? `-${flag.short}, ` : "    ";
  const value = flag.value !== undefined ? ` <${flag.value}>` : "";
  return `  ${short}--${flag.name}${value}`;
}

function renderFlagHelp(flags: readonly FlagSpec[]): string {
  const labels = flags.map(flagLabel);
  const width = Math.max(...labels.map((l) => l.length));
  return flags
    .map((f, i) => `${labels[i]!.padEnd(width)}  ${f.description}`)
    .join("\n");
}

/** Справка собирается из реестра, а не зашита текстом. */
export function globalHelp(registry: Registry): string {
  const lines: string[] = [
    "myc — local-first knowledge base for coding agents",
    "",
    "Usage: myc [globals] <command> [subcommand] [args] [flags]",
    "",
    "Commands:",
  ];
  const commands = registry.top;
  if (commands.length === 0) {
    lines.push("  (none registered yet)");
  } else {
    const rows: [string, string][] = [];
    for (const c of commands) {
      const subs = c.subcommands ?? [];
      if (subs.length > 0) {
        // Команда с подкомандами может иметь и собственный обработчик
        // (`myc bootstrap` печатает блок, `myc bootstrap set` его правит);
        // без этой строки основная форма не видна в реестре вовсе.
        if (c.handler) rows.push([`  ${c.name}`, c.summary]);
        for (const s of subs) rows.push([`  ${c.name} ${s.name}`, s.summary]);
      } else {
        rows.push([`  ${c.name}`, c.summary]);
      }
    }
    const width = Math.max(...rows.map(([left]) => left.length));
    for (const [left, right] of rows) lines.push(`${left.padEnd(width)}  ${right}`);
  }
  lines.push("", "Globals:", renderFlagHelp(GLOBAL_FLAGS), "");
  lines.push("Run `myc <command> --help` for command details.");
  return `${lines.join("\n")}\n`;
}

export function commandHelp(registry: Registry, path: readonly string[]): string {
  const command = registry.resolve(path);
  const cmd = path.join(" ");
  if (!command) return globalHelp(registry);
  const lines: string[] = [
    `myc ${cmd} — ${command.summary}`,
    "",
    `Usage: myc ${cmd} [args] [flags]`,
  ];
  if (command.help) lines.push("", command.help);
  const flags = registry.flagsFor(path);
  if (flags.length > 0) {
    lines.push("", "Flags:", renderFlagHelp(flags));
  }
  const subs = command.subcommands ?? [];
  if (subs.length > 0) {
    lines.push("", "Subcommands:");
    const rows = subs.map((s) => [`  ${s.name}`, s.summary] as const);
    const width = Math.max(...rows.map(([left]) => left.length));
    for (const [left, right] of rows) lines.push(`${left.padEnd(width)}  ${right}`);
  }
  lines.push("", "Global flags: see `myc --help`.");
  return `${lines.join("\n")}\n`;
}

function usageFailure(
  msg: string,
  globals: Globals,
  cmd: string,
  hint?: string,
): RunResult {
  const error = { code: "usage.invalid", msg, exit: ExitCode.USAGE, hint };
  const diags = new Diagnostics();
  if (globals.json || globals.ndjson) {
    return {
      code: ExitCode.USAGE,
      stdout: envelopeLine(errorEnvelope(cmd, error, diags)),
    };
  }
  return {
    code: ExitCode.USAGE,
    stdout: "",
    stderr: renderErrorHuman(error, diags, globals.color),
  };
}

/**
 * Команды, умеющие сервер. Список берётся из РЕЕСТРА, а не пишется рядом:
 * разъехавшись, он врал бы человеку в подсказке ровно тогда, когда тот уже
 * ошибся.
 */
function remoteCapable(registry: Registry): string[] {
  return registry.top
    .flatMap((c) => [c, ...(c.subcommands ?? [])].map((x) => ({ c: x, top: c })))
    .filter(({ c }) => c.remote === true)
    .map(({ c, top }) => (c === top ? c.name : `${top.name} ${c.name}`))
    .sort();
}

/**
 * Команды инфраструктуры: их локальность не спутать с общими данными, и
 * рядом с MYC_SERVER они НЕ шумят WARN'ом. init зовутся при заведении новой
 * репы (там профильный MYC_SERVER и запретил работать), statusline — из
 * промпта на каждое моргание, остальные — про сам инструмент, а не про
 * воркспейс. Остальные локальные команды при MYC_SERVER работают локально,
 * но называют это вслух (И2).
 *
 * Это НЕ решение про автоматический синк. Обмен остаётся ручной командой
 * `myc sync`; путь к автомату лежит отдельно — переключатель вида
 * `sync = "auto"` в workspace.toml плюс фоновый job (design 01 §9.5),
 * который этот переключатель читает. Решение о включении синка тогда
 * станет настройкой воркспейса, а не правкой каркаса.
 */
const LOCAL_BY_NATURE = new Set([
  "bootstrap",
  "callers",
  "doctor",
  "embedd",
  "init",
  "merge-driver",
  "mcp",
  "models",
  "queue",
  "release",
  "report",
  "run",
  "serve",
  "skeleton",
  "statusline",
  "unwire",
  "version",
  "viz",
  "wire",
]);

function failureResult(failure: CommandFailure, globals: Globals, cmd: string): RunResult {
  const diags = new Diagnostics();
  if (globals.json || globals.ndjson) {
    return { code: failure.exit, stdout: failureEnvelopeLine(cmd, failure, diags) };
  }
  return {
    code: failure.exit,
    stdout: "",
    stderr: renderErrorHuman(
      { code: failure.code, msg: failure.msg, hint: failure.hint },
      diags,
      globals.color,
    ),
  };
}

function failureEnvelopeLine(
  cmd: string,
  failure: CommandFailure,
  diags: Diagnostics,
): string {
  return envelopeLine(
    errorEnvelope(
      cmd,
      {
        code: failure.code,
        msg: failure.msg,
        exit: failure.exit,
        hint: failure.hint,
      },
      diags,
      failure.data,
    ),
  );
}

/**
 * ДЕШЁВЫЕ КОМАНДЫ НЕ ПЛАТЯТ ЗА ДРЕНАЖ (задача memory-tatk1jg3qjfs).
 *
 * Хук post-edit зовёт `myc anchor touch` на КАЖДУЮ правку файла: собственной
 * работы там доли миллисекунды, но дренаж после каждой такой команды платил
 * импортом графа модулей и открытием базы (см. отчёт по задаче: полный
 * процесс против MYC_DRAIN=0). Решение — ЯВНЫЙ список, а не эвристика
 * «быстрая ли команда»: вошедшая в список команда не должна ничего дренировать
 * сама, её очередь подхватывает СЛЕДУЮЩАЯ обычная команда — иначе агент,
 * который только правит файлы, оставлял бы anchor_check в очереди навсегда
 * (проверяется тестом очереди в anchor.touch-drain.test.ts).
 *
 * Вход в список = замер «команда дешевле дренажа» + убедительный довод, что
 * её собственная очередь не требует разбора немедленно.
 */
const CHEAP_FOR_DRAIN: ReadonlySet<string> = new Set(["anchor touch"]);

export async function run(
  argv: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  const registry = options.registry ?? defaultRegistry;

  // Отложенная загрузка команд (register.ts): до разбора argv в реестре лежат
  // только ИМЕНА. Разбору нужны флаги и подкоманды ровно одной команды — той,
  // которую просят, — поэтому она подтягивается здесь, по имени, угаданному из
  // argv одними глобальными флагами. `myc --version` не грузит ничего.
  await registry.materialize(peekCommandName(argv));

  let parsed = parseArgv(argv, registry);
  // Любая ошибка разбора печатает подсказку по всему составу реестра
  // (`did you mean 'dep tree'?`), а состав известен целиком только после
  // загрузки. Ошибка — не горячий путь, поэтому здесь можно позволить себе
  // догрузить всё и разобрать заново: текст ошибки обязан совпадать с тем,
  // что был при жадной регистрации.
  if (!parsed.ok && registry.pending > 0) {
    await registry.materializeAll();
    parsed = parseArgv(argv, registry);
  }
  const commandPath = parsed.ok ? parsed.argv.commandPath : [];
  const cmd = commandPath.join(" ");

  const globals: Globals = {
    json: flagTrue(parsed, "json"),
    ndjson: flagTrue(parsed, "ndjson"),
    strict: flagTrue(parsed, "strict"),
    quiet: flagTrue(parsed, "quiet"),
    color:
      (options.tty ?? false) &&
      !flagTrue(parsed, "no-color") &&
      !options.env?.NO_COLOR,
    db: flagString(parsed, "db"),
    directory: flagString(parsed, "directory"),
    env: options.env ?? process.env,
  };

  if (globals.json && globals.ndjson) {
    return usageFailure(
      "flags --json and --ndjson are mutually exclusive",
      globals,
      cmd,
    );
  }
  if (!parsed.ok) {
    return usageFailure(parsed.failure.msg, globals, cmd, parsed.failure.hint);
  }

  const { flags, positionals } = parsed.argv;

  // Глобальные --version/--help разбираются parseArgv тем же путём, что и
  // остальные флаги (S-red313): findFlag смотрит флаги команды раньше
  // глобальных, поэтому команда с ОДНОИМЁННЫМ своим флагом (`model add
  // --version <n>`) выигрывает — сюда попадает лишь настоящий глобальный
  // булев `--version`, со значением он уже не дойдёт (см. flags.ts).
  if (flags.version === true) {
    return {
      code: ExitCode.OK,
      stdout: `myc ${CLI_VERSION} (schema ${SCHEMA_VERSION})\n`,
    };
  }

  if (flags.help === true) {
    // Общий help перечисляет summary КАЖДОЙ команды — единственное место,
    // которому нужен весь реестр целиком, и не горячий путь.
    if (commandPath.length === 0) await registry.materializeAll();
    return {
      code: ExitCode.OK,
      stdout:
        commandPath.length > 0
          ? commandHelp(registry, commandPath)
          : globalHelp(registry),
    };
  }

  if (commandPath.length === 0) {
    if (positionals.length > 0) {
      // через `--` можно протащить имя команды мимо парсера
      return usageFailure(`unknown command '${positionals[0]}'`, globals, cmd);
    }
    await registry.materializeAll();
    return { code: ExitCode.OK, stdout: globalHelp(registry) };
  }

  const command = registry.resolve(commandPath);
  if (!command) {
    return usageFailure(`unknown command '${cmd}'`, globals, cmd);
  }
  if (!command.handler) {
    const subs = (command.subcommands ?? []).map((s) => s.name);
    return usageFailure(
      `command '${cmd}' requires a subcommand`,
      globals,
      cmd,
      `subcommands: ${subs.join(", ")}`,
    );
  }

  // СЕРВЕР СПРОШЕН ЯВНО ИЛИ ПРОСТО ВИСИТ В ОКРУЖЕНИИ — это разные вещи.
  //
  // ЯВНЫЙ --server — намерение этого вызова: просили сервер, команда его не
  // умеет — отказ, а не молчаливая подмена запроса локальной базой.
  //
  // ФОН (MYC_SERVER в профиле) намерения per-invocation не выражает, а
  // глобальный экспорт — РЕКОМЕНДОВАННАЯ раскладка (deploy §4). Отказывать
  // в нём значило бы запретить init/remember/close вовсе: «возможность
  // работать без сервера» обязана сохраняться. Такая команда работает
  // локально, но НАЗЫВАЕТ это вслух (И2): строка WARN на stderr, в --json —
  // в warn[] конверта. Команды инфраструктуры инструмента (init, statusline)
  // не предупреждают: их локальность не спутать с общими данными, а statusline
  // зовётся из промпта и печатать строку на каждое моргание нельзя.
  const serverFlag = typeof flags["server"] === "string" && String(flags["server"]).trim() !== "";
  const serverEnv = ((options.env?.MYC_SERVER ?? process.env.MYC_SERVER) ?? "").trim() !== "";
  const diagnostics = new Diagnostics();
  if (command.remote !== true) {
    if (serverFlag) {
      // Реестр ленивый: sibling-команды — заглушки без флага remote, и
      // подсказка из них вышла пустой («commands that can: »). Отказ —
      // редкий путь, здесь дешевле материализовать всё и назвать честно.
      await registry.materializeAll();
      return failureResult(
        {
          ok: false,
          code: "precond.no_remote",
          msg: `command '${cmd}' works only with a local database: it cannot talk to a server yet`,
          exit: ExitCode.PRECOND,
          hint: "commands that can: " + remoteCapable(registry).join(", "),
        },
        globals,
        cmd,
      );
    }
    if (serverEnv && !LOCAL_BY_NATURE.has(cmd)) {
      diagnostics.add(
        "server.local_only",
        `'${cmd}' has no server mode: MYC_SERVER is set, so this run used the LOCAL database`,
      );
    }
  }
  const ctx: CommandContext = {
    args: positionals,
    flags,
    globals,
    warn: (code, msg) => diagnostics.add(code, msg),
    diagnostics,
  };

  let result: CommandResult;
  try {
    result = await command.handler(ctx);
  } catch (e) {
    result = {
      ok: false,
      code: "internal.unexpected",
      msg: e instanceof Error ? e.message : String(e),
      exit: ExitCode.ERR,
    };
  }

  // Хвост очереди jobs (решение S8, §12.2 D28): после успешной команды
  // дешёвые классы разбираются инлайн по бюджету времени, дорогой embed —
  // отсоединённым воркером. Дренаж — фон: он не меняет результат, не пишет
  // в вывод и никогда не бросает. До точек возврата без обработчика
  // (--version, --help, usage-ошибки) выполнение сюда не доходит — их
  // латентность не тронута.
  if (result.ok && !CHEAP_FOR_DRAIN.has(cmd) && !(cmd === "init" && flags["plan"] === true)) {
    // Импорт ДИНАМИЧЕСКИЙ, и это не стиль, а бюджет холодного старта (И1).
    // drain.ts тянет @myc/store-sqlite и половину commands/ (absorb,
    // retrieve, store); статический импорт заставлял КАЖДЫЙ запуск, включая
    // `myc --version`, инициализировать этот граф до разбора argv, хотя до
    // дренажа доходят только успешные команды. Замер: 99 модулей вместо 45 в
    // старте, +2.4 мс p50 на пустом входе.
    const { drainAfterCommand } = await import("./drain.ts");
    await drainAfterCommand(globals, options.env);
  }

  const code = !result.ok
    ? result.exit
    : globals.strict && diagnostics.size > 0
      ? ExitCode.DEGRADED
      : ExitCode.OK;

  if (globals.json) {
    let human: string | undefined;
    if (result.ok && options.includeHumanOutput) {
      const output = renderSuccessHuman(command, { ...ctx, globals: { ...globals, json: false } }, result.data).stdout;
      human = typeof output === "string" ? output : [...output].join("");
    }
    return {
      code,
      stdout: result.ok
        ? envelopeLine(okEnvelope(cmd, result.data, result.meta, diagnostics))
        : failureEnvelopeLine(cmd, result, diagnostics),
      ...(human !== undefined ? { human } : {}),
    };
  }

  if (globals.ndjson) {
    if (result.ok && isIterable(result.data)) {
      const items = result.data;
      const meta = result.meta;
      function* lines(): Iterable<string> {
        for (const item of items) {
          yield envelopeLine(okEnvelope(cmd, item, meta, diagnostics));
        }
      }
      return { code, stdout: lines() };
    }
    return {
      code,
      stdout: result.ok
        ? envelopeLine(okEnvelope(cmd, result.data, result.meta, diagnostics))
        : failureEnvelopeLine(cmd, result, diagnostics),
    };
  }

  if (!result.ok) {
    return {
      code,
      stdout: "",
      stderr: renderErrorHuman(result, diagnostics, globals.color),
    };
  }

  return { code, ...renderSuccessHuman(command, ctx, result.data) };
}

function renderSuccessHuman(command: Command, ctx: CommandContext, data: unknown): Pick<RunResult, "stdout" | "stderr"> {
  const { diagnostics, globals } = ctx;
  const warnBlock = renderWarnLines(diagnostics, globals.color);
  const rendered = command.renderHuman
    ? command.renderHuman(data, ctx)
    : renderDataHuman(data, globals.color);

  // Машинный stdout: его читает не человек, а хук агента — и читает ЦЕЛИКОМ,
  // как один JSON-документ. Строка WARN, приклеенная следом, ломает разбор, и
  // громкая деградация оборачивается полной потерей пакета
  // (memory-mgkkdrbt27fb). Поэтому здесь блок WARN уходит в stderr, а до хоста
  // деградация доезжает внутри самого документа — см. hooks/hook-output.ts.
  // Решает это КАРКАС, а не команда: правило одно на все хуки, и новый хук не
  // может забыть его в одном месте из двух.
  const machineStdout = command.machineStdout?.(ctx) === true;
  const stdoutWarn = machineStdout ? "" : warnBlock;
  const warnStderr = machineStdout && warnBlock.length > 0 ? { stderr: warnBlock } : {};

  if (typeof rendered === "string") {
    return { stdout: (globals.quiet ? "" : rendered) + stdoutWarn, ...warnStderr };
  }

  const dataChunks = globals.quiet ? [] : rendered;
  function* chunks(): Iterable<string> {
    yield* dataChunks;
    yield stdoutWarn;
  }
  return { stdout: chunks(), ...warnStderr };
}

// ---------------------------------------------------------------------------
// Выход процесса: только после слива stdout/stderr (memory-vzst83nfmp3q)
// ---------------------------------------------------------------------------

/**
 * ПОЧЕМУ НЕ ПРОСТО process.exit ПОСЛЕ write. Запись в pipe у Bun асинхронна:
 * ядро берёт столько, сколько влезает в буфер пайпа (64 КБ на macOS), а
 * остаток ждёт в очереди процесса. `process.exit` сразу после `write` эту
 * очередь выбрасывал: `myc code grep import --limit 5000` в файл — 226087
 * байт, через `| cat` — ровно 65536, код 0 и ни слова об обрыве. Агент читает
 * myc именно через pipe.
 *
 * ПОЧЕМУ НЕ process.exitCode БЕЗ exit. Тогда процесс живёт, пока жив хоть один
 * handle — воркер пула разбора, таймер фона, сервер viz. Замер на Bun 1.3.14:
 * `exitCode` при живом `setInterval` — процесс не завершается вовсе.
 *
 * ПОЧЕМУ НЕ БАРЬЕР `write("", cb)`. У Bun колбэк пустой записи зовётся сразу,
 * не дожидаясь очереди: замер — 65536 байт из 300000. Бесполезны и
 * `writableLength`/`writableNeedDrain`: у stdout Bun они 0 и false при
 * полной очереди.
 *
 * ЧТО ДЕЛАЕТСЯ. Каждая непустая запись в поток считается, пока её колбэк не
 * пришёл, — а Bun зовёт его, когда байты ушли в fd, и по порядку записей.
 * Считаются ВСЕ записи процесса, а не только вывод RunResult: MCP-сервер и
 * viz пишут в stdout сами, и их хвост тоже терялся бы на выходе. Выход —
 * когда очередь пуста, и всё равно через `process.exit`: handle'ы значения не
 * имеют.
 *
 * ЧИТАТЕЛЬ УШЁЛ РАНО (`myc … | head -1`). Колбэк всё равно приходит (у Bun —
 * с EPIPE или без него), SIGPIPE Bun игнорирует; колбэк с ошибкой помечает
 * поток сломанным, и ждать остальных уже не нужно. Выход — с кодом САМОЙ
 * команды, без стека и без сообщения: отказ читать дальше — решение
 * читателя, а не ошибка команды, и под `pipefail` код сигнала читался бы как
 * её провал.
 *
 * ЧЕГО ЗДЕСЬ СОЗНАТЕЛЬНО НЕТ — таймаута слива. Живой читатель, который не
 * читает, держит myc так же, как держит `cat` любого файла; выйти по таймеру
 * значит вернуть ровно ту молчаливую обрезку, ради которой всё это.
 */
export type WritesSettled = () => Promise<void>;

type WriteCallback = (err?: Error | null) => void;

/** Обернуть `stream.write` счётчиком незавершённых записей. */
export function trackWrites(stream: NodeJS.WriteStream): WritesSettled {
  let pending = 0;
  let broken = false;
  let waiters: Array<() => void> = [];
  const wake = (): void => {
    if (pending > 0 && !broken) return;
    const ready = waiters;
    waiters = [];
    for (const resolve of ready) resolve();
  };
  const original = stream.write.bind(stream) as (
    chunk: unknown,
    encoding?: unknown,
    cb?: WriteCallback,
  ) => boolean;
  stream.write = ((chunk: unknown, encodingOrCb?: unknown, maybeCb?: unknown): boolean => {
    const cb = (typeof encodingOrCb === "function" ? encodingOrCb : maybeCb) as
      | WriteCallback
      | undefined;
    const encoding = typeof encodingOrCb === "string" ? encodingOrCb : undefined;
    const size =
      typeof chunk === "string"
        ? chunk.length
        : chunk instanceof Uint8Array
          ? chunk.byteLength
          : 1;
    // Пустую запись Bun подтверждает сразу, а после EPIPE колбэка можно не
    // дождаться вовсе: ни то, ни другое считать нельзя.
    if (size === 0 || broken) return original(chunk, encoding, cb);
    pending++;
    return original(chunk, encoding, (err) => {
      pending--;
      if (err) broken = true;
      cb?.(err);
      wake();
    });
  }) as typeof stream.write;
  // Без слушателя EPIPE, пришедший событием, стал бы необработанной ошибкой
  // со стеком — ровно тем, что под `| head -1` читается как провал команды.
  stream.on("error", () => {
    broken = true;
    wake();
  });
  return () =>
    pending === 0 || broken ? Promise.resolve() : new Promise<void>((r) => waiters.push(r));
}

let stdio: { readonly stdout: WritesSettled; readonly stderr: WritesSettled } | null = null;

/**
 * Поставить счётчики на stdout и stderr процесса. Звать ДО первой записи —
 * `main.ts` делает это до `run()`; повторный вызов ничего не меняет.
 */
export function guardStdio(): { readonly stdout: WritesSettled; readonly stderr: WritesSettled } {
  if (stdio === null) {
    stdio = { stdout: trackWrites(process.stdout), stderr: trackWrites(process.stderr) };
  }
  return stdio;
}

/**
 * Отдать RunResult в stdio и завершить процесс его кодом — после слива.
 *
 * stderr пишется ПОСЛЕ слива stdout: при `2>&1` оба потока — один пайп, и
 * строка ошибки, отправленная раньше хвоста stdout, врезалась бы в его
 * середину. `exitCode` ставится первым: если Bun закончит цикл сам (все
 * handle'ы закрылись раньше колбэка), код всё равно будет кодом команды.
 */
export async function finish(result: RunResult): Promise<never> {
  const io = guardStdio();
  process.exitCode = result.code;
  if (typeof result.stdout === "string") {
    process.stdout.write(result.stdout);
  } else {
    for (const chunk of result.stdout) process.stdout.write(chunk);
  }
  await io.stdout();
  if (result.stderr !== undefined) process.stderr.write(result.stderr);
  await io.stderr();
  process.exit(result.code);
}

/**
 * Реестр и его наполнение наружу: `@myc/web` пишет через `run()` в ТОМ ЖЕ
 * процессе, а `defaultRegistry` заполняет только `main.ts`. Сервер, поднятый
 * не бинарём `myc` (тест, встраивание, скрипт), получал пустой реестр — и
 * КАЖДАЯ запись падала с «путь записи вернул не конверт (код 2)», сообщением,
 * которое не называет ни причины, ни лечения (И2).
 */
export { defaultRegistry } from "./registry.ts";
export { registerAll } from "./register.ts";
