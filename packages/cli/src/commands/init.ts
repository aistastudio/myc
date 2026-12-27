/**
 * `myc init` — создать воркспейс одной командой (§3.1, §11).
 *
 * Ноль вопросов по умолчанию и ноль обращений в сеть: онбординг ломается на
 * первом же вопросе и на первом же таймауте. Автодетект (git-корень, slug,
 * graft) только показывает найденное — ничего не спрашивает и не качает.
 * Модель эмбеддингов — отдельная команда `myc models fetch` (§11.1: "модель
 * докачается при следующем запуске"); её отсутствие не мешает работать с
 * задачами, но это деградация ретривала и обязана быть громкой (warn),
 * не молчаливой.
 *
 * Повторный `init` на готовом воркспейсе — не ошибка (§11.3): печатает
 * состояние и выходит 0, ничего не трогая.
 *
 * ЛИЧНОСТЬ ВОРКСПЕЙСА НЕСЁТ КОНФИГ, А НЕ БАЗА (memory-hnh8r8304s27). `slug`
 * из `.myc/workspace.toml` попадает в id каждого узла и в `scope` каждого
 * запроса, а сам файл коммитится — это общая личность, одна на всех
 * участников. База `myc.db` в `.gitignore` и у каждого своя. Клон приезжает
 * с конфигом, но без базы, и «воркспейс существует?» по базе давало ответ
 * «нет»: `init` переписывал общий конфиг слагом из ИМЕНИ КАТАЛОГА, узлы
 * приезжали со старым scope и становились невидимыми ниоткуда — молча.
 * Поэтому существование определяется по ЛЮБОМУ из двух признаков, а `init`
 * создаёт только НЕДОСТАЮЩЕЕ: есть конфиг без базы — поднимаем базу под
 * приехавший слаг («усыновление», `adopted`), есть база без конфига —
 * восстанавливаем конфиг из `meta.slug`.
 *
 * Смена слага — отдельное явное действие (`--slug`), и оно громкое: старые
 * узлы остаются со старым scope, то есть перестают быть видимыми, и
 * пользователь обязан узнать об этом до, а не после.
 *
 * `--force` пересоздаёт ЛОКАЛЬНОЕ состояние (база, кеш проекций, кеши
 * детекта), но не трогает то, что лежит в git — `workspace.toml` и оплог
 * `.myc/graph/`. Стирать их значило бы теми же руками обнулить знание у
 * всех участников: у второго это одна команда, у остальных — его `git push`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import {
  appliedSchemaVersion,
  databaseMeta,
  ensureSiteId,
  ensureSqliteLibrary,
  migrate,
  migrations,
  mintSiteId,
  Q,
} from "@myc/store-sqlite";
import {
  DEFAULT_CODE_INTEL_MODE,
  probeGraftPresence,
  readCodeIntelConfig,
  realSelectEnv,
  selectCodeIntel,
  type CodeIntelSelection,
} from "@myc/code-intel";
import { ExitCode } from "../exit.ts";
import { CLI_VERSION } from "../index.ts";
import { DEFAULT_MODEL_ID, isModelPresent } from "@myc/embed";
import { maybeSpawnUpdateCheck, updateCheckMode, updateNoticeFor } from "../update-check.ts";
import type { Command, CommandContext, CommandFailure, CommandResult } from "../registry.ts";
import {
  createPersonalWorkspace,
  flagBool,
  PERSONAL_SLUG,
  gitActor,
  META_ACTOR,
  personalHome,
  personalWipePlan,
  personalWorkspaceStatus,
  sqliteGate,
  wipePersonalWorkspace,
  type PersonalWipePlan,
} from "./store.ts";
// Из wsfind.ts напрямую: init и так тянет store.ts, но связь worktree →
// основное дерево живёт там же, где её читает поиск воркспейса, и второй
// реализации у неё быть не должно.
import { findWorktreeLink, type WorktreeLink } from "./wsfind.ts";
import { ensureMycGitignore } from "../myc-gitignore.ts";
import { applyWizardPlan, maybeRunWizard, type WizardApplied, type WizardPlan } from "./init-wizard.ts";
import { INIT_SETUP_FLAGS, inspectSetup, renderSetup, setupFromFlags } from "./init-setup.ts";

// bun:sqlite Database напрямую, без vec0-рантайма CliDriver (store.ts) и без
// GraphStore: init только создаёт файл, накатывает миграции и пишет пару
// строк метаданных — доставать полный движок ради этого незачем.
const PRAGMAS = [
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = NORMAL",
  "PRAGMA foreign_keys = ON",
] as const;

function slugify(name: string): string {
  let s = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (s.length === 0 || !/^[a-z]/.test(s)) s = `w${s}`;
  s = s.slice(0, 8);
  while (s.length < 2) s += "0";
  return s;
}

function detectGitRoot(dir: string): string | undefined {
  try {
    const proc = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (!proc.success) return undefined;
    const root = proc.stdout.toString().trim();
    return root.length > 0 ? root : undefined;
  } catch {
    return undefined; // git не установлен — не блокирует init
  }
}

/**
 * «graft рядом есть» для строки отчёта. С S52 это обёртка над единым
 * детектом из `@myc/code-intel`: раньше здесь и в бутстрапе жили две почти
 * одинаковые функции, расходившиеся признаком индекса (`graft/` против
 * `graft/INDEX.md`). Признак сохранён дословно — каталога достаточно, —
 * потому что вопрос тут другой: «есть ли что показать пользователю», а не
 * «какой реализацией myc считает символы». На второй отвечает
 * `selectCodeIntel`, и по умолчанию ответ — builtin, даже если graft найден.
 */
function detectGraft(dir: string): boolean {
  const probe = probeGraftPresence(dir, realSelectEnv);
  return probe.indexDir || probe.bin !== null;
}

/** Выбранная реализация код-интеллекта — то, что `init` обязан напечатать. */
function codeIntelOf(dir: string): CodeIntelSelection {
  return selectCodeIntel(dir, realSelectEnv, readCodeIntelConfig(dir));
}

