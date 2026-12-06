"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const app = fs.readFileSync(path.join(root, "web", "app.js"), "utf8");
const html = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
const language = fs.readFileSync(
  path.join(root, "web", "ui-language.js"),
  "utf8",
);

test("T 只在图库或相簿的新旧时间排序之间切换", () => {
  const helper = app.slice(
    app.indexOf("function cycleAlbumTimeSortShortcut("),
    app.indexOf("/* 与 Folia 的 PosterWall"),
  );

  assert.match(helper, /!timelineGroupingViewActive\(\)/);
  assert.match(helper, /state\.libraryTimelineMode !== "all"/);
  assert.match(helper, /state\.photoWall/);
  assert.match(helper, /state\.filmstrip/);
  assert.match(helper, /state\.copyTarget/);
  assert.match(
    helper,
    /applyAlbumSort\(state\.itemSort === "newest" \? "oldest" : "newest"\)/,
  );
  assert.doesNotMatch(helper, /"nameAsc"|"nameDesc"|"custom"/);

  const keyHandler = app.slice(
    app.indexOf('if (key === "r" || key === "R")'),
    app.indexOf('if (key === "t" || key === "T")'),
  );
  assert.match(keyHandler, /cyclePhotoStyle\(\{ animate: false \}\)/);
  assert.match(
    app,
    /if \(\(key === "t" \|\| key === "T"\) && !e\.repeat\) \{[\s\S]*?cycleAlbumTimeSortShortcut\(\)/,
  );
});

test("快捷键说明包含 T，并同步英文说明", () => {
  assert.match(html, /切换最新 \/ 最旧排序[\s\S]*<kbd>T<\/kbd>/);
  assert.match(
    language,
    /"切换最新 \/ 最旧排序": "Toggle newest \/ oldest sort"/,
  );
});
