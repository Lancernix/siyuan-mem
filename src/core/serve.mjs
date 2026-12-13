/**
 * mem serve —— 常驻调度。
 *
 * 三件 `mem once` 做不了的事：
 *
 *   1. 进程锁：思源没有行级合并，两个进程同时写同一份文档会整块覆盖；
 *   2. 节奏：会话还在写的时候不要每十分钟切一刀，等它安静下来再投；
 *   3. 退避：思源没开、模型 429 的时候不要连着重试，越急越糟。
 *
 * 一轮的顺序是固定的：先探思源活着没有 → 再看有没有新会话 → 最后才调模型抽取。
 * 反过来先抽再写，等于思源一天没开、模型的钱就白花一天。
 */
import {
  openSync,
  writeSync,
  closeSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  appendFileSync,
  statSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { existsSync } from "node:fs";
import { HOME_DIR, ensureDirs, loadConfig, loadOffsets, offsetsOf, machineId, LOCK_PATH, LOG_PATH } from "../util/config.mjs";
import { listSessions } from "../util/harness.mjs";
import { enqueueLog, processQueue, assertModel, open } from "./jobs.mjs";
import { event } from "../util/log.mjs";
import { hasModel } from "../util/llm.mjs";
import { checkDedupe } from "./selfcheck.mjs";
import { SiYuan, resolveNotebookId } from "../util/siyuan.mjs";
import { startUi } from "./ui.mjs";
import { startIngest } from "./ingest.mjs";
import { raise as raiseAlert, reconcile as reconcileAlerts } from "./alerts.mjs";
import { pruneHits } from "./hits.mjs";
import { dueAuto, markAutoRun, runAutoGovern } from "./govern-auto.mjs";

export { LOCK_PATH, LOG_PATH };

/** 单轮失败后第一次等 1 分钟，之后翻倍，最多 30 分钟。 */
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
const LOG_MAX_BYTES = 2 * 1024 * 1024;

/** 锁里记 host：换了机器或重启过，pid 就不可信了。 */
function readLock() {
  try {
    return JSON.parse(readFileSync(LOCK_PATH, "utf8"));
  } catch {
    return null;
  }
}

function alive(pid, host) {
  if (!pid) return false;
  if (host && host !== hostname()) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM：进程在，只是不归我管。
    return e.code === "EPERM";
  }
}

/**
 * 同一时刻只许一轮在跑。
 *
 * 进程锁挡的是"第二个进程"，挡不住同一个进程里的两条异步流：面板上点「跑一轮」，
 * 走的是另一个入口，和定时那一轮各跑各的 `processQueue`，两边同时往同一批块上
 * append、同时改 supersede 标记。思源没有行级合并，撞上去只表现为"偶尔有条目写到
 * 一半"或"旧条目没被标过时"——不报错，最难查。
 *
 * 所以这里在进程内加一道单飞：谁先来谁跑，后来者直接被告知"等它跑完"。
 */
let inFlight = null;
let inFlightKind = "";
let inFlightSince = 0;

export function roundStatus() {
  return inFlight
    ? { running: true, kind: inFlightKind, seconds: Math.round((Date.now() - inFlightSince) / 1000) }
    : { running: false };
}

export function beginRound(kind, fn) {
  if (inFlight) {
    throw new Error(
      `有一轮正在跑（${inFlightKind}，已 ${Math.round((Date.now() - inFlightSince) / 1000)} 秒），等它跑完再来`
    );
  }
  inFlightKind = kind;
  inFlightSince = Date.now();
  inFlight = (async () => {
    try {
      return await fn();
    } finally {
      inFlight = null;
      inFlightKind = "";
      inFlightSince = 0;
    }
  })();
  return inFlight;
}

/** 给 `mem status` 看的：服务在不在、跑到第几轮、上次心跳什么时候。 */
export function lockInfo() {
  const info = readLock();
  if (!info) return { running: false };
  return { ...info, running: alive(info.pid, info.host) };
}

function writeLock(patch) {
  const body = JSON.stringify(patch, null, 2) + "\n";
  writeFileSync(LOCK_PATH, body);
}

/**
 * 拿锁。用 O_EXCL 建文件，靠内核保证"只有一个进程能建成"。
 * 文件已存在时先看持锁进程还在不在：kill -9、断电、重启都会留下孤锁。
 */
