import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { applySqliteRuntime, getSqliteRuntimeState } from "@myc/store-sqlite";
import { workspaceSlug } from "./store.ts";

interface Probe {
  readonly state: "ok" | "empty" | "unavailable";
  readonly detail: string;
}

function unavailable(detail: string): Probe {
  return { state: "unavailable", detail };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkFts(db: Database): Probe {
  try {
    const checks = db.query<{ quick_check: string }, []>("PRAGMA quick_check('nodes_fts')").all();
    if (checks.length !== 1 || checks[0]?.quick_check !== "ok") {
      return unavailable(checks.map(({ quick_check }) => quick_check).join("; ") || "FTS5 quick check returned no result");
    }
    db.query("SELECT rowid FROM nodes_fts WHERE nodes_fts MATCH ?1 LIMIT 1").get("mycdiagnosticsprobe");
    return { state: "ok", detail: "FTS5 quick check and MATCH passed" };
  } catch (error) {
    return unavailable(errorText(error));
  }
}

function checkVectorIndex(db: Database, scope: string, dim: number, runtimeFailure?: string): Probe {
  const runtime = getSqliteRuntimeState();
  if (!runtime?.vec.loaded) {
    return unavailable(runtimeFailure ?? runtime?.vec.reason ?? "sqlite-vec is not loaded");
  }
  try {
    applySqliteRuntime(db);
    const table = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'nodes_vec'").get();
    if (table === null) return unavailable("vector index is not initialized; run myc reindex");
    const probe = new Uint8Array(dim);
    probe[0] = 1;
    const found = db.query(`SELECT node_rowid FROM nodes_vec WHERE embedding MATCH vec_int8(?1)
      AND k = 1 AND scope = ?2 AND layer IN (1, 2, 3)`).get(probe, scope);
    return found === null
      ? { state: "empty", detail: "KNN passed; no vectors in this workspace's searchable layers" }
      : { state: "ok", detail: "KNN passed on the workspace index" };
  } catch (error) {
    return unavailable(errorText(error));
  }
}

export async function inspectMcpSearch(
  workspace: { readonly wsDir: string; readonly dbPath: string },
  server: { readonly version: string; readonly profile: string },
  runtimeFailure?: string,
) {
  const { createLocalEmbedder, getModelSpec, isModelPresent } = await import("@myc/embed");
  const slug = workspaceSlug(dirname(workspace.dbPath));
  const scope = slug === "myc" ? "" : slug;
  const model = getModelSpec();
  const modelInstalled = await isModelPresent(model.id).catch(() => false);
  let fts: Probe;
  let index: Probe;
  let sqliteVersion: string | null = null;
  try {
    using db = new Database(workspace.dbPath, { readonly: true });
    sqliteVersion = db.query<{ version: string }, []>("SELECT sqlite_version() AS version").get()?.version ?? null;
    fts = checkFts(db);
    index = checkVectorIndex(db, scope, model.dim, runtimeFailure);
  } catch (error) {
    fts = index = unavailable(`workspace database: ${errorText(error)}`);
  }

  let embedding = unavailable(`model ${model.id} is missing or incomplete; run myc models fetch`);
  if (modelInstalled) {
    const embedder = createLocalEmbedder({ modelId: model.id });
    try {
      await embedder.warmup();
      const result = await embedder.embed("myc search diagnostics", "query");
      embedding = result.vec?.length === model.dim
        ? { state: "ok", detail: "local query embedding passed" }
        : unavailable(`local query embedding failed (${result.reason ?? result.state}); check the ONNX runtime and model`);
    } catch (error) {
      embedding = unavailable(`local query embedding: ${errorText(error)}`);
    } finally {
      await embedder.destroy();
    }
  }
  const extension = getSqliteRuntimeState()?.vec;
  const vector = index.state === "unavailable" || embedding.state === "ok" ? index : embedding;
  return {
    server: { name: "myc", ...server },
    workspace: { slug, root: workspace.wsDir, database: workspace.dbPath, scope, backend: "sqlite" },
    sqlite_version: sqliteVersion,
    fts,
    vector: {
      ...vector,
      index,
      embedding,
      extension_version: extension?.loaded === true ? extension.version : null,
      model: { id: model.id, installed: modelInstalled },
    },
  };
}

export type McpSearchDiagnostics = Awaited<ReturnType<typeof inspectMcpSearch>>;

export function renderMcpSearchDiagnostics(data: McpSearchDiagnostics): string {
  const { server, workspace, fts, vector } = data;
  return [
    `${server.name} MCP ${server.version} · profile ${server.profile}`,
    `Workspace ${workspace.slug} · ${workspace.root}`,
    `Database ${workspace.database} · SQLite ${data.sqlite_version ?? "unavailable"}`,
    `FTS · ${fts.state} · ${fts.detail}`,
    `Vector · ${vector.state} · ${vector.detail}`,
    `Vector index ${vector.index.state} · sqlite-vec ${vector.extension_version ?? "unavailable"}`,
    `Model ${vector.model.id} · ${vector.model.installed ? "installed" : "unavailable"}`,
    `Embedding · ${vector.embedding.state} · ${vector.embedding.detail}`,
  ].join("\n") + "\n";
}
