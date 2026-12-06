"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const app = read("web/app.js");
const dialog = read("web/settings-dialog.js");
const main = read("electron/main.js");
const styles = read("web/styles.css");
const language = read("web/ui-language.js");

test("显示序号计数默认开启并接入设置草稿、应用和持久化", () => {
  const readCounter = app.slice(
    app.indexOf("function readShowViewerCounter"),
    app.indexOf("function readDefaultOriginalRatio"),
  );

  assert.match(
    dialog,
    /key: "showViewerCounter",\s*label: "显示序号计数"/,
  );
  assert.match(readCounter, /stored === null \? true : stored === "true"/);
  assert.match(
    app,
    /let showViewerCounter = readShowViewerCounter\(\)[\s\S]*classList\.toggle\(\s*"hide-viewer-counter",\s*!showViewerCounter/,
  );
  assert.match(app, /showViewerCounter = draft\.showViewerCounter === true/);
  assert.match(app, /showViewerCounter,/);
  assert.match(main, /"showViewerCounter"/);
  assert.match(
    styles,
    /\.hide-viewer-counter \.viewer-counter \{\s*display: none;\s*\}/,
  );
  assert.match(language, /显示序号计数: "Show item counter"/);
});
