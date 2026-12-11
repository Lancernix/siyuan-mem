/**
 * 存量治理：规则提名，模型裁决，处置要么 supersede 要么 archive。
 *
 * 三条硬边界，写在代码最前面，改的时候别越线：
 *
 *  1) 规则只提名，不处置。2511 条实测里，「含改为即流水」会把 255 条干掉近一半，
 *     「实体不在正文就算污染」命中 906 条全是误杀。规则的价值是高精度地把几十条
 *     推到人/模型面前，不是替人做决定。
 *  2) 只碰存量。治理不看新写入的条目——刚写进来的还没被用过，判「没价值」没有依据。
 *  3) 落地必须先过影子模式。govern.shadow=true 时只出报告，不写库；两个默认值
 *     （enabled=true / shadow=true）合起来的意思就是「能算、不能动」。
 *
 * 处置复用产品里现成的两个原语：store.supersede（同一事实的旧版本）和
 * store.archive（判无价值，可整批 --undo）。这里不新建状态、不新建字段。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME_DIR } from "../util/config.mjs";
import { hashOf } from "./store.mjs";
import { bigrams } from "./dups.mjs";
import { event } from "../util/log.mjs";

/* ---------- 第一层：确定性规则（只提名） ---------- */

/** 对话残渣：太短，且是对话里的应答或人称自述。 */
const RESIDUE_LEN = 30;
const ACK_START = /^(对|好|行|是的)/;
const CHATTY = /(你|我|咱|哈哈|嗯)/;

export function residueWhy(text) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!t || t.length >= RESIDUE_LEN) return "";
  if (ACK_START.test(t)) return "以应答词开头、不足 30 字";
  if (CHATTY.test(t)) return "含对话人称或语气词、不足 30 字";
  return "";
}

/**
 * 实体污染：名字里有分隔符或名单外字符。
 *
 * 命中只代表「这个名字该修」，不代表「这条条目该删」——906 条误杀就是这么来的。
 * 所以这条规则产出的是实体修复批次，不是丢弃批次。
 */
const ENTITY_OK = /^[\w\u4e00-\u9fa5 .\-+#]+$/;

export function entityPollution(name) {
  const n = String(name ?? "").trim();
  if (!n) return "";
  if (/[;=/\\]/.test(n)) return "实体名含分隔符 ; = / \\";
  if (!ENTITY_OK.test(n)) return "实体名含名单外字符";
  return "";
}

/**
 * 过程流水：开头在讲「改来改去」，且没有结论。
 *
 * 前 60 字是窗口：结论通常在句尾或第二句，窗口太长会把后面正常的说明也算进来，
 * 于是「改了三次最后定成 X」这种该留的也被提名。
 */
const CHANGE = /(改为|改成|改回)/;
const PROCESS = /(本轮|今天|刚才)/;
const CONCLUSION = /(结论|所以|因此|最终|根因|原因|定稿|决定|结果|现在|以后|定成)/;

export function processNoiseWhy(text) {
  const head = String(text ?? "").slice(0, 60);
  if (!CHANGE.test(head) || !PROCESS.test(head)) return "";
  if (CONCLUSION.test(head)) return "";
  return "开头是改动过程、且没有结论";
}

/**
 * 密钥兜底：长串 key 且附近有「密钥/token」字样。
 *
 * 只告警，不处置。真删掉一条带密钥的记忆，等于让人再也不知道那把 key 是干什么
 * 用的；正确动作是换密钥，不是删记忆。
 */
const SECRET = /(?:sk-|mp-)[A-Za-z0-9_-]{8,}/g;
const NEAR_SECRET = /(token|key|密钥|口令|密码)/i;

export function secretWhy(text) {
  const t = String(text ?? "");
  for (const m of t.matchAll(SECRET)) {
    const from = Math.max(0, (m.index ?? 0) - 40);
    const to = Math.min(t.length, (m.index ?? 0) + m[0].length + 40);
    if (NEAR_SECRET.test(t.slice(from, to))) return `疑似密钥 ${m[0].slice(0, 6)}…`;
  }
  return "";
}

/* ---------- 候选召起 ---------- */

/** 精确重复：同一段正文的 hash 相同。这条可以直接走 supersede，不需要模型。 */
export function exactDuplicates(entries) {
  const by = new Map();
  for (const e of entries) {
    const h = hashOf(String(e.text ?? ""));
    if (!by.has(h)) by.set(h, []);
    by.get(h).push(e);
  }
  const groups = [];
  for (const [, list] of by) {
    if (list.length < 2) continue;
    // 留日期新的那条：同一段话写了两遍，后写的那个指针更新。
    const sorted = [...list].sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));
    groups.push({ keep: sorted[0], drop: sorted.slice(1) });
  }
  return groups;
}

