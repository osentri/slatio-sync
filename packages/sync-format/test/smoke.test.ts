import test from "node:test";
import assert from "node:assert/strict";
import { FORMAT_VERSION } from "../src/index.js";

test("smoke", () => {
  assert.equal(FORMAT_VERSION, 1);
  assert.ok(globalThis.crypto.subtle);
  assert.ok(globalThis.CompressionStream);
});
