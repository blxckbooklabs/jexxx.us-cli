import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clipText,
  ownedStoragePath,
  parseVisibility,
  safeVaultFilename,
} from "../lib/blxckchat/tools/blxckbook-social-tools.js";

test("feed visibility and vault paths stay inside the owner folder", () => {
  assert.equal(parseVisibility(undefined, "connections"), "connections");
  assert.deepEqual(parseVisibility("world", "connections"), {
    error: "visibility must be public, connections, or exclusive.",
  });
  assert.equal(ownedStoragePath("user_1", "user_1/photo.jpg"), "user_1/photo.jpg");
  assert.equal(typeof ownedStoragePath("user_1", "user_2/photo.jpg"), "object");
  assert.equal(typeof ownedStoragePath("user_1", "user_1/../secret"), "object");
  assert.equal(safeVaultFilename("../../x.png"), "x.png");
  assert.equal(clipText("  hi  ", 10), "hi");
});
