process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/splitly-test";

const test = require("node:test");
const assert = require("node:assert/strict");
const { BLOG_STATUS } = require("../src/constants");
const BlogPost = require("../src/models/blogPost");
const blogController = require("../src/controllers/blogController");
const { rankRelatedPosts } = require("../src/utils/blogRelated");

const post = (slug, title, tags = [], day = 1, extra = {}) => ({
  _id: slug, slug, title, tags, status: BLOG_STATUS.PUBLISHED,
  publishedAt: new Date(Date.UTC(2026, 11, day)), contentHtml: "<p>Article body</p>",
  excerpt: "Editorial summary", ...extra,
});
const slugs = (rows) => rows.map((row) => row.slug);

const laundry = post("split-laundry-expenses-with-flatmates", "How to Split Laundry Expenses With Flatmates", [], 29);
const brokerage = post("split-rental-brokerage-fees-with-flatmates", "How to Split Rental Brokerage Fees With Flatmates", [], 28);
const moving = post("split-moving-expenses-with-flatmates", "How to Split Moving Expenses With Flatmates", [], 27);
const repair = post("split-appliance-repair-costs-with-flatmates", "How to Split Appliance Repair Costs With Flatmates", [], 26);
const baggage = post("split-group-baggage-fees-when-travelling", "How to Split Group Baggage Fees When Travelling", [], 29);
const photo = post("split-group-photography-bill-with-friends", "How to Split a Group Photography Bill With Friends", [], 29);
const tour = post("split-a-guided-sightseeing-tour-bill", "How to Split a Guided Sightseeing Tour Bill", [], 29);

test("untagged laundry recommends relevant household articles, not newest travel/photo", () => {
  assert.deepEqual(slugs(rankRelatedPosts(laundry, [
    baggage, laundry, tour, photo, repair, moving, brokerage,
  ])), [brokerage.slug, moving.slug, repair.slug]);
});

test("specific topic match outweighs newer broader context; roommate alias works", () => {
  const old = post("laundry-among-roommates", "Washing and Laundry Among Roommates", [], 2);
  assert.deepEqual(slugs(rankRelatedPosts(laundry, [moving, old, brokerage], 1)), [old.slug]);
});

test("curated tags bridge titles; title/slug bridge an untagged source to a tagged destination", () => {
  const source = post("wash-day", "Wash day", ["FLATMATES"]);
  const target = post("shared-washing", "A wash schedule", ["roommate"]);
  assert.deepEqual(slugs(rankRelatedPosts(source, [baggage, target])), [target.slug]);
  assert.deepEqual(slugs(rankRelatedPosts(laundry, [baggage, target])), [target.slug]);
});

test("one relevant result stays one; common site vocabulary and 'among' are not topics", () => {
  const turf = post("split-turf-booking-cost", "How to Split Turf Booking Cost Among Players", ["friends"]);
  const siblings = post("split-parents-expenses-among-siblings", "How to Split Parents' Expenses Among Siblings Fairly", ["family"]);
  assert.deepEqual(rankRelatedPosts(turf, [baggage, photo, tour, siblings]), []);
  assert.deepEqual(slugs(rankRelatedPosts(laundry, [baggage, repair, photo])), [repair.slug]);
});

test("payment tracking vocabulary and single ambiguous terms do not mislink separate situations", () => {
  const cab = post("split-cab-fare-different-drop-points", "How to Split a Cab Fare When Everyone Gets Off at a Different Stop");
  const tracking = post("why-people-stop-tracking-expenses", "Why People Stop Tracking Expenses", ["expense tracking", "spending tracker"]);
  const deposit = post("flatmate-moves-out-security-deposit", "Flatmate Moves Out? How to Settle the Security Deposit Fairly");
  const hotel = post("split-hotel-deposit-and-incidental-charges", "How to Split a Hotel Deposit and Incidental Charges");
  const rent = post("split-rent-by-room-size", "How to Split Rent by Room Size Between Flatmates");
  const car = post("split-car-rental-cost-with-friends", "How to Split Car Rental Cost With Friends on a Trip");
  assert.deepEqual(rankRelatedPosts(cab, [tracking]), []);
  assert.deepEqual(rankRelatedPosts(hotel, [deposit, rent]), []);
  assert.deepEqual(rankRelatedPosts(car, [rent]), []);
});

test("travel synonyms and concrete hotel topic produce useful, ordered recommendations", () => {
  const hotel = post("hotel-room-cost", "How to Split Hotel Room Cost With Friends", [], 4);
  const deposit = post("hotel-deposit", "How to Split a Hotel Deposit and Incidental Charges", [], 1);
  assert.deepEqual(slugs(rankRelatedPosts(hotel, [photo, deposit, tour, baggage])), [deposit.slug, tour.slug, baggage.slug]);
});

test("new expense tracker guide matches genuine tracker articles by phrase, not isolated generic words", () => {
  const guide = post("expense-sharing-app", "How to Choose a Shared Expense Tracker: 7 Checks", ["shared expense tracker"], 30);
  const ai = post("group-expense-splitting-ai-receipt-scanner", "Group Expense Splitting Made Simple: Scan Receipts, Talk to AI & Manage Money Smarter",
    ["group expenses", "expense splitting", "ai finance", "receipt scanner", "expense tracker"]);
  const tracking = post("why-people-stop-tracking-expenses", "Why People Stop Tracking Expenses — A Smarter Way to Manage Money",
    ["expense tracking app", "automatic expense tracking", "ai expense tracker"]);
  assert.deepEqual(slugs(rankRelatedPosts(guide, [photo, baggage, ai, tracking])), [tracking.slug, ai.slug]);
});

