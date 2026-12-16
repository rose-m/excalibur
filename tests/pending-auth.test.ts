import assert from "node:assert/strict";
import { once } from "node:events";
import { Socket } from "node:net";
import { test } from "node:test";
import { pendingConnections } from "../src/server/live/pending-auth.js";

function peer() {
  const socket = new Socket();
  Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
  return socket;
}

test("untrusted real-IP headers cannot split a peer's budget; fragmented input is bounded before timeout", async () => {
  const reserve = pendingConnections({ maxPerAddress: 1, trustedProxy: "192.0.2.1" });
  const first = peer();
  const next = peer();
  try {
    reserve(first, "192.0.2.2").watch();
    assert.throws(() => reserve(next, "192.0.2.3"), /Too many pending/);
    first.emit("data", Buffer.alloc(1024));
    assert.equal(first.destroyed, false);
    const closed = once(first, "close");
    first.emit("data", Buffer.alloc(1));
    assert.equal(first.destroyed, true);
    await closed;
    const pending = reserve(next);
    pending.watch();
    pending.release();
    assert.equal(next.listenerCount("data"), 0);
    assert.equal(next.destroyed, false);
  } finally {
    first.destroy();
    next.destroy();
  }
});
