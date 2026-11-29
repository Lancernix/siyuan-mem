/**
 * 版本号：装出来的包读 package.json，仓库里跑就去问 git 要最近的 tag。
 *
 * 为什么要多这一步：CI 发布时会把 package.json 的版本改成 tag 的版本，装出来的
 * 包里读到的是真版本；但仓库里那份是占位符 `0.0.0-development`，跑 `mem serve`
 * 或者推数据上报时就会一直报 "dev"——面板上每台机器都显示 dev，等于没版本。
 * 仓库里最可信的版本来源就是 git tag 本身。
 *
 * 顺序：package.json 是真版本就用它（发布态的唯一真相）；否则 `git describe`；
 * 都没有就退回 "dev"（连 .git 都没有的源码副本）。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * 纯函数，方便测：给定 package.json 里的版本和 git describe 的输出，选一个。
 *
 * - 占位符（0.0.0 开头）不算版本，CI 没改它时会出现；
 * - tag 上的 `v` 前缀去掉，跟 npm 版本写法对齐；
 * - git 只给到裸哈希（仓库还没有 tag）时不算版本，写成哈希反而更迷惑。
 */
export function pickVersion(pkgVersion, describe) {
  const pkg = String(pkgVersion ?? "").trim();
  if (pkg && !/^0\.0\.0(?:$|[-+.])/.test(pkg)) return pkg;

  const git = String(describe ?? "").trim().replace(/^v(?=\d)/, "");
  return /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(git) ? git : "dev";
}

function readPkg() {
  try {
    return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  } catch {
    return "";
  }
}

function gitDescribe() {
  try {
    return execFileSync("git", ["describe", "--tags", "--always", "--dirty", "--abbrev=7"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    });
  } catch {
    // 没有 git、不是仓库、或 tag 全无——都按「问不到」处理
    return "";
  }
}

let cached;

/** 进程内只算一次：push 每轮都要用，没必要每轮 fork 一个 git。 */
export function appVersion() {
  if (cached === undefined) cached = pickVersion(readPkg(), gitDescribe());
  return cached;
}
