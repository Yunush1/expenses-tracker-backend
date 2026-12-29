/**
 * Topic relevance for blog recommendations. Generic site-wide wording ("split",
 * "bill", "group", "friends") is not evidence that two articles are related.
 * Most recent articles can have no tags, so title/slug are first-class inputs;
 * when tags exist they provide another signal rather than a prerequisite.
 */
const STOP = new Set((
  "a an among and are as at be been between both but by can could did do does done " +
  "during each every everyone for from get had has have here how i if in into " +
  "is it its just make made may more most need no not of on one or other our " +
  "out over people person s she should so some someone than that the their them " +
  "then there these they this those through to too under up use using via was " +
  "way we were what when where which who why will with without would you your " +
  "split splitting splitter splitly bill bills expense expenses cost costs " +
  "group groups friend friends money shared sharing share fair fairly " +
  "fairer simple smarter easy guide method methods step steps tip tips " +
  "different total amount amounts fee fees monthly daily year new late " +
  "track tracking tracker app signup sign account online free calculator " +
  "pay paid pays paying payment payments back avoid help best fix choose " +
  "join joins keeps keep work works actual stop stopped spend spends spending check checks ways"
).split(/\s+/));

// Context words are useful on their own (e.g. flatmates), but more specific
// shared vocabulary such as Wi-Fi or baggage should outrank a context alone.
const CONTEXT = new Set(["flatmate", "travel", "vehicle", "food", "family", "couple", "office", "event", "expense-tools"]);
// Words that span otherwise unrelated scenarios should never be the sole match.
const WEAK = new Set(["deposit", "refund", "advance", "budget", "charge", "booking", "cancel", "room", "rent"]);

const ALIAS = Object.freeze({
  flatmates: "flatmate", roommate: "flatmate", roommates: "flatmate",
  housemate: "flatmate", housemates: "flatmate",
  trip: "travel", trips: "travel", travelling: "travel", traveling: "travel",
  traveler: "travel", traveller: "travel", travelers: "travel", travellers: "travel",
  vacation: "travel", vacations: "travel", holiday: "travel", holidays: "travel",
  baggage: "luggage", suitcase: "luggage", suitcases: "luggage",
  couples: "couple", partner: "couple", partners: "couple",
  groceries: "grocery", rental: "rent", rentals: "rent",
  subscriptions: "subscription", receipt: "receipt", receipts: "receipt",
  settle: "settlement", settled: "settlement", settlements: "settlement", settling: "settlement",
  cancelled: "cancel", canceled: "cancel", cancellation: "cancel", cancellations: "cancel",
  charging: "charge", charges: "charge",
  refunded: "refund", refunds: "refund", wifi: "wifi",
});

const HINTS = Object.freeze({
  hotel: ["travel"], flight: ["travel"], luggage: ["travel"], sightseeing: ["travel"],
  trek: ["travel"], tour: ["travel"], goa: ["travel"],
  car: ["vehicle"], carpool: ["vehicle"], cab: ["vehicle"], taxi: ["vehicle"],
  parking: ["vehicle"], fuel: ["vehicle"], ev: ["vehicle"], mileage: ["vehicle"],
  restaurant: ["food"], lunch: ["food"], dinner: ["food"], meal: ["food"],
  grocery: ["food"], cooking: ["food"],
  sibling: ["family"], parent: ["family"],
  coworking: ["office"], colleague: ["office"],
  pg: ["flatmate"], hostel: ["flatmate"],
  concert: ["event"], wedding: ["event"], party: ["event"],
});

function words(value) {
  // Keep "wi-fi" and "wifi" equivalent, case and punctuation independent.
  const text = String(value || "").normalize("NFKD").replace(/\p{M}/gu, "")
    .toLowerCase().replace(/\bwi[-\s]fi\b/g, "wifi");
  const result = new Set();
  // Individual words like "expense" and "tracker" are generic, but the
  // exact multiword intent of choosing or using an expense tracker is topical.
  if (/\b(?:expenses?[\s-]+track(?:er|ers|ing)|track(?:ing)?[\s-]+expenses?)\b/.test(text)) {
    result.add("expense-tracking");
    result.add("expense-tools");
  }
  if (/\bexpenses?[\s-]+sharing[\s-]+apps?\b/.test(text)) result.add("expense-tools");
  for (const raw of text.match(/[a-z0-9]+/g) || []) {
    if (STOP.has(raw) || (raw.length < 3 && raw !== "ai" && raw !== "ev" && raw !== "pg") ||
        /^\d+$/.test(raw)) continue;
    // Conservative singulars; no general stemming (which would make unrelated
    // verbs share a prefix). Explicit aliases cover important domain synonyms.
    const singular = /ies$/.test(raw) && raw.length > 4 ? raw.slice(0, -3) + "y"
      : /[^sui]s$/.test(raw) && raw.length > 4 ? raw.slice(0, -1) : raw;
    const term = Object.hasOwn(ALIAS, raw) ? ALIAS[raw]
      : Object.hasOwn(ALIAS, singular) ? ALIAS[singular] : singular;
    if (STOP.has(term)) continue;
    result.add(term);
    if (Object.hasOwn(HINTS, term)) {
      for (const hint of HINTS[term]) result.add(hint);
    }
  }
  return result;
}

function features(post) {
  const title = words(`${post.title || ""} ${post.slug || ""}`);
  const tags = new Set((Array.isArray(post.tags) ? post.tags : []).flatMap((tag) => [...words(tag)]));
  const all = new Set([...title, ...tags]);
  // Vehicle rental is not the same topic as household rent.
  if (all.has("vehicle") && all.has("rent")) {
    title.delete("rent"); tags.delete("rent"); all.delete("rent");
  }
  return { title, tags, all };
}

function score(source, target) {
  let relevance = 0;
  let hasTopicalMatch = false;
  for (const term of source.all) {
    if (!target.all.has(term)) continue;
    if (!WEAK.has(term)) hasTopicalMatch = true;
    const evidence = source.title.has(term) && target.title.has(term) ? 3
      : source.tags.has(term) && target.tags.has(term) ? 2 : 1;
    relevance += (WEAK.has(term) ? 1 : CONTEXT.has(term) ? 3 : 7) * evidence;
  }
  return hasTopicalMatch ? relevance : 0;
}

const dateValue = (value) => {
  const stamp = new Date(value || 0).getTime();
  return Number.isFinite(stamp) ? stamp : 0;
};
const bySlug = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** Caller passes only public published candidates. Every candidate is evaluated;
 * newest-first is merely a tie-breaker, never a source of unrelated filler.
 * Returns up to `limit` original records, no extra fields or mutation. */
function rankRelatedPosts(post, candidates, limit = 3) {
  if (!post || !Number.isInteger(limit) || limit <= 0) return [];
  const source = features(post);
  return candidates
    .filter((candidate) => candidate?.slug && candidate.slug !== post.slug &&
      !(post._id != null && candidate._id != null && String(candidate._id) === String(post._id)))
    .map((candidate) => ({ candidate, relevance: score(source, features(candidate)) }))
    .filter(({ relevance }) => relevance > 0)
    .sort((a, b) => b.relevance - a.relevance ||
      dateValue(b.candidate.publishedAt) - dateValue(a.candidate.publishedAt) ||
      bySlug(a.candidate.slug, b.candidate.slug))
    .slice(0, limit)
    .map(({ candidate }) => candidate);
}

module.exports = { rankRelatedPosts };
