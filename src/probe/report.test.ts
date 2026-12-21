import { describe, expect, it } from "vitest";
import { openDb, type Db } from "../db/index.js";
import { probeReport } from "./report.js";
import { insertResource, insertSeller } from "./test-helpers.js";

const T0 = Date.parse("2026-12-01T00:00:00Z");

function seeded(): Db {
  const db = openDb(":memory:");
  const a = insertResource(db, { sellerId: insertSeller(db, "a.example"), url: "https://a.example/x" });
  const b = insertResource(db, { sellerId: insertSeller(db, "b.example"), url: "https://b.example/x" });
  const add = db.prepare(
    `INSERT INTO probes (resource_id, client_identity, round_id, ts, status, amount_atomic, latency_ms, outcome, flags_json, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // Inserted out of time order: the date range must come from the timestamps, not from the row order.
  add.run(a, "B", "r2", T0 + 7_200_000, 402, "30000", 300, "overcharge", '["slow"]', null);
  add.run(a, "A", "r1", T0, 402, "10000", 100, "ok", "[]", null);
  add.run(a, "A", "r2", T0 + 3_600_000, 402, "10000", 200, "ok", "[]", null);
  add.run(b, "A", "r1", T0 + 1000, 404, null, 50, null, "[]", "status 404 | not found");
  add.run(b, "B", "r1", T0 + 2000, null, null, null, "our_error", "[]", "timeout");
  return db;
}

describe("probeReport", () => {
  it("counts, date range, prices, latency and reasons", () => {
    const md = probeReport(seeded());
    expect(md).toContain("- Date range: 2026-12-01T00:00:00Z to 2026-12-01T02:00:00Z");
    expect(md).toContain("- Rounds: 2\n- Probes: 5\n");
    expect(md).toContain("- Client identities used: A, B");
    expect(md).toContain("| a.example | 1 | 3 | 100.0% | $0.01 | $0.01 | $0.03 | 0 | 0 | 0 | 1 | 1 | 200 ms |");
    expect(md).toContain("| b.example | 1 | 2 | 0.0% | - | - | - | 0 | 0 | 0 | 0 | 0 | 50 ms |");
    expect(md).toContain("## Not probeable (1 probes)\n\n| Reason | Probes |\n|---|---:|\n| status 404 | 1 |");
    expect(md).toContain("excluded from everything above): 1");
  });

  it("sinceMs leaves earlier probes out", () => {
    expect(probeReport(seeded(), { sinceMs: T0 + 3_600_000 })).toContain("- Probes: 2\n");
    expect(probeReport(seeded(), { sinceMs: T0 + 86_400_000 })).toContain("No probes recorded since 2026-12-02T00:00:00Z.");
  });

  it("never loads the probes table into memory", () => {
    const db = seeded();
    const loaded: string[] = [];
    const spy = new Proxy(db, {
      get(t, k) {
        if (k !== "prepare") return Reflect.get(t, k, t) as unknown;
        return (sql: string) => {
          const st = t.prepare(sql);
          const all = st.all.bind(st);
          st.all = ((...args: unknown[]) => (loaded.push(sql), all(...args))) as typeof st.all;
          return st;
        };
      },
    });
    probeReport(spy);
    expect(loaded.length).toBeGreaterThan(0);
    expect(loaded.filter((sql) => /\b(FROM|JOIN)\s+probes\b/i.test(sql))).toEqual([]);
  });
});
