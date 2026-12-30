// @vitest-environment happy-dom
//
// Unsaved text is never lost without the user saying so: closing, reloading, quitting, an
// edit applied underneath, a file changed by another program. Drives the real shell over
// index.html with a scripted sidecar and an editor that holds text.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const menu = vi.hoisted(() => ({ fire: (_action: string) => {} }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn(), open: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, cb: (e: { payload: string }) => void) => {
    if (event === "menu-action") menu.fire = (action) => cb({ payload: action });
    return () => {};
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTitle: vi.fn(async () => {}) }) }));
// The editor is a string: replaceAll sets it, getMarkdown reads it. Like Milkdown, it
// writes `*` list markers whatever the file used.
vi.mock("@milkdown/kit/utils", async (original) => ({
  ...(await original<object>()),
  replaceAll: (text: string) => Object.assign((ed: { text: string }) => void (ed.text = text.replace(/^- /gm, "* ")), { onText: true }),
  getMarkdown: () => Object.assign((ed: { text: string }) => ed.text, { onText: true }),
}));

import { initShell, type ShellDeps } from "./shell.js";
import { mergeEdits, readDraft, writeDraft } from "./unsaved-edits.js";

const here = dirname(fileURLToPath(import.meta.url));
const bodyHtml = /<body[^>]*>([\s\S]*)<\/body>/.exec(readFileSync(resolve(here, "..", "index.html"), "utf8"))![1];
const FILE = "# Plan\n\none\n\ntwo\n\nthree\n\nfour\n\nfive\n";
const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const settle = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(disk: Record<string, string>) {
  const ed = { text: "" };
  const saves: { docPath: string; text: string }[] = [];
  const api: Record<string, unknown> = {
    openDoc: vi.fn(async ({ docPath }: { docPath: string }) => {
      if (!(docPath in disk)) throw new Error("ENOENT");
      return { text: disk[docPath], format: "markdown", annotations: [] };
    }),
    saveDoc: vi.fn(async (p: { docPath: string; text: string }) => {
      saves.push(p);
      disk[p.docPath] = p.text;
      return { saved: true, version: "v0002" };
    }),
    getSettings: vi.fn(async () => ({ scope: "folder" })),
    listProposals: vi.fn(async () => []),
    listVersions: vi.fn(async () => []),
    readVersion: vi.fn(async () => ({ content: "old version\n" })),
  };
  const explicit: Record<string, unknown> = {
    api: new Proxy(api, { get: (t, p: string) => t[p] ?? vi.fn(async () => undefined) }),
    // Editor commands other than the two above work on a ProseMirror view this editor lacks.
    getEditor: () => ({ action: (f: ((e: unknown) => unknown) & { onText?: true }) => (f.onText ? f(ed) : undefined) }),
    getHtmlSurface: () => null,
    rootEl: $("#editor"),
    searchIsOpen: () => false,
    searchState: { query: "" },
    getThreadNodes: () => [],
    modelName: (k: string) => k,
  };
  const deps = new Proxy(explicit, {
    get: (t, p: string) => (p in t ? t[p] : (t[p] = vi.fn())),
  }) as unknown as ShellDeps;
  const shell = initShell(deps);
  shell.wireMenu();
  const type = (text: string) => {
    const prev = ed.text;
    ed.text = text;
    shell.onEditorMarkdownUpdated(text, prev);
  };
  const save = async () => {
    menu.fire("save");
    await settle();
    $<HTMLButtonElement>("#versionPickerConfirm").click();
    await settle();
  };
  return { shell, ed, disk, saves, type, save, notify: deps.notify as unknown as ReturnType<typeof vi.fn> };
}

const answers: boolean[] = [];
const asked = vi.fn();
const dirtyTabs = () => [...document.querySelectorAll("#tabs .tab.dirty .tname")].map((n) => n.textContent);

beforeEach(() => {
  document.body.innerHTML = bodyHtml;
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  });
  answers.length = 0;
  asked.mockClear();
  vi.stubGlobal("confirm", (m: string) => (asked(m), answers.shift() ?? false));
});

