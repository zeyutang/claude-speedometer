// The two pictures as web pages: what the extension draws, set in as much of a
// VS Code window as shows where it appears. The window's sizes and colors are
// those of VS Code 1.151 in Dark 2026, its default dark theme, as read from the
// running workbench.

import * as fs from "fs";
import * as path from "path";
import { marked } from "marked";
import { Displays } from "./draw";
import { DrawnItem } from "./vscodeStub";

// The theme's values of the variables the pages use, the stats tab's own among
// them. A page using one that is missing here is refused (see `themed`) rather
// than drawn in the wrong color.
const THEME: Record<string, string> = {
  "--vscode-font-family": "-apple-system, BlinkMacSystemFont, sans-serif",
  "--vscode-font-size": "13px",
  "--vscode-editor-font-family": 'Menlo, Monaco, "Courier New", monospace',
  "--vscode-foreground": "#bfbfbf",
  "--vscode-descriptionForeground": "#8c8c8c",
  "--vscode-panel-border": "#2a2b2c",
  "--vscode-textLink-foreground": "#48a0c7",
  "--vscode-textCodeBlock-background": "#242526",
  "--vscode-focusBorder": "rgba(57, 148, 188, 0.7)",
  "--vscode-list-hoverBackground": "rgba(255, 255, 255, 0.08)",
  "--vscode-list-inactiveSelectionBackground": "#2c2d2e",
  "--vscode-editor-background": "#121314",
  "--vscode-editor-foreground": "#bbbebf",
  "--vscode-editorHoverWidget-background": "#202122",
  "--vscode-editorHoverWidget-border": "#2a2b2c",
  "--vscode-editorHoverWidget-foreground": "#bfbfbf",
  "--vscode-editorGroupHeader-connectedTabsBackground": "#202122",
  "--vscode-modernEditorTab-activeForeground": "#ededed",
  "--vscode-modernPanel-border": "#242526",
  "--vscode-scrollbar-shadow": "rgba(25, 27, 29, 0.3)",
  "--vscode-scrollbarSlider-background": "rgba(168, 169, 170, 0.52)",
  "--vscode-tree-tableOddRowsBackground": "rgba(191, 191, 191, 0.04)",
  "--vscode-statusBar-background": "#191a1b",
  "--vscode-statusBar-foreground": "#8c8c8c",
  "--vscode-statusBarItem-hoverBackground": "#323233",
  "--vscode-statusBarItem-hoverForeground": "#ffffff",
  "--vscode-statusBarItem-warningBackground": "#7a6400",
  "--vscode-statusBarItem-warningForeground": "#ffffff",
  // Used only in a high contrast theme, which alone has them.
  "--vscode-contrastBorder": "transparent",
  "--vscode-contrastActiveBorder": "transparent",
};

const THEME_CSS = `:root { ${Object.entries(THEME)
  .map(([name, value]) => `${name}: ${value};`)
  .join(" ")} }`;

// VS Code's icon font, with the font itself inside, so that a page needs no
// file but its own.
const CODICONS = path.dirname(
  require.resolve("@vscode/codicons/dist/codicon.css"),
);
const CODICON_FONT = fs.readFileSync(path.join(CODICONS, "codicon.ttf"));
const CODICON_CSS = fs
  .readFileSync(path.join(CODICONS, "codicon.css"), "utf8")
  .replace(
    /url\([^)]*\)/,
    `url(data:font/ttf;base64,${CODICON_FONT.toString("base64")})`,
  );

// What VS Code gives a webview's page ahead of the extension's own styles. A
// scrollbar in the colors it sets on the page is the system's to draw, which
// macOS does only while something scrolls, and so is left out here.
const WEBVIEW_CSS = `@layer vscode-default {
  :not(.hours-scroll) { scrollbar-width: none; }
  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-thumb { background-color: var(--vscode-scrollbarSlider-background); }
  body { margin: 0; padding: 0 20px; color: var(--vscode-editor-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
}`;

