import { describe, expect, it } from "vitest";
import { getAddress, type Address, type Hex } from "viem";
import { MAINNET } from "../config/index.js";
import { openDb, type Db } from "../db/index.js";
import { checkReturns, groupByWindow, matchReturns, type Payment, type ReturnsClient, type ReturnTransfer } from "./returns.js";

const HOUR = 3_600_000;
const T0 = 1_797_837_600_000;
/** Base since November 2026: five blocks a second. */
const tsOf = (block: number) => T0 + Math.floor(block / 5) * 1000;
const pay = (id: number, blockNumber: number, logIndex = 10): Payment => ({ id, blockNumber, logIndex, ts: tsOf(blockNumber) });
const back = (n: number, blockNumber: number, logIndex = 10): ReturnTransfer => ({ txHash: tx(n), blockNumber, logIndex, ts: tsOf(blockNumber) });
const tx = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as Hex;
const statuses = (p: Payment[], t: ReturnTransfer[], w = HOUR) => Object.fromEntries(matchReturns(p, t, w).map((m) => [m.id, m.transfer ? `${m.status} ${Number(m.transfer.txHash)}` : m.status]));

describe("matchReturns", () => {
  it("links an exact return to the only payment it can belong to", () => {
    expect(statuses([pay(1, 100)], [back(91, 107)])).toEqual({ 1: "returned 91" });
  });
  it("reports no observed return", () => {
    expect(statuses([pay(1, 100)], [])).toEqual({ 1: "none_observed" });
  });
  it("leaves two same-priced payments unresolved when one return could be either's", () => {
    const r = matchReturns([pay(1, 100), pay(2, 103)], [back(91, 110)], HOUR);
    expect(r.map((m) => [m.status, m.transfer, m.candidates])).toEqual([["unresolved", null, 1], ["unresolved", null, 1]]);
  });

  it("does not guess even when there are as many returns as payments", () => {
    expect(statuses([pay(1, 100), pay(2, 103)], [back(91, 110), back(92, 111)])).toEqual({ 1: "unresolved", 2: "unresolved" });
  });
  it("uses order: a return between two payments can only be the first one's", () => {
    expect(statuses([pay(1, 100), pay(2, 200)], [back(91, 105)])).toEqual({ 1: "returned 91", 2: "none_observed" });
    expect(statuses([pay(1, 100), pay(2, 200)], [back(91, 105), back(92, 205)])).toEqual({ 1: "returned 91", 2: "returned 92" });
  });
  it("orders by log position inside one block, where the clock cannot", () => {
    expect(statuses([pay(1, 100, 10)], [back(91, 100, 12)])).toEqual({ 1: "returned 91" });
    expect(statuses([pay(1, 100, 10)], [back(91, 100, 8)])).toEqual({ 1: "none_observed" });
  });
  it("counts a return at the edge of the window and not after it", () => {
    expect(statuses([pay(1, 0)], [back(91, 5 * 60)], 60_000)).toEqual({ 1: "returned 91" });
    expect(statuses([pay(1, 0)], [back(91, 5 * 61)], 60_000)).toEqual({ 1: "none_observed" });
  });
  it("does not depend on input order", () => {
    expect(statuses([pay(2, 200), pay(1, 100)], [back(92, 205), back(91, 105)])).toEqual({ 1: "returned 91", 2: "returned 92" });
  });
});

describe("groupByWindow", () => {
  it("splits only where the gap is longer than the window", () => {
    const g = groupByWindow([pay(3, 5 * 200), pay(1, 0), pay(2, 5 * 60)], 60_000);
    expect(g.map((x) => x.map((p) => p.id))).toEqual([[1, 2], [3]]);
  });
});

// ------------------------------------------------------------------ database and chain

const WALLET = getAddress("0x1111111111111111111111111111111111111111");
const PAYTO = getAddress("0x2222222222222222222222222222222222222222");
interface T { n: number; block: number; value: number; from?: Address; to?: Address; logIndex?: number }

function fakeClient(transfers: T[], latest: number) {
  const calls = { getLogs: 0 };
  const client: ReturnsClient = {
    getBlockNumber: async () => BigInt(latest),
    getBlock: async ({ blockNumber }) => ({ timestamp: BigInt(tsOf(Number(blockNumber)) / 1000) }),
    getLogs: async (a) => {
      calls.getLogs++;
      return transfers
        .filter((t) => (t.from ?? PAYTO) === a.args.from && (t.to ?? WALLET) === a.args.to && BigInt(t.block) >= a.fromBlock && BigInt(t.block) <= a.toBlock)
        .map((t) => ({ transactionHash: tx(t.n), logIndex: t.logIndex ?? 10, blockNumber: BigInt(t.block), args: { value: BigInt(t.value) } }));
    },
  };
  return { client, calls };
}

