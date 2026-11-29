/**
 * 「从哪儿收会话」：配置能改目录、能关掉某一家、能排除某个项目。
 *
 * 这几条是同一个问题的三种写法，一起测：错误地多收（把不想存的收进去）比漏收更严重。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "mem-harness-"));
process.env.HOME = HOME;

const { saveConfig, loadConfig } = await import("../src/util/config.mjs");
const { listSessions, detect } = await import("../src/util/harness.mjs");

function touch(dir, name, content = "\n") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), content);
}

// 默认目录：claude 两个项目
touch(join(HOME, ".claude/projects/p1"), "a.jsonl");
touch(join(HOME, ".claude/projects/p2"), "b.jsonl");
// 自定义目录
touch(join(HOME, "ext/claude"), "c.jsonl");
// 额外目录（认不出格式，按扩展名收）
touch(join(HOME, "misc"), "d.jsonl");
// workbuddy 默认目录，用来验证「关掉一家不影响另一家」
touch(join(HOME, ".workbuddy/projects/s1"), "e.jsonl");

test("默认按内置路径收", () => {
  const files = listSessions("claude").map((s) => s.file);
  assert.equal(files.length, 2);
  assert.ok(files.every((f) => f.includes(".claude/projects")));
});

test("改了 dirs 就只扫配置里的目录，不再扫默认目录", () => {
  saveConfig({ harness: { dirs: { claude: ["~/ext/claude"] } } });
  const files = listSessions("claude").map((s) => s.file);
  assert.equal(files.length, 1);
  assert.match(files[0], /ext\/claude/);
  // 别家不受影响
  assert.equal(listSessions("workbuddy").length, 1);
});

test("reset（写成 undefined）能回到默认目录", () => {
  saveConfig({ harness: { dirs: { claude: undefined } } });
  assert.equal(loadConfig().harness.dirs.claude, undefined);
  assert.equal(listSessions("claude").length, 2);
});

test("off 之后这一家一个都不收，别家照常", () => {
  saveConfig({ harness: { disabled: ["claude"] } });
  assert.equal(listSessions("claude").length, 0);
  assert.equal(listSessions().filter((s) => s.harness === "claude").length, 0);
  assert.equal(listSessions("workbuddy").length, 1);
  saveConfig({ harness: { disabled: [] } });
});

test("exclude 按路径前缀排除，re: 开头按正则", () => {
  saveConfig({ harness: { exclude: ["~/.claude/projects/p2"] } });
  let files = listSessions("claude").map((s) => s.file);
  assert.equal(files.length, 1);
  assert.match(files[0], /p1/);

  saveConfig({ harness: { exclude: ["re:/p[12]/"] } });
  assert.equal(listSessions("claude").length, 0);

  // 写坏的正则只让这条失效，不该把整个扫描弄挂
  saveConfig({ harness: { exclude: ["re:("] } });
  assert.equal(listSessions("claude").length, 2);
  saveConfig({ harness: { exclude: [] } });
});

test("extra 目录也会被收，标成 extra；detect 里能看到计数", () => {
  saveConfig({ harness: { extra: [{ dir: "~/misc", depth: 1 }] } });
  const extra = listSessions().filter((s) => s.harness === "extra");
  assert.equal(extra.length, 1);

  const d = detect();
  const claude = d.rows.find((r) => r.harness === "claude");
  assert.equal(claude.installed, true);
  assert.equal(claude.count, 2);
  assert.equal(d.extra, 1);

  const qoder = d.rows.find((r) => r.harness === "qoder");
  assert.equal(qoder.installed, false);
  saveConfig({ harness: { extra: [] } });
});

test("目录不存在时 installed=false，但不算错误", () => {
  saveConfig({ harness: { dirs: { claude: ["~/nowhere"] } } });
  const d = detect();
  const claude = d.rows.find((r) => r.harness === "claude");
  assert.equal(claude.installed, false);
  assert.equal(claude.count, 0);
  saveConfig({ harness: { dirs: { claude: undefined } } });
});
