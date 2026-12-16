import { isIP, SocketAddress, type Socket } from "node:net";
import { ServiceError } from "../canvas/errors.js";

export type LiveAuthOptions = {
  maxPending?: number;
  maxPerAddress?: number;
  timeoutMs?: number;
  trustedProxy?: string;
};

function canonical(address: string) {
  const family = isIP(address) === 6 ? "ipv6" : "ipv4";
  return new SocketAddress({ address, family }).address.replace(/^::ffff:/, "");
}

export function pendingConnections({ maxPending = 128, maxPerAddress = 8, timeoutMs = 2_000, trustedProxy }: LiveAuthOptions = {}) {
  if (trustedProxy && !isIP(trustedProxy)) throw new Error("LIVE_TRUSTED_PROXY must be a single IP address");
  const proxy = trustedProxy ? canonical(trustedProxy) : undefined;
  const counts = new Map<string, number>();
  let total = 0;

  // Reserve synchronously before upgrade. A failed upgrade may never reach
  // Hono's onOpen/onClose, so tie the reservation to the TCP connection.
  return (transport: Socket | undefined, realIp?: string) => {
    if (!transport?.remoteAddress) throw new ServiceError(400, "Live connection required");
    const peer = canonical(transport.remoteAddress);
    const address = peer === proxy && realIp && isIP(realIp) ? canonical(realIp) : peer;
    const count = counts.get(address) ?? 0;
    if (total >= maxPending) throw new ServiceError(503, "Too many pending connections");
    if (count >= maxPerAddress) throw new ServiceError(429, "Too many pending connections from this address");
    counts.set(address, count + 1);
    total++;
    const socket = transport;
    let pending = true;
    let bytes = 0;
    const deadline = setTimeout(() => socket.destroy(), timeoutMs);
    socket.once("close", release);

    function release() {
      if (!pending) return;
      pending = false;
      clearTimeout(deadline);
      socket.off("close", release);
      socket.off("data", limitBytes);
      total--;
      const remaining = counts.get(address)! - 1;
      if (remaining) counts.set(address, remaining);
      else counts.delete(address);
    }

    // Run after ws processes each read. A valid first message releases the
    // budget synchronously, even if the same read contains later messages.
    // Incomplete/fragmented messages can retain at most 1 KiB plus one read,
    // not the full authenticated scene payload. Include control frames too.
    function limitBytes(chunk: Buffer) {
      bytes += chunk.length;
      if (pending && bytes > 1024) socket.destroy();
    }

    return {
      watch() { socket.on("data", limitBytes); },
      release,
      // Flush the close code without waiting for a peer close handshake.
      reject() { socket.destroySoon(); },
    };
  };
}
