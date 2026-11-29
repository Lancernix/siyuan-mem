/**
 * 边缘机器报上来的「我装了哪些 harness、开了哪些、各有多少会话」。
 *
 * 为什么需要它：中心只看得到「收到了哪些条目」，看不到「这台机器上还有 30 个会话
 * 一条都没推上来」。前者是事实，后者是意图，两个并排才能看出漏收。
 *
 * 只存最近一次：这是状态，不是账本。按机器覆盖，超过 30 台就丢最旧的——
 * 一个家里有几台机器的场景，30 台够用很久了。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOME_DIR } from "../util/config.mjs";

export const REPORT_PATH = join(HOME_DIR, "harness-state.json");

const MAX_MACHINES = 30;
const MAX_HARNESSES = 24;

const str = (v, max) => String(v ?? "").trim().slice(0, max);
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
};

/**
 * 校验并收敛一条上报。
 *
 * 边界必须在这里定死：这是公网上的写接口（带 token），字段长度、数组长度、
 * 数值范围都要收，不然一条畸形上报就能把面板撑爆或者写出一个 10MB 的状态文件。
 */
export function sanitizeReport(raw) {
  if (!raw || typeof raw !== "object") throw new Error("上报体不是对象");
  const machine = str(raw.machine, 120);
  if (!machine) throw new Error("缺 machine");
  if (/[\u0000-\u001f]/.test(machine)) throw new Error("machine 里有控制字符");

  const harnesses = Array.isArray(raw.harnesses) ? raw.harnesses.slice(0, MAX_HARNESSES) : [];
  return {
    machine,
    at: num(raw.at) || Date.now(),
    version: str(raw.version, 40),
    harnesses: harnesses
      .map((h) => ({
        name: str(h?.name, 40),
        enabled: h?.enabled !== false,
        dirs: Array.isArray(h?.dirs) ? h.dirs.slice(0, 8).map((d) => str(d, 200)) : [],
        sessions: num(h?.sessions),
        bytes: num(h?.bytes),
        newest: num(h?.newest),
      }))
      .filter((h) => h.name),
    extra: num(raw.extra),
    excluded: num(raw.excluded),
    unsupported: Array.isArray(raw.unsupported) ? raw.unsupported.slice(0, 10).map((x) => str(x, 40)).filter(Boolean) : [],
  };
}

export function readReports() {
  try {
    const d = JSON.parse(readFileSync(REPORT_PATH, "utf8"));
    return Array.isArray(d?.machines) ? d : { machines: [] };
  } catch {
    return { machines: [] };
  }
}

/** 按机器覆盖，保留最近 MAX_MACHINES 台。写盘用临时文件 + rename，读的一半不会被截断。 */
export function saveReport(report) {
  const clean = sanitizeReport(report);
  const cur = readReports().machines.filter((m) => m.machine !== clean.machine);
  const machines = [{ ...clean, receivedAt: Date.now() }, ...cur]
    .sort((a, b) => b.receivedAt - a.receivedAt)
    .slice(0, MAX_MACHINES);
  const out = { updatedAt: Date.now(), machines };
  mkdirSync(dirname(REPORT_PATH), { recursive: true });
  const tmp = `${REPORT_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, REPORT_PATH);
  return out;
}

/** 一段时间没上报的机器：面板据此标「可能离线」。阈值由调用方给（推送间隔的倍数）。 */
export function staleMachines(machines, staleMs, now = Date.now()) {
  return machines.filter((m) => now - (m.receivedAt ?? 0) > staleMs).map((m) => m.machine);
}
