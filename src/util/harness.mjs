/**
 * 找出本机上所有 harness 的会话日志。
 *
 * 这里只做发现和统计，不做解读——解读在 readers/。
 * 分开的理由：路径会变（各家改版本就换目录），读取逻辑不该跟着动。
 *
 * 扫哪儿也不写死在代码里：内置的 ROOTS 只是默认值，实际由 config.harness 决定。
 * 这样换目录、关掉某一家、只收某几个项目都不用改代码。
 */
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.mjs";

/** 已知的会话根目录。match 只判断文件名，目录层级由 walk 处理。 */
export const ROOTS = [
  {
    harness: "workbuddy",
    dir: "~/.workbuddy/projects",
    depth: 1,
    match: (f) => f.endsWith(".jsonl"),
    // 同目录下还有 *.file-rollback.ndjson（文件回滚记录），不是对话。
    skip: (f) => /\.(file-rollback|meta)\./.test(f),
  },
  { harness: "qoder", dir: "~/.qoder/projects", depth: 1, match: (f) => f.endsWith(".jsonl") },
  { harness: "claude", dir: "~/.claude/projects", depth: 1, match: (f) => f.endsWith(".jsonl") },
  // OMP 的子代理转录放在会话目录里再下一层（<会话>/T4impl.jsonl、__advisor.jsonl），
  // 深度 1 才是真会话。不加这一条，99 个"会话"里有 63 个是子代理。
  { harness: "omp", dir: "~/.omp/agent/sessions", depth: 1, match: (f) => f.endsWith(".jsonl") },
  {
    harness: "dsh",
    dir: "~/.dsh/sessions",
    depth: 2,
    match: (f) => f === "session.v4.jsonl.zstd" || f === "session.v4.jsonl",
  },
];

/**
 * 机器上装过、但还不会解析的 harness。
 *
 * 只用来在 `mem harness` 里提示一句「发现了，但暂时收不了」——否则用户装完
 * 看到列表里没有，会以为哪儿坏了。这里只判断目录在不在，不做任何解析。
 */
export const KNOWN_UNSUPPORTED = [
  { name: "codex", dir: "~/.codex/sessions" },
  { name: "cursor", dir: "~/.cursor/projects" },
  { name: "gemini", dir: "~/.gemini/tmp" },
  { name: "opencode", dir: "~/.local/share/opencode" },
];

export function expand(dir) {
  const d = String(dir ?? "").trim();
  if (!d) return "";
  if (d === "~") return homedir();
  return d.startsWith("~/") ? join(homedir(), d.slice(2)) : d;
}

/**
 * 把配置和内置默认合成一张「去哪儿找」的清单。
 *
 * dirs 里给了就整组替换，不是追加：配置里写什么就是什么。想保留默认再加一个用
 * `mem harness add-dir`，它会先把默认值抄进去——语义只有一种，不会出现
 * 「有的项是叠加、有的是覆盖」这种要猜的规则。
 */
export function rootPlan(cfg = loadConfig()) {
  const h = cfg.harness ?? {};
  const disabled = new Set(h.disabled ?? []);
  const plan = [];

  for (const r of ROOTS) {
    if (disabled.has(r.harness)) continue;
    const custom = h.dirs?.[r.harness];
    const dirs = Array.isArray(custom) && custom.length ? custom : [r.dir];
    // 自定义目录放宽一层深度：用户可能指到「装着 jsonl 的那个目录」，也可能指到
    // 它的上一层。只放宽一层是为了不收进 claude 的 subagents/（那在更深处）。
    for (const d of dirs) {
      const custom = d !== r.dir;
      plan.push({ ...r, dir: d, custom, wantDepth: custom ? -1 : r.depth, maxDepth: custom ? r.depth + 1 : 4 });
    }
  }

  for (const e of h.extra ?? []) {
    if (!e || !e.dir) continue;
    plan.push({
      harness: e.harness || "extra",
      dir: e.dir,
      // extra 目录：按扩展名收，最多往下 e.depth 层（默认 1）。
      wantDepth: -1,
      maxDepth: Number.isFinite(Number(e.depth)) ? Number(e.depth) : 1,
      match: (f) => f.endsWith(".jsonl"),
      custom: true,
      extra: true,
    });
  }

  return plan;
}

