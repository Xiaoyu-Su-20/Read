import { describe, expect, it } from "vitest";

import { mergeNoteBlocks, mergeNoteDocuments, noteBlocksEqual } from "./noteSync";
import type { NoteBlock, NoteDocument } from "./types";

function block(id: string, text: string): NoteBlock {
  return { id, type: "paragraph", children: [{ type: "text", text }] };
}

function texts(blocks: NoteBlock[]) {
  return blocks.map((entry) =>
    entry.children.map((child) => (child.type === "text" ? child.text : "")).join("")
  );
}

function note(title: string, blocks: NoteBlock[]): NoteDocument {
  return {
    id: "note",
    title,
    bookId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    version: 1,
    blocks
  };
}

describe("mergeNoteBlocks", () => {
  it("returns the local array itself when the file did not change", () => {
    const base = [block("a", "one")];
    const local = [block("a", "one edited")];
    const merged = mergeNoteBlocks(base, local, [block("a", "one")]);

    expect(merged.blocks).toBe(local);
    expect(merged.conflicts).toBe(0);
  });

  it("takes blocks the agent appended while keeping what the user typed", () => {
    const base = [block("a", "one"), block("b", "two")];
    const local = [block("a", "one"), block("b", "two, typed by me")];
    const remote = [block("a", "one"), block("b", "two"), block("c", "from the agent")];

    const merged = mergeNoteBlocks(base, local, remote);

    expect(texts(merged.blocks)).toEqual(["one", "two, typed by me", "from the agent"]);
    expect(merged.blocks[1]).toBe(local[1]);
    expect(merged.conflicts).toBe(0);
  });

  it("inserts agent blocks after the block they follow on disk", () => {
    const base = [block("a", "one"), block("b", "two")];
    const local = [block("a", "one"), block("b", "two"), block("mine", "my new block")];
    const remote = [
      block("top", "agent intro"),
      block("a", "one"),
      block("x", "agent after one"),
      block("y", "agent after x"),
      block("b", "two")
    ];

    const merged = mergeNoteBlocks(base, local, remote);

    expect(texts(merged.blocks)).toEqual([
      "agent intro",
      "one",
      "agent after one",
      "agent after x",
      "two",
      "my new block"
    ]);
  });

  it("takes the agent's edit of a block the user did not touch", () => {
    const base = [block("a", "one"), block("b", "two")];
    const local = [block("a", "mine"), block("b", "two")];
    const remote = [block("a", "one"), block("b", "two, expanded by the agent")];

    const merged = mergeNoteBlocks(base, local, remote);

    expect(texts(merged.blocks)).toEqual(["mine", "two, expanded by the agent"]);
    expect(merged.conflicts).toBe(0);
  });

  it("keeps both versions when both sides edited the same block", () => {
    const base = [block("a", "one")];
    const local = [block("a", "mine")];
    const remote = [block("a", "the agent's")];

    const merged = mergeNoteBlocks(base, local, remote, () => "copy");

    expect(texts(merged.blocks)).toEqual(["mine", "the agent's"]);
    expect(merged.blocks.map((entry) => entry.id)).toEqual(["a", "copy"]);
    expect(merged.conflicts).toBe(1);
  });

  it("does not report a conflict when both sides made the same edit", () => {
    const base = [block("a", "one")];
    const local = [block("a", "same")];

    const merged = mergeNoteBlocks(base, local, [block("a", "same")]);

    expect(merged.blocks).toBe(local);
    expect(merged.conflicts).toBe(0);
  });

  it("drops blocks the agent deleted unless the user edited them", () => {
    const base = [block("a", "one"), block("b", "two"), block("c", "three")];
    const local = [block("a", "one"), block("b", "two, edited"), block("c", "three")];
    const remote = [block("a", "one")];

    const merged = mergeNoteBlocks(base, local, remote);

    expect(texts(merged.blocks)).toEqual(["one", "two, edited"]);
  });

  it("keeps a block deleted locally only if the agent changed it", () => {
    const base = [block("a", "one"), block("b", "two"), block("c", "three")];
    const local = [block("a", "one")];
    const remote = [block("a", "one"), block("b", "two"), block("c", "three, by the agent")];

    const merged = mergeNoteBlocks(base, local, remote);

    expect(texts(merged.blocks)).toEqual(["one", "three, by the agent"]);
  });

  it("is stable when the merged result is merged against the same file again", () => {
    const base = [block("a", "one")];
    const local = [block("a", "mine")];
    const remote = [block("a", "one"), block("c", "from the agent")];

    const first = mergeNoteBlocks(base, local, remote);
    const again = mergeNoteBlocks(base, first.blocks, remote);

    expect(again.blocks).toBe(first.blocks);
  });

  it("treats null, false and empty fields as no content change", () => {
    const plain = block("a", "one");
    const spelledOut = {
      ...block("a", "one"),
      sourceReference: null,
      topics: [],
      children: [{ type: "text" as const, text: "one", bold: false }]
    };

    expect(noteBlocksEqual([plain], [spelledOut])).toBe(true);
    const local = [block("a", "mine")];
    expect(mergeNoteBlocks([plain], local, [spelledOut]).blocks).toBe(local);
  });
});

describe("mergeNoteDocuments", () => {
  it("takes a title changed on disk when the user did not rename the note", () => {
    const base = note("Old", [block("a", "one")]);
    const merged = mergeNoteDocuments(base, base, note("Renamed by agent", base.blocks));

    expect(merged.title).toBe("Renamed by agent");
  });

  it("keeps the user's title when both sides renamed", () => {
    const base = note("Old", [block("a", "one")]);
    const merged = mergeNoteDocuments(
      base,
      note("Mine", base.blocks),
      note("Agent's", base.blocks)
    );

    expect(merged.title).toBe("Mine");
  });
});
