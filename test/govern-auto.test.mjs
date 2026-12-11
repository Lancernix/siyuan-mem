/**
 * 每日自动治理：召回守卫、影子短路、按批落地与整轮回滚。
 *
 * 这一层的原则：数据不够就不动，动完必须能量出「有没有变差」，变差就整轮撤回。
 * 测试就照这三条写。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HOME = mkdtempSync(join(tmpdir(), "mem-auto-"));

const { recallAt5, runAutoGovern, dueAuto, markAutoRun, readAutoState } = await import("../src/core/govern-auto.mjs");
const { GOVERN_DIR, globToRegExp, listBatches, undoBatches } = await import("../src/core/govern.mjs");

// 自动路径会先查 hasModel：给一份形态完整的模型配置，走查的是链路解析而不是网络。
const cfgOf = (over = {}, auto = {}) => ({
  model: { provider: "custom", baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key", name: "test-model", wire: "openai" },
  govern: { enabled: true, shadow: false, maxBatch: 8, maxRatio: 0.05, auto: { enabled: true, hour: 4, maxPerRun: 24, recallDropPct: 3, ...auto }, ...over },
});

/** 假 store：够 applyDecisions / undoBatch 用，并把写操作记下来。 */
function fakeStore(entries) {
  const calls = [];
  const status = new Map(entries.map((e) => [e.id, "current"]));
  return {
    calls,
    status,
    listCurrent: async () => entries,
    statusOf: async (id) => status.get(id) ?? "",
    blockState: async (id) => (status.has(id) ? { exists: true, status: status.get(id), by: "" } : { exists: false, status: "", by: "" }),
    supersede: async (id, keepId) => {
      calls.push({ kind: "supersede", id, keepId });
      status.set(id, "superseded");
    },
    unsupersede: async (id) => {
      calls.push({ kind: "unsupersede", id });
      status.set(id, "current");
    },
    archive: async (ids, { reason } = {}) => {
      calls.push({ kind: "archive", ids, reason });
      for (const id of ids) status.set(id, "archived");
      return { changed: [...ids], skipped: [], missing: 0 };
    },
    restore: async (ids) => {
      calls.push({ kind: "restore", ids });
      for (const id of ids) status.set(id, "current");
      return { changed: [...ids], skipped: [] };
    },
  };
}

const pairsFile = join(GOVERN_DIR, "..", "eval-test", "recall-pairs.json");
function writePairs(items) {
  mkdirSync(join(GOVERN_DIR, "..", "eval-test"), { recursive: true });
  writeFileSync(pairsFile, JSON.stringify(items));
}

/* ---------- 召回分数 ---------- */

test("recallAt5：没有评测集返回 null，不是 0", async () => {
  const r = await recallAt5({ pairsPath: join(GOVERN_DIR, "nope.json") });
  assert.equal(r, null);
});

test("recallAt5：按 expect 判命中，检索抛错算未命中", async () => {
  writePairs([
    { q: "a", expect: ["x"] },
    { q: "b", expect: ["y"] },
    { q: "c", expect: ["z"] },
    { q: "负例", expect: [] },
  ]);
  const search = async ({ q }) => {
    if (q === "a") return { hits: [{ id: "x" }] };
    if (q === "b") return { hits: [{ id: "other" }, { id: "y" }] };
    throw new Error("后端抖了");
  };
  const r = await recallAt5({ pairsPath: pairsFile, search });
  assert.equal(r.total, 3); // 负例不进分母
  assert.equal(r.hit, 2);
  assert.equal(Number(r.ratio.toFixed(3)), 0.667);
  const one = await recallAt5({ pairsPath: pairsFile, search, sample: 1 });
  assert.equal(one.total, 1);
});

/* ---------- 自动一轮 ---------- */

test("影子模式只出决议文件，一行库都不动", async () => {
  writePairs([{ q: "a", expect: ["k"] }]);
  const entries = [
    { id: "k1", entity: "话题", date: "2026-11-01", text: "同一件事实的完整写法，讲的是端口和认证配置" },
    { id: "d1", entity: "话题", date: "2026-11-02", text: "同一件事实的完整写法，讲的是端口和认证配置" },
  ];
  const store = fakeStore(entries);
  const judge = async () => ({ text: JSON.stringify({ verdicts: [{ i: 1, verdict: "same", keep: "1", why: "同一条" }] }) });
  const r = await runAutoGovern({ store, cfg: cfgOf({ shadow: true }), judge, search: async () => ({ hits: [{ id: "k1" }] }) });
  assert.equal(r.shadow, true);
  assert.equal(r.decisions, 1);
  assert.equal(r.applied, 0);
  assert.equal(store.calls.length, 0);
  assert.ok(existsSync(r.file));
});