/** 排除规则：`re:` 开头当正则，其余按展开后的路径前缀比。写坏了宁可漏过滤，也不报错。 */
function excluded(file, rules) {
  for (const raw of rules ?? []) {
    const rule = String(raw ?? "").trim();
    if (!rule) continue;
    if (rule.startsWith("re:")) {
      try {
        if (new RegExp(rule.slice(3)).test(file)) return true;
      } catch {
        // 正则写坏就当没这条，别让一条配置把整个扫描弄挂。
      }
      continue;
    }
    const prefix = expand(rule).replace(/\/+$/, "");
    if (prefix && (file === prefix || file.startsWith(prefix + "/"))) return true;
  }
  return false;
}

function walk(dir, match, skip, out, depth = 0, wantDepth = -1, maxDepth = 4) {
  if (depth > maxDepth) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      walk(p, match, skip, out, depth + 1, wantDepth, maxDepth);
      continue;
    }
    if (!e.isFile() || !match(e.name)) continue;
    if (wantDepth >= 0 && depth !== wantDepth) continue;
    if (skip?.(e.name)) continue;
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    out.push({ file: p, size: st.size, mtime: st.mtimeMs });
  }
}

/**
 * 列出全部会话文件。
 * @param {string} only 只看某一家（空 = 全部）
 * @param {{cfg?:object}} [opts]
 * @returns {{harness:string,file:string,size:number,mtime:number,custom?:boolean}[]}
 */
export function listSessions(only = "", { cfg = loadConfig() } = {}) {
  const rules = cfg.harness?.exclude ?? [];
  const out = [];
  for (const root of rootPlan(cfg)) {
    if (only && root.harness !== only) continue;
    const found = [];
    walk(expand(root.dir), root.match, root.skip, found, 0, root.wantDepth ?? root.depth, root.maxDepth ?? 4);
    for (const f of found) {
      if (excluded(f.file, rules)) continue;
      out.push({ harness: root.harness, ...f, custom: Boolean(root.custom) });
    }
  }
  // 自定义目录可能和默认目录指到同一处（add-dir 时最容易发生），按文件去重。
  const seen = new Set();
  return out
    .filter((s) => (seen.has(s.file) ? false : seen.add(s.file)))
    .sort((a, b) => b.mtime - a.mtime);
}

/** 按 harness 分组统计：会话数、总字节、最新时间。 */
export function summarize(sessions) {
  const map = new Map();
  for (const s of sessions) {
    const g = map.get(s.harness) ?? { harness: s.harness, count: 0, bytes: 0, newest: 0 };
    g.count++;
    g.bytes += s.size;
    g.newest = Math.max(g.newest, s.mtime);
    map.set(s.harness, g);
  }
  return [...map.values()].sort((a, b) => b.bytes - a.bytes);
}

/**
 * 嗅探本机：内置的每一家装没装、开没开、有多少会话；外加装过但收不了的。
 *
 * 「装没装」看的是真正会扫的目录（配置改过就是配置里的），不是内置默认值。
 */
export function detect(cfg = loadConfig()) {
  const disabled = new Set(cfg.harness?.disabled ?? []);
  const sessions = listSessions("", { cfg });
  const by = new Map();
  for (const s of sessions) {
    const g = by.get(s.harness) ?? { count: 0, bytes: 0, newest: 0 };
    g.count++;
    g.bytes += s.size;
    g.newest = Math.max(g.newest, s.mtime);
    by.set(s.harness, g);
  }

  const rows = ROOTS.map((r) => {
    const dirs = cfg.harness?.dirs?.[r.harness]?.length ? cfg.harness.dirs[r.harness] : [r.dir];
    const stat = by.get(r.harness) ?? { count: 0, bytes: 0, newest: 0 };
    return {
      harness: r.harness,
      enabled: !disabled.has(r.harness),
      defaultDir: r.dir,
      dirs,
      installed: dirs.some((d) => {
        try {
          return statSync(expand(d)).isDirectory();
        } catch {
          return false;
        }
      }),
      ...stat,
    };
  });

  const unsupported = KNOWN_UNSUPPORTED.filter((u) => {
    try {
      return statSync(expand(u.dir)).isDirectory();
    } catch {
      return false;
    }
  }).map((u) => u.name);

  return {
    rows,
    unsupported,
    extra: (cfg.harness?.extra ?? []).length,
    excluded: (cfg.harness?.exclude ?? []).length,
  };
}
