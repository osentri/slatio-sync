// Every rejection the format library reports. Callers branch on `code`, never on message text.
export type FormatErrorCode =
  | 'bad-encoding' // base64url, base32, UTF-8 or JSON is malformed
  | 'bad-document' // missing, extra or wrongly typed fields; id and type disagree
  | 'bad-record' // decrypted plaintext breaks the record rules
  | 'auth-failed' // AES-GCM tag or AAD check failed
  | 'hmac-mismatch' // chunk content does not match its id
  | 'bad-signature' // header or checkpoint signature does not verify
  | 'rollback' // a lower generation than one already accepted
  | 'fork' // same generation, different content
  | 'implausible' // generation jumps more than MAX_G_JUMP above what is known
  | 'unknown-key' // key id not in the header
  | 'retired-key' // key id retired, or retiring and not in the checkpoint
  | 'integrity' // checkpoint coverage, count or part failure (section 8.1)
  | 'unsupported'; // format version, chunking id or algorithm this library does not support

export class FormatError extends Error {
  constructor(
    readonly code: FormatErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'FormatError';
  }
}

export function fail(code: FormatErrorCode, message: string): never {
  throw new FormatError(code, message);
}