export function acquire({ force = false, log = () => {} } = {}) {
  ensureDirs();
  const base = {
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
    round: 0,
    at: Date.now(),
  };

  try {
    const fd = openSync(LOCK_PATH, "wx");
    writeSync(fd, JSON.stringify(base, null, 2) + "\n");
    closeSync(fd);
    return { pid: process.pid };
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }

  const info = readLock();
  if (info && alive(info.pid, info.host) && !force) {
    const since = info.startedAt ? new Date(info.startedAt).toLocaleString() : "?";
    // 容器里 pid 1 永远是"活着的"，所以这里要额外告诉人怎么在容器里跑单轮，
    // 否则 `mem once` 看起来就是"永远有另一个进程占着锁"，无处下手。
    const inContainer = existsSync("/.dockerenv");
    throw new Error(
      `已经有一个 mem serve 在跑（pid ${info.pid}，${since} 启动，第 ${info.round ?? 0} 轮）。\n` +
        `  要接手先停掉它；确认它是僵尸进程再加 --force。` +
        (inContainer
          ? "\n  容器里想手动跑一轮：docker compose stop mem && docker compose run --rm --no-deps mem once"
          : "")
    );
  }
  log(`接管上一把锁（pid ${info?.pid ?? "?"} 已不在，${info?.host ?? "?"}）`);
  writeLock(base);
  return { pid: process.pid };
}

/** 只删自己的锁：被别人 --force 接管之后，退出时不能把新人的锁删掉。 */
export function release() {
  const info = readLock();
  if (info?.pid === process.pid) {
    try {
      unlinkSync(LOCK_PATH);
    } catch {}
  }
}

function heartbeat(round) {
  const info = readLock();
  if (info?.pid !== process.pid) throw new Error("锁已被别的进程接管，本轮作废");
  writeLock({ ...info, round, at: Date.now() });
}

/** 日志用本地时间：UTC 的 07:05 对不上"我下午三点干的"。 */
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 日志同时进文件和终端：launchd 下没人看终端，前台跑时又不想 tail 文件。 */
export function makeLogger({ echo = true } = {}) {
  return (line) => {
    const full = `${stamp()}  ${line}`;
    if (echo) console.log(full);
    try {
      if (statSync(LOG_PATH, { throwIfNoEntry: false })?.size > LOG_MAX_BYTES) {
        renameSync(LOG_PATH, `${LOG_PATH}.1`);
      }
      appendFileSync(LOG_PATH, full + "\n");
    } catch {}
  };
}

function backoff(failures) {
  return Math.min(RETRY_BASE_MS * 2 ** Math.min(failures - 1, 5), RETRY_MAX_MS);
}

/** 可中断的等待：收到退出信号不用等满十分钟。 */
function sleep(ms, stopped) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = setInterval(() => {
      if (stopped() || Date.now() - t0 >= ms) {
        clearInterval(tick);
        resolve();
      }
    }, 500);
  });
}

/**
 * 一轮。
 *
 * 只读"体积变过"的文件：105 个会话共 500MB，每十分钟全解析一遍纯属浪费，
 * 而 stat 一个文件是微秒级的。体积没变就不可能出新内容。
 */