const WINDOW_CSS = `
  body { margin: 0; font: var(--vscode-font-size)/1.4 var(--vscode-font-family); }
  /* A window, or a corner of one, with the editor as a card inside it. */
  #shot {
    display: flex;
    flex-direction: column;
    gap: 4px;
    box-sizing: border-box;
    padding: 4px 4px 0;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 10px;
    background: var(--vscode-statusBar-background);
  }
  .editor {
    display: flex;
    flex: 1;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--vscode-modernPanel-border);
    border-radius: 8px;
    background: var(--vscode-editor-background);
  }
  .tabs {
    background: var(--vscode-editorGroupHeader-connectedTabsBackground);
    box-shadow: inset 0 -1px var(--vscode-modernPanel-border);
  }
  .tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 32px;
    padding: 0 8px;
    border-right: 1px solid var(--vscode-modernPanel-border);
    border-radius: 0 7px 0 0;
    background: var(--vscode-editor-background);
    color: var(--vscode-modernEditorTab-activeForeground);
  }
  .tab img { width: 16px; height: 16px; }
  iframe { flex: 1; border: 0; }
  .status {
    display: flex;
    height: 28px;
    padding: 0 8px;
    color: var(--vscode-statusBar-foreground);
    font-size: 12px;
  }
  .item { position: relative; height: 24px; border-radius: 4px; }
  .item:last-child { margin-left: auto; }
  .label {
    display: flex;
    align-items: center;
    height: 24px;
    margin: 0 3px;
    padding: 0 5px;
    border-radius: 4px;
    white-space: pre;
  }
  .hovered .label {
    background: var(--vscode-statusBarItem-hoverBackground);
    color: var(--vscode-statusBarItem-hoverForeground);
  }
  /* The overlay, above the item it belongs to and pointing at it. */
  .hover {
    position: absolute;
    bottom: 27px;
    width: max-content;
    padding: 2px 8px;
    border: 1px solid var(--vscode-editorHoverWidget-border);
    border-radius: 3px;
    background: var(--vscode-editorHoverWidget-background);
    box-shadow: 0 0 12px rgba(0, 0, 0, 0.14);
    color: var(--vscode-editorHoverWidget-foreground);
    line-height: 19px;
  }
  .hover::after {
    content: "";
    position: absolute;
    bottom: -4px;
    left: calc(50% - 3px);
    width: 6px;
    height: 6px;
    border: solid var(--vscode-editorHoverWidget-border);
    border-width: 0 1px 1px 0;
    background: var(--vscode-editorHoverWidget-background);
    rotate: 45deg;
  }
  .hover > * { margin: 8px 0; }
  .hover > :first-child { margin-top: 0; }
  .hover > :last-child { margin-bottom: 0; }
  .hover h2 { font-size: 18px; line-height: 1.1; }
  .hover hr {
    margin: 4px -8px -4px;
    border: 0;
    border-top: 1px solid rgb(from var(--vscode-editorHoverWidget-border) r g b / 0.5);
  }
  .hover pre, .hover code { font: 12px/18px var(--vscode-editor-font-family); }
  .hover pre { color: var(--vscode-editor-foreground); }
  .hover a { color: var(--vscode-textLink-foreground); text-decoration: none; }
  .hover .codicon { font-size: 12px; vertical-align: middle; }
`;

/** The speedometer under the pointer, with its overlay showing. */
export function overlayPage({ speedometer }: Displays): string {
  const overlay = withIcons(marked.parse(speedometer.tooltip.value) as string);
  return page(
    440,
    `<div class="editor"></div>
    ${statusBar(speedometer, `<div class="hover">${overlay}</div>`)}`,
    // Centered over its item, in a window tall enough for it.
    `const hover = document.querySelector(".hover");
    const item = hover.parentElement;
    hover.style.left = Math.round((item.offsetWidth - hover.offsetWidth) / 2) + "px";
    shot.style.height = hover.offsetHeight + 56 + "px";`,
  );
}

