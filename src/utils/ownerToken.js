const crypto = require("crypto");

/**
 * The organiser's key for a collection or a kitty (no accounts).
 *
 * The public code lets anyone holding the link read it and do the few things a
 * participant may do. The owner token is a second, longer secret, returned once
 * at creation and kept in the organiser's browser; only its SHA-256 is stored,
 * so a database leak does not hand out edit rights. Compared in constant time.
 */
const newOwnerToken = () => crypto.randomBytes(24).toString("base64url");

const hashOwnerToken = (token) => crypto.createHash("sha256").update(String(token || "")).digest("hex");

const ownerTokenMatches = (token, storedHash) => {
  if (!token || !storedHash) return false;
  const a = Buffer.from(hashOwnerToken(token), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

module.exports = { newOwnerToken, hashOwnerToken, ownerTokenMatches };
