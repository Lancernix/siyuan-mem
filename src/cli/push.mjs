/**
 * 边缘机器：把本机日志解析成 turns，只把新增的部分推给中心。
 *
 * 为什么解析在边缘做、而不是把日志文件整个传过去：
 *
 *   1. 日志可能正在被写，传文件等于传一个动了的目标；解析后只取完整轮次，安全；
 *   2. 体积差一个数量级（106 个会话 500MB，解析后 368 万字）；
 *   3. 解析器就跟着同一个二进制走，五家格式的知识只有一份。
 *
 * 这里不碰模型、不碰思源，所以边缘机器只需要一个可执行文件和一个地址。
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, loadPushOffsets, savePushOffsets, offsetsOf, machineId, slicePlan } from "../util/config.mjs";
import { listSessions, detect } from "../util/harness.mjs";
import { readLog } from "../util/readers/index.mjs";
import { ymd } from "../util/ymd.mjs";

/**
 * 按字符数切块。一个会话可能有几千轮，单次请求太大会顶到服务端上限，
 * 切开还能让中心更早开始抽第一批。
 */
export function splitTurns(turns, maxChars = 800_000) {
  const out = [];
  let cur = [];
  let chars = 0;
  for (const t of turns) {
    const n = t.text.length;
    // 单条就超预算：它自己成一块，不对半切——切了就不是原话了。
    if (cur.length && chars + n > maxChars) {
      out.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(t);
    chars += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

async function request(url, { method = "GET", token = "", body, timeoutMs = 120_000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 300) };
  }
  if (!res.ok) {
    const e = new Error(parsed?.error ?? `HTTP ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return parsed;
}

/** 只验地址和 token，不发会话。 */
export async function pingPush({ to, token }) {
  const base = String(to).replace(/\/+$/, "");
  // ping 现在也要求 token（它原来会白告 auth 状态和队列长度）。不带的话
  // `mem push --test` 会在第一步就被自己的鉴权打回，看着像地址配错了。
  const info = await request(`${base}/api/ping`, { token });
  const probe = await request(`${base}/api/ingest?probe=1`, { method: "POST", token });
  return { ...info, ...probe };
}

/**
 * 推一轮。
 *
 * 顺序和中心那边一样讲究：读日志 → 推送 → 全部成功才记偏移。中途失败就停在
 * 旧的偏移上，下次整段重推；服务端按内容哈希判重，重推不会写两遍。
 */
/** 版本号：装出来的包读 package.json；仓库里跑的是占位符 0.0.0-development，就写 dev。 */
function clientVersion() {
  try {
    const p = join(dirname(fileURLToPath(import.meta.url)), "../../package.json");
    const v = JSON.parse(readFileSync(p, "utf8")).version;
    return v && !String(v).startsWith("0.0.0") ? String(v) : "dev";
  } catch {
    return "";
  }
}

/** 家目录缩成 ~：上报是为了看「哪台机器收了多少」，不是为了把用户名和目录树搬到中心。 */
function tidyPath(p) {
  const home = homedir();
  const s = String(p ?? "");
  return home && s.startsWith(home) ? "~" + s.slice(home.length) : s;
}

/**
 * 给中心的一份「本机来源清单」。
 *
 * 只报状态，不报内容：哪几家开着、各有多少会话、最近一次改动是什么时候。
 * sessions 和中心实际收到的条目数是两回事——两个并排才能看出「装了但一条没推上来」。
 */
export function buildReport(machine, cfg = loadConfig()) {
  const d = detect(cfg);
  return {
    machine,
    at: Date.now(),
    version: clientVersion(),
    harnesses: d.rows.map((r) => ({
      name: r.harness,
      enabled: r.enabled,
      dirs: r.dirs.map(tidyPath),
      sessions: r.count,
      bytes: r.bytes,
      newest: r.newest,
    })),
    extra: d.extra,
    excluded: d.excluded,
    unsupported: d.unsupported,
  };
}

/** 上报失败不影响推送本身：清单是给人看的，推上去的会话才是数据。 */
async function sendReport({ to, token, machine }) {
  await request(`${String(to).replace(/\/+$/, "")}/api/report`, {
    method: "POST",
    token,
    body: buildReport(machine),
    timeoutMs: 15_000,
  });
}

export async function pushOnce({
  to,
  token = "",
  machine = machineId(),
  log = () => {},
  dry = false,
  sessions = listSessions(),
  quietSeconds = 180,
  maxChars = 800_000,
  limit = 8,
  fromScratch = false,
  report = false,
} = {}) {
  if (!to) throw new Error("没有中心地址：mem push --to http://中心:7788，或者写进 config 的 push.to");

  const all = loadPushOffsets();
  const offsets = offsetsOf(all, machine);
  const now = Date.now();
  const quietMs = quietSeconds * 1000;

  const sum = { scanned: sessions.length, sessions: 0, turns: 0, chars: 0, duplicates: 0, failed: 0, skipped: 0, left: 0 };
  const candidates = [];

  for (const s of sessions) {
    const prev = offsets[s.file];
    // 只比体积会漏掉"同尺寸重写"（日志被改写、同一段长度刚好一样）。
    // 老记录没有 mtimeMs：退回只比体积，别把"不知道"当成"变了"。
    // fromScratch：换了个中心（本机 → 服务器）时，本机的进度对那边毫无意义，
    // 全部当成没推过。重复的部分由中心按内容哈希挡掉。
    if (!fromScratch && prev && prev.bytes === s.size && (prev.mtimeMs == null || prev.mtimeMs === s.mtime)) continue;
    // 还在写的会话先别推：切出来全是半句话，而且下一轮还得再推一遍。
    if (now - s.mtime < quietMs && (!prev || s.size >= prev.bytes)) continue;
    candidates.push(s);
  }

  for (const s of candidates.slice(0, limit)) {
    let log_;
    try {
      log_ = readLog(s.file);
    } catch (e) {
      log(`  ! 读不动：${s.file.replace(process.env.HOME, "~")}（${e.message}）`);
      sum.failed++;
      continue;
    }
    if (!log_.turns.length) {
      offsets[s.file] = { bytes: s.size, mtimeMs: s.mtime, turns: 0, at: Date.now(), empty: true };
      sum.skipped++;
      continue;
    }
    if (log_.skipped === "subagent") {
      offsets[s.file] = { bytes: s.size, mtimeMs: s.mtime, turns: 0, at: Date.now(), skipped: "subagent" };
      sum.skipped++;
      continue;
    }

    const prev = offsets[s.file];
    const plan = fromScratch
      ? { from: 0, rewritten: false }
      : slicePlan(prev, { size: s.size, mtime: s.mtime }, log_.turns.length);
    const turns = log_.turns.slice(plan.from);
    if (!turns.length) {
      offsets[s.file] = { bytes: s.size, mtimeMs: s.mtime, turns: log_.turns.length, at: Date.now() };
      sum.skipped++;
      continue;
    }

    const chunks = splitTurns(turns, maxChars);
    const where = s.file.replace(process.env.HOME, "~");
    if (dry) {
      log(`  ${log_.harness}  ${chunks.length} 包 / ${turns.length} 轮  ${where}`);
      sum.sessions++;
      sum.turns += turns.length;
      sum.chars += turns.reduce((n, t) => n + t.text.length, 0);
      continue;
    }

    let sent = 0;
    let dups = 0;
    try {
      // 起始轮次必须和切片用的同一个 from，否则原文指针会错位：
      // 中心那边用它算「第几轮」，错一次整套指针都指偏。
      let start = plan.from;
      for (const chunk of chunks) {
        const r = await request(`${String(to).replace(/\/+$/, "")}/api/ingest`, {
          method: "POST",
          token,
          body: {
            machine,
            harness: log_.harness,
            session_id: log_.sessionId || `log-${Date.now()}`,
            cwd: log_.cwd,
            // 会话发生的日期，不是推送的日期。
            //
            // 这里原来是 new Date()——谁推的、什么时候推的，就记成谁的日期。2026-11-17
            // 全量重推 108 个会话，十月的老对话条目日期全被刷成 11-17，模型检索出来
            // 一看「最早只有 11 月」，以为十月的记忆丢了。内容是好的，标签是假的。
            //
            // 优先用这一段最后一条消息的时间；拿不到就退回文件 mtime（append-only 的
            // 日志，最后一次写入就是最后一句说完的时间）；再拿不到才用当天。
            date: ymd(chunk.at(-1)?.at ?? s.mtime),
            range: [start, start + chunk.length],
            // 这场会话调用过几次我们自己的 MCP 工具。工具结果在采集层就被丢掉了，
            // 但「调用过」这件事是判断内容来源的硬证据，中心要靠它统计回流。
            mem_tools: log_.memTools ?? 0,
            turns: chunk,
          },
        });
        start += chunk.length;
        if (r.duplicate) dups++;
        else sent += r.accepted ?? chunk.length;
      }
    } catch (e) {
      sum.failed++;
      log(`  ! 推失败：${where}（${e.message}）`);
      continue;
    }

    // 全部分片成功才推进：中途失败就留在旧位置，下次整段重推，服务端判重。
    offsets[s.file] = { bytes: s.size, mtimeMs: s.mtime, turns: log_.turns.length, at: Date.now() };
    savePushOffsets(all);
    sum.sessions++;
    sum.turns += turns.length;
    sum.chars += turns.reduce((n, t) => n + t.text.length, 0);
    sum.duplicates += dups;
    log(`  ${log_.harness}  ${turns.length} 轮 / ${chars(turns)} 字  ${chunks.length > 1 ? `${chunks.length} 包 ` : ""}${where}${dups ? `（${dups} 包重复）` : ""}`);
  }

  if (!dry) savePushOffsets(all);
  sum.left = Math.max(0, candidates.length - limit);

  // 清单每轮都报一次（很小），不跟「有没有新会话」绑定：刚关掉一家 harness 时，
  // 恰恰是这一轮没有新内容、但最需要让中心看到状态变了。
  if (report && !dry) {
    try {
      await sendReport({ to, token, machine });
    } catch (e) {
      log(`  ! 来源清单没报上去：${e.message}`);
    }
  }
  return sum;
}

const chars = (turns) => turns.reduce((n, t) => n + t.text.length, 0);

/** 常驻推送。间隔比中心宽松：边缘这一侧要做的只有读文件和发请求。 */
/**
 * 下一轮隔多久。
 *
 * 连续空转就翻倍，推到了东西立刻回到基准。上限封顶，不然一个周末没人用，
 * 回来要等两小时才发现有新会话。
 *
 * 抽成纯函数是因为这段逻辑只看几个数，没什么好测的以外——但它是"退避"这件事
 * 唯一会算错的地方（翻倍写成累加、空闲计数忘了清零），测它比测整个 watch 便宜。
 */
export function nextGapMs({ base, max, idleRounds = 0 }) {
  const b = Math.max(1000, Number(base) || 900_000);
  const m = Math.max(b, Number(max) || b * 4);
  return Math.min(b * 2 ** Math.min(Math.max(0, idleRounds), 2), m);
}

export async function pushWatch(opts = {}) {
  const cfg = loadConfig();
  const base = (opts.intervalSeconds ?? cfg.push?.intervalSeconds ?? 900) * 1000;
  const max = (opts.maxIntervalSeconds ?? cfg.push?.maxIntervalSeconds ?? 3600) * 1000;
  let idle = 0;
  let stop = false;
  const onSignal = () => {
    if (stop) process.exit(1);
    stop = true;
    opts.log?.("收到信号，这一轮跑完就退");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  for (let round = 1; !stop; round++) {
    let pushed = 0;
    let failed = 0;
    try {
      const r = await pushOnce({ report: true, ...opts, log: opts.log ?? (() => {}) });
      pushed = r.sessions ?? 0;
      failed = r.failed ?? 0;
      const wait = nextGapMs({
        base,
        max,
        // 推到了东西 → 立刻回到基准；空转 → 退一级；有失败 → 不要退得太狠，
        // 免得一次网络抖动把节奏压到一小时。
        idleRounds: pushed ? 0 : failed ? Math.min(idle + 1, 1) : idle + 1,
      });
      idle = pushed ? 0 : failed ? Math.min(idle + 1, 1) : idle + 1;
      opts.log?.(
        `第 ${round} 轮：扫描 ${r.scanned}，推送 ${pushed} 个会话 / ${r.turns} 轮，` +
          `重复 ${r.duplicates} 包，失败 ${failed}` +
          (r.left ? `，还有 ${r.left} 个下轮继续` : "") +
          ` → 下一轮 ${Math.round(wait / 60000)} 分钟后`
      );
    } catch (e) {
      idle += 1;
      opts.log?.(`第 ${round} 轮失败：${e.message}`);
    }
    if (stop) break;
    const gap = nextGapMs({ base, max, idleRounds: idle });
    const t0 = Date.now();
    while (!stop && Date.now() - t0 < gap) await new Promise((r) => setTimeout(r, 1000));
  }
}
