import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import UniversalMemory from "./186_UniversalMemory.ts";

const at = "2026-12-25T00:00:00.000Z";

const insertMemory = Effect.fn("insertMemory")(function* (
  id: string,
  scope: { readonly type: string; readonly key: string; readonly pathPrefix: string | null },
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO memories (
      id, scope_type, scope_key, path_prefix, kind, title, summary, body, origin,
      created_at, updated_at
    ) VALUES (
      ${id}, ${scope.type}, ${scope.key}, ${scope.pathPrefix}, 'fact', 'Title', 'Summary', 'Body',
      'inline', ${at}, ${at}
    )
  `;
});

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("186_UniversalMemory", (it) => {
  it.effect("stores only well-formed scopes and keeps them when it runs again", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 186 });

      yield* insertMemory("global", { type: "global", key: "", pathPrefix: null });
      yield* insertMemory("project", { type: "project", key: "repo", pathPrefix: null });
      yield* insertMemory("path", { type: "path", key: "repo", pathPrefix: "apps/web" });
      for (const scope of [
        { type: "global", key: "repo", pathPrefix: null },
        { type: "global", key: "", pathPrefix: "apps/web" },
        { type: "project", key: "", pathPrefix: null },
        { type: "project", key: "repo", pathPrefix: "apps/web" },
        { type: "path", key: "", pathPrefix: "apps/web" },
        { type: "path", key: "repo", pathPrefix: null },
        { type: "path", key: "repo", pathPrefix: "" },
        { type: "team", key: "repo", pathPrefix: null },
      ]) {
        const exit = yield* Effect.exit(insertMemory("malformed", scope));
        assert.isTrue(Exit.isFailure(exit), JSON.stringify(scope));
      }

      yield* UniversalMemory;
      const rows = yield* sql<{ readonly id: string }>`SELECT id FROM memories ORDER BY rowid`;
      assert.deepEqual(
        rows.map((row) => row.id),
        ["global", "project", "path"],
      );
    }),
  );

  it.effect("finds memories by word stem, whole identifier, and part of an identifier", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 186 });
      yield* sql`
        INSERT INTO memories_fts (rowid, title, summary, cues, symbols)
        VALUES (7, 'Billing dates', 'Run billing tests in UTC', 'timezone', 'billing_tz.ts')
      `;
      yield* sql`
        INSERT INTO memories_trigram (rowid, symbols_title) VALUES (7, 'resolveBillingZone')
      `;

      const words = (query: string) =>
        sql`SELECT rowid FROM memories_fts WHERE memories_fts MATCH ${query}`;
      assert.deepEqual(yield* words("date"), [{ rowid: 7 }]);
      assert.deepEqual(yield* words('"billing_tz.ts"'), [{ rowid: 7 }]);
      const substrings = sql`
        SELECT rowid FROM memories_trigram WHERE memories_trigram MATCH '"billingz"'
      `;
      assert.deepEqual(yield* substrings, [{ rowid: 7 }]);

      yield* sql`DELETE FROM memories_trigram WHERE rowid = 7`;
      assert.deepEqual(yield* substrings, []);
    }),
  );
});
