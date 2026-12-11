/**
 * 治理：规则只提名、相似组召起、零命中判定、处置的三道门。
 *
 * 最要紧的是最后那组：影子模式没关就别想写库，批量超过上限就整批拒绝，
 * 处置前一定先落一份带原状态的备份。这三条错一条，事故都是成规模的。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HOME = mkdtempSync(join(tmpdir(), "mem-govern-"));

const {
  candidatesOf,
  judgeCandidates,
  renderJudgeItems,
  residueWhy,
  entityPollution,
  processNoiseWhy,
  secretWhy,
  exactDuplicates,
  similarityPairs,
  zeroHitCandidates,
  buildReport,
  renderMarkdown,
  applyDecisions,
  undoBatch,
  maskSecrets,
  GOVERN_DIR,
} = await import("../src/core/govern.mjs");

const cfgOf = (over = {}) => ({ govern: { enabled: true, shadow: true, maxBatch: 50, maxRatio: 0.05, ...over } });

/* ---------- 规则 ---------- */

test("D1 对话残渣：短应答提名，正常短结论不提名", () => {
  assert.ok(residueWhy("好的"));
  assert.ok(residueWhy("哈哈那也行"));
  assert.ok(residueWhy("我们这边已经改好了，你看下"));
  // 超过 30 字就不算残渣：长句通常带着上下文。
  assert.equal(residueWhy("我们这边已经改好了，你看下这个链路是不是还需要再确认一遍日志级别和重试次数"), "");
  // 不含应答词、人称、语气词的短事实不该被提名。
  assert.equal(residueWhy("端口 7787"), "");
});

test("D2 实体污染：分隔符与名单外字符", () => {
  assert.ok(entityPollution("a/b"));
  assert.ok(entityPollution("甲;乙"));
  assert.ok(entityPollution("a=b"));
  assert.equal(entityPollution("mcp-adapter"), "");
  assert.equal(entityPollution("思源笔记"), "");
  // 白名单里的符号是 [字母数字下划线 中文 空格 . - + #]，冒号不在内：
  // 它多半是「话题:细节」这种拼接痕迹，正是实体修复批次要的那类。
  assert.ok(entityPollution("node:22"));
});

test("D3 过程流水：有改动过程没结论才提名", () => {
  assert.ok(processNoiseWhy("刚才改成了 5 分钟"));
  assert.ok(processNoiseWhy("今天改成轮询"));
  assert.equal(processNoiseWhy("刚才改成 5 分钟，结论是默认值要更短"), "", "带结论的不提名");
  assert.equal(processNoiseWhy("把间隔改为 5 分钟"), "", "没有过程词（本轮/今天/刚才）不算流水");
  // 超过 60 字窗口的改动描述不算：结论通常跟在后面。
  const long = "当时先在配置文件里把这地方改成了另一种写法，后来又改回来了，".repeat(3);
  assert.equal(processNoiseWhy(long), "");
});

test("D5 疑似密钥：要有长串 key 且附近有说明", () => {
  assert.ok(secretWhy("token 是 sk-abcdefgh1234"));
  assert.ok(secretWhy("密钥 mp-0000000000abcdef 存在服务器上"));
  assert.equal(secretWhy("sk-abcdefgh1234"), "", "没有邻近说明的裸串不算");
  assert.equal(secretWhy("token 放在环境变量里"), "");
});

/* ---------- 候选召起 ---------- */

test("D4 精确重复：同正文成组，留日期新的", () => {
  const entries = [
    { id: "a", entity: "x", date: "2026-11-01", text: "接口超时设 5 秒" },
    { id: "b", entity: "x", date: "2026-12-01", text: "接口超时设 5 秒" },
    { id: "c", entity: "x", date: "2026-12-02", text: "接口超时设 8 秒" },
  ];
  const groups = exactDuplicates(entries);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].keep.id, "b");
  assert.deepEqual(groups[0].drop.map((d) => d.id), ["a"]);
});

