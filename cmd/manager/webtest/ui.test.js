const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const webDir = path.join(__dirname, "../web");
const readWeb = name => readFileSync(path.join(webDir, name), "utf8");

test("web assets contain zero inline style attributes for strict CSP", () => {
  for (const file of ["index.html", "app.js", "speed.js"]) {
    const content = readWeb(file);
    assert.equal(/\bstyle\s*=/.test(content), false, `${file} contains an inline style= attribute`);
  }
});

test("styles.css avoids transition: all and provides reduced-motion rules", () => {
  const css = readWeb("styles.css");
  assert.equal(/transition\s*:\s*all\b/i.test(css), false, "styles.css should name explicit transition properties");
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)/);
});

test("app.js supports full 144-round history spans, target runner status, and background diff-skip refresh", () => {
  const js = readWeb("app.js");
  assert.match(js, /historySpans\s*=\s*\[12,\s*48,\s*144\]/);
  assert.match(js, /data-action="history-span"/);
  assert.match(js, /data-action="target-routes"/);
  assert.match(js, /refresh\(true\)/);
});
