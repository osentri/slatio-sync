/** True for any non-null object, arrays included. Narrows an unchecked parsed value before its fields are read. */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
