import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  getNoteRevision,
  getNoteSnapshot,
  getOrCreateNoteForBook,
  openStandaloneNote,
  saveNote
} from "../api";
import { debugLocalAction, runDebugProcess, startDebugProcess } from "../debugLog";
import {
  getNoteBlocksUpdateProfile,
  type NoteBlocksUpdateProfile
} from "../noteEditorPerformance";
import {
  NOTE_SAVE_DEBOUNCE_MS,
  deriveNoteNavigationItems,
  normalizeNoteDocument,
  noteToPlainText
} from "../notes";
import { mergeNoteBlocks, mergeNoteDocuments, noteContentEqual } from "../noteSync";
import type { NoteBlock, NoteDocument } from "../types";

/** How often the open note's file is checked for edits made outside the app. */
const NOTE_DISK_SYNC_INTERVAL_MS = 1500;

/** The last state the editor and the note file agreed on. */
type SyncedNoteState = {
  revision: string | null;
  note: NoteDocument;
};

/**
 * An outside edit that was merged into the controller's note but that the editor has not
 * rendered yet. Blocks the editor sends in the meantime predate the merge and are merged again.
 */
type PendingExternalMerge = {
  base: NoteDocument;
  remote: NoteDocument;
  mergedBlocks: NoteBlock[];
};

export type NoteTarget =
  | {
      kind: "document";
      documentId: string;
    }
  | {
      kind: "standalone";
      noteId: string;
    }
  | null;

type UseNotesControllerArgs = {
  target: NoteTarget;
  onStandaloneNoteChange?: () => unknown;
  setStatusMessage: (message: string) => void;
};

type PendingBlocksCommitProfile = NoteBlocksUpdateProfile & {
  controllerReceivedAt: number;
  updaterElapsedMs: number;
};

