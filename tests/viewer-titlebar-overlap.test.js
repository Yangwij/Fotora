"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const app = read("web/app.js");

const boundsHelper = app.slice(
  app.indexOf("function viewerTitlebarOverlayBounds("),
  app.indexOf("/* 飞回的照片要和图库格子守同一条规矩"),
);

test("只有非透明磨砂标题栏参与照片交叠处理", () => {
  assert.match(
    boundsHelper,
    /!root\.classList\.contains\("blur-titlebar"\) \|\|\s*root\.classList\.contains\("transparent-titlebar"\)/,
  );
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
  assert.doesNotMatch(open, /viewer-titlebar-reveal/);

  const video = app.slice(
    app.indexOf("function startVideoFlight("),
    app.indexOf("/* 查看器大图缓存"),
  );
  assert.match(
    video,
    /const titlebarCoverHeight = viewerTitlebarOverlapHeight\(\s*startRect,\s*titlebarBounds,\s*\)/,
  );
});

test("退出过程不应用标题栏专用遮挡", () => {
  const returnClip = app.slice(
    app.indexOf("function viewerReturnClipInset("),
    app.indexOf("function applyViewerReturnClip("),
  );
  assert.match(
    returnClip,
    /if \(!flight\.clipped && !targetOut && elapsed < VIEWER_RETURN_CLIP_AFTER_MS\)\s*return "";/,
  );
  assert.doesNotMatch(returnClip, /titlebar/i);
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
  assert.match(openClip, /box\.top = c\.top \+ \(v\.top - c\.top\) \* e;/);
  assert.match(
    app,
    /function applyViewerTitlebarFrost\([\s\S]*?height = Math\.max\(0, titlebarMaskHeight\) \* \(1 - progress\);/,
  );
});

test("原格子点击瞬间隐藏，顶部磨砂层随缩放进度减到零", () => {
  const css = read("web/styles.css");
  assert.match(
    css,
    /width: 100%;\s*pointer-events: none;\s*background: var\(--blur-titlebar-surface\);/,
  );
  assert.match(app, /frost\.style\.height = `\$\{height\.toFixed\(1\)\}px`;/);
  assert.match(
    css,
    /body\.viewer-open \.photo-grid \.tile\.is-viewer-source,[\s\S]*?visibility:\s*hidden;/,
  );
  assert.match(
    css,
    /\.viewer-titlebar-flight-frost\s*\{[\s\S]*?background:\s*var\(--blur-titlebar-surface\);[\s\S]*?backdrop-filter:\s*var\(--blur-titlebar-backdrop\);/,
  );
});
