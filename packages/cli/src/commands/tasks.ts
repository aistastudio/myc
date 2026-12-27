/**
 * Команды задач: create (+алиасы task/bug/epic/msg), update, claim, close.
 * Грамматика и вывод — docs/design/03-interfaces-and-integration.md §3.4–3.6.
 *
 * CLI-«kind» спеки (bug/epic/memory/decision/document) — не NodeKind ядра:
 * ядро хранит task/note/doc/…, а подтип задачи живёт в attrs.type
 * (docs/design/01-core-data-model.md §2.3). Маппинг — здесь, один раз.
 *
 * Человеческий вывод собирается в renderHuman из data — каркас зовёт его
 * только когда stdout не --json/--ndjson, поэтому data несёт все поля,
 * нужные для строки (включая took_ms).
 */

import { REPO_KEY, commentInput, readRepo, repoReasonText } from "@myc/core";
import type { JsonValue, NodeKind, NodeRecord } from "@myc/core";
import { CAVEATS, SwarmSchemaError, VERDICTS, type AttemptRecord, type Caveat, type ClassifyResult } from "@myc/swarm";
import { ExitCode } from "../exit.ts";
import { remoteRun } from "../remote.ts";
import { scheduleBackgroundSync } from "../sync-bg.ts";
import type { Command, CommandContext, CommandFailure, CommandResult } from "../registry.ts";
import type { FlagSpec } from "../flags.ts";
import {
  anchorFlagLine,
  anchorFlagResult,
  attachAnchorFlag,
  bindAnchorAt,
  bindFailure,
  parseTarget,
  refuseNeverBindable,
  type AnchorFlagResult,
  type AnchorTarget,
} from "./anchor.ts";
import {
  attemptFailure,
  caveatArgs,
  finishWithFact,
  keyFromTask,
  predictFromTask,
  realProbe,
  resolveModelId,
  swarmOn,
  tokenArgs,
  type LaunchProbe,
} from "./attempt.ts";
import {
  flagBool,
  flagStr,
  fmtAge,
  fmtClock,
  fmtLease,
  fmtPriority,
  graphFailure,
  parseDuration,
  parsePriority,
  processActor,
  resolveId,
  type StoreDeps,
  type StoreHandle,
  DEFAULT_LEASE_MS,
  MAX_LEASE_MS,
  estimateMin,
  realStoreDeps,
} from "./store.ts";

// ---------------------------------------------------------------------------
// Маппинг CLI-типов на ядро
// ---------------------------------------------------------------------------

type CliKind = {
  readonly kind: NodeKind;
  /** attrs.type для kind=task (task/bug/epic/chore) и decision-заметок. */
  readonly type?: string;
  readonly defaultPriority?: number;
};

const CLI_KINDS: Readonly<Record<string, CliKind>> = {
  task: { kind: "task", type: "task" },
  bug: { kind: "task", type: "bug", defaultPriority: 1 },
  epic: { kind: "task", type: "epic" },
  chore: { kind: "task", type: "chore" },
  memory: { kind: "note" },
  decision: { kind: "note", type: "decision" },
  document: { kind: "doc" },
  skill: { kind: "skill" },
  message: { kind: "message" },
};

/** Видимый тип узла: у задач attrs.type, у остальных — kind. */
export function nodeType(node: NodeRecord): string {
  if (node.kind === "task") {
    const t = node.attrs["type"];
    if (typeof t === "string" && t.length > 0) return t;
  }
  return node.kind;
}

// ---------------------------------------------------------------------------
// Флаги и мелочь
// ---------------------------------------------------------------------------

const AS_FLAG: FlagSpec = {
  name: "as",
  value: "string",
  description: "actor for the record and claim (default $MYC_ACTOR/$USER)",
};

const CREATE_FLAGS: readonly FlagSpec[] = [
  { name: "kind", value: "string", description: "task|bug|epic|memory|decision|document|skill|message" },
  { name: "priority", short: "p", value: "string", description: "P0|P1|P2|P3 or 0|1|2|3" },
  { name: "body", short: "b", value: "string", description: "node body; '-' reads stdin" },
  { name: "tag", value: "string", list: true, description: "comma-separated tags" },
  { name: "parent", value: "string", description: "parent node id" },
  { name: "dep", value: "string", list: true, description: "comma-separated blocker ids" },
  {
    name: "anchor",
    value: "string",
    description:
      "bind an anchor file[:<a>-<b>]; a directory, a binary or secret-named file is refused before " +
      "anything is written; a missing file or a path outside the root stays an intent (WARN)",
  },
  { name: "reply-to", value: "string", description: "reply to this node: adds a replies_to edge" },
  { name: "assign", value: "string", description: "assignee" },
  { name: "estimate", value: "string", description: "estimate, e.g. 30m, 2h, 1d" },
  { name: "acl", value: "string", description: "private|team|restricted|agent" },
  {
    name: "repo",
    value: "string",
    description: "repository scope (S59); default is derived from the current directory",
  },
  AS_FLAG,
];

function failure(
  code: string,
  msg: string,
  exit: ExitCode,
  hint?: string,
): CommandFailure {
  return { ok: false, code, msg, exit, hint };
}