/**
 * 同话题下的高相似条目：同一事实被反复改写的形状。
 *
 * 用对称 Dice（2|A∩B|/(|A|+|B|)）而不是单向覆盖率：改写会把句子拉长或缩短，
 * 覆盖率对长度差敏感，Dice 对两侧都算进去，0.55 这个阈值实测能圈出那 6 对。
 */
const MIN_LEN = 6;

export function similarityPairs(entries, { min = 0.55, crossEntity = false } = {}) {
  const items = entries
    .filter((e) => String(e.text ?? "").length >= MIN_LEN)
    .map((e) => ({ ...e, bg: bigrams(e.text) }));
  const pairs = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      if (!crossEntity && a.entity !== b.entity) continue;
      let inter = 0;
      for (const x of a.bg) if (b.bg.has(x)) inter++;
      const dice = (2 * inter) / (a.bg.size + b.bg.size || 1);
      if (dice < min) continue;
      const keep = a.text.length >= b.text.length ? a : b;
      const drop = keep === a ? b : a;
      pairs.push({ keep: { id: keep.id, text: keep.text, date: keep.date }, drop: { id: drop.id, text: drop.text, date: drop.date }, entity: a.entity, sim: Number(dice.toFixed(3)) });
    }
  }
  return pairs.sort((x, y) => y.sim - x.sim);
}

/**
 * 零命中：近 days 天没被召回、同话题条目够多、且带 odor 标记的。
 *
 * 「同话题 >=3 条」这一条是防单条误杀：一个话题只有一条时，零命中可能只是这个
 * 话题本来就冷门，删掉就真没了。同话题里已经有一堆在命中的条目，说明话题在用，
 * 这条零命中的才更像冗余。
 */
export function zeroHitCandidates(entries, per, { days = 90, minSameEntity = 3, now = Date.now() } = {}) {
  const cut = new Date(now - days * 86400_000).toISOString();
  const byEntity = new Map();
  for (const e of entries) {
    const k = String(e.entity ?? "");
    byEntity.set(k, (byEntity.get(k) ?? 0) + 1);
  }
  const out = [];
  for (const e of entries) {
    const hit = per.get(String(e.id));
    if (hit && hit.last && hit.last >= cut) continue;
    const same = byEntity.get(String(e.entity ?? "")) ?? 0;
    if (same < minSameEntity) continue;
    out.push({
      id: e.id,
      entity: e.entity,
      date: e.date,
      text: String(e.text ?? "").slice(0, 120),
      hits: hit?.n ?? 0,
      last: hit?.last ?? "",
      sameEntity: same,
    });
  }
  return out.sort((a, b) => (a.hits - b.hits) || String(a.date ?? "").localeCompare(String(b.date ?? "")));
}

/* ---------- 汇总 ---------- */

/**
 * 出一份报告，不写库。
 *
 * entries 必须是 current（listCurrent 的输出）：superseded / archived 已经是处置
 * 结果，再提名一遍就成了循环处置。
 */
