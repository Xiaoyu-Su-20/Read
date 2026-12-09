// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { NoteBlock, NoteDocument } from "../types";

/** The note file as an outside writer (an agent) and the app both see it. */
const disk = vi.hoisted(() => ({
  note: null as unknown as NoteDocument,
  revision: 0,
  saves: 0
}));

vi.mock("../api", () => ({
  getOrCreateNoteForBook: vi.fn(),
  openStandaloneNote: vi.fn(async () => structuredClone(disk.note)),
  getNoteRevision: vi.fn(async () => String(disk.revision)),
  getNoteSnapshot: vi.fn(async () => ({
    note: structuredClone(disk.note),
    revision: String(disk.revision)
  })),
  saveNote: vi.fn(async (note: NoteDocument, baseRevision: string | null) => {
    if (baseRevision !== String(disk.revision)) {
      return {
        status: "conflict",
        note: structuredClone(disk.note),
        revision: String(disk.revision)
      };
    }
    disk.note = structuredClone(note);
    disk.revision += 1;
    disk.saves += 1;
    return { status: "saved", note: structuredClone(note), revision: String(disk.revision) };
  })
}));

import { useNotesController, type NoteTarget } from "./useNotesController";

function block(id: string, text: string): NoteBlock {
  return { id, type: "paragraph", children: [{ type: "text", text }] };
}

function texts(blocks: NoteBlock[] | undefined) {
  return (blocks ?? []).map((entry) =>
    entry.children.map((child) => (child.type === "text" ? child.text : "")).join("")
  );
}

function agentWrites(blocks: NoteBlock[]) {
  disk.note = { ...disk.note, blocks: structuredClone(blocks) };
  disk.revision += 1;
}

const target: NoteTarget = { kind: "standalone", noteId: "note" };
const setStatusMessage = vi.fn();
let controller: ReturnType<typeof useNotesController>;
let root: Root;

function Harness() {
  controller = useNotesController({ target, setStatusMessage });
  return null;
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("useNotesController disk sync", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    setStatusMessage.mockClear();
    disk.note = {
      id: "note",
      title: "Sync",
      bookId: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      version: 1,
      blocks: [block("a", "one"), block("b", "two")]
    };
    disk.revision = 1;
    disk.saves = 0;
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(createElement(Harness));
    });
    await advance(0);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it("shows what an agent wrote to the open note without a reload", async () => {
    expect(texts(controller.note?.blocks)).toEqual(["one", "two"]);

    agentWrites([block("a", "one"), block("b", "two"), block("c", "from the agent")]);
    await advance(1600);

    expect(texts(controller.note?.blocks)).toEqual(["one", "two", "from the agent"]);
    expect(disk.saves).toBe(0);
  });

  it("merges instead of overwriting when the agent writes while the user is typing", async () => {
    const typed = [block("a", "one, typed by me"), block("b", "two")];
    act(() => controller.updateBlocks(typed));
    agentWrites([block("a", "one"), block("b", "two"), block("c", "from the agent")]);

    // The debounced save is refused, merged, and then saved against the agent's version.
    await advance(4000);

    expect(texts(controller.note?.blocks)).toEqual(["one, typed by me", "two", "from the agent"]);
    expect(texts(disk.note.blocks)).toEqual(["one, typed by me", "two", "from the agent"]);
    expect(setStatusMessage).not.toHaveBeenCalled();
  });

  it("re-merges blocks the editor sends before it has rendered an outside edit", async () => {
    const mergedBefore = controller.note?.blocks;
    agentWrites([block("a", "one"), block("b", "two"), block("c", "from the agent")]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
      // A keystroke from the editor's pre-merge state arrives in the same tick.
      controller.updateBlocks([block("a", "one!"), block("b", "two")]);
    });
    await advance(4000);

    expect(mergedBefore).toBeDefined();
    expect(texts(controller.note?.blocks)).toEqual(["one!", "two", "from the agent"]);
    expect(texts(disk.note.blocks)).toEqual(["one!", "two", "from the agent"]);
  });

  it("keeps both versions when the same block was edited on both sides", async () => {
    act(() => controller.updateBlocks([block("a", "mine"), block("b", "two")]));
    agentWrites([block("a", "the agent's"), block("b", "two")]);

    await advance(4000);

    expect(texts(disk.note.blocks)).toEqual(["mine", "the agent's", "two"]);
    expect(setStatusMessage).toHaveBeenCalledTimes(1);
  });
});
