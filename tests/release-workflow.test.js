"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("发布规范要求每个版本新建不可变 Release", () => {
  const agents = read("AGENTS.md");
  const guide = read("docs/RELEASING.md");
  const script = read("scripts/publish-github-release.ps1");

  assert.match(agents, /Never delete, rename, overwrite, or replace/);
  assert.match(guide, /immutable/);
  assert.match(guide, /git tag vX\.Y\.Z/);
  assert.match(guide, /Do not move the legacy `latest` tag/);
  assert.match(script, /Release \$tagName already exists\. Old releases are immutable\./);
  assert.doesNotMatch(script, /-Method\s+Delete/i);
});

test("Release 标题、资产名称和显示标签遵循固定格式", () => {
  const guide = read("docs/RELEASING.md");
  const script = read("scripts/publish-github-release.ps1");

  assert.match(script, /\$title = "Fotora \$Version"/);
  assert.match(script, /\$label = "Fotora v\$Version\.exe"/);
  assert.match(script, /assets\?name=Fotora\.exe&label=/);
  assert.match(script, /releases\/latest\/download\/Fotora\.exe/);
  assert.match(script, /Latest asset label/);
  assert.match(script, /Latest download size/);
  assert.match(guide, /actual asset name: `Fotora\.exe`/);
  assert.match(guide, /asset display label: `Fotora vX\.Y\.Z\.exe`/);
});

test("版本说明模板只包含当前版本号及新增优化修复", () => {
  const template = read("docs/releases/TEMPLATE.md");

  assert.match(template, /<details open>/);
  assert.match(template, /<summary><strong><version><\/strong><\/summary>/);
  assert.match(template, /### 新增/);
  assert.match(template, /### 优化/);
  assert.match(template, /### 修复/);
  assert.doesNotMatch(template, /上一个版本|安装包已更新/);
});