export function buildReport({ entries = [], per = new Map(), queries = 0, cfg = {}, now = Date.now() } = {}) {
  const g = cfg.govern ?? {};
  const days = Number(g.zeroHitDays ?? 90);
  const minSim = Number(g.minSimilarity ?? 0.55);

  const nominate = (why, e) => ({ id: e.id, entity: e.entity ?? "", date: e.date ?? "", why, text: String(e.text ?? "").slice(0, 100) });

  const d1 = [];
  const d2 = new Map();
  const d3 = [];
  const d5 = [];
  for (const e of entries) {
    const r1 = residueWhy(e.text);
    if (r1) d1.push(nominate(r1, e));
    const r2 = entityPollution(e.entity);
    if (r2) {
      const k = String(e.entity ?? "");
      const cur = d2.get(k) ?? { entity: k, why: r2, n: 0, samples: [] };
      cur.n++;
      if (cur.samples.length < 3) cur.samples.push(e.id);
      d2.set(k, cur);
    }
    const r3 = processNoiseWhy(e.text);
    if (r3) d3.push(nominate(r3, e));
    const r5 = secretWhy(e.text);
    if (r5) d5.push(nominate(r5, e));
  }

  const exact = exactDuplicates(entries).map((x) => ({
    keep: { id: x.keep.id, text: String(x.keep.text ?? "").slice(0, 100) },
    drop: x.drop.map((d) => ({ id: d.id, text: String(d.text ?? "").slice(0, 100) })),
  }));

  const similar = similarityPairs(entries, { min: minSim });
  const zero = zeroHitCandidates(entries, per, { days, now });

  return {
    generatedAt: new Date(now).toISOString(),
    total: entries.length,
    queries,
    params: { days, minSimilarity: minSim, shadow: g.shadow !== false, enabled: g.enabled !== false },
    rules: {
      D1: { name: "对话残渣", items: d1 },
      D2: { name: "实体污染", items: [...d2.values()] },
      D3: { name: "过程流水", items: d3 },
      D4: { name: "精确重复", items: exact },
      D5: { name: "疑似密钥", items: d5 },
    },
    similar,
    zeroHit: zero,
    // 候选总量：D2 是实体修复、D5 只告警，都不算进处置配额。
    disposals: d1.length + d3.length + exact.length + similar.length + zero.length,
  };
}

const cutText = (s, n) => String(s ?? "").replace(/\s+/g, " ").slice(0, n);

/** 报告转 Markdown。给人读的版本要短：先看该不该动手，再翻明细。 */
export function renderMarkdown(report) {
  const r = report.rules;
  const lines = [];
  lines.push(`# 存量治理报告 ${report.generatedAt.slice(0, 16).replace("T", " ")}`);
  lines.push("");
  lines.push(`存量 current ${report.total} 条，命中记录 ${report.queries} 次检索；窗口 ${report.params.days} 天，相似阈值 ${report.params.minSimilarity}。`);
  if (!report.queries) {
    // 没有命中记录时 B 组的「零命中」只剩结构信号（同话题 >=3 条），把它说清楚，
    // 否则看上去像「这么多条都没人用过」。
    lines.push("命中记录还是 0 次：sidecar 刚上线，B 组这一轮只有结构信号，先当参考，别据此处置。");
  }
  lines.push(`模式：${report.params.shadow ? "影子（只出报告，不写库）" : "可写（apply 需显式确认）"}。`);
  lines.push("");
  lines.push("| 规则 | 命中 | 性质 |");
  lines.push("|---|---|---|");
  lines.push(`| D1 对话残渣 | ${r.D1.items.length} | 提名，交模型裁决 |`);
  lines.push(`| D2 实体污染 | ${r.D2.items.length} | 实体修复批次，不动条目 |`);
  lines.push(`| D3 过程流水 | ${r.D3.items.length} | 提名，交模型裁决 |`);
  lines.push(`| D4 精确重复 | ${r.D4.items.length} 组 | 可直接 supersede |`);
  lines.push(`| D5 疑似密钥 | ${r.D5.items.length} | 只告警，先换密钥 |`);
  lines.push(`| A 同话题高相似 | ${report.similar.length} 对 | 交模型裁决 |`);
  lines.push(`| B 零命中 | ${report.zeroHit.length} | 交模型裁决 |`);
  lines.push("");
  lines.push(`可处置候选合计 ${report.disposals} 条，占存量 ${(report.total ? (report.disposals / report.total) * 100 : 0).toFixed(1)}%。`);

  const block = (title, items, one) => {
    if (!items.length) return;
    lines.push("");
    lines.push(`## ${title}`);
    for (const it of items.slice(0, 12)) lines.push(one(it));
    if (items.length > 12) lines.push(`…还有 ${items.length - 12} 条`);
  };

  block("D1 对话残渣", r.D1.items, (it) => `- ${it.id} · ${it.entity || "?"} · ${it.why} — ${cutText(it.text, 60)}`);
  block("D2 实体污染", r.D2.items, (it) => `- 「${it.entity}」 ${it.why}（${it.n} 条）`);
  block("D3 过程流水", r.D3.items, (it) => `- ${it.id} · ${it.entity || "?"} — ${cutText(it.text, 60)}`);
  block("D4 精确重复", r.D4.items, (it) => `- 留 ${it.keep.id}，弃 ${it.drop.map((d) => d.id).join(" / ")} — ${cutText(it.keep.text, 50)}`);
  block("A 同话题高相似", report.similar, (it) => `- ${it.sim} ${it.entity || "?"}：留 ${it.keep.id} / 弃 ${it.drop.id} — ${cutText(it.keep.text, 40)}`);
  block("B 零命中", report.zeroHit, (it) => `- ${it.id} · ${it.entity || "?"} · ${it.date || "?"} · 命中 ${it.hits} 次 · 同话题 ${it.sameEntity} 条 — ${cutText(it.text, 50)}`);
  block("D5 疑似密钥", r.D5.items, (it) => `- ${it.id} · ${it.why}（先换密钥再考虑归档）`);

  lines.push("");
  lines.push("下一步：把 D1 / D3 / A / B 的候选交给模型裁决（same → supersede 旧的，worthless → archive，different → 不动），结果先出报告，确认后按批 apply。");
  return lines.join("\n");
}

