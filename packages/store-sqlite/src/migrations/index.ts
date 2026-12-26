import type { Migration } from "../migrate.ts";
import { migration001Init } from "./001-init.ts";
import { migration002OplogPending } from "./002-oplog-pending.ts";
import { migration003CodeFiles } from "./003-code-files.ts";
import { migration004CodeDefs } from "./004-code-defs.ts";
import { migration005CodeRefs } from "./005-code-refs.ts";
import { migration006NodesReach } from "./006-nodes-reach.ts";
import { migration007NodesRepo } from "./007-nodes-repo.ts";
import { migration008DigestCache } from "./008-digest-cache.ts";
import { migration009NodesExternalId } from "./009-nodes-external-id.ts";
import { migration010AncBlockers } from "./010-anc-blockers.ts";
import { migration011CodeRefSites } from "./011-code-ref-sites.ts";
import { migration012CodeSearch } from "./012-code-search.ts";
import { migration013NodesExtDup } from "./013-nodes-ext-dup.ts";
import { migration014ReadyNoEpics } from "./014-ready-no-epics.ts";
import { migration015CommentsNotContent } from "./015-comments-not-content.ts";
import { migration016PrivateOwner } from "./016-private-owner.ts";
import { migration017CodeSyntaxRevision } from "./017-code-syntax-revision.ts";

/**
 * Базовый набор миграций SQLite. Версия 1 — вся схема §8.1 целиком,
 * версия 2 — очередь отложенных операций репликации (myc-qie.9),
 * версии 3–5 — таблицы код-интеллекта (S52, 05-code-intelligence.md §4.3),
 * версия 6 — индекс охвата памяти (S58, packages/core/src/reach.ts),
 * версия 7 — индекс охвата репозитория (S59, packages/core/src/repo.ts),
 * версия 8 — таблица кеша дайджестов (S4, packages/core/src/digest-cache.ts),
 * версия 9 — идентичность ввезённого узла по attrs.external_ref, а не по
 * содержимому (myc import-beads на данных cherry),
 * версия 10 — наследование блокеров вниз по parent счётчиком nodes.anc_blockers
 * (memory-atcm254ry6c7: `ready` расходился с `bd ready` на 51 задачу),
 * версия 11 — ссылки с местом и владельцем (memory-e34bfse29jdw): без них у
 * код-интеллекта есть определения, но нет рёбер, то есть нет `callers`,
 * версия 12 — корпус поиска по коду (memory-5nvk1hwcene2): определения и шапки
 * файлов в отдельном FTS5, без которого `myc code symbol` требует ЗНАТЬ имя,
 * версия 13 — разрешитель `nodes.ext_dup` в ux_nodes_external
 * (memory-gemeb3d8wj41): две машины, ввозящие одну запись beads, роняли
 * applyOps на UNIQUE, и синхронизация вставала навсегда,
 * версия 14 — эпик вне очереди `ready` (memory-ghbe6hg7xm9e): отсев встроен
 * в предикат частичного индекса, потому что тот же предикат в запросе стоит
 * чтения строки и ломает бюджет очереди,
 * версия 15 — реплика вне домена идентичности по содержимому
 * (memory-rnavnw2zbf4y): два разных ответа вправе совпасть дословно, и
 * второй падал сырым UNIQUE.
 * Векторные объекты сюда не входят намеренно (решение S26) — см. ./vec.ts.
 */
export const migrations: readonly Migration[] = [
  migration001Init,
  migration002OplogPending,
  migration003CodeFiles,
  migration004CodeDefs,
  migration005CodeRefs,
  migration006NodesReach,
  migration007NodesRepo,
  migration008DigestCache,
  migration009NodesExternalId,
  migration010AncBlockers,
  migration011CodeRefSites,
  migration012CodeSearch,
  migration013NodesExtDup,
  migration014ReadyNoEpics,
  migration015CommentsNotContent,
  migration016PrivateOwner,
  migration017CodeSyntaxRevision,
];

export { migration001Init } from "./001-init.ts";
export { migration002OplogPending } from "./002-oplog-pending.ts";
export { migration003CodeFiles } from "./003-code-files.ts";
export { migration004CodeDefs } from "./004-code-defs.ts";
export { migration005CodeRefs } from "./005-code-refs.ts";
export { migration006NodesReach } from "./006-nodes-reach.ts";
export { migration007NodesRepo } from "./007-nodes-repo.ts";
export { migration008DigestCache } from "./008-digest-cache.ts";
export { migration009NodesExternalId } from "./009-nodes-external-id.ts";
export { migration010AncBlockers } from "./010-anc-blockers.ts";
export { migration011CodeRefSites } from "./011-code-ref-sites.ts";
export { migration012CodeSearch } from "./012-code-search.ts";
export { migration013NodesExtDup } from "./013-nodes-ext-dup.ts";
export { migration014ReadyNoEpics } from "./014-ready-no-epics.ts";
export { migration015CommentsNotContent } from "./015-comments-not-content.ts";
export { migration016PrivateOwner } from "./016-private-owner.ts";
export { migration017CodeSyntaxRevision } from "./017-code-syntax-revision.ts";
export { vecMigration001Init } from "./vec-001-init.ts";
export {
  appliedVectorVersion,
  ensureVectorSchema,
  migrateVectors,
  vectorMigrations,
  VEC_MIGRATIONS_TABLE,
  VEC_DEGRADED_UNAVAILABLE,
  type VectorMigrateOptions,
  type VectorMigrateResult,
} from "./vec.ts";