function seed(calls: { id: number; block: number; value?: number; outcome?: string }[]): Db {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO sellers (id, domain, tier, first_seen_at, last_seen_at) VALUES (1, 'pays-back.example', 'tail', ?, ?)").run(T0, T0);
  db.prepare("INSERT INTO resources (id, seller_id, url, source, raw_json, first_seen_at, last_seen_at) VALUES (1, 1, 'https://pays-back.example/r', 'manual', '{}', ?, ?)").run(T0, T0);
  for (const c of calls) {
    const v = String(c.value ?? 30_000);
    db.prepare(
      `INSERT INTO calls (id, intent_id, source, resource_id, seller_id, ts, wallet, quote_amount_atomic, quote_network, paid, amount_paid_atomic, request_json, response_status, settlement_count, settlement_tx_hash, outcome)
       VALUES (?, ?, 'buy', 1, 1, ?, ?, ?, ?, 1, ?, '{}', 400, 1, ?, ?)`,
    ).run(c.id, `i${c.id}`, tsOf(c.block), WALLET, v, MAINNET, v, tx(c.id), c.outcome ?? "non_delivery");
    db.prepare("UPDATE calls SET quote_pay_to = ? WHERE id = ?").run(PAYTO, c.id);
    db.prepare("INSERT INTO settlements (call_id, intent_id, tx_hash, log_index, block_number, block_ts, from_addr, to_addr, value_atomic, source, found_at) VALUES (?, ?, ?, 10, ?, ?, ?, ?, ?, 'chain', ?)").run(
      c.id, `i${c.id}`, tx(c.id), c.block, tsOf(c.block), WALLET, PAYTO, v, T0,
    );
  }
  return db;
}
const LATE = 5 * 3600 * 5;
const quiet = { info() {}, warn() {} } as never;
const stored = (db: Db) =>
  db.prepare("SELECT s.call_id, r.status, r.tx_hash, r.value_atomic FROM settlement_returns r JOIN settlements s ON s.id = r.settlement_id ORDER BY s.call_id").all();

