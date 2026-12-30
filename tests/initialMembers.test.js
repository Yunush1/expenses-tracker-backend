process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/splitly-test";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGroupSchema } = require("../src/validators/groupValidators");
const groupRepo = require("../src/repositories/groupRepository");
const memberRepo = require("../src/repositories/memberRepository");
const activity = require("../src/services/activityService");
const groupService = require("../src/services/groupService");
const { ACTIVITY_TYPES } = require("../src/constants");

const form = { name: "Goa trip", creatorName: "Aman" };

test("initial members are optional, bounded and trimmed", () => {
  assert.deepEqual(createGroupSchema.parse(form).initialMemberNames, []);
  assert.deepEqual(createGroupSchema.parse({ ...form, initialMemberNames: [" Riya ", "Kabir"] }).initialMemberNames, ["Riya", "Kabir"]);
  assert.equal(createGroupSchema.safeParse({ ...form, initialMemberNames: ["  "] }).success, false);
  assert.equal(createGroupSchema.safeParse({ ...form, initialMemberNames: [42] }).success, false);
  assert.equal(createGroupSchema.safeParse({ ...form, initialMemberNames: Array(21).fill("A") }).success, false);
  assert.equal(createGroupSchema.safeParse({ ...form, initialMemberNames: ["x".repeat(51)] }).success, false);
});

function fixture(t, failAt = null) {
  const members = [], events = [], cleanup = [];
  t.mock.method(groupRepo, "existsByInviteCode", async () => false);
  t.mock.method(groupRepo, "existsByJoinCode", async () => false);
  t.mock.method(groupRepo, "create", async (doc) => ({ ...doc, _id: "test-group" }));
  t.mock.method(groupRepo, "deleteHard", async (id) => cleanup.push(["group", id]));
  t.mock.method(memberRepo, "deleteByGroup", async (id) => cleanup.push(["members", id]));
  t.mock.method(memberRepo, "create", async (doc) => {
    if (members.length === failAt) throw new Error("fixture failed");
    const member = { ...doc, _id: "member-" + members.length };
    members.push(member);
    return member;
  });
  t.mock.method(activity, "record", async (event) => events.push(event));
  return { members, events, cleanup };
}
test("create group writes creator and unclaimed participants with exact memberCount", async (t) => {
  const { members, events, cleanup } = fixture(t);
  const result = await groupService.createGroup({ ...form, deviceId: "creator-device", initialMemberNames: ["Riya", "Kabir"] });
  assert.equal(result.group.memberCount, 3);
  assert.deepEqual(members.map(m => [m.name, m.isCreator, m.deviceIds]), [
    ["Aman", true, ["creator-device"]], ["Riya", false, []], ["Kabir", false, []],
  ]);
  assert.equal(result.member.name, "Aman");
  assert.equal(events.filter(e => e.type === ACTIVITY_TYPES.MEMBER_ADDED).length, 2);
  assert.deepEqual(cleanup, []);
});
test("legacy group creation still creates only the creator", async (t) => {
  const { members } = fixture(t);
  const result = await groupService.createGroup({ ...form, deviceId: "creator-device" });
  assert.equal(result.group.memberCount, 1);
  assert.equal(members.length, 1);
});
test("standalone DB compensates when a participant write fails", async (t) => {
  const { cleanup, events } = fixture(t, 2);
  await assert.rejects(groupService.createGroup({ ...form, initialMemberNames: ["Riya", "Kabir"] }), /fixture failed/);
  assert.deepEqual(cleanup, [["members", "test-group"], ["group", "test-group"]]);
  assert.deepEqual(events, []);
});
