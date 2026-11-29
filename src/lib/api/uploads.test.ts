import assert from "node:assert/strict";
import { test } from "node:test";

import { pendingUploadKeyFor } from "./uploads.ts";

const USER = "4f7d0a9e-0d0b-4a43-9b8a-1f1d7e8f2a10";

test("an upload id that is not ours does not name a file", () => {
  assert.equal(pendingUploadKeyFor(USER, "../../etc/passwd"), null);
  assert.equal(pendingUploadKeyFor(USER, "not-a-uuid"), null);
});