describe("checkReturns", () => {
  it("records the return with its amount and transaction and leaves the outcome alone", async () => {
    const db = seed([{ id: 1, block: 100 }]);
    const { client } = fakeClient([{ n: 91, block: 107, value: 30_000 }], LATE);
    const r = await checkReturns(db, { client, network: MAINNET, log: quiet });
    expect(r).toEqual({ checked: 1, returned: 1, none_observed: 0, unresolved: 0, windowOpen: 0, errors: 0 });
    expect(stored(db)).toEqual([{ call_id: 1, status: "returned", tx_hash: tx(91), value_atomic: "30000" }]);
    expect(db.prepare("SELECT outcome FROM calls").get()).toEqual({ outcome: "non_delivery" });
  });

  it("ignores another amount and a transfer from another address", async () => {
    const db = seed([{ id: 1, block: 100 }]);
    const { client } = fakeClient([{ n: 91, block: 107, value: 29_999 }, { n: 92, block: 108, value: 30_000, from: WALLET, to: PAYTO }], LATE);
    await checkReturns(db, { client, network: MAINNET, log: quiet });
    expect(stored(db)).toEqual([{ call_id: 1, status: "none_observed", tx_hash: null, value_atomic: null }]);
  });

  it("lets a delivered call of the same price compete, but records only the failed one", async () => {
    const db = seed([{ id: 1, block: 100, outcome: "ok" }, { id: 2, block: 103 }]);
    const { client } = fakeClient([{ n: 91, block: 110, value: 30_000 }], LATE);
    await checkReturns(db, { client, network: MAINNET, log: quiet });
    expect(stored(db)).toEqual([{ call_id: 2, status: "unresolved", tx_hash: null, value_atomic: null }]);
  });

  it("keeps different prices apart", async () => {
    const db = seed([{ id: 1, block: 100 }, { id: 2, block: 103, value: 24_500 }]);
    const { client } = fakeClient([{ n: 91, block: 110, value: 30_000 }], LATE);
    await checkReturns(db, { client, network: MAINNET, log: quiet });
    expect(stored(db)).toMatchObject([{ call_id: 1, status: "returned" }, { call_id: 2, status: "none_observed" }]);
  });

  it("does not link a return that a paid call without a known settlement could own", async () => {
    // An `indeterminate` row here is past its resolve window (resolve_until is not set).
    for (const outcome of ["indeterminate", "not_paid"]) {
      const db = seed([{ id: 1, block: 100, outcome }, { id: 2, block: 200 }]);
      db.prepare("DELETE FROM settlements WHERE call_id = 1").run();
      db.prepare("UPDATE calls SET settlement_count = 0, settlement_tx_hash = NULL WHERE id = 1").run();
      const { client } = fakeClient([{ n: 91, block: 210, value: 30_000 }], LATE);
      await checkReturns(db, { client, network: MAINNET, log: quiet });
      expect(stored(db)).toEqual([{ call_id: 2, status: "unresolved", tx_hash: null, value_atomic: null }]);
    }
  });

  it("still links when the call without a settlement came after the return or has another price", async () => {
    const db = seed([{ id: 1, block: 100 }, { id: 2, block: 200, outcome: "indeterminate" }, { id: 3, block: 90, value: 24_500, outcome: "indeterminate" }]);
    db.prepare("DELETE FROM settlements WHERE call_id > 1").run();
    const { client } = fakeClient([{ n: 91, block: 107, value: 30_000 }], LATE);
    await checkReturns(db, { client, network: MAINNET, log: quiet });
    expect(stored(db)).toMatchObject([{ call_id: 1, status: "returned" }]);
  });

  it("waits for a call that is still being resolved, then uses what was found", async () => {
    const db = seed([{ id: 1, block: 100 }, { id: 2, block: 200 }]);
    const s = db.prepare("SELECT * FROM settlements WHERE call_id = 1").get() as { block_number: number; block_ts: number };
    db.prepare("DELETE FROM settlements WHERE call_id = 1").run();
    db.prepare("UPDATE calls SET outcome = 'indeterminate', resolve_until = ? WHERE id = 1").run(T0 + 24 * HOUR);
    const opts = { client: fakeClient([{ n: 91, block: 105, value: 30_000 }, { n: 92, block: 210, value: 30_000 }], LATE).client, network: MAINNET, log: quiet, now: () => T0 + 5 * HOUR };
    expect(await checkReturns(db, opts)).toMatchObject({ checked: 0, windowOpen: 1 });
    db.prepare("INSERT INTO settlements (call_id, tx_hash, log_index, block_number, block_ts, from_addr, to_addr, value_atomic, source, found_at) VALUES (1, ?, 10, ?, ?, ?, ?, '30000', 'chain', ?)").run(tx(1), s.block_number, s.block_ts, WALLET, PAYTO, T0);
    db.prepare("UPDATE calls SET outcome = 'non_delivery' WHERE id = 1").run();
    await checkReturns(db, opts);
    expect(stored(db)).toMatchObject([{ call_id: 1, status: "returned", tx_hash: tx(91) }, { call_id: 2, status: "returned", tx_hash: tx(92) }]);
  });

  it("skips payments older than maxAgeMs without asking the RPC", async () => {
    const db = seed([{ id: 1, block: 100 }]);
    const { client, calls } = fakeClient([], LATE);
    const opts = { client, network: MAINNET, log: quiet, now: () => T0 + 48 * HOUR };
    expect(await checkReturns(db, { ...opts, maxAgeMs: 24 * HOUR })).toMatchObject({ checked: 0, errors: 0 });
    expect(calls.getLogs).toBe(0);
    expect(await checkReturns(db, { ...opts, maxAgeMs: 72 * HOUR })).toMatchObject({ checked: 1 });
  });

  it("waits until the window has closed, then checks each payment once", async () => {
    const db = seed([{ id: 1, block: 100 }]);
    expect(await checkReturns(db, { client: fakeClient([], 200).client, network: MAINNET, log: quiet })).toMatchObject({ checked: 0, windowOpen: 1 });
    expect(stored(db)).toEqual([]);
    expect(await checkReturns(db, { client: fakeClient([], LATE).client, network: MAINNET, log: quiet })).toMatchObject({ checked: 1, windowOpen: 0 });
    const again = fakeClient([], LATE);
    expect(await checkReturns(db, { client: again.client, network: MAINNET, log: quiet })).toMatchObject({ checked: 0 });
    expect(again.calls.getLogs).toBe(0);
  });

  it("records nothing when the RPC refuses the logs", async () => {
    const db = seed([{ id: 1, block: 100 }]);
    const { client } = fakeClient([], LATE);
    client.getLogs = async () => {
      throw new Error("403");
    };
    expect(await checkReturns(db, { client, network: MAINNET, log: quiet })).toMatchObject({ checked: 0, errors: 1 });
    expect(stored(db)).toEqual([]);
  });
});