test("A 同话题高相似：同话题才算，跨话题不算", () => {
  const entries = [
    { id: "a", entity: "pnpm", date: "2026-11-01", text: "pnpm 的锁文件要一起提交，否则 CI 装出来的版本会漂" },
    { id: "b", entity: "pnpm", date: "2026-11-05", text: "pnpm 锁文件必须一起提交，不然 CI 装出来的版本会漂移" },
    { id: "c", entity: "npm", date: "2026-11-06", text: "pnpm 的锁文件要一起提交，否则 CI 装出来的版本会漂" },
  ];
  const pairs = similarityPairs(entries, { min: 0.55 });
  assert.equal(pairs.length, 1);
  // 默认建议留正文长的那个（信息更全），真正的去留由模型裁决。
  assert.equal(pairs[0].keep.id, "b");
  assert.equal(pairs[0].drop.id, "a");
  assert.ok(pairs[0].sim >= 0.55 && pairs[0].sim <= 1);
});

test("B 零命中：同话题够多、且近期没被召回才算", () => {
  const entries = [
    { id: "a", entity: "e", date: "2026-01-01", text: "很久没被用过的一条" },
    { id: "b", entity: "e", date: "2026-01-02", text: "第二条" },
    { id: "c", entity: "e", date: "2026-01-03", text: "第三条" },
    { id: "d", entity: "solo", date: "2026-01-04", text: "孤零零一条，零命中也不动" },
  ];
  const per = new Map([["b", { n: 3, top1: 1, last: new Date().toISOString() }]]);
  const out = zeroHitCandidates(entries, per, { days: 90, minSameEntity: 3 });
  assert.deepEqual(out.map((x) => x.id), ["a", "c"]);
  assert.ok(!out.some((x) => x.id === "b"), "近期命中过的不算");
  assert.ok(!out.some((x) => x.id === "d"), "同话题不足 3 条的不算");
});

test("报告：统计口径分得开，密钥不进处置配额", () => {
  const entries = [
    { id: "a", entity: "e;f", date: "2026-12-01", text: "好的" },
    { id: "b", entity: "e", date: "2026-12-01", text: "token 是 sk-abcdefgh1234，先记一下" },
    { id: "c", entity: "e", date: "2026-12-01", text: "刚才改成 5 分钟" },
  ];
  const report = buildReport({ entries, per: new Map(), queries: 3, cfg: cfgOf() });
  assert.equal(report.total, 3);
  assert.equal(report.rules.D1.items.length, 1);
  assert.equal(report.rules.D2.items.length, 1);
  assert.equal(report.rules.D3.items.length, 1);
  assert.equal(report.rules.D5.items.length, 1);
  // D2 是实体修复、D5 只告警：两者都不进处置配额。
  assert.equal(report.disposals, report.rules.D1.items.length + report.rules.D3.items.length);
  const md = renderMarkdown(report);
  assert.match(md, /影子/);
  assert.match(md, /D2 实体污染/);
});

test("没有命中历史时 B 组不跑，也不进处置配额", () => {
  const texts = ["端口 7787 是面板", "思源的 token 在配置里", "判重按二元组重合", "召回排除 archived", "原文归档走附件", "服务按十分钟一轮"];
  const entries = texts.map((text, i) => ({ id: `e${i}`, entity: "same", date: "2026-11-01", text }));
  const r = buildReport({ entries, per: new Map(), queries: 0, cfg: cfgOf() });
  assert.deepEqual(r.zeroHit, []);
  assert.equal(r.disposals, 0);
  assert.match(renderMarkdown(r), /B 组不开/);
});

/* ---------- 模型裁决 ---------- */

const fakeReport = () => ({
  similar: [
    { entity: "p", sim: 0.7, keep: { id: "k", text: "锁文件要一起提交" }, drop: { id: "d", text: "锁文件必须一起提交" } },
  ],
  rules: {
    D1: { items: [{ id: "r1", entity: "p", text: "好的" }] },
    D3: { items: [{ id: "r3", entity: "q", text: "刚才改成了 5 分钟" }] },
  },
});

