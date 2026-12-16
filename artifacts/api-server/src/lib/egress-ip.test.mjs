import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const mocks = {
  "./logger.js": `
    export const logger = {
      info(obj, msg) { globalThis.__egressIpTest.logs.push({ level: "info", obj, msg }); },
      warn(obj, msg) { globalThis.__egressIpTest.logs.push({ level: "warn", obj, msg }); },
    };
  `,
  "./usage-events.js": `export const usageEnvironment = "dev";`,
};

const { outputFiles } = await build({
  entryPoints: [new URL("./egress-ip.ts", import.meta.url).pathname],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  plugins: [{
    name: "egress-ip-mocks",
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, (args) =>
        Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "mock" } : undefined);
      builder.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({
        contents: mocks[args.path],
        loader: "js",
      }));
    },
  }],
});

const { lookupEgressIp } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

test("lookupEgressIp returns valid IPv4 from the first source", async () => {
  const seen = [];
  const result = await lookupEgressIp(async (url) => {
    seen.push(url);
    return new Response("  203.0.113.42\n", { status: 200 });
  });
  assert.deepEqual(seen, ["https://api.ipify.org"]);
  assert.equal(result.ip, "203.0.113.42");
  assert.equal(result.source, "api.ipify.org");
  assert.equal(result.reason, undefined);
  assert.ok(typeof result.durationMs === "number" && result.durationMs >= 0);
});

test("lookupEgressIp falls back to the second source when the first fails", async () => {
  const seen = [];
  const result = await lookupEgressIp(async (url) => {
    seen.push(url);
    if (url === "https://api.ipify.org") throw new Error("network down");
    return new Response("198.51.100.7\n", { status: 200 });
  });
  assert.deepEqual(seen, ["https://api.ipify.org", "https://checkip.amazonaws.com"]);
  assert.equal(result.ip, "198.51.100.7");
  assert.equal(result.source, "checkip.amazonaws.com");
  assert.equal(result.reason, undefined);
});

test("lookupEgressIp returns null with reason invalid_response for HTML or garbage bodies", async () => {
  const result = await lookupEgressIp(async () =>
    new Response("<html><body>Not an IP</body></html>", { status: 200 }),
  );
  assert.equal(result.ip, null);
  assert.equal(result.source, null);
  assert.equal(result.reason, "invalid_response");
  assert.ok(typeof result.durationMs === "number" && result.durationMs >= 0);
});

test("lookupEgressIp returns null without throwing when both sources fail", async () => {
  const result = await lookupEgressIp(async () => {
    throw new Error("connection refused");
  });
  assert.equal(result.ip, null);
  assert.equal(result.source, null);
  assert.equal(result.reason, "fetch_failed");
  assert.ok(typeof result.durationMs === "number" && result.durationMs >= 0);
});
