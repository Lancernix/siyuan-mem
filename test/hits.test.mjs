/**
 * 命中 sidecar：只记「谁被用过」，而且要经得起坏数据。
 *
 * 这里锁三件事：
 * 1. 空手不记——零命中在 miss 事件里，两类记录混进同一份文件，统计每次都要先滤一遍；
 * 2. 计数按条目算，top1 单独数——排第一和排第八不是一回事；
 * 3. 写到一半的坏行不能让整天的统计作废，写不进去也不能抛（检索不能因此失败）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const HOME = mkdtempSync(join(tmpdir(), "mem-hits-"));
process.env.HOME = HOME;

const { recordHits, readHits, hitCounts, hitsPath, pruneHits, KEEP_DAYS } = await import("../src/core/hits.mjs");
const { dayOf } = await import("../src/util/log.mjs");

test("空手不记；有命中记 id 和来源", () => {
  assert.equal(recordHits({ q: "空", hits: [] }), false);
  assert.equal(recordHits({ q: "pnpm 版本", source: "mcp", hits: [{ id: "a" }, { id: "b" }] }), true);
  const raw = readFileSync(hitsPath(), "utf8").trim().split("\n");
  assert.equal(raw.length, 1);
  const rec = JSON.parse(raw[0]);
  assert.deepEqual(rec.ids, ["a", "b"]);
  assert.equal(rec.src, "mcp");
  assert.equal(rec.n, 2);
  // 正文不进 sidecar：这里只该有 id。
  assert.equal(JSON.stringify(rec).includes("text"), false);
});

test("计数：每条条目各自累计，top1 单独数", () => {
  recordHits({ q: "第二次", hits: [{ id: "b" }, { id: "c" }] });
  const { queries, per } = hitCounts({ days: 1 });
  assert.equal(queries, 2);
  assert.equal(per.get("a").n, 1);
  assert.equal(per.get("b").n, 2);
  assert.equal(per.get("b").top1, 1, "b 只有一次排第一");
  assert.equal(per.get("c").top1, 0);
  assert.ok(per.get("a").last, "要记最后一次的时间");
});

test("坏行跳过，不影响其它记录", () => {
  const p = hitsPath();
  writeFileSync(p, readFileSync(p, "utf8") + '{"ts":"2026-12-11T00:00:00Z","ids":["d"]}\n半行没写完\n');
  const recs = readHits({ days: 1 });
  assert.equal(recs.length, 3, "两个好行 + 一个手工补的好行，坏行不算");
  assert.ok(recs.some((r) => r.ids.includes("d")));
});

test("超出保留期的文件清掉，近期的留下", () => {
  const old = join(HOME, ".siyuan-mem", "hits", "2020-01-01.jsonl");
  mkdirSync(join(HOME, ".siyuan-mem", "hits"), { recursive: true });
  writeFileSync(old, '{"ts":"2020-01-01T00:00:00Z","ids":["x"]}\n');
  const n = pruneHits(KEEP_DAYS);
  assert.ok(n >= 1);
  assert.equal(readHits({ days: KEEP_DAYS }).some((r) => r.ids.includes("x")), false);
  assert.equal(dayOf(), dayOf(new Date()));
});

test("目录不可写时不抛，只提示一次", () => {
  // 把一个文件当目录用：mkdir 一定失败，recordHits 必须吞掉。
  const home2 = mkdtempSync(join(tmpdir(), "mem-hits-bad-"));
  const before = process.env.HOME;
  process.env.HOME = home2;
  mkdirSync(join(home2, ".siyuan-mem"), { recursive: true });
  writeFileSync(join(home2, ".siyuan-mem", "hits"), "我是文件不是目录\n");
  // 模块内的 DIR 在导入时就算好了，这里换个进程验真实行为。
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { recordHits } = await import(${JSON.stringify(new URL("../src/core/hits.mjs", import.meta.url).href)});
       const ok = recordHits({ q: "q", hits: [{ id: "a" }] });
       console.log(JSON.stringify({ ok }));`,
    ],
    { env: { ...process.env, HOME: home2 }, encoding: "utf8" }
  );
  assert.match(out, /"ok":false/);
  process.env.HOME = before;
});
