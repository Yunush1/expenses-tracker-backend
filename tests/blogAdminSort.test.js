/**
 * The admin blog list's ordering contract: the query defaults keep the old
 * "last edited, newest first" order, and every accepted sort maps to a stable
 * Mongo sort (date plus `_id`, same direction) so pages never overlap.
 */
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/splitly-test";

const test = require("node:test");
const assert = require("node:assert/strict");

const { adminListQuery } = require("../src/validators/blogValidators");
const { adminSort } = require("../src/repositories/blogRepository");

test("defaults to last edited, newest first", () => {
  const parsed = adminListQuery.parse({});
  assert.equal(parsed.sortBy, "updated");
  assert.equal(parsed.order, "desc");
  assert.deepEqual(adminSort(parsed.sortBy, parsed.order), { updatedAt: -1, _id: -1 });
});

test("accepts each date field in both directions", () => {
  const field = { updated: "updatedAt", created: "createdAt", published: "publishedAt" };
  for (const sortBy of Object.keys(field)) {
    for (const order of ["asc", "desc"]) {
      const parsed = adminListQuery.parse({ sortBy, order, page: "2", limit: "50" });
      const dir = order === "asc" ? 1 : -1;
      assert.deepEqual(adminSort(parsed.sortBy, parsed.order), { [field[sortBy]]: dir, _id: dir });
      assert.equal(parsed.page, 2);
      assert.equal(parsed.limit, 50);
    }
  }
});

test("rejects unknown sort fields and directions", () => {
  assert.equal(adminListQuery.safeParse({ sortBy: "views" }).success, false);
  assert.equal(adminListQuery.safeParse({ order: "up" }).success, false);
});
