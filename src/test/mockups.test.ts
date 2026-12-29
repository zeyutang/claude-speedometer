// The README's pictures: that the extension still draws into them, so that a
// change to how it draws which they cannot follow fails here rather than at the
// version bump that takes them again.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { drawDisplays } from "../mockups/draw";
import { overlayPage, tabPage } from "../mockups/pages";
import { PROJECT_COUNT } from "../mockups/sample";

test("the README's pictures show the sample as the extension draws it", async () => {
  const displays = await drawDisplays();
  // Each refuses an icon or a theme color that it would draw wrong.
  assert.match(overlayPage(displays), /<h2>70\.20 tok\/s<\/h2>/);
  assert.match(tabPage(displays), /<iframe srcdoc="/);

  const { html } = displays.tab.webview;
  assert.equal(html.match(/<tr [^>]*data-workspace=/g)?.length, PROJECT_COUNT);
  assert.match(html, /Interactions in <span>web-app<\/span>/);
  assert.match(html, /interactions in the past year/);
  // Enough models in one month for a ranking to show something.
  assert.equal(html.match(/<td class="model"/g)?.length, 6);
  assert.match(html, /Local \(PST\)/);
  assert.match(html, /History kept for 365 days, per Claude Code/);
  assert.match(html, /class="hours"/);
  assert.doesNotMatch(html, />unpriced<|Cost only|Older than|Unknown/);
});
