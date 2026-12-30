/**
 * Statistics stated honestly (docs/taxonomy.md "Audit purchases", "Candidate sellers"): audit rows and young
 * candidate sellers count in their seller's own series and evidence, never in the headline, by_tier or by_category.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { seedDb, NOW, T0 } from "../report/test-helpers.js";
import { runExport } from "./index.js";
import { MAINNET } from "../config/index.js";

function exportOf(db: ReturnType<typeof seedDb>, now = NOW) {
  const out = mkdtempSync(join(tmpdir(), "export-src-"));
  runExport(db, { network: MAINNET, now, outDir: out, gitCommit: "test" });
  const read = (f: string) => JSON.parse(readFileSync(join(out, f), "utf8"));
  return { summary: read("summary.json"), sellers: read("sellers.json"), resources: read("resources.json").resources, evidence: (d: string) => read(`evidence/${d}.json`) };
}

const ins = (db: ReturnType<typeof seedDb>) =>
  db.prepare(`INSERT INTO calls (intent_id, run_id, source, resource_id, seller_id, ts, wallet, quote_amount_atomic, quote_network, reference_price_atomic,
      paid, amount_paid_atomic, request_json, settlement_count, outcome, flags_json) VALUES (?, 1, ?, ?, ?, ?, '0xw', '10000', ?, '10000', 1, '10000', '{}', 1, ?, '[]')`);

describe("export: audit and candidate rows", () => {
  it("audit purchases are in the seller's figures and evidence, not in the headline or by_tier", () => {
    const base = exportOf(seedDb());
    const db = seedDb();
    const add = ins(db);
    for (let k = 0; k < 10; k++) add.run(`aud-${k}`, "audit_disagreement", 1, 1, T0 + 86_400_000 + k, MAINNET, k < 4 ? "non_delivery" : "ok");
    const e = exportOf(db);
    expect(e.summary.denominator_paid_calls).toBe(base.summary.denominator_paid_calls);
    expect(e.summary.count_weighted).toEqual(base.summary.count_weighted);
    expect(e.summary.by_tier).toEqual(base.summary.by_tier);
    expect(e.summary.audit_purchases).toEqual({ audit_disagreement: { paid_calls: 10, sellers: 1 }, audit_demand: { paid_calls: 0, sellers: 0 }, audit_operator: { paid_calls: 0, sellers: 0 } });
    const s1 = e.sellers.sellers.find((s: { domain: string }) => s.domain === "big.example");
    const b1 = base.sellers.sellers.find((s: { domain: string }) => s.domain === "big.example");
    expect(s1.denominator_calls).toBe(b1.denominator_calls + 10);
    expect(s1.failures).toBe(b1.failures + 4);
    expect(s1.audit_purchases).toBe(10);
    expect(s1.source).toBe("discovery");
    const samples = e.evidence("big.example").samples as { source: string }[];
    expect(samples.filter((x) => x.source === "audit_disagreement")).toHaveLength(4);
  });

  it("a user-candidate seller stays out of the headline until its first scheduled purchase is 7 days old", () => {
    const db = seedDb();
    db.prepare("INSERT INTO sellers (id, domain, category, first_seen_at, last_seen_at) VALUES (9, 'new.example', 'data', ?, ?)").run(T0, T0);
    db.prepare("INSERT INTO resources (id, seller_id, url, source, raw_json, first_seen_at, last_seen_at) VALUES (9, 9, 'https://new.example/r', 'user', '{}', ?, ?)").run(T0, T0);
    db.prepare("INSERT INTO candidates (url, host, checks, payments, imported_at, seller_id, resource_id, seller_new, state) VALUES ('https://new.example/r', 'new.example', 12, 1, ?, 9, 9, 1, 'measuring')").run(NOW - 3 * 86_400_000);
    const add = ins(db);
    const first = NOW - 2 * 86_400_000;
    for (let k = 0; k < 6; k++) add.run(`cand-${k}`, "buy", 9, 9, first + k, MAINNET, k < 3 ? "non_delivery" : "ok");
    const young = exportOf(db);
    const base = exportOf(seedDb());
    expect(young.summary.denominator_paid_calls).toBe(base.summary.denominator_paid_calls);
    const s9 = young.sellers.low_sample.find((s: { domain: string }) => s.domain === "new.example");
    expect(s9).toMatchObject({ denominator_calls: 6, failures: 3, source: "user", entered_after_checks: 12, entered_after_payments: 1 });
    // Eight days after its first scheduled purchase it joins the headline.
    const later = exportOf(db, first + 8 * 86_400_000);
    expect(later.summary.denominator_paid_calls).toBe(base.summary.denominator_paid_calls + 6);
  });

  it("breadth purchases count in the headline and the seller's figures, and the growth fields are present", () => {
    const base = exportOf(seedDb());
    const db = seedDb();
    const add = ins(db);
    for (let k = 0; k < 3; k++) add.run(`br-${k}`, "breadth", 1, 1, T0 + 86_400_000 + k, MAINNET, k === 0 ? "non_delivery" : "ok");
    const e = exportOf(db);
    expect(e.summary.denominator_paid_calls).toBe(base.summary.denominator_paid_calls + 3);
    expect(e.summary.count_weighted.failures).toBe(base.summary.count_weighted.failures + 1);
    expect(e.summary.breadth_purchases).toEqual({ paid_calls: 3, sellers: 1 });
    const s1 = e.sellers.sellers.find((s: { domain: string }) => s.domain === "big.example");
    expect(s1.breadth_purchases).toBe(3);
    expect(s1.purchases_by_source.breadth).toBe(3);
    expect(typeof s1.first_buy_at).toBe("string");
    expect(typeof s1.discovered_at).toBe("string");
    expect(e.summary.sellers_measured_trend).toHaveLength(7);
    expect(e.summary.sellers_measured_trend.at(-1).sellers_with_min_calls).toBe(e.summary.sellers_with_min_calls);
    for (const k of ["sellers_below_30", "sellers_new_7d", "unmapped_payees", "unmapped_payee_inflow_30d_usdc", "discovery_last_run"]) expect(k in e.summary).toBe(true);
  });
  const resourceUrl = "https://s3.example/r";
  const addResourceCall = (db: ReturnType<typeof seedDb>, intent: string, ts: number, outcome: string, flags = "[]") =>
    db
      .prepare(
        "INSERT INTO calls (intent_id,run_id,source,resource_id,seller_id,ts,wallet,quote_amount_atomic,quote_network,reference_price_atomic,paid,amount_paid_atomic,request_json,settlement_count,outcome,flags_json) VALUES (?,1,'buy',3,3,?,'0xw','10000',?,'10000',1,'10000','{}',1,?,?)",
      )
      .run(intent, ts, MAINNET, outcome, flags);
  const resourceRowOf = (delivered: { ts: number; outcome?: string; flags?: string }[], failed: number[]) => {
    const db = seedDb();
    db.prepare("DELETE FROM calls").run();
    delivered.forEach((d, k) => addResourceCall(db, `d${k}`, d.ts, d.outcome ?? "ok", d.flags ?? "[]"));
    failed.forEach((ts, k) => addResourceCall(db, `f${k}`, ts, "non_delivery"));
    return exportOf(db).resources.find((r: { url: string }) => r.url === resourceUrl);
  };
  const laterFailureTs = (n: number) => Array.from({ length: n }, (_, k) => NOW - 10_000 + k);

  it("later failures do not move last_delivered_at", () => {
    expect(resourceRowOf([{ ts: NOW - 60_000 }], laterFailureTs(9))).toMatchObject({
      calls: 10,
      failures: 9,
      last_delivered_at: new Date(NOW - 60_000).toISOString(),
    });
  });

  it("several deliveries use the newest last_delivered_at", () => {
    expect(resourceRowOf([{ ts: NOW - 30_000 }, { ts: NOW - 120_000 }], laterFailureTs(8))).toMatchObject({
      calls: 10,
      failures: 8,
      last_delivered_at: new Date(NOW - 30_000).toISOString(),
    });
  });

  it("failures only leave last_delivered_at null", () => {
    expect(resourceRowOf([], laterFailureTs(10))).toMatchObject({ calls: 10, failures: 10, last_delivered_at: null });
    expect(resourceRowOf([], [])).toBeUndefined();
  });

  it("injection outcome sets last_delivered_at when it is the newest denominator call", () => {
    const injTs = NOW - 5_000;
    expect(
      resourceRowOf(
        [
          { ts: NOW - 50_000, outcome: "ok" },
          { ts: injTs, outcome: "injection", flags: '["injection_hit"]' },
        ],
        laterFailureTs(8),
      ),
    ).toMatchObject({
      calls: 10,
      failures: 8,
      last_delivered_at: new Date(injTs).toISOString(),
    });
  });
});
