"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const app = fs.readFileSync(path.join(root, "web", "app.js"), "utf8");
const html = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");

test("普通图库和相簿用 1～4 打开四种照片墙", () => {
  assert.match(
    app,
    /WALL_KIND_ORDER = Object\.freeze\(\[\s*"tile",\s*"mosaic",\s*"masonry",\s*"filmroll",?\s*\]\)/,
  );
  assert.match(
    app,
    /function photoWallKindForShortcutKey\(key\)[\s\S]*?WALL_KIND_ORDER\[index\]/,
  );
  for (const [key, label] of [
    ["1", "错落磁贴"],
    ["2", "嵌合拼图"],
    ["3", "纵向画廊"],
    ["4", "横向胶卷"],
  ]) {
    assert.match(
      html,
      new RegExp(`<span>${label}</span[\\s\\S]*?<kbd>${key}</kbd>`),
    );
  }
});

test("照片墙数字键只在普通图库或相簿网格中生效", () => {
  const eligibility = app.slice(
    app.indexOf("function photoWallShortcutAllowed()"),
    app.indexOf("function launchCurrentCollectionPhotoWall("),
  );
  assert.match(eligibility, /timelineGroupingViewActive\(\)/);
  assert.match(eligibility, /state\.items\.length > 0/);
  for (const guard of [
    "state.photoWall",
    "state.filmstrip",
    "state.albumMapOpen",
    "state.copyTarget",
    "state.select",
    "state.edit",
    "state.ratingMode",
    "photoEditorOpen",
  ]) {
    assert.ok(eligibility.includes(`!${guard}`), `缺少 ${guard} 限制`);
  }
  assert.match(eligibility, /\$\("#viewer"\)\?\.hidden/);

  const launch = app.slice(
    app.indexOf("function launchCurrentCollectionPhotoWall("),
    app.indexOf("/* 普通照片网格的上 / 下拖动"),
  );
  assert.match(launch, /setPhotoWall\(true\)/);
  assert.match(launch, /startCurrentPhotoWallAlbumPlayback\(\)/);
  assert.match(launch, /startCurrentMosaicWall\(\)/);
  assert.match(launch, /startCurrentMasonryWall\(\)/);
  assert.match(launch, /startCurrentFilmrollWall\(\)/);
});

test("数字键处理忽略长按，并按菜单顺序调用统一映射", () => {
  assert.match(
    app,
    /const photoWallKind = photoWallKindForShortcutKey\(key\);[\s\S]*?!e\.repeat && !e\.shiftKey && photoWallKind[\s\S]*?launchCurrentCollectionPhotoWall\(photoWallKind\)/,
  );
});