test("published archive titles continue to suggest matching UPI, subscription and road trip topics", () => {
  const upi = post("split-cash-and-upi-expenses", "How to Split Cash and UPI Expenses in One Group", [], 24);
  const pending = post("upi-payment-pending-avoid-paying-twice", "UPI Payment Pending? How to Avoid Paying Twice", [], 21);
  const sub = post("split-subscription-costs-when-someone-joins-late", "How to Split Subscription Costs When Someone Joins Late", [], 25);
  const sub2 = post("split-subscription-costs-with-friends", "How to Split Subscription Costs With Friends and Family", ["subscriptions", "family", "friends"], 2);
  const ev = post("split-ev-charging-costs-on-a-group-road-trip", "How to Split EV Charging Costs on a Group Road Trip", [], 23);
  const fuel = post("split-fuel-cost-road-trip", "How to Split Fuel Cost on a Road Trip With Friends", ["road trip", "travel", "friends"], 4);
  const candidates = [photo, tour, laundry, upi, pending, sub, sub2, ev, fuel];
  assert.equal(rankRelatedPosts(upi, candidates)[0].slug, pending.slug);
  assert.deepEqual(slugs(rankRelatedPosts(sub, candidates)), [sub2.slug]);
  assert.equal(rankRelatedPosts(ev, candidates)[0].slug, fuel.slug);
});

test("self is excluded by slug and identity, ties are stable by date then slug", () => {
  const a = post("a-flatmate", "Flatmate Guide", [], 12);
  const b = post("b-flatmate", "Flatmate Guide", [], 12);
  const old = post("c-flatmate", "Flatmate Guide", [], 11);
  const sameId = post("different-slug", "Laundry and flatmates", [], 30, { _id: laundry._id });
  const sameSlug = { ...laundry, _id: "differentId" };
  const candidates = [b, sameId, old, sameSlug, a, laundry];
  assert.deepEqual(slugs(rankRelatedPosts(laundry, candidates)), [a.slug, b.slug, old.slug]);
  assert.deepEqual(slugs(rankRelatedPosts(laundry, candidates.reverse())), [a.slug, b.slug, old.slug]);
  assert.deepEqual(rankRelatedPosts(laundry, candidates, 0), []);
});

function stubPersistence(t, posts, { unpublishOnCardFetch = null } = {}) {
  const queries = [];
  t.mock.method(BlogPost, "findOne", async (filter) =>
    posts.find((item) => item.status === filter.status && item.slug === filter.slug) || null);
  t.mock.method(BlogPost, "updateOne", async () => ({}));
  t.mock.method(BlogPost, "find", (filter) => {
    assert.equal(filter.status, BLOG_STATUS.PUBLISHED, "both metadata and card fetches must enforce public status");
    const isMetadata = filter._id?.$ne != null;
    if (!isMetadata && unpublishOnCardFetch) {
      posts.find((item) => item.slug === unpublishOnCardFetch).status = BLOG_STATUS.DRAFT;
    }
    assert.ok(isMetadata || Array.isArray(filter._id?.$in));
    let fields = null;
    const query = {
      select(value) { fields = value; return query; },
      async lean() {
        queries.push({ filter, fields });
        const found = posts.filter((item) => item.status === filter.status && (
          isMetadata ? item._id !== filter._id.$ne : filter._id.$in.includes(item._id)
        ));
        // Return cards in reversed order to mirror $in's unordered guarantee.
        return (isMetadata ? found : found.reverse()).map((item) => Object.fromEntries(
          fields.split(/\s+/).concat("_id").map((key) => [key, item[key]])
        ));
      },
    };
    return query;
  });
  return queries;
}

// This is the handler mounted at GET /blog/:slug. Both the Next SSR request
// and the browser's query hook consume the same data.related card array.
function getPost(slug) {
  return new Promise((resolve, reject) => {
    const response = {
      status(code) { assert.equal(code, 200); return response; },
      json(value) { resolve(value.data); return response; },
    };
    blogController.getPost({ params: { slug } }, response, reject);
  });
}

test("GET article handler returns ranked published-only card DTOs, excluding current and drafts", async (t) => {
  const draft = post("private-laundry", "Laundry With Flatmates", [], 30, { status: BLOG_STATUS.DRAFT });
  const noindex = post("laundry-faq", "Laundry With Roommates", [], 3, { noindex: true });
  const queries = stubPersistence(t, [laundry, draft, baggage, repair, noindex, moving, brokerage, photo]);
  const data = await getPost(laundry.slug);
  // Published noindex is still a public article (existing visibility behavior).
  assert.deepEqual(slugs(data.related), [noindex.slug, brokerage.slug, moving.slug]);
  assert.equal(data.slug, laundry.slug);
  assert.ok(data.contentHtml);
  for (const card of data.related) {
    assert.equal(card.contentHtml, undefined);
    assert.ok(card.id && card.title && card.excerpt);
  }
  assert.equal(queries.length, 2);
  assert.equal(queries[0].fields, "_id slug title tags publishedAt");
  assert.ok(!queries[1].fields.includes("contentHtml"));
});

test("GET does not fetch cards when no relevant candidates, and returns an empty list", async (t) => {
  const queries = stubPersistence(t, [photo, baggage, tour]);
  const data = await getPost(photo.slug);
  assert.deepEqual(data.related, []);
  assert.equal(queries.length, 1);
});

test("posts unpublished between candidate selection and card retrieval do not leak", async (t) => {
  const dropped = { ...brokerage };
  stubPersistence(t, [laundry, dropped, moving, repair], { unpublishOnCardFetch: dropped.slug });
  const data = await getPost(laundry.slug);
  assert.deepEqual(slugs(data.related), [moving.slug, repair.slug]);
});
