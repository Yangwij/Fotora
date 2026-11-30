"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const app = fs.readFileSync(path.join(root, "web", "app.js"), "utf8");

function sourceBetween(start, end, from = 0) {
  const first = app.indexOf(start, from);
  const last = app.indexOf(end, first + start.length);
  assert.ok(first >= 0, `找不到起点：${start}`);
  assert.ok(last > first, `找不到终点：${end}`);
  return app.slice(first, last);
}

test("照片墙冻结期间不丢渲染请求，退出或超时后补一次普通视图渲染", () => {
  const render = sourceBetween(
    "function render({",
    "function syncSelectionBar()",
  );
  assert.match(
    render,
    /if \(photoWallDomFrozen\) \{\s*pendingRenderAfterPhotoWall = true;\s*return false;/,
  );

  for (const [start, end] of [
    [
      "function armPhotoWallEnterTimeout()",
      "async function resumePendingPhotoWallEntry()",
    ],
    [
      "function leavePhotoWallMode()",
      "async function launchPhotoWallPlayback(",
    ],
  ]) {
    const exit = sourceBetween(start, end);
    assert.match(
      exit,
      /const needsDeferredRender = pendingRenderAfterPhotoWall;/,
    );
    assert.match(exit, /pendingRenderAfterPhotoWall = false;/);
    assert.match(
      exit,
      /scheduleOrdinarySurfaceRecovery\(\{ force: needsDeferredRender \}\)/,
    );
  }
});

test("空内容树不会进入普通图库缓存，强制恢复时会重新生成界面", () => {
  const cache = sourceBetween(
    "function cacheCurrentContentView()",
    "function restoreCachedContentView(",
  );
  const emptyGuard = cache.indexOf("!content.childElementCount");
  const cacheSet = cache.indexOf("contentViewCache.set(");
  assert.ok(emptyGuard > 0, "缺少空内容缓存防线");
  assert.ok(cacheSet > emptyGuard, "空内容防线必须位于写入缓存之前");
  assert.match(
    app,
    /function render\(\{[\s\S]*?force = false,[\s\S]*?let reusedContentView = Boolean\(\s*!force &&\s*nextContentView &&\s*content\.childElementCount &&/,
  );
});

test("相簿地图关闭后恢复来源视图，空内容会强制重建并继续重试", () => {
  const close = sourceBetween(
    "function closeAlbumMap(",
    "let viewerMapContext",
  );
  assert.match(close, /restoreAlbumMapSourceSurface\(content, returnScroll\)/);
  assert.match(
    close,
    /requestAnimationFrame\(\(\) => \{\s*if \(!content\.childElementCount && !state\.albumMapOpen\) \{\s*restoreAlbumMapSourceSurface\(content, returnScroll\);/,
  );

  const restore = sourceBetween(
    "function restoreAlbumMapSourceSurface(",
    "function revealLocationAssignSavedItemsAfterReturn(",
  );
  assert.match(restore, /releaseStalePhotoWallFreezeForPrimarySurface\(\);/);
  const release = sourceBetween(
    "function releaseStalePhotoWallFreezeForPrimarySurface(",
    "function restoreAlbumMapSourceSurface(",
  );
  assert.match(release, /"photo-wall-backdrop"/);
  assert.match(release, /"photo-wall-backdrop-animating"/);
  assert.match(release, /"photo-wall-backdrop-restoring"/);
  assert.match(release, /hasBackdropResidue/);
  assert.match(release, /releasePhotoWallBackdrop\(\);/);
  assert.match(
    restore,
    /if \(!content\.childElementCount && !isAlbumMapView\(\)\) \{\s*render\(\{ force: true \}\);/,
  );
  assert.match(restore, /scheduleOrdinarySurfaceRecovery\(\{ force: true \}\)/);

  const recovery = sourceBetween(
    "function restoreOrdinarySurfaceAfterOverlay(",
    "function syncSelectionBar()",
  );
  assert.match(recovery, /const rendered = render\(\{ force: true \}\);/);
  assert.match(
    recovery,
    /if \(!rendered \|\| !content\.childElementCount\) return false;/,
  );
  assert.match(
    recovery,
    /ordinarySurfaceRecoveryForce = forceRender;\s*retry\(\);/,
  );
});

test("相簿地图返回恢复进入前的胶片视图与缩放位置", () => {
  const snapshot = sourceBetween(
    "function snapshotCurrentView()",
    'window.addEventListener("fotora:slideshow-state-change"',
  );
  assert.match(snapshot, /albumMapReturnFilmstrip:/);

  const open = sourceBetween(
    "function openAlbumMap(",
    "function recoveredAlbumMapItems(",
  );
  assert.match(
    open,
    /const recoveredFilmstrip = recovered\?\.albumMapReturnFilmstrip;/,
  );
  assert.match(
    open,
    /state\.albumMapReturnFilmstrip = recoveredFilmstrip\?\.enabled/,
  );
  assert.match(open, /zoom: state\.filmstripZoom/);

  const close = sourceBetween(
    "function closeAlbumMap(",
    "let viewerMapContext",
  );
  assert.match(
    close,
    /const returnFilmstrip = state\.albumMapReturnFilmstrip;/,
  );
  assert.match(
    close,
    /state\.filmstrip = returnFilmstrip\?\.enabled === true;/,
  );
  assert.match(
    close,
    /state\.filmstripZoom = Number\(returnFilmstrip\.zoom\) \|\| 1;/,
  );
  assert.match(
    close,
    /state\.filmstripRotation = Number\(returnFilmstrip\.rotation\) \|\| 0;/,
  );
});

test("覆盖式功能退出统一检查残留遮罩、隐藏状态和空内容", () => {
  const recovery = sourceBetween(
    "function presentationOverlayOwnsPrimarySurface()",
    "function syncSelectionBar()",
  );
  for (const state of [
    "state.photoWall",
    "state.albumMapOpen",
    'state.activeId === "locations" && state.locationSubview === "map"',
    "!viewer.hidden",
    "!slideshow.hidden",
  ]) {
    assert.ok(recovery.includes(state), `恢复检查遗漏：${state}`);
  }
  for (const residue of [
    "content.hidden",
    "!content.childElementCount",
    '"photo-wall-mode"',
    '"album-map-view-mode"',
    '"filmstrip-view-mode"',
    '"slideshow-open"',
    '"viewer-open"',
  ]) {
    assert.ok(recovery.includes(residue), `残留状态检查遗漏：${residue}`);
  }
  assert.match(recovery, /content\.hidden = false;/);
  assert.match(recovery, /render\(\{ force: true \}\)/);
  assert.match(recovery, /revealRightContent\(\{ animateEntrance: false \}\)/);
});

test("照片墙、地图、胶片、放映、查看器和侧栏切换都接入退出恢复", () => {
  const slideshowListener = sourceBetween(
    'window.addEventListener("fotora:slideshow-state-change"',
    "function readLastViewSnapshot()",
  );
  assert.match(
    slideshowListener,
    /scheduleOrdinarySurfaceRecovery\(\{ delay: 240 \}\)/,
  );

  const filmstrip = sourceBetween(
    "function setFilmstripMode(",
    "function setRatingMode(",
  );
  assert.match(
    filmstrip,
    /if \(!state\.filmstrip\) scheduleOrdinarySurfaceRecovery\(\)/,
  );

  const albumMap = sourceBetween(
    "function closeAlbumMap(",
    "let viewerMapContext",
  );
  assert.match(
    albumMap,
    /restoreAlbumMapSourceSurface\(content, returnScroll\)/,
  );

  const viewer = sourceBetween(
    "function closeViewer({",
    "function setViewerInfo(",
  );
  assert.match(viewer, /scheduleOrdinarySurfaceRecovery\(\{ delay: 320 \}\)/);

  const albumNavigation = sourceBetween(
    "async function selectAlbumWithContentHandoff(",
    "async function select(id)",
  );
  const sidebarNavigation = sourceBetween(
    "async function select(id)",
    "let emptyFavoritesNavigation",
  );
  assert.match(albumNavigation, /scheduleOrdinarySurfaceRecovery\(\)/);
  assert.match(sidebarNavigation, /scheduleOrdinarySurfaceRecovery\(\)/);
});
