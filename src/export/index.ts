/**
 * `export`: the public, machine-readable twin of the report, written to public-data/.
 * Fast and hacky by request. Every rate comes from the same named queries and Wilson code as the report
 * (src/report/queries.ts, src/report/compute.ts); nothing here re-derives the methodology.
 * Never writes request bodies, response bodies, validator evidence, or our wallet addresses. (The one derived fact: the
 * declared and received media types of a `format_mismatch` row, which the seller's 402 and its answer show anyone.)
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicToUsd, MAINNET, usdToAtomic } from "../config/index.js";
import type { Db } from "../db/index.js";
import { returnsByCall } from "../chain/returns.js";
import { computeReport, countRate, dollarRate, modeOf } from "../report/compute.js";
import { runQuery, SELLER_WINDOW_CALLS, type QueryParams } from "../report/queries.js";
import { probeReport } from "../probe/report.js";
import { stressCalls, stressReport } from "../stress/index.js";
import { overchargesJson, type OverchargeRow } from "./overcharges.js";
import { extensionsCensus } from "../x402/extensions.js";
import { AUDIT_SOURCES, CALL_SOURCES, HEADLINE_FAILURE_OUTCOMES, MEASURED_SOURCES } from "../taxonomy.js";
import { sellerDenominatorCalls, sellerUniverse, SELLER_TARGET_CALLS } from "../buy/allocate.js";
import { utcDayStart } from "../buy/guard.js";
import { listCandidates } from "../discover/candidates.js";
import { listCorrections } from "../pipeline/corrections.js";
import { listTooExpensive } from "../buy/states.js";

export const SELLER_MIN_CALLS = 30;
export const SELLER_LOW_SAMPLE_MIN_CALLS = 5;
export const RESOURCE_MIN_CALLS = 10;
export const EVIDENCE_PER_SELLER = 25;
/** The rolling window every verdict is computed over (2026-11-02): each seller's most recent paid-denominator calls. */
export const WINDOW_SIZE = SELLER_WINDOW_CALLS;
export const VERDICT_BASIS_NOTE = "verdicts use each seller's most recent 50 paid calls; the market rate is all-time";
const FAILURE_TYPES = ["non_delivery", "overcharge", "duplicate", "wrong_goods"] as const;

export interface ExportOptions {
  network: string;
  now: number;
  outDir: string;
  gitCommit?: string | null;
  /** Scheduled per-call cap that decides which sellers the coverage pool can reach (default LOOP_PER_CALL_USD, else 0.10). */
  scheduledCapAtomic?: bigint;
  /** Breadth per-call cap, for too_expensive.json's breadth_eligible (default BREADTH_MAX_PER_CALL_USD, else 0.50). */
  breadthCapAtomic?: bigint;
}

const num = (v: unknown): number => (v == null ? 0 : Number(v));
const big = (v: unknown): bigint => (v == null || v === "" ? 0n : BigInt(String(v)));
const iso = (ms: number | null | undefined): string | null => (ms ? new Date(ms).toISOString() : null);
const usdc = (atomic: unknown): string | null => (atomic != null && /^\d+$/.test(String(atomic)) ? atomicToUsd(String(atomic)) : null);
const round = (x: number, d = 6): number => Math.round(x * 10 ** d) / 10 ** d;

/** Registrable-domain approximation: lowercase, no port, no "www.", last two labels, or three under a known shared suffix. */
const SHARED_SUFFIXES = ["workers.dev", "pages.dev", "vercel.app", "up.railway.app", "railway.app", "netlify.app", "onrender.com", "herokuapp.com", "fly.dev", "replit.app", "deno.dev", "github.io", "ngrok-free.app", "ngrok.app", "azurewebsites.net", "appspot.com", "web.app", "firebaseapp.com", "co.uk", "com.au", "co.jp", "com.br"];
export function canonicalDomain(domain: string): string {
  const d = domain.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "").replace(/^www\./, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(d)) return d;
  const suffix = SHARED_SUFFIXES.filter((s) => d === s || d.endsWith(`.${s}`)).sort((a, b) => b.length - a.length)[0];
  const keep = suffix ? suffix.split(".").length + 1 : 2;
  return d.split(".").slice(-keep).join(".");
}

function medianOf(hist: { value: bigint; n: number }[]): bigint | null {
  const total = hist.reduce((a, h) => a + h.n, 0);
  if (!total) return null;
  const sorted = [...hist].sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
  // Lower median for an even count, so the result is always a price somebody actually quoted.
  let k = Math.floor((total - 1) / 2);
  for (const h of sorted) {
    if (k < h.n) return h.value;
    k -= h.n;
  }
  return null;
}

