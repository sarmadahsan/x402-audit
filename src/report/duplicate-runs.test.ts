/** chain_proxy_duplicate_runs counts in SQL; this checks it against a plain JS walk over the same transfers. */
import { describe, expect, it } from "vitest";
import { MAINNET } from "../config/index.js";
import { openDb } from "../db/index.js";
import { runQuery } from "./queries.js";

const W = 120_000;

describe("chain_proxy_duplicate_runs", () => {
  it("counts followers and runs per pay-to and value exactly as a row-by-row walk does", () => {
    const db = openDb(":memory:");
    const ins = db.prepare("INSERT INTO chain_transfers (network, tx_hash, log_index, block_number, block_ts, from_addr, to_addr, value_atomic) VALUES (?, ?, 0, ?, ?, ?, ?, ?)");
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 * n | 0;
    const groups = new Map<string, { key: string; ts: number[] }>();
    for (let i = 0; i < 3000; i++) {
      const [from, to, value, ts] = [`0xf${rnd(4)}`, `0xt${rnd(3)}`, String(1000 * (1 + rnd(2))), 1_790_000_000_000 + rnd(3000) * 60_000];
      ins.run(MAINNET, `0x${i}`, ts / 1000, ts, from, to, value);
      const g = groups.get(`${from}|${to}|${value}`) ?? { key: `${to}|${value}`, ts: [] };
      g.ts.push(ts);
      groups.set(`${from}|${to}|${value}`, g);
    }
    const want = new Map<string, { followers: number; runs: number }>();
    for (const g of groups.values()) {
      const w = want.get(g.key) ?? { followers: 0, runs: 0 };
      want.set(g.key, w);
      let prevFollows = false;
      g.ts.sort((a, b) => a - b).forEach((t, i) => {
        const follows = i > 0 && t - g.ts[i - 1]! <= W;
        if (follows) w.followers++;
        if (follows && !prevFollows) w.runs++;
        prevFollows = follows;
      });
    }
    for (const [k, w] of want) if (!w.followers) want.delete(k); // the query returns no row for these
    const rows = runQuery<{ pay_to: string; value_atomic: string; followers: number; runs: number }>(db, "chain_proxy_duplicate_runs", { network: MAINNET, since: 0, until: Date.now() + 1e12, window_ms: W });
    const got = new Map(rows.map((r) => [`${r.pay_to}|${r.value_atomic}`, { followers: r.followers, runs: r.runs }]));
    expect(got).toEqual(want);
    // Both kinds are present: runs of one follower and longer ones.
    const sum = [...want.values()].reduce((a, w) => ({ f: a.f + w.followers, r: a.r + w.runs }), { f: 0, r: 0 });
    expect(sum.r).toBeGreaterThan(50);
    expect(sum.f).toBeGreaterThan(sum.r);
  });
});
