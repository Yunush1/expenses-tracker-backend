const { z } = require("zod");

/**
 * Keeps zod 4's default error messages worded the way zod 3 worded them.
 *
 * `middlewares/validate.js` sends the first issue's message back as the
 * response `message`, and the web and mobile apps show it to people. Most
 * schemas name their own messages, but anything they leave to the default
 * ("Required", "String must contain at most 80 character(s)", an enum list)
 * came from zod's built-in English. Zod 4 rewrote all of those ("Invalid input:
 * expected string, received undefined"), so upgrading without this would change
 * what users read on every form for no reason of theirs.
 *
 * Only defaults are affected. A message given on a schema always wins over this
 * map (zod's precedence), and anything not handled here returns `undefined`,
 * which falls through to zod 4's own wording.
 *
 * Loaded from app.js, validate.js and validators/common.js so it is in place
 * before any schema parses, whichever of those a caller reaches first.
 */

const parsedType = (value) => {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isNaN(value) ? "nan" : "number";
  if (value instanceof Date) return "date";
  if (typeof value === "bigint") return "bigint";
  return typeof value;
};

const joinValues = (values) =>
  values.map((v) => (typeof v === "string" ? `'${v}'` : String(v))).join(" | ");

const isLiteral = (issue) => issue.inst?._zod?.def?.type === "literal";

const tooSmall = ({ origin, minimum, inclusive, exact }) => {
  if (origin === "array" || origin === "set") {
    return `Array must contain ${exact ? "exactly" : inclusive ? "at least" : "more than"} ${minimum} element(s)`;
  }
  if (origin === "string") {
    return `String must contain ${exact ? "exactly" : inclusive ? "at least" : "over"} ${minimum} character(s)`;
  }
  if (origin === "number" || origin === "int" || origin === "bigint") {
    return `Number must be ${exact ? "exactly equal to " : inclusive ? "greater than or equal to " : "greater than "}${minimum}`;
  }
  if (origin === "date") {
    return `Date must be ${exact ? "exactly equal to " : inclusive ? "greater than or equal to " : "greater than "}${new Date(Number(minimum))}`;
  }
  return "Invalid input";
};

const tooBig = ({ origin, maximum, inclusive, exact }) => {
  if (origin === "array" || origin === "set") {
    return `Array must contain ${exact ? "exactly" : inclusive ? "at most" : "less than"} ${maximum} element(s)`;
  }
  if (origin === "string") {
    return `String must contain ${exact ? "exactly" : inclusive ? "at most" : "under"} ${maximum} character(s)`;
  }
  if (origin === "number" || origin === "int") {
    return `Number must be ${exact ? "exactly" : inclusive ? "less than or equal to" : "less than"} ${maximum}`;
  }
  if (origin === "bigint") {
    return `BigInt must be ${exact ? "exactly" : inclusive ? "less than or equal to" : "less than"} ${maximum}`;
  }
  if (origin === "date") {
    return `Date must be ${exact ? "exactly" : inclusive ? "smaller than or equal to" : "smaller than"} ${new Date(Number(maximum))}`;
  }
  return "Invalid input";
};

const v3Messages = (issue) => {
  switch (issue.code) {
    case "invalid_type": {
      const received = parsedType(issue.input);
      if (received === "undefined") return "Required";
      if (issue.expected === "date" && received === "date") return "Invalid date";
      if (issue.expected === "int" && received === "number") return "Expected integer, received float";
      // zod 3 called a record an object.
      const expected = issue.expected === "record" ? "object" : issue.expected === "int" ? "integer" : issue.expected;
      return `Expected ${expected}, received ${received}`;
    }
    case "invalid_value": {
      if (isLiteral(issue)) {
        return `Invalid literal value, expected ${JSON.stringify(issue.values[0])}`;
      }
      const received = parsedType(issue.input);
      if (received === "undefined") return "Required";
      if (received !== "string") {
        return `Expected ${joinValues(issue.values)}, received ${received}`;
      }
      return `Invalid enum value. Expected ${joinValues(issue.values)}, received '${issue.input}'`;
    }
    case "too_small":
      return tooSmall(issue);
    case "too_big":
      return tooBig(issue);
    case "invalid_format":
      if (issue.format === "regex") return "Invalid";
      if (issue.format === "starts_with") return `Invalid input: must start with "${issue.prefix}"`;
      if (issue.format === "ends_with") return `Invalid input: must end with "${issue.suffix}"`;
      if (issue.format === "includes") return `Invalid input: must include "${issue.includes}"`;
      return `Invalid ${issue.format}`;
    case "not_multiple_of":
      return `Number must be a multiple of ${issue.divisor}`;
    case "unrecognized_keys":
      return `Unrecognized key(s) in object: ${issue.keys.map((k) => `'${k}'`).join(", ")}`;
    case "invalid_union":
    case "custom":
      return "Invalid input";
    default:
      return undefined;
  }
};

z.config({ customError: v3Messages });

module.exports = { v3Messages };
