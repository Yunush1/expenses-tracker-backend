/**
 * Behaviour pinned across the zod 3 -> 4 upgrade.
 *
 * Zod 4 changed two things that would have reached users without anyone
 * touching a validator: a `.default()` nested under `.optional()`/`.partial()`
 * now fills in an absent key (so a PATCH would blank fields it never named),
 * and every built-in error message was reworded. These tests hold the old
 * behaviour in place.
 */

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/splitly-test";

const test = require("node:test");
const assert = require("node:assert/strict");
const { z } = require("zod");

const { updatePostSchema, createPostSchema } = require("../src/validators/blogValidators");
const pool = require("../src/validators/poolValidators");
const { grantEntitlementSchema, revokeEntitlementSchema } = require("../src/validators/entitlementValidators");
require("../src/validators/common");

test("a blog PATCH keeps only the fields it sent", () => {
  const result = updatePostSchema.parse({ title: "New title" });
  assert.deepEqual(Object.keys(result), ["title"]);
  assert.equal(updatePostSchema.safeParse({}).success, false, "an empty PATCH is still refused");
  // Creation still fills the defaults.
  const created = createPostSchema.safeParse({ title: "A post", slug: "a-post", contentHtml: "<p>x</p>" });
  assert.equal(created.success, true);
  assert.equal(created.data.excerpt, "");
});

test("editing a collection or kitty does not blank the UPI id", () => {
  const token = "x".repeat(32);
  const collection = pool.updateCollection.parse({ ownerToken: token, title: "Trip" });
  assert.equal("upiId" in collection, false);
  const kitty = pool.updateKitty.parse({ ownerToken: token, name: "Kitty" });
  assert.equal("upiId" in kitty, false);
  // Creating one with no UPI id still stores "".
  const created = pool.createCollection.safeParse({ title: "Trip", organizerName: "Ana" });
  assert.equal(created.success, true);
  assert.equal(created.data.upiId, "");
});

test("an operator grant with no body still gets every default", () => {
  const grant = grantEntitlementSchema.parse(undefined);
  assert.equal(grant.plan, "GROUP_PRO");
  assert.equal(grant.status, "ACTIVE");
  assert.equal(grant.source, "ADMIN");
  assert.equal(grant.note, "");
  assert.ok("days" in grant);
  assert.deepEqual(revokeEntitlementSchema.parse(undefined), { note: "" });
});

test("default error messages keep their zod 3 wording", () => {
  const first = (schema, value) => schema.safeParse(value).error.issues[0].message;
  assert.equal(first(z.object({ a: z.string() }), {}), "Required");
  assert.equal(first(z.string(), 5), "Expected string, received number");
  assert.equal(first(z.string().max(3), "abcd"), "String must contain at most 3 character(s)");
  assert.equal(first(z.string().min(2), "a"), "String must contain at least 2 character(s)");
  assert.equal(first(z.number().max(10), 11), "Number must be less than or equal to 10");
  assert.equal(first(z.array(z.string()).max(1), ["a", "b"]), "Array must contain at most 1 element(s)");
  assert.equal(first(z.enum(["a", "b"]), "c"), "Invalid enum value. Expected 'a' | 'b', received 'c'");
  assert.equal(first(z.number().int(), 1.5), "Expected integer, received float");
  assert.equal(first(z.string().regex(/^x$/), "y"), "Invalid");
  // A message written on the schema still wins.
  assert.equal(first(z.string().min(1, "Name is required"), ""), "Name is required");
});
