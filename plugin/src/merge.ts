export type MergeResult = { status: 'merged'; text: string } | { status: 'conflict' };

interface Hunk { start: number; end: number; lines: string[] }

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function diff(base: string[], changed: string[]): Hunk[] | null {
  const rows = base.length + 1;
  const cols = changed.length + 1;
  if (rows * cols > 4_000_000) return null;
  const lengths = Array.from({ length: rows }, () => new Uint32Array(cols));
  for (let i = base.length - 1; i >= 0; i--) {
    for (let j = changed.length - 1; j >= 0; j--) {
      lengths[i]![j] = base[i] === changed[j]
        ? lengths[i + 1]![j + 1]! + 1
        : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }

  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let current: Hunk | undefined;
  const close = () => { if (current) hunks.push(current); current = undefined; };
  while (i < base.length || j < changed.length) {
    if (i < base.length && j < changed.length && base[i] === changed[j]) {
      close(); i++; j++;
    } else if (j < changed.length && (i === base.length || lengths[i]![j + 1]! > lengths[i + 1]![j]!)) {
      current ??= { start: i, end: i, lines: [] };
      current.lines.push(changed[j++]!);
    } else {
      current ??= { start: i, end: i, lines: [] };
      current.end = ++i;
    }
  }
  close();
  return hunks;
}

function sameHunk(a: Hunk, b: Hunk): boolean {
  return a.start === b.start && a.end === b.end && a.lines.length === b.lines.length && a.lines.every((line, i) => line === b.lines[i]);
}

function separated(a: Hunk, b: Hunk): boolean {
  if (a.start === a.end && b.start === b.end && a.start === b.start) return false;
  return a.end <= b.start || b.end <= a.start;
}

export function mergeText(base: string, local: string, remote: string): MergeResult {
  if (local === remote) return { status: 'merged', text: local };
  if (local === base) return { status: 'merged', text: remote };
  if (remote === base) return { status: 'merged', text: local };
  try {
    const original = splitLines(base);
    const left = diff(original, splitLines(local));
    const right = diff(original, splitLines(remote));
    if (!left || !right) return { status: 'conflict' };
    for (const a of left) for (const b of right) {
      if (!sameHunk(a, b) && !separated(a, b)) return { status: 'conflict' };
    }
    const all = [...left, ...right.filter(b => !left.some(a => sameHunk(a, b)))].sort((a, b) => a.start - b.start || a.end - b.end);
    const output: string[] = [];
    let cursor = 0;
    for (const hunk of all) {
      output.push(...original.slice(cursor, hunk.start), ...hunk.lines);
      cursor = hunk.end;
    }
    output.push(...original.slice(cursor));
    return { status: 'merged', text: output.join('') };
  } catch {
    return { status: 'conflict' };
  }
}

const MISSING = Symbol('missing');
const CONFLICT = Symbol('conflict');
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type MaybeValue = JsonValue | typeof MISSING | typeof CONFLICT;

function isPlainObject(value: unknown): value is Record<string, JsonValue> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function equal(a: MaybeValue, b: MaybeValue): boolean {
  if (a === MISSING || b === MISSING || a === CONFLICT || b === CONFLICT) return a === b;
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => equal(item, b[i]!));
  if (isPlainObject(a) || isPlainObject(b)) {
    return isPlainObject(a) && isPlainObject(b) && Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every(key => Object.hasOwn(b, key) && equal(a[key]!, b[key]!));
  }
  return false;
}

function idArray(values: JsonValue[]): boolean {
  return values.every(value => isPlainObject(value) && typeof value.id === 'string');
}

function mergeArray(base: JsonValue[], local: JsonValue[], remote: JsonValue[]): MaybeValue {
  if (equal(local, remote)) return local;
  if (equal(local, base)) return remote;
  if (equal(remote, base)) return local;
  if (![base, local, remote].every(idArray)) return MISSING;
  const maps = [base, local, remote].map(values => new Map(values.map(value => [(value as Record<string, JsonValue>).id as string, value])));
  if (maps.some((map, i) => map.size !== [base, local, remote][i]!.length)) return MISSING;
  const [baseMap, localMap, remoteMap] = maps as [Map<string, JsonValue>, Map<string, JsonValue>, Map<string, JsonValue>];
  const order = [...localMap.keys(), ...remoteMap.keys()].filter((id, i, all) => all.indexOf(id) === i);
  const result: JsonValue[] = [];
  for (const id of order) {
    const merged = mergeValue(baseMap.get(id) ?? MISSING, localMap.get(id) ?? MISSING, remoteMap.get(id) ?? MISSING);
    if (merged === CONFLICT) return CONFLICT;
    if (merged === MISSING) {
      if (baseMap.has(id) && localMap.has(id) && remoteMap.has(id)) return MISSING;
    } else result.push(merged);
  }
  return result;
}