/** Markdown tables and "- key: value" bullets from a report, grouped by heading. */
export function markdownTables(md: string): { summary: Record<string, string>; sections: { heading: string; rows: Record<string, string>[] }[] } {
  const clean = (s: string) => s.trim().replace(/\*\*/g, "").replace(/`/g, "");
  const lines = md.split("\n");
  const summary: Record<string, string> = {};
  const sections: { heading: string; rows: Record<string, string>[] }[] = [];
  let heading = "";
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^#{1,6} /.test(l)) { heading = l.replace(/^#+ /, "").trim(); continue; }
    const kv = /^- ([^:]+): (.*)$/.exec(l);
    if (kv && !heading.startsWith("Per") && sections.length === 0) { summary[clean(kv[1]!)] = clean(kv[2]!); continue; }
    if (l.startsWith("|") && lines[i + 1]?.startsWith("|---")) {
      const split = (row: string) => row.replace(/^\|/, "").replace(/\|$/, "").split("|").map(clean);
      const header = split(l);
      const rows: Record<string, string>[] = [];
      i += 2;
      for (; i < lines.length && lines[i]!.startsWith("|"); i++) {
        const cells = split(lines[i]!);
        if (cells[0] === "(none)") continue;
        rows.push(Object.fromEntries(header.map((h, j) => [h, cells[j] ?? ""])));
      }
      i--;
      sections.push({ heading, rows });
    }
  }
  return { summary, sections };
}

export function runExport(db: Db, o: ExportOptions): { files: string[]; sellers: number; lowSample: number; resources: number; evidenceFiles: number } {
  const now = o.now;
  const base: QueryParams = { since: 0, until: now, network: o.network };
  const q = <T>(name: Parameters<typeof runQuery>[1], extra: QueryParams = {}) => runQuery<T>(db, name, { ...base, ...extra });
  const report = computeReport(db, { network: o.network, now });
  const generatedAt = new Date(now).toISOString();
  const gitCommit = o.gitCommit !== undefined ? o.gitCommit : report.reproducibility.git_commit;
  const header = { generated_at: generatedAt, network: o.network, git_commit: gitCommit };

  // ------------------------------------------------------------ summary.json
  const reached = q<{ sellers: number; resources: number }>("buy_reached")[0];
  const runs = q<{ subcommand: string; started_at: number; finished_at: number | null; status: string | null; notes: string | null; last_activity: number | null }>("last_runs");
  // `reason`: why a `skipped` run did not go ahead (the loop's gate that stopped it, from the row's notes); null for
  // every other status. Additive (2026-10-31): before it, nobody outside the server could see which gate had fired.
  const skipReason = (notes: string | null): string | null => {
    if (!notes) return null;
    try {
      const n = JSON.parse(notes) as { reason?: unknown };
      return typeof n.reason === "string" ? n.reason.slice(0, 500) : null;
    } catch {
      return null;
    }
  };
  const lastRun = (sub: string) => {
    const r = runs.find((x) => x.subcommand === sub);
    return r
      ? { started_at: iso(num(r.started_at)), finished_at: iso(r.finished_at == null ? null : num(r.finished_at)), status: r.status, last_activity: iso(r.last_activity == null ? null : num(r.last_activity)), reason: r.status === "skipped" ? skipReason(r.notes) : null }
      : null;
  };
  const h = report.headline;
  const summary = {
    ...header,
    last_updated: generatedAt,
    last_buy_run: lastRun("buy run"),
    last_probe_run: lastRun("probe run"),
    study_window: { first_call: report.meta.date_range.first_call, last_call: report.meta.date_range.last_call },
    denominator_paid_calls: h.count.n,
    count_weighted: { failures: h.count.failures, rate: h.count.rate, wilson_low: h.count.lo, wilson_high: h.count.hi },
    dollar_weighted: {
      denominator_usdc: atomicToUsd(h.dollar.total_atomic),
      failed_usdc: atomicToUsd(h.dollar.failed_atomic),
      rate: h.dollar.rate,
      wilson_low: h.dollar.lo,
      wilson_high: h.dollar.hi,
      effective_n: round(h.dollar.effective_n, 1),
      interval_note: h.dollar.note,
    },
    failures_by_type: report.by_failure_type.map((f) => ({ outcome: f.outcome, n: f.n, share_of_calls: f.share_of_calls, share_of_failures: f.share_of_failures, usdc: atomicToUsd(f.dollars_atomic), resolved_late: f.resolved_late })),
    sellers_reached: num(reached?.sellers),
    resources_reached: num(reached?.resources),
    sellers_with_min_calls: null as number | null,
    usdc_spent: atomicToUsd(report.meta.spend_by_source.reduce((a, s) => a + big(s.settled_atomic), 0n)),
    usdc_signed: report.meta.spend_usdc,
    usdc_spent_by_source: report.meta.spend_by_source.map((s) => ({ source: s.source, paid_calls: s.paid_calls, spent_usdc: s.spent_usdc, settled_usdc: s.settled_usdc })),
    outside_denominator: { our_error: h.excluded.our_error, indeterminate: h.excluded.indeterminate, not_paid: h.excluded.not_paid, unclassified: h.excluded.unclassified, unpaid_overcharge: h.excluded.unpaid_overcharge, unpaid_overcharge_exposure_usdc: atomicToUsd(h.excluded.exposure_atomic) },
    flagged_injection: h.flagged.injection,
    format_mismatch_calls: num(q<{ n: number }>("headline_format_mismatch")[0]?.n),
    overcharge_sensitivity: h.sensitivity.map((r) => ({ min_ratio: r.min_ratio, overcharge_kept: r.overcharge_kept, overcharge_dropped: r.overcharge_dropped, rate: r.count.rate, wilson_low: r.count.lo, wilson_high: r.count.hi, dollar_rate: r.dollar_rate })),
    by_tier: report.by_tier.map((g) => ({ tier: g.key, n: g.n, failures: g.failures, rate: g.count.rate, wilson_low: g.count.lo, wilson_high: g.count.hi, dollar_rate: g.dollar.rate })),
    by_category: report.by_category.map((g) => ({ category: g.key, n: g.n, failures: g.failures, rate: g.count.rate, wilson_low: g.count.lo, wilson_high: g.count.hi, dollar_rate: g.dollar.rate })),
    audit_purchases: Object.fromEntries(
      AUDIT_SOURCES.map((src) => {
        const r = q<{ source: string; paid_calls: number; sellers: number }>("audit_purchases_by_source").find((x) => x.source === src);
        return [src, { paid_calls: num(r?.paid_calls), sellers: num(r?.sellers) }];
      }),
    ) as Record<string, { paid_calls: number; sellers: number }>,
    ...growthFields(db, o),
    window_size: WINDOW_SIZE,
    verdict_basis_note: VERDICT_BASIS_NOTE,
  };

  // ------------------------------------------------------------ sellers.json
  type RateAgg = { n: number; failures: number; w_sum: string; w_failed: string; w_sumsq: number };
  const sellerRates = q<RateAgg & { seller_id: number }>("buy_sellers_min_calls", { min_calls: SELLER_LOW_SAMPLE_MIN_CALLS });
  const ftRows = q<{ seller_id: number; outcome: string; n: number }>("buy_seller_failure_types");
  // Usable answers in another format than declared (issue 40): delivered, counted apart from the failures.
  const fmtRows = new Map<number, { calls: number; last_ts: string | null; by_type: { declared: string | null; received: string | null; calls: number }[] }>();
  for (const r of q<{ seller_id: number; declared: string | null; received: string | null; n: number; last_ts: number }>("buy_seller_format_mismatch")) {
    const id = num(r.seller_id);
    const m = fmtRows.get(id) ?? { calls: 0, last_ts: null, by_type: [] };
    m.calls += num(r.n);
    const t = iso(num(r.last_ts));
    if (t && (!m.last_ts || t > m.last_ts)) m.last_ts = t;
    m.by_type.push({ declared: r.declared ?? null, received: r.received ?? null, calls: num(r.n) });
    fmtRows.set(id, m);
  }
  const quoteRows = q<{ seller_id: number; resource_id: number; quote_atomic: string; n: number }>("buy_denominator_quotes");
  const meta = new Map(q<{ seller_id: number; domain: string; tier: string | null; category: string | null; volume_30d_atomic: string | null; volume_30d_source: string | null; volume_30d_computed_at: number | null; bazaar_listings: number; last_seen_ts: number }>("seller_meta").map((m) => [num(m.seller_id), m]));
  const payTos = new Map<number, string[]>();
  for (const r of q<{ seller_id: number; pay_to: string }>("seller_pay_tos")) {
    const l = payTos.get(num(r.seller_id)) ?? [];
    l.push(r.pay_to);
    payTos.set(num(r.seller_id), l);
  }
  const typesOf = (rows: { outcome: string; n: number }[]) => Object.fromEntries(FAILURE_TYPES.map((t) => [t, num(rows.find((r) => r.outcome === t)?.n)]));
  const histBy = <K>(key: (r: (typeof quoteRows)[number]) => K) => {
    const m = new Map<K, { value: bigint; n: number }[]>();
    for (const r of quoteRows) {
      const l = m.get(key(r)) ?? [];
      l.push({ value: big(r.quote_atomic), n: num(r.n) });
      m.set(key(r), l);
    }
    return m;
  };
  const sellerHist = histBy((r) => num(r.seller_id));
  const auditBySeller = new Map<number, Record<string, number>>();
  for (const r of q<{ seller_id: number; source: string; paid_calls: number }>("audit_purchases_by_seller")) {
    const m = auditBySeller.get(num(r.seller_id)) ?? {};
    m[r.source] = num(r.paid_calls);
    auditBySeller.set(num(r.seller_id), m);
  }
  const candidateSellers = new Map(q<{ seller_id: number; imported_at: number; checks: number; payments: number }>("candidate_sellers").map((r) => [num(r.seller_id), r]));
  const discovery = new Map((db.prepare("SELECT s.id, COALESCE(d.discovered_at, s.first_seen_at) at, d.source FROM sellers s LEFT JOIN seller_discovery d ON d.seller_id = s.id").all() as { id: number; at: number; source: string | null }[]).map((r) => [r.id, r]));
  const firstBuy = new Map((db.prepare(`SELECT seller_id, MIN(ts) t FROM calls WHERE paid = 1 AND source IN (${MEASURED_SOURCES.map(() => "?").join(",")}) GROUP BY seller_id`).all(...MEASURED_SOURCES) as { seller_id: number; t: number }[]).map((r) => [r.seller_id, r.t]));
  const bySource = new Map<number, Record<string, number>>();
  for (const r of db.prepare(`SELECT seller_id, source, COUNT(*) n FROM calls WHERE paid = 1 AND source IN (${MEASURED_SOURCES.map(() => "?").join(",")}) GROUP BY 1, 2`).all(...MEASURED_SOURCES) as { seller_id: number; source: string; n: number }[]) {
    const m = bySource.get(r.seller_id) ?? {};
    m[r.source] = r.n;
    bySource.set(r.seller_id, m);
  }

  // The rolling window (`window` on every seller row and evidence header): the seller's most recent WINDOW_SIZE
  // paid-denominator rows, from the same series as the all-time figures, with the same Wilson code.
  const windowRows = new Map<number, { outcome: string; failed: number; ts: number }[]>();
  for (const r of q<{ seller_id: number; outcome: string; failed: number; ts: number }>("buy_seller_window")) {
    const l = windowRows.get(num(r.seller_id)) ?? [];
    l.push({ outcome: r.outcome, failed: num(r.failed), ts: num(r.ts) });
    windowRows.set(num(r.seller_id), l);
  }
  const windowOf = (id: number) => windowBlock(windowRows.get(id) ?? []);

  const sellerRows = sellerRates.map((r) => {
    const id = num(r.seller_id);
    const m = meta.get(id)!;
    const c = countRate(num(r.failures), num(r.n));
    const d = dollarRate(big(r.w_sum), big(r.w_failed), num(r.w_sumsq));
    const median = medianOf(sellerHist.get(id) ?? []);
    return {
      seller_id: id,
      domain: m.domain,
      canonical_domain: canonicalDomain(m.domain),
      tier: m.tier,
      category: m.category,
      denominator_calls: c.n,
      failures: c.failures,
      failure_rate: c.rate,
      wilson_low: c.lo,
      wilson_high: c.hi,
      failures_by_type: typesOf(ftRows.filter((x) => num(x.seller_id) === id)),
      format_mismatch: fmtRows.get(id) ?? { calls: 0, last_ts: null, by_type: [] },
      dollar_weighted_rate: d.rate,
      median_quote_usdc: median == null ? null : atomicToUsd(median),
      last_seen: iso(num(m.last_seen_ts)),
      onchain_inflow_30d_usdc: m.volume_30d_source === "chain" ? usdc(m.volume_30d_atomic) : null,
      onchain_inflow_computed_at: m.volume_30d_source === "chain" ? iso(num(m.volume_30d_computed_at)) : null,
      pay_to_addresses: payTos.get(id) ?? [],
      bazaar_listing_count: num(m.bazaar_listings),
      audit_purchases: Object.values(auditBySeller.get(id) ?? {}).reduce((a, n) => a + n, 0),
      audit_purchases_by_source: Object.fromEntries(AUDIT_SOURCES.map((src) => [src, auditBySeller.get(id)?.[src] ?? 0])),
      breadth_purchases: bySource.get(id)?.[CALL_SOURCES.BREADTH] ?? 0,
      purchases_by_source: Object.fromEntries(MEASURED_SOURCES.map((src) => [src, bySource.get(id)?.[src] ?? 0])),
      discovered_at: iso(discovery.get(id)?.at),
      first_buy_at: iso(firstBuy.get(id)),
      window: windowOf(id),
      ...(() => {
        const c = candidateSellers.get(id);
        return c
          ? { source: "user" as const, entered_at: iso(num(c.imported_at)), entered_after_checks: num(c.checks), entered_after_payments: num(c.payments) }
          : { source: discovery.get(id)?.source === "seed" ? ("seed" as const) : ("discovery" as const) };
      })(),
    };
  });
  const bySort = (a: (typeof sellerRows)[number], b: (typeof sellerRows)[number]) => b.failure_rate - a.failure_rate || b.denominator_calls - a.denominator_calls || a.domain.localeCompare(b.domain);
  const main = sellerRows.filter((s) => s.denominator_calls >= SELLER_MIN_CALLS).sort(bySort);
  const low = sellerRows.filter((s) => s.denominator_calls < SELLER_MIN_CALLS).sort(bySort).map((s) => ({ ...s, low_sample: true }));
  summary.sellers_with_min_calls = main.length;
  // Today's point of the trend is the figure above, so the two never disagree.
  const trend = summary.sellers_measured_trend;
  if (trend.length) trend[trend.length - 1]!.sellers_with_min_calls = main.length;
  const sellersJson = { ...header, min_calls: SELLER_MIN_CALLS, low_sample_min_calls: SELLER_LOW_SAMPLE_MIN_CALLS, sellers: main, low_sample: low };

  // ---------------------------------------------------------- resources.json
  const resRates = q<RateAgg & { resource_id: number }>("buy_resources_min_calls", { min_calls: RESOURCE_MIN_CALLS });
  const resFt = q<{ resource_id: number; outcome: string; n: number }>("buy_resource_failure_types");
  const resMeta = new Map(q<{ resource_id: number; url: string; method: string; domain: string; listed_atomic: string | null }>("resource_meta").map((r) => [num(r.resource_id), r]));
  const resHist = histBy((r) => num(r.resource_id));
  const resources = resRates
    .map((r) => {
      const id = num(r.resource_id);
      const m = resMeta.get(id)!;
      const hist = resHist.get(id) ?? [];
      const mode = modeOf(hist);
      const max = hist.reduce<bigint | null>((a, x) => (a == null || x.value > a ? x.value : a), null);
      const listed = m.listed_atomic && /^\d+$/.test(m.listed_atomic) ? BigInt(m.listed_atomic) : null;
      const c = countRate(num(r.failures), num(r.n));
      return {
        url: m.url,
        method: m.method,
        seller: m.domain,
        listed_price_usdc: listed == null ? null : atomicToUsd(listed),
        modal_quote_usdc: mode == null ? null : atomicToUsd(mode),
        max_quote_usdc: max == null ? null : atomicToUsd(max),
        overcharge_ratio: listed && max != null ? round(Number(max) / Number(listed), 4) : null,
        calls: c.n,
        failures: c.failures,
        failure_rate: c.rate,
        wilson_low: c.lo,
        wilson_high: c.hi,
        failures_by_type: typesOf(resFt.filter((x) => num(x.resource_id) === id)),
      };
    })
    .sort((a, b) => b.failure_rate - a.failure_rate || b.calls - a.calls || a.url.localeCompare(b.url));
  const resourcesJson = { ...header, min_calls: RESOURCE_MIN_CALLS, resources };

  // ------------------------------------------------------------ evidence/
  const explorer = o.network === MAINNET ? "https://basescan.org/tx/" : "https://sepolia.basescan.org/tx/";
  const vf = new Map<number, { validator: string; reason: string | null }[]>();
  for (const v of q<{ call_id: number; validator: string; reason: string | null }>("validator_failures")) {
    const l = vf.get(num(v.call_id)) ?? [];
    l.push({ validator: v.validator, reason: v.reason });
    vf.set(num(v.call_id), l);
  }
  // Corrections (docs/taxonomy.md "Corrections"): each evidence row carries its latest correction, and every seller's
  // evidence file lists all of its corrections, so a re-scored row stays visible after it has left the failure samples.
  const correctionRows = listCorrections(db);
  const latestCorrection = new Map<number, (typeof correctionRows)[number]>();
  const correctionsBySeller = new Map<number, unknown[]>();
  const publicCorrection = (k: (typeof correctionRows)[number]) => ({
    kind: k.kind,
    at: iso(num(k.ts)),
    reason: k.reason,
    note: k.note,
    old_reference_price_usdc: usdc(k.old_reference_atomic),
    new_reference_price_usdc: usdc(k.new_reference_atomic),
    old_outcome: k.old_outcome,
    new_outcome: k.new_outcome,
    evidence: k.evidence_json ? (JSON.parse(k.evidence_json) as unknown) : null,
  });
  for (const k of correctionRows) {
    if (!latestCorrection.has(num(k.call_id))) latestCorrection.set(num(k.call_id), k);
    const tx = k.tx_hash && /^0x[0-9a-fA-F]{64}$/.test(k.tx_hash) ? k.tx_hash : null;
    const l = correctionsBySeller.get(num(k.seller_id)) ?? [];
    l.push({ ...publicCorrection(k), call_timestamp: iso(num(k.call_ts)), resource: k.url, method: k.method, settlement_tx_hash: tx, basescan_url: tx ? explorer + tx : null });
    correctionsBySeller.set(num(k.seller_id), l);
  }
  const returns = returnsByCall(db);
  const samples = new Map<number, unknown[]>();
  for (const s of q<{ call_id: number; seller_id: number; outcome: string; ts: number; url: string; method: string; source: string; quote_atomic: string | null; reference_atomic: string | null; reference_source: string | null; http_status: number | null; tx_hash: string | null }>("buy_failure_samples")) {
    if (!HEADLINE_FAILURE_OUTCOMES.has(s.outcome as never)) continue;
    const l = samples.get(num(s.seller_id)) ?? [];
    if (l.length >= EVIDENCE_PER_SELLER) continue;
    const tx = s.tx_hash && /^0x[0-9a-fA-F]{64}$/.test(s.tx_hash) ? s.tx_hash : null;
    const k = latestCorrection.get(num(s.call_id));
    l.push({
      correction: k ? publicCorrection(k) : null,
      outcome: s.outcome,
      source: s.source,
      timestamp: iso(num(s.ts)),
      resource: s.url,
      method: s.method,
      quote_usdc: usdc(s.quote_atomic),
      reference_price_usdc: usdc(s.reference_atomic),
      reference_source: s.reference_source,
      http_status: s.http_status,
      validator_failures: vf.get(num(s.call_id)) ?? [],
      settlement_tx_hash: tx,
      basescan_url: tx ? explorer + tx : null,
      return_checks: (returns.get(num(s.call_id)) ?? []).map((r) => ({
        status: r.status,
        amount_usdc: usdc(r.value_atomic),
        payment_tx_hash: r.payment_tx_hash,
        return_tx_hash: r.tx_hash,
        return_basescan_url: r.tx_hash ? explorer + r.tx_hash : null,
        seconds_after_payment: r.block_ts === null ? null : (num(r.block_ts) - num(r.payment_ts)) / 1000,
        candidates: num(r.candidates),
        window_minutes: num(r.window_ms) / 60_000,
        checked_at: iso(num(r.checked_at)),
      })),
    });
    samples.set(num(s.seller_id), l);
  }

  // ------------------------------------------------------- stress / probe
  const stressMd = markdownTables(stressReport(db));
  const probeMd = markdownTables(probeReport(db));
  // Per-intent and per-call records behind the tables (2026-11-25, x402-foundation/x402#4367): the signed nonce, and
  // each settlement's transaction hash, block, pay-to, value and chain nonce, so every count in the tables is checkable
  // on-chain. The payer is not written (see the file comment); it is the `from` of the transfer in the named transaction.
  // One snapshot for the calls, their settlements and the per-intent counts: the loop may commit a settlement meanwhile.
  const stress = db.transaction(() => stressCalls(db, explorer))();
  const stressJson = {
    ...header,
    summary: report.stress,
    tables: stressMd.sections,
    intents: stress.intents,
    calls: stress.calls,
    // What each resource's latest 402 declares (since 2026-12-10), over resources with a 402 recorded in the last 7 days.
    extensions_census: extensionsCensus(db, Date.parse(generatedAt) - 7 * 86_400_000),
    verification: {
      usdc_contract: o.network === MAINNET ? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" : null,
      how: "For a call, read the transaction in each settlement's tx_hash: the AuthorizationUsed(authorizer, nonce) event in it with nonce equal to the call's signed_nonce is followed at the next log index by the USDC Transfer from that authorizer to the call's pay-to for the call's value. That pair, matched by log position, is the proof of settlement; a transaction can carry two authorizations from one payer, so the sender alone does not say which transfer is this call's. authorizationState(authorizer, signed_nonce) on the USDC contract is only a first check: it turns true once the nonce was consumed, by a settlement or by a cancellation (AuthorizationCanceled), and never turns back, so false proves no settlement and true alone does not prove one. Two settlements on one intent with two different signed nonces are two signatures by the client; one nonce cannot be used twice. The tables' settlements column counts distinct tx_hash per intent.",
    },
  };
  const probeJson = { ...header, summary: report.probes, report_summary: probeMd.summary, tables: probeMd.sections };

  // ------------------------------------------------- candidates / too_expensive
  // A queued candidate whose first purchase has landed reads as `measuring` (computed here; the export writes nothing).
  const boughtResources = new Set((db.prepare("SELECT DISTINCT resource_id FROM calls WHERE paid = 1").all() as { resource_id: number }[]).map((r) => r.resource_id));
  const candRes = new Map((db.prepare("SELECT url, resource_id FROM candidates").all() as { url: string; resource_id: number | null }[]).map((r) => [r.url, r.resource_id]));
  const candidatesJson = {
    ...header,
    note: "Resources users checked or paid through the index that we had never measured, imported from GET /v1/candidates and probed once without paying.",
    states: { queued: "queued for measurement", too_expensive: "quotes above the per-call cap; never bought", not_x402: "did not answer 402 with a Base exact option", measuring: "first purchase landed; in the seller's own series" },
    candidates: listCandidates(db).map((c) => {
      const rid = candRes.get(c.url);
      const state = c.state === "queued" && rid != null && boughtResources.has(rid) ? "measuring" : c.state;
      return {
        url: c.url,
        host: c.host,
        state: state ?? "pending_probe",
        quoted_usdc: usdc(c.quoted_atomic),
        checks: c.checks,
        payments: c.payments,
        first_seen: c.first_seen,
        last_seen: c.last_seen,
        imported_at: iso(c.imported_at),
        probed_at: iso(c.probed_at),
        new_seller: c.seller_new === 1,
      };
    }),
  };
  const tooExpensiveJson = {
    ...header,
    note: "Resources whose quote is above the per-call cap that applies to them (scheduled runs, audits, or the seller's own cap in config/expensive-sellers.yaml). Recorded and never bought.",
    resources: listTooExpensive(db).map((r) => ({
      url: r.url,
      method: r.method,
      seller: r.domain,
      quoted_usdc: usdc(r.quoted_atomic),
      cap_usdc: usdc(r.cap_atomic),
      basis: r.basis,
      recorded_at: iso(r.updated_at),
      breadth_eligible: r.quoted_atomic != null && /^\d+$/.test(r.quoted_atomic) && BigInt(r.quoted_atomic) <= breadthCap(o),
    })),
  };

  // ------------------------------------------------------------ overcharges
  // Each corrected row carries its correction: sellers under the evidence-file minimum have no file to point to.
  const overcharges = { ...header, ...overchargesJson(q<OverchargeRow>("buy_overcharge_rows"), explorer, (id) => {
    const k = latestCorrection.get(num(id));
    return k ? publicCorrection(k) : null;
  }) };

  // ------------------------------------------------------------ write
  const out = resolve(o.outDir);
  const files: Record<string, unknown> = {
    "summary.json": summary,
    "sellers.json": sellersJson,
    "resources.json": resourcesJson,
    "stress.json": stressJson,
    "probe.json": probeJson,
    "candidates.json": candidatesJson,
    "too_expensive.json": tooExpensiveJson,
    "overcharges.json": overcharges,
  };
  const safeName = (d: string) => d.toLowerCase().replace(/[^a-z0-9.-]/g, "_");
  for (const s of [...main, ...low]) {
    files[`evidence/${safeName(s.domain)}.json`] = {
      ...header, domain: s.domain, seller_id: s.seller_id, failures_total: s.failures, shown: (samples.get(s.seller_id) ?? []).length, window: s.window, samples: samples.get(s.seller_id) ?? [],
      corrections_total: (correctionsBySeller.get(s.seller_id) ?? []).length, corrections: correctionsBySeller.get(s.seller_id) ?? [],
    };
  }

  // Refuse to publish any of our wallet addresses.
  const wallets = q<{ wallet: string }>("our_wallets").map((w) => w.wallet).filter(Boolean);
  const texts = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, JSON.stringify(v, null, 2) + "\n"]));
  for (const [k, t] of Object.entries(texts)) {
    const lower = t.toLowerCase();
    const hit = wallets.find((w) => lower.includes(w));
    if (hit) throw new Error(`export: ${k} would contain one of our wallet addresses; nothing written`);
  }

  mkdirSync(join(out, "evidence"), { recursive: true });
  // Evidence files for sellers that dropped out of the export are removed.
  for (const f of readdirSync(join(out, "evidence"))) if (!(`evidence/${f}` in texts)) rmSync(join(out, "evidence", f));
  for (const [k, t] of Object.entries(texts)) writeFileSync(join(out, k), t);
  writeFileSync(join(out, "README.md"), README);
  return { files: [...Object.keys(texts), "README.md"], sellers: main.length, lowSample: low.length, resources: resources.length, evidenceFiles: main.length + low.length };
}

export interface WindowBlock {
  size: number;
  calls: number;
  failures: number;
  failure_rate: number | null;
  wilson_low: number | null;
  wilson_high: number | null;
  by_type: Record<(typeof FAILURE_TYPES)[number], number>;
  first_ts: string | null;
  last_ts: string | null;
  last_failure_ts: string | null;
}

/**
 * The rolling-window figures from a seller's most recent paid-denominator rows (newest first, at most WINDOW_SIZE):
 * count, failures, rate and 95% Wilson interval exactly as the all-time figures (countRate), failures by type, and the
 * window's oldest, newest and newest-failure timestamps. Rate and interval are null with no calls.
 */
export function windowBlock(rows: readonly { outcome: string; failed: number; ts: number }[]): WindowBlock {
  const w = [...rows].sort((a, b) => b.ts - a.ts).slice(0, WINDOW_SIZE);
  const failures = w.filter((r) => r.failed === 1);
  const c = w.length ? countRate(failures.length, w.length) : null;
  const byType = Object.fromEntries(FAILURE_TYPES.map((t) => [t, failures.filter((r) => r.outcome === t).length])) as WindowBlock["by_type"];
  return {
    size: WINDOW_SIZE,
    calls: w.length,
    failures: failures.length,
    failure_rate: c?.rate ?? null,
    wilson_low: c?.lo ?? null,
    wilson_high: c?.hi ?? null,
    by_type: byType,
    first_ts: w.length ? iso(w[w.length - 1]!.ts) : null,
    last_ts: w.length ? iso(w[0]!.ts) : null,
    last_failure_ts: failures.length ? iso(failures[0]!.ts) : null,
  };
}

const envUsd = (name: string, d: number): bigint => {
  const v = Number(process.env[name]);
  return usdToAtomic(Number.isFinite(v) && v > 0 ? v : d);
};
const breadthCap = (o: ExportOptions): bigint => o.breadthCapAtomic ?? envUsd("BREADTH_MAX_PER_CALL_USD", 0.5);

/** The growth fields of summary.json (Prompt 0e): coverage pool, new sellers, the measured trend, discovery, breadth. */
function growthFields(db: Db, o: ExportOptions) {
  const now = o.now;
  const cap = o.scheduledCapAtomic ?? envUsd("LOOP_PER_CALL_USD", 0.1);
  const below = sellerUniverse(db, { network: o.network, capAtomic: cap, now }).filter((s) => s.eligible.length > 0 && s.calls < SELLER_TARGET_CALLS).length;
  // New to the universe: first seen in the last 7 days and after the initial crawl (the first `discover run`).
  const newSellers = (db
    .prepare("SELECT COUNT(*) n FROM sellers WHERE first_seen_at >= ? AND first_seen_at > COALESCE((SELECT MIN(finished_at) FROM runs WHERE subcommand = 'discover run' AND status = 'ok'), 0)")
    .get(now - 7 * 86_400_000) as { n: number }).n;
  // Sellers at 30 or more denominator calls at the end of each of the last seven UTC days (today: now).
  const trend: { date: string; sellers_with_min_calls: number }[] = [];
  for (let k = 6; k >= 0; k--) {
    const end = k === 0 ? now : utcDayStart(now) - (k - 1) * 86_400_000 - 1;
    const n = [...sellerDenominatorCalls(db, end).values()].filter((c) => c >= SELLER_TARGET_CALLS).length;
    trend.push({ date: new Date(end).toISOString().slice(0, 10), sellers_with_min_calls: n });
  }
  const last = db.prepare("SELECT value FROM meta WHERE key = 'discover_refresh_last'").get() as { value: string } | undefined;
  let discovery: Record<string, unknown> | null = null;
  if (last) {
    try {
      const r = JSON.parse(last.value) as { finishedAt: number; newSellers: number; probeSetAdded: number; bazaar: { unique: number } | null; seeds: { added: number }; chain: { newUnmapped: number; facilitators: number; sampled: number } | null; errors: string[] };
      discovery = { finished_at: iso(r.finishedAt), new_sellers: r.newSellers, probe_set_added: r.probeSetAdded, bazaar_resources: r.bazaar?.unique ?? null, seed_sellers_added: r.seeds.added, new_unmapped_payees: r.chain?.newUnmapped ?? null, facilitators: r.chain?.facilitators ?? null, receipts_sampled: r.chain?.sampled ?? null, errors: r.errors };
    } catch {
      discovery = null;
    }
  }
  const breadth = db.prepare(`SELECT COUNT(*) paid_calls, COUNT(DISTINCT seller_id) sellers FROM calls WHERE source = '${CALL_SOURCES.BREADTH}' AND paid = 1`).get() as { paid_calls: number; sellers: number };
  const unmapped = db.prepare("SELECT COUNT(*) n, COUNT(inflow_30d_atomic) measured FROM unmapped_payees WHERE matched_seller_id IS NULL AND network = ?").get(o.network) as { n: number; measured: number };
  let inflow = 0n;
  for (const r of db.prepare("SELECT inflow_30d_atomic a FROM unmapped_payees WHERE matched_seller_id IS NULL AND network = ? AND inflow_30d_atomic GLOB '[0-9]*'").all(o.network) as { a: string }[]) inflow += BigInt(r.a);
  return {
    sellers_below_30: below,
    sellers_new_7d: newSellers,
    sellers_measured_trend: trend,
    discovery_last_run: discovery,
    breadth_purchases: { paid_calls: num(breadth.paid_calls), sellers: num(breadth.sellers) },
    unmapped_payees: num(unmapped.n),
    unmapped_payees_with_inflow: num(unmapped.measured),
    unmapped_payee_inflow_30d_usdc: atomicToUsd(inflow),
  };
}

const README = `# paidfor-data

Machine-readable twin of the x402 buyer-failure report, refreshed hourly by the audit loop (\`x402-audit export\` over its SQLite database). Every file below sits at the root of this repository; fetch it from \`https://raw.githubusercontent.com/sarmadahsan/paidfor-data/main/<file>\`.

Schedule: unpaid probes every hour of one resource of every listed seller (every seller with a Base \`exact\` listing that names a pay-to and a price joins the probe set automatically; the set is not a sample and cannot be bought into or requested); scheduled purchases four times a day at 00:00, 06:00, 12:00 and 18:00 UTC (at most 1.00 USDC per run and 4.00 per day, 0.10 per call), each followed by an export, so \`last_buy_run\` is never more than about six hours old. Each run spends most of its budget on coverage: sellers with some calls, closest to their target first (30 calls, or 5 for newly admitted sellers nobody asks about), and zero-call sellers ranked by demand, inflow and price; the rest keeps measured sellers sampled. A run that ends on its own budget reports \`last_buy_run.status\` \`cap_reached\`, not \`halted\` (which means the halt file or an error). A scheduled run the loop did not start (a halt file was present, the working tree was dirty, or the wallet pool was below the run cap) is recorded with status \`skipped\` and no calls, so \`last_buy_run\` dates the skip instead of showing the previous run. Triggered audits may follow the 12:00 run (see \`audit_purchases\`); a weekly breadth run may follow one 12:00 run (see \`breadth_purchases\`). Discovery (\`discover refresh\`) runs daily after the 00:00 run.
The headline is a rolling figure over the current sample: it moves as the sample widens. The report's study-window figure (2026-10-24 to 2026-10-26) is a separate, frozen line and is never recomputed from these files.
Every rate uses the report's definitions: the paid denominator is ok, overcharge, non_delivery, wrong_goods, injection and duplicate buy rows;
a failure is overcharge, non_delivery, wrong_goods or duplicate. Intervals are 95% Wilson. Rates are fractions in [0, 1]. Money is USDC (6 decimals) as decimal strings.
All files carry \`generated_at\`, \`network\` (CAIP-2) and \`git_commit\` (harness commit that wrote them).

## summary.json
- \`last_updated\`: when this export ran (ISO 8601 UTC).
- \`study_window.first_call\` / \`last_call\`: first and last buy or stress call in the database.
- \`denominator_paid_calls\`: scheduled and breadth calls in the paid denominator.
- \`count_weighted\`: failures, rate and Wilson interval over denominator calls.
- \`dollar_weighted\`: USDC in the denominator, USDC on failed calls, rate, and approximate Wilson interval using Kish effective n.
- \`failures_by_type\`: per failure outcome, count, share of denominator calls, share of failures, USDC, and how many were resolved late on-chain.
- \`sellers_reached\` / \`resources_reached\`: distinct sellers and resources with at least one scheduled or breadth call.
- \`sellers_with_min_calls\`: sellers with at least 30 denominator calls (the rows in sellers.json \`sellers\`).
- \`usdc_spent\`: USDC settled on-chain for our paid calls, buy and stress; \`usdc_signed\` is the upper bound we authorized (some authorizations were never settled); \`usdc_spent_by_source\` splits both by source.
- \`outside_denominator\`: rows kept out of the rate (our_error, indeterminate, not_paid, unclassified, unpaid overcharge and its quoted exposure).
- \`flagged_injection\`: denominator rows flagged for possible prompt injection, not counted as failures.
- \`format_mismatch_calls\`: denominator rows whose answer was usable but in another format than the seller declared (flag \`format_mismatch\`, from 2026-11-13) that did not fail for another reason: counted as delivered. A flagged row that failed otherwise (overcharge, truncated) counts only in the failures, so the two never overlap.
- \`overcharge_sensitivity\`: headline rate if overcharges below a quote/reference ratio of 1.1 or 2.0 were not counted.
- \`by_tier\` / \`by_category\`: denominator calls, failures, rate, Wilson interval and dollar-weighted rate per seller tier and category.
- \`audit_purchases\`: paid audit calls and sellers audited, by source (\`audit_disagreement\`, \`audit_demand\`, \`audit_operator\`). Audit purchases count in each seller's own figures and evidence, never in the headline (\`count_weighted\`, \`dollar_weighted\`, \`failures_by_type\`), \`by_tier\` or \`by_category\`: triggered sampling oversamples contested and popular sellers. Sellers that entered through the user-candidate import stay out of those three until their first scheduled purchase is 7 days old.
- \`sellers_below_30\`: sellers with at least one resource quoting at or under the scheduled per-call cap and fewer than 30 denominator calls: the coverage pool the next scheduled run draws from (sellers with no calls yet included).
- \`sellers_new_7d\`: sellers first seen in the last 7 days, through any route (Bazaar recrawl, seed list, user candidates), not counting the initial universe (the first Bazaar crawl, 2026-10-24).
- \`sellers_measured_trend\`: the last seven daily values of \`sellers_with_min_calls\`, oldest first, as \`{ date, sellers_with_min_calls }\`; each is the count at the end of that UTC day, the last one is now (equal to \`sellers_with_min_calls\`).
- \`discovery_last_run\`: the last \`discover refresh\`: \`finished_at\`, \`new_sellers\`, \`probe_set_added\`, \`bazaar_resources\`, \`seed_sellers_added\`, \`new_unmapped_payees\`, \`facilitators\`, \`receipts_sampled\`, \`errors\`; null before the first one.
- \`breadth_purchases\`: paid calls and sellers from the weekly breadth run (source \`breadth\`): one call per seller whose every resource quotes above the scheduled per-call cap, at up to 0.50 USDC. Breadth purchases count in the headline, \`by_tier\`, \`by_category\`, and each seller's own figures and evidence: these sellers were in the original stratified universe and the cap, not the design, excluded them. Most sit in \`low_sample\` for weeks.
- \`window_size\` / \`verdict_basis_note\`: the rolling window every seller verdict is computed over (50: each seller's most recent 50 paid calls, see sellers.json \`window\`) and the one-line note the index shows for it. The headline (\`count_weighted\`, \`dollar_weighted\`) stays all-time.
- \`unmapped_payees\` / \`unmapped_payee_inflow_30d_usdc\`: Base addresses that received facilitator settlements in a daily sample and match no pay-to of any seller we know (listing or quote), and the sum of their 30-day non-dust USDC inflow: money flowing to x402 sellers nobody can name. \`unmapped_payees_with_inflow\` says how many of them have a measured inflow so far (at most 20 are measured per day); the sum covers only those. Method in the harness's docs/discovery.md.

## sellers.json
\`sellers\` holds sellers with at least 30 denominator calls; \`low_sample\` holds sellers with 5 to 29, each marked \`low_sample: true\`. Both are sorted by failure rate descending, then by calls descending.
- \`seller_id\`: internal id, stable within this database.
- \`domain\`: host the seller serves x402 resources from.
- \`canonical_domain\`: registrable domain (lowercased, no www, last two labels, three under shared hosts such as workers.dev or vercel.app).
- \`tier\`: \`top\` (top 20 by 30-day on-chain volume), \`tail\` (random sample of the rest), or null (added in widened phases).
- \`category\`: inference, data, scraping, compute or other, from listing keywords.
- \`denominator_calls\` / \`failures\` / \`failure_rate\` / \`wilson_low\` / \`wilson_high\`: count-weighted rate and 95% Wilson interval.
- \`failures_by_type\`: failures split into non_delivery, overcharge, duplicate, wrong_goods.
- \`format_mismatch\`: denominator calls whose answer was usable but in another format than the seller declared, or had no Content-Type header (flag \`format_mismatch\`, from 2026-11-13): \`calls\`, \`last_ts\`, and \`by_type\` as \`{ declared, received, calls }\` (\`declared\` null when the seller declared no type, \`received\` null when there was no header). Only rows that did not fail for another reason (a flagged row that was also overcharged or truncated counts only in \`failures\`), so these are in \`denominator_calls\` and never in \`failures\`.
- \`dollar_weighted_rate\`: share of the seller's denominator USDC that went to failed calls.
- \`median_quote_usdc\`: median quoted price across the seller's denominator calls (lower median).
- \`last_seen\`: latest buy call or unpaid probe to any of the seller's resources.
- \`onchain_inflow_30d_usdc\`: USDC transferred to the seller's pay-to addresses in the 30-day chain scan; \`onchain_inflow_computed_at\` is when that scan ran.
- \`pay_to_addresses\`: addresses the seller listed or quoted for payment (lowercase).
- \`bazaar_listing_count\`: resources the seller lists in the Coinbase Bazaar discovery API.
- \`audit_purchases\` / \`audit_purchases_by_source\`: paid audit calls included in this seller's figures ("includes N audit purchases").
- \`breadth_purchases\`: paid breadth-run calls included in this seller's figures; \`purchases_by_source\`: paid calls per source (\`buy\`, \`breadth\`, \`audit_disagreement\`, \`audit_demand\`, \`audit_operator\`).
- \`discovered_at\`: when the seller entered our database (the discovery run that found it, else the first time any listing or import named it).
- \`first_buy_at\`: our first paid call to the seller, any measured source ("measured since").
- \`source\`: \`discovery\` (Bazaar, chain scan or our own list), \`seed\` (config/seed-sellers.yaml, a hand-kept list of ecosystem hosts) or \`user\` (entered through the user-candidate import); a \`user\` seller also has \`entered_at\`, \`entered_after_checks\` and \`entered_after_payments\` (the index's counts at import).
- \`window\` (since 2026-11-02): the seller's most recent 50 paid denominator calls, the rows verdicts are computed over, so a seller that fixed a problem recovers and one that degrades is caught at the same speed; the all-time figures above stay as history. Same rows as \`denominator_calls\` counts (every source in \`purchases_by_source\`, corrections applied), same 95% Wilson interval. \`size\` is 50; \`calls\` is at most 50 and fewer for a seller with fewer calls (then it equals \`denominator_calls\`); \`failures\`, \`failure_rate\`, \`wilson_low\`, \`wilson_high\` (null when \`calls\` is 0); \`by_type\` splits the window's failures into non_delivery, overcharge, duplicate, wrong_goods; \`first_ts\` / \`last_ts\` are the oldest and newest call in the window and \`last_failure_ts\` the newest failure in it (ISO 8601 UTC, or null).

## resources.json
Resources with at least 10 denominator calls, sorted by failure rate descending.
- \`url\` / \`method\`: the resource as listed.
- \`seller\`: seller domain.
- \`listed_price_usdc\`: price declared in the Bazaar listing.
- \`modal_quote_usdc\` / \`max_quote_usdc\`: most common and highest price the resource quoted on denominator calls.
- \`overcharge_ratio\`: max quote divided by listed price (null without a listed price).
- \`calls\` / \`failures\` / \`failure_rate\` / \`wilson_low\` / \`wilson_high\`: as for sellers.
- \`failures_by_type\`: failures split into non_delivery, overcharge, duplicate, wrong_goods.

## evidence/<domain>.json
One file per seller in sellers.json (both arrays); up to 25 most recent failures.
- \`failures_total\` / \`shown\`: failures for the seller and how many samples follow.
- \`window\`: the same rolling-window block as the seller's row in sellers.json (most recent 50 paid calls).
- \`outcome\`: failure type.
- \`source\`: \`buy\` (scheduled purchase), \`breadth\` (weekly breadth run), \`audit_disagreement\` or \`audit_demand\` (triggered audit purchase), \`audit_operator\` (operator-requested audit of a named host, e.g. a re-measurement after a seller's reply).
- \`timestamp\`: when the call was made.
- \`resource\` / \`method\`: resource called.
- \`quote_usdc\`: price the seller quoted in its 402 response.
- \`reference_price_usdc\` / \`reference_source\`: price the quote was judged against and where it came from (bazaar, modal_7d, first_seen).
- \`http_status\`: status of the paid response (null if none arrived).
- \`validator_failures\`: validators that failed, with their reason code.
- \`settlement_tx_hash\` / \`basescan_url\`: on-chain settlement of the payment, if one was matched.
- \`return_checks\`: whether the money came back, per settlement of the call; empty if not checked. It never changes \`outcome\` or any failure count: delivery and refund are separate answers. \`status\` is \`returned\` (a USDC transfer of exactly the paid amount from the pay-to back to the payer that can belong to no other payment of ours: \`payment_tx_hash\` and \`return_tx_hash\` are the two sides), \`none_observed\` (no such transfer within \`window_minutes\` of the payment; not proof of a loss, a seller may return later, from another address, in another amount or off chain) or \`unresolved\` (\`candidates\` transfers exist that could as well belong to another payment of the same price).
- \`correction\`: the row's latest operator correction, or null. \`kind\` is \`reference_price\` (the reference the row was judged against was wrong at purchase time; the row was re-classified: \`old_reference_price_usdc\` / \`new_reference_price_usdc\`, \`old_outcome\` / \`new_outcome\`) or \`stale_listing\` (the row stands: the Bazaar really listed the lower price when we bought; \`note\` says so). \`at\`, \`reason\` and \`evidence\` are public.
- \`corrections_total\` / \`corrections\`: every correction to this seller's calls, newest first, with the call's \`call_timestamp\`, \`resource\`, \`method\` and settlement; a re-scored row that is no longer a failure is still here.

## candidates.json
Resources users checked or paid through the index (GET /v1/candidates) that we had never measured, each probed once without paying.
- \`url\` / \`host\`: scheme, host and path (never a query string).
- \`state\`: \`queued\` (402 at or under the scheduled per-call cap; enters the next scheduled run), \`too_expensive\` (quotes above it; never bought), \`not_x402\` (no 402 with a Base exact option), \`measuring\` (first purchase landed), or \`pending_probe\`.
- \`quoted_usdc\`: the quote seen by the probe, if any.
- \`checks\` / \`payments\`: the index's counts at the last import; \`first_seen\` / \`last_seen\` from the index.
- \`imported_at\` / \`probed_at\`: when we imported and probed it; \`new_seller\`: the host was new to us.
Candidate sellers count in their own figures and evidence like any seller and stay out of the headline, \`by_tier\` and \`by_category\` until their first scheduled purchase is 7 days old.

## too_expensive.json
Resources whose quote is above the per-call cap that applies to them (0.10 USDC in scheduled runs, MAX_PER_CALL_USD in audits, a seller's own cap from config/expensive-sellers.yaml, 0.50 in the breadth run), for sellers with no endpoint at or under the scheduled cap: a seller with one affordable endpoint is bought on it and leaves this file. Recorded and never bought at the scheduled cap.
- \`url\` / \`method\` / \`seller\`: the resource.
- \`quoted_usdc\` / \`cap_usdc\`: what it quoted and the cap it exceeded; \`basis\`: probe, declared (listing) or quote (seen while buying).
- \`recorded_at\`: last time it was seen above the cap.
- \`breadth_eligible\`: the quote is at or under the breadth cap (0.50), so the weekly breadth run can buy it once it is enabled.

## stress.json
- \`summary\`: duplicate test (intents, intents settled twice, rate, Wilson interval) and timeout test (intents, first call aborted, settled despite abort, retried, second settlement on retry).
- Timeout test definitions. An intent is one seller: call 1 is sent with payment and the connection is dropped 2 seconds later, then call 2 retries like a naive client. \`first_call_aborted\` counts intents where the drop actually happened (call 1 ended with an abort or client timeout; a seller that answered within 2 seconds was not aborted). \`settled_despite_abort\` counts intents where call 1 was aborted and a settlement on-chain matches call 1 itself (its own nonce), so a settlement produced by the retry does not count. \`second_settlement_on_retry\` counts intents with a retry and at least two settlements in total.
- \`tables\`: the stress report's tables (duplicate per resource, timeout per resource, totals) as rows keyed by column header. Its \`settlements\` column counts distinct settlement transactions per intent.
- \`intents\`: one row per stress intent with the full \`intent\` id (the tables show its first 8 characters as \`intent_short\`), the test, the resource, the number of calls, the distinct settlement transactions and \`double_settled\`. \`unattributed_settlements\` lists settlements matched to the intent but to none of its calls; normally empty.
- \`extensions_declared\` on each intent (since 2026-12-10): what the resource's latest recorded 402 declared in its top-level \`extensions\`, from our hourly unpaid probe or from the 402 before a paid call: \`keys\` (sorted; [] for a 402 that declares none, which includes every x402 v1 402; a name that is not a short plain name is shown as \`(other)\`), \`as_of\` (when that 402 was seen), \`since\` (since when the resource has declared this key set; a change of value under the same keys does not reset it), \`via\` (probe or call), \`x402_version\`, and \`payment_identifier\` (\`declared\`, and \`required\` as the seller marks it, or null). null when no 402 from the resource was recorded since 2026-12-10. A declaration is what the seller says it supports, not proof that it enforces it: these fields cannot tell whether a seller refuses a second settlement on the same id.
- \`extensions_census\` (since 2026-12-10): over resources whose latest recorded 402 was seen in the 7 days before this export, \`resources\` (how many) and \`declaring\` (per extension key, how many of them declare it).
- \`calls\` (since 2026-11-25): one row per paid stress call, in call order within the intent. \`signed_nonce\` is the EIP-3009 nonce of the authorization this call signed; \`aborted_by_us\` is whether we dropped the connection (timeout test, call 1); \`settlements\` lists every on-chain settlement matched to the call: \`tx_hash\`, \`log_index\`, \`block_number\`, \`block_at\`, \`to\` (the pay-to that received it), \`value_usdc\`, \`nonce\` (from the AuthorizationUsed event in that transaction, when the lookup saw one), \`source\` (chain, facilitator_header or x402scan) and \`explorer_url\`. Our wallet address is not listed, as nowhere in this export; it is the \`from\` of the transfer in the named transaction.
- \`verification\`: how to check a row without trusting this file. Open the transaction in a listed \`tx_hash\`: the \`AuthorizationUsed(authorizer, nonce)\` event whose nonce equals the call's \`signed_nonce\` is followed at the next log index by the USDC \`Transfer\` from that authorizer to the call's pay-to for the call's value. That pair, matched by log position, is the proof of settlement; a transaction can carry two authorizations from one payer, so the sender alone does not say which transfer is this call's. \`authorizationState(address authorizer, bytes32 nonce) -> bool\` on the USDC contract is a quick first check, not the proof: it turns true once the nonce was consumed, by a settlement or by a cancellation (\`AuthorizationCanceled\`), and never turns back, so false proves there was no settlement and true alone does not prove one. Two settlements on one intent with two different \`signed_nonce\` values are two signatures by the client (the duplicate the test measures); one nonce can never be used twice, so a row claiming that would be a counting error, not a settlement.

## overcharges.json
Since 2026-12-10. Every paid overcharge row in the sellers' measured series (scheduled, breadth and audit purchases: the rows behind each seller's overcharge count in sellers.json, corrections applied), oldest first, so the count can be re-cut per row. summary.json \`failures_by_type\` counts scheduled and breadth purchases only and leaves young candidate sellers out, so it can be smaller.
What a row compares: the amount the seller's 402 asked in that attempt against the reference price. The amount asked is what was signed and settled (under \`exact\` with EIP-3009 the signature fixes the value), so a row says the 402 asked more than the reference, never that the seller took more than it quoted.
- \`summary\`: \`overcharges\`; two cuts, \`stale_listing\` (rows where the Bazaar really listed the lower price when we bought, because the seller raised its price without re-registering) and \`excluding_stale_listing\`; \`by_reference_read\` and \`by_scheme\` counts.
- \`rows[]\`: \`timestamp\`, \`seller\`, \`resource\`, \`method\`, \`source\`, \`scheme\` (from the 402 requirement that was paid), \`network\`, \`quote_usdc\`, \`reference_price_usdc\`, \`ratio\` (quote / reference), \`reference_source\` (bazaar, modal_7d or first_seen), \`reference_read\`, \`reference_as_of\`, \`reference_read_at\`, \`reference_digest\`, \`stale_listing\`, \`correction\` (the row's latest operator correction in the same form as the evidence files, or null), \`settlement_tx_hash\`, \`basescan_url\`. \`scheme\` is seller text: anything but a short plain name is published as \`(other)\`.
- \`reference_read\`, a closed set: \`pre_purchase\` (the seller's Bazaar entry itself was re-read just before the purchase, fetched then or from the same run's page cache of at most a minute), \`snapshot\` (that re-read failed or did not find the entry, so the last stored entry was used), \`capture_failed\` (bought since 2026-12-10, but the entry could not be stored with the call), \`daily_crawl\` (bought before the pre-purchase re-read existed, 2026-11-01 18:36 UTC: the daily crawl's entry), \`unrecorded\` (bought after the re-read existed but before 2026-12-10, when it began to be recorded per call: either of the first two), \`corrected\` (the reference was replaced by a correction; see the row's \`correction\`), \`probe_history\` (no Bazaar listing: the reference is the modal or first quote our probes saw).
- \`reference_as_of\`: the Bazaar entry's own \`lastUpdated\` (when the Bazaar last changed it, normally the resource's last settlement before ours), not when we read it, for rows read since 2026-12-10, else null.
- \`reference_read_at\`: when we fetched the entry, for \`pre_purchase\` rows, else null.
- \`reference_digest\`: SHA-256 (hex) of the Bazaar entry the quote was judged against, as UTF-8 JSON text exactly as the harness stored it (the parsed entry re-serialised with its key order kept), for rows read since 2026-12-10, else null. A Bazaar entry is rewritten in place at every settlement, so the digest says what it said. The entry text itself is kept by the harness with the call and is not in this export; the digest lets anyone holding a copy check it.

## probe.json
- \`summary\`: probe rounds, probes, outcomes, and price event counts (price discrimination, pay-to changes, quote drift).
- \`report_summary\`: date range, rounds, probes, probe set size by stratum (top and tail from the original sample, discovery from the daily refresh, all for every other listed seller), client identities.
- \`tables\`: the probe report's tables (per seller, not probeable) as rows keyed by column header.
`;
