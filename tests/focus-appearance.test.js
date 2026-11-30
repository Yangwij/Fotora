"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

const suppressOutline =
  /:where\(:focus, :focus-visible\)\s*\{\s*outline:\s*none\s*!important;/;

test("主界面和所有独立媒体页都不绘制键盘焦点描边", () => {
  for (const file of [
    "web/styles.css",
    "web/photo-editor.css",
    "web/settings-dialog.css",
    "web/slideshow.css",
    "web/map/map.css",
    "web/map/globe-map.css",
  ]) {
    assert.match(read(file), suppressOutline, `${file} 缺少全局焦点描边清理`);
  }
  assert.match(read("web/photo-wall/index.html"), suppressOutline);
});

test("获得焦点的缩略图不再把描边转移到内部封面", () => {
  const styles = read("web/styles.css");
  assert.match(
    styles,
    /\.sidebar-collapse-btn:focus-visible \.sidebar-rail-visual,[\s\S]*?\.trash-album-card:focus-visible \.cover-frame,[\s\S]*?\.library-picker-album-card:focus-visible \.cover-frame,[\s\S]*?\.photo-wall-library-card:focus-visible \.cover-frame\s*\)\s*\{\s*outline:\s*none\s*!important;/,
  );
});

test("地图控件和内置 Maplibre 控件都不显示焦点光圈", () => {
  for (const file of ["web/map/map.css", "web/map/globe-map.css"]) {
    assert.match(
      read(file),
      /\.maplibregl-ctrl button:focus,[\s\S]*?\.maplibregl-ctrl-attrib-button:focus\s*\{\s*box-shadow:\s*none\s*!important;/,
    );
  }
});

test("时间轴不再切换到焦点专用显示状态", () => {
  assert.doesNotMatch(read("web/app.js"), /is-focus-visible/);
  assert.doesNotMatch(read("web/styles.css"), /\.is-focus-visible/);
});