describe("what counts as unsaved", () => {
  it("opening a document the editor writes differently is not an edit, and saving it leaves the file as it was", async () => {
    const { shell, ed, saves, save } = setup({ "/d/a.md": "- one\n- two\n" });
    await shell.openInTab("/d/a.md");
    expect(ed.text).toBe("* one\n* two\n");
    expect(dirtyTabs()).toEqual([]);
    await save();
    expect(saves).toEqual([{ docPath: "/d/a.md", text: "- one\n- two\n" }]);
  });

  it("the tab is marked while there are unsaved edits, through a switch, until they are saved or undone", async () => {
    const { shell, type, save } = setup({ "/d/a.md": FILE, "/d/b.md": "b\n" });
    await shell.openInTab("/d/a.md");
    type(FILE + "more\n");
    expect(dirtyTabs()).toEqual(["a.md"]);
    await shell.openInTab("/d/b.md");
    expect(dirtyTabs()).toEqual(["a.md"]);
    await shell.activateTab(0);
    type(FILE);
    expect(dirtyTabs()).toEqual([]);
    type(FILE + "again\n");
    await save();
    expect(dirtyTabs()).toEqual([]);
  });
});

describe("closing and reloading ask first", () => {
  it("closing a tab with unsaved edits keeps it unless the user agrees; an unedited tab just closes", async () => {
    const { shell, type } = setup({ "/d/a.md": FILE, "/d/b.md": "b\n" });
    await shell.openInTab("/d/b.md");
    await shell.openInTab("/d/a.md");
    type("changed\n");
    await shell.closeTab(1);
    expect(shell.getTabCount()).toBe(2);
    expect(shell.getCurrentMarkdown()).toBe("changed\n");
    await shell.closeTab(0); // b.md, unedited
    expect(asked).toHaveBeenCalledTimes(1);
    answers.push(true);
    await shell.closeTab(0);
    expect(shell.getTabCount()).toBe(0);
    expect(readDraft("/d/a.md")).toBeUndefined();
  });

  it("⌘R keeps unsaved edits unless the user agrees", async () => {
    const { shell, type } = setup({ "/d/a.md": FILE });
    await shell.openInTab("/d/a.md");
    type("changed\n");
    menu.fire("reload");
    await settle();
    expect(shell.getCurrentMarkdown()).toBe("changed\n");
    answers.push(true);
    menu.fire("reload");
    await settle();
    expect(shell.getCurrentMarkdown()).toBe(FILE);
  });

  it("Edit from an older version asks before replacing unsaved edits", async () => {
    const { shell, type } = setup({ "/d/a.md": FILE });
    await shell.openInTab("/d/a.md");
    type("changed\n");
    await shell.openVersionPreview("v0001");
    $<HTMLButtonElement>("#versionEditBtn").click();
    await settle();
    expect(shell.getCurrentMarkdown()).toBe("changed\n");
  });
});