test("落地后召回下降超过阈值：本轮所有批次整批撤回", async () => {
  writePairs([
    { q: "a", expect: ["k2"] },
    { q: "b", expect: ["k2"] },
    { q: "c", expect: ["k2"] },
    { q: "d", expect: ["k2"] },
  ]);
  const entries = [
    { id: "k2", entity: "话题", date: "2026-11-01", text: "另一件事实的完整写法，讲的是面板端口和 basic 认证" },
    { id: "d2", entity: "话题", date: "2026-11-02", text: "另一件事实的完整写法，讲的是面板端口和 basic 认证" },
  ];
  const store = fakeStore(entries);
  const judge = async () => ({ text: JSON.stringify({ verdicts: [{ i: 1, verdict: "same", keep: "1", why: "同一条" }] }) });
  let call = 0;
  // 头一次基线全中，落地后只中一半
  const search = async () => {
    call++;
    return call <= 4 ? { hits: [{ id: "k2" }] } : { hits: [{ id: "zzz" }] };
  };
  const r = await runAutoGovern({ store, cfg: cfgOf({}, { recallDropPct: 3, evalPath: pairsFile }), judge, search });
  assert.equal(r.aborted, true);
  assert.equal(r.applied, 0);
  assert.equal(r.recallDropPct, 100); // 基线 4/4，落地后 0/4
  assert.ok(store.calls.some((c) => c.kind === "unsupersede" && c.id === "d2"), "应该把落下去的取代撤回来");
  assert.equal(store.status.get("d2"), "current");
});

test("召回没掉就照常落地", async () => {
  writePairs([{ q: "a", expect: ["k3"] }]);
  const entries = [
    { id: "k3", entity: "话题", date: "2026-11-01", text: "第三件事实的完整写法，讲的是召回阈值和相似度" },
    { id: "d3", entity: "话题", date: "2026-11-02", text: "第三件事实的完整写法，讲的是召回阈值和相似度" },
  ];
  const store = fakeStore(entries);
  const judge = async () => ({ text: JSON.stringify({ verdicts: [{ i: 1, verdict: "same", keep: "1", why: "同一条" }] }) });
  const r = await runAutoGovern({ store, cfg: cfgOf({}, { evalPath: pairsFile }), judge, search: async () => ({ hits: [{ id: "k3" }] }) });
  assert.equal(r.aborted, false);
  assert.equal(r.applied, 1);
  assert.equal(store.status.get("d3"), "superseded");
});

test("没有候选时直接返回，不调模型", async () => {
  const entries = [{ id: "a", entity: "e", date: "2026-11-01", text: "完全不同的两件事之一，讲端口" }];
  const store = fakeStore(entries);
  let called = 0;
  const judge = async () => {
    called++;
    return { text: "{}" };
  };
  const r = await runAutoGovern({ store, cfg: cfgOf({ shadow: false }), judge });
  assert.equal(called, 0);
  assert.equal(r.decisions, 0);
  assert.equal(r.applied, 0);
});

/* ---------- 调度 ---------- */

test("dueAuto：没开就不跑，开了且过点才跑，当天跑过不再跑", () => {
  const off = cfgOf({}, { enabled: false });
  assert.equal(dueAuto({ cfg: off, now: Date.parse("2026-12-12T05:00:00+08:00") }).due, false);
  const on = cfgOf({}, { enabled: true, hour: 4 });
  assert.equal(dueAuto({ cfg: on, now: Date.parse("2026-12-12T03:00:00+08:00") }).due, false);
  const d = dueAuto({ cfg: on, now: Date.parse("2026-12-12T05:00:00+08:00") });
  assert.equal(d.due, true);
  markAutoRun({ day: d.day, now: Date.parse("2026-12-12T05:00:00+08:00") });
  assert.equal(dueAuto({ cfg: on, now: Date.parse("2026-12-12T09:00:00+08:00") }).due, false);
  assert.equal(readAutoState().lastDay, d.day);
  // 换一天又能跑
  assert.equal(dueAuto({ cfg: on, now: Date.parse("2026-12-13T05:00:00+08:00") }).due, true);
});

/* ---------- 通配撤销 ---------- */

test("通配符只认 * 和 ?，其它字符按字面匹配", () => {
  assert.ok(globToRegExp("2026-12-11*").test("2026-12-11T15-13-32-276Z"));
  assert.equal(globToRegExp("2026-12-11*").test("2026-12-12T01-00-00-000Z"), false);
  assert.ok(globToRegExp("rack-?").test("rack-3"));
  assert.equal(globToRegExp("rack-?").test("rack-13"), false);
  // 点号是字面量，不能变成任意字符
  assert.equal(globToRegExp("a.b").test("axb"), false);
});

