import type { Note } from './types';

/**
 * Outcome of one save request. Destructive callers (permanent deletion)
 * decide from `noteDataPersisted` alone: Markdown files are the board's
 * truth, while a metadata-only failure can be retried by the next save.
 */
export interface SaveResult {
  noteDataPersisted: boolean;
  metadataPersisted: boolean;
  error?: string;
}

/**
 * A persistence request for the Markdown-first note store.
 * `authorizedDeletionIds` carries the exact note ids a deliberate
 * permanent-deletion operation (confirmed Empty Trash, retention purge)
 * has authorized; merges union these sets, so an id is only ever
 * authorized by the operation that explicitly named it — never by
 * coincidence of coalescing with an unrelated save.
 */
export type SaveRequest =
  | { kind: 'full'; authorizedDeletionIds?: string[] }
  | { kind: 'metadata' }
  | {
      kind: 'delta';
      upserts: Note[];
      deletedIds: string[];
      authorizedDeletionIds?: string[];
    };

function unionAuthorized(...requests: SaveRequest[]): string[] {
  const ids = new Set<string>();
  for (const request of requests) {
    if (request.kind === 'full' || request.kind === 'delta') {
      for (const id of request.authorizedDeletionIds ?? []) ids.add(id);
    }
  }
  return [...ids];
}

/** Merge pending work without losing ordering or last-write-wins semantics. */
export function mergeSaveRequests(current: SaveRequest | null, incoming: SaveRequest): SaveRequest {
  if (!current) return incoming;
  if (current.kind === 'full' || incoming.kind === 'full') {
    return { kind: 'full', authorizedDeletionIds: unionAuthorized(current, incoming) };
  }
  if (current.kind === 'metadata' && incoming.kind === 'metadata') return { kind: 'metadata' };

  const upserts = new Map<string, Note>();
  const deleted = new Set<string>();
  const apply = (request: SaveRequest): void => {
    if (request.kind !== 'delta') return;
    for (const note of request.upserts) {
      deleted.delete(note.id);
      upserts.set(note.id, note);
    }
    for (const id of request.deletedIds) {
      upserts.delete(id);
      deleted.add(id);
    }
  };
  apply(current);
  apply(incoming);
  // Authorization follows the explicit id sets, minus ids later cancelled
  // by an upsert in the same merged request.
  const authorized = unionAuthorized(current, incoming).filter((id) => deleted.has(id));
  return {
    kind: 'delta',
    upserts: [...upserts.values()],
    deletedIds: [...deleted],
    authorizedDeletionIds: authorized,
  };
}
