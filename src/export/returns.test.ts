/** `return_checks` on evidence rows (src/chain/returns.ts): both sides of the payment, failure counts unchanged. */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MAINNET } from "../config/index.js";
import { openDb } from "../db/index.js";
import { runExport } from "./index.js";

const T0 = Date.UTC(2026, 11, 21, 7, 20, 0);
const HOUR = 3_600_000;
const tx = (n: number) => "0x" + n.toString(16).padStart(64, "0");

it("evidence rows carry both transactions of a returned payment and the failure count stays", () => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO sellers (id, domain, tier, first_seen_at, last_seen_at) VALUES (1, 'pays-back.example', 'tail', ?, ?)").run(T0, T0);
  db.prepare("INSERT INTO resources (id, seller_id, url, source, raw_json, first_seen_at, last_seen_at) VALUES (1, 1, 'https://pays-back.example/r', 'manual', '{}', ?, ?)").run(T0, T0);
  // Six paid calls put the seller over the evidence-file minimum: four delivered, one unchecked failure, one returned.
  for (let id = 1; id <= 6; id++) {
    db.prepare(
      `INSERT INTO calls (id, intent_id, source, resource_id, seller_id, ts, wallet, quote_amount_atomic, quote_network, reference_price_atomic, paid, amount_paid_atomic, request_json, settlement_count, settlement_tx_hash, outcome)
       VALUES (?, ?, 'buy', 1, 1, ?, '0xwallet', '30000', ?, '30000', 1, '30000', '{}', 1, ?, ?)`,
    ).run(id, `i${id}`, T0 + id * HOUR, MAINNET, tx(id), id > 4 ? "non_delivery" : "ok");
    db.prepare("INSERT INTO settlements (id, call_id, tx_hash, log_index, block_number, block_ts, from_addr, to_addr, value_atomic, source, found_at) VALUES (?, ?, ?, 0, ?, ?, '0xwallet', '0xpayto', '30000', 'chain', ?)").run(id, id, tx(id), id, T0 + id * HOUR, T0);
  }
  db.prepare("INSERT INTO settlement_returns (settlement_id, status, candidates, tx_hash, log_index, block_number, block_ts, value_atomic, window_ms, checked_at) VALUES (6, 'returned', 1, ?, 3, 7, ?, '30000', ?, ?)").run(tx(91), T0 + 6 * HOUR + 1000, HOUR, T0 + 9 * HOUR);

  const out = mkdtempSync(join(tmpdir(), "export-returns-"));
  runExport(db, { network: MAINNET, now: T0 + 10 * HOUR, outDir: out, gitCommit: "test" });
  const ev = JSON.parse(readFileSync(join(out, "evidence", "pays-back.example.json"), "utf8"));
  expect(ev.failures_total).toBe(2);
  expect(ev.samples.map((s: { outcome: string }) => s.outcome)).toEqual(["non_delivery", "non_delivery"]);
  expect(ev.samples[0].return_checks).toEqual([
    {
      status: "returned", amount_usdc: "0.030000", payment_tx_hash: tx(6), return_tx_hash: tx(91), return_basescan_url: `https://basescan.org/tx/${tx(91)}`,
      seconds_after_payment: 1, candidates: 1, window_minutes: 60, checked_at: new Date(T0 + 9 * HOUR).toISOString(),
    },
  ]);
  expect(ev.samples[1].return_checks).toEqual([]);
  expect(readFileSync(join(out, "README.md"), "utf8")).toContain("`return_checks`");
});
