/**
 * scripts/loop.sh backup(): a snapshot is temporary and must never outlive the call. On 2026-11-26 a failed gzip left a
 * 7.4 GB raw snapshot in data/loop-state, the disk filled, and every later backup, archive and gate failed for eight days.
 * The script is sourced with LOOP_SOURCE_ONLY=1; node, gzip, aws and df are stand-ins on PATH.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const REPO = resolve(__dirname, "..");
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function backup(o: { node?: number; gzip?: number; aws?: number; freeKb?: number; stale?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "loop-backup-"));
  dirs.push(dir);
  const bin = join(dir, "bin"), work = join(dir, "work"), state = join(dir, "state");
  mkdirSync(bin); mkdirSync(join(work, "data"), { recursive: true }); mkdirSync(state);
  writeFileSync(join(work, "data/audit.sqlite"), "x".repeat(1000));
  if (o.stale) { writeFileSync(join(state, "audit-2026-11-26.sqlite"), "old"); writeFileSync(join(state, "audit-2026-11-25.sqlite.gz"), "old"); }
  const sh = (name: string, body: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  // node writes the snapshot (its last argument), then exits as the case says, leaving a partial file behind on failure.
  sh("node", `echo partial > "\${@: -1}"; exit ${o.node ?? 0}`);
  // gzip: on success replaces the file with .gz; on failure leaves the raw file and a partial .gz, as ENOSPC can.
  sh("gzip", `f="\${@: -1}"; if [ ${o.gzip ?? 0} -eq 0 ]; then mv "$f" "$f.gz"; else echo p > "$f.gz"; exit ${o.gzip}; fi`);
  sh("aws", `echo "aws $*" >> "${dir}/calls.log"; exit ${o.aws ?? 0}`);
  sh("df", `echo "Filesystem 1024-blocks Used Available Capacity Mounted"; echo "/dev/x 100 0 ${o.freeKb ?? 1000000} 0% /"`);
  const script = `
    LOOP_SOURCE_ONLY=1 . "${REPO}/scripts/loop.sh" || exit 9
    export PATH="${bin}:$PATH"
    cd "${work}" || exit 9
    STATE="${state}"; LOG="${dir}/loop.log"; BACKUP_BUCKET=b
    backup 2026-12-04; echo "rc=$?"
  `;
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, X402_AUDIT_LIVE: "1", LOOP_RUN_USD: "1.00", LOOP_DAILY_USD: "4.00" } });
  const log = existsSync(join(dir, "loop.log")) ? readFileSync(join(dir, "loop.log"), "utf8") : "";
  const left = readdirSync(state).filter((f) => f.startsWith("audit-"));
  return { r, log, left, rc: /rc=(\d+)/.exec(r.stdout)?.[1], done: existsSync(join(state, "backup-2026-12-04")) };
}

describe("loop.sh backup", () => {
  it("uploads, marks the day and leaves no snapshot", () => {
    const b = backup({});
    expect(b.rc).toBe("0"); expect(b.done).toBe(true); expect(b.left).toEqual([]);
    expect(b.log).toContain("backup 2026-12-04: uploaded");
  });
  it("clears snapshots left by earlier days before starting", () => {
    expect(backup({ stale: true }).left).toEqual([]);
  });
  for (const [name, o, msg] of [
    ["snapshot", { node: 1 }, "snapshot failed"],
    ["gzip", { gzip: 1 }, "gzip failed"],
    ["upload", { aws: 1 }, "upload failed"],
  ] as const) {
    it(`a failed ${name} leaves no snapshot and does not mark the day`, () => {
      const b = backup({ ...o, stale: true });
      expect(b.rc).toBe("1"); expect(b.done).toBe(false); expect(b.left).toEqual([]);
      expect(b.log).toContain(`backup 2026-12-04: ${msg}`);
    });
  }
  it("skips without writing when the disk cannot hold the snapshot and its gzip", () => {
    const b = backup({ freeKb: 1 });
    expect(b.rc).toBe("1"); expect(b.left).toEqual([]);
    expect(b.log).toMatch(/backup 2026-12-04: skipped, 1024 bytes free in .*, needs 1500/);
  });
});
