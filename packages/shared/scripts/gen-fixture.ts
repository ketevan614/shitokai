// Writes fixtures/shared-check.json: vocab, money and hash results, and sample objects, all
// computed by the TS code. The Python tests compare their own results against this file, and
// test/fixture.test.ts fails if the file is out of date. Run after changing anything in src/.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildFixture } from "./build-fixture.js";

const out = fileURLToPath(new URL("../fixtures/shared-check.json", import.meta.url));
writeFileSync(out, buildFixture());
console.log(`wrote ${out}`);
