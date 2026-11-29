import { test } from "node:test";
import assert from "node:assert/strict";
import { pickVersion, appVersion } from "../src/util/version.mjs";

test("package.json 是真版本就用它，git 说什么都不管", () => {
  assert.equal(pickVersion("0.1.10", "v0.1.9"), "0.1.10");
  assert.equal(pickVersion("1.0.0", ""), "1.0.0");
});

test("占位符不算版本，退回 git tag", () => {
  // CI 发布时才把占位符改成 tag 的版本；仓库里、以及 CI 跑测试时都是这个值
  assert.equal(pickVersion("0.0.0-development", "v0.1.10"), "0.1.10");
  assert.equal(pickVersion("0.0.0", "v0.1.10"), "0.1.10");
});

test("tag 上的 v 前缀去掉，跟 npm 版本写法对齐", () => {
  assert.equal(pickVersion("0.0.0-development", "v2.3.4"), "2.3.4");
  assert.equal(pickVersion("0.0.0-development", "v2.3.4-12-gabc1234"), "2.3.4-12-gabc1234");
});

test("开发态的 commit 数和脏标记保留", () => {
  assert.equal(pickVersion("0.0.0-development", "v0.1.10-3-gabc1234-dirty"), "0.1.10-3-gabc1234-dirty");
});

test("git 只给到裸哈希（还没有 tag）时不许冒充版本", () => {
  assert.equal(pickVersion("0.0.0-development", "abc1234"), "dev");
  assert.equal(pickVersion("0.0.0-development", "abc1234-dirty"), "dev");
});

test("问不到版本时写 dev，不写空", () => {
  assert.equal(pickVersion("", ""), "dev");
  assert.equal(pickVersion(undefined, undefined), "dev");
  assert.equal(pickVersion("0.0.0-development", ""), "dev");
});

test("当前进程算出来的版本可用：非空、且不是占位符", () => {
  const v = appVersion();
  assert.equal(typeof v, "string");
  assert.equal(v, v.trim());
  assert.ok(v.length > 0);
  // 仓库里有 tag 时是 0.1.x，CI 浅克隆拿不到 tag 时是 dev，两者都不是占位符
  assert.notEqual(v, "0.0.0-development");
  assert.match(v, /^(?:\d+\.\d+\.\d+(?:[-+].*)?|dev)$/);
  // 缓存：重复取不重新 fork git
  assert.equal(appVersion(), v);
});
