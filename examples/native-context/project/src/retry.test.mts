import assert from "node:assert/strict";
import { test } from "node:test";
import { retryLimit } from "./retry.ts";

test("the default retry limit is two", () => {
  assert.equal(retryLimit(), 2);
  assert.equal(retryLimit(0), 0);
});