async function runRound({ dry, useModel, log }) {
  const cfg = loadConfig();
  const quietMs = (cfg.serve?.quietSeconds ?? 180) * 1000;
  const limit = cfg.serve?.maxSessionsPerRound ?? 8;

  const sy = new SiYuan({ baseUrl: cfg.siyuan.baseUrl, token: cfg.siyuan.token, timeoutMs: 3000 });
  const version = await sy.version(); // 不通就抛，交给外层退避

  // 只看本机的偏移：中心机器自己也可能跑着 harness。
  const offsets = offsetsOf(loadOffsets(), machineId());
  const now = Date.now();
  const sessions = listSessions();
  const candidates = [];

  for (const s of sessions) {
    const prev = offsets[s.file];
    // 老记录没有 mtimeMs：只认体积，别把「不知道」当成「变了」。
    // 字段名是 mtime 不是 mtimeMs——写错会恒为 undefined，每轮都把会话当「变了」重读，
    // 日志上还看不出错，只是白烧 CPU。
    if (prev && prev.bytes === s.size && (prev.mtimeMs == null || prev.mtimeMs === s.mtime)) continue;
    // 还在写的会话先别切：等它安静，或者文件被轮转（变小）就立刻处理。
    if (now - s.mtime < quietMs && (!prev || s.size >= prev.bytes)) continue;
    candidates.push(s);
  }

  let enqueued = 0;
  let turns = 0;
  if (dry) {
    log(`  --dry：只报数，不投递（${candidates.length} 个会话有新内容）`);
  } else {
    for (const s of candidates.slice(0, limit)) {
      try {
        const r = enqueueLog(s.file);
        if (r.added) {
          enqueued++;
          turns += r.added;
          log(`  投递 ${r.harness}  ${r.added} 轮${r.before ? `（跳过前 ${r.before} 轮）` : ""}  ${s.file.replace(process.env.HOME, "~")}`);
        }
      } catch (e) {
        log(`  ! 读不动，下轮再试：${s.file.replace(process.env.HOME, "~")}（${e.message}）`);
      }
    }
  }
  const left = Math.max(0, candidates.length - limit);
  if (left) log(`  还有 ${left} 个待投，下轮继续`);

  // 一轮的预算：默认 20 个会话 / 20 分钟。跑不完留到下一轮，队列是持久的。
  // 不设预算的话，一次全量迁移就能让一轮跑四小时，期间心跳不动、新数据插不进来。
  const sum = await processQueue({
    dry,
    useModel,
    onLine: log,
    maxSessions: cfg.serve?.maxSessionsPerRound ?? 20,
    maxMs: (cfg.serve?.maxMinutesPerRound ?? 20) * 60_000,
    maxSessionMs: (cfg.serve?.maxMinutesPerSession ?? 10) * 60_000,
    // 判重排在抽取之后，单独给两分钟：共用一个死线的话，大会话抽满 10 分钟，
    // 判重必然一点就超时，那一批条目就会「没判重直接写」。
    maxDedupeMs: (cfg.serve?.maxMinutesForDedupe ?? 2) * 60_000,
    maxConsecutiveFailures: cfg.serve?.maxConsecutiveFailures ?? 3,
    maxAttempts: cfg.serve?.maxAttemptsPerSession ?? 3,
  });
  return { version, scanned: sessions.length, candidates: candidates.length, enqueued, turns, left, ...sum };
}

/**
 * @param {object} opts
 * @param {boolean} opts.once      只跑一轮（给 launchd StartInterval 用）
 * @param {boolean} opts.dry       只打印，不写思源
 * @param {boolean} opts.useModel  默认 true；false 走规则抽取
 * @param {number}  opts.intervalMs
 * @param {boolean} opts.force     强行接管锁
 */
/**
 * 启动自检：思源活着、笔记本还在。
 *
 * 这两样不对，后面每一轮都是白跑；更糟的是失败得很安静——2026-11-16 笔记本
 * 被删、又被人重建了个空壳，服务照样「扫描 110 个会话、写入 0 条」，看起来
 * 像没事，实际写了十天空库。宁可当场起不来，也不要假装在干活。
 *
 * 只读不写：不走 store.init，避免又碰上「找不到就建一本」的老路。
 */
export async function preflightSiyuan(cfg) {
  const sy = new SiYuan({ baseUrl: cfg.siyuan.baseUrl, token: cfg.siyuan.token, timeoutMs: 5000 });
  const v = await sy.version();
  // /api/system/version 的 data 直接就是字符串 "3.8.9"，不是 {version}。
  // 两种形状都接住，免得日志里永远打「v?」——那种"看不出来"的日志比没有还糟。
  const version = typeof v === "string" ? v : v?.version ?? v?.data?.version ?? "?";
  const id = await resolveNotebookId(sy, cfg);
  return { version, notebook: id };
}

