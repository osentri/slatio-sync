// Routing of documents read from the database (docs/FORMAT.md section 5).
import { type Doc } from './envelope.js';
import { fail } from './errors.js';
import { CHECKPOINT_ID, HEADER_ID } from './signed.js';

const KNOWN_TYPES = new Set(['h', 'cp', 'f', 'c', 'kw', 'cpp']);

export type DocKind = 'header' | 'checkpoint' | 'file' | 'chunk' | 'keywrap' | 'part' | 'skip';

const KNOWN: Record<string, { kind: DocKind; t: string }> = {
  'f:': { kind: 'file', t: 'f' },
  'c:': { kind: 'chunk', t: 'c' },
  'kw:': { kind: 'keywrap', t: 'kw' },
  'cpp:': { kind: 'part', t: 'cpp' },
};

/**
 * Decides how to treat a document. "skip" means: keep it untouched, never delete it, and never
 * count it as a deletion (reserved prefixes sm:, st:, sn:, unknown types, or a known type with a newer `v`; never the header or the checkpoint).
 * A known prefix with the wrong `t` is an error.
 */
export function docKind(doc: Doc): DocKind {
  const id = doc._id;
  if (typeof id !== 'string') return fail('bad-document', 'missing _id');
  if (id.startsWith('_design/') || id.startsWith('_local/')) return 'skip';
  // Reserved status-channel ids are skipped whatever their t (STATUS-CHANNEL.md sections 2 and 4).
  if (/^(sm|st|sn):/.test(id)) return 'skip';
  if (id === HEADER_ID) return expect(doc, 'h', 'header');
  if (id === CHECKPOINT_ID) return expect(doc, 'cp', 'checkpoint');
  for (const [prefix, { kind, t }] of Object.entries(KNOWN)) {
    if (id.startsWith(prefix)) return expect(doc, t, kind);
  }
  // A known type under a foreign id is an error, not something to skip.
  if (typeof doc.t === 'string' && KNOWN_TYPES.has(doc.t)) return fail('bad-document', `${id} has type ${doc.t} but not its id prefix`);
  return 'skip';
}

function expect(doc: Doc, t: string, kind: DocKind): DocKind {
  if (doc.t !== t) return fail('bad-document', `${String(doc._id)} must have t=${t}`);
  // A newer record version is kept and skipped. A newer header version is handled by verifyHeader,
  // which refuses the whole vault.
  // A checkpoint with an unknown `v` is never skipped: verifyCheckpoint rejects it as an integrity alarm.
  if (kind !== 'header' && kind !== 'checkpoint' && typeof doc.v === 'number' && doc.v > 1) return 'skip';
  return kind;
}
