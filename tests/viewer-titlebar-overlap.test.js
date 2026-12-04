"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const app = fs.readFileSync(path.join(root, "web", "app.js"), "utf8");

const boundsHelper = app.slice(
  app.indexOf("function viewerTitlebarOverlayBounds("),
  app.indexOf("/* 飞回的照片要和图库格子守同一条规矩"),
);

test("磨砂和透明标题栏都作为浮层计算真实遮挡范围", () => {
  assert.match(
    boundsHelper,
    /root\.classList\.contains\("transparent-titlebar"\)/,
  );
  assert.match(boundsHelper, /root\.classList\.contains\("blur-titlebar"\)/);
  assert.match(
    boundsHelper,
    /const toolbar = document\.querySelector\("\.main > \.toolbar"\);/,
  );
  assert.match(boundsHelper, /Number\(style\.opacity\) <= 0\.01/);
  assert.match(
    boundsHelper,
    /return \{ top: bar\.top, right: bar\.right, bottom: bar\.bottom, left: bar\.left \};/,
  );
  assert.match(
    app,
    /function viewerRectIntersectsTitlebar\(rect, bounds\) \{[\s\S]*?rect\.top < bounds\.bottom - 0\.5/,
  );
});

test("打开时只根据被点击格子是否位于浮层标题栏下方开通遮挡", () => {
  const open = app.slice(
    app.indexOf("function openViewer("),
    app.indexOf("function hidePhotoWallCrop("),
  );
  assert.match(
    open,
    /const titlebarBounds = flightRect \? viewerTitlebarOverlayBounds\(\) : null;/,
  );
  assert.match(
    open,
    /const titlebarCoverHeight = viewerTitlebarOverlapHeight\(\s*startRect,\s*titlebarBounds,\s*\);/,
  );
  assert.match(
    open,
    /applyViewerOpenClip\(\s*clone,\s*clone\.getBoundingClientRect\(\),\s*0,\s*titlebarCoverHeight,\s*0,\s*\);/,
  );
  assert.match(open, /const morphProgress = viewerMorphProgress\(/);
  assert.match(
    open,
    /applyViewerOpenClip\(\s*clone,\s*painted,\s*performance\.now\(\) - started,\s*titlebarCoverHeight,\s*morphProgress,\s*\);/,
  );

  const video = app.slice(
    app.indexOf("function startVideoFlight("),
    app.indexOf("/* 查看器大图缓存"),
  );
  assert.match(
    video,
    /const titlebarCoverHeight = viewerTitlebarOverlapHeight\(\s*startRect,\s*titlebarBounds,\s*\)/,
  );
});

test("退出过程保持原有遮挡逻辑", () => {
  const returnClip = app.slice(
    app.indexOf("function viewerReturnClipInset("),
    app.indexOf("function applyViewerReturnClip("),
  );
  assert.match(
    returnClip,
    /const titlebarCovered = viewerRectIntersectsTitlebar\(\s*targetRect,\s*flight\.titlebarBounds,\s*\);/,
  );
  assert.match(
    returnClip,
    /const titlebarBottom = titlebarCovered \? flight\.titlebarBounds\.bottom : null;/,
  );
  assert.match(returnClip, /!titlebarCovered/);
  assert.match(
    returnClip,
    /titlebarCovered \? titlebarBottom : Number\.NEGATIVE_INFINITY/,
  );
});

test("没有相交的照片继续使用原有完整动画，不新增全局标题栏副本", () => {
  assert.doesNotMatch(
    app,
    /viewerTitlebarGuardFrame|mountViewerTitlebarGuardForRect|clearViewerTitlebarGuard/,
  );
  const openClip = app.slice(
    app.indexOf("function viewerOpenClipInset("),
    app.indexOf("function applyViewerOpenClip("),
  );
  assert.match(
    openClip,
    /top = Math\.max\(top, titlebarMaskHeight \* \(1 - progress\)\);/,
  );
  assert.match(openClip, /box\.top = c\.top \+ \(v\.top - c\.top\) \* e;/);
});
