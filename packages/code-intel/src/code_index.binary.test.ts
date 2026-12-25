/**
 * ПРИЁМКА ПУЛА РАЗБОРА НА СОБРАННОМ БИНАРЕ, а не на исходниках.
 *
 * Это и есть корень пропуска, из-за которого сломанный пул прожил в продукте:
 * `bun test` работает в дереве с node_modules, и воркер, который в бинаре не
 * находит ни своего модуля, ни web-tree-sitter, в тестах находит и то, и
 * другое. Прогон был зелёным, а `./dist/myc code index` на этом репозитории
 * падал восемью воркерами из восьми и завершался то кодом 1, то кодом 0.
 *
 * Приём в репозитории уже был: `scripts/coldstart.ts` и `bench-latency.ts`
 * меряют `dist/myc`, собранный РЕЦЕПТОМ (`scripts/build.ts`), а не собранный
 * руками; `packages/web/src/viz.test.ts` сторожит вшивание ассетов в выход.
 * Здесь то же самое для воркера.
 *
 * Корпус кладётся ВНЕ дерева репозитория и запускается с cwd в нём: рядом с
 * ним нет node_modules, и резолвер не может случайно найти то, чего у
 * скачавшего бинарь не будет.
 *
 * Бинарь собирается во ВРЕМЕННЫЙ каталог, а не в `dist/myc`. Прежде тест
 * пересобирал поставляемый артефакт под `bun test`, где NODE_ENV=test, и
 * бандлер сворачивал сторож тестового режима в drainAfterCommand в
 * безусловный return: `dist/myc`, на который смотрит MCP, ~21 ч не делал
 * фона после команд (memory-h5zp5mqcdbay). Тест проверяет пул разбора, а не
 * поставку, и поставляемому файлу здесь делать нечего.
 *
 * ЦЕНА. Сборка рецептом ~1 с и её смоук фона до ~1 с (scripts/build.ts), три
 * прогона бинаря на 80 файлах ~0.3 с каждый. Это дороже обычного теста и
 * дешевле продукта, который не работает.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { BUILD_ARGS, buildBinary, recipeArgs } from "../../../scripts/build.ts";
import { PARSE_POOL_MIN_FILES } from "./code_index.ts";
import {
  PARSE_WORKER_ENTRY_NAMING,
  PARSE_WORKER_IN_BINARY,
  PARSE_WORKER_SOURCE,
} from "./parse_worker_entry.ts";

/** Свой каталог под бинарь: `dist/myc` — поставляемый артефакт, его здесь не трогают. */
const BIN_DIR = mkdtempSync(join(tmpdir(), "myc-code-index-binary-"));
const BINARY = join(BIN_DIR, "myc");
/** Заведомо выше порога пула: пул обязан завестись, иначе проверять нечего. */
const FILES = PARSE_POOL_MIN_FILES + 16;

let dir: string;
let db: string;

interface Run {
  readonly code: number;
  readonly out: string;
}