function ciData(s: CodeIntelSelection): InitData["code_intel"] {
  return { mode: s.mode, id: s.id, state: s.state, reason: s.reason, degraded: s.degraded };
}

/**
 * Каждый код деградации выбора уходит в `meta.degraded[]` отдельной строкой
 * (И2, §6.3). Особый случай — `code_intel=graft` без graft: это ошибка
 * конфигурации, и молчаливого отката к builtin здесь нет ни в `select`, ни
 * в выводе; пользователь просил конкретную реализацию и обязан узнать, что
 * её нет, а не получить другую под тем же именем.
 */
function warnCodeIntel(ctx: CommandContext, s: CodeIntelSelection): void {
  for (const code of s.degraded) ctx.warn(code, s.reason);
}

interface ExistingWorkspace {
  schemaVersion: number | undefined;
  nodeCount: number | undefined;
  slug: string | undefined;
}

function readExistingWorkspace(dir: string): ExistingWorkspace {
  const dbPath = join(dir, ".myc", "myc.db");
  let schemaVersion: number | undefined;
  let nodeCount: number | undefined;
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      schemaVersion =
        appliedSchemaVersion(db) ?? undefined;
      nodeCount =
        (db.query("SELECT count(*) AS n FROM nodes").get() as { n: number } | null)?.n ??
        undefined;
    } finally {
      db.close();
    }
  } catch {
    // битая база — просто не даём цифр, не роняем идемпотентный путь
  }
  let slug: string | undefined;
  try {
    const tomlPath = join(dir, ".myc", "workspace.toml");
    if (existsSync(tomlPath)) {
      const m = /^slug\s*=\s*"([a-z][a-z0-9]{1,7})"/m.exec(readFileSync(tomlPath, "utf8"));
      slug = m?.[1];
    }
  } catch {
    // как выше — не критично для идемпотентного ответа
  }
  return { schemaVersion, nodeCount, slug };
}

