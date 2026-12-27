// A stand-in for the `vscode` module, holding what the speedometer, its overlay
// and the stats tab call as they draw, so that the extension's own code can draw
// them outside VS Code. Code that comes to call more than this fails on it, in
// `npm test` first, and the call it needs is then added here.

import Module from "module";
import type { Memento } from "vscode";

/** A status bar item, as the extension leaves it. */
export interface DrawnItem {
  text: string;
  tooltip: { value: string };
  backgroundColor?: { id: string };
}

/** A webview tab, as the extension leaves it, with what it has sent the tab's
 *  page since, and a way to send it a message as the page does. */
export interface DrawnTab {
  title: string;
  webview: { html: string };
  posted: { type: string; html: string }[];
  send(message: unknown): void;
}

/** What the extension has drawn so far. */
export interface Drawn {
  items: DrawnItem[];
  tabs: DrawnTab[];
}

/** A stand-in for the state that VS Code keeps for an extension, empty at
 *  first. */
export function memento(): Memento {
  const values = new Map<string, unknown>();
  return {
    keys: () => [...values.keys()],
    get: (key: string, fallback?: unknown) => values.get(key) ?? fallback,
    update: async (key, value) => void values.set(key, value),
  } as Memento;
}

/** Have every `require("vscode")` from here on answer with the stand-in, which
 *  has the folders at `folders` open, and return what gets drawn through it. */
export function installVscodeStub(folders: readonly string[] = []): Drawn {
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
      workspaceFolders: folders.map((fsPath) => ({
        uri: { scheme: "file", fsPath },
      })),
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
        const tab: DrawnTab = {
          title,
          webview: { html: "" },
          posted: [],
          send: dispose,
        };
        drawn.tabs.push(tab);
        return Object.assign(tab, {
          webview: Object.assign(tab.webview, {
            onDidReceiveMessage: (listener: DrawnTab["send"]) => {
              tab.send = listener;
              return { dispose };
            },
            postMessage: (message: DrawnTab["posted"][number]) => {
              tab.posted.push(message);
              return Promise.resolve(true);
            },
          }),
          onDidDispose: listen,
          dispose,
        });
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