test("题面：成对在前、单条在后，编号连续；limit 生效", () => {
  const items = candidatesOf(fakeReport(), { limit: 3 });
  assert.deepEqual(items.map((i) => i.kind), ["pair", "single", "single"]);
  const text = renderJudgeItems(items);
  assert.match(text, /## 1 成对/);
  assert.match(text, /## 3 单条/);
  assert.equal(candidatesOf(fakeReport(), { limit: 1 }).length, 1);
});

test("裁决：same 留指定那条，worthless 归档，different 不动", async () => {
  const items = candidatesOf(fakeReport(), { limit: 3 });
  const calls = [];
  const chat = async (cfg, { messages }) => {
    calls.push(messages);
    const user = messages.at(-1).content;
    // 第 1 题判同一件事且留第 2 条；第 2 题判 worthless；第 3 题不输出。
    assert.match(user, /成对/);
    return { text: JSON.stringify({ verdicts: [{ i: 1, verdict: "same", keep: "2", why: "同一句话" }, { i: 2, verdict: "worthless", why: "只是应答" }] }) };
  };
  const r = await judgeCandidates({ cfg: {}, items, chat });
  assert.equal(r.judged, 3);
  assert.equal(r.failed.length, 0);
  assert.equal(r.verdicts.length, 2);
  assert.equal(r.verdicts[0].action, "supersede");
  assert.equal(r.verdicts[0].id, "k");
  assert.equal(r.verdicts[0].keepId, "d");
  assert.equal(r.verdicts[0].reason, "同一句话");
  assert.equal(r.verdicts[0].key, "k|d", "题号键按题面顺序算，和模型怎么选无关");
  assert.equal(r.verdicts[1].action, "archive");
  assert.equal(r.verdicts[1].id, "r1");
  assert.equal(calls.length, 1, "3 题一批就够");
});

test("裁决：越界题号和写坏的 keep 不闯祸", async () => {
  const items = candidatesOf(fakeReport(), { limit: 3 });
  const chat = async () => ({ text: JSON.stringify({ verdicts: [{ i: 9, verdict: "same", keep: "2" }, { i: 1, verdict: "same", keep: "???" }, { i: 2, verdict: "same" }] }) });
  const r = await judgeCandidates({ cfg: {}, items, chat });
  // 越界丢弃；keep 写错按留第 1 条；单条题上的 same 无效。
  assert.equal(r.verdicts.length, 1);
  assert.equal(r.verdicts[0].id, "d");
  assert.equal(r.verdicts[0].keepId, "k");
});

test("判为不动也记一笔，重跑不再送审", async () => {
  const items = candidatesOf(fakeReport(), { limit: 3 });
  const chat = async () => ({ text: JSON.stringify({ verdicts: [{ i: 1, verdict: "different", why: "两回事" }, { i: 2, verdict: "worth", why: "有用" }] }) });
  const r = await judgeCandidates({ cfg: {}, items, chat });
  assert.equal(r.verdicts.length, 2);
  assert.deepEqual(r.verdicts.map((v) => v.action), ["none", "none"]);
  assert.equal(r.verdicts[0].key, "k|d");
  assert.equal(r.verdicts[1].key, "solo|r1");
});

test("裁决：解析不出来整批跳过，不抛", async () => {
  const items = candidatesOf(fakeReport(), { limit: 3 });
  const chat = async () => ({ text: "我觉得都还行" });
  const r = await judgeCandidates({ cfg: {}, items, chat });
  assert.equal(r.verdicts.length, 0);
  assert.equal(r.failed.length, 1);
});

/* ---------- 处置的三道门 ---------- */

function fakeStore() {
  const calls = [];
  return {
    calls,
    statusOf: async () => "current",
    blockState: async (id) => ({ exists: true, status: "current", by: "" }),
    supersede: async (id, keepId) => calls.push({ kind: "supersede", id, keepId }),
    archive: async (ids, { reason } = {}) => {
      calls.push({ kind: "archive", ids, reason });
      return { changed: [...ids], skipped: [], missing: 0 };
    },
    restore: async (ids) => ({ changed: [...ids], skipped: [] }),
    unsupersede: async (id, to) => calls.push({ kind: "unsupersede", id, to }),
  };
}

test("影子模式没关，绝不写库", async () => {
  const store = fakeStore();
  await assert.rejects(() => applyDecisions({ store, decisions: [{ id: "a", action: "archive" }], cfg: cfgOf(), total: 100 }), /影子模式/);
  assert.equal(store.calls.length, 0);
});

test("kill switch 关掉后也不写", async () => {
  const store = fakeStore();
  await assert.rejects(
    () => applyDecisions({ store, decisions: [{ id: "a", action: "archive" }], cfg: cfgOf({ enabled: false, shadow: false }), total: 100 }),
    /govern.enabled=false/
  );
  assert.equal(store.calls.length, 0);
});

test("超过单批上限整批拒绝，不做一半", async () => {
  const store = fakeStore();
  const decisions = Array.from({ length: 6 }, (_, i) => ({ id: `id${i}`, action: "archive" }));
  await assert.rejects(() => applyDecisions({ store, decisions, cfg: cfgOf({ shadow: false, maxBatch: 5 }), total: 1000 }), /超过上限/);
  assert.equal(store.calls.length, 0);
});

test("落地：先备份原状态，再逐条处置，单条失败不拖整批", async () => {
  const store = fakeStore();
  store.supersede = async () => {
    throw new Error("块不在了");
  };
  const decisions = [
    { id: "a", action: "archive", reason: "对话残渣" },
    { id: "b", action: "supersede", keepId: "keep" },
  ];
  const r = await applyDecisions({ store, decisions, cfg: cfgOf({ shadow: false }), total: 100, batchId: "t1" });
  assert.equal(r.done.length, 1);
  assert.equal(r.failed.length, 1);
  assert.ok(existsSync(join(GOVERN_DIR, "backup-t1.json")));
  const backup = JSON.parse(readFileSync(join(GOVERN_DIR, "backup-t1.json"), "utf8"));
  assert.equal(backup.items.length, 2);
  assert.equal(backup.items[0].priorStatus, "current");
  assert.equal(store.calls[0].kind, "archive");
  assert.equal(store.calls[0].reason, "对话残渣");
});

/* ---------- 审出来的缺陷，回归用 ---------- */

test("B 组零命中会进裁决题面（之前只出现在报告里）", () => {
  const report = {
    similar: [],
    zeroHit: [{ id: "z1", entity: "话题", date: "2026-01-01", text: "没人用过的条目", hits: 0, last: "" }],
    rules: { D1: { items: [] }, D3: { items: [] } },
  };
  const items = candidatesOf(report, { limit: 10 });
  assert.equal(items.length, 1);
  assert.equal(items[0].rule, "B");
  assert.equal(items[0].kind, "single");
});

test("候选里没有 zeroHit 字段时按空处理，不炸", () => {
  const report = { similar: [], rules: { D1: { items: [] }, D3: { items: [] } } };
  assert.deepEqual(candidatesOf(report, { limit: 5 }), []);
});

test("--min / --days 覆盖配置，报告头跟着变", () => {
  const texts = ["端口 7787 是面板", "面板端口 7787 走 basic 认证", "召回排除 archived 状态"];
  const entries = texts.map((text, i) => ({ id: `e${i}`, entity: "same", date: "2026-11-01", text }));
  const loose = buildReport({ entries, per: new Map(), queries: 0, cfg: cfgOf({ minSimilarity: 0.99 }) });
  assert.equal(loose.similar.length, 0);
  const tight = buildReport({ entries, per: new Map(), queries: 0, cfg: cfgOf({ minSimilarity: 0.99 }), min: 0.2 });
  assert.ok(tight.similar.length > 0);
  assert.equal(tight.params.minSimilarity, 0.2);
  // days 也要能改，且写进报告
  const r2 = buildReport({ entries, per: new Map(), queries: 0, cfg: cfgOf(), days: 7 });
  assert.equal(r2.params.days, 7);
});

test("相似对有上限：模板化正文不会把报告撑成平方级", () => {
  const entries = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, entity: "same", date: "2026-11-01", text: "同一条模板化的正文内容，讲的是同一件事，只是日期不同" }));
  const capped = similarityPairs(entries, { min: 0.5, topK: 2, maxPairs: 5 });
  assert.equal(capped.length, 5);
  // 每个条目最多进 topK 对
  const per = new Map();
  for (const p of capped) {
    per.set(p.drop.id, (per.get(p.drop.id) ?? 0) + 1);
    per.set(p.keep.id, (per.get(p.keep.id) ?? 0) + 1);
  }
  assert.ok([...per.values()].every((n) => n <= 2));
});

