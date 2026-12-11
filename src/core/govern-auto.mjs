/**
 * 每日自动治理：出报告 → 模型裁决 → 按批落地 → 召回兜底。
 *
 * 这一层是把已有的零件串起来，不发明新语义：
 *  - 候选、裁决、决议、落地全在 govern.mjs 里；
 *  - 上限、影子、备份、undo 也全在那边；
 *  - 这里只多做两件事：按天跑一次，以及在落地后量一次召回、掉了就自动撤回本轮的批。
 *
 * 硬约束（和 v4 方案的安全阀一一对应）：
 *  1. 每轮动多少条有独立上限（govern.auto.maxPerRun），且仍受总库 5% 封顶；
 *  2. 影子模式下只产决议文件、不写库，跟手动路径完全一致；
 *  3. 召回守卫量的是 eval/recall-pairs.json 的正例命中率（@5），掉超过阈值就把
 *     本轮落过的每一批整批 undo，然后停手——不自作聪明地「再试一次」。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  GOVERN_DIR,
  applyDecisions,
  appendJudged,
  buildReport,
  candidatesOf,
  itemKey,
  judgeCandidates,
  loadJudged,
  undoBatch,
} from "./govern.mjs";
import { hitCounts } from "./hits.mjs";
import { searchEntries } from "./search.mjs";
import { dayOf, event } from "../util/log.mjs";
import { hasModel } from "../util/llm.mjs";

const AUTO_STATE = join(GOVERN_DIR, "auto-state.json");

/** 上一轮自动治理是哪天跑的。用文件而不是内存：容器重启不该重跑一遍。 */
export function readAutoState() {
  try {
    return JSON.parse(readFileSync(AUTO_STATE, "utf8"));
  } catch {
    return { lastDay: "" };
  }
}

