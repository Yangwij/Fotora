"use strict";

const crypto = require("node:crypto");

const DEFAULT_PAGE_SIZE = 64;
const DEFAULT_RETRY_ATTEMPTS = 1;

function normalizeIds(ids) {
  return (Array.isArray(ids) ? ids : [])
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0);
}

function signatureFor(scope, token, ids) {
  return crypto
    .createHash("sha1")
    .update(String(scope || ""))
    .update("\0")
    .update(String(token || ""))
    .update("\0")
    .update(ids.join(","))
    .digest("hex")
    .slice(0, 24);
}

function snapshot(job) {
  if (!job) return null;
  return {
    scope: job.scope,
    signature: job.signature,
    status: job.status,
    totalPages: job.totalPages,
    processedPages: job.processedPages,
    completedPages: job.completedPages,
    failedPages: job.failedPages,
    canceled: job.superseded,
  };
}

/**
 * 服务端全库图集预热。
 *
 * 前端只负责把页面显示到屏幕；真正的低清图集生成放在本地服务里，因此窗口
 * 最小化或切到后台时仍会继续。任务每次只处理一页，页内仍由缩略图调度器
 * 保证当前可见的高清请求优先。重新启动后会重新调用，但已经落盘的页会直接命中。
 */
function createAtlasWarmManager({
  renderPage,
  pageSize = DEFAULT_PAGE_SIZE,
  retryAttempts = DEFAULT_RETRY_ATTEMPTS,
  yieldBetweenPages = () => new Promise((resolve) => setImmediate(resolve)),
  onError = null,
  onComplete = null,
} = {}) {
  if (typeof renderPage !== "function") {
    throw new TypeError("图集预热缺少页面生成器");
  }
  const size = Math.max(
    1,
    Math.min(
      DEFAULT_PAGE_SIZE,
      Math.floor(Number(pageSize) || DEFAULT_PAGE_SIZE),
    ),
  );
  const retryValue = Number(retryAttempts);
  const retries = Math.max(
    0,
    Math.floor(
      Number.isFinite(retryValue) ? retryValue : DEFAULT_RETRY_ATTEMPTS,
    ),
  );
  const jobsByScope = new Map();
  const running = new Set();

  async function runPage(job, page, pageIds) {
    try {
      const result = await renderPage(pageIds, {
        page,
        pageSize: size,
        totalPages: job.totalPages,
        signal: job.controller.signal,
      });
      return result !== null && result !== false;
    } catch (err) {
      try {
        onError?.(err, { scope: job.scope, page, ids: pageIds });
      } catch {}
      return false;
    }
  }

  async function run(job) {
    let failedPages = [];
    running.add(job);
    try {
      for (let page = 0; page < job.totalPages; page += 1) {
        if (job.superseded) break;
        const pageIds = job.ids.slice(page * size, (page + 1) * size);
        const ready = await runPage(job, page, pageIds);
        if (job.superseded) break;
        job.processedPages += 1;
        if (ready) job.completedPages += 1;
        else failedPages.push(page);
        await yieldBetweenPages();
      }

      /* 失败页再试一次。照片损坏或格式不支持时只记为该页失败，后续页继续。 */
      for (
        let attempt = 0;
        attempt < retries && !job.superseded;
        attempt += 1
      ) {
        const current = failedPages;
        failedPages = [];
        for (const page of current) {
          if (job.superseded) break;
          const pageIds = job.ids.slice(page * size, (page + 1) * size);
          const ready = await runPage(job, page, pageIds);
          if (ready) {
            job.completedPages += 1;
            job.failedPages = Math.max(0, job.failedPages - 1);
          } else {
            failedPages.push(page);
          }
          await yieldBetweenPages();
        }
      }

      if (job.superseded) {
        job.status = "superseded";
      } else {
        job.failedPages = failedPages.length;
        job.status = failedPages.length ? "partial" : "complete";
      }
      job.finishedAt = Date.now();
      try {
        onComplete?.(snapshot(job));
      } catch {}
      return snapshot(job);
    } finally {
      running.delete(job);
    }
  }

  function start({ scope, token = "", ids } = {}) {
    const normalizedScope = String(scope || "").trim();
    if (!normalizedScope) throw new TypeError("图集预热缺少作用域");
    const normalizedIds = normalizeIds(ids);
    if (!normalizedIds.length) return null;
    const signature = signatureFor(normalizedScope, token, normalizedIds);
    const previous = jobsByScope.get(normalizedScope);
    if (previous?.signature === signature) return snapshot(previous);

    if (previous && !previous.finishedAt) {
      previous.superseded = true;
      previous.controller.abort();
    }
    for (const [scopeName, job] of jobsByScope) {
      if (scopeName !== normalizedScope && !job.finishedAt) {
        job.superseded = true;
        job.controller.abort();
      }
    }

    const controller = new AbortController();
    const job = {
      scope: normalizedScope,
      signature,
      ids: normalizedIds,
      totalPages: Math.ceil(normalizedIds.length / size),
      processedPages: 0,
      completedPages: 0,
      failedPages: 0,
      status: "running",
      superseded: false,
      controller,
      startedAt: Date.now(),
      finishedAt: null,
      promise: null,
    };
    jobsByScope.set(normalizedScope, job);
    job.promise = run(job);
    job.promise.catch(() => {});
    return snapshot(job);
  }

  function get(scope) {
    return snapshot(jobsByScope.get(String(scope || "")));
  }

  async function wait(scope) {
    const job = jobsByScope.get(String(scope || ""));
    return job?.promise ? await job.promise : null;
  }

  function stopAll() {
    for (const job of jobsByScope.values()) {
      if (!job.finishedAt) {
        job.superseded = true;
        job.controller.abort();
      }
    }
  }

  async function waitForIdle() {
    await Promise.allSettled([...running].map((job) => job.promise));
  }

  function stats() {
    return {
      scopes: jobsByScope.size,
      running: running.size,
      jobs: [...jobsByScope.values()].map(snapshot),
    };
  }

  return { start, get, wait, stopAll, waitForIdle, stats };
}

module.exports = { createAtlasWarmManager };
