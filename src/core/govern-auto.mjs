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
  judgeCandidates,
  loadJudged,
  localStamp,
  undoBatch,
} from "./govern.mjs";
import { hitCounts } from "./hits.mjs";
import { searchEntries } from "./search.mjs";
import { dayOf, event } from "../util/log.mjs";
import { hasModel } from "../util/llm.mjs";
import { clear, raise } from "./alerts.mjs";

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
  // n <= 0 会变成 `i += 0` 的死循环：配置里写个 0 就把 serve 主循环焊死在这里，
  // 而且 inFlight 永不释放，之后每一轮都报「有一轮正在跑」，采集陪着一起停。
  const size = Math.floor(Number(n));
  if (!(size > 0)) throw new Error(`拆批大小必须是正整数，收到 ${n}（看 govern.maxBatch）`);
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

/** 自动路径的上限都得是正整数：0/负数/NaN 在下面每一步都会变成「不动」或死循环。 */
function positive(name, v, fallback) {
  const n = Number(v ?? fallback);
  if (!Number.isFinite(n) || n < 1) throw new Error(`${name} 必须是正整数，收到 ${v}（配置写错了，自动治理不猜）`);
  return Math.floor(n);
}

/**
 * 跑一轮自动治理。
 *
 * 返回值里 applied 是「真的动了几条」，decisions 是「产出了几条决议」——
 * 影子模式下 decisions > 0 而 applied === 0，这就是预期结果。
 */
