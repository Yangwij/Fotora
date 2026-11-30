"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const app = fs.readFileSync(path.join(root, "web", "app.js"), "utf8");
const styles = fs.readFileSync(path.join(root, "web", "styles.css"), "utf8");

test("进入胶片预览后主菜单按钮切换为退出状态", () => {
  const setMode = app.slice(
    app.indexOf("function setFilmstripMode(enabled)"),
    app.indexOf("function syncFilmstripMenuButtonState()"),
  );
  const sync = app.slice(
    app.indexOf("function syncFilmstripMenuButtonState()"),
    app.indexOf("function setRatingMode(enabled)"),
  );

  assert.match(
    setMode,
    /closeMenu\(\{ duration: 0 \}\);[\s\S]*syncFilmstripMenuButtonState\(\);[\s\S]*render\(\);/,
  );
  assert.match(
    sync,
    /classList\.toggle\("is-filmstrip-exit", state\.filmstrip\)/,
  );
  assert.match(sync, /state\.filmstrip \? "退出胶片预览" : "更多显示选项"/);
  assert.match(
    sync,
    /button\.removeAttribute\("aria-haspopup"\);[\s\S]*button\.removeAttribute\("aria-expanded"\);/,
  );
});

test("胶片预览中的主菜单按钮直接退出，并平滑恢复三条横线", () => {
  const click = app.slice(
    app.indexOf('$("#albumMenuBtn").addEventListener("click"'),
    app.indexOf('$("#albumMenuBtn").addEventListener("contextmenu"'),
  );
  assert.match(
    click,
    /if \(state\.filmstrip\) \{\s*setFilmstripMode\(false\);\s*return;/,
  );
  assert.match(
    styles,
    /#albumMenuBtn \.hamburger-icon rect \{[\s\S]*transition:[\s\S]*transform var\(--menu-motion-duration\) var\(--ease-in-out\)/,
  );
  assert.match(
    styles,
    /#albumMenuBtn\.is-filmstrip-exit[\s\S]*rect:nth-child\(1\) \{[\s\S]*translateY\(5px\) rotate\(45deg\)/,
  );
  assert.match(
    styles,
    /#albumMenuBtn\.is-filmstrip-exit[\s\S]*rect:nth-child\(2\) \{[\s\S]*opacity: 0;[\s\S]*scaleX\(0\.24\)/,
  );
  assert.match(
    styles,
    /#albumMenuBtn\.is-filmstrip-exit[\s\S]*rect:nth-child\(3\) \{[\s\S]*translateY\(-5px\) rotate\(-45deg\)/,
  );
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*#albumMenuBtn \.hamburger-icon rect,[\s\S]*transition: none;/,
  );
});