export function useNotesController({
  target,
  onStandaloneNoteChange,
  setStatusMessage
}: UseNotesControllerArgs) {
  const [note, setNote] = useState<NoteDocument | null>(null);
  const [loading, setLoading] = useState(false);

  const noteRef = useRef<NoteDocument | null>(null);
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const saveInFlightRef = useRef(false);
  const lastSaveErrorRef = useRef<unknown>(null);
  const pendingFlushRef = useRef(false);
  const localRevisionRef = useRef(0);
  const activeTargetKeyRef = useRef<string | null>(null);
  const pendingBlocksCommitProfilesRef = useRef<PendingBlocksCommitProfile[]>([]);
  const syncedRef = useRef<SyncedNoteState | null>(null);
  const pendingExternalMergeRef = useRef<PendingExternalMerge | null>(null);
  const diskSyncInFlightRef = useRef(false);
  const composingRef = useRef(false);
  const scheduleSaveRef = useRef<() => void>(() => undefined);

  const targetKey = useMemo(() => {
    if (!target) {
      return null;
    }
    return target.kind === "document"
      ? `document:${target.documentId}`
      : `standalone:${target.noteId}`;
  }, [
    target?.kind,
    target?.kind === "document" ? target.documentId : null,
    target?.kind === "standalone" ? target.noteId : null
  ]);

  const clearScheduledSave = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  /**
   * Folds the note as it is on disk into the open note. Blocks only the outside writer changed
   * are taken, blocks only the user changed are kept, and a block both changed keeps the
   * user's version with the other one added below it.
   */
  const applyRemoteNote = useCallback(
    (remoteNote: NoteDocument, revision: string, reason: string) => {
      const local = noteRef.current;
      if (!local || local.id !== remoteNote.id) {
        return;
      }

      const remote = normalizeNoteDocument(remoteNote);
      const base = syncedRef.current?.note ?? local;
      const merged = mergeNoteDocuments(base, local, remote);
      const pending = pendingExternalMergeRef.current;
      syncedRef.current = { revision, note: remote };

      const blocksChanged = merged.blocks !== local.blocks;
      const titleChanged = merged.title !== local.title;
      if (blocksChanged) {
        pendingExternalMergeRef.current = {
          base: pending?.base ?? base,
          remote,
          mergedBlocks: merged.blocks
        };
      } else if (pending) {
        pending.remote = remote;
      }

      const nextNote: NoteDocument =
        blocksChanged || titleChanged
          ? {
              ...local,
              updatedAt: remote.updatedAt,
              title: merged.title,
              blocks: merged.blocks
            }
          : local;
      if (nextNote !== local) {
        localRevisionRef.current += 1;
        noteRef.current = nextNote;
        setNote(nextNote);
      }

      const dirty = !noteContentEqual(nextNote, remote);
      dirtyRef.current = dirty;
      if (dirty) {
        scheduleSaveRef.current();
      } else if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }

      debugLocalAction("notes.sync.external-change-merged", {
        noteId: local.id,
        reason,
        blocksChanged,
        titleChanged,
        conflicts: merged.conflicts,
        localBlockCount: local.blocks.length,
        remoteBlockCount: remote.blocks.length,
        mergedBlockCount: merged.blocks.length,
        dirtyAfterMerge: dirty
      });
      if (merged.conflicts > 0) {
        setStatusMessage(
          merged.conflicts === 1
            ? "A block you edited was also changed outside Readr. Both versions were kept."
            : `${merged.conflicts} blocks you edited were also changed outside Readr. Both versions were kept.`
        );
      }
    },
    [setStatusMessage]
  );

  const persistNote = useCallback(
    async (targetNote: NoteDocument, reason: string) => {
      const process = startDebugProcess("notes.save", {
        noteId: targetNote.id,
        reason
      });

      saveInFlightRef.current = true;
      const revisionAtStart = localRevisionRef.current;
      try {
        lastSaveErrorRef.current = null;
        const outcome = await saveNote(targetNote, syncedRef.current?.revision ?? null);
        if (outcome.status === "conflict") {
          // The file was rewritten outside the app since the last sync. Nothing was saved:
          // merge first, then the merged note is saved against the new revision.
          applyRemoteNote(outcome.note, outcome.revision, `save-conflict:${reason}`);
          process.finish();
          return;
        }
        const savedNote = normalizeNoteDocument(outcome.note);
        if (noteRef.current?.id === savedNote.id) {
          syncedRef.current = {
            revision: outcome.revision,
            note: { ...savedNote, blocks: targetNote.blocks }
          };
        }
        if (
          noteRef.current?.id === savedNote.id &&
          localRevisionRef.current === revisionAtStart
        ) {
          const reconciledNote = {
            ...savedNote,
            blocks: targetNote.blocks
          };
          noteRef.current = reconciledNote;
          setNote(reconciledNote);
          dirtyRef.current = false;
        }
        if (savedNote.bookId === null) {
          void Promise.resolve(onStandaloneNoteChange?.()).catch(() => undefined);
        }
        process.finish();
      } catch (error) {
        lastSaveErrorRef.current = error;
        process.fail(error);
        setStatusMessage(error instanceof Error ? error.message : "Unable to save note.");
      } finally {
        saveInFlightRef.current = false;
        if (pendingFlushRef.current && noteRef.current && dirtyRef.current) {
          pendingFlushRef.current = false;
          void persistNote(noteRef.current, "rescheduled");
        }
      }
    },
    [applyRemoteNote, setStatusMessage]
  );

  const flushNow = useCallback(
    async (reason: string) => {
      clearScheduledSave();

      if (!noteRef.current || !dirtyRef.current) {
        return;
      }

      if (saveInFlightRef.current) {
        pendingFlushRef.current = true;
        return;
      }

      await persistNote(noteRef.current, reason);
    },
    [clearScheduledSave, persistNote]
  );

  const flushForRestart = useCallback(
    async (reason: string) => {
      clearScheduledSave();
      while (saveInFlightRef.current) {
        await new Promise((resolve) => window.setTimeout(resolve, 20));
      }

      while (noteRef.current && dirtyRef.current) {
        await persistNote(noteRef.current, reason);
        while (saveInFlightRef.current) {
          await new Promise((resolve) => window.setTimeout(resolve, 20));
        }
        if (lastSaveErrorRef.current) {
          throw lastSaveErrorRef.current;
        }
      }
    },
    [clearScheduledSave, persistNote]
  );

  const scheduleSave = useCallback(() => {
    clearScheduledSave();
    saveTimerRef.current = window.setTimeout(() => {
      void flushNow("debounced");
    }, NOTE_SAVE_DEBOUNCE_MS);
  }, [clearScheduledSave, flushNow]);

  useEffect(() => {
    scheduleSaveRef.current = scheduleSave;
  }, [scheduleSave]);

  /** Checks whether the open note's file changed on disk and merges it in if so. */
  const syncFromDisk = useCallback(
    async (reason: string) => {
      const current = noteRef.current;
      if (
        !current ||
        diskSyncInFlightRef.current ||
        saveInFlightRef.current ||
        composingRef.current
      ) {
        return;
      }

      diskSyncInFlightRef.current = true;
      try {
        const revision = await getNoteRevision(current.id);
        const stillCurrent = () =>
          noteRef.current?.id === current.id && !saveInFlightRef.current && !composingRef.current;
        if (revision !== null && revision !== syncedRef.current?.revision && stillCurrent()) {
          const snapshot = await getNoteSnapshot(current.id);
          if (stillCurrent()) {
            applyRemoteNote(snapshot.note, snapshot.revision, reason);
          }
        }
        // A save that was refused or failed leaves the note dirty with nothing scheduled.
        if (
          noteRef.current?.id === current.id &&
          dirtyRef.current &&
          saveTimerRef.current === null &&
          !saveInFlightRef.current
        ) {
          scheduleSaveRef.current();
        }
      } catch {
        // The file can be half-written while something else is saving it; the next check
        // reads it again.
      } finally {
        diskSyncInFlightRef.current = false;
      }
    },
    [applyRemoteNote]
  );

  const replaceNote = useCallback((nextNote: NoteDocument) => {
    const normalized = normalizeNoteDocument(nextNote);
    localRevisionRef.current = 0;
    noteRef.current = normalized;
    setNote(normalized);
  }, []);

  useEffect(() => {
    noteRef.current = note;
    // This runs after the editor's own effects for the same render, so once the merged blocks
    // are the committed note the editor has applied them.
    const pending = pendingExternalMergeRef.current;
    if (pending && note?.blocks === pending.mergedBlocks && !composingRef.current) {
      pendingExternalMergeRef.current = null;
    }
  }, [note]);

  useEffect(() => {
    if (!note || pendingBlocksCommitProfilesRef.current.length === 0) {
      return;
    }

    const pendingProfile = pendingBlocksCommitProfilesRef.current.shift();
    if (!pendingProfile) {
      return;
    }

    debugLocalAction("notes.performance.blocks-propagation-committed", {
      noteId: note.id,
      updateId: pendingProfile.id,
      source: pendingProfile.source,
      blockCount: pendingProfile.blockCount,
      editorToControllerMs: Math.round(
        pendingProfile.controllerReceivedAt - pendingProfile.startedAt
      ),
      controllerToCommittedNoteMs: Math.round(
        performance.now() - pendingProfile.controllerReceivedAt
      ),
      totalElapsedMs: Math.round(performance.now() - pendingProfile.startedAt),
      updaterElapsedMs: Math.round(pendingProfile.updaterElapsedMs)
    });
  }, [note?.blocks, note?.id]);

  useEffect(() => {
    const previousTargetKey = activeTargetKeyRef.current;
    const targetChanged = previousTargetKey !== targetKey;

    const previousNote = noteRef.current;
    if (targetChanged && previousNote && dirtyRef.current) {
      void persistNote(previousNote, "document-switch");
    }

    clearScheduledSave();
    dirtyRef.current = false;
    pendingFlushRef.current = false;
    pendingBlocksCommitProfilesRef.current = [];
    localRevisionRef.current = 0;
    activeTargetKeyRef.current = targetKey;
    syncedRef.current = null;
    pendingExternalMergeRef.current = null;

    if (!target) {
      noteRef.current = null;
      setNote(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    if (targetChanged) {
      setNote(null);
    }
    void runDebugProcess(
      "notes.load",
      target.kind === "document"
        ? {
            documentId: target.documentId,
            target: "document"
          }
        : {
            noteId: target.noteId,
            target: "standalone"
          },
      async () => {
        let loadedNote = normalizeNoteDocument(
          target.kind === "document"
            ? await getOrCreateNoteForBook(target.documentId)
            : await openStandaloneNote(target.noteId)
        );
        // Re-read the file together with its revision, so later saves and disk checks know
        // exactly which version the editor started from.
        let revision: string | null = null;
        try {
          const snapshot = await getNoteSnapshot(loadedNote.id);
          loadedNote = normalizeNoteDocument(snapshot.note);
          revision = snapshot.revision;
        } catch {
          // Without a revision the first save is treated as a conflict and merged.
        }
        if (cancelled) {
          return;
        }
        syncedRef.current = { revision, note: loadedNote };
        replaceNote(loadedNote);
        dirtyRef.current = false;
        setLoading(false);
        if (target.kind === "standalone") {
          void Promise.resolve(onStandaloneNoteChange?.()).catch(() => undefined);
        }
      }
    ).catch((error) => {
      if (!cancelled) {
        setLoading(false);
        setStatusMessage(error instanceof Error ? error.message : "Unable to load note.");
      }
    });

    return () => {
      cancelled = true;
    };
  }, [
    clearScheduledSave,
    onStandaloneNoteChange,
    persistNote,
    replaceNote,
    setStatusMessage,
    targetKey
  ]);

  useEffect(() => {
    function flushOnVisibilityChange() {
      if (window.document.visibilityState === "hidden") {
        void flushNow("document-hidden");
      }
    }

    function flushOnWindowBlur() {
      void flushNow("window-blur");
    }

    function flushOnBeforeUnload() {
      void flushNow("before-unload");
    }

    function syncOnWindowFocus() {
      void syncFromDisk("window-focus");
    }

    function trackCompositionStart() {
      composingRef.current = true;
    }

    function trackCompositionEnd() {
      composingRef.current = false;
    }

    const diskSyncTimer = window.setInterval(() => {
      void syncFromDisk("poll");
    }, NOTE_DISK_SYNC_INTERVAL_MS);

    window.document.addEventListener("visibilitychange", flushOnVisibilityChange);
    window.addEventListener("blur", flushOnWindowBlur);
    window.addEventListener("beforeunload", flushOnBeforeUnload);
    window.addEventListener("focus", syncOnWindowFocus);
    window.addEventListener("compositionstart", trackCompositionStart, true);
    window.addEventListener("compositionend", trackCompositionEnd, true);

    return () => {
      window.document.removeEventListener("visibilitychange", flushOnVisibilityChange);
      window.removeEventListener("blur", flushOnWindowBlur);
      window.removeEventListener("beforeunload", flushOnBeforeUnload);
      window.removeEventListener("focus", syncOnWindowFocus);
      window.removeEventListener("compositionstart", trackCompositionStart, true);
      window.removeEventListener("compositionend", trackCompositionEnd, true);
      window.clearInterval(diskSyncTimer);
      clearScheduledSave();
    };
  }, [clearScheduledSave, flushNow, syncFromDisk]);

  const updateTitle = useCallback(
    (title: string) => {
      setNote((current) => {
        if (!current) {
          return current;
        }
        const nextNote = {
          ...current,
          title
        };
        localRevisionRef.current += 1;
        noteRef.current = nextNote;
        dirtyRef.current = true;
        scheduleSave();
        return nextNote;
      });
    },
    [scheduleSave]
  );

  const updateBlocks = useCallback(
    (editorBlocks: NoteBlock[]) => {
      // Blocks sent before the editor rendered an outside edit do not contain it yet.
      let blocks = editorBlocks;
      const pendingMerge = pendingExternalMergeRef.current;
      if (pendingMerge && editorBlocks !== pendingMerge.mergedBlocks) {
        blocks = mergeNoteBlocks(
          pendingMerge.base.blocks,
          editorBlocks,
          pendingMerge.remote.blocks
        ).blocks;
        pendingMerge.mergedBlocks = blocks;
      }
      const updateProfile = getNoteBlocksUpdateProfile(editorBlocks);
      const controllerReceivedAt = performance.now();
      if (updateProfile) {
        debugLocalAction("notes.performance.blocks-propagation-received", {
          noteId: updateProfile.noteId,
          updateId: updateProfile.id,
          source: updateProfile.source,
          blockCount: updateProfile.blockCount,
          editorToControllerMs: Math.round(controllerReceivedAt - updateProfile.startedAt)
        });
      }

      setNote((current) => {
        if (!current) {
          return current;
        }
        const updaterStartedAt = performance.now();
        const nextNote = {
          ...current,
          blocks
        };
        localRevisionRef.current += 1;
        noteRef.current = nextNote;
        dirtyRef.current = true;
        scheduleSave();
        if (updateProfile) {
          const updaterElapsedMs = performance.now() - updaterStartedAt;
          pendingBlocksCommitProfilesRef.current.push({
            ...updateProfile,
            controllerReceivedAt,
            updaterElapsedMs
          });
          debugLocalAction("notes.performance.blocks-propagation-updated", {
            noteId: current.id,
            updateId: updateProfile.id,
            source: updateProfile.source,
            blockCount: updateProfile.blockCount,
            editorToControllerMs: Math.round(
              controllerReceivedAt - updateProfile.startedAt
            ),
            updaterElapsedMs: Math.round(updaterElapsedMs)
          });
        }
        return nextNote;
      });
    },
    [scheduleSave]
  );

  const copyAllText = useCallback(async () => {
    if (!noteRef.current || !navigator.clipboard?.writeText) {
      return;
    }

    await navigator.clipboard.writeText(noteToPlainText(noteRef.current));
    setStatusMessage("Copied the note text.");
  }, [setStatusMessage]);

  const navigationItems = useMemo(
    () => (note ? deriveNoteNavigationItems(note.blocks) : []),
    [note]
  );

  return {
    note,
    loading,
    navigationItems,
    updateTitle,
    updateBlocks,
    flushNow,
    flushForRestart,
    copyAllText
  };
}
