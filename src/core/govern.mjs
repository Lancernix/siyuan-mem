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
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME_DIR } from "../util/config.mjs";
import { hashOf } from "./store.mjs";
import { bigrams } from "./dups.mjs";
import { dayOf, event } from "../util/log.mjs";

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

/**
 * 报告里的正文打码。
 *
 * D5 的定位是「只告警」，但 nominate 会把正文前 100 字原样塞进报告，而报告是要
 * 给人看、还可能被转发的文件——完整 sk-/mp- 长串一旦落盘就等于又泄露一次。
 * 打码只针对密钥形状的长串，正常正文不动。
 */
export function maskSecrets(text) {
  return String(text ?? "").replace(SECRET, (m) => `${m.slice(0, 3)}***`);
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
 * 覆盖率对长度差敏感，Dice 对两侧都算进去。
 *
 * 比较前先把话题名从正文里摘掉。不摘的话「DSH 的 MCP 靠…」和「DSH 的 MCP 工具
 * 是启动时全量加载」会共用话题名那一串二元组，2108 条实测能凑出 94 对 0.55 以上，
 * 绝大多数是同一个话题的两件不同的事——同一话题不等于同一事实。
 *
 * 输出有上限：2100 条模板化条目实测能凑出 44 万对、200MB JSON，报告和裁决题面
 * 都会被撑爆。所以按相似度排序后做贪心收敛——每个条目最多进 topK 对，全局最多
 * maxPairs 对。裁决只需要「这条和它最像的那几条」。
 */
const MIN_LEN = 6;

export function simTextOf(text, entity) {
  const t = String(text ?? "");
  const name = String(entity ?? "").trim();
  const body = name ? t.split(name).join(" ").replace(/\s+/g, " ").trim() : t;
  return body;
}

export function similarityPairs(entries, { min = 0.55, crossEntity = false, topK = 3, maxPairs = 2000 } = {}) {
  const items = entries
    .map((e) => ({ ...e, body: simTextOf(e.text, e.entity) }))
    .filter((e) => e.body.length >= MIN_LEN)
    .map((e) => ({ ...e, bg: bigrams(e.body) }));
  const all = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      if (!crossEntity && a.entity !== b.entity) continue;
      let inter = 0;
      for (const x of a.bg) if (b.bg.has(x)) inter++;
      const dice = (2 * inter) / (a.bg.size + b.bg.size || 1);
      if (dice < min) continue;
      // 留正文长的那个当默认建议：同一件事写两遍，长的那份信息更全。
      const keep = a.text.length >= b.text.length ? a : b;
      const drop = keep === a ? b : a;
      all.push({ keep: { id: keep.id, text: keep.text, date: keep.date }, drop: { id: drop.id, text: drop.text, date: drop.date }, entity: a.entity, sim: Number(dice.toFixed(3)) });
    }
  }
  all.sort((x, y) => y.sim - x.sim);
  // 贪心：先吃相似度最高的，每个条目最多 topK 对，总量到 maxPairs 就停。
  // 不做这层收敛时，模板化正文会让报告体积随条目数平方增长。
  const used = new Map();
  const pairs = [];
  for (const p of all) {
    if (pairs.length >= maxPairs) break;
    const a = used.get(p.drop.id) ?? 0;
    const b = used.get(p.keep.id) ?? 0;
    if (a >= topK || b >= topK) continue;
    used.set(p.drop.id, a + 1);
    used.set(p.keep.id, b + 1);
    pairs.push(p);
  }
  return pairs;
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
export function buildReport({ entries = [], per = new Map(), queries = 0, cfg = {}, now = Date.now(), min, days: daysOverride, topK, maxPairs } = {}) {
  const g = cfg.govern ?? {};
  // 命令行 --days / --min 要能覆盖配置：README 写了「不带就用配置里的默认」，
  // 之前只读 cfg，于是 `--min 0.1` 静默无效——报告头写着 0.55，人会以为参数坏了。
  const days = Number(daysOverride ?? g.zeroHitDays ?? 90);
  const minSim = Number(min ?? g.minSimilarity ?? 0.55);

  const nominate = (why, e, { mask = false } = {}) => {
    const text = String(e.text ?? "").slice(0, 100);
    return { id: e.id, entity: e.entity ?? "", date: e.date ?? "", why, text: mask ? maskSecrets(text) : text };
  };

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
    // D5 只告警，但报告文件会被保存和转发：正文里的密钥一律打码再入报告。
    const r5 = secretWhy(e.text);
    if (r5) d5.push(nominate(r5, e, { mask: true }));
  }

  const exact = exactDuplicates(entries).map((x) => ({
    keep: { id: x.keep.id, text: String(x.keep.text ?? "").slice(0, 100) },
    drop: x.drop.map((d) => ({ id: d.id, text: String(d.text ?? "").slice(0, 100) })),
  }));

  const similar = similarityPairs(entries, { min: minSim, topK, maxPairs });
  // B 组要有足够长的命中历史才有意义：只查过一两次时，2100 条里 1900 条「零命中」
  // 是必然的，按它处置等于把库清空。门槛按查询次数算，不按天数——闲置几周的机器
  // 天数够了但一次没查过，同样不该开这一组。
  const minQueries = Number(g.minQueriesForZeroHit ?? 200);
  const zeroOk = queries >= minQueries;
  const zero = zeroOk ? zeroHitCandidates(entries, per, { days, now }) : [];

  // 处置配额按「真正会被处理掉的条目数」算，不按决议条数算：
  //  - 一条条目可能被 D1 和 A 组同时提名；
  //  - 同一对既可能进 D4（正文完全相同）又进 A 组，两边给的 keep/drop 方向还可能相反。
  // 直接相加会算出「占存量 21000%」这种数。规则：作为 keep 出现过的 id 不算被处置，
  // 剩下的 drop 加单条提名才是配额。
  const keepIds = new Set();
  for (const grp of exact) keepIds.add(grp.keep.id);
  for (const p of similar) keepIds.add(p.keep.id);
  const dropIds = new Set();
  for (const grp of exact) for (const d of grp.drop) dropIds.add(d.id);
  for (const p of similar) dropIds.add(p.drop.id);
  for (const d of dropIds) if (keepIds.has(d)) dropIds.delete(d);
  const singles = new Set();
  for (const it of d1) singles.add(it.id);
  for (const it of d3) singles.add(it.id);
  for (const z of zero) singles.add(z.id);
  for (const id of singles) dropIds.add(id);
  const involved = dropIds;

  return {
    generatedAt: new Date(now).toISOString(),
    total: entries.length,
    queries,
    params: { days, minSimilarity: minSim, minQueries, shadow: g.shadow !== false, enabled: g.enabled !== false },
    rules: {
      D1: { name: "对话残渣", items: d1 },
      D2: { name: "实体污染", items: [...d2.values()] },
      D3: { name: "过程流水", items: d3 },
      D4: { name: "精确重复", items: exact },
      D5: { name: "疑似密钥", items: d5 },
    },
    similar,
    zeroHit: zero,
    // 候选总量：D2 是实体修复、D5 只告警，都不算进处置配额；同一 ID 只算一次。
    disposals: involved.size,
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
  if (report.queries < report.params.minQueries) {
    // 历史不够长时 B 组整组不开，把原因写清楚：否则一眼看上去是「95% 的库都没用」。
    lines.push(`命中历史只有 ${report.queries} 次检索（门槛 ${report.params.minQueries}），B 组不开：这时「零命中」说明不了任何事。`);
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
  lines.push(`| B 零命中 | ${report.queries >= report.params.minQueries ? report.zeroHit.length : `跳过（历史 ${report.queries}/${report.params.minQueries}）`} | 交模型裁决 |`);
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

/* ---------- 第二层：模型裁决（只产出决议，不写库） ---------- */

const JUDGE_PROMPT = `你是记忆库的存量裁判。输入是一批候选项，两种形状：

- 成对：同一个话题下的两条，判断是不是「同一件事写了两次」。是 → verdict=same，并给出留哪条；不是 → different。
- 单条：判断这条记录本身还有没有保留价值。是 → worth；纯粹是过程噪音/对话残渣 → worthless。

判据：
- 只比事实，不比措辞。「拉 25 磅实际打起来 22.5」和「拉 25 磅实际打 22.5–23」是同一件事；同一话题下讲了两个不同结论的两条不是。
- 数字、条件、结论只要有一处矛盾，就是 different——改写不会改数。
- 单条只有在**读完看不出任何可复用信息**时才判 worthless；看不懂、不确定，一律 worth。

只输出 JSON：
{"verdicts":[{"i":1,"verdict":"same","keep":"1","why":"两边同一组数据"}]}
i 是题号；keep 只在 same 时给，值是 1 或 2（成对题里第几条该留）；why 一句话，不超过 20 字。没有把握的题可以不输出。`;

/**
 * 判过的题记在这里，重跑时跳过。
 *
 * 一题一次模型调用，2100 条存量跑完要十几分钟、几十次调用；中途断了从头再来
 * 等于把钱和时间重花一遍。按题记，跨进程可续。
 */
export const JUDGED_PATH = join(HOME_DIR, "govern", "judged.jsonl");

export function itemKey(it) {
  return it.kind === "pair" ? `${it.keep.id}|${it.drop.id}` : `solo|${it.id}`;
}

/**
 * 已经裁决过的条目。
 *
 * `includeShadow=false` 时跳过影子模式留下的记录：影子只出决议不写库，那些结论
 * 一条都没落地过。真开之后如果还把它们当「判过」，第一天就会是「没有新候选」，
 * 人只能去手改决议文件——把影子当预热用的人正好被自己的预热挡住。
 */
export function loadJudged({ includeShadow = true } = {}) {
  const out = new Set();
  if (!existsSync(JUDGED_PATH)) return out;
  for (const line of readFileSync(JUDGED_PATH, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (!rec?.key) continue;
      if (!includeShadow && rec.shadow) continue;
      out.add(rec.key);
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

export function appendJudged(recs = []) {
  if (!recs.length) return;
  mkdirSync(join(HOME_DIR, "govern"), { recursive: true, mode: 0o700 });
  const at = new Date().toISOString();
  appendFileSync(JUDGED_PATH, recs.map((r) => JSON.stringify({ ...r, at }) + "\n").join(""));
}

/** 渲染一批题目：成对题带编号，单条题直接给正文。 */
export function renderJudgeItems(items) {
  const lines = [];
  items.forEach((it, n) => {
    const i = n + 1;
    if (it.kind === "pair") {
      lines.push(`## ${i} 成对 · 话题「${it.entity || "?"}」`);
      lines.push(`1) ${String(it.keep.text ?? "").slice(0, 200)}`);
      lines.push(`2) ${String(it.drop.text ?? "").slice(0, 200)}`);
    } else {
      lines.push(`## ${i} 单条 · 话题「${it.entity || "?"}」`);
      lines.push(String(it.text ?? "").slice(0, 200));
    }
  });
  return lines.join("\n");
}

/**
 * 报告 → 裁决题面。
 *
 * 不能「先把成对的铺完再拼单条」：库一大，成对候选能有几千条，CLI 又按
 * limit=1000 取，结果高精度的 D1/D3/B 整组被挤掉（实测 2000 对 + 3 条残渣 +
 * 2406 条零命中时，题面里一条残渣都没有）。改成加权轮转：每轮先取 2 条成对、
 * 每个单条组各 1 条，谁都不会被饿死。
 */
/**
 * 从报告里挑候选。
 *
 * 两条容易写错的边界：
 *  - limit 0 就是「一条都不要」，不能用 `Number(0) || 12` 兜成 12；
 *  - exclude 必须在上限之前生效。先截 40 再排除「判过的」，一天天排除下去，
 *    第 N 天池子里全是判过的，`fresh` 空掉，人看到的是「没有新候选」——像是库
 *    治理干净了，其实后 80 条候选永远没被人看过一眼。所以先按 exclude 过滤，
 *    再从干净的池子里轮转着取 limit 条。
 */
export function candidatesOf(report, { limit = 12, exclude } = {}) {
  const want = limit === undefined || limit === null ? 12 : Number(limit);
  const cap = Number.isFinite(want) ? Math.max(0, Math.floor(want)) : 12;
  const skip = exclude instanceof Set ? exclude : null;
  const keep = (it) => !skip || !skip.has(itemKey(it));
  const pairs = (report.similar ?? []).map((p) => ({ kind: "pair", entity: p.entity, keep: p.keep, drop: p.drop, sim: p.sim })).filter(keep);
  const d1 = (report.rules?.D1?.items ?? []).map((it) => ({ kind: "single", rule: "D1", id: it.id, entity: it.entity, text: it.text })).filter(keep);
  const d3 = (report.rules?.D3?.items ?? []).map((it) => ({ kind: "single", rule: "D3", id: it.id, entity: it.entity, text: it.text })).filter(keep);
  const zero = (Array.isArray(report.zeroHit) ? report.zeroHit : [])
    .map((it) => ({ kind: "single", rule: "B", id: it.id, entity: it.entity, text: String(it.text ?? ""), hits: it.hits, last: it.last }))
    .filter(keep);

  const out = [];
  const cursor = { pair: 0, d1: 0, d3: 0, b: 0 };
  const take = (arr, key, n) => {
    for (let k = 0; k < n && out.length < cap && cursor[key] < arr.length; k++) out.push(arr[cursor[key]++]);
  };
  while (out.length < cap) {
    const before = out.length;
    take(pairs, "pair", 2);
    take(d1, "d1", 1);
    take(d3, "d3", 1);
    take(zero, "b", 1);
    if (out.length === before) break;
  }
  return out;
}

/**
 * 把一批候选项交给模型，返回决议。
 *
 * 只产出 {action} 列表，不碰库——影子模式的整条链就到这里为止。不做拆半重试：
 * 一批 6 题塞不下的情况很少见，真解析不出来就整批跳过，下一轮再跑；
 * 存量治理不是热路径，宁可慢一轮也不要在这层加复杂度。
 */
export async function judgeCandidates({ cfg, items = [], chunkSize = 4, chat }) {
  const call = chat ?? (await import("../util/llm.mjs")).chat;
  const verdicts = [];
  const failed = [];
  const parse = (t) => JSON.parse(String(t ?? "").replace(/^\s*```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim());

  for (let start = 0; start < items.length; start += chunkSize) {
    const chunk = items.slice(start, start + chunkSize);
    let parsed;
    // 一次重试。这个模型开思考时会把 max_tokens 吃在推理上、回包是空串：
    // 那是额度问题，不是题目问题，重试一次通常就好，不值得拆批。
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      try {
        const r = await call(cfg, {
          messages: [
            { role: "system", content: JUDGE_PROMPT },
            { role: "user", content: renderJudgeItems(chunk) },
          ],
          json: true,
          tag: "govern",
          // 8k 而不是 2k：四题的答案不到 200 token，推理却能吃掉好几千；
          // 给少了就是「模型什么都没说」的空回包。
          maxTokens: 8192,
        });
        if (process.env.MEM_DEBUG) console.log("[govern 原文]", String(r?.text ?? "").slice(0, 800));
        parsed = parse(r?.text);
      } catch (e) {
        // 只在最后一次尝试记失败：第一次的空回包重试成功的话，不该留一条假的失败。
        if (attempt === 1) failed.push({ from: start, error: String(e?.message ?? e).slice(0, 160) });
      }
    }
    if (!parsed) continue;
    const list = Array.isArray(parsed?.verdicts) ? parsed.verdicts : [];
    for (const v of list) {
      const idx = Number(v?.i) - 1;
      const it = chunk[idx];
      // 越界题号一律丢弃：模型偶尔会把上一批的编号带回来。
      if (!it) continue;
      const verdict = String(v?.verdict ?? "");
      if (verdict === "same" && it.kind === "pair") {
        // keep 只认 1 / 2；别的值按「留第一条」处理，绝不因为模型写错就把两条都改掉。
        const keepFirst = String(v?.keep ?? "1").trim() !== "2";
        const keep = keepFirst ? it.keep : it.drop;
        const drop = keepFirst ? it.drop : it.keep;
        verdicts.push({
          action: "supersede",
          id: drop.id,
          keepId: keep.id,
          reason: String(v?.why ?? "同一事实的旧写法").slice(0, 40),
          kind: "pair",
          entity: it.entity,
          key: itemKey(it),
        });
      } else if (verdict === "worthless" && it.kind === "single") {
        verdicts.push({ action: "archive", id: it.id, reason: String(v?.why ?? "治理：判无价值").slice(0, 40), verdict: "worthless", rule: it.rule, key: itemKey(it) });
      } else if ((verdict === "different" && it.kind === "pair") || (verdict === "worth" && it.kind === "single")) {
        // 不动也算一次裁决结果，要记下来：不然下一轮把它再送一遍，白花一次调用。
        verdicts.push({ action: "none", id: it.kind === "single" ? it.id : it.drop.id, verdict, kind: it.kind, entity: it.entity ?? "", key: itemKey(it) });
      }
    }
  }
  return { verdicts, failed, judged: items.length };
}

/* ---------- 处置 ---------- */

export const GOVERN_DIR = join(HOME_DIR, "govern");

const pad2 = (n) => String(n).padStart(2, "0");

/**
 * 批次号用本地时间，不用 UTC。
 *
 * 之前的批次号是 ISO（UTC）：默认凌晨 4 点那轮在 UTC 里还是前一天，于是
 * `mem govern --undo '2026-12-13*'` 撤不到当天跑的那批，反而能匹配到前一天那批
 * 的号——「按日期把那天动过的全撤回」这个最自然的用法正好指错方向。
 * 备份里的 at 仍然写 ISO（跨时区对表用），批次号老实用本地日，和 dueAuto 一个口径。
 */
export function localStamp(now = Date.now()) {
  const d = new Date(now);
  return `${dayOf(d)}T${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, "0")}`;
}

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

  // 默认 8 而不是 50：思源内核在这类顺序属性写入下会崩（实测 50 条 archive 写到
  // 第 9 条退出重启）。上限是给「一次调用」用的，不是给「一批业务」用的——业务批
  // 再大也该由脚本拆成多次调用，每批之间留出喘息。
  const maxBatch = Number(g.maxBatch ?? 8);
  const maxRatio = Number(g.maxRatio ?? 0.05);
  const cap = Math.min(maxBatch, Math.max(1, Math.floor(total * maxRatio)));

  // 同批冲突先在内存里消解，再走三道门。顺序敏感是真实事故形态：一批里既有
  // archive(B) 又有 supersede(A→B) 时，结果取决于数组顺序，可能留下一条指向
  // 已归档块的取代指针。规则：archive 优先，指向它的 supersede 整条丢掉；同一
  // id 出现两次只留第一条。
  const archived = new Set(decisions.filter((d) => d.action === "archive").map((d) => d.id));
  const seen = new Set();
  const plan = [];
  const conflicts = [];
  for (const d of decisions) {
    if (!d?.id) {
      conflicts.push({ id: "", why: "缺 id" });
      continue;
    }
    if (seen.has(d.id)) {
      conflicts.push({ id: d.id, why: "同批重复出现，只保留第一条" });
      continue;
    }
    if (d.action === "supersede" && archived.has(d.keepId)) {
      conflicts.push({ id: d.id, why: `取代目标 ${d.keepId} 同批被归档，跳过这条 supersede` });
      continue;
    }
    if (d.action === "archive" && archived.size && archived.has(d.id)) {
      /* 归档自己不算冲突，继续 */
    }
    if (d.action !== "supersede" && d.action !== "archive") {
      conflicts.push({ id: d.id, why: `不认识的处置动作 ${d.action}` });
      continue;
    }
    seen.add(d.id);
    plan.push(d);
  }

  if (plan.length > cap) throw new Error(`这批 ${plan.length} 条超过上限 ${cap} 条（maxBatch=${maxBatch}，maxRatio=${maxRatio}）`);

  let id = batchId ?? localStamp(now);
  if (!batchId) {
    // 同毫秒落两批（脚本连调、一轮拆两批几乎没有等待）会写进同一个备份文件：
    // 后一批把前一批的备份顶掉，undo 只能撤回一半，而且看不出少了什么。撞了就加序号。
    const base = id;
    for (let n = 2; existsSync(join(GOVERN_DIR, `backup-${id}.json`)); n++) id = `${base}-${n}`;
  }
  mkdirSync(GOVERN_DIR, { recursive: true, mode: 0o700 });

  // 先备份再动。备份要带上正文摘要和当时的状态：撤销的时候需要知道「原来是
  // current 还是 superseded」，restore 的语义就是回到归档前，不是一律回 current。
  const items = [];
  for (const d of plan) {
    let st = { exists: true, status: "" };
    try {
      // blockState 而不是 statusOf：后者对「块不存在」和「块在但没有 status 属性」
      // 都返回空串，用它判 missing 会把正常条目误判成块没了。
      st = (await store.blockState(d.id)) ?? { exists: true, status: "" };
    } catch {
      /* 查不出来就当作存在：宁可报成功也不要漏处置 */
    }
    items.push({ ...d, priorStatus: st.status || "current", missing: st.exists === false });
  }
  const backupPath = join(GOVERN_DIR, `backup-${id}.json`);
  writeFileSync(backupPath, JSON.stringify({ batchId: id, at: new Date(now).toISOString(), items }, null, 2) + "\n", { mode: 0o600 });

  const done = [];
  const failed = [];
  const skipped = [];
  for (const d of items) {
    try {
      if (d.missing) {
        // blockState 说块不存在 = 被手删或 id 打错。不能算进「已处置」。
        failed.push({ id: d.id, error: "块不存在（blockState 查不到）" });
      } else if (d.action === "supersede") {
        // 报告生成到落地之间库里可能已经变了：这条被手动归档、或已经被别处取代成
        // 另一条。硬改会把「归档原因/归档时间」这类属性和 superseded 混在一起，
        // 变成一条状态自相矛盾的条目——跳过并说清楚。
        const cur = await store.blockState(d.id).catch(() => null);
        if (cur?.exists && cur.status === "archived") {
          skipped.push({ id: d.id, why: "这条已被归档（archived），不改取代状态" });
          continue;
        }
        if (cur?.exists && cur.status === "superseded" && cur.by && d.keepId && cur.by !== d.keepId) {
          skipped.push({ id: d.id, why: `已被另一条取代（→ ${cur.by}），不改写` });
          continue;
        }
        await store.supersede(d.id, d.keepId ?? "");
        // 不在写完立刻回读：思源的 SQL 索引有 3 秒左右的延迟，回读会把成功读成
        // 失败。存在性在备份阶段已经查过一次，这里只认「写调用没抛异常」。
        done.push(d);
      } else {
        const r = await store.archive([d.id], { reason: d.reason ?? "治理：判无价值" });
        if ((r?.changed ?? []).length) done.push(d);
        else if ((r?.skipped ?? []).length) skipped.push({ id: d.id, why: "已经是归档状态" });
        else failed.push({ id: d.id, error: "块不存在（missing）" });
      }
    } catch (e) {
      // 单条失败不拖整批：块被手删、属性写一半都会发生，剩下的照常处理。
      failed.push({ id: d.id, error: String(e?.message ?? e) });
    }
  }
  event("govern.apply", { batchId: id, done: done.length, failed: failed.length, skipped: skipped.length, conflicts: conflicts.length, backup: backupPath });
  return { batchId: id, backupPath, done, failed, skipped, conflicts, dropped: decisions.length - plan.length };
}

/**
 * 列备份批次，可按通配符筛。
 *
 * `2026-12-11*` 这种写法是为了「把昨天那一整轮全撤回来」：一批一批敲短引用不现实，
 * 而批次号本身就是时间戳，通配匹配是它最自然的用法。只认 `*` 和 `?`，不做完整 glob：
 * 路径分隔符和字符组在这种场景里只会是误操作。
 */
export function globToRegExp(pattern) {
  const escaped = String(pattern ?? "").replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + escaped.replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
}

export function listBatches({ pattern, dir = GOVERN_DIR } = {}) {
  if (!existsSync(dir)) return [];
  const rows = readdirSync(dir)
    .filter((f) => /^backup-.+\.json$/.test(f))
    .map((f) => {
      const path = join(dir, f);
      const batchId = f.replace(/^backup-/, "").replace(/\.json$/, "");
      let at = 0;
      let runAt = "";
      try {
        at = statSync(path).mtimeMs;
      } catch {
        /* 拿不到时间就排最后 */
      }
      try {
        runAt = String(JSON.parse(readFileSync(path, "utf8"))?.at ?? "");
      } catch {
        /* 坏备份照样能被批次号匹配到 */
      }
      return { batchId, path, at, runAt, runDay: runAt ? dayOf(new Date(runAt)) : "" };
    })
    .sort((a, b) => a.at - b.at);
  if (!pattern) return rows;
  const re = globToRegExp(pattern);
  // 批次号不一定是日期：脚本自己传的 batchId（rack-1、t1）也存在。所以「2026-12-11*」
  // 除了匹配批次号，还要匹配备份里记的落地时间——按日期撤「那天动过的所有批次」是
  // 最自然的用法，不该因为批次号长得不像时间就漏掉。落地时间按「本地日」比，不按
  // UTC 原文比：凌晨 4 点那轮在 UTC 里还是前一天，按 UTC 匹配会漏掉当天那批、又把
  // 前一天那批带进来——「按日期撤那天」正好指错一天。
  return rows.filter((r) => re.test(r.batchId) || (r.runDay && re.test(r.runDay)));
}

/**
 * 按通配符整批回放（多批）。
 *
 * 单批 undo 只能一条条给批次号，昨天的落地散在十几个批次里，真要全撤就是场体力活。
 * 这里只做「匹配 + 逐批调用 undoBatch」，语义和单批完全一致，批与批之间不合并：
 * 哪批改不了（状态已变）就跳过并计数，不因为一批失败影响别的批。
 */
export async function undoBatches({ store, pattern, dry = false } = {}) {
  if (!pattern) throw new Error("要给批次号或通配符（例如 2026-12-11*）");
  const found = listBatches({ pattern });
  if (!found.length) throw new Error(`没有匹配 ${pattern} 的批次备份`);
  const out = { pattern, dry, batches: [], changed: 0, skipped: 0, failed: 0 };
  // 同一批条目可能出现在多个备份里（先失败一半、后来重试补上的那种）：干跑不改状态，
  // 逐批相加会把同一条算两次。所以「改动数」按去重后的条目算，批明细照旧给。
  const changedIds = new Set();
  for (const b of found) {
    const r = await undoBatch({ store, batchId: b.batchId, dry });
    out.batches.push({ batchId: b.batchId, changed: r.changed.length, skipped: r.skipped.length, failed: r.failed.length });
    for (const c of r.changed) changedIds.add(c.id);
    out.skipped += r.skipped.length;
    out.failed += r.failed.length;
  }
  out.changed = changedIds.size;
  return out;
}

/**
 * 按批次号回放备份：archive 走 restore（回到归档前的状态），supersede 把状态和
 * 取代指针一起写回去。
 *
 * 之前只有备份、没有回放命令——archive 还能 `mem forget --undo` 逐条给短引用，
 * supersede 就只能手改块属性。64 条 supersede 落下去之后没有工具能整体撤回，
 * 这在真实库里是不能接受的。
 */
export async function undoBatch({ store, batchId, dry = false, now = Date.now() }) {
  const key = String(batchId ?? "").trim().replace(/^backup-/, "").replace(/\.json$/, "");
  if (!key) throw new Error("要给批次号（govern --undo 后面跟 batchId 或备份文件名）");
  const path = join(GOVERN_DIR, `backup-${key}.json`);
  if (!existsSync(path)) throw new Error(`找不到备份：${path}`);
  const bak = JSON.parse(readFileSync(path, "utf8"));
  const items = Array.isArray(bak?.items) ? bak.items : [];
  if (!items.length) throw new Error(`备份里没有条目：${path}`);

  const changed = [];
  const skipped = [];
  const failed = [];
  for (const it of items) {
    try {
      const cur = await store.statusOf(it.id).catch(() => "");
      if (it.action === "archive") {
        if (cur !== "archived") {
          skipped.push({ id: it.id, why: `当前是 ${cur || "未知"}，不是归档状态` });
          continue;
        }
        if (dry) { changed.push({ id: it.id, to: it.priorStatus || "current" }); continue; }
        const r = await store.restore([it.id]);
        if ((r?.changed ?? []).length) changed.push({ id: it.id, to: it.priorStatus || "current" });
        else failed.push({ id: it.id, error: "restore 没有改动" });
      } else if (it.action === "supersede") {
        const st = await store.blockState(it.id).catch(() => null);
        const at = st?.status || cur;
        if (at !== "superseded") {
          skipped.push({ id: it.id, why: `当前是 ${at || "未知"}，不是 superseded 状态` });
          continue;
        }
        // 本批撤了 A→B，之后 A 又可能被正常写入取代成 A→C：那时把 A 恢复成 current
        // 就是把一条已被取代的旧结论重新推回召回列表。只认取代指针还是本批的 keepId。
        if (it.keepId && st?.by && st.by !== it.keepId) {
          skipped.push({ id: it.id, why: `已被之后的写入再次取代（→ ${st.by}），不回滚` });
          continue;
        }
        if (dry) { changed.push({ id: it.id, to: it.priorStatus || "current" }); continue; }
        await store.unsupersede(it.id, it.priorStatus || "current");
        changed.push({ id: it.id, to: it.priorStatus || "current" });
      } else {
        skipped.push({ id: it.id, why: `不认识的处置动作 ${it.action}` });
      }
    } catch (e) {
      failed.push({ id: it.id, error: String(e?.message ?? e) });
    }
  }
  if (!dry) event("govern.undo", { batchId: key, changed: changed.length, skipped: skipped.length, failed: failed.length });
  return { batchId: key, path, at: new Date(now).toISOString(), dry, changed, skipped, failed };
}