export async function runAutoGovern({ store, cfg = {}, dry = false, log = () => {}, judge, search, now = Date.now() } = {}) {
  const g = cfg.govern ?? {};
  const auto = g.auto ?? {};
  // kill switch 也要管住自动路径：CLI 那边在 cmdGovern 开头挡了一道，serve 是直接
  // 调这个函数的，没这道检查就会「配置说停了，每天还在偷偷改库」。
  if (g.enabled === false) return { ok: false, reason: "govern.enabled=false，治理已停", candidates: 0, decisions: 0, applied: 0 };
  const maxBatch = positive("govern.maxBatch", g.maxBatch, 8);
  const maxPerRun = positive("govern.auto.maxPerRun", auto.maxPerRun, 24);
  const maxCandidates = positive("govern.auto.maxCandidates", auto.maxCandidates, 40);

  // 没配模型就别往下走：自动任务在后台跑，报错堆在日志里没人看，不如明确返回原因。
  if (!hasModel(cfg)) return { ok: false, reason: "没有可用模型", candidates: 0, decisions: 0, applied: 0 };

  const shadow = g.shadow !== false;
  // --dry 和影子模式一样：都只是预演，一条库都不写。所以 judged 记录也得带上标记，
  // 否则「先 --dry 看一遍再真跑」这一遍真跑会发现自己「没有新候选」——预演把候选吃掉了。
  const preview = shadow || dry;

  // 基线在裁决之前量：它跟本轮动作无关，而且量不到（缺评测集）时得先知道——这批裁决
  // 要是落不了地，记录就不能当成「判过」，否则补上评测集后这些候选永远轮不回来，
  // 人只能去手改那份决议文件。
  const evalPath = auto.evalPath || join(GOVERN_DIR, "..", "eval", "recall-pairs.json");
  const sample = Number(auto.recallSample ?? 0);
  const maxDrop = Number(auto.recallDropPct ?? 3);
  const base = await recallAt5({ pairsPath: evalPath, sample, search });
  const guardOff = !base && auto.allowNoEval !== true;
  // 「这批结论不会落地」的三种情况：影子、--dry、缺评测集被守住。judged 记录统一带
  // shadow 标记，条件好了重新裁决——不会永久占着候选。
  const unlanded = preview || guardOff;

  const { queries, per } = hitCounts({ days: Number(g.zeroHitDays ?? 90) });
  const entries = await store.listCurrent(5000);
  const report = buildReport({ entries, per, queries, cfg });

  // 判过的不再送模型，但排除要在截断之前：影子模式/--dry 留下的记录不算「判过」——
  // 那些结论一条都没落地，真开的第一天不该因为预热过就「没有新候选」。
  const judged = loadJudged({ includeShadow: unlanded });
  const all = candidatesOf(report, { limit: maxCandidates, exclude: judged });
  if (!all.length) return { ok: true, reason: "没有新候选", candidates: 0, decisions: 0, applied: 0 };

  const take = all.slice(0, maxPerRun);
  log(`候选 ${all.length} 条，本轮判 ${take.length} 条`);
  const judgedRes = await judgeCandidates({ cfg, items: take, ...(judge ? { chat: judge } : {}) });
  appendJudged(judgedRes.verdicts.map((v) => ({ key: v.key, action: v.action, verdict: v.verdict ?? "", ...(unlanded ? { shadow: true } : {}) })));

  const verdicts = judgedRes.verdicts.filter((v) => v.action !== "none");
  // 总库 5% 封顶：自动路径没人盯着，配额只能比手动更紧。
  const cap = Math.min(maxPerRun, Math.max(1, Math.floor(entries.length * Number(g.maxRatio ?? 0.05))));
  const decisions = verdicts.slice(0, cap);
  // 文件名和批次号一个口径，都用本地时间：凌晨那轮按 UTC 会落到前一天的文件名上，
  // 人按日期找「今天那份决议」时找不到。
  mkdirSync(GOVERN_DIR, { recursive: true, mode: 0o700 });
  const stem = join(GOVERN_DIR, `decisions-auto-${localStamp(now)}`);
  let file = `${stem}.json`;
  for (let n = 2; existsSync(file); n++) file = `${stem}-${n}.json`;
  // 文件里只放本轮真的会落地的那些：写全量 verdicts 的话，人拿这份文件手改一遍
  // 就会绕过 5% 封顶，自动和手动两边对不上。
  writeFileSync(file, JSON.stringify(decisions, null, 2) + "\n");

  const result = { ok: true, candidates: all.length, judged: judgedRes.judged, failedBatches: judgedRes.failed.length, decisions: decisions.length, applied: 0, file, batches: [], aborted: false };

  if (!decisions.length) {
    log(`裁决 ${judgedRes.judged} 题，没有要处置的`);
    return result;
  }

  // 影子模式或 --dry：只落决议文件，一行库都不动。
  if (preview) {
    result.shadow = true;
    event("govern.auto", { shadow: true, decisions: decisions.length, file });
    log(`影子模式：${decisions.length} 条决议已落 ${file}，未写库`);
    return result;
  }

  result.recallBefore = base ? Number(base.ratio.toFixed(4)) : null;
  // 没评测集就等于没守卫。自动路径一天 24 条无人值守改库，不能在没有兜底的情况下
  // 落地——宁可这轮只出决议文件，等人把 eval/recall-pairs.json 放好。要强开就显式写
  // govern.auto.allowNoEval=true，别让它成为默认行为。
  if (guardOff) {
    result.reason = `没有可用的评测集，自动路径不落地（决议已出，这些候选标成「未落地」，补好 ${evalPath} 后会重新裁决；强开：govern.auto.allowNoEval=true）`;
    result.needsAttention = true;
    raise("govern.guard", `自动治理缺评测集：${decisions.length} 条决议只出没落地，补好 eval/recall-pairs.json 后自动重判`);
    event("govern.auto", { guard: "missing-eval", decisions: decisions.length, file });
    log(result.reason);
    return result;
  }

  if (base) clear("govern.guard");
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
        // 撤回本身也会失败（块被删了、状态又被改过），所以逐批收结果，不能 await 一下
        // 就当撤干净了——实测里 restore 一抛错，日志照样打「已全部撤回」。
        const undone = { batches: 0, changed: 0, skipped: 0, failed: [], errors: [] };
        for (const b of result.batches) {
          try {
            const u = await undoBatch({ store, batchId: b.batchId });
            undone.batches++;
            undone.changed += u.changed.length;
            undone.skipped += u.skipped.length;
            for (const f of u.failed) undone.failed.push({ batchId: b.batchId, id: f.id, error: f.error });
          } catch (e) {
            undone.errors.push({ batchId: b.batchId, error: String(e?.message ?? e).slice(0, 160) });
          }
        }
        result.aborted = true;
        result.undo = undone;
        // applied 写「撤完之后还留在库里的改动数」，不无条件归零：撤回失败的条目还在
        // 库里躺着，而它们已经进了 judged.jsonl，明天不会重判——报 0 等于把它藏起来。
        const left = result.batches.reduce((n, b) => n + b.done, 0) - undone.changed;
        result.applied = Math.max(0, left);
        const bad = undone.failed.length + undone.errors.length;
        if (bad) {
          result.needsAttention = true;
          raise(
            "govern.undo",
            `自动治理撤回不完整：${bad} 条没撤回来（批次 ${result.batches.map((b) => b.batchId).join("、")}），库里可能残留已取代/已归档条目，需手动 mem govern --undo 重试`
          );
        }
        event("govern.auto", { aborted: true, dropPct: result.recallDropPct, batches: result.batches.length, undone: undone.changed, undoFailed: bad });
        log(
          `召回下降 ${result.recallDropPct}% 超过阈值 ${maxDrop}%，已撤回 ${undone.changed} 条` +
            (bad ? `，${bad} 条没撤回来（需人工）` : "，本轮全部撤净")
        );
        return result;
      }
      log(`召回 ${(base.ratio * 100).toFixed(1)}% → ${(after.ratio * 100).toFixed(1)}%（变化 ${(-dropPct).toFixed(2)} 个百分点）`);
    } else {
      // 基线量到了、落地后量不到（评测集被删、JSON 坏了）：守卫这一轮等于没跑，
      // 得说出来——不然「有守卫」是个错觉。
      log("落地后量不到召回（评测集读不出来），本轮守卫未生效，库已按决议改过");
      result.needsAttention = true;
    }
  } else {
    log("没有可用的评测集，本轮跳过召回守卫（allowNoEval=true）");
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
  if ((cfg.govern ?? {}).enabled === false) return { due: false, why: "govern.enabled=false，治理已停" };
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
