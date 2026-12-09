import type { NoteBlock, NoteDocument } from "./types";

/**
 * Three-way merge between the note open in the editor and the same note as it was rewritten
 * on disk by something else (an agent editing the JSON file).
 *
 * `base` is the last version both sides agreed on, `local` is the editor's current state and
 * `remote` is the file on disk. Blocks are matched by id, so an outside writer must keep the
 * ids of blocks it does not replace.
 */

const signatureCache = new WeakMap<NoteBlock, string>();

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = canonicalize(source[key]);
      // The app, the backend and a hand-written file spell "nothing" differently (missing,
      // null, false, []). None of those is a content change.
      if (entry === undefined || entry === null || entry === false) {
        continue;
      }
      if (Array.isArray(entry) && entry.length === 0) {
        continue;
      }
      result[key] = entry;
    }
    return result;
  }
  return value;
}

/** A string that is equal for two blocks exactly when their content is equal. */
export function noteBlockSignature(block: NoteBlock): string {
  const cached = signatureCache.get(block);
  if (cached !== undefined) {
    return cached;
  }
  const signature = JSON.stringify(canonicalize(block));
  signatureCache.set(block, signature);
  return signature;
}

export function noteBlocksEqual(left: NoteBlock[], right: NoteBlock[]) {
  if (left === right) {
    return true;
  }
  if (left.length !== right.length) {
    return false;
  }
  return left.every(
    (block, index) =>
      block === right[index] || noteBlockSignature(block) === noteBlockSignature(right[index])
  );
}

export function noteContentEqual(left: NoteDocument, right: NoteDocument) {
  return left.title === right.title && noteBlocksEqual(left.blocks, right.blocks);
}

function indexById(blocks: NoteBlock[]) {
  const byId = new Map<string, NoteBlock>();
  for (const block of blocks) {
    if (!byId.has(block.id)) {
      byId.set(block.id, block);
    }
  }
  return byId;
}

export type NoteBlocksMerge = {
  /** The merged blocks. This is the `local` array itself when the merge changes nothing. */
  blocks: NoteBlock[];
  /** Blocks both sides edited differently; the remote version was added below the local one. */
  conflicts: number;
};

export function mergeNoteBlocks(
  base: NoteBlock[],
  local: NoteBlock[],
  remote: NoteBlock[],
  createId: () => string = () => crypto.randomUUID()
): NoteBlocksMerge {
  if (noteBlocksEqual(base, remote)) {
    return { blocks: local, conflicts: 0 };
  }

  const baseById = indexById(base);
  const localById = indexById(local);
  const remoteById = indexById(remote);
  const merged: NoteBlock[] = [];
  let conflicts = 0;

  // The local order is the spine, so what the user is looking at does not jump around.
  for (const localBlock of local) {
    const baseBlock = baseById.get(localBlock.id);
    const remoteBlock = remoteById.get(localBlock.id);
    const localSignature = noteBlockSignature(localBlock);

    if (!baseBlock) {
      // Added locally. If the other side added a block with the same id, keep both.
      merged.push(localBlock);
      if (remoteBlock && noteBlockSignature(remoteBlock) !== localSignature) {
        merged.push({ ...remoteBlock, id: createId() });
        conflicts += 1;
      }
      continue;
    }

    const baseSignature = noteBlockSignature(baseBlock);
    const localChanged = localSignature !== baseSignature;

    if (!remoteBlock) {
      // Deleted on disk. An untouched block goes; one the user edited stays.
      if (localChanged) {
        merged.push(localBlock);
      }
      continue;
    }

    const remoteSignature = noteBlockSignature(remoteBlock);
    if (remoteSignature === baseSignature || remoteSignature === localSignature) {
      merged.push(localBlock);
    } else if (!localChanged) {
      merged.push(remoteBlock);
    } else {
      merged.push(localBlock);
      merged.push({ ...remoteBlock, id: createId() });
      conflicts += 1;
    }
  }

  // Blocks that exist on disk but not locally: new ones, and ones deleted locally that the
  // other side edited in the meantime. Each goes after its nearest surviving predecessor.
  const mergedIds = new Set(merged.map((block) => block.id));
  let anchorId: string | null = null;
  let leadingInsertions = 0;
  for (const remoteBlock of remote) {
    if (localById.has(remoteBlock.id)) {
      if (mergedIds.has(remoteBlock.id)) {
        anchorId = remoteBlock.id;
      }
      continue;
    }

    const baseBlock = baseById.get(remoteBlock.id);
    if (baseBlock && noteBlockSignature(baseBlock) === noteBlockSignature(remoteBlock)) {
      continue;
    }
    if (mergedIds.has(remoteBlock.id)) {
      continue;
    }

    let insertAt: number;
    if (anchorId === null) {
      insertAt = leadingInsertions;
      leadingInsertions += 1;
    } else {
      const anchor = anchorId;
      insertAt = merged.findIndex((block) => block.id === anchor) + 1;
    }
    merged.splice(insertAt, 0, remoteBlock);
    mergedIds.add(remoteBlock.id);
    anchorId = remoteBlock.id;
  }

  const unchanged =
    merged.length === local.length && merged.every((block, index) => block === local[index]);
  return { blocks: unchanged ? local : merged, conflicts };
}

export type NoteDocumentMerge = {
  title: string;
  blocks: NoteBlock[];
  conflicts: number;
};

export function mergeNoteDocuments(
  base: NoteDocument,
  local: NoteDocument,
  remote: NoteDocument,
  createId?: () => string
): NoteDocumentMerge {
  const { blocks, conflicts } = mergeNoteBlocks(base.blocks, local.blocks, remote.blocks, createId);
  const title =
    remote.title !== base.title && local.title === base.title ? remote.title : local.title;
  return { title, blocks, conflicts };
}