export async function serve({ once = false, dry = false, useModel = true, intervalMs, force = false } = {}) {
  const cfg = loadConfig();
  const gap = intervalMs ?? (cfg.serve?.intervalMinutes ?? 10) * 60_000;
  const log = makeLogger();

  // 起不来比起一直重试好：没 key 的时候每轮都会失败在同一个地方，日志只会刷屏。
  // 这里"干净退出"（exit 0）是有意的：launchd 的 KeepAlive 只对失败重启，
  // 配置不对就退出而不是每 30 秒撞一次同一个墙。
  try {
    assertModel(cfg, { useModel, dry });
  } catch (e) {
    log(`配置问题，这次不启动：${e.message.split("\n")[0]}`);
    // 提示跟着平台走：写死 launchctl 的话，Linux 容器里看到这条只会一脸问号。
    const kick = process.platform === "darwin"
      ? "launchctl kickstart -k gui/$(id -u)/com.siyuan.mem"
      : "systemctl --user restart siyuan-mem（容器里：docker compose restart mem）";
    log(`  配好之后：mem service install 再装一次，或 ${kick}`);
    return;
  }

  try {
    const pre = await preflightSiyuan(cfg);
    log(`自检：思源 v${pre.version}，笔记本「${cfg.siyuan.notebook}」在（${pre.notebook}）`);
  } catch (e) {
    log(`自检没过，这次不启动：${e.message}`);
    log("  笔记本不见了先别新建——查是不是被删了、或者同步把库丢了，恢复回来再跑。");
    log("  如果确实是第一次跑：mem init。");
    return;
  }

  acquire({ force, log });
  log(
    `启动 pid ${process.pid}，每 ${Math.round(gap / 60_000)} 分钟一轮${once ? "（单轮）" : ""}` +
      `${dry ? "，--dry 不写思源" : ""}${useModel ? "" : "，--no-model 走规则抽取"}`
  );

  /**
   * 判重自检。拿一对固定样本走一遍真实调用，确认链路通。判重失败时的策略是
   * 「当没有重复」，坏起来完全静默，所以启动问一次、之后每 N 轮再问一次。
   * --no-model / --dry 时不跑：那时本来就不该调模型。
   */
  const everyRounds = cfg.serve?.selfCheckEveryRounds ?? 6;
  const selfCheckOn = useModel && !dry && everyRounds > 0;
  const runSelfCheck = async (when) => {
    if (!selfCheckOn) return;
    if (!hasModel(cfg)) return;
    // 走同一把轮次锁。判重的计数是模块级的，面板那一轮如果正在判重，哨兵看到的
    // 「answered 增量」就混进了别人的调用——那样哨兵会假通过（或者假报错）。
    // 撞上就跳过本次，下一次再来，比串数据干净。
    let r;
    try {
      r = await beginRound("自检", () => checkDedupe(cfg));
    } catch (e) {
      if (/有一轮正在跑/.test(e.message)) {
        log(`  判重自检本次跳过：${e.message}`);
        event("selfcheck.skip", { when });
        return;
      }
      throw e;
    }
    if (r.ok) {
      log(`  判重自检通过（${(r.ms / 1000).toFixed(1)}s，样本判成 ${r.action || "keep"}）`);
      event("selfcheck.ok", { when, ms: r.ms, action: r.action });
    } else {
      // 这条要显眼：判重坏了不会报错，只会让重复慢慢堆起来。
      log(`  ! 判重自检失败：${r.reason}`);
      event("selfcheck.fail", { when, reason: r.reason, ms: r.ms });
    }
  };

  // 面板跟着常驻进程起：没有它就只能 tail 日志。绑定在 127.0.0.1，没有鉴权，
  // 所以绝不绑 0.0.0.0——局域网里任何设备都能读你的记忆库。
  let ui = null;
  if (cfg.ui?.enabled !== false && !once) {
    try {
      ui = startUi({
        port: cfg.ui?.port ?? 7787,
        // 面板那一轮也要在 serve.log 里留痕：不然"我刚点了一下"和"什么都没发生"
        // 在日志上长得一样，排查时会怀疑按钮坏了。
        runRound: async () => {
          const t0 = Date.now();
          log("面板手动触发一轮");
          const r = await beginRound("面板", () => runRound({ dry, useModel, log }));
          log(`面板那一轮 ${((Date.now() - t0) / 1000).toFixed(1)}s：写入 ${r.written} 条，跳过 ${r.skipped}，失败 ${r.failed}`);
          event("round", {
            no: 0,
            trigger: "panel",
            ms: Date.now() - t0,
            scanned: r.scanned,
            enqueued: r.enqueued,
            written: r.written,
            skipped: r.skipped,
            failed: r.failed,
            degraded: r.degraded ?? 0,
        modelDown: r.modelDown ? (r.modelDown.fatal ? "fatal" : "transient") : undefined,
            tokens: r.tokens ?? { prompt: 0, completion: 0 },
          });
          return r;
        },
      });
      log(`面板 ${ui.url}`);
    } catch (e) {
      log(`  面板起不来（${e.message}），继续跑`);
    }
  }

  // 接收端只给别的机器用；单机不需要它，所以默认关。开了就必须有 token，
  // 否则 startIngest 会抛错——写入通道不能裸奔。
  let ingest = null;
  if (cfg.ingest?.enabled && !once) {
    try {
      ingest = startIngest({
        port: cfg.ingest.port ?? 7788,
        bind: cfg.ingest.bind ?? "127.0.0.1",
        token: cfg.ingest.token ?? "",
        maxBytes: cfg.ingest.maxBytes,
        log,
      });
      log(`接收端 ${ingest.url}/api/ingest${cfg.ingest.token ? "" : "（无 token，只接受本机）"}`);
    } catch (e) {
      log(`  接收端起不来：${e.message.split("\n")[0]}`);
    }
  }

  let stop = false;
  const onSignal = (sig) => {
    if (stop) process.exit(1); // 第二次 Ctrl-C：不体面退出了
    stop = true;
    log(`收到 ${sig}，跑完这一轮就退出`);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // 无论怎么退（包括抛异常），锁都要还回去，否则下次启动得人肉删文件。
  process.on("exit", release);

  let roundNo = 0;
  // 自动治理跳过的原因只记一次：没有模型时每 10 分钟一行的「跳过」会把日志冲成流水账，
  // 真要看的失败反而被埋掉。原因变了才再记一行。
  let lastAutoSkip = "";
  let lastAutoNote = "";
  let failures = 0;
  let lastError = null;

  await runSelfCheck("startup");

  while (!stop) {
    roundNo++;
    const t0 = Date.now();
    // 每 N 轮再探一次：跑着跑着坏掉（换了模型、网关策略变了）也能抓到。
    // 用 (roundNo-1) % N：写成 `% N === 1` 的话，N=1 时永远不成立，等于关掉了。
    if (selfCheckOn && roundNo > 1 && (roundNo - 1) % everyRounds === 0) await runSelfCheck(`round-${roundNo}`);
    // hits sidecar 保留 180 天：pruneHits 之前定义了却没人调用，目录只会一直长。
    // 启动时清一次，之后每 144 轮（10 分钟一轮≈一天）清一次；失败不影响本轮。
    if (roundNo === 1 || roundNo % 144 === 0) {
      try {
        const gone = pruneHits();
        if (gone) log(`  · 清掉 ${gone} 个过期的命中记录文件`);
      } catch {
        /* 清理失败不该拖住服务 */
      }
    }
    let wait = gap;
    // 每日自动治理：默认关（govern.auto.enabled），开了之后一天只跑一次，跑完记一天。
    // 放在回合开始前：跑完治理再扫新会话，落地结果对当轮写入没有影响。
    if (!once) {
      try {
        // 每轮重载配置：runRound 会重载，但这一块用的是外层启动时的 cfg——改
        // govern.auto.enabled=false 想紧急停掉，不重启就停不下来。自动改库的东西，
        // 刹车必须实时生效，代价只是每轮多读一次配置文件。
        const cfgNow = loadConfig();
        const d = dueAuto({ cfg: cfgNow });
        if (d.due) {
          log(`自动治理：开始（${d.day}）`);
          const r = await beginRound("治理", () => runAutoGovern({ store: open().store, cfg: cfgNow, log: (m) => log("  " + m) }));
          // 没真跑（没模型、治理被停、配置写错）就不记「今天跑过」：记了就是一整天
          // 静默不治理，而日志里只有一行，第二天才被人发现。
          // 有要人看一眼的（撤回不完整、守卫没生效、缺评测集没落地）：今天不记完成，
          // 下一轮会再算一次，那时通常已经清干净（决议都在 judged 里，不会重复落地）。
          if (r?.needsAttention) {
            const note = r.reason ?? "撤回或守卫异常";
            if (note !== lastAutoNote) log(`自动治理：需要人工确认（${note}），今天不记完成`);
            lastAutoNote = note;
          } else if (r?.ok === false) {
            const why = r.reason ?? "原因未给";
            if (why !== lastAutoSkip) log(`自动治理：跳过（${why}），今天不记完成`);
            lastAutoSkip = why;
          } else {
            lastAutoSkip = "";
            lastAutoNote = "";
            markAutoRun({ day: d.day, summary: { decisions: r.decisions ?? 0, applied: r.applied ?? 0, aborted: Boolean(r.aborted) } });
            log(
              `自动治理：决议 ${r.decisions ?? 0}，落地 ${r.applied ?? 0}` +
                (r.aborted ? "（召回守卫已撤回）" : "") +
                (r.reason ? `，${r.reason}` : "")
            );
          }
        }
      } catch (e) {
        // 自动治理失败不该让采集停摆：记一笔，下一轮照常抓会话。
        log(`自动治理失败：${String(e?.message ?? e).slice(0, 160)}`);
      }
    }
    try {
      heartbeat(roundNo);
      const r = await beginRound("定时", () => runRound({ dry, useModel, log }));
      failures = 0;
      lastError = null;
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      log(
        `第 ${roundNo} 轮 ${secs}s：思源 v${r.version}，扫描 ${r.scanned} 个会话，` +
          `新投 ${r.enqueued} 个（${r.turns} 轮），写入 ${r.written} 条，跳过 ${r.skipped}，失败 ${r.failed}` +
            (r.tokens?.prompt ? `，tokens ${r.tokens.prompt}+${r.tokens.completion}` : "")
      );
      if (r.narrowed) log(`  · ${r.narrowed} 条原文指针按锚点收窄了（点开不用再从几十轮里找）`);
      if (r.degraded) log(`  · ${r.degraded} 个会话抽取不完整，原文留在队列里等重试`);
      // 判重没跑成就不写：这条比「写了几条」更要紧，不报出来等于静默丢产出。
      if (r.unjudged) log(`  · ${r.unjudged} 个会话判重没跑成，这批没写，原文留在队列里下轮重抽`);
      if (r.trimmed) log(`  · ${r.trimmed} 场抽到预算就收手了，抽过的已写进库，剩下的轮次留在队列里`);
      if (r.unfinished) log(`  · ${r.unfinished} 场没做完（超了单会话预算或抽取不完整），留在队列里下轮继续`);
      if (r.dead) log(`  · ${r.dead} 个会话试到上限，已挪进 dead/（旁边有 .why 说明原因）`);
      if (r.modelDown) {
        // 这一轮一条都没抽、一场都没记账，全是模型那边的锅。说清楚是哪一种：
        // 抖一下等下一轮就行，配置/账号问题得人去看。
        log(`  !! 模型不可用，本轮抽取停手：${r.modelDown.error}`);
        log(
          r.modelDown.fatal
            ? "  !! 看着像 key / 订阅 / 模型名的问题，等着不会自己好，先用 mem model test 查"
            : "  !! 会话原样留在队列里，模型恢复后自动接着抽"
        );
      }
      if (!r.candidates && !r.sessions) log("  队列空，也没有新会话");
      // 只在这几种「需要人看一眼」的情况下留告警：死信、整批判重没跑成、模型配置坏。
      // 模型抖动不告警——下一轮可能自己好，报了只会训练人忽略。
      if (r.dead > 0) raiseAlert("dead", `${r.dead} 个会话试到上限进了死信（共 ${r.dead} 个包，面板可一键捞回）`);
      // 捞回、跑通之后就撤掉黄条；不然它会一直挂着几年前的死信。
      reconcileAlerts({ dead: r.dead ?? 0, unjudged: r.unjudged ?? 0, worked: (r.written ?? 0) + (r.skipped ?? 0) > 0 });
      if ((r.unjudged ?? 0) >= 3) raiseAlert("unjudged", `本轮 ${r.unjudged} 个会话判重没跑成，产出没写进库`);
      if (r.modelDown?.fatal) raiseAlert("model", `模型不可用：${String(r.modelDown.error ?? "").slice(0, 120)}`);
      event("round", {
        no: roundNo,
        ms: Date.now() - t0,
        scanned: r.scanned,
        enqueued: r.enqueued,
        written: r.written,
        skipped: r.skipped,
        failed: r.failed,
        degraded: r.degraded ?? 0,
        unjudged: r.unjudged ?? 0,
        tokens: r.tokens ?? { prompt: 0, completion: 0 },
      });
    } catch (e) {
      // 面板那一轮还没跑完不算故障：不记账、不退避，等下一轮就好。
      if (/有一轮正在跑/.test(e.message)) {
        log(`第 ${roundNo} 轮跳过：${e.message}`);
      } else {
        failures++;
        lastError = e;
        wait = backoff(failures);
        event("error", { where: "round", no: roundNo, message: e.message });
        log(`第 ${roundNo} 轮失败：${e.message}（连续 ${failures} 次，${Math.round(wait / 1000)} 秒后再试）`);
      }
    }

    if (once || stop) break;
    log(`下一轮 ${new Date(Date.now() + wait).toLocaleTimeString("zh-CN", { hour12: false })}`);
    await sleep(wait, () => stop);
  }

  if (ui) await ui.close().catch(() => {});
  if (ingest) await ingest.close().catch(() => {});
  release();
  if (lastError) {
    process.exitCode = 1;
    log(`退出（有未恢复的错误）：${lastError.message}`);
  } else {
    log(`退出（跑了 ${roundNo} 轮）`);
  }
}
