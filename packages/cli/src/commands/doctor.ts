/**
 * `myc doctor` — сверка того, что база УТВЕРЖДАЕТ, с тем, что можно пересчитать.
 *
 * Команда появилась последней из тех, на кого продукт уже ссылался: на неё
 * вели 24 упоминания в 17 файлах — тексты отказов миграции, поля `hint` у
 * `precond.schema`, комментарии счётчиков хуков, — а самой команды не было, и
 * `myc doctor` отвечал «unknown command 'doctor'» ровно в тот момент, когда
 * человеку уже плохо. Поэтому разделов ровно три, и это ровно те три, что
 * назывались в подсказках: `--schema`, `--recount`, `--hooks`.
 *
 * БАЗУ ОТКРЫВАЕМ БЕЗ МИГРАЦИЙ, И ЭТО ГЛАВНОЕ РЕШЕНИЕ ЗДЕСЬ. Обычный путь
 * (`openStore` → `openWorkspaceAt` → `migrate`) на базе НОВЕЕ бинаря бросает
 * `precond.schema` и советует `myc doctor --schema`. Если бы doctor ходил тем
 * же путём, совет вёл бы в ту же самую ошибку: единственный сценарий, ради
 * которого команду звали, оказался бы единственным, где она не работает.
 * Поэтому здесь `openDriver` напрямую — соединение, PRAGMA и ничего больше.
 *
 * ЧЕГО НЕ ДЕЛАЕТ. Не чинит: `--recount` СВЕРЯЕТ, а не пересчитывает в базе.
 * Пересчёт замыкания выполняется настоящей `applyRebuild` внутри транзакции,
 * которая гарантированно откатывается, — так сверка не повторяет продуктовую
 * логику своими словами (две реализации разъехались бы молча), и при этом
 * файл базы остаётся байт в байт прежним.
 *
 * И2 (ГРОМКАЯ ДЕГРАДАЦИЯ) ЗДЕСЬ — НЕ УКРАШЕНИЕ, А СМЫСЛ КОМАНДЫ. У каждого
 * пункта три исхода, а не два: «сходится», «расходится» и «НЕ ПРОВЕРЕНО».
 * Диагностика, печатающая «ок» там, где она ничего не смотрела, вреднее
 * молчания: человек уносит уверенность, которой не было.
 *
 * `--hooks` отвечает на два разных вопроса, и оба здесь. СРАБАТЫВАЛ ЛИ хук —
 * по счётчику `.myc/hooks.json`; отметку ставит только вызов, объявивший себя
 * через `MYC_HOOK` (helper объявляет, человек — нет), поэтому «session-start
 * срабатывал N раз» означает ровно старт сессии, а не «кто-нибудь запускал
 * `myc prime`» (memory-q9k2zxfx2mcm). ТОТ ЛИ ХУК СТОИТ — сверкой хеша
 * установленного файла с тем, что дала бы эта сборка: устаревший helper тикал
 * исправно и печатался как `ok`, пока молча не передавал `--session`
 * (memory-h12hjebzr0he).
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import {
  Q,
  applyRebuild,
  diffSchema,
  dumpParentClosure,
  migrate,
  migrations,
  readSchemaLedger,
  schemaConverges,
  schemaObjects,
  vectorMigrations,
  VEC_MIGRATIONS_TABLE,
  ensureSqliteRuntime,
  selectSqliteLibrary,
  sqliteSourceLabel,
  SqliteConfigError,
  type ClosureRow,
  type SqliteLibraryState,
} from "@myc/store-sqlite";
import {
  HlcClock,
  OpFactory,
  edgeEntityId,
  readEdgeAdds,
  reprojectEdge,
  runSync,
  type ApplyCtx,
} from "@myc/core";
import { ExitCode } from "../exit.ts";
import type {
  Command,
  CommandContext,
  CommandFailure,
  CommandResult,
  Registry,
} from "../registry.ts";
import { swarmMigrations, BOOKKEEPING_TABLE, HARNESSES, type Harness } from "@myc/swarm";
import { openDriver, sqliteFailure, type CliDriver } from "./store.ts";
import { checkBackground, type BackgroundSection } from "../background-health.ts";
import { findWorkspaceDb, isRepoDir, readWorktreeLink, workspaceDirOfDb } from "./wsfind.ts";
import {
  HOLLOW_STATUS,
  readCounters,
  SELF_REPORTING_HOOKS,
  type HookCounter,
} from "../hooks/counters.ts";
import { CODEX_EVENTS, CODEX_HELPER_REL, HOOK_SPECS, KIMI_EVENTS, MCODE_EVENTS, MCODE_HELPER_REL, type HookEvent } from "../hooks/templates.ts";
import { codexProtocolEvent, inspectCodexHooks, type CodexInspection } from "../hooks/codex-inspection.ts";
import { CLI_VERSION } from "../index.ts";
import { envelopeLine, errorEnvelope, okEnvelope } from "../envelope.ts";
import {
  isOurStatusLine,
  orcaClaimsStatusLine,
  ourUserStatusLineCommand,
  statusLineCommand,
} from "../statusline-config.ts";
import {
  generatedFiles,
  CODEX_HOOKS_REL,
  isOpencodeServerOurs,
  isUserHookEntry,
  mycPermissions,
  readOpencodeMcp,
  readUserJournal,
  readUserMcp,
  readWireJournal,
  userGeneratedFiles,
  userPaths,
  wireHash,
  WIRE_JOURNAL,
  type Journal,
  type UserJournal,
  type UserOpencodeRecord,
  type UserPaths,
} from "./wire.ts";

function failure(code: string, msg: string, exit: ExitCode, hint?: string): CommandFailure {
  return { ok: false, code, msg, exit, ...(hint !== undefined ? { hint } : {}) };
}

// ---------------------------------------------------------------------------
// Трёхзначный вердикт: «сходится» / «расходится» / «не проверено»
// ---------------------------------------------------------------------------

/**
 * Четыре исхода, и каждый отвечает на свой вопрос.
 *
 *   ok      — проверили, сходится.
 *   drift   — проверили, расходится. Только этот исход даёт ненулевой выход.
 *   unknown — НЕ проверили или проверить нечем. Печатать здесь «ok» значило бы
 *             отдать человеку уверенность, которой не было (И2).
 *   n/a     — проверять нечего по устройству ЭТОЙ сборки, а не этой базы:
 *             например, хук на команду, которой в сборке нет, — `myc wire`
 *             его и не ставит. Это не деградация и не расхождение.
 */
export type Verdict = "ok" | "drift" | "unknown" | "n/a";

export interface Check {
  readonly name: string;
  readonly verdict: Verdict;
  /** Одна строка человеку: что именно увидели. Без «ок» там, где не смотрели. */
  readonly detail: string;
  /** Подробности расхождения — имена объектов, узлов, событий. */
  readonly items?: readonly string[];
}

// ---------------------------------------------------------------------------
// --schema
// ---------------------------------------------------------------------------

export interface LedgerReport {
  readonly name: string;
  readonly table: string;
  readonly applied: number | null;
  readonly known: number;
  /** `false` — набор к этой базе неприменим (нет расширения), сверять нечего. */
  readonly applicable: boolean;
  readonly why?: string;
}

export interface SchemaSection {
  readonly ledgers: readonly LedgerReport[];
  readonly checks: readonly Check[];
}

function appliedVersion(db: Database, table: string): number | null {
  try {
    const row = db.query(`SELECT max(version) AS v FROM ${table}`).get() as { v: number | null } | null;
    return row?.v ?? null;
  } catch {
    return null; // таблицы учёта нет — набор не накатывался вовсе
  }
}

/**
 * ТРИ НАБОРА МИГРАЦИЙ, ТРИ ТАБЛИЦЫ УЧЁТА, И ЭТО НЕ СЛУЧАЙНОСТЬ. Базовый набор
 * обязателен; векторный накатывается только при живом vec0 (S26), swarm — своим
 * набором (@myc/swarm). У каждого своя таблица учёта, поэтому «версия схемы» —
 * это три числа, а не одно, и сверять их надо порознь.
 *
 * Для сверки ОБЪЕКТОВ это значит вот что: эталон строится в `:memory:` только
 * базовым набором, поэтому объекты двух других наборов обязаны быть из
 * сравнения ИСКЛЮЧЕНЫ — иначе каждая таблица swarm и каждая теневая таблица
 * vec0 прочиталась бы как «лишний объект», и настоящее расхождение утонуло бы
 * в восьми ложных. Именно это и показал первый живой прогон.
 */
interface Ledger {
  readonly name: string;
  readonly table: string;
  readonly known: number;
  readonly objects: readonly string[];
  readonly applicable: boolean;
  readonly why?: string;
}

function ledgers(driver: CliDriver): Ledger[] {
  const maxOf = (ms: readonly { version: number }[]): number =>
    ms.reduce((m, x) => Math.max(m, x.version), 0);
  return [
    {
      name: "vectors",
      table: VEC_MIGRATIONS_TABLE,
      known: maxOf(vectorMigrations),
      objects: [VEC_MIGRATIONS_TABLE, ...vectorMigrations.flatMap((m) => m.objects)],
      applicable: driver.vec0,
      ...(driver.vec0
        ? {}
        : { why: `vec0 not loaded (${driver.vec0Reason ?? "no reason given"})` }),
    },
    {
      name: "swarm",
      table: BOOKKEEPING_TABLE,
      known: maxOf(swarmMigrations),
      objects: [BOOKKEEPING_TABLE, ...swarmMigrations.flatMap((m) => m.objects)],
      applicable: true,
    },
  ];
}

/**
 * Объекты, принадлежащие набору: сами объявленные плюс их теневые таблицы
 * (vec0 заводит `<имя>_chunks`, `<имя>_info` и прочие сам, объявить их
 * миграция не может).
 */
function ownedBy(live: ReadonlyMap<string, SchemaObjectLike>, roots: readonly string[]): Set<string> {
  const owned = new Set<string>();
  for (const [key, obj] of live) {
    for (const root of roots) {
      if (obj.name === root || obj.name.startsWith(`${root}_`)) {
        owned.add(key);
        break;
      }
    }
  }
  return owned;
}

interface SchemaObjectLike {
  readonly name: string;
}