function splitList(text: string | undefined): string[] {
  if (text === undefined) return [];
  return text
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function tookMs(t0: number): number {
  return Math.round(performance.now() - t0);
}

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

interface CreateData {
  id: string;
  kind: string;
  type: string;
  title: string;
  status: string;
  priority: number;
  blocked_by: string[];
  anchors: AnchorFlagResult[];
  /** Узел, которому это ответ: нить обсуждения видна сразу при создании. */
  replies_to?: string;
  /**
   * Охват репозитория (S59): имя репозитория, `""` — общий, `null` — вывести
   * не удалось. Три значения, а не два: молча выдать общий вместо
   * невыведенного значит потерять сам факт неудачи (И2).
   */
  repo: string | null;
  /** Почему охват не выведен. Пусто — выведен. */
  repo_reason: string;
  body_stdin_chars?: number;
  took_ms: number;
}

function renderCreateHuman(raw: unknown): string {
  const d = raw as CreateData;
  const head = [d.id, d.type];
  if (d.kind === "task") head.push(fmtPriority(d.priority));
  head.push(d.status);
  head.push(d.blocked_by.length > 0 ? `blocked-by ${d.blocked_by.join(", ")}` : "free");
  const lines = [head.join("  ")];
  for (const a of d.anchors) lines.push(anchorFlagLine(a));
  // Охват репозитория печатается, когда он ОТЛИЧАЕТСЯ от общего или не
  // выведен вовсе. Общий охват — норма для корня экосистемы и строкой в
  // каждой выдаче быть не должен; неудача вывода, наоборот, обязана быть
  // видна ровно там, где случилась (И2).
  if (d.repo === null) {
    lines.push(`repo      undetermined — ${d.repo_reason}`);
  } else if (d.repo.length > 0) {
    lines.push(`repo      ${d.repo}`);
  }
  if (d.body_stdin_chars !== undefined) {
    lines.push(`body      ${d.body_stdin_chars} chars from stdin`);
  }
  lines.push(`${d.took_ms} ms`);
  return `${lines.join("\n")}\n`;
}

function buildCreateCommand(
  name: string,
  summary: string,
  fixed: CliKind | undefined,
  deps: StoreDeps,
): Command {
  const flags =
    fixed === undefined
      ? CREATE_FLAGS
      : CREATE_FLAGS.filter((f) => f.name !== "kind");
  return {
    name,
    summary,
    flags,
    remote: true,
    help:
      "Create a node. Title is the positional argument; body via -b or stdin (-b -). " +
      "CLI kinds map onto core kinds: bug/epic are tasks with attrs.type, memory/decision are notes.",
    handler: async (ctx) => {
      const t0 = performance.now();
      const title = ctx.args.join(" ").trim();
      if (title.length === 0) {
        return failure("usage.invalid", "title required: myc create <title>", ExitCode.USAGE);
      }

      let spec = fixed;
      if (spec === undefined) {
        const kindName = flagStr(ctx, "kind") ?? "task";
        spec = CLI_KINDS[kindName];
        if (spec === undefined) {
          return failure(
            "usage.invalid",
            `unknown --kind '${kindName}'; allowed: ${Object.keys(CLI_KINDS).join(", ")}`,
            ExitCode.USAGE,
          );
        }
      }

      let priority: number | undefined;
      const pRaw = flagStr(ctx, "priority");
      if (pRaw !== undefined) {
        priority = parsePriority(pRaw);
        if (priority === undefined) {
          return failure("usage.invalid", `invalid priority '${pRaw}'; allowed: P0..P3 or 0..3`, ExitCode.USAGE);
        }
      } else if (spec.defaultPriority !== undefined) {
        priority = spec.defaultPriority;
      }

      let body: string | undefined;
      const bRaw = flagStr(ctx, "body");
      if (bRaw === "-") {
        body = await new Response(Bun.stdin.stream()).text();
      } else if (bRaw !== undefined) {
        body = bRaw;
      }

      let estimateMin: number | undefined;
      const eRaw = flagStr(ctx, "estimate");
      if (eRaw !== undefined) {
        const dur = parseDuration(eRaw);
        if (dur === undefined) {
          return failure("usage.invalid", `invalid estimate '${eRaw}'; format: 30m, 2h, 1d`, ExitCode.USAGE);
        }
        estimateMin = Math.round(dur / 60_000);
      }

      let anchor: AnchorTarget | undefined;
      const aRaw = flagStr(ctx, "anchor");
      if (aRaw !== undefined) {
        anchor = parseTarget(aRaw);
        if (anchor === undefined || anchor.path.length === 0) {
          return failure("usage.invalid", `invalid anchor '${aRaw}'; format: file[:a-b]`, ExitCode.USAGE);
        }
      }

      // Сервер команды: узел заводит он же, теми же правилами. Всё, чему
      // нужен локальный контекст (якорь, перевешивание на эпик, ответ),
      // отвечает отказом — тихо не применить часть просьбы нельзя, и create
      // держится того же правила, что и update.
      const remote = await remoteRun(ctx, async (client) => {
        const local = [
          anchor !== undefined ? "--anchor" : "",
          flagStr(ctx, "parent") !== undefined ? "--parent" : "",
          splitList(flagStr(ctx, "dep")).length > 0 ? "--dep" : "",
          flagStr(ctx, "reply-to") !== undefined ? "--reply-to" : "",
          flagStr(ctx, "as") !== undefined ? "--as" : "",
        ].filter((x) => x !== "");
        if (local.length > 0) {
          return failure(
            "precond.no_remote",
            `the server does not accept ${local.join(", ")} yet`,
            ExitCode.PRECOND,
          );
        }
        const tagList = splitList(flagStr(ctx, "tag"));
        const repoFlag = flagStr(ctx, "repo");
        const answer = await client.createNode({
          kind: spec.kind,
          title,
          ...(body === undefined ? {} : { body }),
          ...(priority === undefined ? {} : { priority }),
          ...(flagStr(ctx, "assign") !== undefined ? { assignee: flagStr(ctx, "assign")! } : {}),
          ...(flagStr(ctx, "acl") !== undefined ? { acl: flagStr(ctx, "acl")! } : {}),
          ...((spec.type !== undefined || tagList.length > 0 || estimateMin !== undefined || repoFlag !== undefined) ? {
              attrs: {
                ...(spec.type === undefined ? {} : { type: spec.type }),
                ...(tagList.length > 0 ? { tags: tagList } : {}),
                ...(estimateMin === undefined ? {} : { estimate_min: estimateMin }),
                ...(repoFlag === undefined ? {} : { [REPO_KEY]: repoFlag.trim() }),
              },
            } : {}),
        });
        // СЕРВЕР ОТДАЁТ ФОРМУ СЕРВЕРА, а рендеру нужна локальная CreateData.
        // Раньше сюда уходил `answer.data` как есть, и `myc bug` с MYC_SERVER
        // падал на рендере ПОСЛЕ создания узла (memory-fzq0wvd7kgv9): узел
        // был создан, человек видел крах и пересоздавал — дубли. Всё, чего
        // сервер не знает (deps, якорь, охват), остаётся пустым, но ясно.
        const node = answer.data as Record<string, unknown>;
        const attrs = (node["attrs"] ?? {}) as Record<string, unknown>;
        const type = typeof attrs["type"] === "string" ? attrs["type"] : spec.kind;
        const data: CreateData = {
          id: String(node["id"] ?? ""),
          kind: String(node["kind"] ?? spec.kind),
          type,
          title: String(node["title"] ?? title),
          status: String(node["status"] ?? "open"),
          priority: Number(node["priority"] ?? priority ?? 2),
          blocked_by: [],
          anchors: [],
          // Охват: задан ли он флагом — известен; нет — сервер его не выводит
          // (S59 живёт в рабочем дереве), и `null` называет это прямо.
          ...(repoFlag === undefined
            ? { repo: null, repo_reason: "the server does not determine repository scope" }
            : { repo: repoFlag.trim(), repo_reason: "" }),
          ...(bRaw === "-" ? { body_stdin_chars: body!.length } : {}),
          took_ms: tookMs(t0),
        };
        return { ok: true, data, meta: { ...answer.meta, remote: client.ws } };
      });
      if (remote !== undefined) return remote;

      const opened = await deps.openStore(ctx);
      if (!opened.ok) return opened.failure;
      const h = opened.handle;
      try {
        // Заведомо непривязываемый якорь (каталог, бинарный, секретный) —
        // отказ ДО записи задачи (memory-w5vh0x68fg4k): раньше каталог
        // проходил stat, задача записывалась, и привязка падала в
        // internal.unexpected EISDIR уже после неё. Нет файла и путь вне
        // корня сюда не относятся — они остаются намерением ниже.
        if (anchor !== undefined) {
          const refused = await refuseNeverBindable(h, anchor, ctx.globals.directory ?? process.cwd());
          if (refused !== undefined) return refused;
        }
        const attrs: Record<string, JsonValue> = {};
        if (spec.type !== undefined) attrs["type"] = spec.type;
        // Явный --repo сильнее выведенного из пути: он и уходит в attrs,
        // а RepoScopedStore (store.ts) уже готовый ключ не переписывает.
        const repoFlag = flagStr(ctx, "repo");
        if (repoFlag !== undefined) attrs[REPO_KEY] = repoFlag.trim();
        const tags = splitList(flagStr(ctx, "tag"));
        if (tags.length > 0) attrs["tags"] = tags;
        if (estimateMin !== undefined) attrs["estimate_min"] = estimateMin;

        let node: NodeRecord;
        try {
          node = h.store.createNode({
            kind: spec.kind,
            scope: h.scope,
            title,
            ...(body !== undefined ? { body } : {}),
            ...(priority !== undefined ? { priority } : {}),
            ...(flagStr(ctx, "assign") !== undefined ? { assignee: flagStr(ctx, "assign")! } : {}),
            ...(flagStr(ctx, "acl") !== undefined ? { acl: flagStr(ctx, "acl")! } : {}),
            actor: h.actor,
            attrs,
          });
        } catch (e) {
          return graphFailure(e);
        }

        // ЯКОРЬ ПРИВЯЗЫВАЕТСЯ ЗДЕСЬ, тем же путём, что `myc anchor add`. Раньше
        // здесь лежала запись `state:'pending'` в attrs и строка «якорь отложен»:
        // `ready` (ANCHOR_SUBQ идёт по рёбрам touches) такой задачи не видел, а
        // ось scope класса держалась только на объявленном пути.
        const anchors: AnchorFlagResult[] =
          anchor === undefined
            ? []
            : [
                await attachAnchorFlag(
                  h,
                  node.id,
                  anchor,
                  ctx.globals.directory ?? process.cwd(),
                  (code, msg) => ctx.warn(code, msg),
                ),
              ];

        const blockedBy: string[] = [];
        for (const depInput of splitList(flagStr(ctx, "dep"))) {
          const target = resolveId(h, depInput);
          if (!target.ok) return target.failure;
          try {
            h.store.addEdge(target.node.id, "blocks", node.id);
          } catch (e) {
            return graphFailure(e);
          }
          blockedBy.push(target.node.id);
        }

        let repliesTo: string | undefined;
        // Нить обсуждения. Ребро `replies_to` заводилось ТОЛЬКО прямым вызовом
        // store — так делают MCP addNote и import-beads, — а из CLI его нельзя
        // было создать ничем: `dep add` знает лишь blocks/blocked-by. Из-за
        // этого интерфейс не мог написать комментарий: путь записи веба обязан
        // идти через argv CLI, иначе появляется второй CRDT-движок (S38, S40 —
        // оба раза молчаливая потеря записей).
        const replyInput = flagStr(ctx, "reply-to");
        if (replyInput !== undefined) {
          const target = resolveId(h, replyInput);
          if (!target.ok) return target.failure;
          try {
            h.store.addEdge(node.id, "replies_to", target.node.id);
          } catch (e) {
            return graphFailure(e);
          }
          repliesTo = target.node.id;
          // Ограждение против повторного расхождения (S64). Вид узла у
          // комментария ровно один — note+attrs.type='comment'; `message` это
          // L0, сырой диалог сессии, и его тело через 14 суток уезжает в
          // bodies_cold, а в векторный индекс L0 не попадает вовсе. Ответ
          // kind='message' на задачу или заметку — это комментарий, записанный
          // в вид, который через две недели станет пустой строкой. Отказать
          // нельзя (нить межагентских сообщений — законное применение), но
          // молчать здесь значит завести четвёртую поверхность записи.
          if (spec.kind === "message" && target.node.kind !== "message" && target.node.kind !== "session") {
            ctx.warn(
              "comment.kind_wrong",
              `reply to ${target.node.kind} written as kind='message' — that is layer L0, raw session ` +
                `dialogue: by design its body moves to bodies_cold after 14 days, and L0 never reaches ` +
                `the vector index. A comment is ` +
                `\`myc comment ${target.node.id} <text>\`: kind=note, attrs.type='comment' (S64)`,
            );
          }
        }

        const parentInput = flagStr(ctx, "parent");
        if (parentInput !== undefined) {
          const parent = resolveId(h, parentInput);
          if (!parent.ok) return parent.failure;
          try {
            h.store.addEdge(node.id, "parent", parent.node.id);
          } catch (e) {
            return graphFailure(e);
          }
        }

        const data: CreateData = {
          id: node.id,
          ...(repliesTo !== undefined ? { replies_to: repliesTo } : {}),
          kind: node.kind,
          type: spec.type ?? node.kind,
          title: node.title,
          status: node.status,
          priority: node.priority,
          blocked_by: blockedBy,
          anchors,
          repo: readRepo(node.attrs).by === "absent" ? null : readRepo(node.attrs).repo,
          repo_reason: repoReasonText(h.repo),
          ...(bRaw === "-" ? { body_stdin_chars: body!.length } : {}),
          took_ms: tookMs(t0),
        };
        return { ok: true, data, meta: { took_ms: data.took_ms } };
      } finally {
        h.close();
      }
    },
    renderHuman: renderCreateHuman,
  };
}

export function createCreateCommand(deps: StoreDeps = realStoreDeps): Command {
  return buildCreateCommand("create", "create a node (task, memory, decision, …)", undefined, deps);
}

export function createTaskCommand(deps: StoreDeps = realStoreDeps): Command {
  return buildCreateCommand("task", "create a task (alias of create --kind task)", CLI_KINDS["task"], deps);
}

export function createBugCommand(deps: StoreDeps = realStoreDeps): Command {
  return buildCreateCommand("bug", "create a bug (task, default P1)", CLI_KINDS["bug"], deps);
}

export function createEpicCommand(deps: StoreDeps = realStoreDeps): Command {
  return buildCreateCommand("epic", "create an epic", CLI_KINDS["epic"], deps);
}

export function createMsgCommand(deps: StoreDeps = realStoreDeps): Command {
  return buildCreateCommand("msg", "create a message node (inter-agent threads)", CLI_KINDS["message"], deps);
}

// ---------------------------------------------------------------------------
// myc comment — единственный вид узла для комментария (S64)
// ---------------------------------------------------------------------------

interface CommentData {
  id: string;
  replies_to: string;
  target_title: string;
  kind: string;
  type: string;
  title: string;
  actor: string;
  body_stdin_chars?: number;
  took_ms: number;
}

function renderCommentHuman(raw: unknown): string {
  const d = raw as CommentData;
  const lines = [
    `${d.id}  comment  ${d.actor}`,
    `to        ${d.replies_to}  ${d.target_title}`,
    `text      ${d.title}`,
  ];
  if (d.body_stdin_chars !== undefined) {
    lines.push(`body      ${d.body_stdin_chars} chars from stdin`);
  }
  lines.push(`${d.took_ms} ms`);
  return `${lines.join("\n")}\n`;
}

/**
 * `myc comment <target> [текст]` — КАНОНИЧЕСКИЙ писатель комментария (S64).
 *
 * Вид узла у комментария ровно один: kind='note', layer=1,
 * attrs.type='comment', ребро `replies_to` на адресата. Это та же форма, что
 * пишет `mcp addNote` и что ввозит `import-beads`, — то есть все писатели
 * сошлись, и читателю не приходится угадывать, какая поверхность оставила
 * запись. Нить при этом определяется РЕБРОМ, а не видом: читатель, который
 * фильтрует по kind, ломается на первой же чужой записи (memory-1nh192mztcqy —
 * веб показывал ноль из девяти существовавших комментариев).
 *
 * Почему НЕ kind='message', хотя имя ближе. `message` — это L0, сырой диалог
 * сессии (docs/design/01-core-data-model.md §5.1): его тело через 14 суток
 * уезжает в bodies_cold, а FTS-строки удаляются; в векторный индекс L0 не
 * попадает вовсе; обязательные attrs — session_id/role/ord/thread_root,
 * которых у комментария к задаче нет; статус допустим ровно один — active.
 * Комментарий к задаче — постоянная история проекта, его ищут через полгода.
 * `note` L1 хранится бессрочно, индексируется и ищется.
 */
/**
 * Чтение stdin отдельным параметром — по образцу `statusline`: иначе путь
 * «текст пришёл трубой» проверить нечем, а именно он и был сломан
 * (memory-qkzery4s28rv).
 */
export function createCommentCommand(
  deps: StoreDeps = realStoreDeps,
  readStdin: () => Promise<string> = () => new Response(Bun.stdin.stream()).text(),
): Command {
  return {
    name: "comment",
    summary: "comment on a node: a note joined to it by a replies_to edge",
    flags: [
      { name: "body", short: "b", value: "string", description: "comment text; '-' reads stdin" },
      { name: "acl", value: "string", description: "private|team|restricted|agent" },
      AS_FLAG,
    ],
    help:
      "myc comment <target> [text] — the one way to write a comment. Creates kind=note, layer=1, " +
      "attrs.type='comment' and a replies_to edge to the target; the same shape mcp addNote writes " +
      "and import-beads imports. Threads are read by the EDGE, never by node kind. " +
      "Text is the positional argument or -b; '-' reads stdin.",
    handler: async (ctx) => {
      const t0 = performance.now();
      const targetInput = ctx.args[0];
      if (targetInput === undefined || targetInput.trim().length === 0) {
        return failure("usage.invalid", "target required: myc comment <target> <text>", ExitCode.USAGE);
      }
      let text = ctx.args.slice(1).join(" ").trim();
      const bRaw = flagStr(ctx, "body");
      let fromStdin = false;
      // ПОЗИЦИОННЫЙ `-` — ТОЖЕ STDIN, как и обещает справка. Прежде его читал
      // только `-b -`, а `myc comment <id> -` записывал в тред дефис и
      // выходил с нулём: агент уходил дальше в уверенности, что отчёт
      // записан (memory-qkzery4s28rv). Отказа не было, потому что дефис —
      // законный непустой текст; значит и починка не в проверке, а в том,
      // чтобы обе двери вели в одно место.
      if (bRaw === "-" || (bRaw === undefined && text === "-")) {
        text = (await readStdin()).trim();
        fromStdin = true;
      } else if (bRaw !== undefined) {
        text = bRaw;
      }
      if (text.length === 0) {
        return failure(
          "usage.invalid",
          "comment text required: myc comment <target> <text> or -b -",
          ExitCode.USAGE,
        );
      }

      const opened = await deps.openStore(ctx);
      if (!opened.ok) return opened.failure;
      const h = opened.handle;
      try {
        const target = resolveId(h, targetInput);
        if (!target.ok) return target.failure;
        // Форму узла задаёт ЯДРО (commentInput, S64) — одна на mcp addNote,
        // на эту команду и на import-beads. Собирать её здесь заново значило
        // бы завести четвёртый вид комментария при первой же правке.
        let node: NodeRecord;
        try {
          node = h.store.createNode(
            commentInput({
              text,
              scope: h.scope,
              actor: h.actor,
              ...(flagStr(ctx, "acl") !== undefined ? { acl: flagStr(ctx, "acl")! } : {}),
            }),
          );
        } catch (e) {
          return graphFailure(e);
        }
        try {
          h.store.addEdge(node.id, "replies_to", target.node.id);
        } catch (e) {
          return graphFailure(e);
        }
        const data: CommentData = {
          id: node.id,
          replies_to: target.node.id,
          target_title: target.node.title,
          kind: node.kind,
          type: "comment",
          title: node.title,
          actor: node.actor,
          ...(fromStdin ? { body_stdin_chars: text.length } : {}),
          took_ms: tookMs(t0),
        };
        return { ok: true, data, meta: { took_ms: data.took_ms } };
      } finally {
        h.close();
      }
    },
    renderHuman: renderCommentHuman,
  };
}

// ---------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------

interface UpdateData {
  id: string;
  kind: string;
  type: string;
  status: string;
  priority: number;
  changed: string[];
  /** Кого отпустила отмена: у `cancelled` тот же терминальный эффект, что у закрытия. */
  unblocked?: string[];
  /** Прежний и новый эпик, если менялась иерархия: перенос обязан быть виден. */
  parent_from?: string | null;
  parent_to?: string | null;
  /** Якорь, привязанный `--anchor`: тот же вид строки, что у create. */
  anchors?: AnchorFlagResult[];
  took_ms: number;
}

function renderUpdateHuman(raw: unknown): string {
  const d = raw as UpdateData;
  const head = [d.id, d.type];
  if (d.kind === "task") head.push(fmtPriority(d.priority));
  head.push(d.status, `updated: ${d.changed.join(", ")}`);
  const lines = [head.join("  ")];
  if (d.parent_to !== undefined || d.parent_from !== undefined) {
    const from = d.parent_from ?? "no epic";
    const to = d.parent_to ?? "no epic";
    lines.push(`epic: ${from} → ${to}`);
  }
  if (d.unblocked !== undefined && d.unblocked.length > 0) {
    lines.push(`unblocked ${d.unblocked.join(", ")}   (now ready)`);
  }
  for (const a of d.anchors ?? []) lines.push(anchorFlagLine(a));
  lines.push(`${d.took_ms} ms`);
  return `${lines.join("\n")}\n`;
}

/**
 * Статус задачи не назначается, а вычисляется или зарабатывается (S54).
 *
 * `myc update --status` писал статус напрямую, ничего не зная про механизмы,
 * которые этот статус поддерживают. Четыре расхождения, все воспроизведены на
 * живом воркспейсе:
 *
 *  1. `in_progress` без аренды: `lease_holder` пуст, и `claim` другого
 *     исполнителя проходит по ветке CAS «status='in_progress' AND
 *     lease_expires < now» — она задумана для подбора БРОШЕННОЙ работы. Переход
 *     печатается как `in_progress→in_progress`, то есть двойное владение не
 *     видно ни на одной доске.
 *  2. `open` при живой чужой аренде: задача попадает в `ready`, но захватить её
 *     нельзя — CAS отказывает. Призрак: очередь предлагает работу, которую
 *     никто не может взять.
 *  3. `blocked` без блокеров: `open_blockers` = 0, а задача спрятана из `ready`.
 *     Доска врёт, и работоспособная задача теряется.
 *  4. `closed` мимо `myc close`: без проверки владения, без причины и без
 *     отчёта о том, кого разблокировало.
 *
 * Отсюда правило: механизм, который поддерживает статус, и есть единственный
 * путь к нему. `cancelled` — исключение: это человеческое СУЖДЕНИЕ о том, нужна
 * ли работа вообще, и решать его агенту нечем. Но и оно обязано показать
 * последствие, поэтому отчёт о разблокированных печатает сам `update`.
 */
function guardTaskStatus(
  h: StoreHandle,
  node: NodeRecord,
  next: string,
): CommandFailure | undefined {
  if (node.kind !== "task") return undefined;
  if (next === node.status) return undefined;

  if (next === "in_progress") {
    return failure(
      "precond.use_claim",
      `${node.id}: "in progress" is taken with a lease, not by writing the status — otherwise two agents both count the task as theirs`,
      ExitCode.PRECOND,
      `myc claim ${node.id}`,
    );
  }
  if (next === "blocked") {
    return failure(
      "precond.derived",
      `${node.id}: "blocked" is derived from open blockers (currently ${node.open_blockers}), not set by hand`,
      ExitCode.PRECOND,
      `myc dep add ${node.id} blocked-by <id>`,
    );
  }
  if (next === "closed") {
    return failure(
      "precond.use_close",
      `${node.id}: closing requires ownership and a reason, and reports what it unblocked`,
      ExitCode.PRECOND,
      `myc close ${node.id} --reason "…"`,
    );
  }
  if (next === "open") {
    const lease = h.store.leaseOf(node.id);
    if (lease !== undefined && lease.holder.length > 0 && lease.expires > Date.now()) {
      return failure(
        "conflict.claimed",
        `${node.id} is claimed by ${lease.holder} (lease until ${new Date(lease.expires).toISOString().slice(11, 19)}Z); status open under a live lease makes the task unclaimable: it shows in ready, but claim refuses`,
        ExitCode.CONFLICT,
        `myc release ${node.id}${lease.holder !== h.actor ? " --force" : ""}`,
      );
    }
  }
  return undefined;
}

export function createUpdateCommand(deps: StoreDeps = realStoreDeps): Command {
  return {
    name: "update",
    summary: "update fields of a node",
    remote: true,
    flags: [
      { name: "title", value: "string", description: "new title" },
      { name: "body", short: "b", value: "string", description: "new body; '-' reads stdin" },
      { name: "status", value: "string", description: "new status (validated per kind)" },
      { name: "priority", short: "p", value: "string", description: "P0|P1|P2|P3 or 0|1|2|3" },
      { name: "tag", value: "string", list: true, description: "replace tags (comma-separated)" },
      { name: "assign", value: "string", description: "assignee; empty string unassigns" },
      { name: "estimate", value: "string", description: "estimate, e.g. 30m, 2h" },
      { name: "acl", value: "string", description: "private|team|restricted|agent" },
      { name: "parent", value: "string", description: "move under this epic" },
      { name: "no-parent", description: "detach from the current epic" },
      { name: "if-match", value: "string", description: "local field clocks as a JSON object; null expects no clock" },
      {
        name: "anchor",
        value: "string",
        description:
          "bind an anchor file[:<a>-<b>]; a missing file, a directory, a binary or secret-named file, " +
          "or a path outside the root is refused, and nothing is written",
      },
      AS_FLAG,
    ],
    handler: async (ctx) => {
      const t0 = performance.now();
      const idInput = ctx.args[0];
      if (idInput === undefined) {
        return failure("usage.invalid", "id required: myc update <id> [flags]", ExitCode.USAGE);
      }

      const ifMatchRaw = flagStr(ctx, "if-match");
      let ifMatch: Record<string, string | null> | undefined;
      if (ifMatchRaw !== undefined) {
        const invalid = () => failure("usage.invalid", "--if-match must be a JSON object with string or null clocks", ExitCode.USAGE);
        try {
          const value: unknown = JSON.parse(ifMatchRaw);
          if (typeof value !== "object" || value === null || Array.isArray(value)
            || Object.values(value).some((clock) => clock !== null && typeof clock !== "string")) return invalid();
          ifMatch = value as Record<string, string | null>;
        } catch {
          return invalid();
        }
        if (flagStr(ctx, "anchor") !== undefined) {
          return failure("usage.invalid", "--if-match cannot be combined with --anchor", ExitCode.USAGE);
        }
      }

      // `--anchor` у update (memory-1ax1pmk6mc3q). Якорь задавался ТОЛЬКО при
      // создании, и уже существующие задачи исправить было нечем. Здесь, в
      // отличие от create, мусорный путь — ОТКАЗ, а не намерение в attrs:
      // узел уже есть, терять нечего, а намерение `pending` с опечаткой дало
      // бы классу задачи scope по несуществующему файлу. Каталог, бинарный и
      // секретный файл отказывает сама привязка (`bindAnchorAt`, ниже) — до
      // любой записи; своей копии этого правила здесь больше нет
      // (memory-w5vh0x68fg4k: копия видела каталог только от каталога
      // вызова, без отображения worktree).
      const aRaw = flagStr(ctx, "anchor");
      let anchorTarget: AnchorTarget | undefined;
      if (aRaw !== undefined) {
        anchorTarget = parseTarget(aRaw);
        if (anchorTarget === undefined || anchorTarget.path.trim().length === 0) {
          return failure("usage.invalid", `invalid anchor '${aRaw}'; format: file[:a-b]`, ExitCode.USAGE);
        }
      }

      const pRaw = flagStr(ctx, "priority");
      let priority: number | undefined;
      if (pRaw !== undefined) {
        priority = parsePriority(pRaw);
        if (priority === undefined) {
          return failure("usage.invalid", `invalid priority '${pRaw}'; allowed: P0..P3 or 0..3`, ExitCode.USAGE);
        }
      }
      const eRaw = flagStr(ctx, "estimate");
      let estimateMin: number | undefined;
      if (eRaw !== undefined) {
        const dur = parseDuration(eRaw);
        if (dur === undefined) {
          return failure("usage.invalid", `invalid estimate '${eRaw}'; format: 30m, 2h, 1d`, ExitCode.USAGE);
        }
        estimateMin = Math.round(dur / 60_000);
      }

      // Сервер команды: правит он, теми же правилами. Всё, чему нужен
      // локальный контекст (якорь, перевешивание на эпик, теги), отвечает
      // отказом — тихо не применить часть просьбы нельзя.
      const remote = await remoteRun(ctx, async (client) => {
        const local = [
          anchorTarget !== undefined ? "--anchor" : "",
          flagStr(ctx, "parent") !== undefined ? "--parent" : "",
          ctx.flags["no-parent"] === true ? "--no-parent" : "",
          flagStr(ctx, "tag") !== undefined ? "--tag" : "",
          flagStr(ctx, "acl") !== undefined ? "--acl" : "",
          estimateMin !== undefined ? "--estimate" : "",
          ifMatch !== undefined ? "--if-match" : "",
        ].filter((x) => x !== "");
        if (local.length > 0) {
          return failure(
            "precond.no_remote",
            `the server does not accept ${local.join(", ")} yet`,
            ExitCode.PRECOND,
          );
        }
        const bodyRaw = flagStr(ctx, "body");
        const patch: Record<string, unknown> = {};
        const title = flagStr(ctx, "title");
        if (title !== undefined) patch["title"] = title;
        if (bodyRaw === "-") patch["body"] = await new Response(Bun.stdin.stream()).text();
        else if (bodyRaw !== undefined) patch["body"] = bodyRaw;
        const status = flagStr(ctx, "status");
        if (status !== undefined) patch["status"] = status;
        if (priority !== undefined) patch["priority"] = priority;
        const assign = flagStr(ctx, "assign");
        if (assign !== undefined) patch["assignee"] = assign;
        const answer = await client.patchNode(idInput, patch);
        // Сервер отдаёт форму сервера; рендеру нужна локальная UpdateData.
        // Раньше сюда уходил `answer.data` как есть и `myc update` с
        // MYC_SERVER падал на рендере после успешной правки (тот же класс,
        // что memory-fzq0wvd7kgv9). `changed` живёт в meta ответа, поля узла
        // — в data; недостающее добираем из того, что мы сами просили.
        const node = answer.data as Record<string, unknown>;
        const attrs = (node["attrs"] ?? {}) as Record<string, unknown>;
        const changed = answer.meta["changed"];
        const data: UpdateData = {
          id: String(node["id"] ?? idInput),
          kind: String(node["kind"] ?? ""),
          type: typeof attrs["type"] === "string" ? attrs["type"] : String(node["kind"] ?? ""),
          status: String(node["status"] ?? ""),
          priority: Number(node["priority"] ?? priority ?? 2),
          changed: Array.isArray(changed) ? changed.map(String) : Object.keys(patch),
          took_ms: tookMs(t0),
        };
        return { ok: true, data, meta: { ...answer.meta, remote: client.ws } };
      });
      if (remote !== undefined) return remote;

      const opened = await deps.openStore(ctx);
      if (!opened.ok) return opened.failure;
      const h = opened.handle;
      try {
        const resolved = resolveId(h, idInput);
        if (!resolved.ok) return resolved.failure;
        const node = resolved.node;

        const patch: Record<string, unknown> = {};
        const changed: string[] = [];
        const title = flagStr(ctx, "title");
        if (title !== undefined) {
          patch["title"] = title;
          changed.push("title");
        }
        const bRaw = flagStr(ctx, "body");
        let body: string | undefined;
        if (bRaw === "-") body = await new Response(Bun.stdin.stream()).text();
        else if (bRaw !== undefined) body = bRaw;
        if (body !== undefined) {
          patch["body"] = body;
          changed.push("body");
        }
        const status = flagStr(ctx, "status");
        if (status !== undefined) {
          const guard = guardTaskStatus(h, node, status);
          if (guard !== undefined) return guard;
          patch["status"] = status;
          changed.push("status");
        }
        if (priority !== undefined) {
          patch["priority"] = priority;
          changed.push("priority");
        }
        const assign = flagStr(ctx, "assign");
        if (assign !== undefined) {
          patch["assignee"] = assign;
          changed.push("assignee");
        }
        const acl = flagStr(ctx, "acl");
        if (acl !== undefined) {
          patch["acl"] = acl;
          changed.push("acl");
        }

        const attrs: Record<string, JsonValue> = {};
        const tagRaw = flagStr(ctx, "tag");
        if (tagRaw !== undefined) {
          attrs["tags"] = splitList(tagRaw);
          changed.push("tags");
        }
        if (estimateMin !== undefined) {
          attrs["estimate_min"] = estimateMin;
          changed.push("estimate");
        }
        if (Object.keys(attrs).length > 0) patch["attrs"] = attrs;

        // Якорь привязывается ДО прочих записей: откажет привязка — не
        // записано ничего. Тот же путь, что `myc anchor add` (bindAnchorAt).
        const anchors: AnchorFlagResult[] = [];
        if (anchorTarget !== undefined) {
          const bound = await bindAnchorAt(
            h,
            node.id,
            anchorTarget,
            ctx.globals.directory ?? process.cwd(),
            ...(flagStr(ctx, "as") !== undefined ? [{ actor: flagStr(ctx, "as")! }] : []),
          );
          if (!bound.ok) return bindFailure(bound) ?? graphFailure(bound.cause);
          const a = bound.anchor;
          if (a.deferred) {
            ctx.warn(
              "anchor.deferred",
              `crux deferred to the background: ${a.sizeBytes} bytes is over the inline threshold — ` +
                "the background check (myc anchor check) catches up on precision",
            );
          }
          anchors.push(anchorFlagResult(a));
          changed.push("anchor");
        }

        // Перенос между эпиками. Ребро `parent` — дерево, а не DAG: у узла в
        // любой момент не больше одного живого родителя. `store.addEdge` сам
        // гасит старое ребро в оплоге и переносит `parent_closure` одним
        // `applyParentMove` ВНУТРИ ОДНОЙ транзакции (`db.tx("immediate")`),
        // поэтому здесь один вызов, а не пара remove+add: пара — это две
        // транзакции, и обрыв между ними оставил бы узел без родителя.
        //
        // Честно: тесты этого файла разницы между одним вызовом и парой НЕ
        // видят — в одном процессе без обрыва конечное состояние и число
        // операций оплога (2) совпадают. Инвариант принадлежит store и
        // проверяется там: closure.test.ts, «перенос поддерева из 500 узлов
        // сходится с независимым пересчётом» и «перенос под собственного
        // потомка отклоняется как цикл, состояние не меняется».
        const parentRaw = flagStr(ctx, "parent");
        const detach = flagBool(ctx, "no-parent");
        if (parentRaw !== undefined && detach) {
          return failure(
            "usage.invalid",
            "--parent and --no-parent are mutually exclusive",
            ExitCode.USAGE,
          );
        }
        let parentFrom: string | null | undefined;
        let parentTo: string | null | undefined;
        if (parentRaw !== undefined || detach) {
          const current = h.store.edgesFrom(node.id, "parent")[0]?.dst ?? null;
          if (detach) {
            if (current === null) {
              return failure(
                "precond.no_parent",
                `${node.id} is not in any epic to begin with`,
                ExitCode.PRECOND,
              );
            }
            parentFrom = current;
            parentTo = null;
            changed.push("parent");
          } else {
            const parent = resolveId(h, parentRaw!);
            if (!parent.ok) return parent.failure;
            if (parent.node.id === node.id) {
              return failure(
                "precond.self_parent",
                `${node.id} cannot be its own parent`,
                ExitCode.PRECOND,
              );
            }
            if (current === parent.node.id) {
              return failure(
                "precond.same_parent",
                `${node.id} is already in ${parent.node.id}`,
                ExitCode.PRECOND,
              );
            }
            parentFrom = current;
            parentTo = parent.node.id;
            changed.push("parent");
          }
        }

        if (changed.length === 0) {
          return failure("usage.invalid", "nothing to update: no change flags given", ExitCode.USAGE);
        }

        let updated: NodeRecord;
        try {
          // Только якорь — узел сам не меняется (якорь это свой узел и ребро).
          updated =
            Object.keys(patch).length === 0 && parentTo === undefined && ifMatch === undefined
              ? (h.store.getNode(node.id) ?? node)
              : h.store.updateNode(node.id, patch, {
                ...(ifMatch !== undefined ? { ifMatch } : {}),
                ...(parentTo !== undefined ? { parent: parentTo } : {}),
              });
        } catch (e) {
          return graphFailure(e);
        }

        // Отмена терминальна наравне с закрытием (триггер trg_st_close считает
        // closed, cancelled, superseded и retracted одинаково), поэтому она
        // ВЫПУСКАЕТ зависимые задачи в очередь. Молчать об этом нельзя: человек
        // отменяет работу как ненужную, а следом кто-то берётся за то, что на
        // ней стояло, — и не узнает, что основание отменено (S54).
        const unblocked: string[] = [];
        if (updated.status === "cancelled" && updated.kind === "task") {
          for (const edge of h.store.edgesFrom(updated.id, "blocks")) {
            const dependent = h.store.getNode(edge.dst);
            // anc_blockers тоже проверяется: задача, у которой блокер остался
            // на эпике, в очередь НЕ вышла, и называть её разблокированной
            // значило бы обещать работу, которой в `ready` нет (миграция 10).
            if (
              dependent !== undefined &&
              dependent.status === "open" &&
              dependent.open_blockers === 0 &&
              dependent.anc_blockers === 0
            ) {
              unblocked.push(dependent.id);
            }
          }
        }

        const data: UpdateData = {
          id: updated.id,
          kind: updated.kind,
          type: nodeType(updated),
          status: updated.status,
          priority: updated.priority,
          changed,
          ...(unblocked.length > 0 ? { unblocked } : {}),
          ...(parentTo !== undefined ? { parent_from: parentFrom ?? null, parent_to: parentTo } : {}),
          ...(anchors.length > 0 ? { anchors } : {}),
          took_ms: tookMs(t0),
        };
        return { ok: true, data, meta: { took_ms: data.took_ms } };
      } finally {
        h.close();
      }
    },
    renderHuman: renderUpdateHuman,
  };
}

// ---------------------------------------------------------------------------
// claim
// ---------------------------------------------------------------------------

type LeaseSource = "flag" | "estimate" | "capped" | "floor" | "default";

const LEASE_WHY: Record<LeaseSource, string> = {
  flag: "",
  estimate: " (estimate)",
  capped: " (1-day cap)",
  floor: " (minimum)",
  default: "",
};

interface ClaimData {
  id: string;
  holder: string;
  epoch: number;
  lease_expires: number;
  lease_ttl_ms: number;
  /**
   * Что РЕШИЛО срок: явный флаг, оценка задачи, верхний предел суток, нижняя
   * граница в 30 минут или умолчание при отсутствии оценки. Человеку важна
   * причина: «аренда 1d» из оценки в 2 дня и из оценки в 30 дней — разные
   * новости.
   */
  lease_source: LeaseSource;
  status: string;
  prev_status: string;
  type: string;
  priority: number;
  renewed?: boolean;
  stolen_from?: string;
  expired_ago_ms?: number;
  took_ms: number;
}

function renderClaimHuman(raw: unknown): string {
  const d = raw as ClaimData;
  let head: string;
  if (d.renewed === true) {
    head = `renewed ${d.id} by ${d.holder} · lease ${fmtAge(d.lease_ttl_ms)} until ${fmtClock(d.lease_expires)}`;
    return `${head}\n`;
  }
  head = `claimed ${d.id} by ${d.holder}`;
  if (d.stolen_from !== undefined) {
    head += ` (taken over from ${d.stolen_from}, lease expired ${fmtAge(d.expired_ago_ms ?? 0)} ago)`;
  } else {
    const why = LEASE_WHY[d.lease_source];
    head += ` · lease ${fmtAge(d.lease_ttl_ms)}${why} until ${fmtClock(d.lease_expires)}`;
  }
  return `${head}\n${d.id} ${fmtPriority(d.priority)} ${d.type} ${d.prev_status}→in_progress\n`;
}

interface ReleaseData {
  readonly id: string;
  readonly status: "open";
  readonly released_from: string;
  readonly forced: boolean;
  readonly took_ms: number;
}

/**
 * Отпустить взятую задачу: аренда снимается, статус возвращается в `open`.
 *
 * Команды не было вовсе, и это делало дыру неизбежной: единственным очевидным
 * способом отдать задачу оставался `myc update --status open`, который снимал
 * статус, но НЕ аренду. Получался призрак — задача в `ready`, взять её нельзя,
 * CAS отказывает по живой аренде. Отказ в `guardTaskStatus` имеет смысл только
 * при наличии этой команды: запрещать путь, не дав другого, — не защита.
 *
 * `--force` отбирает ЖИВУЮ чужую аренду и говорит об этом громко: у прежнего
 * держателя могут остаться правки в рабочем дереве, и молчать здесь нельзя.
 */
export function createReleaseCommand(deps: StoreDeps = realStoreDeps): Command {
  return {
    name: "release",
    summary: "give up a claimed task: lease cleared, status back to open",
    flags: [
      { name: "force", description: "take away a LIVE lease held by someone else (WARNs)" },
      AS_FLAG,
    ],
    handler: async (ctx) => {
      const t0 = performance.now();
      const idInput = ctx.args[0];
      if (idInput === undefined) {
        return failure("usage.invalid", "id required: myc release <id>", ExitCode.USAGE);
      }
      const force = ctx.flags["force"] === true;

      const opened = await deps.openStore(ctx);
      if (!opened.ok) return opened.failure;
      const h = opened.handle;
      try {
        const resolved = resolveId(h, idInput);
        if (!resolved.ok) return resolved.failure;
        const node = resolved.node;

        const lease = h.store.leaseOf(node.id);
        if (lease === undefined || lease.holder.length === 0) {
          return failure(
            "precond.not_claimed",
            `${node.id} is not claimed by anyone — nothing to release`,
            ExitCode.PRECOND,
          );
        }
        if (lease.holder !== h.actor && !force) {
          return failure(
            "conflict.claimed",
            `${node.id} is claimed by ${lease.holder}, ${fmtLease(lease.holder, lease.expires, Date.now())}; releasing someone else's claim must be explicit`,
            ExitCode.CONFLICT,
            `myc release ${node.id} --force`,
          );
        }
        if (lease.holder !== h.actor) {
          ctx.warn(
            "release.forced",
            `lease taken from ${lease.holder}; their edits may still be in the working tree`,
          );
        }
        if (!h.store.releaseLease(node.id, lease.holder, lease.epoch)) {
          return failure(
            "conflict.claimed",
            `${node.id}: ownership has already moved on (stale epoch) — nothing to release`,
            ExitCode.CONFLICT,
          );
        }
        const data: ReleaseData = {
          id: node.id,
          status: "open",
          released_from: lease.holder,
          forced: lease.holder !== h.actor,
          took_ms: tookMs(t0),
        };
        return { ok: true, data, meta: { took_ms: data.took_ms } };
      } finally {
        h.close();
      }
    },
    renderHuman: (raw) => {
      const d = raw as ReleaseData;
      return `${d.id} released (was held by ${d.released_from})${d.forced ? " — forced" : ""} → open
`;
    },
  };
}

export function createClaimCommand(deps: StoreDeps = realStoreDeps): Command {
  return {
    name: "claim",
    summary: "atomically take a task (CAS lease, §9.4)",
    remote: true,
    flags: [
      { name: "lease", value: "string", description: "lease TTL, e.g. 30m (default), 2h" },
      { name: "steal", description: "take over an expired lease (WARNs about the previous owner)" },
      AS_FLAG,
    ],
    handler: async (ctx) => {
      const t0 = performance.now();
      const idInput = ctx.args[0];
      if (idInput === undefined) {
        return failure("usage.invalid", "id required: myc claim <id>", ExitCode.USAGE);
      }

      let ttl: number | undefined;
      const leaseRaw = flagStr(ctx, "lease");
      if (leaseRaw !== undefined) {
        const dur = parseDuration(leaseRaw);
        if (dur === undefined) {
          return failure("usage.invalid", `invalid lease '${leaseRaw}'; format: 30m, 2h`, ExitCode.USAGE);
        }
        ttl = dur;
      }

      // Сервер команды: захват решает тот же CAS, только в общей базе.
      const remote = await remoteRun(ctx, async (client) => {
        if (ctx.flags["steal"] === true) {
          return failure(
            "precond.no_remote",
            "--steal is not supported on a server yet: it needs the previous holder, and the server does not report it",
            ExitCode.PRECOND,
          );
        }
        const answer = await client.claim(idInput, ttl === undefined ? undefined : Math.round(ttl / 60_000));
        // Сервер отдаёт форму сервера; рендеру нужна локальная ClaimData.
        // Раньше сюда уходил `answer.data` как есть и `myc claim` с
        // MYC_SERVER падал на рендере после успешного захвата (тот же класс,
        // что memory-fzq0wvd7kgv9). Сервер возвращает prev_status/type/
        // priority (см. ClaimAnswer); срок и его причину добираем из того,
        // что мы сами просили.
        const node = answer.data as Record<string, unknown>;
        const leaseExpires = Number(node["expiresAt"] ?? 0);
        // Фактический срок — разница между серверным сроком и сейчас: она
        // верна и для явного --lease, и для серверного дефолта (15 мин —
        // другое число, чем локальное умолчание, и подставлять своё значило
        // бы соврать в строке «lease … until»).
        const data: ClaimData = {
          id: String(node["id"] ?? idInput),
          holder: String(node["holder"] ?? ""),
          epoch: Number(node["epoch"] ?? 0),
          lease_expires: leaseExpires,
          lease_ttl_ms: Math.max(0, leaseExpires - Date.now()),
          lease_source: ttl === undefined ? "default" : "flag",
          status: "in_progress",
          prev_status: String(node["prev_status"] ?? "open"),
          type: String(node["type"] ?? "task"),
          priority: Number(node["priority"] ?? 2),
          took_ms: tookMs(t0),
        };
        return { ok: true, data, meta: { ...answer.meta, remote: client.ws } };
      });
      if (remote !== undefined) return remote;

      const opened = await deps.openStore(ctx);
      if (!opened.ok) return opened.failure;
      const h = opened.handle;
      try {
        const resolved = resolveId(h, idInput);
        if (!resolved.ok) return resolved.failure;
        const node = resolved.node;

        if (node.status === "closed" || node.status === "cancelled") {
          return failure("precond.closed", `${node.id} already ${node.status}`, ExitCode.PRECOND);
        }
        if (node.open_blockers > 0) {
          return failure(
            "precond.blocked",
            `${node.id} is blocked by ${node.open_blockers} open ${node.open_blockers === 1 ? "dependency" : "dependencies"}`,
            ExitCode.PRECOND,
            `myc dep why ${node.id}`,
          );
        }
        // НАСЛЕДОВАННАЯ блокировка (миграция 10) захват НЕ запрещает, но
        // обязана быть названа. Разница с прямым блокером не в силе, а в том,
        // кто принимает решение: очередь такую задачу не предлагает (агент её
        // и не увидит), а `myc claim <id>` — это явный приказ человека или
        // координатора «делай именно это», и отменять его молчаливым отказом
        // не за что. Молчать тоже нельзя: в собственных deps задачи блокера
        // нет вовсе, и без этой строки исполнитель не узнает, что работает
        // внутри эпика, который ещё ждёт (И2).
        if (node.anc_blockers > 0) {
          const via = h.store
            .blockingAncestors(node.id)
            .map((a) => `${a.id} (${a.open_blockers})`)
            .join(", ");
          ctx.warn(
            "task.blocked_via_parent",
            `${node.id} is not in ready: blocker on ancestor ${via} — the work would rest on an unready foundation`,
          );
        }

        // Срок аренды по УМОЛЧАНИЮ берётся из оценки задачи, а не из
        // фиксированных 30 минут. Причина найдена работой (2026-09-05): аренда
        // спроектирована под «агент держит задачу и шлёт heartbeat», но в
        // схеме координатор-агент claim делает координатор, процесс завершается,
        // и продлевать нечем. Задача с оценкой 2d показывалась EXPIRED через
        // 58 минут ПРИ ЖИВОМ ИСПОЛНИТЕЛЕ — то есть очередь врала о свободном.
        //
        // Оценка уже есть у задачи и ставится координатором при заведении;
        // магических чисел в голове не требуется. Без оценки поведение
        // прежнее — 30 минут.
        const estimated = estimateMin(node);
        let leaseSource: LeaseSource = "flag";
        if (ttl === undefined) {
          if (estimated === undefined) {
            leaseSource = "default";
            ttl = DEFAULT_LEASE_MS;
          } else {
            const wanted = estimated * 60_000;
            // Источник называется по тому, что РЕШИЛО число, а не по тому, что
            // его предложило: оценка в 10 минут даёт 30-минутную аренду из-за
            // нижней границы, и назвать это «по оценке» значит соврать
            // читателю о причине.
            if (wanted > MAX_LEASE_MS) {
              leaseSource = "capped";
              ttl = MAX_LEASE_MS;
            } else if (wanted < DEFAULT_LEASE_MS) {
              leaseSource = "floor";
              ttl = DEFAULT_LEASE_MS;
            } else {
              leaseSource = "estimate";
              ttl = wanted;
            }
          }
        }

        const now = Date.now();
        const before = h.store.leaseOf(node.id);
        const expiredBy =
          before !== undefined &&
          before.holder.length > 0 &&
          before.holder !== h.actor &&
          before.expires > 0 &&
          before.expires <= now
            ? before
            : undefined;

        const ticket = h.claims.claim(node.id, ttl);
        if (ticket !== undefined) {
          if (expiredBy !== undefined) {
            ctx.warn(
              "claim.stolen",
              "the previous owner did not close the task; their edits may still be in the working tree",
            );
          }
          const data: ClaimData = {
            id: node.id,
            holder: h.actor,
            epoch: ticket.epoch,
            lease_expires: ticket.expiresAt,
            lease_ttl_ms: ttl,
            lease_source: leaseSource,
            status: "in_progress",
            prev_status: node.status,
            type: nodeType(node),
            priority: node.priority,
            ...(expiredBy !== undefined
              ? { stolen_from: expiredBy.holder, expired_ago_ms: now - expiredBy.expires }
              : {}),
            took_ms: tookMs(t0),
          };
          // Важное событие (§9.5): при sync="auto" фон поднимает обмен через 2 с.
          scheduleBackgroundSync(h);
          return { ok: true, data, meta: { took_ms: data.took_ms } };
        }

        // CAS проигран: либо свой продлеваем (идемпотентный повтор), либо конфликт.
        const lease = h.store.leaseOf(node.id);
        if (
          lease !== undefined &&
          lease.holder === h.actor &&
          lease.epoch > 0 &&
          (lease.expires === 0 || lease.expires > now)
        ) {
          const expires = h.store.renewLease(node.id, h.actor, lease.epoch, ttl);
          if (expires !== undefined) {
            const data: ClaimData = {
              id: node.id,
              holder: h.actor,
              epoch: lease.epoch,
              lease_expires: expires,
              lease_ttl_ms: ttl,
              lease_source: leaseSource,
              status: "in_progress",
              prev_status: "in_progress",
              type: nodeType(node),
              priority: node.priority,
              renewed: true,
              took_ms: tookMs(t0),
            };
            return { ok: true, data, meta: { took_ms: data.took_ms } };
          }
        }
        if (lease !== undefined && lease.holder.length > 0) {
          return failure(
            "conflict.claimed",
            `${node.id} already claimed by ${lease.holder} (lease until ${fmtClock(lease.expires)})`,
            ExitCode.CONFLICT,
            `wait for the lease to expire or myc claim ${node.id} --steal`,
          );
        }
        return failure("conflict.claimed", `${node.id} cannot be claimed`, ExitCode.CONFLICT);
      } finally {
        h.close();
      }
    },
    renderHuman: renderClaimHuman,
  };
}

// ---------------------------------------------------------------------------
// close
// ---------------------------------------------------------------------------

const VERIFY_MODES = ["tests", "review", "human", "none"] as const;
const OUTCOMES = ["done", "wontfix", "duplicate", "superseded"] as const;

function fmtTokens(n: number): string {
  if (n >= 1000) {
    const k = n / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return String(n);
}

/**
 * Атрибуция закрытия (W11). Координатор называет ОДНО — вердикт; модель,
 * харнесс, класс задачи и токены уже лежат в открытой попытке, которую
 * завёл исполнитель (`myc attempt start`). Если попытки нет, а модель
 * названа, попытка заводится и закрывается здесь же — по-прежнему без
 * ручного ввода харнесса, уровня и класса.
 *
 * Ничего не записалось — сказано вслух (`skipped` + WARN), а не молча:
 * ровно на молчании схема исхода и простояла пустой на 85 закрытых
 * задачах этого воркспейса.
 */
interface AttributionData {
  recorded: boolean;
  attempt_id?: string;
  model_id?: string;
  task_class?: string;
  /** Чем решён scope ключа: touched (факт) | anchors | none; у объявленного руками нет. */
  scope_source?: string;
  verdict?: string;
  caveats?: string[];
  quality?: number;
  cost_usd?: number | null;
  cost_basis?: string | null;
  /** Откуда взят расход: flags | transcript | recorded | none. */
  spend_via?: string;
  skipped?: string;
}

interface CloseData {
  id: string;
  status: string;
  closed_by: string;
  already?: boolean;
  in_progress_ms?: number;
  unblocked: string[];
  outcome?: Record<string, unknown>;
  attribution?: AttributionData;
  took_ms: number;
}

function renderCloseHuman(raw: unknown): string {
  const d = raw as CloseData;
  if (d.already === true && d.attribution === undefined) return `${d.id} already ${d.status}\n`;
  const headParts = [d.already === true ? `${d.id} already ${d.status}` : `closed ${d.id}`];
  if (d.in_progress_ms !== undefined) headParts.push(`in_progress ${fmtAge(d.in_progress_ms)}`);
  headParts.push(`@${d.closed_by}`);
  const lines = [headParts.join(" · ")];
  if (d.unblocked.length > 0) {
    lines.push(`unblocked ${d.unblocked.join(", ")}   (now ready)`);
  }
  const oc = d.outcome;
  if (oc !== undefined) {
    const parts: string[] = [];
    if (typeof oc["verify"] === "string") parts.push(`verify=${oc["verify"]}`);
    if (typeof oc["model"] === "string") parts.push(`model=${oc["model"]}`);
    if (typeof oc["cost_in"] === "number" || typeof oc["cost_out"] === "number") {
      const ci = typeof oc["cost_in"] === "number" ? oc["cost_in"] : 0;
      const co = typeof oc["cost_out"] === "number" ? oc["cost_out"] : 0;
      parts.push(`in ${fmtTokens(ci)} / out ${fmtTokens(co)}`);
    }
    if (parts.length > 0) lines.push(`outcome  recorded (${parts.join(", ")})`);
  }
  const at = d.attribution;
  if (at !== undefined) {
    if (at.recorded) {
      const caveats = at.caveats ?? [];
      lines.push(
        `attribution ${at.model_id} · ${at.task_class} · ${at.verdict}` +
          `${caveats.length > 0 ? ` (caveats: ${caveats.join(", ")})` : ""}` +
          ` · q=${(at.quality ?? 0).toFixed(2)}`,
      );
    } else if (at.skipped !== undefined) {
      lines.push(`attribution NOT recorded: ${at.skipped}`);
    }
  }
  lines.push(`${d.took_ms} ms`);
  return `${lines.join("\n")}\n`;
}


// ---------------------------------------------------------------------------
// Атрибуция закрытия (W11)
// ---------------------------------------------------------------------------

type AttributionPlan =
  | { readonly kind: "none"; readonly skipped?: string; readonly warn?: readonly [string, string] }
  | { readonly kind: "finish"; readonly attempt: AttemptRecord }
  | {
      readonly kind: "retro";
      readonly modelId: string;
      /** Ключ — как у `attempt start`: якоря, иначе `unknown` (снимка у ретро-попытки нет). */
      readonly key: ClassifyResult;
      /** Предсказание — тоже как у `attempt start`: якоря, иначе пути из текста. */
      readonly predictedClass: string;
    };

interface PreparedAttribution {
  readonly plan: AttributionPlan;
  /** Канонический id модели из ростера — им и заполняется attrs.outcome. */
  readonly canonicalModel?: string;
}

function swarmTableExists(h: StoreHandle): boolean {
  return (
    h.driver.database
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'swarm_attempt'")
      .get() !== null
  );
}

/**
 * Что делать с атрибуцией — решается ДО смены статуса задачи. Неизвестная
 * ростеру модель обязана остановить закрытие целиком: закрытая задача с
 * моделью-самозванкой хуже незакрытой, потому что выглядит учтённой.
 */
function prepareAttribution(
  ctx: CommandContext,
  h: StoreHandle,
  node: NodeRecord,
  verdict: string | undefined,
): PreparedAttribution | CommandFailure {
  try {
    return planCloseAttribution(ctx, h, node, verdict);
  } catch (error) {
    if (!(error instanceof SwarmSchemaError) || error.code !== "schema.newer") throw error;
    if (verdict !== undefined || flagStr(ctx, "model") !== undefined) {
      return failure(
        "precond.swarm_schema",
        error.message,
        ExitCode.PRECOND,
        "use a myc build that supports this Swarm schema to record attribution",
      );
    }
    return { plan: {
      kind: "none",
      skipped: error.message,
      warn: ["degraded.swarm_schema", `skipped Swarm attempt lookup: ${error.message}`],
    } };
  }
}

function planCloseAttribution(
  ctx: CommandContext,
  h: StoreHandle,
  node: NodeRecord,
  verdict: string | undefined,
): PreparedAttribution | CommandFailure {
  // $MYC_MODEL подхватывается ТОЛЬКО когда исход действительно пишется.
  // Иначе переменная окружения, выставленная харнессом, начала бы решать,
  // закроется ли задача вообще, — закрытие не имеет права зависеть от того,
  // есть ли в ростере модель, которой никто не пользовался.
  const modelFlag = flagStr(ctx, "model");
  // …И ТОЛЬКО КОГДА ЗАКРЫВАЮТ СВОЮ РАБОТУ (memory-gakchghm7pv5).
  // $MYC_MODEL описывает ЭТОТ процесс. Когда исход пишется не на него —
  // задача назначена другому или закрытие идёт `--as <кто-то>`, — переменная
  // ничего не говорит о том, кто работу делал, и ретро-попытка по ней
  // записала бы чужой труд на модель координатора. Молча: до этой правки
  // `myc close --as worker` под $MYC_MODEL координатора заводил попытку на
  // его модели без единого предупреждения. Своя модель называется явно —
  // `--model`, и флаг по-прежнему сильнее всего.
  const outcomeActor = node.assignee !== undefined && node.assignee.length > 0 ? node.assignee : h.actor;
  const envModel = verdict === undefined ? undefined : process.env["MYC_MODEL"];
  const envForeign = envModel !== undefined && outcomeActor !== processActor();
  const modelEnv = envForeign ? undefined : envModel;
  const modelRaw = modelFlag ?? modelEnv;
  const attemptFlag = flagStr(ctx, "attempt");
  if (attemptFlag !== undefined) {
    if (verdict === undefined) {
      return failure("usage.attempt", "--attempt without --verdict: it names where the verdict goes", ExitCode.USAGE);
    }
    // Попытка названа явно — ей и вердикт. Чужая задача — ошибка ввода,
    // закрытая — конфликт: исход закрытой попытки не переписывается.
    const named = swarmTableExists(h) ? swarmOn(h.driver.database).attribution.getAttempt(attemptFlag) : undefined;
    if (named === undefined || named.taskId !== node.id) {
      return failure(
        "usage.attempt",
        named === undefined
          ? `attempt ${attemptFlag} not found`
          : `attempt ${attemptFlag} belongs to ${named.taskId}, not to ${node.id}`,
        ExitCode.USAGE,
        `myc attempt list --task ${node.id}`,
      );
    }
    if (named.finishedAt !== null) {
      return failure(
        "conflict.finished",
        `attempt ${named.attemptId} already has an outcome (${named.verdict}); it cannot be rewritten`,
        ExitCode.CONFLICT,
      );
    }
    let canonical: string | undefined;
    if (modelFlag !== undefined) {
      const resolved = resolveModelId(swarmOn(h.driver.database).roster, modelFlag);
      if (!resolved.ok) return resolved.failure;
      canonical = resolved.modelId;
    }
    return { plan: { kind: "finish", attempt: named }, canonicalModel: canonical ?? named.modelId };
  }
  if (verdict === undefined && modelRaw === undefined) {
    if (!swarmTableExists(h)) return { plan: { kind: "none" } };
    const open = swarmOn(h.driver.database).attribution.openAttemptForTask(node.id);
    if (open === undefined) return { plan: { kind: "none" } };
    return {
      plan: {
        kind: "none",
        skipped: `open attempt ${open.attemptId} left without an outcome`,
        warn: [
          "attribution.open",
          `${node.id} has open attempt ${open.attemptId}; closing without --verdict leaves it without an outcome`,
        ],
      },
    };
  }

  const swarm = swarmOn(h.driver.database);
  let canonicalModel: string | undefined;
  let modelRejected: string | undefined;
  if (modelRaw !== undefined) {
    const resolved = resolveModelId(swarm.roster, modelRaw);
    if (!resolved.ok) {
      // Названо флагом — ошибка: человек сказал ровно это, и молча писать
      // не ту модель нельзя. Пришло из окружения — громкая деградация:
      // чужая переменная не должна мешать закрыть задачу.
      if (modelFlag !== undefined) return resolved.failure;
      modelRejected = modelRaw;
      ctx.warn(
        "attribution.env_model",
        `$MYC_MODEL="${modelRaw}" is not in the roster: ${resolved.failure.msg}`,
      );
    } else {
      canonicalModel = resolved.modelId;
    }
  }
  if (verdict === undefined) return { plan: { kind: "none" }, canonicalModel };

  const open = swarm.attribution.openAttemptForTask(node.id);
  if (open !== undefined) {
    return { plan: { kind: "finish", attempt: open }, canonicalModel: canonicalModel ?? open.modelId };
  }
  if (canonicalModel === undefined) {
    const why =
      modelRejected !== undefined
        ? `model "${modelRejected}" is not in the roster`
        : envForeign
          ? `the outcome belongs to ${outcomeActor} and $MYC_MODEL describes this process (${processActor()})`
          : "a verdict was given but no model";
    return {
      plan: {
        kind: "none",
        skipped: `no open attempt, and ${why}`,
        warn: [
          "attribution.no_model",
          `${node.id}: the outcome did not reach swarm stats — ${why} ` +
            "(myc attempt start <id> --model … or --model on close)",
        ],
      },
    };
  }
  const db = h.driver.database;
  return {
    plan: {
      kind: "retro",
      modelId: canonicalModel,
      key: keyFromTask(node, db, node.id),
      predictedClass: predictFromTask(node, db, node.id, h.wsDir).taskClass,
    },
    canonicalModel,
  };
}

/**
 * Исполнение плана: исход, расход и класс по факту — той же функцией, что у
 * `myc attempt finish` (`finishWithFact`). Своего финиша здесь нет: пока он
 * был, закрытие с вердиктом оставляло попытке стартовый ключ, а `attempt
 * finish` той же работе — ключ по тронутым файлам (memory-3hz420r5b0c7).
 */
async function applyAttribution(
  ctx: CommandContext,
  h: StoreHandle,
  node: NodeRecord,
  plan: Exclude<AttributionPlan, { readonly kind: "none" }>,
  verdict: string,
  caveats: readonly Caveat[],
  probe: Pick<LaunchProbe, "touchedSince">,
): Promise<AttributionData | CommandFailure> {
  const swarm = swarmOn(h.driver.database);
  const tokens = tokenArgs(ctx);
  const legacyIn = ctx.flags["cost-in"];
  const legacyOut = ctx.flags["cost-out"];
  if (tokens.tokensIn === undefined && typeof legacyIn === "number") tokens.tokensIn = legacyIn;
  if (tokens.tokensOut === undefined && typeof legacyOut === "number") tokens.tokensOut = legacyOut;
  const retriesFlag = ctx.flags["retries"];

  try {
    const attemptId =
      plan.kind === "finish"
        ? plan.attempt.attemptId
        : swarm.attribution.startAttempt({
            taskId: node.id,
            modelId: plan.modelId,
            taskClass: plan.key.taskClass,
            scopeSource: plan.key.scopeSource,
            predictedClass: plan.predictedClass,
            actor: h.actor,
            source: "close",
            ...tokens,
          }).attemptId;
    // Расход по ЗАПИСАННОЙ сессии попытки, если координатор не назвал
    // числа руками. Ради этого запись и заводилась: закрытие остаётся
    // одним флагом, а ось цены перестаёт быть пустой.
    const done = await finishWithFact(
      ctx,
      { db: h.driver.database, attribution: swarm.attribution },
      probe,
      attemptId,
      { tokens },
      { verdict, caveats, retries: typeof retriesFlag === "number" ? retriesFlag : undefined },
      h.wsDir,
    );
    const r = done.record;
    return {
      recorded: true,
      attempt_id: r.attemptId,
      model_id: r.modelId,
      task_class: r.taskClass,
      ...(r.scopeSource !== null ? { scope_source: r.scopeSource } : {}),
      verdict: r.verdict ?? verdict,
      caveats: [...r.caveats],
      quality: r.quality ?? 0,
      cost_usd: r.costUsd,
      cost_basis: r.costBasis,
      spend_via: done.spend.via,
    };
  } catch (e) {
    return attemptFailure(e);
  }
}

/**
 * Вердикт по УЖЕ закрытой задаче (memory-swbmm4qhqkeh) — ретро-сценарий
 * записи исходов: задачу закрыли, исход решили записать потом. Прежде ответ
 * `{ok:true, already:true}` уходил раньше разбора вердикта, и вердикт
 * пропадал молча.
 *
 * Задача не трогается (статус, attrs, связи — уже состоялись); вердикт идёт в
 * попытку тем же путём, что при закрытии: открытая попытка (или названная
 * `--attempt`), иначе ретро-попытка по `--model`. Записать некуда — ОТКАЗ,
 * а не WARN: кроме записи исхода команда ничего не делала, и «ok» соврал
 * бы, что вердикт принят. Исход у задачи уже есть, а открытой попытки нет —
 * тоже отказ: повтор той же команды не имеет права завести второй исход
 * одной и той же работы.
 */
async function verdictOnClosed(
  ctx: CommandContext,
  h: StoreHandle,
  node: NodeRecord,
  verdict: string,
  caveats: readonly Caveat[],
  probe: Pick<LaunchProbe, "touchedSince">,
  t0: number,
): Promise<CommandResult> {
  const prepared = prepareAttribution(ctx, h, node, verdict);
  if ("ok" in prepared) return prepared;
  const plan = prepared.plan;
  if (plan.kind !== "finish") {
    const recorded = swarmTableExists(h)
      ? swarmOn(h.driver.database)
          .attribution.listAttempts({ taskId: node.id })
          .filter((a) => a.finishedAt !== null)
      : [];
    if (recorded.length > 0) {
      const last = recorded[0]!;
      return failure(
        "conflict.finished",
        `${node.id} is already ${node.status} and its outcome is already recorded ` +
          `(${last.attemptId}: ${last.verdict}); a second verdict would record the same work twice`,
        ExitCode.CONFLICT,
        `myc attempt list --task ${node.id}; another attempt: myc attempt start ${node.id} --model <id>`,
      );
    }
    if (plan.kind === "none") {
      return failure(
        "attribution.not_recorded",
        `${node.id} is already ${node.status}: the verdict was not recorded — ` +
          `${plan.skipped ?? "there is no attempt to record it in"}`,
        ExitCode.PRECOND,
        `myc close ${node.id} --verdict ${verdict} --model <roster model id>`,
      );
    }
  }
  const applied = await applyAttribution(ctx, h, node, plan, verdict, caveats, probe);
  if ("ok" in applied) return applied;
  const data: CloseData = {
    id: node.id,
    status: node.status,
    closed_by: node.assignee || h.actor,
    already: true,
    unblocked: [],
    attribution: applied,
    took_ms: tookMs(t0),
  };
  return { ok: true, data, meta: { took_ms: data.took_ms } };
}

/**
 * `probe` — только git: тронутые файлы попытки со снимка на старте. Тестам
 * он нужен, чтобы подменить мир (`inertProbe`); по умолчанию — настоящий.
 */
export function createCloseCommand(
  deps: StoreDeps = realStoreDeps,
  probe: Pick<LaunchProbe, "touchedSince"> = realProbe,
): Command {
  return {
    name: "close",
    summary: "close a task",
    flags: [
      { name: "reason", value: "string", description: "why / how it was resolved" },
      { name: "verify", value: "string", description: "tests|review|human|none" },
      { name: "outcome", value: "string", description: "done|wontfix|duplicate|superseded" },
      { name: "dup", value: "string", description: "canonical node id when --outcome duplicate" },
      { name: "cost-in", value: "number", description: "input tokens spent (synonym of --tokens-in)" },
      { name: "cost-out", value: "number", description: "output tokens spent (synonym of --tokens-out)" },
      { name: "tokens-in", value: "number", description: "input tokens spent ($MYC_TOKENS_IN)" },
      { name: "tokens-out", value: "number", description: "output tokens spent ($MYC_TOKENS_OUT)" },
      { name: "cache-read", value: "number", description: "cache-read tokens" },
      { name: "cache-write", value: "number", description: "cache-write tokens" },
      { name: "model", value: "string", description: "roster model that did the work (L4)" },
      {
        name: "verdict",
        value: "string",
        description: `acceptance verdict: ${VERDICTS.join("|")} (L4 attribution)`,
      },
      {
        name: "caveat",
        value: "string",
        description: `accepted-but: ${CAVEATS.join(", ")}`,
      },
      { name: "retries", value: "number", description: "rework rounds before acceptance (L4)" },
      {
        name: "attempt",
        value: "string",
        description: "attempt that gets the verdict (default: the task's latest open attempt)",
      },
      AS_FLAG,
    ],
    handler: async (ctx) => {
      const t0 = performance.now();
      const idInput = ctx.args[0];
      if (idInput === undefined) {
        return failure("usage.invalid", "id required: myc close <id>", ExitCode.USAGE);
      }
      const verify = flagStr(ctx, "verify");
      if (verify !== undefined && !(VERIFY_MODES as readonly string[]).includes(verify)) {
        return failure(
          "usage.invalid",
          `invalid --verify '${verify}'; allowed: ${VERIFY_MODES.join(", ")}`,
          ExitCode.USAGE,
        );
      }
      const outcome = flagStr(ctx, "outcome");
      if (outcome !== undefined && !(OUTCOMES as readonly string[]).includes(outcome)) {
        return failure(
          "usage.invalid",
          `invalid --outcome '${outcome}'; allowed: ${OUTCOMES.join(", ")}`,
          ExitCode.USAGE,
        );
      }
      const dupInput = flagStr(ctx, "dup");
      if (outcome === "duplicate" && dupInput === undefined) {
        return failure("usage.invalid", "--outcome duplicate requires --dup <id>", ExitCode.USAGE);
      }
      // Вердикт и оговорки разбираются ДО закрытия: опечатка в вердикте не
      // имеет права оставить задачу закрытой без атрибуции.
      const verdict = flagStr(ctx, "verdict");
      if (verdict !== undefined && !(VERDICTS as readonly string[]).includes(verdict)) {
        return failure(
          "usage.verdict",
          `invalid --verdict '${verdict}'; allowed: ${VERDICTS.join(", ")}`,
          ExitCode.USAGE,
        );
      }
      const caveats = caveatArgs(ctx);
      if (!Array.isArray(caveats)) return caveats;
      if (verdict === undefined && caveats.length > 0) {
        return failure(
          "usage.verdict",
          "--caveat without --verdict: a caveat only qualifies a verdict",
          ExitCode.USAGE,
        );
      }

      const opened = await deps.openStore(ctx);
      if (!opened.ok) return opened.failure;
      const h = opened.handle;
      try {
        const resolved = resolveId(h, idInput);
        if (!resolved.ok) return resolved.failure;
        const node = resolved.node;

        if (node.status === "closed" || node.status === "cancelled") {
          if (verdict !== undefined) {
            return await verdictOnClosed(ctx, h, node, verdict, caveats, probe, t0);
          }
          const data: CloseData = {
            id: node.id,
            status: node.status,
            closed_by: node.assignee || h.actor,
            already: true,
            unblocked: [],
            took_ms: tookMs(t0),
          };
          return { ok: true, data, meta: { took_ms: data.took_ms } };
        }
        if (node.status === "blocked") {
          return failure(
            "precond.blocked",
            `${node.id} is blocked; close its dependencies first`,
            ExitCode.PRECOND,
            `myc dep why ${node.id}`,
          );
        }

        // План атрибуции готовится ДО смены статуса: неизвестная ростеру
        // модель обязана остановить закрытие, а не оставить задачу закрытой
        // с исходом, который потом не с чем связать.
        const prepared = prepareAttribution(ctx, h, node, verdict);
        if ("ok" in prepared) return prepared;

        const now = Date.now();
        const wasInProgress = node.status === "in_progress";
        const lease = h.store.leaseOf(node.id);
        if (wasInProgress && lease !== undefined && lease.holder.length > 0) {
          if (lease.holder !== h.actor) {
            return failure(
              "conflict.claimed",
              `${node.id} is claimed by ${lease.holder}; only the owner can close it`,
              ExitCode.CONFLICT,
              `myc close ${node.id} --as ${lease.holder}`,
            );
          }
          if (!h.store.closeClaimed(node.id, lease.holder, lease.epoch)) {
            return failure(
              "conflict.claimed",
              `${node.id}: ownership lost (stale epoch)`,
              ExitCode.CONFLICT,
            );
          }
        } else {
          try {
            h.store.updateNode(node.id, { status: "closed", closed_at: now });
          } catch (e) {
            return graphFailure(e);
          }
        }

        // L4-исход закрытия — холодные attrs, реплицируются поключево.
        const outcomeAttrs: Record<string, JsonValue> = {};
        const reason = flagStr(ctx, "reason");
        if (reason !== undefined) outcomeAttrs["reason"] = reason;
        if (verify !== undefined) outcomeAttrs["verify"] = verify;
        if (outcome !== undefined) outcomeAttrs["outcome"] = outcome;
        // В attrs пишется КАНОНИЧЕСКИЙ id из ростера, а не то, что набрали
        // руками: иначе строка исхода и ростер расходятся именами.
        if (prepared.canonicalModel !== undefined) {
          outcomeAttrs["model"] = prepared.canonicalModel;
        }
        const costIn = ctx.flags["cost-in"];
        const costOut = ctx.flags["cost-out"];
        const retries = ctx.flags["retries"];
        if (typeof costIn === "number") outcomeAttrs["cost_in"] = costIn;
        if (typeof costOut === "number") outcomeAttrs["cost_out"] = costOut;
        if (typeof retries === "number") outcomeAttrs["retries"] = retries;
        if (Object.keys(outcomeAttrs).length > 0) {
          try {
            h.store.updateNode(node.id, { attrs: { outcome: outcomeAttrs } });
          } catch (e) {
            return graphFailure(e);
          }
        }

        if (dupInput !== undefined) {
          const dup = resolveId(h, dupInput);
          if (!dup.ok) return dup.failure;
          try {
            h.store.addEdge(node.id, "duplicates", dup.node.id);
          } catch (e) {
            return graphFailure(e);
          }
        }

        // Кого разблокировало закрытие: прямые зависимые, для которых это был
        // последний открытый блокер (счётчики уже пересчитаны движком).
        // anc_blockers входит в условие по той же причине, что и в `ready`:
        // задача с блокером на эпике в очередь не вышла, и называть её
        // разблокированной — обещать работу, которой там нет (миграция 10).
        const unblocked: string[] = [];
        for (const edge of h.store.edgesFrom(node.id, "blocks")) {
          const dependent = h.store.getNode(edge.dst);
          if (
            dependent !== undefined &&
            dependent.status === "open" &&
            dependent.open_blockers === 0 &&
            dependent.anc_blockers === 0
          ) {
            unblocked.push(dependent.id);
          }
        }

        let attribution: AttributionData | undefined;
        if (verdict !== undefined && prepared.plan.kind !== "none") {
          const applied = await applyAttribution(ctx, h, node, prepared.plan, verdict, caveats, probe);
          if ("ok" in applied) {
            // Задача УЖЕ закрыта: отдать ошибку значило бы сказать, что не
            // произошло ничего. Громкая деградация (И2): закрытие состоялось,
            // исход — нет, причина названа. Под --strict это код выхода 6.
            ctx.warn("attribution.failed", `outcome not recorded: ${applied.msg}`);
            attribution = { recorded: false, skipped: applied.msg };
          } else {
            attribution = applied;
          }
        } else if (prepared.plan.kind === "none") {
          const skipped =
            prepared.plan.skipped ??
            (verdict !== undefined ? "could not record the outcome" : undefined);
          if (prepared.plan.warn !== undefined) ctx.warn(...prepared.plan.warn);
          if (skipped !== undefined) attribution = { recorded: false, skipped };
        }

        const holder = lease !== undefined && lease.holder.length > 0 ? lease.holder : h.actor;
        const data: CloseData = {
          id: node.id,
          status: "closed",
          closed_by: holder,
          ...(wasInProgress ? { in_progress_ms: now - node.updated_at } : {}),
          unblocked,
          ...(Object.keys(outcomeAttrs).length > 0 ? { outcome: outcomeAttrs } : {}),
          ...(attribution !== undefined ? { attribution } : {}),
          took_ms: tookMs(t0),
        };
        // Важное событие (§9.5): при sync="auto" фон поднимает обмен через 2 с.
        scheduleBackgroundSync(h);
        return { ok: true, data, meta: { took_ms: data.took_ms } };
      } finally {
        h.close();
      }
    },
    renderHuman: renderCloseHuman,
  };
}
