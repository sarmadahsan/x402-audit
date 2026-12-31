/**
 * Did a payment come back? (docs/taxonomy.md "Returned payments", issue #13)
 *
 * Some sellers settle first and send the money back when the call fails. The return is a plain USDC
 * `Transfer(pay-to -> payer, same value)`: nothing in it names the payment it returns, so payer, pay-to, value and
 * time are all there is to match on. That is enough when one payment and one return stand alone, and not enough when
 * two payments of the same price are open at once, so the matcher only links what cannot be linked any other way:
 *
 *   returned         an exact return that can belong to this payment and to no other payment of ours
 *   none_observed    no exact return left for this payment in the window. NOT proof of a loss: the seller may return
 *                    later, from another address, in another amount or off chain
 *   unresolved       a return exists, but it could as well belong to another payment
 *
 * This never changes a call's outcome or a seller's failure rate. "Did the call deliver?" and "did the money come
 * back?" are separate answers. Read-only on chain: nothing here signs or sends a transaction.
 */
import { getAddress, type Address, type Hex } from "viem";
import { MAINNET } from "../config/index.js";
import type { Db } from "../db/index.js";
import { log as defaultLog } from "../log.js";
import { TRANSFER_EVENT, usdcFor } from "./client.js";

export const RETURN_STATUSES = ["returned", "none_observed", "unresolved"] as const;
export type ReturnStatus = (typeof RETURN_STATUSES)[number];
/** The returns seen so far came within a second or two; an hour leaves room for slow ones. */
export const DEFAULT_RETURN_WINDOW_MS = 60 * 60_000;

export interface ChainPoint {
  blockNumber: number;
  logIndex: number;
  /** Block time, ms. */
  ts: number;
}
export interface Payment extends ChainPoint {
  /** settlements.id */
  id: number;
}
export interface ReturnTransfer extends ChainPoint {
  txHash: string;
}
/** A signed call with no settlement on record: it may have settled at any time in between, so a return may be its own. */
export interface UnplacedPayment {
  /** ms, both inclusive: the times at which a return could still belong to this call. */
  from: number;
  to: number;
}
export interface ReturnMatch {
  id: number;
  status: ReturnStatus;
  transfer: ReturnTransfer | null;
  /** Exact returns in the payment's window that no other payment has a sole claim to. */
  candidates: number;
}

const byPosition = (a: ChainPoint, b: ChainPoint) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;
/** Same block is possible (Base blocks are 0.2 s), so order comes from the log position and not from the clock. */
const canReturn = (p: Payment, t: ReturnTransfer, windowMs: number) => byPosition(p, t) < 0 && t.ts - p.ts <= windowMs;

/**
 * Pure. All payments and transfers must share payer, pay-to and value; include payments whose call delivered, since a
 * return may be theirs. A return with a single possible payment is linked to it; that payment then stops competing
 * for the others, which can settle the next one. Whatever is still ambiguous after that stays unresolved. A return that
 * an unplaced payment could own is never linked. Assumes a payment is returned at most once.
 */
export function matchReturns(payments: readonly Payment[], transfers: readonly ReturnTransfer[], windowMs = DEFAULT_RETURN_WINDOW_MS, unplaced: readonly UnplacedPayment[] = []): ReturnMatch[] {
  const sorted = [...payments].sort(byPosition);
  const open = new Set([...transfers].sort(byPosition));
  const linked = new Map<number, ReturnTransfer>();
  for (let progress = true; progress; ) {
    progress = false;
    for (const t of open) {
      if (unplaced.some((u) => u.from <= t.ts && t.ts <= u.to)) continue;
      const claims = sorted.filter((p) => !linked.has(p.id) && canReturn(p, t, windowMs));
      if (claims.length !== 1) continue;
      linked.set(claims[0]!.id, t);
      open.delete(t);
      progress = true;
    }
  }
  return sorted.map((p) => {
    const t = linked.get(p.id);
    if (t) return { id: p.id, status: "returned", transfer: t, candidates: 1 };
    const candidates = [...open].filter((x) => canReturn(p, x, windowMs)).length;
    return { id: p.id, status: candidates > 0 ? "unresolved" : "none_observed", transfer: null, candidates };
  });
}

/** Payments in time order, split wherever the gap is longer than the window: no return can straddle two groups. */
export function groupByWindow<T extends ChainPoint>(payments: readonly T[], windowMs: number): T[][] {
  const groups: T[][] = [];
  for (const p of [...payments].sort(byPosition)) {
    const last = groups.at(-1);
    if (last && p.ts - last.at(-1)!.ts <= windowMs) last.push(p);
    else groups.push([p]);
  }
  return groups;
}

