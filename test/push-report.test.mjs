/**
 * 边缘上报的清单：数字要跟扫到的一致，路径要把家目录缩成 ~。
 *
 * 不上传目录树是有意的：中心只需要知道「哪台机器、哪家、多少会话」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "mem-report-"));
process.env.HOME = HOME;

const { buildReport } = await import("../src/cli/push.mjs");
const { saveConfig } = await import("../src/util/config.mjs");

test("清单带会话数、开关状态，路径缩成 ~", () => {
  mkdirSync(join(HOME, ".claude/projects/p1"), { recursive: true });
  writeFileSync(join(HOME, ".claude/projects/p1/s.jsonl"), "{}\n");
  const r = buildReport("mbp");
  assert.equal(r.machine, "mbp");
  const claude = r.harnesses.find((h) => h.name === "claude");
  assert.equal(claude.sessions, 1);
  assert.deepEqual(claude.dirs, ["~/.claude/projects"]);
  assert.equal(claude.enabled, true);
  assert.ok(claude.bytes > 0);
  // 版本从 package.json 来；仓库里是占位符，就写 dev
  assert.equal(typeof r.version, "string");
});

test("关掉的 harness 仍出现在清单里，enabled=false", () => {
  saveConfig({ harness: { disabled: ["claude"] } });
  const r = buildReport("mbp");
  const claude = r.harnesses.find((h) => h.name === "claude");
  assert.equal(claude.enabled, false);
  assert.equal(claude.sessions, 0);
});