/** The stats tab, open in the editor. */
export function tabPage({ tab, activeSpeedometer }: Displays): string {
  const { html } = tab.webview;
  const nonce = /nonce="([^"]+)"/.exec(html)?.[1];
  const document = themed(html).replace(
    "<head>",
    () => `<head>
<style>${THEME_CSS} ${WEBVIEW_CSS}</style>
<script nonce="${nonce}">window.acquireVsCodeApi = () => ({ postMessage() {} });</script>`,
  );
  const icon = fs.readFileSync(path.join(__dirname, "../../icon.png"));
  return page(
    1024,
    `<div class="editor">
      <div class="tabs"><span class="tab"><img src="data:image/png;base64,${icon.toString("base64")}" />${escapeHtml(tab.title)}${codicon("close")}</span></div>
      <iframe srcdoc="${escapeHtml(document)}"></iframe>
    </div>
    ${statusBar(activeSpeedometer)}`,
    // Tall enough that nothing but the list of interactions has anything to
    // scroll to, which shows the first dozen.
    `const view = document.querySelector("iframe").contentDocument;
    const list = view.querySelector(".list-scroll");
    let height = 300;
    shot.style.height = height + "px";
    for (const box of view.querySelectorAll("*")) {
      const scrolls = box === view.documentElement || /auto|scroll/.test(getComputedStyle(box).overflowY);
      if (scrolls && box !== list) height += box.scrollHeight - box.clientHeight;
    }
    const [head, row] = ["thead", "tbody tr"].map((part) => list.querySelector(part).getBoundingClientRect().height);
    height += head + 12 * row - list.clientHeight;
    shot.style.height = height + "px";`,
  );
}

/** A picture's page: the window in #shot, `width` px wide, and a script that
 *  sets its height once it has loaded. The size it ends up with is left on the
 *  root element for whoever takes the picture. */
function page(width: number, body: string, setHeight: string): string {
  return themed(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>${THEME_CSS} ${CODICON_CSS} ${WINDOW_CSS}</style>
</head>
<body>
  <div id="shot" style="width: ${width}px">
    ${body}
  </div>
  <script>
  addEventListener("load", async () => {
    await document.fonts.ready;
    const shot = document.getElementById("shot");
    ${setHeight}
    document.documentElement.dataset.size = shot.offsetWidth + "," + shot.offsetHeight;
  });
  </script>
</body>
</html>`);
}

/** The status bar, the speedometer last on its left side, which is where it
 *  sits by default, with `above` anchored to it. */
function statusBar(item: DrawnItem, above = ""): string {
  const fill = item.backgroundColor?.id;
  const style = fill
    ? ` style="background: ${themeColor(fill)}; color: ${themeColor(fill.replace("Background", "Foreground"))}"`
    : "";
  const labels = ["$(remote)", "$(git-branch) main", "$(error) 0 $(warning) 0"];
  return `<div class="status">
      ${labels.map((l) => `<div class="item"><span class="label">${withIcons(l)}</span></div>`).join("")}
      <div class="item${above ? " hovered" : ""}"${style}><span class="label">${withIcons(escapeHtml(item.text))}</span>${above}</div>
      <div class="item"><span class="label">${codicon("bell")}</span></div>
    </div>`;
}

/** A theme color's CSS value, by its id ("statusBar.background"). */
function themeColor(id: string): string {
  return `var(--vscode-${id.replace(/\./g, "-")})`;
}

/** `html`, once every theme variable it uses is known to have a value. */
function themed(html: string): string {
  const used = [...html.matchAll(/var\((--vscode-[\w-]+)/g)].map((m) => m[1]);
  const missing = [...new Set(used)].filter((name) => !(name in THEME));
  if (missing.length > 0) {
    throw new Error(
      `the mockups' theme has no value for ${missing.join(", ")}`,
    );
  }
  return html;
}

/** An icon of VS Code's own, by its name. */
function codicon(name: string): string {
  if (!CODICON_CSS.includes(`.codicon-${name}:before`)) {
    throw new Error(`VS Code's icon font has no "${name}"`);
  }
  return `<span class="codicon codicon-${name}"></span>`;
}

/** `html` with each "$(name)" drawn as the icon it names, as VS Code does. */
function withIcons(html: string): string {
  return html.replace(/\$\(([\w-]+)\)/g, (_, name: string) => codicon(name));
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