/** The subset of a viem PublicClient used here (a real PublicClient satisfies it; tests pass a fake). */
export interface ReturnsClient {
  getBlockNumber(): Promise<bigint>;
  getBlock(args: { blockNumber: bigint }): Promise<{ timestamp: bigint }>;
  getLogs(args: { address: Address; event: typeof TRANSFER_EVENT; args: { from: Address; to: Address }; fromBlock: bigint; toBlock: bigint }): Promise<
    readonly { transactionHash: Hex | null; logIndex: number | null; blockNumber: bigint | null; args: { value?: bigint | undefined } }[]
  >;
}

export interface CheckReturnsOptions {
  client: ReturnsClient;
  network: string;
  asset?: string;
  windowMs?: number;
  /** Only check payments at most this old, so a regular run does not keep asking for logs the RPC has dropped. */
  maxAgeMs?: number;
  /** Max blocks per eth_getLogs request. */
  maxBlockRange?: bigint;
  now?: () => number;
  log?: Pick<typeof defaultLog, "info" | "warn">;
}
export interface CheckReturnsResult {
  checked: number;
  returned: number;
  none_observed: number;
  unresolved: number;
  /** Groups whose window has not closed yet, or that wait for a call still being resolved; run again later. */
  windowOpen: number;
  /** Groups the RPC could not answer for; nothing is recorded for them. */
  errors: number;
}

interface SettlementRow {
  id: number;
  from_addr: string;
  to_addr: string;
  value_atomic: string;
  block_number: number;
  log_index: number;
  block_ts: number;
  todo: number;
}

/** Looks for returns of every settled `non_delivery` payment not checked yet and writes settlement_returns. */
export async function checkReturns(db: Db, o: CheckReturnsOptions): Promise<CheckReturnsResult> {
  const windowMs = o.windowMs ?? DEFAULT_RETURN_WINDOW_MS;
  const step = o.maxBlockRange ?? 10_000n;
  const now = o.now ?? Date.now;
  const log = o.log ?? defaultLog;
  const token = getAddress(o.asset ?? usdcFor(o.network));
  const out: CheckReturnsResult = { checked: 0, returned: 0, none_observed: 0, unresolved: 0, windowOpen: 0, errors: 0 };

  // Every settlement of ours is loaded, not only the failed calls', and also those tied to no call: they compete for
  // the same returns.
  const rows = db
    .prepare(
      `SELECT s.id, LOWER(s.from_addr) AS from_addr, LOWER(s.to_addr) AS to_addr, s.value_atomic, s.block_number, s.log_index, s.block_ts,
              COALESCE(c.outcome = 'non_delivery' AND r.settlement_id IS NULL, 0) AS todo
         FROM settlements s LEFT JOIN calls c ON c.id = s.call_id LEFT JOIN settlement_returns r ON r.settlement_id = s.id
        WHERE s.source = 'chain' AND s.block_number IS NOT NULL AND s.log_index IS NOT NULL AND s.block_ts IS NOT NULL
          AND (c.quote_network IS NULL OR c.quote_network IN (?, ?))`,
    )
    .all(o.network, o.network === MAINNET ? "base" : "base-sepolia") as SettlementRow[];
  const byKey = new Map<string, SettlementRow[]>();
  for (const r of rows) {
    const k = `${r.from_addr} ${r.to_addr} ${r.value_atomic}`;
    const l = byKey.get(k);
    if (l) l.push(r);
    else byKey.set(k, [r]);
  }

  // Signed calls whose settlement is not on record (still `indeterminate`, or found late). They cannot be placed in
  // block order, so they only block a link. Block times are whole seconds, hence the floor.
  const unplacedByKey = new Map<string, (UnplacedPayment & { pending: boolean })[]>();
  for (const r of db
    .prepare(
      `SELECT LOWER(c.wallet) || ' ' || LOWER(c.quote_pay_to) || ' ' || c.amount_paid_atomic AS k, c.ts, c.valid_before,
              COALESCE(c.outcome = 'indeterminate' AND c.resolve_until > ?, 0) AS pending
         FROM calls c
        WHERE c.paid = 1 AND c.wallet IS NOT NULL AND c.quote_pay_to IS NOT NULL AND c.amount_paid_atomic IS NOT NULL
          AND (c.quote_network IS NULL OR c.quote_network IN (?, ?))
          AND NOT EXISTS (SELECT 1 FROM settlements s WHERE s.call_id = c.id AND s.source = 'chain' AND s.block_number IS NOT NULL AND s.log_index IS NOT NULL AND s.block_ts IS NOT NULL)`,
    )
    .all(now(), o.network, o.network === MAINNET ? "base" : "base-sepolia") as { k: string; ts: number; valid_before: number | null; pending: number }[]) {
    const u = { from: Math.floor(r.ts / 1000) * 1000, to: Math.max(r.ts, (r.valid_before ?? 0) * 1000) + windowMs, pending: r.pending === 1 };
    unplacedByKey.set(r.k, [...(unplacedByKey.get(r.k) ?? []), u]);
  }

  const save = db.prepare(
    `INSERT INTO settlement_returns (settlement_id, status, candidates, tx_hash, log_index, block_number, block_ts, value_atomic, window_ms, checked_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  const oldest = o.maxAgeMs === undefined ? 0 : now() - o.maxAgeMs;
  for (const [key, all] of byKey) {
    const unplaced = unplacedByKey.get(key) ?? [];
    for (const group of groupByWindow(all.map((r) => ({ ...r, blockNumber: r.block_number, logIndex: r.log_index, ts: r.block_ts })), windowMs)) {
      const todo = new Set(group.filter((r) => r.todo && r.ts >= oldest).map((r) => r.id));
      if (todo.size === 0) continue;
      const first = group[0]!;
      const until = group.at(-1)!.ts + windowMs;
      // `buy resolve` is still looking for this call's settlement, which can settle whose return it is. A result is
      // stored once, so wait for it.
      if (unplaced.some((u) => u.pending && u.from <= until && u.to >= first.ts)) {
        out.windowOpen++;
        continue;
      }
      let transfers: ReturnTransfer[] | null;
      try {
        transfers = await findTransfers(o.client, token, first, until, step);
      } catch (e) {
        out.errors++;
        log.warn(`chain returns: ${first.to_addr} from block ${first.block_number} not checked: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      if (!transfers) {
        out.windowOpen++;
        continue;
      }
      const at = now();
      db.transaction(() => {
        for (const m of matchReturns(group, transfers, windowMs, unplaced)) {
          if (!todo.has(m.id)) continue;
          const t = m.transfer;
          save.run(m.id, m.status, m.candidates, t?.txHash ?? null, t?.logIndex ?? null, t?.blockNumber ?? null, t?.ts ?? null, t ? first.value_atomic : null, windowMs, at);
          out.checked++;
          out[m.status]++;
        }
      })();
    }
  }
  return out;
}

