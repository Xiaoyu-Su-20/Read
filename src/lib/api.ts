import { invoke } from "@tauri-apps/api/core";
import { debugAction, runDebugProcess } from "./debugLog";

import type {
  DocumentDeleteState,
  DocumentPayload,
  DocumentRecord,
  RenderedPagePayload,
  DocumentState,
  NoteDocument,
  NoteDeleteState,
  NoteIndexEntry,
  FolderRecord,
  FolderTreeNode,
  NativeTextPagePayload,
  EffectivePageGeometry,
  PdfOutlineItem,
  StandaloneNoteSearchHit
} from "./types";

function invokeLogged<T>(command: string, args?: Record<string, unknown>) {
  return runDebugProcess(`tauri.invoke.${command}`, args ?? {}, () =>
    invoke<T>(command, args)
  );
}

export function listLibrary() {
  debugAction("frontend.before-list-library", {
    epochMs: Date.now(),
    navigationMs: performance.now()
  });

  const startedAt = performance.now();

  return invokeLogged<FolderTreeNode>("list_library")
    .then((library) => {
      debugAction("frontend.after-list-library", {
        durationMs: performance.now() - startedAt,
        epochMs: Date.now()
      });
      return library;
    })
    .catch((error) => {
      debugAction("frontend.list-library-error", {
        durationMs: performance.now() - startedAt,
        epochMs: Date.now(),
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    });
}

export function rescanLibrary() {
  return invokeLogged<FolderTreeNode>("rescan_library");
}

export function getLibraryRoot() {
  return invokeLogged<string>("get_library_root");
}

export function setLibraryRoot(newRoot: string, moveExisting: boolean) {
  return invokeLogged<string>("set_library_root", {
    newRoot,
    moveExisting
  });
}

export function loadAppSettings() {
  return invokeLogged<string | null>("load_app_settings");
}

export function saveAppSettings(rawSettings: string) {
  return invokeLogged<void>("save_app_settings", {
    rawSettings
  });
}

export function createFolder(name: string, parentFolderId?: string) {
  return invokeLogged<FolderRecord>("create_folder", {
    name,
    parentFolderId
  });
}

export function importPdf(sourcePath: string, destinationFolderId?: string) {
  return invokeLogged<DocumentRecord>("import_pdf", {
    sourcePath,
    destinationFolderId
  });
}

export function moveDocument(documentId: string, destinationFolderId: string) {
  return invokeLogged<DocumentRecord>("move_document", {
    documentId,
    destinationFolderId
  });
}

export function reorderCollections(collectionIds: string[]) {
  return invokeLogged<FolderTreeNode>("reorder_collections", {
    collectionIds
  });
}

export function reorderCollectionDocuments(collectionId: string, documentIds: string[]) {
  return invokeLogged<FolderTreeNode>("reorder_collection_documents", {
    collectionId,
    documentIds
  });
}

export function renameDocument(documentId: string, newName: string) {
  return invokeLogged<DocumentRecord>("rename_document", {
    documentId,
    newName
  });
}

export function deleteDocument(documentId: string) {
  return invokeLogged<DocumentRecord>("delete_document", {
    documentId
  });
}

export function getDocumentDeleteState(documentId: string) {
  return invokeLogged<DocumentDeleteState>("get_document_delete_state", {
    documentId
  });
}

export function renameFolder(folderId: string, newName: string) {
  return invokeLogged<FolderRecord>("rename_folder", {
    folderId,
    newName
  });
}

export function deleteFolder(folderId: string) {
  return invokeLogged<FolderRecord>("delete_folder", {
    folderId
  });
}

export function removeFromLibrary(documentId: string, destinationDirectory: string) {
  return invokeLogged<DocumentRecord>("remove_from_library", {
    documentId,
    destinationDirectory
  });
}

export function openDocument(documentId: string, options?: { openSessionId?: string }) {
  return invokeLogged<DocumentPayload>("open_document", {
    documentId,
    openSessionId: options?.openSessionId ?? null
  });
}

export function readDocumentBytes(documentId: string) {
  return invokeLogged<number[]>("read_document_bytes", {
    documentId
  });
}

export function renderPdfPage(
  documentId: string,
  pageNumber: number,
  zoom: number,
  options?: {
    openSessionId?: string;
    requestId?: string;
    requestSequence?: number;
    expectedNormalizationToken?: string | null;
    expectedRenderVariant?: RenderedPagePayload["renderVariant"];
    rotation?: number;
    bypassInFlightJoin?: boolean;
  }
) {
  return invokeLogged<ArrayBuffer | Uint8Array | number[]>("render_pdf_page", {
    documentId,
    pageNumber,
    zoom,
    openSessionId: options?.openSessionId ?? null,
    requestId: options?.requestId ?? null,
    requestSequence: options?.requestSequence ?? null,
    expectedNormalizationToken: options?.expectedNormalizationToken ?? null,
    expectedRenderVariant: options?.expectedRenderVariant ?? null,
    rotation: options?.rotation ?? null,
    bypassInFlightJoin: options?.bypassInFlightJoin ?? false
  }).then(decodeRenderedPageResponse);
}

// `render_pdf_page` answers on Tauri's raw IPC channel so the image is not expanded
// into a JSON number array: `[u32 LE header length][JSON metadata][image bytes]`.
// The encoder lives in `encode_rendered_page_response` (src-tauri/src/lib.rs).
export function decodeRenderedPageResponse(
  response: ArrayBuffer | Uint8Array | number[]
): RenderedPagePayload {
  const bytes =
    response instanceof ArrayBuffer
      ? new Uint8Array(response)
      : response instanceof Uint8Array
        ? response
        : Uint8Array.from(response);
  if (bytes.byteLength < 4) {
    throw new Error("Rendered page response is truncated.");
  }
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    0,
    true
  );
  const imageStart = 4 + headerLength;
  if (imageStart > bytes.byteLength) {
    throw new Error("Rendered page response has an invalid header length.");
  }
  const metadata = JSON.parse(
    new TextDecoder().decode(bytes.subarray(4, imageStart))
  ) as Omit<RenderedPagePayload, "imageBytes">;
  return { ...metadata, imageBytes: bytes.subarray(imageStart) };
}

export function cancelPdfPageRender(requestId: string) {
  return invokeLogged<void>("cancel_pdf_page_render", { requestId });
}

export function warmPdfDisplayLists(
  documentId: string,
  pageNumbers: number[],
  options?: { openSessionId?: string }
) {
  return invokeLogged<void>("warm_pdf_display_lists", {
    documentId,
    pageNumbers,
    openSessionId: options?.openSessionId ?? null
  });
}

export function getPdfNativeTextPage(
  documentId: string,
  pageNumber: number,
  options?: { openSessionId?: string }
) {
  return invokeLogged<NativeTextPagePayload>("get_pdf_native_text_page", {
    documentId,
    pageNumber,
    openSessionId: options?.openSessionId ?? null
  });
}

export function getPdfPageGeometries(documentId: string, options?: { openSessionId?: string }) {
  return invokeLogged<EffectivePageGeometry[]>("get_pdf_page_geometries", {
    documentId,
    openSessionId: options?.openSessionId ?? null
  });
}

export function getPdfNativeOutline(documentId: string, options?: { openSessionId?: string }) {
  return invokeLogged<PdfOutlineItem[]>("get_pdf_native_outline", {
    documentId,
    openSessionId: options?.openSessionId ?? null
  });
}

export function activateDocumentStateWriter(
  documentId: string,
  openSessionId: string,
  writerGeneration: number
) {
  return invokeLogged<void>("activate_document_state_writer", {
    documentId,
    openSessionId,
    writerGeneration
  });
}

export function saveDocumentState(
  documentId: string,
  readerState: DocumentState,
  options: { openSessionId: string; writerGeneration: number }
) {
  return invokeLogged<void>("save_document_state", {
    documentId,
    readerState,
    openSessionId: options.openSessionId,
    writerGeneration: options.writerGeneration
  });
}

export function getOrCreateNoteForBook(documentId: string) {
  return invokeLogged<NoteDocument>("get_or_create_note_for_book", {
    documentId
  });
}

export function listStandaloneNotes() {
  return invokeLogged<NoteIndexEntry[]>("list_standalone_notes");
}

export function createStandaloneNote() {
  return invokeLogged<NoteDocument>("create_standalone_note");
}

export function openStandaloneNote(noteId: string) {
  return invokeLogged<NoteDocument>("open_standalone_note", {
    noteId
  });
}

export function renameStandaloneNote(noteId: string, title: string) {
  return invokeLogged<NoteDocument>("rename_standalone_note", {
    noteId,
    title
  });
}

export function deleteStandaloneNote(noteId: string) {
  return invokeLogged<NoteDocument>("delete_standalone_note", {
    noteId
  });
}

export function getStandaloneNoteDeleteState(noteId: string) {
  return invokeLogged<NoteDeleteState>("get_standalone_note_delete_state", {
    noteId
  });
}

export function searchStandaloneNotes(query: string) {
  return invokeLogged<StandaloneNoteSearchHit[]>("search_standalone_notes", {
    query
  });
}

export type NoteSnapshot = {
  note: NoteDocument;
  revision: string;
};

export type NoteSaveOutcome = {
  /** "conflict": the file changed on disk since `baseRevision`; nothing was written. */
  status: "saved" | "conflict";
  note: NoteDocument;
  revision: string;
};

/**
 * Saves the note only if the file on disk is still at `baseRevision`; otherwise returns the
 * file as it is now so the caller can merge.
 */
export function saveNote(note: NoteDocument, baseRevision: string | null) {
  return invokeLogged<NoteSaveOutcome>("save_note", {
    note,
    baseRevision
  });
}

/** Cheap change check, polled while a note is open; not logged. */
export function getNoteRevision(noteId: string) {
  return invoke<string | null>("get_note_revision", { noteId });
}

export function getNoteSnapshot(noteId: string) {
  return invokeLogged<NoteSnapshot>("get_note_snapshot", {
    noteId
  });
}

export function logNoteDebugEvent(event: string, fields: Record<string, unknown>) {
  return invoke<void>("log_note_debug_event", {
    event,
    fields
  }).catch(() => undefined);
}

export function listRecentDocuments() {
  return invokeLogged<DocumentRecord[]>("list_recent_documents");
}

export function openLibraryFolder() {
  return invokeLogged<void>("open_library_folder");
}

export function showDocumentInExplorer(documentId: string) {
  return invokeLogged<void>("show_document_in_explorer", {
    documentId
  });
}

export function showFolderInExplorer(folderId?: string) {
  return invokeLogged<void>("show_folder_in_explorer", {
    folderId
  });
}
