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
const { GOVERN_DIR, applyDecisions, globToRegExp, listBatches, undoBatches } = await import("../src/core/govern.mjs");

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
  // 这条测的是配额，不是守卫：显式允许没有评测集时落地，否则会被「缺评测集不落地」挡住
  const r = await runAutoGovern({ store, cfg: cfgOf({}, { maxPerRun: 24, allowNoEval: true }), judge, search: async () => ({ hits: [] }) });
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

/* ---------- 第二轮审查补的护栏 ---------- */

// 造 n 组两两正文相同的条目：每组刚好一对相似候选，够喂多轮。
function pairEntries(n, tag) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const text = `${tag} 第 ${i} 件事的完整写法，讲的是端口 ${7000 + i} 和认证方式`;
    out.push({ id: `${tag}k${i}`, entity: `话题${tag}${i}`, date: "2026-11-01", text });
    out.push({ id: `${tag}d${i}`, entity: `话题${tag}${i}`, date: "2026-11-02", text });
  }
  return out;
}

// 成对题一律判「不同」：只消耗裁决名额，不产生决议，方便只看「今天还能不能前进」。
const judgeDifferent = async (cfg, { messages }) => {
  const body = messages[1].content;
  const n = (body.match(/^## \d+ /gm) || []).length;
  return { text: JSON.stringify({ verdicts: Array.from({ length: n }, (_, k) => ({ i: k + 1, verdict: "different", why: "不动" })) }) };
};

test("候选不会因为上限截断而饿死：每天都有新候选可判", async () => {
  const entries = pairEntries(60, "starve");
  const store = fakeStore(entries);
  const cfg = cfgOf({}, { maxCandidates: 10, maxPerRun: 8 });
  const seen = [];
  for (let d = 1; d <= 4; d++) {
    const r = await runAutoGovern({ store, cfg, judge: judgeDifferent, now: Date.parse(`2026-12-0${d}T04:00:00+08:00`) });
    seen.push(r.judged ?? 0);
    assert.notEqual(r.reason, "没有新候选", `第 ${d} 天不该已经没有新候选（库里有 60 对，只判过 ${seen.reduce((a, b) => a + b, 0)} 条）`);
  }
  assert.deepEqual(seen, [8, 8, 8, 8], "候选上限 10 只该限制「一次看多少」，不该限制「总共能看多少」");
});

test("maxBatch 写成 0 直接报错，不会把主循环卡死", async () => {
  const entries = pairEntries(3, "guarded");
  const store = fakeStore(entries);
  await assert.rejects(
    () => runAutoGovern({ store, cfg: cfgOf({ maxBatch: 0 }), judge: judgeDifferent }),
    /maxBatch 必须是正整数/
  );
  await assert.rejects(
    () => runAutoGovern({ store, cfg: cfgOf({}, { maxPerRun: 0 }), judge: judgeDifferent }),
    /maxPerRun 必须是正整数/
  );
});

test("影子模式判过的条目，真开了还会再判一遍（影子只是预演）", async () => {
  const entries = pairEntries(8, "shadowflip");
  const store = fakeStore(entries);
  const judge = async (cfg, { messages }) => {
    const n = (messages[1].content.match(/^## \d+ /gm) || []).length;
    return { text: JSON.stringify({ verdicts: Array.from({ length: n }, (_, k) => ({ i: k + 1, verdict: "different", why: "不动" })) }) };
  };
  const shadowRun = await runAutoGovern({ store, cfg: cfgOf({ shadow: true }, { maxPerRun: 8, allowNoEval: true }), judge, now: Date.parse("2026-12-05T04:00:00+08:00") });
  assert.equal(shadowRun.judged, 8);
  assert.equal(store.calls.length, 0);
  // 同一天把 shadow 关掉：这批条目没落地过，应该重新过模型，而不是「没有新候选」
  const realRun = await runAutoGovern({ store, cfg: cfgOf({ shadow: false }, { maxPerRun: 8, allowNoEval: true }), judge, now: Date.parse("2026-12-05T05:00:00+08:00") });
  assert.equal(realRun.reason, undefined);
  assert.equal(realRun.judged, 8, "影子判过的条目在真跑时应该重新裁决");
});

test("撤回失败不吞：applied 保留残留数、报警、标 needsAttention", async () => {
  writePairs([
    { q: "a", expect: ["k9"] },
    { q: "b", expect: ["k9"] },
    { q: "c", expect: ["k9"] },
    { q: "d", expect: ["k9"] },
  ]);
  const entries = [
    { id: "k9", entity: "话题", date: "2026-11-01", text: "同一件事实的完整写法，讲的是撤回失败和告警" },
    { id: "d9", entity: "话题", date: "2026-11-02", text: "同一件事实的完整写法，讲的是撤回失败和告警" },
  ];
  const store = fakeStore(entries);
  // 库里撤不动了：restore / unsupersede 都抛错
  store.restore = async () => {
    throw new Error("思源 500");
  };
  store.unsupersede = async () => {
    throw new Error("思源 500");
  };
  const judge = async () => ({ text: JSON.stringify({ verdicts: [{ i: 1, verdict: "same", keep: "1", why: "同一条" }] }) });
  let call = 0;
  const search = async () => (++call <= 4 ? { hits: [{ id: "k9" }] } : { hits: [{ id: "zzz" }] });
  const r = await runAutoGovern({ store, cfg: cfgOf({}, { recallDropPct: 3, evalPath: pairsFile }), judge, search });
  assert.equal(r.aborted, true);
  assert.equal(r.applied, 1, "撤不回来就还是 1 条留在库里，不能报 0");
  assert.equal(r.needsAttention, true);
  assert.equal(r.undo.failed.length + r.undo.errors.length, 1);
  const { alerts } = await import("../src/core/alerts.mjs");
  assert.ok(alerts().some((a) => a.kind === "govern.undo"), "撤不干净要落到告警里，不能只在日志里过一句");
});

test("批次号用本地日：凌晨跑的那批能被 --undo 2026-12-13* 撤到", async () => {
  const now = Date.parse("2026-12-13T04:00:00+08:00");
  const store = fakeStore([{ id: "nat1", entity: "e", date: "2026-11-01", text: "一条要归档的正文，讲的是本地日批次号" }]);
  const r = await applyDecisions({ store, decisions: [{ id: "nat1", action: "archive" }], cfg: cfgOf({}), total: 100, now });
  assert.ok(r.batchId.startsWith("2026-12-13T"), `批次号该是本地日，实际 ${r.batchId}`);
  assert.ok(listBatches({ pattern: "2026-12-13*" }).some((b) => b.batchId === r.batchId));
  assert.equal(listBatches({ pattern: "2026-12-12*" }).some((b) => b.batchId === r.batchId), false);
});

test("--dry 预演不消耗候选：真跑时同样这批还要判", async () => {
  const entries = pairEntries(8, "dryflip");
  const store = fakeStore(entries);
  const cfg = cfgOf({ shadow: false }, { allowNoEval: true });
  const dryRun = await runAutoGovern({ store, cfg, dry: true, judge: judgeDifferent, now: Date.parse("2026-12-06T04:00:00+08:00") });
  assert.equal(dryRun.judged, 8);
  assert.equal(store.calls.length, 0, "预演一行库都不该动");
  assert.ok(dryRun.file.includes("2026-12-06"), `决议文件名该按本地日，实际 ${dryRun.file}`);
  const realRun = await runAutoGovern({ store, cfg, judge: judgeDifferent, now: Date.parse("2026-12-06T05:00:00+08:00") });
  assert.equal(realRun.reason, undefined);
  assert.equal(realRun.judged, 8, "--dry 判过的条目在真跑时应该重新裁决");
});

test("同一毫秒落两批不会互相顶掉备份", async () => {
  const now = Date.parse("2026-12-07T04:00:00+08:00");
  const store = fakeStore([
    { id: "col1", entity: "e", date: "2026-11-01", text: "第一条要归档的正文，讲的是备份文件撞名" },
    { id: "col2", entity: "e", date: "2026-11-01", text: "第二条要归档的正文，讲的是备份文件撞名" },
  ]);
  const cfg = cfgOf({});
  const a = await applyDecisions({ store, decisions: [{ id: "col1", action: "archive" }], cfg, total: 100, now });
  const b = await applyDecisions({ store, decisions: [{ id: "col2", action: "archive" }], cfg, total: 100, now });
  assert.notEqual(a.batchId, b.batchId);
  assert.ok(existsSync(a.backupPath) && existsSync(b.backupPath), "两批的备份都得留着，否则 undo 只能撤一半");
});

test("没有评测集：自动路径只出决议，不落地", async () => {
  const entries = pairEntries(6, "noeval");
  const store = fakeStore(entries);
  // 判「同一条」→ 有真决议，但守卫不可用
  const judge = async (cfg, { messages }) => {
    const n = (messages[1].content.match(/^## \d+ /gm) || []).length;
    return { text: JSON.stringify({ verdicts: Array.from({ length: n }, (_, k) => ({ i: k + 1, verdict: "same", keep: "1", why: "同一条" })) }) };
  };
  const r = await runAutoGovern({ store, cfg: cfgOf({}, { evalPath: join(GOVERN_DIR, "nope-no-eval.json") }), judge });
  assert.ok(r.decisions > 0, "决议还是要出，人能看到这轮想动什么");
  assert.equal(r.applied, 0, "没有守卫就不许落地");
  assert.equal(store.calls.length, 0);
  assert.equal(r.needsAttention, true);
  assert.match(r.reason, /没有可用的评测集/);
  assert.ok(existsSync(r.file));
  const { alerts } = await import("../src/core/alerts.mjs");
  assert.ok(alerts().some((a) => a.kind === "govern.guard"), "关键拒绝原因要进告警条，不能只写日志");

  // 这批候选没落地，所以不算「判过」：补上评测集之后要重新裁决，而不是永远卡住
  writeFileSync(join(GOVERN_DIR, "nope-no-eval.json"), JSON.stringify([{ q: "a", expect: ["x"] }]));
  const r2 = await runAutoGovern({ store, cfg: cfgOf({}, { evalPath: join(GOVERN_DIR, "nope-no-eval.json") }), judge });
  assert.equal(r2.reason, undefined);
  assert.equal(r2.judged, 6, "缺评测集时判过但没落地的候选，补上评测集后要重判");
  assert.ok(r2.applied > 0, "这回守卫可用，应该真的落地");
});
