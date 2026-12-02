import assert from "node:assert/strict";
import { test } from "node:test";

import { discover } from "../src/nats.js";

const access = {
  url: "tls://broker.example.com:4222",
  internal_url: "tls://broker.sokel.svc:4222",
  user: "group", pass: "test-pass", ca: "test-ca", inbox_prefix: "_INBOX_G.group",
  subject: "sokel.plugin.demo.group", min_protocol: 1,
};

async function discovery(network: string, body: unknown) {
  const previous = process.env.SOKEL_BROKER_NETWORK;
  process.env.SOKEL_BROKER_NETWORK = network;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://platform.example.com/api/v1/connect-info");
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer test-token");
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    return await discover("https://platform.example.com", "test-token");
  } finally {
    globalThis.fetch = oldFetch;
    if (previous === undefined) delete process.env.SOKEL_BROKER_NETWORK;
    else process.env.SOKEL_BROKER_NETWORK = previous;
  }
}

test("internal discovery selects the internal broker and preserves credentials", async () => {
  assert.deepEqual(await discovery("internal", { nats: access }), { ...access, url: access.internal_url });
});

test("default and public discovery retain the existing broker", async () => {
  for (const network of ["", "public"]) {
    assert.deepEqual(await discovery(network, { nats: access }), access);
    assert.deepEqual(await discovery(network, { transports: { nats: access.url } }), { url: access.url });
  }
});

test("discovery follows same-origin path and explicit default-port redirects", async (t) => {
  const paths = [
    "https://platform.example.com/api/v1/connect-info",
    "https://platform.example.com/canonical",
    "https://platform.example.com/final",
  ];
  const locations = ["/canonical", "https://PLATFORM.example.com:443/final"];
  let call = 0;
  t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    assert.equal(url, paths[call]);
    assert.equal(init?.redirect, "manual");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-token");
    const location = locations[call++];
    return location === undefined
      ? new Response(JSON.stringify({ nats: access }))
      : new Response(null, { status: 307, headers: { location } });
  });

  assert.deepEqual(await discover("https://platform.example.com", "test-token", "public"), access);
  assert.equal(call, paths.length);
});

test("discovery checks redirect scope before making another request", async (t) => {
  let location: string;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response(null, { status: 302, headers: { location } });
  });
  for (location of [
    "http://platform.example.com/",
    "https://platform.example.com:444/",
    "https://edge.platform.example.com/",
    "https://fixture@platform.example.com/",
    "blob:https://platform.example.com/fixture",
  ]) {
    calls = 0;
    await assert.rejects(discover("https://platform.example.com", "", "public"), /same origin/);
    assert.equal(calls, 1);
  }
});

test("discovery limits same-origin redirect loops", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response(null, { status: 302, headers: { location: "/canonical" } });
  });
  await assert.rejects(discover("https://platform.example.com", "", "public"), /20 redirects/);
  assert.equal(calls, 21);
});

test("invalid broker network is rejected before discovery", async () => {
  for (const network of ["auto", "INTERNAL", "internal,public"]) {
    await assert.rejects(discovery(network, { nats: access }), /SOKEL_BROKER_NETWORK.*public.*internal/);
  }
});

test("internal discovery never falls back to the public or legacy URL", async () => {
  for (const body of [
    { nats: { url: access.url } },
    { transports: { nats: access.url } },
    { nats: { ...access, internal_url: "" } },
    { nats: { ...access, internal_url: null } },
    { nats: "invalid" }, { nats: [] },
  ]) {
    await assert.rejects(discovery("internal", body), /internal_url/);
  }
});

test("internal discovery rejects malformed, multiple, and non-NATS targets", async () => {
  for (const internal_url of [
    "https://broker.svc:4222", "nats://", "nats://:4222", "nats://broker:0",
    "nats://broker:65536", "nats://broker:bad", "nats://broker:4222/path", "nats://broker:4222?x=1",
    "nats://broker:4222#fragment", "nats://user:pass@broker:4222", "nats://a:4222,nats://b:4222",
    " nats://broker:4222", "nats://broker:4222\n", "nats://broker host:4222", "nats://@broker:4222",
    "nats://broker:", "nats://broker:4222?", "nats://broker:4222#", "nats://[broken]:4222", 42,
  ]) {
    await assert.rejects(discovery("internal", { nats: { ...access, internal_url } }), /internal_url/);
  }
});

test("internal discovery accepts one NATS or TLS host, including IPv6", async () => {
  for (const internal_url of ["nats://broker:4222", "tls://broker.svc", "tls://[::1]:4222"]) {
    assert.equal((await discovery("internal", { nats: { ...access, internal_url } })).url, internal_url);
  }
});

test("internal mode requires discovery even for an existing direct endpoint", async () => {
  const previous = process.env.SOKEL_BROKER_NETWORK;
  process.env.SOKEL_BROKER_NETWORK = "internal";
  try {
    await assert.rejects(discover("nats://broker:4222", "test-token"), /internal.*platform|platform.*internal/);
  } finally {
    if (previous === undefined) delete process.env.SOKEL_BROKER_NETWORK;
    else process.env.SOKEL_BROKER_NETWORK = previous;
  }
});

test("public mode preserves existing direct endpoints", async () => {
  for (const endpoint of ["nats://broker:4222", "tls://broker:4222"]) {
    assert.deepEqual(await discover(endpoint, "test-token", "public"), { url: endpoint });
  }
});