/** Слаг из коммитнутого `.myc/workspace.toml` — общая личность воркспейса. */
function readConfigSlug(mycDir: string): string | undefined {
  const path = join(mycDir, "workspace.toml");
  if (!existsSync(path)) return undefined;
  try {
    return /^slug\s*=\s*"([a-z][a-z0-9]{1,7})"/m.exec(readFileSync(path, "utf8"))?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Запасной источник слага: `myc_meta.slug` в базе. Нужен ровно в одном
 * случае — конфиг потеряли, а база жива: восстановить общий файл из имени
 * каталога значило бы повторить ту же подмену личности, только с другой
 * стороны.
 */
function readDbSlug(dbPath: string): string | undefined {
  if (!existsSync(dbPath)) return undefined;
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db.query("SELECT value FROM myc_meta WHERE key = 'slug'").get() as
        | { value: string }
        | null;
      const v = row?.value;
      return typeof v === "string" && /^[a-z][a-z0-9]{1,7}$/.test(v) ? v : undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

function workspaceTomlContent(slug: string): string {
  // `code_intel` пишется явно и коммитится (S52 §12.1): умолчание builtin
  // существует ради воспроизводимости, а невидимое умолчание её не даёт —
  // в конфиге должно быть написано, что тут выбрано, чтобы у соседа
  // работало так же.
  return (
    `# myc workspace config — commit this file (per-machine settings go in local.toml)\n` +
    `slug = "${slug}"\n` +
    `# code intel: builtin (default) | auto | graft | off\n` +
    `code_intel = "${DEFAULT_CODE_INTEL_MODE}"\n`
  );
}

/**
 * Смена слага правит ОДНУ строку, а не переписывает файл: рядом со `slug`
 * в конфиге живут веса ready (S21), бюджет бутстрапа и `code_intel` — общие
 * настройки, которых пользователь не просил трогать.
 */
function writeSlugInToml(mycDir: string, slug: string): void {
  const path = join(mycDir, "workspace.toml");
  if (!existsSync(path)) {
    writeFileSync(path, workspaceTomlContent(slug), "utf8");
    return;
  }
  const existing = readFileSync(path, "utf8");
  const line = `slug = "${slug}"`;
  const next = /^slug\s*=\s*"[^"]*"/m.test(existing)
    ? existing.replace(/^slug\s*=\s*"[^"]*"/m, line)
    : `${existing}${existing.endsWith("\n") ? "" : "\n"}${line}\n`;
  if (next !== existing) writeFileSync(path, next, "utf8");
}

/**
 * Что `--force` имеет право стереть: только локальное состояние машины.
 * `workspace.toml` и `.myc/graph/` лежат в git и принадлежат не этой машине,
 * а всем участникам сразу; стереть их здесь — тот же обвал знания, что и
 * молчаливая перезапись слага, только через `git push` соседа.
 * `.gitignore` и `config.json` тоже коммитятся и переживают `--force`.
 */
const FORCE_KEEP = new Set(["graph", "workspace.toml", "config.json", ".gitignore"]);

function wipeLocalState(mycDir: string): void {
  for (const entry of readdirSync(mycDir)) {
    if (FORCE_KEEP.has(entry)) continue;
    rmSync(join(mycDir, entry), { recursive: true, force: true });
  }
}

/**
 * Создать файл базы под данный слаг: миграции, `site_id`, `slug`. `site_id`
 * у каждой машины свой, даже когда слаг общий: он делит оплог на файлы по
 * сайтам, и совпадение означало бы запись двух участников в один файл.
 *
 * ГОТОВАЯ БАЗА — ОДИН САМОДОСТАТОЧНЫЙ ФАЙЛ (memory-5enn2vd1t6mx). `db.close()`
 * в bun:sqlite чекпойнта не делает, и без явного `checkpointWal` `myc init`
 * оставлял `myc.db` размером в одну страницу, а всю базу — в `myc.db-wal`.
 * Пока базу открывают вместе со спутниками, это безразлично; но всякий, кто
 * берёт один `myc.db` — кеш раннера CI, `cp`, выгрузка артефакта, — получал
 * обрезок, то есть ровно «database disk image is malformed», с которого
 * начался этот баг.
 *
 * Чего здесь СОЗНАТЕЛЬНО НЕТ: сборки во временном файле с переездом на место
 * переименованием. Окно «файл уже есть, схемы ещё нет» существует по
 * построению (соседа открывают, пока он создаётся), но воспроизвести порчу
 * в нём не удалось — 463 858 попыток открыть базу соседа во время её
 * создания, 0 порванных, — а лечение оказалось хуже: с переездом краснели
 * три прежде зелёных межпроцессных теста (move.multiprocess ×2,
 * digest-cache.multiprocess), где readonly-читатель после SIGKILL писателя
 * переставал видеть его записи. Измерения — в memory-rtcyjfybxvbq.
 */
async function createWorkspaceDb(
  dbPath: string,
  slug: string,
  workDir: string,
): Promise<{ siteId: string; schemaVersion: number; actor: string }> {
  // Та же SQLite, что у всех путей открытия, и выбрана до первого соединения.
  ensureSqliteLibrary();
  const db = new Database(dbPath, { create: true });
  try {
    for (const pragma of PRAGMAS) db.exec(pragma);
    await migrate(db, { migrations, writable: true });
    const schemaVersion = migrations.reduce((m, mig) => Math.max(m, mig.version), 0);
    // Минт первого site_id идёт тем же путём, что и все прочие открытия
    // (S65): вместе с идентификатором записывается физический экземпляр, к
    // которому он привязан. Без этой записи копия, снятая с только что
    // созданного воркспейса, была бы неотличима от оригинала — усыновление
    // (origin "adopted") сработало бы для обеих.
    const { siteId } = ensureSiteId({
      meta: databaseMeta(db),
      dbPath,
      mint: () => mintSiteId(slug),
    });
    db.prepare(Q.meta_set.sql).run("slug", slug);
    // ЛИЧНОСТЬ ЗАПИСЫВАЕТСЯ ПРИ СОЗДАНИИ, И ИМЕННО ИЗ GIT.
    //
    // `$USER` — это логин операционной системы; им подписывать работу в
    // общем воркспейсе нечестно, и на сервере он ни с чем не совпадёт.
    // Человек уже назвал себя git'у, той же подписью стоит в `git log`, и
    // участники узнают друг друга по ней.
    //
    // Пишется ОДИН раз, здесь: дальше личность читается из этой строки, и
    // git на горячем пути не запускается ни разу (бюджет И1). У воркспейса
    // прежних версий строки нет — там умолчание остаётся прежним, `$USER`,
    // потому что сменить личность молча в базе с накопленной историей
    // значит осиротить каждую аренду и каждое назначение.
    const actor = gitActor(workDir) ?? process.env.USER ?? "agent";
    db.prepare(Q.meta_set.sql).run(META_ACTOR, actor);
    checkpointWal(db);
    return { siteId, schemaVersion, actor };
  } finally {
    db.close();
  }
}

/**
 * Слить WAL в основной файл, чтобы один файл базы был самодостаточен.
 *
 * Замер: записали 3000 строк и закрыли соединение — в самом файле 2983,
 * хвост остался только в `-wal`; на схеме myc это 4 КиБ основного файла
 * против 615 КиБ журнала.
 */
function checkpointWal(db: Database): void {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}

/**
 * Поднять базу под УЖЕ СУЩЕСТВУЮЩУЮ личность воркспейса — то, чего не хватает
 * клону: `.myc/workspace.toml` приехал из git, `myc.db` в `.gitignore` и его
 * нет. Ничего, кроме базы и недостающих строк `.gitignore`, не создаётся:
 * слаг берётся из конфига, а не выдумывается, и конфиг не переписывается.
 *
 * Возвращает `undefined`, когда усыновлять нечего или некого: база уже есть
 * (звать повторно безопасно) либо конфига нет — тогда личность пришлось бы
 * выдумать, а это ровно та подмена, из-за которой знание становилось
 * невидимым. В этом случае решение остаётся за человеком: `myc init`.
 */
export async function adoptWorkspaceDb(
  mycDir: string,
): Promise<{ dbPath: string; slug: string; siteId: string; schemaVersion: number } | undefined> {
  const dbPath = join(mycDir, "myc.db");
  if (existsSync(dbPath)) return undefined;
  const slug = readConfigSlug(mycDir);
  if (slug === undefined) return undefined;

  ensureMycGitignore(mycDir);
  try {
    const { siteId, schemaVersion } = await createWorkspaceDb(dbPath, slug, mycDir);
    return { dbPath, slug, siteId, schemaVersion };
  } catch (error) {
    // Недосозданная база хуже отсутствующей: следующий запуск примет её за
    // готовый воркспейс и молча промахнётся мимо миграций.
    rmSync(dbPath, { force: true });
    throw error;
  }
}

/**
 * S41: `myc init` (проектный) НЕ создаёт ~/.myc молча — он только сообщает
 * его состояние (dешёвый stat + опциональное readonly-чтение счётчиков, та
 * же цена, что и у readExistingWorkspace для проектной базы). Создать личный
 * ярус можно только явно — `myc init --global`.
 */
interface PersonalSummary {
  dir: string;
  exists: boolean;
  schemaVersion?: number;
  nodeCount?: number;
}

function readPersonalSummary(home: string): PersonalSummary {
  const status = personalWorkspaceStatus(home);
  if (!status.exists) return { dir: status.dir, exists: false };
  let schemaVersion: number | undefined;
  let nodeCount: number | undefined;
  try {
    const db = new Database(status.dbPath, { readonly: true });
    try {
      schemaVersion =
        appliedSchemaVersion(db) ?? undefined;
      nodeCount =
        (db.query("SELECT count(*) AS n FROM nodes").get() as { n: number } | null)?.n ??
        undefined;
    } finally {
      db.close();
    }
  } catch {
    // как у readExistingWorkspace — не критично для идемпотентного ответа
  }
  return { dir: status.dir, exists: true, schemaVersion, nodeCount };
}

function personalLine(p: PersonalSummary): string {
  if (!p.exists) {
    return `  · personal ~/.myc      not created — create it: myc init --global`;
  }
  const n = p.nodeCount !== undefined ? countNodes(p.nodeCount) : "? nodes";
  return `  ✓ personal ~/.myc      schema v${p.schemaVersion ?? "?"}, ${n}`;
}

interface InitData {
  dir: string;
  slug: string;
  git: { root: string | undefined; isGit: boolean };
  graft: boolean;
  /** Какой реализацией myc считает символы и почему (S52 §6.2). */
  code_intel: {
    mode: string;
    id: string | null;
    state: string;
    reason: string;
    degraded: readonly string[];
  };
  idempotent: boolean;
  /** Что сделал мастер после создания (только при запуске мастера). */
  wizard?: Omit<WizardApplied, "warnings">;
  embeddings_ready?: boolean;
  /**
   * Конфиг приехал из git, базы не было — `init` поднял только её. Не
   * `idempotent` (что-то создали) и не «создан с нуля» (личность не наша).
   */
  adopted: boolean;
  /** Слаг сменили явным `--slug`: старые узлы уходят из видимости. */
  slug_changed?: { from: string; to: string; nodes: number | undefined };
  db: { path: string; schemaVersion: number | undefined; nodeCount?: number };
  personal: PersonalSummary;
  siteId?: string;
  /**
   * Чьим именем этот воркспейс подписывает работу. Печатается, а не
   * прячется в myc_meta: на сервере оно обязано совпасть с subject токена,
   * иначе приватное знание не увидит даже автор (memory-a5y13v8aj6k9), — а
   * узнать это лучше при создании, чем потом по пустой выдаче.
   */
  actor?: string;
  /** Звали из git worktree: цель — основное дерево, а не текущий каталог. */
  worktree?: { dir: string; main: string };
  next: string;
  took_ms: number;
}

/**
 * Одна строка про код-интеллект. Печатается всегда, в том числе на
 * идемпотентном повторе: «какая реализация выбрана» — первое, что перестают
 * понимать, когда реализаций две, а умолчание не то, что стоит в PATH.
 */
function codeIntelLine(c: InitData["code_intel"]): string {
  // `!` вместо `·` — единственный маркер, который в этом выводе значит «тут
  // не всё в порядке» (так же помечена строка «не git-репозиторий»).
  const mark = c.state === "ok" ? "·" : "!";
  return `  ${mark} code intel           ${c.reason}`;
}

/**
 * Блок про worktree в выводе — печатается ВСЕГДА, когда звали оттуда. Это не
 * украшение: init создал (или нашёл) воркспейс не в том каталоге, где стоит
 * человек, и умолчать об этом значило бы оставить его гадать, почему `.myc`
 * не появился под ногами.
 */
function worktreeData(link: WorktreeLink | undefined): { worktree?: { dir: string; main: string } } {
  return link === undefined ? {} : { worktree: { dir: link.worktreeDir, main: link.mainRoot } };
}

function worktreeLine(w: NonNullable<InitData["worktree"]>, idempotent: boolean): string {
  const what = idempotent ? "the workspace already exists" : "the workspace was created";
  return (
    `  ! git worktree         ${w.dir} is a branch, not a project: ${what} in the main tree ` +
    `${w.main}. One workspace per repository: a second one would split the queue and memory, ` +
    `and claim would stop meaning anything`
  );
}

/**
 * Строка «сеть» в выводе init. Раньше здесь стояло безусловное «сеть не
 * использовалась» — и это перестало бы быть правдой ровно в тот момент, когда
 * появилась проверка обновлений: при MYC_UPDATE_CHECK=1 init поднимает
 * отсоединённый процесс, который в сеть идёт. Утверждение, которое врёт в
 * одном из режимов, хуже отсутствующего (И2), поэтому оно теперь ЧИТАЕТ режим.
 */
function networkClaim(env: NodeJS.ProcessEnv = process.env): string {
  return updateCheckMode(env) === "auto"
    ? "this command made no network calls (the update check runs in a separate process)"
    : "no network used";
}

/** Строки мастера: что записал и что дальше. Мастер не запускался — тишина. */
function wizardLines(w: InitData["wizard"]): string[] {
  if (w === undefined) return [];
  const out: string[] = [""];
  for (const a of w.applied) out.push(`  ✓ wizard         ${a}`);
  for (const note of w.wiring?.notes ?? []) out.push(`  ! ${note}`);
  for (const n of w.next) out.push(`  → ${n}`);
  return out;
}

function wizardData({ warnings: _warnings, ...data }: WizardApplied): NonNullable<InitData["wizard"]> {
  return data;
}

function renderInitHuman(raw: unknown): string {
  const d = raw as InitData;
  const lines: string[] = [];
  const version = CLI_VERSION;

  if (d.idempotent) {
    const n = d.db.nodeCount !== undefined ? countNodes(d.db.nodeCount) : "? nodes";
    lines.push(
      `myc ${version} · .myc already exists (slug=${d.slug}, schema v${d.db.schemaVersion ?? "?"}, ${n})`,
    );
    if (d.wizard === undefined) lines.push("nothing changed. to recreate: myc init --force (deletes the local database)");
    if (d.worktree !== undefined) lines.push(worktreeLine(d.worktree, true));
    lines.push(codeIntelLine(d.code_intel));
    lines.push(personalLine(d.personal));
    lines.push(...wizardLines(d.wizard));
    lines.push(`next: ${d.next}`);
    return `${lines.join("\n")}\n`;
  }

  if (d.adopted) {
    lines.push(
      `myc ${version} · clone ${d.dir} · slug=${d.slug} from .myc/workspace.toml (untouched)`,
    );
    lines.push("");
    if (d.worktree !== undefined) lines.push(worktreeLine(d.worktree, false));
    lines.push(`  ✓ .myc/myc.db          created, sqlite, schema v${d.db.schemaVersion ?? "?"}, wal`);
    lines.push(`  · .myc/workspace.toml  came from git — the shared identity of the workspace`);
    lines.push(`  · graft                ${d.graft ? "found" : "not found"}`);
    lines.push(codeIntelLine(d.code_intel));
    lines.push(personalLine(d.personal));
    lines.push(...wizardLines(d.wizard));
    lines.push("");
    lines.push("next:");
    lines.push(`  ${d.next}`);
    lines.push("");
    lines.push(`done in ${d.took_ms} ms${d.wizard === undefined ? ` · ${networkClaim()}` : ""}`);
    return `${lines.join("\n")}\n`;
  }

  const gitLabel = d.git.isGit ? "git" : "NOT a git repository";
  lines.push(`myc ${version} · repo ${d.dir} (${gitLabel}) · slug=${d.slug}`);
  lines.push("");
  lines.push(`  ✓ .myc/myc.db          sqlite, schema v${d.db.schemaVersion ?? "?"}, wal`);
  lines.push(`  ✓ .myc/workspace.toml  slug=${d.slug}`);
  if (d.actor !== undefined) lines.push(actorLine(d.actor));
  if (d.worktree !== undefined) lines.push(worktreeLine(d.worktree, false));
  if (d.slug_changed !== undefined) {
    const n = d.slug_changed.nodes;
    lines.push(
      `  ! slug changed         ${d.slug_changed.from} → ${d.slug_changed.to}: ` +
        `${n !== undefined ? countNodes(n) : "existing nodes"} keep scope=${d.slug_changed.from} ` +
        `and are no longer visible; to revert: myc init --slug ${d.slug_changed.from}`,
    );
  }
  lines.push(`  · graft                ${d.graft ? "found" : "not found"}`);
  lines.push(codeIntelLine(d.code_intel));
  lines.push(d.embeddings_ready
    ? `  ✓ embeddings           ${DEFAULT_MODEL_ID} installed`
    : "  · embeddings           not downloaded — use `myc models fetch`; tasks work without it (BM25)");
  lines.push(personalLine(d.personal));
  if (!d.git.isGit) {
    lines.push("  ! not a git repo       code anchors will have no blob_hash");
  }
  lines.push(...wizardLines(d.wizard));
  lines.push("");
  lines.push("next:");
  lines.push(`  ${d.next}`);
  lines.push("");
  lines.push(`done in ${d.took_ms} ms${d.wizard === undefined ? ` · ${networkClaim()}` : ""}`);
  return `${lines.join("\n")}\n`;
}

interface GlobalInitData {
  dir: string;
  slug: string;
  idempotent: boolean;
  db: { path: string; schemaVersion: number | undefined; nodeCount?: number };
  siteId?: string;
  /** Что `--force` действительно удалил — факт, а не намерение. */
  wiped?: {
    entries: string[];
    /** Была ли среди удалённого сама память (только по явному --wipe-memory). */
    memory: boolean;
    /** Записи с памятью, ОСТАВЛЕННЫЕ на месте: обратная сторона того же факта. */
    memoryKept: string[];
    nodes: number | undefined;
    ops: number | undefined;
  };
  /** Чужие записи под ~/.myc, которых `--force` не касается (например, `bin/`). */
  kept?: string[];
  next: string;
  took_ms: number;
}

/**
 * Чьим именем воркспейс подписывает работу — строкой, а не тайной в
 * myc_meta. На командном сервере это имя обязано совпасть с subject токена:
 * иначе приватное знание, уехавшее обменом, не увидит даже автор
 * (memory-a5y13v8aj6k9). Узнать об этом при создании дешевле, чем потом по
 * пустой выдаче.
 */
function actorLine(actor: string): string {
  return `  ✓ actor                ${actor} (from git; override with $MYC_ACTOR)`;
}

function countNodes(n: number): string {
  return `${n} ${n === 1 ? "node" : "nodes"}`;
}

function countOps(n: number): string {
  return `${n} oplog ${n === 1 ? "operation" : "operations"}`;
}

/**
 * Отказ стереть личную память. Три вещи, без которых отказ — тупик:
 * ЧТО стоит на пути (путь и цифры), ПОЧЕМУ этого не вернуть (нет git) и
 * КАКИМ ОБРАЗОМ пользователь всё-таки сделает то, что хотел. Согласие —
 * флаг, а не вопрос в stdin: агент запускает команды без терминала, и
 * вопрос, которого некому увидеть, превращается в вечное ожидание.
 */
function refusePersonalWipe(plan: PersonalWipePlan): CommandFailure {
  const what =
    plan.ops === undefined || plan.nodes === undefined
      ? "the database can't be read — its contents are unknown"
      : `${countNodes(plan.nodes)}, ${countOps(plan.ops)}`;
  return {
    ok: false,
    code: "precond.personal_memory",
    msg:
      `${plan.dir}: ${what}. The personal tier is not committed to git — there would be nothing ` +
      `to restore it from, so --force here erases only what can be rebuilt and does not ` +
      `touch the memory`,
    exit: ExitCode.PRECOND,
    hint:
      `copy it first: cp -R ${plan.dir} ${plan.dir}.bak · ` +
      `erase it for good: myc init --global --force --wipe-memory`,
  };
}

function renderGlobalInitHuman(raw: unknown): string {
  const d = raw as GlobalInitData;
  const lines: string[] = [];
  if (d.idempotent) {
    const n = d.db.nodeCount !== undefined ? countNodes(d.db.nodeCount) : "? nodes";
    lines.push(`personal workspace already exists: ${d.dir} (schema v${d.db.schemaVersion ?? "?"}, ${n})`);
    // Строка, из которой человек узнаёт про --wipe-memory раньше, чем
    // упрётся в отказ: «удалит данные» тут больше не правда — --force их
    // не трогает.
    lines.push(
      "nothing changed. to recreate: myc init --global --force " +
        "(the memory survives; to erase it too, add --wipe-memory)",
    );
  } else {
    // База пережила `--force` — значит воркспейс не создан заново, а оставлен
    // на месте с вычищенными кешами. Сказать «создан» здесь значило бы
    // отчитаться о том, чего команда как раз НЕ сделала.
    const keptMemory = d.wiped !== undefined && !d.wiped.memory && d.wiped.memoryKept.length > 0;
    lines.push(
      keptMemory
        ? `personal workspace kept in place, only rebuildable files erased: ${d.dir}`
        : `personal workspace created: ${d.dir}`,
    );
    if (d.wiped !== undefined && d.wiped.memory) {
      const n = d.wiped.nodes !== undefined ? countNodes(d.wiped.nodes) : "nodes";
      const ops = d.wiped.ops !== undefined ? `, ${countOps(d.wiped.ops)}` : "";
      lines.push(`  ! memory erased  ${n}${ops} — nothing to restore it from, no copy left`);
    }
    if (keptMemory && d.wiped !== undefined) {
      const n = d.wiped.nodes !== undefined ? countNodes(d.wiped.nodes) : "nodes";
      const ops = d.wiped.ops !== undefined ? `, ${countOps(d.wiped.ops)}` : "";
      lines.push(`  · memory untouched  ${n}${ops} · ${d.wiped.memoryKept.join(", ")}`);
      if (d.wiped.entries.length > 0) lines.push(`  ✓ erased (rebuildable)  ${d.wiped.entries.join(", ")}`);
    }
    lines.push(`  ✓ myc.db  sqlite, schema v${d.db.schemaVersion ?? "?"}, wal`);
    if (d.kept !== undefined && d.kept.length > 0) {
      lines.push(`  · left alone  ${d.kept.join(", ")} — not created by myc`);
    }
    lines.push(
      "  · memory lands here only with an explicit --global on recall/remember; " +
        "by default writes go to the project .myc/ (S41)",
    );
  }
  lines.push(`next: ${d.next}`);
  lines.push(`done in ${d.took_ms} ms`);
  return `${lines.join("\n")}\n`;
}

export function createInitCommand(): Command {
  return {
    name: "init",
    summary: "create a workspace: .myc/ with sqlite db, migrations, site_id, slug",
    flags: [
      { name: "slug", value: "string", description: "workspace slug (default: from directory name)" },
      ...INIT_SETUP_FLAGS,
      {
        name: "interactive",
        description:
          "run the setup wizard even without a terminal — answers come from stdin (for scripts and tests)",
      },
      { name: "force", description: "wipe an existing .myc/ and recreate it" },
      {
        name: "global",
        description:
          "create/report the personal workspace ~/.myc instead of the project one (S41: memory " +
          "written explicitly with --global, never silently)",
      },
      {
        name: "wipe-memory",
        description:
          "with --global --force: also erase the personal memory itself (db + oplog). " +
          "Nothing restores it — this is the explicit consent, not a convenience flag",
      },
    ],
    help:
      "On a TTY, init first opens a short setup wizard — slug, code intelligence, the " +
      "embedding model, a team server, harnesses for MCP — and downloads or wires only " +
      "what you pick there. Without a terminal (agents, scripts, --json) it stays the " +
      "zero-question command it always was. Agents can inspect choices with `myc --json init --plan`, " +
      "ask the user, and apply the choices with `--grammars`, `--agents` and `--embed-model`. " +
      "The terminal wizard also accepts answers on stdin with --interactive. The update check is off by default " +
      "(MYC_UPDATE_CHECK=1 turns it on, and even then it runs as a detached process this " +
      "command never waits for). Autodetects the git root and slug from the " +
      "directory name; both are shown, never confirmed. Re-running on an existing " +
      "workspace can apply setup options without recreating the database. Embedding downloads require " +
      "a model choice, and their absence never blocks task work. " +
      "`--global` targets the personal workspace ~/.myc (S41) instead: it is never created " +
      "silently by a plain `myc init`, only reported. There `--force` erases only what can be " +
      "rebuilt (caches); the memory itself is not in git and nothing restores it, so erasing it " +
      "takes a second, explicit `--wipe-memory` — a flag, not a question, because agents run " +
      "without a terminal.",
    handler: async (ctx: CommandContext): Promise<CommandResult> => {
      const t0 = performance.now();
      const planOnly = flagBool(ctx, "plan");
      const setup = setupFromFlags(ctx);
      if (setup !== undefined && "ok" in setup) return setup;

      // Проверка обновлений: НИЧЕГО не ждём. По умолчанию (режим `manual`)
      // это no-op — ни файла, ни процесса; при MYC_UPDATE_CHECK=1 и кеше
      // старше суток поднимается ОТСОЕДИНЁННЫЙ `myc version --check`, который
      // пишет только в кеш. Латентность init не меняется: spawn без await.
      if (!planOnly) maybeSpawnUpdateCheck();

      // SQLite ниже минимума — отказ ДО создания чего-либо (GitHub issue #1):
      // init на 3.43.2 проходил, а первая же запись в созданный воркспейс
      // падала. Воркспейс, в который нельзя писать, создавать незачем.
      // Ниже рекомендованной — тот же WARN, что у остальных команд.
      if (!planOnly) {
        const sqlite = sqliteGate(ctx);
        if (sqlite !== undefined) return sqlite;
      }

      const home = personalHome(ctx.globals.env?.MYC_HOME);
      if (flagBool(ctx, "global")) {
        const force = flagBool(ctx, "force");
        const wipeMemory = flagBool(ctx, "wipe-memory");
        const status = personalWorkspaceStatus(home);

        // Разрешение без действия — почти наверняка опечатка в разрушительной
        // команде, и трактовать его как «пользователь имел в виду --force»
        // значит додумать за него ровно тот шаг, ради которого всё это.
        if (wipeMemory && !force) {
          return {
            ok: false,
            code: "usage.wipe_memory_without_force",
            msg:
              "--wipe-memory is permission for a destructive step, not the step itself: " +
              "it only works together with --force",
            exit: ExitCode.USAGE,
            hint: "myc init --global --force --wipe-memory",
          };
        }

        if (status.exists && !force) {
          const summary = readPersonalSummary(home);
          const data: GlobalInitData = {
            dir: status.dir,
            slug: PERSONAL_SLUG,
            idempotent: true,
            db: { path: status.dbPath, schemaVersion: summary.schemaVersion, nodeCount: summary.nodeCount },
            next: "myc recall <query>",
            took_ms: Math.max(1, Math.round(performance.now() - t0)),
          };
          return { ok: true, data, meta: { took_ms: data.took_ms, idempotent: true } };
        }

        // Решение принимается ДО первой записи на диск: отказ обязан оставить
        // каталог ровно таким, каким его застал, включая кеши. Полумера
        // «кеши стёр, базу не тронул, вышел с ошибкой» оставила бы человека
        // гадать, что именно с ним произошло.
        const plan = personalWipePlan(home);
        if (force && plan.hasMemory && !wipeMemory) return refusePersonalWipe(plan);

        // Разрешение доезжает до исполнителя параметром: без `--wipe-memory`
        // стирается ровно восстановимое, база с оплогом остаётся на месте —
        // и на ярусе с памятью (сюда мы просто не дойдём), и на пустом.
        const wipedEntries = force ? wipePersonalWorkspace(plan, { memory: wipeMemory }) : [];

        const created = await createPersonalWorkspace(home);
        const data: GlobalInitData = {
          dir: created.dir,
          slug: PERSONAL_SLUG,
          idempotent: false,
          db: { path: created.dbPath, schemaVersion: created.schemaVersion },
          siteId: created.siteId,
          ...(force
            ? {
                wiped: {
                  entries: [...wipedEntries],
                  memory: wipeMemory,
                  memoryKept: wipeMemory ? [] : [...plan.memory],
                  nodes: plan.nodes,
                  ops: plan.ops,
                },
                kept: [...plan.kept],
              }
            : {}),
          next: "myc recall <query>",
          took_ms: Math.max(1, Math.round(performance.now() - t0)),
        };
        return { ok: true, data, meta: { took_ms: data.took_ms, idempotent: false } };
      }

      const base = resolve(ctx.globals.directory ?? process.cwd());
      const target = ctx.args[0] !== undefined ? resolve(base, ctx.args[0]) : base;

      const gitRoot = detectGitRoot(target);

      // ВОРКСПЕЙС ПРИНАДЛЕЖИТ РЕПОЗИТОРИЮ, А НЕ ВЕТКЕ (memory-6amwnpb7tbat).
      // `git rev-parse --show-toplevel` в worktree отдаёт корень САМОГО
      // worktree, и init на нём завёл бы второй воркспейс: очередь и память
      // раскололись бы надвое, а claim перестал бы что-либо значить — два
      // агента на двух ветках друг друга не увидели бы. Поэтому цель —
      // основное дерево. Не отказ: отказ отправил бы человека делать то же
      // самое руками, а промолчать и создать рядом нельзя. Куда именно
      // создали, печатается отдельной строкой — это и есть объяснение.
      // Подъём по каталогам, а не `gitRoot`: у СЛОМАННОГО worktree (основное
      // дерево унесли) `git rev-parse` падает и отдаёт undefined — то есть
      // именно там, где отказ обязателен, git молчит.
      const link = findWorktreeLink(target);
      if (link !== undefined && !existsSync(link.mainRoot)) {
        // Единственный случай, когда остаётся только отказать: создавать
        // нечего и негде. Молча завести воркспейс в worktree — ровно тот
        // раскол, ради которого всё это.
        return {
          ok: false,
          code: "precond.worktree_main_missing",
          msg:
            `${link.worktreeDir} is a git worktree and the workspace belongs to the main tree, ` +
            `but ${link.mainRoot} does not exist: it was moved or deleted ` +
            `(the .git file points to ${link.gitDir})`,
          exit: ExitCode.PRECOND,
          hint: "git worktree repair <path to the main tree>",
        };
      }
      const workspaceDir = link?.mainRoot ?? gitRoot ?? target;
      const projectDir = link?.worktreeDir ?? workspaceDir;
      const force = flagBool(ctx, "force");

      const mycDir = join(workspaceDir, ".myc");
      const dbPath = join(mycDir, "myc.db");

      // Личность воркспейса — в конфиге; база только его исполняет. Порядок
      // источников тот же и для клона (конфиг есть, базы нет), и для потери
      // конфига (база есть, конфига нет); имя каталога — последний источник,
      // и только когда ни одного признака воркспейса ещё нет.
      const rawSlug = ctx.flags["slug"];
      const requestedSlugFlag =
        typeof rawSlug === "string" && /^[a-z][a-z0-9]{1,7}$/.test(rawSlug) ? rawSlug : undefined;
      const hadDb = existsSync(dbPath);
      const configSlug = readConfigSlug(mycDir);
      if (planOnly) {
        const suggestedSlug = requestedSlugFlag ?? configSlug ?? slugify(basename(workspaceDir));
        const data = await inspectSetup(workspaceDir, suggestedSlug, hadDb, projectDir);
        return { ok: true, data, meta: { took_ms: Math.round(performance.now() - t0) } };
      }
      const priorSlug = configSlug ?? readDbSlug(dbPath);

      // Мастер (только терминал или --interactive): вопросы ДО вычисления
      // слага, потому что ответы мастера — и есть входные init. Флаг слага
      // сильнее вопроса: при заданном --slug вопрос о слаге не задаётся.
      const tomlPath = join(mycDir, "workspace.toml");
      const plan: WizardPlan | undefined = setup ?? await maybeRunWizard(ctx, {
        priorSlug,
        hadDb,
        workspaceDir,
        defaultSlug: slugify(basename(workspaceDir)),
        codeIntelMissing:
          !existsSync(tomlPath) || !/^code_intel\s*=/m.test(readFileSync(tomlPath, "utf8")),
        graftFound: detectGraft(workspaceDir) !== undefined,
      });

      const requestedSlug = requestedSlugFlag ?? plan?.slug;
      const slug = requestedSlug ?? priorSlug ?? slugify(basename(workspaceDir));
      const slugChanged = priorSlug !== undefined && slug !== priorSlug;

      // Ничего создавать не надо и личность не меняется — печатаем состояние
      // и выходим, как и раньше. Единственное, что здесь всё-таки создаётся, —
      // недостающие служебные файлы (.gitignore, потерянный workspace.toml):
      // «создать недостающее» — это и есть идемпотентность, а не «не трогать
      // ничего вообще».
      if (hadDb && !force && !slugChanged) {
        ensureMycGitignore(mycDir);
        if (!existsSync(join(mycDir, "workspace.toml"))) writeSlugInToml(mycDir, slug);
        // Мастер на СУЩЕСТВУЮЩЕМ воркспейсе: модели, сервер, wire — то, что
        // не требует пересоздания базы.
        const wiz =
          plan !== undefined
            ? await applyWizardPlan(ctx, plan, { mycDir, projectDir })
            : undefined;
        for (const w of wiz?.warnings ?? []) ctx.warn(w.code, w.msg);
        const existing = readExistingWorkspace(workspaceDir);
        const ci = codeIntelOf(workspaceDir);
        warnCodeIntel(ctx, ci);
        const data: InitData = {
          dir: workspaceDir,
          slug,
          git: { root: gitRoot, isGit: gitRoot !== undefined },
          graft: detectGraft(workspaceDir),
          code_intel: ciData(ci),
          idempotent: true,
          adopted: false,
          ...(wiz !== undefined ? { wizard: wizardData(wiz) } : {}),
          db: { path: dbPath, schemaVersion: existing.schemaVersion, nodeCount: existing.nodeCount },
          personal: readPersonalSummary(home),
          ...worktreeData(link),
          next: "myc ready",
          took_ms: Math.max(1, Math.round(performance.now() - t0)),
        };
        return { ok: true, data, meta: { took_ms: data.took_ms, idempotent: true } };
      }

      // Число узлов, которые смена слага уводит из видимости, считаем ДО
      // любых разрушительных действий: после --force его уже не узнать.
      const nodesBefore = hadDb ? readExistingWorkspace(workspaceDir).nodeCount : undefined;

      if (force && existsSync(mycDir)) wipeLocalState(mycDir);

      mkdirSync(mycDir, { recursive: true });
      ensureMycGitignore(mycDir);

      // Клон: конфиг приехал из git, базы нет. Личность не наша — берём её
      // как есть и создаём только недостающее.
      const adopted = !hadDb && priorSlug !== undefined && !slugChanged;

      let schemaVersion: number | undefined;
      let siteId: string | undefined;
      let actor: string | undefined;
      if (!existsSync(dbPath)) {
        const created = await createWorkspaceDb(dbPath, slug, workspaceDir);
        siteId = created.siteId;
        schemaVersion = created.schemaVersion;
        actor = created.actor;
      } else {
        // Живая база под новым слагом (явный --slug): миграции на месте,
        // меняется только запись о личности.
        const db = new Database(dbPath);
        try {
          db.prepare(Q.meta_set.sql).run("slug", slug);
          schemaVersion =
            appliedSchemaVersion(db) ?? undefined;
        } finally {
          db.close();
        }
      }

      // Конфиг переписываем ТОЛЬКО когда его нет или когда слаг действительно
      // сменили: он коммитится, и лишний git-статус на общем файле — это шаг
      // к тому, чтобы кто-то закоммитил чужую личность.
      if (!existsSync(join(mycDir, "workspace.toml")) || slugChanged) {
        writeSlugInToml(mycDir, slug);
      }

      if (slugChanged) {
        ctx.warn(
          "slug.changed",
          `workspace slug ${priorSlug} → ${slug}: ` +
            `${nodesBefore !== undefined ? `${nodesBefore} existing ${nodesBefore === 1 ? "node" : "nodes"}` : "existing nodes"} ` +
            `keep scope=${priorSlug} and are no longer visible; ` +
            `to revert: myc init --slug ${priorSlug}`,
        );
      }

      const wizFinal = plan === undefined ? undefined : await applyWizardPlan(ctx, plan, { mycDir, projectDir });
      for (const w of wizFinal?.warnings ?? []) ctx.warn(w.code, w.msg);
      const graft = detectGraft(workspaceDir);
      const ci = codeIntelOf(workspaceDir);
      // Отдельного WARN «graft не найден» нет (memory-bn4cs836df52): graft
      // необязателен, и его отсутствие — строка «· graft не найден» в отчёте,
      // а не деградация. Прежний WARN уверял, что callers/search/map
      // недоступны, — а builtin на них отвечает. Всё, что про код-интеллект
      // действительно не в порядке, говорит `warnCodeIntel` кодами выбора.
      warnCodeIntel(ctx, ci);
      const embeddingsReady = await isModelPresent(DEFAULT_MODEL_ID);
      if (!embeddingsReady) {
        ctx.warn("degraded.embeddings", "embedding model not downloaded — recall falls back to BM25 until `myc models fetch`");
      }
      if (gitRoot === undefined) {
        ctx.warn("degraded.git", "not a git repository — code anchors will have no blob_hash");
      }

      const data: InitData = {
        dir: workspaceDir,
        slug,
        git: { root: gitRoot, isGit: gitRoot !== undefined },
        graft,
        code_intel: ciData(ci),
        idempotent: false,
        adopted,
        embeddings_ready: embeddingsReady,
        ...(wizFinal !== undefined
          ? { wizard: wizardData(wizFinal) }
          : {}),
        ...(slugChanged ? { slug_changed: { from: priorSlug!, to: slug, nodes: nodesBefore } } : {}),
        db: { path: dbPath, schemaVersion },
        ...worktreeData(link),
        personal: readPersonalSummary(home),
        ...(siteId !== undefined ? { siteId } : {}),
        ...(actor !== undefined ? { actor } : {}),
        next: adopted ? "myc import" : 'myc task "<first task>" -p P1',
        took_ms: Math.max(1, Math.round(performance.now() - t0)),
      };
      return { ok: true, data, meta: { took_ms: data.took_ms, idempotent: false } };
    },
    renderHuman: (raw, _ctx) => {
      if (typeof raw === "object" && raw !== null && "setup_plan" in raw) {
        return renderSetup(raw as Awaited<ReturnType<typeof inspectSetup>>);
      }
      const body =
        typeof raw === "object" && raw !== null && "git" in (raw as object)
          ? renderInitHuman(raw)
          : renderGlobalInitHuman(raw);
      // Строка об обновлении — ТОЛЬКО в человеческом выводе и ТОЛЬКО из кеша
      // (решение 2: конверт --json читает агент, обновление касается
      // человека; сети здесь нет, это чтение файла на сотню байт).
      const notice = updateNoticeFor(CLI_VERSION);
      return notice === null ? body : `${body}${notice}\n`;
    },
  };
}
