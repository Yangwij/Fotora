"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { createAtlasWarmManager } = require("../server/atlas-warm");
const root = path.resolve(__dirname, "..");
const indexSource = fs.readFileSync(
  path.join(root, "server", "index.js"),
  "utf8",
);
const thumbsSource = fs.readFileSync(
  path.join(root, "server", "thumbs.js"),
  "utf8",
);

test("全库图集逐页生成，失败页重试后仍继续后面的页", async () => {
  const calls = [];
  let failedOnce = false;
  const manager = createAtlasWarmManager({
    pageSize: 64,
    retryAttempts: 1,
    renderPage: async (ids, { page }) => {
      calls.push({ page, count: ids.length });
      if (page === 1 && !failedOnce) {
        failedOnce = true;
        throw new Error("temporary");
      }
      return true;
    },
  });

  manager.start({
    scope: "root:7",
    token: "revision-1",
    ids: Array.from({ length: 130 }, (_, index) => index + 1),
  });
  const result = await manager.wait("root:7");

  assert.equal(result.status, "complete");
  assert.equal(result.totalPages, 3);
  assert.equal(result.completedPages, 3);
  assert.equal(result.failedPages, 0);
  assert.deepEqual(
    calls.map((entry) => entry.page),
    [0, 1, 2, 1],
  );
  assert.deepEqual(
    calls.map((entry) => entry.count),
    [64, 64, 2, 64],
  );
});

test("同一作用域和版本只保留一个预热任务", async () => {
  let renders = 0;
  const manager = createAtlasWarmManager({
    renderPage: async () => {
      renders += 1;
      return true;
    },
  });
  const job = { scope: "root:2", token: "20", ids: [4, 5, 6] };

  const first = manager.start(job);
  const second = manager.start(job);
  assert.equal(first.signature, second.signature);
  await manager.wait("root:2");
  assert.equal(renders, 1);

  manager.start(job);
  await manager.wait("root:2");
  assert.equal(renders, 1, "已完成且签名相同时不应重复生成");
});

test("图库版本变化会停掉旧任务，并从新顺序开始", async () => {
  const completed = [];
  const rendered = [];
  let releaseFirstYield;
  let yielded = false;
  const manager = createAtlasWarmManager({
    pageSize: 2,
    retryAttempts: 0,
    renderPage: async (ids) => {
      rendered.push(ids.join(","));
      return true;
    },
    yieldBetweenPages: () => {
      if (yielded) return Promise.resolve();
      yielded = true;
      return new Promise((resolve) => {
        releaseFirstYield = resolve;
      });
    },
    onComplete: (job) => completed.push(job.status),
  });

  manager.start({ scope: "root:3", token: "rev-1", ids: [1, 2, 3, 4] });
  await new Promise((resolve) => setImmediate(resolve));
  manager.start({ scope: "root:3", token: "rev-2", ids: [4, 3, 2, 1] });
  releaseFirstYield();
  await manager.waitForIdle();

  const current = manager.get("root:3");
  assert.equal(current.status, "complete");
  assert.equal(current.totalPages, 2);
  assert.deepEqual(rendered, ["1,2", "4,3", "2,1"]);
  assert.deepEqual(completed.sort(), ["complete", "superseded"]);
});

test("无效项目编号被忽略，空任务不会启动", () => {
  let renders = 0;
  const manager = createAtlasWarmManager({
    renderPage: async () => {
      renders += 1;
      return true;
    },
  });
  assert.equal(manager.start({ scope: "root:4", ids: [] }), null);
  assert.equal(renders, 0);
});

test("停止服务会取消正在解码的图集页", async () => {
  let aborted = false;
  const manager = createAtlasWarmManager({
    renderPage: async (_ids, { signal }) => {
      await new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve();
          },
          { once: true },
        );
      });
      return null;
    },
  });
  manager.start({ scope: "root:5", token: "10", ids: [1] });
  await new Promise((resolve) => setImmediate(resolve));
  manager.stopAll();
  await manager.waitForIdle();
  assert.equal(aborted, true);
  assert.equal(manager.get("root:5").status, "superseded");
});

test("本地服务独立预热图集，并在完成后清理旧页", () => {
  assert.match(indexSource, /const atlasWarm = createAtlasWarmManager\(/);
  assert.match(indexSource, /ensureThumbAtlas\(ids[\s\S]*?lane: "background"/);
  assert.match(indexSource, /function scheduleRootAtlasWarm\(rootId\)/);
  assert.match(
    indexSource,
    /activeRootId\(\)\) !== id[\s\S]*?getScanState\(id\)\?\.running/,
  );
  assert.match(
    indexSource,
    /pathname === "\/api\/thumbs\/atlas\/warm"[\s\S]*?scheduleRootAtlasWarm\(rootId\)/,
  );
  assert.match(
    indexSource,
    /atlasWarm\.stopAll\(\)[\s\S]*?atlasWarm\.waitForIdle\(\)/,
  );
  assert.match(thumbsSource, /async function pruneThumbAtlasCache\(/);
  assert.match(
    thumbsSource,
    /void Promise\.all\(\[[\s\S]*?fsp\.utimes\(outPath,[\s\S]*?fsp\.utimes\(manifestPath,/,
  );
});
