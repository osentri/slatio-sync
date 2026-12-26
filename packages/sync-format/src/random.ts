// Random bytes from the platform CSPRNG. Tests may replace the source to produce fixed vectors;
// this module is not exported from the package entry point.
type Source = (n: number) => Uint8Array;

const platform: Source = (n) => crypto.getRandomValues(new Uint8Array(n));
let source: Source = platform;

export function randomBytes(n: number): Uint8Array {
  const out = source(n);
  if (out.length !== n) throw new Error(`random source returned ${out.length} bytes, wanted ${n}`);
  return out;
}

/** Test hook: install a deterministic source, or pass null to restore the platform CSPRNG. */
export function setRandomSourceForTests(fn: Source | null): void {
  source = fn ?? platform;
}
