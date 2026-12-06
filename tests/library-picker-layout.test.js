"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const css = fs.readFileSync(path.join(root, "web", "styles.css"), "utf8");

test("添加项目弹窗的相簿网格跟随弹窗宽度排列", () => {
  const block = css.slice(
    css.indexOf(".library-picker-album-list {"),
    css.indexOf(".library-picker-album-list[hidden]"),
  );

  assert.match(
    block,
    /grid-template-columns:\s*repeat\(\s*auto-fill,\s*minmax\(160px,\s*1fr\)\s*\)/,
  );
  assert.doesNotMatch(block, /var\(--album-card-size\)/);
});