test("处置配额按条目去重，不按提名次数相加", () => {
  const text = "好的";
  const entries = [
    { id: "dup", entity: "same", date: "2026-11-01", text: "端口 7787 是面板端口，配置在 conf 里" },
    { id: "dup2", entity: "same", date: "2026-11-02", text: "端口 7787 是面板端口，配置在 conf 里" },
    { id: "x", entity: "same", date: "2026-11-03", text },
  ];
  const r = buildReport({ entries, per: new Map(), queries: 0, cfg: cfgOf(), min: 0.5 });
  // dup 与 dup2 正文完全相同：D4 留 dup2、A 组留 dup，方向相反但只是同一对。
  // 真正的处置只有「归档 x」这一条，配额不能算成 2 或 3。
  assert.equal(r.disposals, 1);
});

test("D5 报告里正文要打码，密钥不能整串落盘", () => {
  const secret = "sk-AbCdEf1234567890XyZ";
  const entries = [{ id: "k1", entity: "配置", date: "2026-11-01", text: `密钥 token 是 ${secret}，别外传` }];
  const r = buildReport({ entries, per: new Map(), queries: 0, cfg: cfgOf() });
  assert.equal(r.rules.D5.items.length, 1);
  assert.ok(!r.rules.D5.items[0].text.includes(secret));
  assert.ok(r.rules.D5.items[0].text.includes("sk-***"));
  assert.equal(maskSecrets(`a ${secret} b`), "a sk-*** b");
});

