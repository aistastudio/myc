import type { Migration } from "../migrate.ts";

/** Unchanged files need a new parse when a language gains or changes AST support. */
export const migration017CodeSyntaxRevision: Migration = {
  version: 17,
  name: "code-syntax-revision",
  sql: "ALTER TABLE code_files ADD COLUMN syntax_key TEXT NOT NULL DEFAULT ''",
  pg: "ALTER TABLE code_files ADD COLUMN syntax_key TEXT COLLATE \"C\" NOT NULL DEFAULT ''",
  objects: [],
  readableFrom: 12,
};