async function myc(args: string[], env: Record<string, string> = {}): Promise<Run> {
  const proc = Bun.spawn([BINARY, ...args], {
    cwd: dir,
    // MYC_DRAIN=0: фоновый дренаж поднимает `myc code index` отсоединённым
    // процессом, и он растащил бы очередь у измеряемого прогона.
    env: { ...process.env, MYC_DRAIN: "0", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: out + err };
}

/** Очередь и индекс с нуля: следующий прогон обязан разбирать всё заново. */
function resetIndex(): void {
  const h = new Database(db, { readwrite: true });
  h.run("PRAGMA busy_timeout = 20000");
  h.run("DELETE FROM code_defs");
  h.run("DELETE FROM code_files");
  h.run("DELETE FROM code_refs");
  h.run("DELETE FROM jobs WHERE kind = ?", ["code_index"]);
  h.close();
}

function defsCount(): number {
  const h = new Database(db, { readonly: true });
  const n = (h.query("SELECT count(*) AS n FROM code_defs").get() as { n: number }).n;
  h.close();
  return n;
}

beforeAll(async () => {
  await buildBinary({ quiet: true, outfile: BINARY });
  dir = mkdtempSync(join(tmpdir(), "myc-code-index-bin-"));
  for (let i = 0; i < FILES; i++) {
    writeFileSync(
      join(dir, `f${i}.ts`),
      `export function fn${i}(): number {\n  return ${i};\n}\n\nexport class C${i} {\n  m${i}(): void {}\n}\n`,
    );
  }
  db = join(dir, ".myc", "myc.db");
  const init = await myc(["init"]);
  expect(init.code).toBe(0);
}, 120_000);

afterAll(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  rmSync(BIN_DIR, { recursive: true, force: true });
});

describe("собранный бинарь: пул разбора", () => {
  test("рецепт сборки вшивает воркер вторым входом и фиксирует его имя", () => {
    // Сторож рецепта: без второго входа воркера в бинаре нет вовсе, без
    // --entry-naming его имя зависит от места ДРУГОГО входа.
    expect(BUILD_ARGS).toContain(PARSE_WORKER_SOURCE);
    expect(BUILD_ARGS).toContain("--entry-naming");
    expect(BUILD_ARGS).toContain(PARSE_WORKER_ENTRY_NAMING);
    expect(PARSE_WORKER_IN_BINARY).toBe("/$bunfs/root/code_index_worker.js");
  });

  test(`индексирует ${FILES} файлов ПУЛОМ: exit 0, отказов нет, символы в базе`, async () => {
    resetIndex();
    const run = await myc(["--json", "code", "index"]);
    expect(run.code).toBe(0);
    const drain = (JSON.parse(run.out) as { data: { drain: Record<string, number> } }).data.drain;
    expect(drain.parsed).toBe(FILES);
    expect(drain.failed).toBe(0);
    // Пул ОБЯЗАН был участвовать. Без этой строки тест зелен и тогда, когда
    // воркера в бинаре нет вовсе: разбор уходит в главный поток, `parsed` тот
    // же. Не `=== FILES`: сторож пула на загруженной машине вправе погасить
    // его посреди батча, и это законный исход — незаконен ноль.
    expect(drain.pooled).toBeGreaterThan(0);
    // По три определения на файл: функция, класс и метод внутри него.
    expect(defsCount()).toBe(FILES * 3);
  }, 120_000);

  test("выбор воркера в бинаре не зависит от доступности исходников сборщика", () => {
    const source = join(BIN_DIR, "worker-entry.ts");
    const probe = join(BIN_DIR, "worker-entry");
    writeFileSync(source, `import { parseWorkerEntry } from ${JSON.stringify(join(import.meta.dir, "code_index.ts"))};\n` +
      "console.log(parseWorkerEntry());\n");
    const args = recipeArgs(probe);
    const entry = args.indexOf("packages/cli/src/main.ts");
    expect(entry).toBeGreaterThan(0);
    args[entry] = source;
    const built = Bun.spawnSync(args, { cwd: join(import.meta.dir, "../../..") });
    expect(built.stderr.toString(), built.stderr.toString()).not.toContain("error:");
    expect(built.exitCode).toBe(0);
    // Проверяем выбранный путь. На машине сборщика исходный воркер тоже может запуститься.
    const resolveEntry = (mutation: string): string => {
      const run = Bun.spawnSync([probe], { cwd: dir, env: { ...process.env, MYC_PARSE_POOL_MUTATION: mutation } });
      expect(run.exitCode).toBe(0);
      return run.stdout.toString().trim();
    };
    expect(resolveEntry("none")).toBe(PARSE_WORKER_IN_BINARY);
    expect(resolveEntry("entry-from-source")).toMatch(/^file:.*\/code_index_worker\.ts$/);
  }, 120_000);

  test("мутация: каталоги wasm ищутся в воркере — бинарь падает", async () => {
    resetIndex();
    const run = await myc(["code", "index"], { MYC_PARSE_POOL_MUTATION: "resolve-in-worker" });
    expect(run.code).not.toBe(0);
    expect(run.out).toContain("MYC_TREE_SITTER_DIR");
  }, 120_000);

  test("пул, упавший СИНХРОННО в конструкторе, не уносит команду и не теряет индекс", async () => {
    // memory-zkr9jhphe712: под нагрузкой полного прогона `new Worker` падал
    // синхронно, исключение уходило мимо всей обработки, и команда умирала
    // ДО разбора — индекс оставался пустым. Асинхронное падение (onerror)
    // обрабатывалось, синхронное нет, и какое случится — решала нагрузка.
    resetIndex();
    const run = await myc(["code", "index"], { MYC_PARSE_POOL_MUTATION: "throw-on-construct" });
    // Отказ обязателен: сборка неисправна, и «готово» про неё не говорится.
    expect(run.code).not.toBe(0);
    expect(run.out).toContain("failed to start");
    // Но очередь разобрана в своём потоке, и индекс на месте — ноль здесь и
    // был тем самым дефектом.
    expect(defsCount()).toBe(FILES * 3);
  }, 120_000);

  test("падение воркера — отказ команды, а не «готово»", async () => {
    // Обе мутации выше уже оставили в базе полный индекс: очередь разбирается
    // в своём потоке, файлы не теряются. Проверяется ИМЕННО исход команды —
    // прежде он зависел от того, какой воркер упал первым, и бывал нулевым.
    resetIndex();
    const broken = await myc(["code", "index"], { MYC_PARSE_POOL_MUTATION: "entry-from-source" });
    expect(broken.code).not.toBe(0);
    const defs = defsCount();
    if (defs !== FILES * 3) {
      // Один и тот же ноль получается двумя разными способами: «не начинали»
      // (команда умерла до разбора) и «начали и бросили» (разбор в своём
      // потоке валился на каждом файле). По голому числу их не отличить, а
      // под нагрузкой полного прогона этот тест уже падал однажды и остался
      // необъяснённым (memory-zkr9jhphe712).
      console.log(`[диагностика] defs=${defs}, exit=${broken.code}, вывод команды:\n${broken.out}`);
    }
    expect(defs).toBe(FILES * 3);
  }, 120_000);
});
