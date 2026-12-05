import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildFixture } from "../scripts/build-fixture.js";
import { DAMAGE_CODES, DAMAGE_TO_JOBS, DAMAGE_TO_PARTS } from "../src/vocab.js";

test("fixtures/shared-check.json is up to date (run gen:fixture after changing src/)", () => {
  const committed = readFileSync(new URL("../fixtures/shared-check.json", import.meta.url), "utf8");
  assert.equal(committed.replace(/\r\n/g, "\n"), buildFixture());
});

test("every damage code has a part list and a job list", () => {
  for (const d of DAMAGE_CODES) {
    assert.ok(Array.isArray(DAMAGE_TO_PARTS[d]), d);
    assert.ok(Array.isArray(DAMAGE_TO_JOBS[d]), d);
  }
});