test("块不存在时记为失败，不冒充已处置", async () => {
  const store = fakeStore();
  store.statusOf = async () => "";
  store.blockState = async () => ({ exists: false, status: "", by: "" });
  const r = await applyDecisions({ store, decisions: [{ id: "gone", action: "archive" }], cfg: cfgOf({ shadow: false }), total: 100, batchId: "t-missing" });
  assert.equal(r.done.length, 0);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0].error, /块不存在/);
  assert.equal(store.calls.length, 0);
});

test("同批 archive(B) + supersede(A→B) 先消解冲突，不留指向归档块的指针", async () => {
  const store = fakeStore();
  const decisions = [
    { id: "b", action: "archive", reason: "判无价值" },
    { id: "a", action: "supersede", keepId: "b" },
    { id: "c", action: "supersede", keepId: "a" },
  ];
  const r = await applyDecisions({ store, decisions, cfg: cfgOf({ shadow: false }), total: 100, batchId: "t-conflict" });
  assert.equal(r.conflicts.length, 1);
  assert.match(r.conflicts[0].why, /同批被归档/);
  // 只执行了 archive(b) 和 supersede(c→a)
  assert.deepEqual(store.calls.map((c) => `${c.kind}:${c.id ?? c.ids?.[0]}`).sort(), ["archive:b", "supersede:c"]);
});

test("同批同一 id 出现两次只执行一次", async () => {
  const store = fakeStore();
  const decisions = [
    { id: "a", action: "archive", reason: "第一次" },
    { id: "a", action: "archive", reason: "第二次" },
  ];
  const r = await applyDecisions({ store, decisions, cfg: cfgOf({ shadow: false }), total: 100, batchId: "t-dup" });
  assert.equal(r.done.length, 1);
  assert.equal(r.conflicts.length, 1);
  assert.equal(store.calls.length, 1);
});

test("undo 按备份整批回放：archive 走 restore，supersede 走 unsupersede", async () => {
  const store = fakeStore();
  const decisions = [
    { id: "a", action: "archive", reason: "对话残渣" },
    { id: "b", action: "supersede", keepId: "keep" },
  ];
  const applied = await applyDecisions({ store, decisions, cfg: cfgOf({ shadow: false }), total: 100, batchId: "t-undo" });
  assert.equal(applied.done.length, 2);
  // 模拟写完之后的真实状态（undo 走 blockState，statusOf 只在 archive 分支用）
  store.statusOf = async (id) => (id === "a" ? "archived" : "superseded");
  store.blockState = async (id) => ({ exists: true, status: id === "a" ? "archived" : "superseded", by: id === "b" ? "keep" : "" });
  const dry = await undoBatch({ store, batchId: applied.batchId, dry: true });
  assert.equal(dry.changed.length, 2);
  assert.equal(store.calls.length, 2);
  const r = await undoBatch({ store, batchId: applied.batchId });
  assert.deepEqual(r.changed.map((c) => c.id).sort(), ["a", "b"]);
  assert.ok(store.calls.some((c) => c.kind === "unsupersede" && c.id === "b" && c.to === "current"));
  assert.equal(r.skipped.length, 0);
});

test("undo 遇到已经不是原状态的就跳过，不硬改", async () => {
  const store = fakeStore();
  await applyDecisions({ store, decisions: [{ id: "a", action: "archive" }], cfg: cfgOf({ shadow: false }), total: 100, batchId: "t-undo2" });
  store.statusOf = async () => "current";
  store.blockState = async () => ({ exists: true, status: "current", by: "" });
  const r = await undoBatch({ store, batchId: "t-undo2" });
  assert.equal(r.changed.length, 0);
  assert.equal(r.skipped.length, 1);
});

