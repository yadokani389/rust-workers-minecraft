// SPDX-License-Identifier: GPL-3.0-only
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Miniflare } from "miniflare";
import WebSocket from "ws";
import config from "../worker.config.json" with { type: "json" };

const fixtureToken = "public-status-test-token";
const modules = {
  "index.js": {
    type: "esm",
    contents: await readFile(new URL("../build/index.js", import.meta.url), "utf8"),
  },
  "index_bg.wasm": {
    type: "wasm",
    contents: await readFile(new URL("../build/index_bg.wasm", import.meta.url)),
  },
};

async function start(t, binding) {
  const mf = new Miniflare({
    workers: [
      {
        config: {
          ...config,
          env: {
            ...config.env,
            REQUIRE_STATUS_TOKEN: { type: "text", value: "true" },
            ...(binding === undefined ? {} : { MC_BRIDGE_TOKEN: binding }),
          },
          manifest: { mainModule: "index.js", modules },
        },
      },
    ],
  });
  t.after(() => mf.dispose());
  return mf.ready;
}

const auth = (token) => (token === undefined ? {} : { Authorization: `Bearer ${token}` });
const request = (url, route, token) =>
  fetch(new URL(route, url), { headers: auth(token), signal: AbortSignal.timeout(5000) });

async function upgrade(url, token) {
  const endpoint = new URL("/minecraft", url);
  endpoint.protocol = "ws:";
  const socket = new WebSocket(endpoint, { headers: auth(token), handshakeTimeout: 5000 });
  try {
    await once(socket, "open");
  } finally {
    socket.terminate();
  }
}

for (const [label, binding] of [
  ["unset", undefined],
  ["empty", { type: "text", value: "" }],
]) {
  test(`an ${label} token opens /minecraft but not protected diagnostics`, async (t) => {
    const url = await start(t, binding);
    await upgrade(url);
    assert.equal((await request(url, "/health")).status, 200);
    assert.equal((await request(url, "/")).status, 401);
    assert.equal((await request(url, "/", fixtureToken)).status, 401);
  });
}

test("configured Bearer is required for upgrades and diagnostics", async (t) => {
  const url = await start(t, { type: "text", value: fixtureToken });
  for (const token of [undefined, "wrong-token"]) {
    await assert.rejects(upgrade(url, token), /Unexpected server response: 401/);
    assert.equal((await request(url, "/", token)).status, 401);
  }
  await upgrade(url, fixtureToken);
  assert.equal((await request(url, "/health")).status, 200);
  const status = await request(url, "/", fixtureToken);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).runtime_starts, 0);
});

test("a whitespace token still requires authentication", async (t) => {
  const url = await start(t, { type: "text", value: " " });
  await assert.rejects(upgrade(url), /Unexpected server response: 401/);
});

test("a non-string token fails closed", async (t) => {
  const url = await start(t, { type: "json", value: false });
  await assert.rejects(upgrade(url), /Unexpected server response: 500/);
  assert.equal((await request(url, "/", "false")).status, 500);
  assert.equal((await request(url, "/health")).status, 200);
});
