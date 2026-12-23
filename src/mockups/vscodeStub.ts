// A stand-in for the `vscode` module, holding what the speedometer, its overlay
// and the stats tab call as they draw, so that the extension's own code can draw
// them outside VS Code. Code that comes to call more than this fails on it, in
// `npm test` first, and the call it needs is then added here.

import Module from "module";

/** A status bar item, as the extension leaves it. */
export interface DrawnItem {
  text: string;
  tooltip: { value: string };
  backgroundColor?: { id: string };
}

/** A webview tab, as the extension leaves it. */
export interface DrawnTab {
  title: string;
  webview: { html: string };
}

/** What the extension has drawn so far. */
export interface Drawn {
  items: DrawnItem[];
  tabs: DrawnTab[];
}

/** Have every `require("vscode")` from here on answer with the stand-in, and
 *  return what gets drawn through it. */
export function installVscodeStub(): Drawn {
  const drawn: Drawn = { items: [], tabs: [] };
  const dispose = (): void => {};
  const listen = () => ({ dispose });
  const vscode = {
    EventEmitter: class {
      event = listen;
      fire = dispose;
      dispose = dispose;
    },
    MarkdownString: class {
      value = "";
      appendMarkdown(markdown: string): void {
        this.value += markdown;
      }
    },
    ThemeColor: class {
      constructor(readonly id: string) {}
    },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: -1 },
    Uri: { file: (fsPath: string) => ({ fsPath }), joinPath: () => ({}) },
    extensions: { all: [], onDidChange: listen },
    workspace: {
      // Every setting is at the default its reader gives.
      getConfiguration: () => ({ get: (_: string, value: unknown) => value }),
      onDidChangeConfiguration: listen,
      onDidChangeWorkspaceFolders: listen,
    },
    window: {
      createStatusBarItem: () => {
        const item = { text: "", tooltip: { value: "" }, show() {}, dispose };
        drawn.items.push(item);
        return item;
      },
      createWebviewPanel: (_: string, title: string) => {
        const webview = {
          html: "",
          onDidReceiveMessage: listen,
          postMessage: () => Promise.resolve(true),
        };
        const tab = { title, webview, onDidDispose: listen, dispose };
        drawn.tabs.push(tab);
        return tab;
      },
    },
  };
  // Only the editor's own loader knows a module named "vscode", so Node's has
  // to be told of this one.
  const loader = Module as unknown as {
    _load(request: string, ...rest: unknown[]): unknown;
  };
  const load = loader._load;
  loader._load = (request, ...rest) =>
    request === "vscode" ? vscode : load(request, ...rest);
  return drawn;
}
