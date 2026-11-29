/**
 * 边缘上报的清单：只存最近一次、按机器覆盖、字段长度有上限。
 *
 * 这是带 token 的公网写接口，畸形上报不能把状态文件撑大，也不能让面板崩。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "mem-sources-"));
process.env.HOME = HOME;

const { sanitizeReport, saveReport, readReports, REPORT_PATH } = await import("../src/core/sources.mjs");

const base = (machine = "m1") => ({
  machine,
  at: Date.now(),
  version: "0.1.9",
  harnesses: [{ name: "claude", enabled: true, dirs: ["~/.claude/projects"], sessions: 3, bytes: 4096, newest: 1 }],
  extra: 1,
  excluded: 0,
  unsupported: ["codex"],
});

test("缺 machine 直接拒；machine 去空格、超长截断", () => {
  assert.throws(() => sanitizeReport({}), /缺 machine/);
  const r = sanitizeReport({ machine: "  mac  " });
  assert.equal(r.machine, "mac");
  assert.equal(sanitizeReport({ machine: "x".repeat(300) }).machine.length, 120);
});

test("数组和字符串都有上限，畸形条目被丢掉", () => {
  const r = sanitizeReport({
    machine: "m",
    harnesses: [...Array(40)].map((_, i) => ({ name: `h${i}`, dirs: Array(20).fill("/x".repeat(200)) })),
    unsupported: Array(30).fill("y".repeat(100)),
  });
  assert.equal(r.harnesses.length, 24);
  assert.equal(r.harnesses[0].dirs.length, 8);
  assert.ok(r.harnesses[0].dirs[0].length <= 200);
  assert.equal(r.unsupported.length, 10);
  assert.ok(r.unsupported[0].length <= 40);

  const bad = sanitizeReport({ machine: "m", harnesses: [{ name: "" }, null, { name: "ok" }] });
  assert.equal(bad.harnesses.length, 1);
});

test("同一台机器覆盖，不追加；数字被收敛成非负整数", () => {
  saveReport(base("a"));
  saveReport({ ...base("a"), version: "0.2.0", harnesses: [{ name: "claude", sessions: -5, bytes: "x" }] });
  const r = readReports();
  assert.equal(r.machines.length, 1, "同一台机器只能有一条");
  assert.equal(r.machines[0].version, "0.2.0");
  assert.equal(r.machines[0].harnesses[0].sessions, 0);
  assert.equal(r.machines[0].harnesses[0].bytes, 0);
  assert.ok(r.machines[0].receivedAt > 0);
});

test("文件权限 0600；坏文件当空处理，不抛", () => {
  saveReport(base("b"));
  assert.equal(statSync(REPORT_PATH).mode & 0o777, 0o600);
  writeFileSync(REPORT_PATH, "{不是 json");
  assert.deepEqual(readReports().machines, []);
});
