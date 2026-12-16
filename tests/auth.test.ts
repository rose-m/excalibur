import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createAdaptorServer } from "@hono/node-server";
import { WebSocket } from "ws";
import { ConnectionTickets } from "../src/server/auth/tickets.js";
import type { Authentication, Principal } from "../src/server/auth/propelauth.js";
import { CanvasService } from "../src/server/canvas/service.js";
import { ServiceError } from "../src/server/canvas/errors.js";
import { createApp } from "../src/server/http/app.js";
import { createLiveServer } from "../src/server/live/server.js";
import { createTestRepository } from "./postgres.js";
import type { CanvasDocument } from "../src/shared/canvas.js";

const context = { userId: "alice", organizationId: "org-a" };

test("connection tickets expire, are single-use and bind canvas, organization, user and origin", () => {
  let now = 100;
  const tickets = new ConnectionTickets(() => now);
  const issue = () => tickets.issue(context, "canvas", "https://app.example").ticket;
  const first = issue();
  assert.deepEqual(tickets.consume(first, "canvas", "https://app.example"), context);
  assert.throws(() => tickets.consume(first, "canvas", "https://app.example"), /invalid or expired/);
  assert.throws(() => tickets.consume(issue(), "other", "https://app.example"), /invalid or expired/);
  assert.throws(() => tickets.consume(issue(), "canvas", "https://evil.example"), /invalid or expired/);
  assert.throws(() => tickets.consume(undefined, "canvas", "https://app.example"), /required/);
  const expired = issue();
  now += 30_000;
  assert.throws(() => tickets.consume(expired, "canvas", "https://app.example"), /invalid or expired/);
  for (let i = 0; i < 20; i++) issue();
  assert.throws(issue, /Too many pending/);
  now += 30_000;
  assert.doesNotThrow(issue, "expired entries must not exhaust capacity");
});

function authentication() {
  const principals: Record<string, Principal> = {
    alice: { userId: "alice", organizations: [{ id: "org-a", name: "A" }] },
    multi: { userId: "multi", organizations: [{ id: "org-a", name: "A" }, { id: "org-b", name: "B" }] },
    bob: { userId: "bob", organizations: [{ id: "org-a", name: "A" }] },
    outsider: { userId: "outsider", organizations: [{ id: "org-c", name: "C" }] },
    noorg: { userId: "noorg", organizations: [] },
  };
  const auth: Authentication = {
    authUrl: "https://auth.example",
    async getPrincipal(userId) {
      const principal = principals[userId];
      if (!principal) throw new ServiceError(401, "Account unavailable");
      return principal;
    },
    async authenticate(header) {
      const principal = principals[header?.replace(/^Bearer /, "") ?? ""];
      if (!principal) throw new ServiceError(401, "Please sign in again");
      return principal;
    },
  };
  return { auth, principals };
}

