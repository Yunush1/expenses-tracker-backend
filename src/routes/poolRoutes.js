const express = require("express");

const validate = require("../middlewares/validate");
const asyncHandler = require("../middlewares/asyncHandler");
const { shareLinkLimiter, writeLimiter } = require("../middlewares/rateLimiter");
const { ok, created } = require("../utils/apiResponse");
const collectionService = require("../services/collectionService");
const kittyService = require("../services/kittyService");
const v = require("../validators/poolValidators");

/**
 * Money collections (`/api/collections`) and kitties (`/api/kitties`).
 *
 * No account and no device header: the code in the link is the read
 * capability, and the owner token in the body is the organiser's write
 * capability (utils/ownerToken.js). Creation shares the short-link limiter,
 * since both turn an anonymous request into a stored row behind a public URL.
 * POST rather than DELETE for removal so the token travels in a body.
 */
const collections = express.Router();
const kitties = express.Router();

collections.post("/", shareLinkLimiter, validate(v.createCollection), asyncHandler(async (req, res) =>
  created(res, await collectionService.create(req.body), "Collection created")));
collections.get("/:code", validate(v.codeParams, "params"), asyncHandler(async (req, res) =>
  ok(res, await collectionService.get(req.params.code))));
collections.post("/:code/join", writeLimiter, validate(v.codeParams, "params"), validate(v.joinCollection),
  asyncHandler(async (req, res) => ok(res, await collectionService.join(req.params.code, req.body), "Added")));
collections.post("/:code/people/:personId/claim", writeLimiter, validate(v.personParams, "params"),
  validate(v.claimPayment), asyncHandler(async (req, res) =>
    ok(res, await collectionService.claim(req.params.code, req.params.personId, req.body), "Marked as paid")));
collections.patch("/:code", writeLimiter, validate(v.codeParams, "params"), validate(v.updateCollection),
  asyncHandler(async (req, res) => ok(res, await collectionService.update(req.params.code, req.body), "Updated")));
collections.post("/:code/delete", writeLimiter, validate(v.codeParams, "params"), validate(v.ownerOnly),
  asyncHandler(async (req, res) => ok(res, await collectionService.remove(req.params.code, req.body), "Deleted")));

kitties.post("/", shareLinkLimiter, validate(v.createKitty), asyncHandler(async (req, res) =>
  created(res, await kittyService.create(req.body), "Kitty created")));
kitties.get("/:code", validate(v.codeParams, "params"), asyncHandler(async (req, res) =>
  ok(res, await kittyService.get(req.params.code))));
kitties.post("/:code/claim", writeLimiter, validate(v.codeParams, "params"), validate(v.claimKitty),
  asyncHandler(async (req, res) => ok(res, await kittyService.claim(req.params.code, req.body), "Marked as paid")));
kitties.patch("/:code", writeLimiter, validate(v.codeParams, "params"), validate(v.updateKitty),
  asyncHandler(async (req, res) => ok(res, await kittyService.update(req.params.code, req.body), "Updated")));
kitties.post("/:code/delete", writeLimiter, validate(v.codeParams, "params"), validate(v.ownerOnly),
  asyncHandler(async (req, res) => ok(res, await kittyService.remove(req.params.code, req.body), "Deleted")));

module.exports = { collections, kitties };