function writeAutoState(state) {
  mkdirSync(GOVERN_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(AUTO_STATE, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
}

/**
 * 量一次召回：eval/recall-pairs.json 里带 expect 的正例，命中率 @5。
 *
 * 没有评测集就返回 null——守卫宁可跳过，也不要拿一个编出来的分数去决定要不要回滚。
 * sample > 0 时取前 N 题（固定顺序，日与日之间可比）。
 */
export async function recallAt5({ pairsPath, sample = 0, search } = {}) {
  if (!pairsPath || !existsSync(pairsPath)) return null;
  let pairs;
  try {
    pairs = JSON.parse(readFileSync(pairsPath, "utf8"));
  } catch {
    return null;
  }
  const pos = (Array.isArray(pairs) ? pairs : []).filter((p) => (p?.expect ?? []).length);
  if (!pos.length) return null;
  const use = sample > 0 ? pos.slice(0, sample) : pos;
  const run = search ?? searchEntries;
  let hit = 0;
  for (const p of use) {
    try {
      const r = await run({ q: p.q, limit: 5, silent: true });
      if ((r?.hits ?? []).some((h) => p.expect.includes(h.id))) hit++;
    } catch {
      /* 单题检索失败不计命中，也不算崩：分母保持题目数，掉分如实反映 */
    }
  }
  return { hit, total: use.length, ratio: use.length ? hit / use.length : 0 };
}

const chunk = (arr, n) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

/**
 * 跑一轮自动治理。
 *
 * 返回值里 applied 是「真的动了几条」，decisions 是「产出了几条决议」——
 * 影子模式下 decisions > 0 而 applied === 0，这就是预期结果。
 */
export async function runAutoGovern({ store, cfg = {}, dry = false, log = () => {}, judge, search, now = Date.now() } = {}) {
  const g = cfg.govern ?? {};
  const auto = g.auto ?? {};
  const maxBatch = Number(g.maxBatch ?? 8);
  const maxPerRun = Number(auto.maxPerRun ?? 24);
  const maxCandidates = Number(auto.maxCandidates ?? 40);

  // 没配模型就别往下走：自动任务在后台跑，报错堆在日志里没人看，不如明确返回原因。
  if (!hasModel(cfg)) return { ok: false, reason: "没有可用模型", candidates: 0, decisions: 0, applied: 0 };

  const { queries, per } = hitCounts({ days: Number(g.zeroHitDays ?? 90) });
  const entries = await store.listCurrent(5000);
  const report = buildReport({ entries, per, queries, cfg });

  const all = candidatesOf(report, { limit: maxCandidates });
  const judged = loadJudged();
  const fresh = all.filter((it) => !judged.has(itemKey(it)));
  if (!fresh.length) return { ok: true, reason: "没有新候选", candidates: all.length, decisions: 0, applied: 0 };

  const take = fresh.slice(0, maxPerRun);
  log(`候选 ${all.length} 条，已判 ${all.length - fresh.length}，本轮判 ${take.length} 条`);
  const judgedRes = await judgeCandidates({ cfg, items: take, ...(judge ? { chat: judge } : {}) });
  appendJudged(judgedRes.verdicts.map((v) => ({ key: v.key, action: v.action, verdict: v.verdict ?? "" })));

  const verdicts = judgedRes.verdicts.filter((v) => v.action !== "none");
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const file = join(GOVERN_DIR, `decisions-auto-${stamp}.json`);
  mkdirSync(GOVERN_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(verdicts, null, 2) + "\n");

  // 总库 5% 封顶：自动路径没人盯着，配额只能比手动更紧。
  const cap = Math.min(maxPerRun, Math.max(1, Math.floor(entries.length * Number(g.maxRatio ?? 0.05))));
  const decisions = verdicts.slice(0, cap);
  const result = { ok: true, candidates: all.length, judged: judgedRes.judged, failedBatches: judgedRes.failed.length, decisions: decisions.length, applied: 0, file, batches: [], aborted: false };

  if (!decisions.length) {
    log(`裁决 ${judgedRes.judged} 题，没有要处置的`);
    return result;
  }

  // 影子模式或 --dry：只落决议文件，一行库都不动。
  if (g.shadow !== false || dry) {
    result.shadow = true;
    event("govern.auto", { shadow: true, decisions: decisions.length, file });
    log(`影子模式：${decisions.length} 条决议已落 ${file}，未写库`);
    return result;
  }

  const evalPath = auto.evalPath || join(GOVERN_DIR, "..", "eval", "recall-pairs.json");
  const sample = Number(auto.recallSample ?? 0);
  const maxDrop = Number(auto.recallDropPct ?? 3);
  const base = await recallAt5({ pairsPath: evalPath, sample, search });
  result.recallBefore = base ? Number(base.ratio.toFixed(4)) : null;

  for (const part of chunk(decisions, maxBatch)) {
    const r = await applyDecisions({ store, decisions: part, cfg, total: entries.length });
    result.batches.push({ batchId: r.batchId, done: r.done.length, skipped: r.skipped.length, failed: r.failed.length, conflicts: r.conflicts.length });
    result.applied += r.done.length;
    log(`落地 ${r.done.length} 条（跳过 ${r.skipped.length}，失败 ${r.failed.length}），批 ${r.batchId}`);
  }

  if (base) {
    const after = await recallAt5({ pairsPath: evalPath, sample, search });
    if (after) {
      const dropPct = (base.ratio - after.ratio) * 100;
      result.recallAfter = Number(after.ratio.toFixed(4));
      result.recallDropPct = Number(dropPct.toFixed(2));
      if (dropPct > maxDrop) {
        // 掉太多就整轮撤回：宁可今天白干，也不要让一个没人盯的自动任务悄悄把召回搞坏。
        for (const b of result.batches) await undoBatch({ store, batchId: b.batchId });
        result.aborted = true;
        result.applied = 0;
        event("govern.auto", { aborted: true, dropPct: result.recallDropPct, batches: result.batches.length });
        log(`召回下降 ${result.recallDropPct}% 超过阈值 ${maxDrop}%，本轮 ${result.batches.length} 批已全部撤回`);
        return result;
      }
      log(`召回 ${(base.ratio * 100).toFixed(1)}% → ${(after.ratio * 100).toFixed(1)}%（变化 ${(-dropPct).toFixed(2)} 个百分点）`);
    }
  } else {
    log("没有可用的评测集，本轮跳过召回守卫");
  }

  event("govern.auto", { applied: result.applied, batches: result.batches.length, file });
  return result;
}

/**
 * 该不该在今天跑。
 *
 * 只在整点小时数 >= govern.auto.hour 之后跑一次，且当天没跑过。容器重启不会重跑，
 * 一天最多一次——自动治理不是热路径，多跑一次只是多花调用和多冒一次风险。
 */
export function dueAuto({ cfg = {}, now = Date.now() } = {}) {
  const auto = (cfg.govern ?? {}).auto ?? {};
  if (auto.enabled !== true) return { due: false, why: "govern.auto.enabled 未开" };
  const hour = Number(auto.hour ?? 4);
  const d = new Date(now);
  if (d.getHours() < hour) return { due: false, why: `还没到 ${hour} 点` };
  const today = dayOf(new Date(now));
  const st = readAutoState();
  if (st.lastDay === today) return { due: false, why: "今天已经跑过" };
  return { due: true, day: today };
}

export function markAutoRun({ day = dayOf(new Date()), now = Date.now(), summary = {} } = {}) {
  writeAutoState({ lastDay: day, at: new Date(now).toISOString(), summary });
}