function mergeValue(base: MaybeValue, local: MaybeValue, remote: MaybeValue): MaybeValue {
  if (equal(local, remote)) return local;
  if (equal(local, base)) return remote;
  if (equal(remote, base)) return local;
  if (base !== MISSING && local !== MISSING && remote !== MISSING && isPlainObject(base) && isPlainObject(local) && isPlainObject(remote)) {
    const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    const keys = [...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)].filter((key, i, all) => all.indexOf(key) === i);
    for (const key of keys) {
      const merged = mergeValue(
        Object.hasOwn(base, key) ? base[key]! : MISSING,
        Object.hasOwn(local, key) ? local[key]! : MISSING,
        Object.hasOwn(remote, key) ? remote[key]! : MISSING,
      );
      if (merged === CONFLICT) return CONFLICT;
      if (merged !== MISSING) result[key] = merged;
      else if ((Object.hasOwn(base, key) && Object.hasOwn(local, key) && Object.hasOwn(remote, key)) ||
        (Object.hasOwn(base, key) && Object.hasOwn(local, key) !== Object.hasOwn(remote, key) &&
          !equal(Object.hasOwn(local, key) ? local[key]! : MISSING, Object.hasOwn(remote, key) ? remote[key]! : MISSING))) return CONFLICT;
    }
    return result;
  }
  if (base !== MISSING && local !== MISSING && remote !== MISSING && Array.isArray(base) && Array.isArray(local) && Array.isArray(remote)) {
    return mergeArray(base, local, remote);
  }
  return CONFLICT;
}

function hasUnroundtrippableNumber(text: string): boolean {
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') {
      for (i++; i < text.length; i++) {
        if (text[i] === '\\') i++;
        else if (text[i] === '"') break;
      }
      continue;
    }
    const char = text[i]!;
    if (char !== '-' && (char < '0' || char > '9')) continue;
    number.lastIndex = i;
    const match = number.exec(text);
    if (!match) continue;
    const literal = match[0];
    const numericValue = Number(literal);
    if (!Number.isFinite(numericValue) || (numericValue === 0 && /[1-9]/.test(literal.split(/[eE]/)[0]!))) return true;
    if (/^-?\d+$/.test(literal) && literal.replace('-', '').length > 15) {
      const normalized = literal === '-0' ? '0' : literal;
      if (String(numericValue) !== normalized) return true;
    }
    i = number.lastIndex - 1;
  }
  return false;
}

function parseJson(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => {
    if (!isPlainObject(value)) return value;
    const safe: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    for (const key of Object.keys(value)) Object.defineProperty(safe, key, { value: value[key], enumerable: true, writable: true, configurable: true });
    return safe;
  });
}

export function mergeJson(base: string, local: string, remote: string): MergeResult {
  try {
    if ([base, local, remote].some(hasUnroundtrippableNumber)) return { status: 'conflict' };
    const b = parseJson(base);
    const l = parseJson(local);
    const r = parseJson(remote);
    if (!isPlainObject(b) || !isPlainObject(l) || !isPlainObject(r)) return { status: 'conflict' };
    const merged = mergeValue(b, l, r);
    if (merged === MISSING || merged === CONFLICT || !isPlainObject(merged)) return { status: 'conflict' };
    // Keep the local file's layout, so a merge does not push whitespace churn. Strings hold no raw newline.
    const eol = local.includes('\r\n') ? '\r\n' : '\n';
    const indent = /\n([ \t]+)\S/.exec(local)?.[1] ?? 2;
    return { status: 'merged', text: JSON.stringify(merged, null, indent).replace(/\n/g, eol) + (local.endsWith('\n') ? eol : '') };
  } catch {
    return { status: 'conflict' };
  }
}

/** The record writer that names a conflict copy: its device id (dv) and its device name (x.dn, set on its latest write). */
export type ConflictWriter = { dv?: string | undefined; x?: Record<string, unknown> | undefined };

/** A device name as written in x.dn and shown in a copy name: path-unsafe and control characters removed, at most 32 code points. */
export function writerName(dn: unknown): string {
  return Array.from((typeof dn === 'string' ? dn : '').replace(/[\\/:*?"<>|#^[\]\p{Cc}\p{Cf}]/gu, '').replace(/\s+/gu, ' ').trim()).slice(0, 32).join('').replace(/[. ]+$/u, '');
}

/** The writer's label in a copy name: its cleaned device name, then the first 4 characters of its id. The id is always kept, since a name clash with another device cannot be seen locally. */
export function conflictLabel(writer: ConflictWriter): string {
  const name = writerName(writer.x?.dn);
  const short = Array.from(writer.dv ?? '').slice(0, 4).join('');
  return [name || 'device', short].filter(Boolean).join(' ');
}

export function conflictCopyName(path: string, writer: ConflictWriter, when: Date): string {
  const slash = path.lastIndexOf('/');
  const folder = slash < 0 ? '' : path.slice(0, slash + 1);
  const filename = slash < 0 ? path : path.slice(slash + 1);
  const dot = filename.lastIndexOf('.');
  const hasExtension = dot > 0;
  const stem = hasExtension ? filename.slice(0, dot) : filename;
  const extension = hasExtension ? filename.slice(dot) : '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}.${pad(when.getMinutes())}`;
  return `${folder}${stem} (conflict, ${conflictLabel(writer)}, ${stamp})${extension}`;
}