test("undoBatches：匹配到几批就撤几批，一批失败不影响别的", async () => {
  mkdirSync(GOVERN_DIR, { recursive: true });
  const mk = (id, items) => writeFileSync(join(GOVERN_DIR, `backup-${id}.json`), JSON.stringify({ batchId: id, items }, null, 2));
  // 用独立前缀，避免和本文件里 runAutoGovern 造的批次撞在一起
  mk("glob-a", [{ action: "supersede", id: "a", keepId: "k", priorStatus: "current" }]);
  mk("glob-b", [{ action: "archive", id: "b", priorStatus: "current" }]);
  mk("other-c", [{ action: "supersede", id: "c", keepId: "k", priorStatus: "current" }]);
  assert.equal(listBatches({ pattern: "glob-*" }).length, 2);

  const store = fakeStore([{ id: "a" }, { id: "b" }, { id: "c" }]);
  store.status.set("a", "superseded");
  store.status.set("b", "archived");
  store.status.set("c", "superseded");
  const dry = await undoBatches({ store, pattern: "glob-*", dry: true });
  assert.equal(dry.batches.length, 2);
  assert.equal(dry.changed, 2);
  assert.equal(store.calls.length, 0);
  const r = await undoBatches({ store, pattern: "glob-*" });
  assert.equal(r.changed, 2);
  assert.equal(store.status.get("a"), "current");
  assert.equal(store.status.get("b"), "current");
  assert.equal(store.status.get("c"), "superseded", "别的日期不能被带上");
  await assert.rejects(() => undoBatches({ store, pattern: "2099*" }), /没有匹配/);
});

test("自动一轮也受总库 5% 和 maxBatch 双重限制", async () => {
  // 100 条库 → 5% = 5 条封顶；再造 12 对相似候选，确保候选比配额多
  const entries = [];
  for (let i = 0; i < 12; i++) {
    const text = `第 ${i} 件事实的完整写法，讲的是端口、认证和召回阈值的具体取值`;
    entries.push({ id: `a${i}`, entity: `话题${i}`, date: "2026-11-01", text });
    entries.push({ id: `b${i}`, entity: `话题${i}`, date: "2026-11-02", text });
  }
  while (entries.length < 100) entries.push({ id: `pad${entries.length}`, entity: "杂项", date: "2026-11-03", text: `无关条目 ${entries.length}：讲的是完全不同的内容用来凑数量` });
  const store = fakeStore(entries);
  // 每道题都判 same，且都指向第一条
  const judge = async (cfg, { messages }) => {
    const n = (messages[1].content.match(/^## \d+/gm) || []).length;
    const verdicts = Array.from({ length: n }, (_, k) => ({ i: k + 1, verdict: "same", keep: "1", why: "同一条" }));
    return { text: JSON.stringify({ verdicts }) };
  };
  const r = await runAutoGovern({ store, cfg: cfgOf({}, { maxPerRun: 24 }), judge, search: async () => ({ hits: [] }) });
  assert.equal(r.decisions, 5, "100 条库的 5% 是 5 条");
  assert.equal(r.applied, 5);
  assert.ok(r.batches.every((b) => b.done <= 8), "单批不超过 maxBatch");
});

test("通配也认落地时间：批次号跟日期无关时，按日期照样能撤", async () => {
  const mk = (id, items, at) => writeFileSync(join(GOVERN_DIR, `backup-${id}.json`), JSON.stringify({ batchId: id, at, items }, null, 2));
  mk("rack-77", [{ action: "archive", id: "zz", priorStatus: "current" }], "2026-10-05T10:00:00.000Z");
  mk("rack-78", [{ action: "archive", id: "yy", priorStatus: "current" }], "2026-10-06T10:00:00.000Z");
  const hits = listBatches({ pattern: "2026-10-05*" }).map((b) => b.batchId);
  assert.deepEqual(hits, ["rack-77"]);
  assert.ok(listBatches({ pattern: "rack-7*" }).length === 2, "批次号前缀照样能匹配");
});

test("多批撤销的改动数按条目去重，同一批条目出现两次不算两次", async () => {
  const mk = (id, items) => writeFileSync(join(GOVERN_DIR, `backup-${id}.json`), JSON.stringify({ batchId: id, at: "2026-10-07T10:00:00.000Z", items }, null, 2));
  mk("dup-1", [{ action: "supersede", id: "same", keepId: "k", priorStatus: "current" }]);
  mk("dup-2", [{ action: "supersede", id: "same", keepId: "k", priorStatus: "current" }, { action: "archive", id: "only", priorStatus: "current" }]);
  const store = fakeStore([{ id: "same" }, { id: "only" }]);
  store.status.set("same", "superseded");
  store.status.set("only", "archived");
  const r = await undoBatches({ store, pattern: "dup-*", dry: true });
  assert.equal(r.batches.length, 2);
  assert.equal(r.changed, 2, "same 只算一次，加上 only 一共 2 条");
});