/** Exact transfers pay-to -> payer from the first payment's block until the chain passes `until`; null if it has not. */
async function findTransfers(client: ReturnsClient, token: Address, first: SettlementRow, until: number, step: bigint): Promise<ReturnTransfer[] | null> {
  const tsOf = async (n: bigint) => Number((await client.getBlock({ blockNumber: n })).timestamp) * 1000;
  const latest = await client.getBlockNumber();
  if ((await tsOf(latest)) <= until) return null;
  const found: ReturnTransfer[] = [];
  // Walks forward and reads the time off each chunk's last block, so it does not depend on the chain's block time.
  for (let lo = BigInt(first.block_number); lo <= latest; lo += step) {
    const hi = lo + step - 1n < latest ? lo + step - 1n : latest;
    const logs = await client.getLogs({ address: token, event: TRANSFER_EVENT, args: { from: getAddress(first.to_addr), to: getAddress(first.from_addr) }, fromBlock: lo, toBlock: hi });
    for (const l of logs) {
      if (l.args.value !== BigInt(first.value_atomic) || !l.transactionHash || l.blockNumber === null || l.logIndex === null) continue;
      found.push({ txHash: l.transactionHash, logIndex: l.logIndex, blockNumber: Number(l.blockNumber), ts: await tsOf(l.blockNumber) });
    }
    if ((await tsOf(hi)) > until) break;
  }
  return found;
}

export interface CallReturn {
  call_id: number;
  status: ReturnStatus;
  candidates: number;
  value_atomic: string | null;
  payment_tx_hash: string;
  payment_ts: number;
  tx_hash: string | null;
  block_ts: number | null;
  window_ms: number;
  checked_at: number;
}

/** Checked settlements by call, for the export. */
export function returnsByCall(db: Db): Map<number, CallReturn[]> {
  const rows = db
    .prepare(
      `SELECT s.call_id, r.status, r.candidates, r.value_atomic, s.tx_hash AS payment_tx_hash, s.block_ts AS payment_ts, r.tx_hash, r.block_ts, r.window_ms, r.checked_at
         FROM settlement_returns r JOIN settlements s ON s.id = r.settlement_id ORDER BY s.call_id, s.id`,
    )
    .all() as CallReturn[];
  const m = new Map<number, CallReturn[]>();
  for (const r of rows) m.set(r.call_id, [...(m.get(r.call_id) ?? []), r]);
  return m;
}