describe("quitting", () => {
  it("unsaved edits come back on the next launch, still unsaved", async () => {
    const first = setup({ "/d/a.md": FILE });
    await first.shell.openInTab("/d/a.md");
    first.type("changed\n");
    document.body.innerHTML = bodyHtml; // the app is gone; only localStorage is left

    const next = setup({ "/d/a.md": FILE });
    expect(await next.shell.restoreTabSession()).toBe(true);
    expect(next.shell.getCurrentMarkdown()).toBe("changed\n");
    expect(dirtyTabs()).toEqual(["a.md"]);
    expect(next.notify).toHaveBeenCalledWith("Restored your unsaved edits to a.md");
    expect(next.disk["/d/a.md"]).toBe(FILE);
    await next.save();
    expect(next.disk["/d/a.md"]).toBe("changed\n");
    expect(readDraft("/d/a.md")).toBeUndefined();
  });

  it("says so once when storage refuses the draft", async () => {
    const { shell, type, notify } = setup({ "/d/a.md": FILE });
    await shell.openInTab("/d/a.md");
    localStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    type("x\n");
    type("xy\n");
    expect(notify.mock.calls.filter(([m]) => /can't be backed up/.test(m))).toHaveLength(1);
  });
});

describe("the file changes underneath", () => {
  it("an applied edit elsewhere in the document is merged with unsaved edits", async () => {
    const { shell, disk, type } = setup({ "/d/a.md": FILE });
    await shell.openInTab("/d/a.md");
    type(FILE.replace("one", "one, typed"));
    disk["/d/a.md"] = FILE.replace("five", "five, by the agent");
    await shell.reloadActiveDoc();
    expect(shell.getCurrentMarkdown()).toBe(FILE.replace("one", "one, typed").replace("five", "five, by the agent"));
    expect(dirtyTabs()).toEqual(["a.md"]);
  });

  it("a change to the same passage keeps the user's text and says so; saving then asks", async () => {
    const { shell, disk, type, save, saves, notify } = setup({ "/d/a.md": FILE });
    await shell.openInTab("/d/a.md");
    const mine = FILE.replace("two", "mine");
    const theirs = FILE.replace("two", "theirs");
    type(mine);
    disk["/d/a.md"] = theirs;
    await shell.reloadActiveDoc();
    expect(shell.getCurrentMarkdown()).toBe(mine);
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Your text is kept"));
    await save();
    expect(saves).toEqual([]);
    answers.push(true);
    await save();
    expect(disk["/d/a.md"]).toBe(mine);
  });

  it("a reload that finds the file unchanged (a finished review) keeps unsaved edits", async () => {
    const { shell, type } = setup({ "/d/a.md": FILE });
    await shell.openInTab("/d/a.md");
    type("changed\n");
    await shell.reloadActiveDoc();
    expect(shell.getCurrentMarkdown()).toBe("changed\n");
  });

  it("a background tab shows the new text when it is opened again", async () => {
    const { shell, disk } = setup({ "/d/a.md": FILE, "/d/b.md": "b\n" });
    await shell.openInTab("/d/a.md");
    await shell.openInTab("/d/b.md");
    disk["/d/a.md"] = "applied by an agent\n";
    await shell.activateTab(0);
    expect(shell.getCurrentMarkdown()).toBe("applied by an agent\n");
    expect(dirtyTabs()).toEqual([]);
  });

  it("an applied edit leaves no draft of the text it replaced", async () => {
    const { shell, disk, type } = setup({ "/d/a.md": FILE });
    await shell.openInTab("/d/a.md");
    disk["/d/a.md"] = FILE.replace("one", "applied");
    await shell.reloadActiveDoc();
    expect(readDraft("/d/a.md")).toBeUndefined();

    type(disk["/d/a.md"].replace("five", "typed"));
    disk["/d/a.md"] = disk["/d/a.md"].replace("applied", "applied again");
    await shell.reloadActiveDoc();
    expect(readDraft("/d/a.md")).toEqual({ text: disk["/d/a.md"].replace("five", "typed"), disk: disk["/d/a.md"] });
  });

  it("an unedited tab is brought up to date on return even after the user was told it changed", async () => {
    const { shell, disk } = setup({ "/d/a.md": FILE, "/d/b.md": "b\n" });
    await shell.openInTab("/d/a.md");
    disk["/d/a.md"] = "newer\n";
    window.dispatchEvent(new Event("focus"));
    await settle();
    await shell.openInTab("/d/b.md");
    await shell.activateTab(0);
    expect(shell.getCurrentMarkdown()).toBe("newer\n");
  });

  it("saving an unedited tab loads the newer file instead of writing the old text over it", async () => {
    const { shell, disk, save, saves } = setup({ "/d/a.md": FILE });
    await shell.openInTab("/d/a.md");
    disk["/d/a.md"] = "newer\n";
    await save();
    expect(saves).toEqual([]);
    expect(shell.getCurrentMarkdown()).toBe("newer\n");
  });

  it("coming back to the app says once that the file changed, and leaves the page alone", async () => {
    const { shell, disk, notify } = setup({ "/d/a.md": FILE });
    await shell.openInTab("/d/a.md");
    disk["/d/a.md"] = "newer\n";
    window.dispatchEvent(new Event("focus"));
    await settle();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(notify.mock.calls.filter(([m]) => /changed on disk/.test(m))).toHaveLength(1);
    expect(shell.getCurrentMarkdown()).toBe(FILE);
  });

  it("an agent pass never saves over a file that changed underneath", async () => {
    const { shell, disk, type, saves } = setup({ "/d/a.md": FILE });
    await shell.openInTab("/d/a.md");
    type("changed\n");
    disk["/d/a.md"] = "newer\n";
    await shell.syncActiveDocToDisk();
    expect(saves).toEqual([]);
  });
});

describe("mergeEdits", () => {
  it("returns the other side when only one changed, and null on a conflict", () => {
    expect(mergeEdits("a\n", "a\n", "b\n")).toBe("b\n");
    expect(mergeEdits("a\n", "b\n", "a\n")).toBe("b\n");
    expect(mergeEdits("a\n", "b\n", "c\n")).toBeNull();
  });
  it("damaged stored drafts read as none", () => {
    localStorage.setItem("docuzen:drafts:v1", "{nope");
    expect(readDraft("/d/a.md")).toBeUndefined();
    expect(writeDraft("/d/a.md", { text: "x", disk: "y" })).toBe(true);
    expect(readDraft("/d/a.md")).toEqual({ text: "x", disk: "y" });
  });
});