/* ---------- 处置 ---------- */

export const GOVERN_DIR = join(HOME_DIR, "govern");

/**
 * 把一批裁决落地。
 *
 * 调用方必须先过三道门：govern.enabled 不能是 false、govern.shadow 必须是 false、
 * 人已经看过报告。这里再兜一次底——批量代码一旦被循环调用，事故是成规模的。
 */
export async function applyDecisions({ store, decisions = [], cfg = {}, total = 0, batchId, now = Date.now() }) {
  const g = cfg.govern ?? {};
  if (g.enabled === false) throw new Error("govern.enabled=false：治理全链路已停");
  if (g.shadow !== false) throw new Error("影子模式还没关（govern.shadow=true），只出报告不写库");

  const maxBatch = Number(g.maxBatch ?? 50);
  const maxRatio = Number(g.maxRatio ?? 0.05);
  const cap = Math.min(maxBatch, Math.max(1, Math.floor(total * maxRatio)));
  if (decisions.length > cap) throw new Error(`这批 ${decisions.length} 条超过上限 ${cap} 条（maxBatch=${maxBatch}，maxRatio=${maxRatio}）`);

  const id = batchId ?? new Date(now).toISOString().replace(/[:.]/g, "-");
  mkdirSync(GOVERN_DIR, { recursive: true, mode: 0o700 });

  // 先备份再动。备份要带上正文摘要和当时的状态：撤销的时候需要知道「原来是
  // current 还是 superseded」，restore 的语义就是回到归档前，不是一律回 current。
  const items = [];
  for (const d of decisions) {
    let prior = "";
    try {
      prior = await store.statusOf(d.id);
    } catch {
      /* 查不到状态也继续：备份里留空，撤销时按 current 处理 */
    }
    items.push({ ...d, priorStatus: prior || "current" });
  }
  const backupPath = join(GOVERN_DIR, `backup-${id}.json`);
  writeFileSync(backupPath, JSON.stringify({ batchId: id, at: new Date(now).toISOString(), items }, null, 2) + "\n", { mode: 0o600 });

  const done = [];
  const failed = [];
  for (const d of items) {
    try {
      if (d.action === "supersede") await store.supersede(d.id, d.keepId ?? "");
      else if (d.action === "archive") await store.archive([d.id], { reason: d.reason ?? "治理：判无价值" });
      else throw new Error(`不认识的处置动作 ${d.action}`);
      done.push(d);
    } catch (e) {
      // 单条失败不拖整批：块被手删、属性写一半都会发生，剩下的照常处理。
      failed.push({ id: d.id, error: String(e?.message ?? e) });
    }
  }
  event("govern.apply", { batchId: id, done: done.length, failed: failed.length, backup: backupPath });
  return { batchId: id, backupPath, done, failed };
}
