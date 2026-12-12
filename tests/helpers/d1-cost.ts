import { expect } from "vitest";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { bindingMember } from "./binding-member";

export async function measureD1Query<T>(
  database: D1Database,
  matches: (sql: string) => boolean,
  expectedPlan: RegExp,
  run: (database: D1Database) => Promise<T>,
) {
  const reads: Array<{ sql: string; values: unknown[]; rowsRead: number }> = [];
  const observed = new Proxy(database, {
    get(target, key) {
      if (key !== "prepare") return bindingMember(target, key);
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!matches(sql)) return statement;
        function watch(bound: D1PreparedStatement, values: unknown[]): D1PreparedStatement {
          return new Proxy(bound, {
            get(inner, method) {
              if (method === "bind") return (...parameters: unknown[]) => watch(inner.bind(...parameters), parameters);
              if (method !== "all") return bindingMember(inner, method);
              return async () => {
                const result = await inner.all();
                reads.push({ sql, values, rowsRead: result.meta.rows_read });
                return result;
              };
            },
          });
        }
        return watch(statement, []);
      };
    },
  });
  const result = await run(observed);
  expect(reads).toHaveLength(1);
  const { sql, values, rowsRead } = reads[0]!;
  const plan = await database
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...values)
    .all<{ detail: string }>();
  expect(plan.results.map(({ detail }) => detail).join("\n")).toMatch(expectedPlan);
  expect(rowsRead).toBeGreaterThan(0);
  return { result, rowsRead };
}