test("题面配额轮转：成对再多也挤不掉 D1 和 B 组", () => {
  const pairs = Array.from({ length: 2000 }, (_, i) => ({ keep: { id: `k${i}` }, drop: { id: `d${i}` }, entity: "e", sim: 0.9 }));
  const report = {
    similar: pairs,
    zeroHit: Array.from({ length: 2406 }, (_, i) => ({ id: `z${i}`, entity: "e", text: "零命中条目" })),
    rules: { D1: { items: [{ id: "r1", entity: "e", text: "好的" }, { id: "r2", entity: "e", text: "哈哈行" }, { id: "r3", entity: "e", text: "嗯嗯" }] }, D3: { items: [{ id: "p1", entity: "e", text: "刚才改成 5 分钟" }] } },
  };
  const items = candidatesOf(report, { limit: 12 });
  assert.equal(items.length, 12);
  assert.ok(items.some((i) => i.rule === "D1"), "D1 不该被成对候选挤掉");
  assert.ok(items.some((i) => i.rule === "B"), "B 组不该被成对候选挤掉");
  assert.ok(items.some((i) => i.kind === "pair"));
});

test("块在但没有 status 属性时按 current 处置，不算块不存在", async () => {
  const store = fakeStore();
  store.blockState = async () => ({ exists: true, status: "", by: "" });
  const r = await applyDecisions({ store, decisions: [{ id: "noattr", action: "archive" }], cfg: cfgOf({ shadow: false }), total: 100, batchId: "t-noattr" });
  assert.equal(r.failed.length, 0);
  assert.equal(r.done.length, 1);
  const backup = JSON.parse(readFileSync(join(GOVERN_DIR, "backup-t-noattr.json"), "utf8"));
  assert.equal(backup.items[0].priorStatus, "current");
});

test("undo 不把「之后又被正常取代」的条目恢复成 current", async () => {
  const store = fakeStore();
  await applyDecisions({ store, decisions: [{ id: "old", action: "supersede", keepId: "keepA" }], cfg: cfgOf({ shadow: false }), total: 100, batchId: "t-undo3" });
  // 本批撤了 old→keepA，之后正常写入把 old 取代成 old→keepB
  store.blockState = async () => ({ exists: true, status: "superseded", by: "keepB" });
  const r = await undoBatch({ store, batchId: "t-undo3" });
  assert.equal(r.changed.length, 0);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].why, /再次取代/);
  // 取代指针还是本批的 keepId 时才回滚
  store.blockState = async () => ({ exists: true, status: "superseded", by: "keepA" });
  const r2 = await undoBatch({ store, batchId: "t-undo3" });
  assert.equal(r2.changed.length, 1);
});

test("limit: 0 就是一条都不要，不兜成默认 12", () => {
  const report = {
    similar: Array.from({ length: 5 }, (_, i) => ({ keep: { id: `k${i}` }, drop: { id: `d${i}` }, entity: "e", sim: 0.9 })),
    zeroHit: [],
    rules: { D1: { items: [] }, D3: { items: [] } },
  };
  assert.equal(candidatesOf(report, { limit: 0 }).length, 0);
  assert.equal(candidatesOf(report, {}).length, 5);
});

test("报告之后被手动归档的条目，落地时不硬改成 superseded", async () => {
  const store = fakeStore();
  store.blockState = async () => ({ exists: true, status: "archived", by: "" });
  const r = await applyDecisions({ store, decisions: [{ id: "a", action: "supersede", keepId: "k" }], cfg: cfgOf({ shadow: false }), total: 100, batchId: "t-arch-changed" });
  assert.equal(r.done.length, 0);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].why, /已被归档/);
  assert.equal(store.calls.length, 0);
});

test("已经被别处取代成另一条的，落地时也跳过", async () => {
  const store = fakeStore();
  store.blockState = async () => ({ exists: true, status: "superseded", by: "other" });
  const r = await applyDecisions({ store, decisions: [{ id: "a", action: "supersede", keepId: "k" }], cfg: cfgOf({ shadow: false }), total: 100, batchId: "t-sup-changed" });
  assert.equal(r.done.length, 0);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].why, /已被另一条取代/);
});

test("缺块报错文案指向 blockState，不再写 statusOf", async () => {
  const store = fakeStore();
  store.blockState = async () => ({ exists: false, status: "", by: "" });
  const r = await applyDecisions({ store, decisions: [{ id: "gone", action: "archive" }], cfg: cfgOf({ shadow: false }), total: 100, batchId: "t-msg" });
  assert.match(r.failed[0].error, /blockState/);
});