test("authenticated HTTP enforces identity, current org membership, private access, origins and MCP isolation", async () => {
  const repository = await createTestRepository();
  const service = new CanvasService(repository);
  const { auth, principals } = authentication();
  const origin = "https://app.example";
  const app = createApp(service, "dist/web", 3000, origin, {}, auth);
  function request(path: string, user?: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("host", "app.example");
    if (user) headers.set("authorization", `Bearer ${user}`);
    return app.request(`${origin}${path}`, { ...init, headers });
  }
  try {
    assert.equal((await request("/health/ready")).status, 200);
    const navigation = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    assert.notEqual((await request("/", undefined, { headers: navigation })).status, 403, "hosted login must be able to return to the public app shell");
    assert.notEqual((await request("/canvases/example", undefined, { headers: navigation })).status, 403);
    assert.equal((await request("/api/auth/config", undefined, { headers: navigation })).status, 403);
    assert.deepEqual(await (await request("/api/auth/config")).json(), { mode: "propelauth", authUrl: auth.authUrl });
    assert.equal((await request("/api/canvases")).status, 401);
    assert.equal((await request("/api/canvases", "expired")).status, 401);
    assert.equal((await request("/api/canvases", "alice")).status, 200, "the user's org is resolved without a selection header");
    assert.equal((await request("/api/canvases", "multi")).status, 403, "multi-org users must select an org");
    assert.equal((await request("/api/canvases", "multi", { headers: { "x-organization-id": "org-a" } })).status, 200);
    assert.equal((await request("/api/canvases", "multi", { headers: { "x-organization-id": "org-b" } })).status, 200);
    assert.equal((await request("/api/auth/me", "noorg")).status, 200);
    assert.equal((await request("/api/canvases", "noorg")).status, 403);
    assert.equal((await request("/api/canvases", "alice", { headers: { "x-organization-id": "org-c" } })).status, 403, "selection requires current membership");
    const created = await request("/api/canvases", "alice", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Private" }),
    });
    assert.equal(created.status, 201);
    const canvas = await created.json() as CanvasDocument;
    assert.equal(canvas.creatorUserId, "alice");
    assert.equal(canvas.organizationId, "org-a");
    assert.equal((await request(`/api/canvases/${canvas.id}`, "alice", { headers: { "x-organization-id": "org-b" } })).status, 403);
    assert.equal((await request(`/api/canvases/${canvas.id}`, "multi")).status, 403);
    for (const user of ["bob", "outsider"]) {
      assert.equal((await request(`/api/canvases/${canvas.id}`, user)).status, 404);
      assert.equal((await request(`/api/canvases/${canvas.id}/comments`, user)).status, 404);
      assert.equal((await request(`/api/canvases/${canvas.id}/live-ticket`, user, { method: "POST", headers: { origin } })).status, 404);
    }
    assert.equal((await request(`/api/canvases/${canvas.id}/live-ticket`, "alice", { method: "POST" })).status, 403);
    const ticket = await request(`/api/canvases/${canvas.id}/live-ticket`, "alice", { method: "POST", headers: { origin } });
    assert.equal(ticket.status, 201);
    assert.equal(ticket.headers.get("cache-control"), "no-store");
    assert.equal((await request(`/api/canvases/${canvas.id}/live`, "alice", { headers: { origin, upgrade: "websocket" } })).status, 401, "bearer alone must not bypass tickets");
    const encoded = canvas.id.replace(/./, char => `%${char.charCodeAt(0).toString(16)}`);
    assert.equal((await request(`/api/canvases/${encoded}/live`, "alice", { headers: { origin, upgrade: "websocket" } })).status, 401);
    for (const headers of [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }]) {
      assert.equal((await request("/api/canvases", "bob", { headers })).status, 403);
    }
    assert.equal((await app.request(`${origin}/health/ready`, { headers: { host: "evil.example" } })).status, 403);
    assert.equal((await request("/mcp", "alice", { method: "POST" })).status, 503);
    principals.alice = { userId: "alice", organizations: [{ id: "org-b", name: "B" }] };
    assert.equal((await request(`/api/canvases/${canvas.id}`, "alice")).status, 404, "even creators lose access when removed from org");
    assert.equal((await request(`/api/canvases/${canvas.id}/live-ticket`, "alice", { method: "POST", headers: { origin } })).status, 404);
  } finally { await app.closeMcp(); await repository.close(); }
});

test("multi-org browser requests isolate the same user's canvases, comments and live tickets", async () => {
  const repository = await createTestRepository();
  const service = new CanvasService(repository);
  const { auth, principals } = authentication();
  const origin = "https://app.example";
  const app = createApp(service, "dist/web", 3000, origin, {}, auth);
  const request = (path: string, organizationId: string, init: RequestInit = {}) => app.request(`${origin}${path}`, {
    ...init, headers: { host: "app.example", origin, authorization: "Bearer multi", "x-organization-id": organizationId, ...init.headers },
  });
  try {
    const canvases: CanvasDocument[] = [];
    for (const org of ["org-a", "org-b"]) {
      const response = await request("/api/canvases", org, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: org }),
      });
      assert.equal(response.status, 201);
      const canvas = await response.json() as CanvasDocument;
      assert.equal(canvas.organizationId, org);
      assert.equal(canvas.creatorUserId, "multi");
      canvases.push(canvas);
    }
    for (const canvas of canvases) {
      const other = canvas.organizationId === "org-a" ? "org-b" : "org-a";
      const listed = await (await request("/api/canvases", canvas.organizationId)).json() as CanvasDocument[];
      assert.deepEqual(listed.map(item => item.id), [canvas.id]);
      assert.equal((await request(`/api/canvases/${canvas.id}`, other)).status, 404);
      assert.equal((await request(`/api/canvases/${canvas.id}/comments`, other)).status, 404);
      assert.equal((await request(`/api/canvases/${canvas.id}/live-ticket`, other, { method: "POST" })).status, 404);
      assert.equal((await request(`/api/canvases/${canvas.id}/live-ticket`, canvas.organizationId, { method: "POST" })).status, 201);
    }
    principals.multi = { userId: "multi", organizations: [{ id: "org-b", name: "B" }] };
    assert.equal((await request("/api/canvases", "org-a")).status, 403, "remembered selections cannot retain revoked access");
    assert.equal((await request("/api/canvases", "org-b")).status, 200);
  } finally { await app.closeMcp(); await repository.close(); }
});