async function checkSchema(driver: CliDriver): Promise<SchemaSection> {
  const db = driver.database;
  const known = migrations.reduce((m, x) => Math.max(m, x.version), 0);
  // Обе таблицы учёта базового набора: совместимые миграции (migrate.ts,
  // COMPAT_MIGRATIONS_TABLE) лежат не в schema_migrations.
  const records = readSchemaLedger(db) ?? [];
  const applied = records.length === 0 ? null : Math.max(...records.map((r) => r.version));
  const checks: Check[] = [];
  const side = ledgers(driver);

  // 1. Версия базового набора. Три исхода, а не два: база может быть и НОВЕЕ
  //    бинаря — ровно тот случай, из которого сюда и присылают.
  const appliedSet = new Set<number>(records.map((r) => r.version));
  const pending = migrations.filter((m) => !appliedSet.has(m.version)).map((m) => m.version);
  const newer = records.filter((r) => r.version > known);
  const blocking = newer.filter((r) => r.readableFrom === null || r.readableFrom > known);
  // Какую схему обязан знать бинарь, чтобы открыть эту базу: последняя
  // несовместимая миграция или обещание совместимой.
  const floor = Math.max(0, ...records.map((r) => r.readableFrom ?? r.version));
  if (applied === null) {
    checks.push({
      name: "version",
      verdict: "drift",
      detail: "no schema_migrations table in the database — the schema was never applied",
    });
  } else if (blocking.length > 0) {
    checks.push({
      name: "version",
      verdict: "drift",
      detail: `database is newer than the binary: schema ${applied}, the binary knows ${known}`,
    });
  } else if (pending.length > 0) {
    checks.push({
      name: "version",
      verdict: "drift",
      detail: `migrations not applied: ${pending.join(", ")} (the binary knows up to ${known})`,
      items: pending.map(String),
    });
  } else if (newer.length > 0) {
    checks.push({
      name: "version",
      verdict: "ok",
      detail:
        `schema ${applied} of ${known}: ${newer.map((r) => r.version).join(", ")} written by a newer myc ` +
        `and compatible with this binary`,
    });
  } else {
    checks.push({
      name: "version",
      verdict: "ok",
      detail: `schema ${applied} of ${known}` + (floor < applied ? `; myc that knows schema ${floor} opens it too` : ""),
    });
  }

  // 2. Объекты. Эталон — та же база, построенная миграциями ЭТОГО бинаря;
  //    сравнение — тот же модуль, которым schema-parity.test.ts стережёт
  //    db/schema.sqlite.sql, чтобы «расхождение» значило здесь и там одно.
  if (applied === null) {
    checks.push({ name: "objects", verdict: "unknown", detail: "nothing to compare against: no schema" });
  } else {
    const reference = new Database(":memory:");
    try {
      await migrate(reference, { migrations, writable: true });
      const live = schemaObjects(db);
      const ignore = new Map<string, string>();
      for (const l of side) {
        for (const key of ownedBy(live, l.objects)) ignore.set(key, `set "${l.name}": has its own bookkeeping table`);
      }
      const diff = diffSchema(schemaObjects(reference), live, { ignore });
      if (schemaConverges(diff)) {
        checks.push({
          name: "objects",
          verdict: "ok",
          detail: `${live.size - ignore.size} objects match the binary's migrations`,
        });
      } else {
        const items = [
          ...diff.missing.map((k) => `missing from the database: ${k}`),
          ...diff.extra.map((k) => `extra in the database: ${k}`),
          ...diff.differing.map((k) => `DDL text differs: ${k}`),
        ];
        checks.push({
          name: "objects",
          verdict: "drift",
          detail: `${items.length} differences`,
          items,
        });
      }
    } finally {
      reference.close();
    }
  }

  // 3. Побочные наборы. Неприменимый набор — «не знаю», а не «в порядке».
  const reports: LedgerReport[] = [
    { name: "base", table: "schema_migrations", applied, known, applicable: true },
  ];
  for (const l of side) {
    const a = appliedVersion(db, l.table);
    reports.push({
      name: l.name,
      table: l.table,
      applied: a,
      known: l.known,
      applicable: l.applicable,
      ...(l.why !== undefined ? { why: l.why } : {}),
    });
    if (!l.applicable) {
      checks.push({
        name: l.name,
        verdict: "unknown",
        detail: `${l.why ?? "set not applicable"} — this set's schema was not checked`,
      });
    } else if (a === null) {
      // Ни одной строки учёта — набор к этой базе просто не применяли.
      // Свежий `myc init` выглядит ровно так: векторные и swarm-таблицы
      // создаются по потребности, и звать это расхождением значило бы
      // объявить только что созданный воркспейс больным.
      checks.push({
        name: l.name,
        verdict: "n/a",
        detail: `set never applied — its objects are created on demand (the binary knows up to ${l.known})`,
      });
    } else if (a > l.known) {
      checks.push({
        name: l.name,
        verdict: "drift",
        detail: `database has ${a}, the binary knows ${l.known} — the database is newer than the binary`,
      });
    } else if (a < l.known) {
      checks.push({ name: l.name, verdict: "drift", detail: `database has ${a}, the binary knows ${l.known} — the set is behind` });
    } else {
      checks.push({ name: l.name, verdict: "ok", detail: `${a} of ${l.known}` });
    }
  }

  return { ledgers: reports, checks };
}

// ---------------------------------------------------------------------------
// --recount
// ---------------------------------------------------------------------------

export interface RecountSection {
  readonly checks: readonly Check[];
}

interface DriftRow {
  readonly id: string;
  readonly stored: number;
  readonly actual: number;
}

/** Бросается, чтобы откатить транзакцию сверки. Не ошибка — способ выйти. */
class RollbackProbe extends Error {
  constructor(readonly rows: readonly string[]) {
    super("rollback");
  }
}

function closureKey(r: ClosureRow): string {
  return `${r.ancestor}→${r.descendant}@${r.depth}`;
}

/**
 * Расхождение материализованного `parent_closure` с пересчётом из рёбер.
 *
 * Пересчёт делает НАСТОЯЩАЯ `applyRebuild` — та же функция, что чинит базу, —
 * внутри транзакции, из которой мы выходим броском. Своя копия рекурсивного
 * CTE была бы вторым определением истины, и разошлась бы она молча.
 */
function closureDrift(driver: CliDriver): string[] {
  try {
    driver.tx("immediate", (tx) => {
      const before = new Map(dumpParentClosure(tx).map((r) => [closureKey(r), r]));
      applyRebuild(tx);
      const after = new Map(dumpParentClosure(tx).map((r) => [closureKey(r), r]));
      const rows: string[] = [];
      for (const k of after.keys()) if (!before.has(k)) rows.push(`missing row ${k}`);
      for (const k of before.keys()) if (!after.has(k)) rows.push(`extra row ${k}`);
      throw new RollbackProbe(rows);
    });
    return []; // недостижимо: тело всегда бросает
  } catch (e) {
    if (e instanceof RollbackProbe) return [...e.rows];
    throw e;
  }
}

/**
 * ДЕРЕВО ПОСЛЕ СЛИЯНИЯ (§4.3, memory-61cntyz5j5v6). Две вещи, которые
 * применитель пометил, но разбирать которые — работа человека:
 *
 *  - ребро `parent`, приехавшее мержем и образующее ЦИКЛ. Отвергнуть его
 *    нельзя (операция уже принята на своём сайте), поэтому оно помечено
 *    `attrs.cycle = 1`, а дерево осталось прежним. Пока пометку никто не
 *    называет, она украшение: цикл видит только тот, кто заглянет в attrs
 *    руками;
 *  - узел с ДВУМЯ живыми рёбрами `parent`. Само по себе не порча — OR-Set не
 *    вправе стереть чужое добавление, и оба ребра законны, — но слот «мой
 *    родитель» односоставный, и наследование пойдёт по одному из них.
 *
 * Ремонта здесь нет намеренно: §4.3 говорит «разрывает человек», и угадывать
 * за него, какое из двух рёбер лишнее, значит молча потерять чью-то правку.
 */
function treeCheck(driver: CliDriver): Check {
  const cycles = driver.all<{ src: string; dst: string }>(Q.edges_cycle_marked, []);
  const multi = driver.all<{ id: string; n: number }>(Q.nodes_multi_parent, []);
  if (cycles.length === 0 && multi.length === 0) {
    return { name: "tree", verdict: "ok", detail: "no merge cycles, no node with two parents" };
  }
  const items = [
    ...cycles.map((r) => `cycle marked on parent(${r.src} → ${r.dst}) — a human breaks it`),
    ...multi.map((r) => `${r.id}: ${Number(r.n)} live parent edges, inheritance follows one`),
  ];
  return {
    name: "tree",
    verdict: "drift",
    detail:
      `${cycles.length} cycle${cycles.length === 1 ? "" : "s"} from merge, ` +
      `${multi.length} node${multi.length === 1 ? "" : "s"} with two parents`,
    items: items.slice(0, 20),
  };
}

/**
 * ЧТО БЫ ИЗМЕНИЛ РЕМОНТ РЁБЕР, если бы его запустили (memory-qgcgrw6abe49).
 *
 * Пересборка строки ребра из множества OR-Set (`reprojectEdges`) чинит
 * реплики, разошедшиеся при прежней проекции: новые операции чинят только
 * свой ключ, а ключ, которого больше никто не тронет, остался бы
 * разошедшимся навсегда (memory-86eqge02q8rd). Ремонт есть, но узнать, нужен
 * ли он, было нечем.
 *
 * Сравнение гоняет НАСТОЯЩУЮ пересборку в транзакции, из которой мы выходим
 * броском, — как у `parent_closure`. Своя копия правил проекции была бы
 * вторым определением истины и разошлась бы с ремонтом молча.
 */
function edgesDrift(driver: CliDriver): string[] {
  const ctx: ApplyCtx = {
    // `actor` попадает только в НЕреплицируемую колонку, а её сравнение не
    // видит (Q.edges_state); остальное пересборке от контекста не нужно.
    actor: "doctor",
    siteId: "",
    ops: new OpFactory("doctor", { clock: new HlcClock() }),
    now: () => Date.now(),
  };
  try {
    driver.tx("immediate", (tx) => {
      const snapshot = (): Map<string, string> =>
        new Map(
          tx
            .all<{ src: string; type: string; dst: string }>(Q.edges_state, [])
            .map((e) => [`${e.src} ${e.type} ${e.dst}`, JSON.stringify(e)]),
        );
      const before = snapshot();
      const keys = tx.all<{ src: string; type: string; dst: string }>(Q.edges_state, []);
      for (const e of keys) {
        const adds = runSync(readEdgeAdds(edgeEntityId(e.src, e.type, e.dst)), tx);
        runSync(reprojectEdge(ctx, e.src, e.type, e.dst, adds), tx);
      }
      const after = snapshot();
      const rows: string[] = [];
      for (const [k, v] of before) if (after.get(k) !== v) rows.push(k);
      throw new RollbackProbe(rows);
    });
    return [];
  } catch (e) {
    if (e instanceof RollbackProbe) return [...e.rows];
    throw e;
  }
}

/**
 * ДУБЛИКАТЫ, РАЗРЕШЁННЫЕ СЛИЯНИЕМ (memory-qgcgrw6abe49). Две машины вправе
 * завести один и тот же узел — по содержимому (memory-0fs4rfa6xmha) или по
 * ссылке на чужой трекер (memory-gemeb3d8wj41). Слияние их не отвергает:
 * один остаётся держателем, второй понижается, и пакет применяется целиком.
 * Это НЕ порча, поэтому и не отказ; но и молчать нельзя — понижённый узел
 * живёт своей жизнью, и человек должен знать, что у записи есть двойник.
 */
function duplicatesCheck(driver: CliDriver): Check {
  const content = driver.all<{ id: string; of: string }>(Q.content_duplicates, []);
  const external = driver.all<{ id: string; of: string; ref: string }>(Q.external_duplicates, []);
  if (content.length === 0 && external.length === 0) {
    return { name: "duplicates", verdict: "ok", detail: "no node has a twin" };
  }
  return {
    name: "duplicates",
    verdict: "drift",
    detail:
      `${content.length} by content, ${external.length} by external ref — ` +
      "resolved by the merge, not damage; merge or retire the twin yourself",
    items: [
      ...content.map((r) => `${r.id}: content twin of ${r.of}`),
      ...external.map((r) => `${r.id}: same external ref ${r.ref} as ${r.of}`),
    ].slice(0, 20),
  };
}

