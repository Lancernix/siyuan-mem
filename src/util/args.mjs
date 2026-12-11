/**
 * 命令行参数解析。
 *
 * 单独一个文件是为了能测：`--limit=5` 和 `--limit 5` 必须等价，这条曾经写错，
 * 而错了不报错——命令照跑，限制和过滤悄悄失效，是最难发现的一类。
 */

/** 这些键要吃后面那个值；不在表里的 `--xxx` 一律当布尔开关。 */
const VALUED = new Set([
  "entity", "type", "confidence", "limit", "format", "n", "interval", "key", "name", "wire",
  "port", "to", "token", "machine", "quiet", "every", "bind", "alias", "chars", "base",
  // search 的三个过滤条件。漏了它们，`--days 30` 会把 30 当成检索词拼进查询。
  "topic", "days", "status", "project",
  // forget 的三个值参数。漏了它们，`--session abc` 会把 abc 当成块 id 去归档。
  "session", "reason",
  // dups 的相似度阈值。漏了它 --min 0.8 会被当成 true，Number(true)=1，
  // 结果变成「只要完全一样」，而且不报错。
  "min",
  // 面板放域名后面用：--bind / --allow-host / --auth 都是值参数。
  "bind", "allow-host", "auth",
  // 治理：--apply 吃决议文件路径，--judge 吃题量。漏了它们，路径会被当成
  // 位置参数丢掉，apply 变成「没给文件」的报错，judge 静默用默认值。
  "apply", "judge",
]);

export function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      rest.push(a);
      continue;
    }
    // `--k=v` 与 `--k v` 两种都认。
    const raw = a.slice(2);
    const eq = raw.indexOf("=");
    const key = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : null;
    const next = argv[i + 1];
    if (inline != null) {
      flags[key] = inline;
    } else if (VALUED.has(key) && next && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { flags, rest };
}