test("WebSockets require fresh tickets; replay and cross-canvas messages are rejected", { timeout: 10_000 }, async () => {
  const repository = await createTestRepository();
  const service = new CanvasService(repository);
  const { auth } = authentication();
  // The public host need not equal the internal listener address behind a proxy.
  const origin = "http://localhost:3000";
  const alternate = "http://localhost:3001";
  const app = createApp(service, "dist/web", 3000, origin, {
    allowedOrigins: [alternate],
    liveAuth: { maxPending: 2, maxPerAddress: 1, timeoutMs: 400, trustedProxy: "127.0.0.1" },
  }, auth);
  const live = createLiveServer();
  const server = createAdaptorServer({ fetch: app.fetch, websocket: live.adapter });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const clients: WebSocket[] = [];
  const canvas = await service.create(context, { title: "Live" });
  const other = await service.create(context, { title: "Other" });
  async function issue() {
    const response = await app.request(`${origin}/api/canvases/${canvas.id}/live-ticket`, {
      method: "POST", headers: { host: "localhost:3000", origin, authorization: "Bearer alice" },
    });
    assert.equal(response.status, 201);
    return (await response.json() as { ticket: string }).ticket;
  }
  function socket(id: string, requestOrigin = origin, query = "", address = "192.0.2.1") {
    const client = new WebSocket(`${base}/api/canvases/${id}/live${query}`, {
      origin: requestOrigin, headers: { host: "localhost:3000", "x-real-ip": address },
    });
    client.on("error", () => {});
    clients.push(client);
    return client;
  }
  async function rejected(client: WebSocket) {
    const [, response] = await once(client, "unexpected-response");
    response.resume();
    client.terminate();
    return response.statusCode;
  }
  // Pending slots are released on server TCP close, which can follow client close.
  function pendingSocket(id: string, requestOrigin = origin, address?: string) {
    const released = once(live.sockets, "connection").then(([, request]) => once(request.socket, "close"));
    return { client: socket(id, requestOrigin, "", address), released };
  }
  const authFrame = (ticket: string) => JSON.stringify({ type: "auth", ticket });
  async function denied(id: string, message: string | Buffer, requestOrigin = origin) {
    const { client, released } = pendingSocket(id, requestOrigin);
    client.on("message", () => assert.fail("unauthenticated socket received data"));
    await once(client, "open");
    client.send(message);
    const [code] = await once(client, "close");
    assert.equal(code, 4401);
    await released;
  }
  try {
    assert.equal(await rejected(socket(canvas.id, "https://evil.example")), 403);
    assert.equal(await rejected(socket(canvas.id, origin, `?ticket=${await issue()}`)), 400);
    const wrongOrigin = await issue();
    await denied(canvas.id, authFrame(wrongOrigin), alternate);
    await denied(canvas.id, authFrame(wrongOrigin));
    await denied(canvas.id, "not json");
    await denied(canvas.id, JSON.stringify({ type: "selection", elementIds: [] }));
    await denied(canvas.id, Buffer.from(authFrame(await issue())));
    await denied(canvas.id, authFrame(await issue()) + " ".repeat(256));
    const ticket = await issue();
    const client = socket(canvas.id);
    await once(client, "open");
    client.send(authFrame(ticket));
    const [snapshot] = await once(client, "message");
    assert.equal(JSON.parse(snapshot.toString()).type, "snapshot");
    await denied(canvas.id, authFrame(ticket));
    await denied(other.id, authFrame(await issue()));
    client.close();
    await once(client, "close");
    const reconnect = socket(canvas.id);
    await once(reconnect, "open");
    reconnect.send(authFrame(await issue()));
    const [fresh] = await once(reconnect, "message");
    assert.equal(JSON.parse(fresh.toString()).canvas.id, canvas.id);
    // Authenticated connections no longer count against admission limits.
    const { client: idle, released: idleReleased } = pendingSocket(canvas.id);
    await once(idle, "open");
    const timedOut = once(idle, "close");
    assert.equal(await rejected(socket(canvas.id)), 429);
    const { client: second, released: secondReleased } = pendingSocket(canvas.id, origin, "192.0.2.2");
    await once(second, "open");
    assert.equal(await rejected(socket(canvas.id, origin, "", "192.0.2.3")), 503);
    second.close();
    await once(second, "close");
    await Promise.all([timedOut, idleReleased, secondReleased]);

    // An unfinished message is cut off before ws emits a complete message.
    const { client: fragmented, released: fragmentedReleased } = pendingSocket(canvas.id);
    await once(fragmented, "open");
    const closed = once(fragmented, "close");
    fragmented.send("x".repeat(2048), { fin: false });
    await Promise.all([closed, fragmentedReleased]);
    const valid = socket(canvas.id);
    await once(valid, "open");
    valid.send(authFrame(await issue()));
    const [afterLimits] = await once(valid, "message");
    assert.equal(JSON.parse(afterLimits.toString()).type, "snapshot");
    valid.send(JSON.stringify({ type: "selection", elementIds: [] }) + " ".repeat(4096));
    valid.ping();
    await once(valid, "pong");
  } finally {
    for (const client of clients) client.terminate();
    for (const socket of live.sockets.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => live.sockets.close(() => resolve()));
    await app.closeMcp();
    await repository.close();
  }
});
