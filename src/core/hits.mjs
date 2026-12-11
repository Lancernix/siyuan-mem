/**
 * 检索命中的 sidecar。
 *
 * 日志里的 memory.hit 只记了「这次命中了几个话题」，记不到具体条目——一个话题
 * 底下十几条，哪条一直被召回、哪条从写完就没人用过，从日志反推不出来。治理要
 * 判「这条还有价值吗」，靠的就是这个信号：一条从没命中过的条目和一条天天被召回
 * 的条目，处置方式完全不同。
 *
 * 一行一次检索，只记按排名排好的块 id，不记正文：正文在思源里，这里记全文等于
 * 又造一个没治理过的记忆库。
 *
 * 空手不记。零命中在 miss 事件里，这里只回答「谁被用过」；两类记录混在一起，
 * 统计时每次都要先把空集滤掉。
 *
 * 所有写入 fail-open：sidecar 写不进去不能让检索失败，也不能刷满 stderr。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { HOME_DIR } from "../util/config.mjs";
import { dayOf } from "../util/log.mjs";

const DIR = join(HOME_DIR, "hits");
/** 保留期。治理看的是 90 天窗口，留两倍余量，够做同比。 */
export const KEEP_DAYS = 180;
/** 单条检索最多记多少个 id。检索默认返回 5-10 条，给到 20 是给 limit 放开时留的。 */
const MAX_IDS = 20;

let broken = false;

export function hitsPath(day = dayOf()) {
  return join(DIR, `${day}.jsonl`);
}

/**
 * 记一次检索命中。返回是否写成功——调用方不需要它，测试和自检要。
 */
export function recordHits({ q = "", source = "", hits = [] } = {}) {
  try {
    if (!Array.isArray(hits) || !hits.length) return false;
    mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const rec = {
      ts: new Date().toISOString(),
      q: String(q ?? "").slice(0, 60),
      src: String(source ?? ""),
      n: hits.length,
      ids: hits.slice(0, MAX_IDS).map((h) => String(h?.id ?? "")).filter(Boolean),
    };
    appendFileSync(hitsPath(), JSON.stringify(rec) + "\n");
    return true;
  } catch (e) {
    if (!broken) {
      broken = true;
      process.stderr.write(`! 命中记录写不进去（${e?.message ?? e}），治理统计会缺这一层\n`);
    }
    return false;
  }
}

/** 读最近 days 天的记录。坏行（写到一半、手工改坏）跳过，不让一行脏数据拖死统计。 */
export function readHits({ days = KEEP_DAYS, now = Date.now() } = {}) {
  if (!existsSync(DIR)) return [];
  const cut = now - days * 86400_000;
  const out = [];
  for (const f of readdirSync(DIR)) {
    if (!f.endsWith(".jsonl")) continue;
    const t = Date.parse(f.slice(0, 10) + "T00:00:00");
    if (Number.isFinite(t) && t < cut) continue;
    let raw;
    try {
      raw = readFileSync(join(DIR, f), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec && Array.isArray(rec.ids)) out.push(rec);
      } catch {
        /* 坏行跳过 */
      }
    }
  }
  return out.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
}

/**
 * 每条条目被召回的次数与最后一次时间。
 *
 * top1 单独数：排第一和排在第八含义不一样——前者是「就是它」，后者是「顺带」。
 */
export function hitCounts({ days = KEEP_DAYS, now = Date.now() } = {}) {
  const records = readHits({ days, now });
  const per = new Map();
  for (const r of records) {
    const ts = String(r.ts ?? "");
    r.ids.forEach((id, i) => {
      const cur = per.get(id) ?? { n: 0, top1: 0, last: "" };
      cur.n++;
      if (i === 0) cur.top1++;
      if (ts > cur.last) cur.last = ts;
      per.set(id, cur);
    });
  }
  return { queries: records.length, per };
}

/** 清掉超过保留期的文件。serve 常驻时每次检索都 stat 一遍目录没必要，调用方自己决定频率。 */
export function pruneHits(keepDays = KEEP_DAYS, now = Date.now()) {
  if (!existsSync(DIR)) return 0;
  const cut = now - keepDays * 86400_000;
  let n = 0;
  for (const f of readdirSync(DIR)) {
    if (!f.endsWith(".jsonl")) continue;
    const t = Date.parse(f.slice(0, 10) + "T00:00:00");
    if (Number.isFinite(t) && t < cut) {
      try {
        unlinkSync(join(DIR, f));
        n++;
      } catch {
        /* 删不掉就算了 */
      }
    }
  }
  return n;
}
