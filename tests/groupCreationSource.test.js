process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/splitly-test";

const test = require("node:test");
const assert = require("node:assert/strict");
const { CREATION_SOURCES, isCreationSource, summarizeCreationSources } = require("../src/utils/groupCreationSource");
const { GROUP_STATUS } = require("../src/constants");
const SiteVisit = require("../src/models/siteVisit");
const Group = require("../src/models/group");
const Member = require("../src/models/member");
const Expense = require("../src/models/expense");
const Activity = require("../src/models/activity");
const service = require("../src/services/siteStatsService");

test("only fixed creation sources, no URLs, identifiers or arbitrary text", () => {
  assert.deepEqual(CREATION_SOURCES, ["group_calculator", "other_calculator", "content", "homepage"]);
  CREATION_SOURCES.forEach((source) => assert.ok(isCreationSource(source)));
  for (const bad of [null, "", "GROUP_CALCULATOR", "/g/SECRET", "group_calculator?amount=100", {}, "visitor-id"]) {
    assert.equal(isCreationSource(bad), false);
  }
});

test("form-open aggregation stores only day, bounded key and increment", async (t) => {
  const writes = [];
  t.mock.method(SiteVisit, "updateOne", async (...args) => { writes.push(args); });
  const day = new Date("2026-12-01T20:00:00Z");
  assert.equal(await service.recordCreateOpen({ source: "group_calculator" }, day), true);
  assert.equal(await service.recordCreateOpen({ source: "/g/SECRET" }, day), false);
  assert.deepEqual(writes, [[
    { day: "2026-12-02", dim: "create_open", key: "group_calculator" },
    { $inc: { views: 1 } }, { upsert: true },
  ]]);
});

test("only tagged non-deleted cohorts, and a joined teammate counts once per group", () => {
  const groups = [
    { id: "private-group-1", creationSource: "group_calculator" },
    { id: "private-group-2", creationSource: "group_calculator" },
    { id: "private-group-3", creationSource: "content" },
    { id: "legacy", creationSource: null },
  ];
  const result = summarizeCreationSources(groups, { "private-group-1": 3, "legacy": 3 });
  assert.deepEqual(result[0], { source: "group_calculator", groupsCreated: 2, groupsWithConnectedMember: 1 });
  assert.deepEqual(result[2], { source: "content", groupsCreated: 1, groupsWithConnectedMember: 0 });
  assert.ok(!JSON.stringify(result).includes("private-group"));
});

test("activation reads real member device presence without exposing values", async (t) => {
  const now = new Date("2026-12-03T00:00:00Z");
  const ids = ["fixture-a", "fixture-b", "fixture-c"];
  t.mock.method(Group, "find", (filter, projection) => {
    assert.equal(filter.status.$ne, GROUP_STATUS.DELETED);
    assert.equal(projection.creationSource, 1);
    return { lean: async () => [
      { _id: ids[0], creationSource: "group_calculator", createdAt: now },
      { _id: ids[1], creationSource: "group_calculator", createdAt: now },
      { _id: ids[2], creationSource: "content", createdAt: now },
    ] };
  });
  t.mock.method(Member, "aggregate", async (pipeline) => {
    const query = JSON.stringify(pipeline);
    assert.ok(query.includes("$isCreator"));
    assert.ok(query.includes("$deviceIds"));
    assert.ok(query.includes("$deviceId"));
    assert.equal(pipeline[0].$match.isActive.$ne, false);
    return [
      { _id: ids[0], n: 3, connected: 2 },
      { _id: ids[1], n: 4, connected: 0 }, // placeholder names only
      { _id: ids[2], n: 2, connected: 1 },
    ];
  });
  t.mock.method(Expense, "aggregate", async () => []);
  t.mock.method(Activity, "aggregate", async () => []);
  const data = await service.activationFunnel(now, now);
  assert.deepEqual(data.creationSources[0], { source: "group_calculator", groupsCreated: 2, groupsWithConnectedMember: 1 });
  assert.deepEqual(data.creationSources[2], { source: "content", groupsCreated: 1, groupsWithConnectedMember: 1 });
  assert.ok(!JSON.stringify(data).includes("fixture-"));
});

test("create-group source validation stays optional for older clients; event rejects extra fields", () => {
  const { createGroupSchema, updateGroupSchema } = require("../src/validators/groupValidators");
  const { createOpenBody } = require("../src/validators/statsValidators");
  const form = { name: "A", creatorName: "B" };
  assert.equal(createGroupSchema.safeParse(form).success, true);
  assert.equal(createGroupSchema.parse({ ...form, creationSource: "group_calculator" }).creationSource, "group_calculator");
  assert.equal(createGroupSchema.safeParse({ ...form, creationSource: "/g/SECRET" }).success, false);
  assert.equal(updateGroupSchema.parse({ name: "Updated", creationSource: "group_calculator" }).creationSource, undefined);
  assert.equal(createOpenBody.safeParse({ source: "content" }).success, true);
  assert.equal(createOpenBody.safeParse({ source: "content", inviteCode: "SECRET" }).success, false);
  assert.equal(createOpenBody.safeParse({ source: "visitor-id" }).success, false);
});

test("new events use the existing rate-limited public write, with overview still admin-only", () => {
  const router = require("../src/routes/statsRoutes");
  const requireAuth = require("../src/middlewares/requireAuth");
  const requireAdmin = require("../src/middlewares/requireAdmin");
  const { visitLimiter } = require("../src/middlewares/rateLimiter");
  const route = (method, path) => router.stack.find((layer) => layer.route &&
    layer.route.path === path && layer.route.methods[method]).route.stack.map((layer) => layer.handle);
  const event = route("post", "/group-create-open");
  assert.equal(event[0], visitLimiter);
  assert.ok(!event.includes(requireAuth) && !event.includes(requireAdmin));
  assert.deepEqual(route("get", "/admin/overview").slice(0, 2), [requireAuth, requireAdmin]);
});
