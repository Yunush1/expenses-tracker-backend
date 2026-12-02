/**
 * Large request bodies are only parsed for callers who could use them.
 *
 * Three routes accept more than the global 64kb: the blog admin (10 MB), receipt
 * scans (6 MB) and sheets (1 MB). Their parsers used to be mounted bare in
 * app.js, ahead of authentication and ahead of every rate limiter, so an
 * anonymous caller could make the server buffer and parse megabytes of JSON per
 * request before being refused. These tests pin that an anonymous caller now
 * gets the small parser — or an auth error before any parsing.
 */

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/splitly-test";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const app = require("../src/app");

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const post = (port, path, body, headers = {}) =>
  new Promise((resolve, reject) => {
    const payload = Buffer.from(body);
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": payload.length, ...headers },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode, text }));
      }
    );
    // The server may answer and close before the whole body is sent; that is the point.
    request.on("error", (error) => (error.code === "EPIPE" || error.code === "ECONNRESET" ? null : reject(error)));
    request.end(payload);
  });

const big = (bytes) => JSON.stringify({ filler: "x".repeat(bytes) });

test("blog admin refuses an anonymous caller before parsing a large body", async (t) => {
  const server = http.createServer(app);
  const port = await listen(server);
  t.after(() => server.close());

  const response = await post(port, "/api/blog/admin/images", big(11_000_000));

  // Over the 10 MB admin limit: the old order answered 413 after buffering it.
  // 401 (no token) or 503 (accounts not configured on this server) — never a
  // 400/413 from the parser, which would mean it read the body first.
  assert.ok([401, 503].includes(response.status), `got ${response.status}: ${response.text}`);
});

test("a receipt scan without a device id gets the 64kb parser", async (t) => {
  const server = http.createServer(app);
  const port = await listen(server);
  t.after(() => server.close());

  const response = await post(port, "/api/groups/abcdefghijklmnop/expenses/scan-receipt", big(200_000));
  assert.equal(response.status, 413);
});

test("a sheet write without a token gets the 64kb parser", async (t) => {
  const server = http.createServer(app);
  const port = await listen(server);
  t.after(() => server.close());

  const response = await post(port, "/api/sheets", big(200_000));
  assert.equal(response.status, 413);
});

test("rate limiters are mounted before every body parser", () => {
  const source = require("node:fs").readFileSync(require.resolve("../src/app"), "utf8");
  const firstParser = source.indexOf("express.json(");
  for (const limiter of ["app.use(deviceContext)", "app.use(networkLimiter)", "app.use(globalLimiter)"]) {
    const at = source.indexOf(limiter);
    assert.ok(at > -1 && at < firstParser, `${limiter} must come before the first body parser`);
  }
});

test("the device link-code limiter is not keyed on anything the client controls", () => {
  const source = require("node:fs").readFileSync(
    require.resolve("../src/middlewares/rateLimiter"),
    "utf8"
  );
  const from = source.slice(source.indexOf("const linkCodeLimiter"));
  const definition = from.slice(0, from.indexOf(");"));
  assert.ok(definition.length > 0, "linkCodeLimiter must exist");
  assert.ok(!definition.includes("byDeviceThenIp"), "linkCodeLimiter must stay IP-keyed");

  const routes = require("node:fs").readFileSync(require.resolve("../src/routes/memberRoutes"), "utf8");
  const link = routes.slice(routes.indexOf('"/link"'), routes.indexOf('"/link"') + 120);
  assert.match(link, /linkCodeLimiter/, "POST /members/link must use linkCodeLimiter");
});