function counterCheck(name: string, rows: readonly DriftRow[]): Check {
  if (rows.length === 0) return { name, verdict: "ok", detail: "matches the recount" };
  return {
    name,
    verdict: "drift",
    detail: `nodes that differ: ${rows.length}`,
    items: rows.slice(0, 20).map((r) => `${r.id}: stored ${r.stored}, recount ${r.actual}`),
  };
}

function checkRecount(driver: CliDriver): RecountSection {
  const checks: Check[] = [];
  try {
    checks.push(counterCheck("open_blockers", driver.all<DriftRow>(Q.open_blockers_drift, [])));
    checks.push(counterCheck("anc_blockers", driver.all<DriftRow>(Q.anc_blockers_drift, [])));
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    checks.push({ name: "open_blockers", verdict: "unknown", detail: `not checked: ${why}` });
    checks.push({ name: "anc_blockers", verdict: "unknown", detail: `not checked: ${why}` });
  }
  try {
    const rows = closureDrift(driver);
    checks.push(
      rows.length === 0
        ? { name: "parent_closure", verdict: "ok", detail: "matches the recount from edges" }
        : {
            name: "parent_closure",
            verdict: "drift",
            detail: `rows that differ: ${rows.length}`,
            items: rows.slice(0, 20),
          },
    );
  } catch (e) {
    checks.push({
      name: "parent_closure",
      verdict: "unknown",
      detail: `not checked: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  try {
    const rows = edgesDrift(driver);
    checks.push(
      rows.length === 0
        ? { name: "edges", verdict: "ok", detail: "every edge row matches its OR-Set" }
        : {
            name: "edges",
            verdict: "drift",
            detail: `rows that differ: ${rows.length} — repaired by \`myc import\``,
            items: rows.slice(0, 20),
          },
    );
  } catch (e) {
    checks.push({
      name: "edges",
      verdict: "unknown",
      detail: `not checked: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  try {
    checks.push(duplicatesCheck(driver));
  } catch (e) {
    checks.push({
      name: "duplicates",
      verdict: "unknown",
      detail: `not checked: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  try {
    checks.push(treeCheck(driver));
  } catch (e) {
    checks.push({
      name: "tree",
      verdict: "unknown",
      detail: `not checked: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  return { checks };
}

// ---------------------------------------------------------------------------
// --hooks
// ---------------------------------------------------------------------------

export interface HookReport {
  readonly event: string;
  readonly command: string;
  /** Установка по журналу `myc wire` или по диску с --agent; null — неизвестно. */
  readonly installed: boolean | null;
  readonly verdict: Verdict;
  readonly detail: string;
  readonly count?: number;
  readonly last_at?: number;
  readonly last_status?: string;
  readonly last_ms?: number;
  readonly installation?: "installed" | "missing" | "unknown" | "unsupported";
  readonly trust?: "trusted" | "pending" | "disabled" | "not_loaded" | "unknown" | "not_applicable";
  readonly execution?: "succeeded" | "failed" | "not_observed" | "not_applicable";
}

/**
 * Сверка ОДНОГО сгенерированного нами файла с тем, что дала бы эта сборка.
 * Три исхода, и они отвечают на разные вопросы: `ok` — файл нынешний,
 * `устарел` — файл ровно тот, что записал `wire`, но шаблон с тех пор изменился
 * (виноват не человек, а версия), `изменён` — на диске не то, что мы писали, и
 * не то, что пишем сейчас (файл правили руками или подменили).
 */
export interface GeneratedReport {
  readonly path: string;
  readonly verdict: Verdict;
  readonly detail: string;
  /** Хеш, записанный `myc wire`. */
  readonly recorded?: string;
  /** Хеш того, что сгенерировала бы нынешняя сборка. */
  readonly expected?: string;
  /** Хеш файла на диске сейчас. */
  readonly actual?: string;
}

export interface HooksSection {
  readonly agent?: Harness;
  /** Журнал проектной проводки (`.myc/wire.json` рабочего дерева) есть. */
  readonly journal: boolean;
  /**
   * `user` — проектной проводки здесь нет, а пользовательский слой исправен:
   * «поставлен ли хук» ответил он (worktree, вложенный репозиторий). Поля нет —
   * ответ проектного журнала (или «не знаю», если нет и его).
   */
  readonly layer?: "user";
  readonly hooks: readonly HookReport[];
  /** Сгенерированные нами файлы: устарел / подменён / актуален. */
  readonly generated: readonly GeneratedReport[];
  readonly checks: readonly Check[];
  /** Каталог, откуда читался счётчик срабатываний: он принадлежит базе. */
  readonly countersDir: string;
  /** Каталог, откуда читался журнал `myc wire`: он принадлежит дереву. */
  readonly journalDir: string;
  /**
   * Непусто, когда эти два каталога РАЗНЫЕ (git worktree). Тогда вердикт
   * собран из двух источников, и промолчать об этом нельзя (И2).
   */
  readonly split?: string;
  /** Пользовательский слой Claude Code (`myc wire --scope user`); его пункты — и в `checks`. */
  readonly user: UserLayerSection;
}

/**
 * Пользовательский слой Claude Code: то, что поставил `myc wire --scope user`,
 * против того, что лежит в `~/.claude` сейчас и что записала бы эта сборка.
 */
export interface UserLayerSection {
  /** Журнал `~/.myc/wire-user.json`; null — его нет (слой не проведён, или журнал не здесь). */
  readonly journal: string | null;
  /** Пункты слоя Claude Code: по ним решается, отвечает ли этот слой за хуки в дереве без проектной проводки. */
  readonly checks: readonly Check[];
  /**
   * Пункты слоя opencode (`--agents opencode`): плагин и `mcp.myc` глобального
   * конфига. Отдельно от `checks`: хуки Claude Code от них не зависят, и
   * устаревший плагин opencode не должен превращать ответ о них в «не знаю».
   */
  readonly opencode?: readonly Check[];
  /**
   * События Claude Code, на которые пользовательский слой поставил наш хук, и
   * когда журнал записан. Нужны проектной сверке там, где проектной проводки
   * нет (worktree, вложенный репозиторий): «поставлен ли хук ЗДЕСЬ» там
   * отвечает этот слой.
   */
  readonly events?: readonly string[];
  readonly writtenAt?: number;
}

interface WireJournal {
  readonly events: Set<string>;
  /** Когда `myc wire` записал журнал. NaN — в журнале нет отметки. */
  readonly writtenAt: number;
}

/**
 * Молодость установки — не мелочь оформления. Хук, поставленный минуту назад,
 * ещё не мог сработать: `pre-compact` ждёт сжатия контекста, а оно случается
 * через часы. Объявлять это расхождением значит встречать человека, который
 * только что позвал `myc wire`, ненулевым кодом и словом «РАСХОЖД» — то есть
 * ложной тревогой на ровном месте, ровно в первую минуту знакомства.
 */
export const HOOK_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * События, которые обслуживает НАШ файл-обработчик (плагин opencode, helper
 * Kimi): в журнале у него нет узлов, поэтому они выводятся из самого факта
 * его установки. Список совпадает с тем, что эти файлы умеют, — расширять
 * его вслепую нельзя: `stop` они не обслуживают ни один.
 */
const HELPER_FILE_EVENTS = HOOK_SPECS.filter((s) => s.event !== "stop").map((s) => s.claudeEvent);

function wiredEvents(j: Journal | null): WireJournal | null {
  if (j === null) return null;
  {
    const events = new Set<string>();
    let ownHelper = false;
    for (const e of j.entries ?? []) {
      for (const node of e.nodes ?? []) {
        if (node.startsWith("hooks.")) events.add(node.slice("hooks.".length));
      }
      // Харнессы делятся на два рода, и журнал это отражает. У Claude Code
      // хуки — УЗЛЫ чужого JSON (`hooks.SessionStart`), и они перечислены. У
      // opencode и Kimi весь обработчик — НАШ ФАЙЛ целиком (плагин, helper), и
      // узлов у него нет по устройству: `unwire` удаляет такой файл как раз по
      // признаку `nodes.length === 0`, и дописать туда узлы значило бы
      // превратить его в конфиг, из которого вычёркивают ключи.
      //
      // Читая только узлы, doctor объявлял «не поставлен: события нет в
      // журнале» про поставленные хуки — ложная тревога в проекте, где стоит
      // один opencode. Наличие нашего файла с обработчиками — такое же
      // свидетельство установки, как имя узла.
      if ((e.nodes ?? []).length === 0 && /myc(-hooks)?\.(ts|mjs)$/.test(e.path ?? "")) {
        ownHelper = true;
      }
    }
    if (ownHelper) for (const ev of HELPER_FILE_EVENTS) events.add(ev);
    return { events, writtenAt: j.written_at };
  }
}

function fileTextOrNull(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * Устаревший сгенерированный файл — самая тихая из поломок хуков, и до этой
 * сверки её нечем было заметить. Установленный `.claude/helpers/myc-hooks.mjs`
 * был собран ДО того, как шаблон начал передавать `--session`; хук исправно
 * тикал, `doctor` печатал `ok`, а `prime` при этом всегда работал с «сессия не
 * указана», то есть принятая функция БЕЗДЕЙСТВОВАЛА (memory-h12hjebzr0he).
 * `myc wire` про это не говорил — он просто перезаписывал по требованию.
 *
 * Сверять есть с чем без новых сущностей: журнал `wire.json` хранит хеш
 * каждого записанного файла, а содержимое, которое дала бы НЫНЕШНЯЯ сборка,
 * собирают те же планировщики, что и запись (`generatedFiles`).
 */
function checkGenerated(
  root: string,
  journalDir: string,
  journal: Journal | null,
  events: readonly HookEvent[],
  selection?: { agent: Harness; helper: string },
): GeneratedReport[] {
  if (journal === null) {
    return [
      {
        path: WIRE_JOURNAL,
        verdict: "unknown",
        detail:
          `unknown: the journal ${join(journalDir, WIRE_JOURNAL)} is missing or unreadable — ` +
          "nothing to check the installed files against this build",
      },
    ];
  }
  // `--hook-output` — выбор человека, а не признак свежести. В журнале он есть
  // начиная с этой версии; у прежних журналов поля нет, и тогда подходит любой
  // из двух вариантов — иначе половина установок объявлялась бы устаревшей на
  // ровном месте.
  const outputs: readonly ("json" | "text")[] =
    journal.hook_output !== undefined ? [journal.hook_output] : ["json", "text"];
  const variants = outputs.map((o) => generatedFiles(root, events, o, selection === undefined ? undefined : [selection.agent]));
  const out: GeneratedReport[] = [];

  for (const entry of journal.entries) {
    if (selection !== undefined && entry.path !== selection.helper) continue;
    const expected = variants.map((v) => v.get(entry.path)).filter((c): c is string => c !== undefined);
    if (expected.length === 0) continue; // конфиг харнесса, а не наш файл целиком
    const expectedHashes = expected.map(wireHash);
    const text = fileTextOrNull(join(root, entry.path));
    if (text === null) {
      out.push({
        path: entry.path,
        verdict: "drift",
        detail: "gone: the `myc wire` journal remembers it, but the file is not on disk — the hook has nothing to run; `myc wire`",
        recorded: entry.hash,
        expected: expectedHashes[0]!,
      });
      continue;
    }
    const actual = wireHash(text);
    if (expectedHashes.includes(actual)) {
      out.push({
        path: entry.path,
        verdict: "ok",
        detail: `up to date: matches what this build generates (${actual})`,
        recorded: entry.hash,
        expected: actual,
        actual,
      });
      continue;
    }
    if (actual === entry.hash) {
      out.push({
        path: entry.path,
        verdict: "drift",
        detail:
          `stale: the file is exactly what \`myc wire\` wrote (${entry.hash}), but this build's ` +
          `template produces a different one (${expectedHashes[0]}) — rerun \`myc wire\``,
        recorded: entry.hash,
        expected: expectedHashes[0]!,
        actual,
      });
      continue;
    }
    out.push({
      path: entry.path,
      verdict: "drift",
      detail:
        `changed after we wrote it: on disk (${actual}) is neither what \`myc wire\` wrote (${entry.hash}) ` +
        `nor what this build produces (${expectedHashes[0]}) — \`myc wire\` restores our file, ` +
        "the current one goes to .myc.bak",
      recorded: entry.hash,
      expected: expectedHashes[0]!,
      actual,
    });
  }
  return out;
}

/** `1 time`, `3 times`. */
function times(n: number): string {
  return `${n} time${n === 1 ? "" : "s"}`;
}

function when(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

/**
 * Счётчики привязаны к агенту (`claude:pre-compact`), поэтому одно событие
 * может иметь несколько строк. Складываем и берём самое свежее срабатывание.
 */
function counterFor(
  hooks: Readonly<Record<string, HookCounter>>,
  event: string,
): { count: number; last: HookCounter | undefined; agents: string[] } {
  let count = 0;
  let last: HookCounter | undefined;
  const agents: string[] = [];
  for (const [key, c] of Object.entries(hooks)) {
    if (!key.endsWith(`:${event}`)) continue;
    count += c.count;
    agents.push(key.slice(0, key.length - event.length - 1));
    if (last === undefined || c.last_at > last.last_at) last = c;
  }
  return { count, last, agents };
}

/**
 * Две стороны, и `--hooks` нужны ОБЕ — это не недосмотр, а состав вопроса.
 *
 * СЧЁТЧИК (`hooks.json`) принадлежит БАЗЕ и читается из её каталога. «Сколько
 * раз хук сработал» — свойство воркспейса, а не ветки: сжатие контекста,
 * случившееся в git worktree, сохраняет память в общую базу, и не увидеть его
 * из основного дерева значило бы раздвоить сам счётчик, на котором строится
 * вердикт.
 *
 * ЖУРНАЛ `myc wire` (`wire.json`) принадлежит РАБОЧЕМУ ДЕРЕВУ и читается из
 * cwd. «Поставлен ли хук» — свойство именно того дерева, в котором мы сейчас:
 * конфиги харнесса (`.claude/`, `.mcp.json`) `wire` ставит в своё дерево,
 * потому что Claude Code читает `.claude` из своего. Читай мы журнал рядом с
 * базой — doctor в worktree отвечал бы про установку в ЧУЖОМ дереве.
 */
function checkHooks(
  countersDir: string,
  journalDir: string,
  registry: Registry,
  env: NodeJS.ProcessEnv,
  now: number = Date.now(),
): HooksSection {
  const journal = readWireJournal(join(journalDir, WIRE_JOURNAL));
  const user = checkUserLayer(env, registry);
  // ПРОЕКТНОЙ ПРОВОДКИ ЗДЕСЬ НЕТ, ПОЛЬЗОВАТЕЛЬСКИЙ СЛОЙ ИСПРАВЕН
  // (memory-qya8z12f3yae). Так выглядит каждый worktree orca и каждый
  // вложенный репозиторий: `.claude` там командный, myc в нём не проведён, и
  // хуки ставит пользовательский слой (`myc wire --scope user`) — ради этого
  // он и существует. Прежде doctor печатал здесь «unknown: журнала wire.json
  // нет» и WARN doctor.unknown, то есть тревогу на норме. Теперь «поставлен
  // ли хук здесь» отвечает пользовательский слой, а проектный — одной строкой
  // `project layer: not wired here (user layer: ok)`. Неисправный слой (хоть
  // один DRIFT/unknown) — прежнее «не знаю»: тогда ставит ли кто-то хуки
  // здесь, действительно не видно.
  const viaUser =
    journal === null &&
    user.journal !== null &&
    user.events !== undefined &&
    user.checks.every((c) => c.verdict === "ok" || c.verdict === "n/a");
  const wired =
    wiredEvents(journal) ??
    (viaUser ? { events: new Set(user.events ?? []), writtenAt: user.writtenAt ?? Number.NaN } : null);
  const counters = readCounters(countersDir).hooks;
  const reports: HookReport[] = [];
  // Те же события, что поставил бы `myc wire` из этой сборки: сверять
  // содержимое helper'а с шаблоном, который эта сборка не ставит, значило бы
  // объявлять расхождением собственный отказ.
  const buildEvents = HOOK_SPECS.filter((sp) => registry.hasTop(sp.command)).map((sp) => sp.event);

  for (const spec of HOOK_SPECS) {
    const inBuild = registry.hasTop(spec.command);
    const installed = wired === null ? null : wired.events.has(spec.claudeEvent);
    const selfReporting = SELF_REPORTING_HOOKS.includes(spec.event);
    const { count, last, agents } = counterFor(counters, spec.event);

    // Порядок ветвей — от самого твёрдого знания к самому мягкому.
    // Команды нет в сборке — `myc wire` такой хук и не ставит намеренно
    // («обещание, которое некому исполнить»). Это свойство сборки, а не
    // поломка воркспейса: расхождением его считать нельзя, иначе ни один
    // воркспейс никогда не даст выход 0.
    if (!inBuild) {
      reports.push({
        event: spec.event,
        command: spec.command,
        installed: false,
        verdict: "n/a",
        detail: `not wired: this build has no \`myc ${spec.command}\` command`,
      });
      continue;
    }
    if (count > 0 && last !== undefined) {
      // «Срабатывал» и «работал» — разные вещи. Хук pre-compact пишет статус
      // `empty`, когда сохранять было нечего: эпизод не создан, память сжатие
      // НЕ пережила. Считать это здоровьем — то же самое, что считать
      // здоровьем пустой ответ поиска.
      //
      // Поймано на живом проекте (docs-rag): 11 срабатываний подряд, все
      // `empty`, ни одного узла kind='session' в базе — плагин opencode зовёт
      // `absorb-session` без транскрипта. doctor при этом печатал `ok`, то
      // есть подтверждал ровно то обещание, которое не выполнялось.
      const hollow = HOLLOW_STATUS[last.last_status];
      reports.push({
        event: spec.event,
        command: spec.command,
        installed,
        verdict: hollow !== undefined ? "drift" : "ok",
        detail:
          hollow !== undefined
            ? `fired ${times(count)}, but did no work last time ` +
              `(${when(last.last_at)}, status ${last.last_status}${agents.length > 0 ? `, agents: ${agents.join(", ")}` : ""}): ${hollow}`
            : `fired ${times(count)}, last ${when(last.last_at)} (${last.last_status}, ${last.last_ms} ms)${agents.length > 0 ? `, agents: ${agents.join(", ")}` : ""}`,
        count,
        last_at: last.last_at,
      });
      continue;
    }
    if (installed === null) {
      reports.push({
        event: spec.event,
        command: spec.command,
        installed: null,
        verdict: "unknown",
        detail:
          `unknown: no journal ${join(journalDir, WIRE_JOURNAL)} — ` +
          "whether the hook is installed cannot be seen from here",
      });
      continue;
    }
    if (!installed) {
      reports.push({
        event: spec.event,
        command: spec.command,
        installed: false,
        verdict: "drift",
        detail: viaUser
          ? "not installed: no project wiring here, and the user layer (`myc wire --scope user`) did not put this event in"
          : "not installed: the event is not in the `myc wire` journal",
      });
      continue;
    }
    // Поставлен, счётчика нет. Дальше всё решает ОДНО: отмечает ли себя хук.
    // Для session-start ответ «не знаю» — не осторожность, а факт: хук себя
    // не отмечает, а старт сессии от ручного `myc prime` неотличим.
    // Поставлен недавно — молчание счётчика ещё ничего не значит. Отметку
    // времени берём из журнала `myc wire`; её отсутствие (старый журнал)
    // трактуем как «давно», иначе новое поле само стало бы источником
    // ложного «не знаю» у всех, кто настроился раньше.
    const age = wired === null || Number.isNaN(wired.writtenAt) ? Number.POSITIVE_INFINITY : now - wired.writtenAt;
    const fresh = age < HOOK_GRACE_MS;
    reports.push({
      event: spec.event,
      command: spec.command,
      installed: true,
      verdict: selfReporting && !fresh ? "drift" : "unknown",
      detail: !selfReporting
        ? `unknown: installed, but does not report itself — \`myc ${spec.command}\` is called both by hand and by the hook, and nothing tells them apart`
        : fresh
          ? `unknown: installed ${when(wired!.writtenAt)} and has not fired yet — the event simply had no occasion to happen`
          : "installed, but never fired",
    });
  }

  // Сверять сгенерированные файлы проекта здесь не с чем: их здесь нет по
  // устройству, и это не «не знаю», а «проектный слой не проведён».
  const generated: GeneratedReport[] = viaUser
    ? [
        {
          path: "project layer",
          verdict: "n/a",
          detail:
            `not wired here (user layer: ok) — no ${join(journalDir, WIRE_JOURNAL)}, and none is needed: ` +
            `Claude Code runs myc's hooks from the user layer (${user.journal}) in this tree`,
        },
      ]
    : checkGenerated(dirname(journalDir), journalDir, journal, buildEvents);

  const checks: Check[] = [
    ...reports.map((r) => ({ name: r.event, verdict: r.verdict, detail: r.detail })),
    ...generated.map((g) => ({ name: g.path, verdict: g.verdict, detail: g.detail })),
    ...user.checks,
    ...(user.opencode ?? []),
  ];
  // Каталоги разошлись — значит команду позвали из git worktree, и вердикт
  // собран из ДВУХ мест. Назвать это обязаны: молчащий диагност, который
  // смешал два источника, хуже молчания.
  const split =
    countersDir === journalDir
      ? undefined
      : viaUser
        ? `counter from ${countersDir} (it belongs to the database), installation from the user layer ` +
          `${user.journal} (this working tree ${dirname(journalDir)} has no project wiring)`
        : `counter from ${countersDir} (it belongs to the database), install journal from ` +
          `${journalDir} (it belongs to the working tree)`;
  if (split !== undefined) {
    checks.unshift({ name: "sources", verdict: "ok", detail: split });
  }
  return {
    journal: journal !== null,
    ...(viaUser ? { layer: "user" as const } : {}),
    hooks: reports,
    generated,
    checks,
    countersDir,
    journalDir,
    ...(split !== undefined ? { split } : {}),
    user,
  };
}

// ---------------------------------------------------------------------------
// --hooks: пользовательский слой (memory-qnyz6bawx19v)
// ---------------------------------------------------------------------------
//
// ЗАЧЕМ. `myc wire --scope user` ставит хуки, правила, helper'ы, скилл, MCP и
// (с `--status-line`) строку статуса в `~/.claude` — слой, который правят
// ещё orca, Claude Code (`/config`, «always allow») и человек. Проектная сверка
// выше этого слоя не видит вовсе: журнал у него свой (`~/.myc/wire-user.json`),
// и снятый кем-то хук или helper, записанный прежней сборкой, молчали бы до
// тех пор, пока агент в worktree не остался бы без prime.
//
// Сверяется ТРИ стороны, как у проектного слоя: журнал (что ставили), файлы на
// диске (что стоит) и эта сборка (что она записала бы). `~/.claude.json`
// только читается: его переписывают работающие сессии.

/** Файл JSON целиком, без записи; broken — не разобрать. */
function readJsonFile(path: string): { readonly value: Record<string, unknown> | null; readonly broken: boolean } {
  const text = fileTextOrNull(path);
  if (text === null) return { value: null, broken: false };
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? { value: v as Record<string, unknown>, broken: false }
      : { value: null, broken: true };
  } catch {
    return { value: null, broken: true };
  }
}

function recordOf(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function listOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

interface HookProfile {
  readonly helper: string;
  readonly config?: string;
  readonly events?: ReadonlyMap<HookEvent, string>;
  readonly plugin?: true;
  readonly user?: (paths: UserPaths) => { helper: string; config?: string };
  readonly inspectTrust?: true;
}

const HOOK_PROFILES: Record<Harness, HookProfile> = {
  codex: { helper: CODEX_HELPER_REL, config: CODEX_HOOKS_REL, events: CODEX_EVENTS, inspectTrust: true },
  claude: {
    helper: ".claude/helpers/myc-hooks.mjs",
    config: ".claude/settings.json",
    user: (paths) => ({ helper: paths.helper, config: paths.settings }),
  },
  opencode: { helper: ".opencode/plugin/myc.ts", plugin: true, user: (paths) => ({ helper: paths.opencodePlugin }) },
  mimo: { helper: ".mimocode/plugin/myc.ts", plugin: true },
  kimi: { helper: ".kimi-code/myc-hooks.mjs", events: KIMI_EVENTS },
  mcode: { helper: MCODE_HELPER_REL, events: MCODE_EVENTS },
};

function hookProjectDir(cwd: string, dbPath: string): string {
  const workspace = workspaceDirOfDb(dbPath);
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (dir === workspace || isRepoDir(dir)) return dir;
    if (dirname(dir) === dir) return cwd;
  }
}

interface HookFiles {
  readonly helper: string;
  readonly config?: string;
}

interface HookDeclaration {
  readonly path: string;
  readonly commands: readonly string[];
}

function hookDeclaration(path: string, event: string, helper: string): HookDeclaration | "unreadable" | undefined {
  const { value, broken } = readJsonFile(path);
  if (broken || (value === null && existsSync(path))) return "unreadable";
  const groups = listOf(recordOf(value?.hooks)[event]);
  const commands = groups
    .flatMap((group) => listOf(recordOf(group).hooks))
    .map((handler) => recordOf(handler).command)
    .filter((command): command is string => typeof command === "string" && command.includes(helper));
  return commands.length === 0 ? undefined : { path, commands };
}

interface Installation {
  readonly state: NonNullable<HookReport["installation"]>;
  readonly detail: string;
  readonly declarations?: readonly HookDeclaration[];
  readonly helper?: string;
}

function hookInstallation(
  profile: HookProfile,
  files: readonly HookFiles[],
  spec: (typeof HOOK_SPECS)[number],
): Installation {
  if (profile.config !== undefined) {
    // Codex can load the main checkout's declarations in a worktree. Match the
    // actual inventory to either config, checking the command as well as the path.
    const declarations: HookDeclaration[] = [];
    let unreadable: string | undefined;
    let declaredHelper: string | undefined;
    for (const { config, helper } of files) {
      if (config === undefined) continue;
      const declaration = hookDeclaration(
        config, profile.events?.get(spec.event) ?? spec.claudeEvent, profile.inspectTrust ? profile.helper : "myc-hooks.mjs",
      );
      if (declaration === "unreadable") {
        unreadable = config;
        if (!profile.inspectTrust) break;
        continue;
      }
      if (declaration === undefined) continue;
      declarations.push(declaration);
      declaredHelper ??= helper;
      if (!profile.inspectTrust) break;
    }
    if (declaredHelper === undefined) {
      return unreadable === undefined
        ? { state: "missing", detail: "no myc entry for this event in the hook config" }
        : { state: "unknown", detail: `cannot read hook config ${unreadable}` };
    }
    // The Codex wrapper looks for the worktree helper first, then the main checkout.
    const helper = (profile.inspectTrust ? files.find((f) => existsSync(f.helper))?.helper : undefined) ?? declaredHelper;
    const source = declarations[0]!.path;
    if (fileTextOrNull(helper) === null) {
      return { state: "missing", detail: `entry in ${source}, helper missing or unreadable: ${helper}`, declarations };
    }
    return { state: "installed", detail: `entry in ${source} uses ${helper}`, declarations, helper };
  }

  const helper = files.find((f) => existsSync(f.helper))?.helper;
  if (helper === undefined) return { state: "missing", detail: `no ${profile.helper}` };
  const text = fileTextOrNull(helper);
  if (text === null) return { state: "unknown", detail: `cannot read ${helper}` };
  if (!profile.plugin) return { state: "unknown", detail: `helper at ${helper}; user-level registration unverified` };
  if (!text.includes(JSON.stringify(spec.event))) {
    return { state: "unknown", detail: `plugin at ${helper}; could not verify this event in it` };
  }
  return { state: "installed", detail: `event handler in ${helper}`, helper };
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function hookTrust(
  installation: Installation,
  event: HookEvent,
  inventory: CodexInspection | undefined,
): { state: NonNullable<HookReport["trust"]>; detail?: string } {
  if (installation.state === "missing" && installation.declarations === undefined) return { state: "not_applicable" };
  if (installation.state === "unknown") return { state: "unknown" };
  if (inventory === undefined) return { state: "unknown", detail: "host trust not checked" };
  if (!inventory.ok) return { state: "unknown", detail: inventory.detail };
  const declarations = installation.declarations ?? [];
  const paths = declarations.map((d) => canonicalPath(d.path));
  const handlers = inventory.hooks.filter((hook) =>
    hook.source === "project" && hook.eventName === codexProtocolEvent(event) &&
    declarations.some((d, index) => typeof hook.command === "string" &&
      d.commands.includes(hook.command) && paths[index] === canonicalPath(hook.sourcePath))
  );
  if (handlers.length === 0) {
    return { state: "not_loaded", detail: "Codex did not list this hook; check project trust and /hooks" };
  }
  const inherited = [...new Set(handlers.map((h) => canonicalPath(h.sourcePath)))].filter((path) => path !== paths[0]);
  const source = inherited.length === 0 ? "" : `Codex loaded ${inherited.join(", ")}. `;
  if (handlers.some((h) => !h.enabled)) return { state: "disabled", detail: `${source}check /hooks in Codex` };
  if (handlers.some((h) => h.trustStatus === "untrusted" || h.trustStatus === "modified")) {
    return { state: "pending", detail: `${source}review this hook in Codex /hooks` };
  }
  const state = handlers.every((h) => h.trustStatus === "trusted" || h.trustStatus === "managed") ? "trusted" : "unknown";
  return { state, ...(source.length === 0 ? {} : { detail: source.trim() }) };
}

async function checkAgentHooks(
  agent: Harness,
  cwd: string,
  dbPath: string,
  registry: Registry,
  env: NodeJS.ProcessEnv,
  inspectCodex: typeof inspectCodexHooks,
): Promise<HooksSection> {
  const profile = HOOK_PROFILES[agent];
  const root = hookProjectDir(cwd, dbPath);
  const link = profile.inspectTrust ? readWorktreeLink(root) : undefined;
  const countersDir = dirname(dbPath);
  const journalDir = join(root, ".myc");
  const journal = readWireJournal(join(journalDir, WIRE_JOURNAL));
  const counters = readCounters(countersDir).hooks;
  const projectFiles = (dir: string): HookFiles => ({
    helper: join(dir, profile.helper),
    ...(profile.config === undefined ? {} : { config: join(dir, profile.config) }),
  });
  const files = [projectFiles(root)];
  if (link !== undefined) files.push(projectFiles(link.mainRoot));
  const paths = profile.user === undefined ? null : userPaths(env);
  if (paths !== null && profile.user !== undefined) files.push(profile.user(paths));

  const events = HOOK_SPECS.map((spec) => ({
    spec,
    installation: !registry.hasTop(spec.command) ||
      (profile.events !== undefined && !profile.events.has(spec.event))
      ? undefined
      : hookInstallation(profile, files, spec),
  }));
  const inventory = profile.inspectTrust && events.some((e) => e.installation?.declarations !== undefined)
    ? await inspectCodex(cwd, env)
    : undefined;
  const reports = events.map(({ spec, installation }): HookReport => {
    const { event, command } = spec;
    if (installation === undefined) {
      return {
        event, command, installed: false, installation: "unsupported", trust: "not_applicable", execution: "not_applicable",
        verdict: "n/a", detail: "this build does not wire this event for the selected agent",
      };
    }
    const trust = hookTrust(installation, event, inventory);
    const recorded = counters?.[`${agent}:${event}`];
    const last = recorded != null && Number.isFinite(recorded.count) && recorded.count > 0 &&
      Number.isFinite(new Date(recorded.last_at).getTime()) &&
      Number.isFinite(recorded.last_ms) && typeof recorded.last_status === "string"
      ? recorded
      : undefined;
    const execution = last === undefined ? "not_observed" : last.last_status === "ok" ? "succeeded" : "failed";
    const drift = installation.state === "missing" || trust.state === "pending" || trust.state === "disabled" ||
      trust.state === "not_loaded" || execution === "failed";
    const verdict: Verdict = drift ? "drift" : trust.state === "trusted" && execution === "succeeded" ? "ok" : "unknown";
    const run = last === undefined ? "no execution recorded" :
      `${execution}, ${times(last.count)}, last ${when(last.last_at)} (${last.last_status}, ${last.last_ms} ms)`;
    const reason = last === undefined ? undefined : HOLLOW_STATUS[last.last_status];
    return {
      event, command, verdict,
      installation: installation.state,
      installed: installation.state === "unknown" ? null : installation.state === "installed",
      trust: trust.state,
      execution,
      detail: `${installation.state}: ${installation.detail}; trust ${trust.state}${trust.detail ? ` (${trust.detail})` : ""}; ${run}${reason ? `: ${reason}` : ""}`,
      ...(last === undefined ? {} : { count: last.count, last_at: last.last_at, last_status: last.last_status, last_ms: last.last_ms }),
    };
  });
  const wired = events.flatMap(({ spec, installation }) =>
    installation?.helper === join(root, profile.helper) ? [spec.event] : []
  );
  const generated = journal === null || wired.length === 0 ? [] :
    checkGenerated(root, journalDir, journal, wired, { agent, helper: profile.helper });
  const split = countersDir === journalDir ? undefined :
    `counters from ${countersDir}; hook configuration for working tree ${root}`;
  const checks: Check[] = [
    ...(split === undefined ? [] : [{ name: "sources", verdict: "ok" as const, detail: split }]),
    ...reports.map(({ event, verdict, detail }) => ({ name: event, verdict, detail })),
    ...generated.map(({ path, verdict, detail }) => ({ name: path, verdict, detail })),
  ];
  return {
    agent, journal: journal !== null, hooks: reports, generated, checks, countersDir, journalDir,
    ...(split === undefined ? {} : { split }),
    user: { journal: null, checks: [] },
  };
}

/** Команда для отчёта: целиком не печатаем — у orca она на две тысячи знаков. */
function shortCmd(cmd: string): string {
  const one = cmd.replace(/\s+/g, " ").trim();
  return one.length <= 60 ? one : `${one.slice(0, 59)}…`;
}

/** Чья строка: команда коротко и «(orca's line)», если orca сочтёт её своей. */
function whoseLine(v: unknown): string {
  const cmd = statusLineCommand(v);
  if (cmd === null) return "a line without a command";
  return `"${shortCmd(cmd)}"${orcaClaimsStatusLine(cmd) ? " (orca's line)" : ""}`;
}

/** Путь для человека: домашний каталог — `~`. */
function tildeOf(path: string, home: string): string {
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** myc, вшитый в helper (`const WIRED_BIN = "…";`) — для журналов без поля `bin`. */
function wiredBinOf(helperText: string): string | undefined {
  const m = /^const WIRED_BIN = (".*");$/m.exec(helperText);
  if (m === null) return undefined;
  try {
    const v = JSON.parse(m[1]!) as unknown;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

export function checkUserLayer(env: NodeJS.ProcessEnv, registry: Registry): UserLayerSection {
  const paths = userPaths(env);
  if (paths === null) {
    return { journal: null, checks: [{ name: "user layer", verdict: "n/a", detail: "HOME is not set — no user layer of Claude Code to check" }] };
  }
  const show = (p: string): string => tildeOf(p, paths.home);
  const j = readUserJournal(paths.journal);
  if (j === null) {
    // Без журнала сверять не с чем, и `~/.claude` тогда не читается вовсе:
    // журнал — единственное свидетельство, что этот слой проводил myc.
    return {
      journal: null,
      checks: [
        {
          name: "user layer",
          verdict: "n/a",
          detail:
            `not wired: no ${show(paths.journal)} (\`myc wire --scope user\` wires Claude Code's user layer for agents in git ` +
            "worktrees; if myc's entries are in ~/.claude/settings.json anyway, it writes the journal again)",
        },
      ],
    };
  }
  const opencode = j.opencode !== undefined ? checkUserOpencode(paths, j, j.opencode, registry, show) : undefined;
  // Журнал одного opencode (`--agents opencode` без Claude Code): в `~/.claude`
  // этот слой ничего не ставил, и сверять там нечего — иначе «хуков нет» было
  // бы ложным расхождением.
  if (j.settings === null) {
    return {
      journal: paths.journal,
      checks: [{ name: "user layer", verdict: "n/a", detail: "Claude Code's user layer is not wired (`myc wire --scope user`); only opencode's is" }],
      ...(opencode !== undefined ? { opencode } : {}),
      writtenAt: j.written_at,
    };
  }
  const settings = readJsonFile(paths.settings);

  const checks: Check[] = [];
  const helpers = j.settings?.helpers ?? [paths.helper, paths.queueHelper];
  const rerun = "`myc wire --scope user`";

  // --- настройки: наши записи хуков и правила ------------------------------
  if (settings.broken) {
    checks.push({ name: "user:settings", verdict: "unknown", detail: `${show(paths.settings)} is not valid JSON — can't see myc's entries in it` });
  } else {
    const value = settings.value ?? {};
    const hooks = recordOf(value["hooks"]);
    const buildEvents = HOOK_SPECS.filter((s) => registry.hasTop(s.command)).map((s) => s.claudeEvent);
    const expected = j.events ?? buildEvents;
    const hasOurs = (event: string, marks: readonly string[]): boolean => listOf(hooks[event]).some((e) => isUserHookEntry(e, marks));
    const missing = expected.filter((ev) => !hasOurs(ev, helpers)).map((ev) => `hooks.${ev}`);
    const queueWired = j.files.some((f) => f.path === paths.queueHelper);
    if (queueWired && !hasOurs("PreToolUse", [paths.queueHelper])) missing.push("hooks.PreToolUse (the queue hook)");
    const where = `${expected.join(", ")}${queueWired ? " + the queue hook on PreToolUse" : ""}`;
    checks.push(
      missing.length === 0
        ? { name: "user:hooks", verdict: "ok", detail: `myc's entries in place: ${where}` }
        : {
            name: "user:hooks",
            verdict: "drift",
            detail:
              `gone from ${show(paths.settings)}: ${missing.join(", ")} — removed after wire (by hand or by another tool), ` +
              `so nothing runs myc there; ${rerun} puts them back`,
            items: missing,
          },
    );

    const allow = listOf(recordOf(value["permissions"])["allow"]);
    const recorded = new Set(j.settings?.permissions ?? []);
    const absent = mycPermissions(registry).filter((r) => !allow.includes(r));
    const gone = absent.filter((r) => recorded.has(r));
    const fresh = absent.filter((r) => !recorded.has(r));
    checks.push(
      absent.length === 0
        ? { name: "user:permissions", verdict: "ok", detail: "every Bash(myc <command>:*) rule of this build is in permissions.allow" }
        : {
            name: "user:permissions",
            verdict: "drift",
            detail:
              [
                gone.length > 0 ? `${gone.length} rules wire added are gone` : "",
                fresh.length > 0 ? `${fresh.length} rules of this build were never added (commands newer than the wire run)` : "",
              ]
                .filter((s) => s.length > 0)
                .join("; ") + ` — Claude Code asks before those myc commands; ${rerun} adds them`,
            items: absent,
          },
    );
  }

  // --- helper'ы и скилл: против того, что записала бы ЭТА сборка -------------
  checks.push(...checkUserFiles(paths, j, registry, env, show));

  // --- строка статуса ---------------------------------------------------------
  checks.push(checkUserStatusLine(paths, j, settings, show));

  // --- MCP ----------------------------------------------------------------------
  checks.push(checkUserMcp(paths, j, show));

  const events = j.events ?? HOOK_SPECS.filter((s) => registry.hasTop(s.command)).map((s) => s.claudeEvent);
  return { journal: paths.journal, checks, ...(opencode !== undefined ? { opencode } : {}), events, writtenAt: j.written_at };
}

/**
 * Слой opencode: плагин против того, что записала бы ЭТА сборка (как helper'ы
 * Claude Code), и `mcp.myc` глобального конфига против журнала. Конфиг только
 * читается — как opencode, в JSONC.
 */
function checkUserOpencode(
  paths: UserPaths,
  j: UserJournal,
  oc: UserOpencodeRecord,
  registry: Registry,
  show: (p: string) => string,
): Check[] {
  const rerun = "`myc wire --scope user --agents opencode`";
  const events = HOOK_SPECS.filter((s) => registry.hasTop(s.command)).map((s) => s.event);
  const at = { ...paths, opencodePlugin: oc.plugin };
  const expected = userGeneratedFiles(at, events, j.hook_output, oc.bin, oc.bin).opencodePlugin;
  const recorded = j.files.find((f) => f.path === oc.plugin);
  const out: Check[] = [];
  if (recorded !== undefined) {
    out.push(ownFileCheck(`user:${show(oc.plugin)}`, oc.plugin, recorded.hash, expected, oc.version.length > 0 ? `myc ${oc.version}` : "an earlier myc", rerun));
  }

  const name = "user:opencode:mcp";
  const current = readOpencodeMcp(oc.config);
  if (current.broken) {
    out.push({ name, verdict: "unknown", detail: `${show(oc.config)} is not valid JSONC — can't see mcp.myc in it` });
  } else if (oc.mcp === null) {
    out.push(
      current.value !== undefined
        ? { name, verdict: "n/a", detail: `a server named myc is in ${show(oc.config)}, not written by wire — not checked` }
        : { name, verdict: "drift", detail: `mcp.myc is not in ${show(oc.config)} (wire could not write it): opencode in git worktrees gets no myc tools; ${rerun}` },
    );
  } else if (current.value === undefined) {
    out.push({
      name,
      verdict: "drift",
      detail: `gone: the mcp.myc wire wrote is not in ${show(oc.config)}${current.exists ? "" : " (the file is gone)"} any more — opencode in git worktrees gets no myc tools; ${rerun}`,
    });
  } else if (!isOpencodeServerOurs(current.value, oc.mcp.command)) {
    out.push({
      name,
      verdict: "drift",
      detail: `changed after wire wrote it: now ${JSON.stringify(current.value)}, wire wrote ${oc.mcp.command.join(" ")}; ${rerun}`,
    });
  } else if (recordOf(current.value)["enabled"] === false) {
    out.push({ name, verdict: "n/a", detail: `myc's server in ${show(oc.config)} is disabled by hand ("enabled": false) — opencode does not start it` });
  } else if (oc.mcp.command[0]!.startsWith("/") && !existsSync(oc.mcp.command[0]!)) {
    out.push({ name, verdict: "drift", detail: `mcp.myc runs ${oc.mcp.command[0]}, which is not there — the server does not start; ${rerun} with a myc that exists` });
  } else {
    out.push({ name, verdict: "ok", detail: `in ${show(oc.config)}: ${oc.mcp.command.join(" ")}` });
  }
  return out;
}

/** Свой файл пользовательского слоя: на месте ли и тот ли, что записала бы эта сборка. */
function ownFileCheck(name: string, path: string, recordedHash: string, expected: string, writtenBy: string, rerun: string): Check {
  const text = fileTextOrNull(path);
  if (text === null) {
    return {
      name,
      verdict: "drift",
      detail: `gone: the journal remembers it, but the file is not on disk — myc does nothing there; ${rerun}`,
    };
  }
  const actual = wireHash(text);
  const want = wireHash(expected);
  if (actual === want) return { name, verdict: "ok", detail: `up to date: matches what this build (myc ${CLI_VERSION}) writes (${actual})` };
  if (actual === recordedHash) {
    return {
      name,
      verdict: "drift",
      detail: `stale: exactly what ${rerun} wrote (${writtenBy}, ${recordedHash}), but this build (myc ${CLI_VERSION}) writes a different one (${want}) — rerun ${rerun}`,
    };
  }
  return {
    name,
    verdict: "drift",
    detail:
      `changed after we wrote it: on disk (${actual}) is neither what wire wrote (${recordedHash}) nor what this build writes ` +
      `(${want}) — ${rerun} restores ours, the current one goes to .myc.bak`,
  };
}

function checkUserFiles(
  paths: UserPaths,
  j: UserJournal,
  registry: Registry,
  env: NodeJS.ProcessEnv,
  show: (p: string) => string,
): Check[] {
  const events = HOOK_SPECS.filter((s) => registry.hasTop(s.command)).map((s) => s.event);
  const helperOnDisk = fileTextOrNull(paths.helper);
  // myc, вшитый при wire: из журнала, у старых журналов — из самого helper'а.
  const bin = j.bin ?? (helperOnDisk !== null ? wiredBinOf(helperOnDisk) : undefined) ?? "myc";
  const gen = userGeneratedFiles(paths, events, j.hook_output, bin);
  const expectedByPath = new Map<string, string>([
    [paths.helper, gen.helper],
    [paths.queueHelper, gen.queueHelper],
    [paths.skill, gen.skill],
  ]);
  const writtenBy = j.version !== undefined ? `myc ${j.version}` : "an earlier myc";
  const out: Check[] = [];
  for (const f of j.files) {
    const expected = expectedByPath.get(f.path);
    if (expected === undefined) continue; // .myc.bak и файлы, которых эта сборка не пишет
    const name = `user:${show(f.path)}`;
    const text = fileTextOrNull(f.path);
    if (text === null) {
      out.push({
        name,
        verdict: "drift",
        detail:
          "gone: the journal remembers it, but the file is not on disk — the hooks that call it exit quietly, so myc " +
          "does nothing there; `myc wire --scope user`",
      });
      continue;
    }
    const actual = wireHash(text);
    const want = wireHash(expected);
    if (actual === want) {
      out.push({ name, verdict: "ok", detail: `up to date: matches what this build (myc ${CLI_VERSION}) writes (${actual})` });
    } else if (actual === f.hash) {
      out.push({
        name,
        verdict: "drift",
        detail:
          `stale: exactly what \`myc wire --scope user\` wrote (${writtenBy}, ${f.hash}), but this build (myc ${CLI_VERSION}) ` +
          `writes a different one (${want}) — rerun \`myc wire --scope user\``,
      });
    } else {
      out.push({
        name,
        verdict: "drift",
        detail:
          `changed after we wrote it: on disk (${actual}) is neither what wire wrote (${f.hash}) nor what this build writes ` +
          `(${want}) — \`myc wire --scope user\` restores ours, the current one goes to .myc.bak`,
      });
    }
  }
  return out;
}

function checkUserStatusLine(
  paths: UserPaths,
  j: UserJournal,
  settings: { readonly value: Record<string, unknown> | null; readonly broken: boolean },
  show: (p: string) => string,
): Check {
  const name = "user:statusLine";
  if (settings.broken) return { name, verdict: "unknown", detail: `${show(paths.settings)} is not valid JSON — can't see the status line` };
  const current = settings.value?.["statusLine"];
  const rec = j.status_line;
  if (rec === undefined) {
    if (isOurStatusLine(current)) {
      return {
        name,
        verdict: "drift",
        detail:
          `myc's line is in ${show(paths.settings)} with no record in ${show(paths.journal)} of the line it replaced — ` +
          "that line gets no input; `myc wire --scope user --status-line` records what is known",
      };
    }
    return { name, verdict: "n/a", detail: "not installed (`myc wire --scope user --status-line` puts myc's line there)" };
  }
  const previous = statusLineCommand(rec.previous) !== null ? `the previous line ${whoseLine(rec.previous)} gets the same input` : "there was no previous line";
  if (current === undefined) {
    return {
      name,
      verdict: "drift",
      detail:
        `gone: myc's line was removed from ${show(paths.settings)} after wire, and the line it replaced gets no input either; ` +
        "`myc wire --scope user --status-line` puts it back, `myc wire --scope user` forgets it",
    };
  }
  if (!isOurStatusLine(current)) {
    return {
      name,
      verdict: "drift",
      detail:
        `no longer myc's: now ${whoseLine(current)} — replaced after wire. \`myc wire --scope user --status-line\` puts ours ` +
        "back and keeps this one as the previous line (it keeps getting the same input); `myc wire --scope user` accepts it and forgets ours",
    };
  }
  // Наша на месте. Её myc должен существовать: иначе строка пуста, и прежняя
  // (orca) не получает ввода — при том что всё «стоит».
  const cmd = statusLineCommand(current) ?? "";
  if (j.bin !== undefined && cmd === ourUserStatusLineCommand({ command: j.bin }) && j.bin.startsWith("/") && !existsSync(j.bin)) {
    return {
      name,
      verdict: "drift",
      detail:
        `myc's line runs ${j.bin}, which is not there — the line is empty and the previous line gets no input; ` +
        "`myc wire --scope user --status-line` with a myc that exists",
    };
  }
  return { name, verdict: "ok", detail: `myc's line (${shortCmd(cmd)}); ${previous}` };
}

function checkUserMcp(paths: UserPaths, j: UserJournal, show: (p: string) => string): Check {
  const name = "user:mcp";
  const m = j.mcp;
  const config = m?.config ?? paths.claudeJson;
  const current = readUserMcp(config);
  if (current.broken) return { name, verdict: "unknown", detail: `${show(config)} is not valid JSON — can't see whether myc is registered` };
  const add = "`myc wire --scope user` (it runs `claude mcp add --scope user myc -- <myc> mcp --profile agent`)";
  if (m === null) {
    if (current.value !== undefined) {
      return { name, verdict: "n/a", detail: `a server named myc is registered in ${show(config)}, not by wire — not checked` };
    }
    return { name, verdict: "drift", detail: `not registered in the user layer (wire could not do it): agents in git worktrees get no myc tools; ${add}` };
  }
  if (current.value === undefined) {
    return { name, verdict: "drift", detail: `gone: the MCP server myc wire registered is not in ${show(config)} any more — agents in git worktrees get no myc tools; ${add}` };
  }
  const command = current.value["command"];
  const args = listOf(current.value["args"]);
  if (command !== m.command || JSON.stringify(args) !== JSON.stringify(m.args)) {
    return {
      name,
      verdict: "drift",
      detail: `changed after wire registered it: now ${[command, ...args].map(String).join(" ")}, wire registered ${[m.command, ...m.args].join(" ")}; ${add}`,
    };
  }
  if (m.command.startsWith("/") && !existsSync(m.command)) {
    return { name, verdict: "drift", detail: `registered, but ${m.command} is not there — the server does not start; ${add}` };
  }
  return { name, verdict: "ok", detail: `registered: ${[m.command, ...m.args].join(" ")}` };
}

// ---------------------------------------------------------------------------
// SQLite (memory-yxzsp11cpv6x): печатается при любом наборе разделов
// ---------------------------------------------------------------------------

export interface SqliteSection {
  readonly checks: readonly Check[];
}

/**
 * Какая SQLite действует и откуда она. Раздел не выбирается флагом: от него
 * зависят все остальные — на SQLite ниже минимума запись в базу невозможна
 * (до 3.44.0 не пишется FTS5 из триггера) или небезопасна для очереди, и
 * GitHub issue #1 начался ровно с того, что `doctor --schema` был зелёным,
 * а `remember` падал. Ниже минимума — drift, ниже рекомендованной — unknown
 * (безопасность очереди на ней не проверена, memory-e82awcx1ms0b).
 *
 * Путей открытия несколько, библиотека одна: её выбирает первое открытие в
 * процессе одной процедурой (ensureSqliteLibrary), что стережёт
 * store.parity.test.ts. Отдельно запущенные MCP-сервер и `myc viz` выбирают
 * так же — если их окружение не задаёт другую MYC_SQLITE.
 */
export function checkSqlite(): SqliteSection {
  let lib: SqliteLibraryState;
  try {
    lib = selectSqliteLibrary();
  } catch (e) {
    const hint = e instanceof SqliteConfigError ? ` — fix: ${e.hint}` : "";
    return {
      checks: [{ name: "library", verdict: "drift", detail: `${e instanceof Error ? e.message : String(e)}${hint}` }],
    };
  }
  const verdict: Verdict = lib.support === "ok" ? "ok" : lib.support === "old" ? "unknown" : "drift";
  const what = `SQLite ${lib.version} — ${sqliteSourceLabel(lib)}`;
  const checks: Check[] = [
    {
      name: "library",
      verdict,
      detail: lib.support === "ok" ? what : `${lib.problem} — fix: ${lib.hint}`,
      items: [...(lib.locked !== null ? [lib.locked] : []), ...lib.skipped.map((s) => `passed over: ${s}`)],
    },
    {
      name: "open paths",
      verdict,
      detail: `cli (show/ready/close/create), cli+vec0 (recall, drain), engine, mcp, web — each chooses the library before its first connection, the same way: ${what}`,
    },
  ];
  if (lib.support !== "unsupported") {
    try {
      const vec = ensureSqliteRuntime().vec;
      checks.push(
        vec.loaded
          ? { name: "vec0", verdict: "ok", detail: `${vec.version} — ${vec.path}` }
          : { name: "vec0", verdict: "unknown", detail: `not loaded — recall falls back to BM25: ${vec.reason}` },
      );
    } catch (e) {
      checks.push({ name: "vec0", verdict: "drift", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  return { checks };
}

// ---------------------------------------------------------------------------
// Сборка отчёта
// ---------------------------------------------------------------------------

export interface DoctorData {
  readonly db: string;
  readonly sections: readonly string[];
  readonly sqlite?: SqliteSection;
  readonly schema?: SchemaSection;
  readonly recount?: RecountSection;
  readonly hooks?: HooksSection;
  readonly background?: BackgroundSection;
  readonly ok: boolean;
  readonly unknown: number;
  readonly report?: string;
}

const MARK: Record<Verdict, string> = {
  ok: "ok      ",
  drift: "DRIFT   ",
  unknown: "unknown ",
  "n/a": "n/a     ",
};

function sectionChecks(data: DoctorData, name: string): readonly Check[] {
  if (name === "schema") return data.schema?.checks ?? [];
  if (name === "recount") return data.recount?.checks ?? [];
  if (name === "background") return data.background?.checks ?? [];
  return data.hooks?.checks ?? [];
}

const TITLE: Record<string, string> = {
  schema: "schema",
  recount: "counters",
  hooks: "hooks",
  background: "background",
};

/**
 * Один рендер на два выхода: человеческий вывод успеха и текст отказа, когда
 * что-то разошлось. Два рендера разъехались бы, и «что именно сломано» на
 * ненулевом коде выхода печаталось бы иначе, чем на нулевом.
 */
export function renderReport(data: DoctorData, verbose: boolean): string[] {
  const lines: string[] = [`database ${data.db}`];
  for (const name of data.sqlite !== undefined ? ["sqlite", ...data.sections] : data.sections) {
    const checks = name === "sqlite" ? data.sqlite!.checks : sectionChecks(data, name);
    const agent = name === "hooks" ? data.hooks?.agent : undefined;
    lines.push(agent === undefined ? TITLE[name] ?? name : `hooks (${agent})`);
    for (const c of checks) {
      lines.push(`  ${MARK[c.verdict]} ${c.name}: ${c.detail}`);
      if (!verbose) continue;
      for (const item of c.items ?? []) lines.push(`             ${item}`);
    }
  }
  if (data.report !== undefined) lines.push(`JSON report saved to ${data.report}`);
  return lines;
}

function saveReport(
  ctx: CommandContext,
  data: DoctorData,
  makeLine: (saved: DoctorData) => string,
): DoctorData {
  const suffix = data.hooks?.agent === undefined ? "" : `-${data.hooks.agent}`;
  const path = join(dirname(data.db), `doctor-hooks${suffix}.json`);
  if (canonicalPath(path) === canonicalPath(data.db)) {
    ctx.warn("doctor.report_write", `could not save the JSON report: ${path} is the database path`);
    return data;
  }
  const tmp = `${path}.${randomUUID()}.tmp`;
  const saved = { ...data, report: path };
  try {
    writeFileSync(tmp, makeLine(saved), { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
    return saved;
  } catch {
    ctx.warn("doctor.report_write", `could not save the JSON report to ${path}`);
    return data;
  } finally {
    try { rmSync(tmp, { force: true }); } catch { /* The output envelope remains available. */ }
  }
}

function doctorFailure(
  ctx: CommandContext,
  result: CommandFailure,
  data: DoctorData,
  verbose: boolean,
): CommandFailure {
  const msg = (report: DoctorData) => [result.msg, ...renderReport(report, verbose)].join("\n");
  const report = ctx.flags["hooks"] === true ? saveReport(ctx, data, (saved) =>
    envelopeLine(errorEnvelope("doctor", {
      code: result.code, msg: msg(saved), exit: result.exit, hint: result.hint,
    }, ctx.diagnostics, saved))
  ) : data;
  return { ...result, msg: msg(report), data: report };
}

function warnChecks(ctx: CommandContext, checks: readonly Check[]): void {
  for (const c of checks) {
    if (c.verdict === "drift") ctx.warn("doctor.drift", `${c.name}: ${c.detail}`);
    else if (c.verdict === "unknown") ctx.warn("doctor.unknown", `${c.name}: ${c.detail}`);
  }
}

function verdictOf(checks: readonly Check[]): { drift: number; unknown: number } {
  let drift = 0;
  let unknown = 0;
  for (const c of checks) {
    if (c.verdict === "drift") drift++;
    else if (c.verdict === "unknown") unknown++;
  }
  return { drift, unknown };
}

function dbPathOf(ctx: CommandContext): { path: string } | CommandFailure {
  const explicit = ctx.globals.db;
  if (explicit !== undefined) return { path: resolve(explicit) };
  const found = findWorkspaceDb(ctx.globals.directory ?? process.cwd());
  if ("dbPath" in found) return { path: found.dbPath };
  return failure(
    "ws.not_initialized",
    `workspace not initialized: looked in ${found.searched.join(", ")}`,
    ExitCode.NOWS,
    "myc init",
  );
}

/**
 * `env` — откуда брать пользовательский слой (HOME, CLAUDE_CONFIG_DIR,
 * MYC_HOME): тесты подменяют его, чтобы сверка никогда не читала настоящий
 * `~/.claude`.
 */
export function createDoctorCommand(
  registry: Registry,
  overrides: { readonly env?: NodeJS.ProcessEnv; readonly inspectCodex?: typeof inspectCodexHooks } = {},
): Command {
  const env = overrides.env ?? process.env;
  return {
    name: "doctor",
    summary: "check what the database claims against what can be recounted",
    flags: [
      { name: "schema", description: "schema version and object-level diff against this binary" },
      { name: "recount", description: "materialised counters against a recount from the graph" },
      {
        name: "hooks",
        description:
          "when each hook last fired, which events are not installed, and the user layer myc wire --scope user put in ~/.claude (and ~/.config/opencode)",
      },
      { name: "agent", value: "string", description: `with --hooks, check one agent: ${HARNESSES.join(" | ")}` },
      {
        name: "background",
        description: "whether the background after commands keeps up: anchor sweeps and code-index refreshes against local writes",
      },
      { name: "verbose", description: "list every diverging object, node and row, not just counts" },
    ],
    help:
      "Exit 0 only when every checked item converges. A section that could not be checked is " +
      "reported as 'unknown' and never as 'ok' — a diagnostic that prints ok where it looked at " +
      "nothing is worse than silence.\n\n" +
      "The database is opened WITHOUT running migrations, on purpose: a database written by a " +
      "newer myc refuses to open on the normal path with `precond.schema`, and that failure is " +
      "exactly what sends people here.\n\n" +
      "--recount only compares. `parent_closure` and the edge rows are compared by running the real " +
      "rebuild and the real reprojection inside " +
      "a transaction that is always rolled back, so the file is left byte-for-byte unchanged " +
      "and the check cannot drift from the repair it mirrors. Edge rows diverging from their " +
      "OR-Set are repaired by `myc import`; twins (same content or same external ref), merge " +
      "cycles and a node with two live parents are reported and never repaired — the merge " +
      "resolved what it could and a human decides the rest.\n\n" +
      "--hooks answers two questions. Did it fire: the counter is written only by a caller that " +
      "declared itself through MYC_HOOK, so 'session-start fired N times' means sessions, not " +
      "hand-typed `myc prime` calls. Is it the current hook: every file myc generates in full is " +
      "hashed against what this build would generate, so a helper installed by an older version " +
      "is reported as stale by name instead of silently doing nothing. The user layer (`myc wire " +
      "--scope user`) is checked by ~/.myc/wire-user.json against ~/.claude: myc's hook entries and " +
      "rules still there, its helpers what this build writes, its status line not replaced by " +
      "another tool, its MCP server still registered (~/.claude.json is only read); with opencode " +
      "wired (--agents opencode), its plugin is what this build writes and mcp.myc is still in " +
      "opencode's global config (read as JSONC, never written).\n\n" +
      "--hooks --agent checks one agent's installation and recorded executions. For Codex, " +
      "it also queries the app-server hook inventory for load and trust status. Other hosts " +
      "are not started and their trust status is unknown. A failed --hooks check saves the " +
      "JSON report beside the database as doctor-hooks[-AGENT].json. The same report is in " +
      "the data field of --json and --ndjson.\n\n" +
      "--background compares the marks the background leaves after commands (anchor_swept_at, " +
      "code_indexed_at) with local writes in the oplog. Age alone is not evidence — an idle " +
      "workspace has old marks by right; drift is a mark more than two periods overdue while " +
      "local writes kept coming for a whole period after that: commands ran, the background " +
      "after them did not.",
    handler: async (ctx: CommandContext): Promise<CommandResult> => {
      const want = {
        schema: ctx.flags["schema"] === true,
        recount: ctx.flags["recount"] === true,
        hooks: ctx.flags["hooks"] === true,
        background: ctx.flags["background"] === true,
      };
      const selectedAgent = ctx.flags["agent"];
      const agent = HARNESSES.find((name) => name === selectedAgent);
      if (selectedAgent !== undefined && (!want.hooks || agent === undefined)) {
        return failure("usage.invalid", !want.hooks ? "--agent requires --hooks" :
          `unknown agent "${selectedAgent}"; choose ${HARNESSES.join(", ")}`, ExitCode.USAGE);
      }
      const all = !want.schema && !want.recount && !want.hooks && !want.background;
      const sections = (["schema", "recount", "hooks", "background"] as const).filter((s) => all || want[s]);
      const verbose = ctx.flags["verbose"] === true || !all;

      const located = dbPathOf(ctx);
      if ("ok" in located) return located;
      const dbPath = located.path;
      if (!existsSync(dbPath)) {
        return failure("ws.not_initialized", `no database: ${dbPath}`, ExitCode.NOWS, "myc init");
      }
      // Каталог базы — сторона ВОРКСПЕЙСА: там счётчик хуков и всё прочее,
      // что базе принадлежит. Каталог cwd — сторона РАБОЧЕГО ДЕРЕВА: там
      // конфиги харнесса и журнал их установки. Из git worktree это разные
      // каталоги, и `--hooks` спрашивает у каждого своё (см. checkHooks).
      const mycDir = dirname(dbPath);
      const cwd = resolve(ctx.globals.directory ?? process.cwd());
      const treeMycDir = join(cwd, ".myc");

      // SQLite — до базы: на неподдерживаемой открытие откажет, и отказ обязан
      // нести этот раздел с лекарством, а не голое «cannot open».
      const sqlite = checkSqlite();
      const hooks = !sections.includes("hooks") ? undefined : agent === undefined
        ? checkHooks(mycDir, treeMycDir, registry, env)
        : await checkAgentHooks(agent, cwd, dbPath, registry, env, overrides.inspectCodex ?? inspectCodexHooks);

      let driver: CliDriver | undefined;
      const needsDb = sections.includes("schema") || sections.includes("recount") || sections.includes("background");
      if (needsDb) {
        try {
          driver = openDriver(dbPath, undefined, { extensions: true });
        } catch (e) {
          const refused = sqliteFailure(e) ?? failure(
            "db.open",
            `cannot open the database: ${e instanceof Error ? e.message : String(e)}`,
            ExitCode.ERR,
          );
          const checks = [...sqlite.checks, ...(hooks?.checks ?? [])];
          warnChecks(ctx, checks);
          return doctorFailure(ctx, refused, {
            db: dbPath, sections: hooks === undefined ? [] : ["hooks"], sqlite, hooks,
            ok: false, unknown: verdictOf(checks).unknown,
          }, verbose);
        }
      }

      try {
        const schema = sections.includes("schema") ? await checkSchema(driver!) : undefined;
        const recount = sections.includes("recount") ? checkRecount(driver!) : undefined;
        const background = sections.includes("background")
          ? checkBackground(driver!.database, { env, now: Date.now() })
          : undefined;

        const checks = [
          ...sqlite.checks,
          ...(schema?.checks ?? []),
          ...(recount?.checks ?? []),
          ...(hooks?.checks ?? []),
          ...(background?.checks ?? []),
        ];
        const { drift, unknown } = verdictOf(checks);

        warnChecks(ctx, checks);

        const data: DoctorData = {
          db: dbPath,
          sections: [...sections],
          sqlite,
          ...(schema !== undefined ? { schema } : {}),
          ...(recount !== undefined ? { recount } : {}),
          ...(hooks !== undefined ? { hooks } : {}),
          ...(background !== undefined ? { background } : {}),
          ok: drift === 0,
          unknown,
        };

        if (drift > 0) return doctorFailure(
          ctx, failure("precond.drift", `drift: ${drift}`, ExitCode.PRECOND), data, verbose,
        );
        const meta = { drift, unknown };
        const report = want.hooks && ctx.globals.strict && ctx.diagnostics.size > 0
          ? saveReport(ctx, data, (saved) => envelopeLine(okEnvelope("doctor", saved, meta, ctx.diagnostics)))
          : data;
        return { ok: true, data: report, meta };
      } finally {
        driver?.close();
      }
    },
    // Строкой, а не Iterable: чанки отдаются в поток как есть, без разделителя,
    // и список строк слился бы в одну (проверено первым живым прогоном).
    renderHuman: (raw, ctx) => {
      const data = raw as DoctorData;
      const verbose = ctx.flags["verbose"] === true || data.sections.length < 4;
      return `${renderReport(data, verbose).join("\n")}\n`;
    },
  };
}
