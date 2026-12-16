import { pendingConnections, type LiveAuthOptions } from "./pending-auth.js";
import { upgradeWebSocket } from "@hono/node-server";
import type { MiddlewareHandler } from "hono";
import type { WSContext } from "hono/ws";
import type { WebSocket } from "ws";
import { developmentContext, type OperationContext } from "../auth/context.js";
import type { ConnectionTickets } from "../auth/tickets.js";
import { z, ZodError } from "zod";
import { clientMessageSchema } from "../../shared/live.js";
import type { ServerMessage } from "../../shared/live.js";
import { ServiceError } from "../canvas/errors.js";
import type { CanvasService } from "../canvas/service.js";
import type { HttpEnv } from "../http/types.js";

const authMessage = z.strictObject({ type: z.literal("auth"), ticket: z.string() });
const maxPendingMessages = 64;
const maxPendingBytes = 32 * 1024 * 1024;

function send(socket: WSContext, message: ServerMessage) {
  const raw = socket.raw as WebSocket | undefined;
  if (raw?.readyState !== 1) return;
  if (raw.bufferedAmount > 32 * 1024 * 1024) {
    socket.close(1013, "Client is too slow; reconnect for a snapshot");
    return;
  }
  socket.send(JSON.stringify(message));
}

export function liveCanvasRoute(service: CanvasService, tickets?: ConnectionTickets, options?: LiveAuthOptions): MiddlewareHandler<HttpEnv> {
  const reserve = pendingConnections(options);
  return async (c, next) => {
    const origin = c.req.header("origin");
    if (!origin) throw new ServiceError(403, "WebSocket Origin is required");
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") throw new ServiceError(400, "WebSocket upgrade required");
    if (c.req.query("ticket") !== undefined) throw new ServiceError(400, "URL tickets are not supported");
    if (tickets && c.req.header("authorization")) throw new ServiceError(401, "Authenticate in the first message");
    const id = c.req.param("id")!;
    if (!tickets) await service.getMetadata(developmentContext, id);
    let context: OperationContext | undefined;
    const pending = tickets ? reserve(c.env?.incoming?.socket, c.req.header("x-real-ip")) : undefined;
    let editor: Awaited<ReturnType<CanvasService["openLiveSession"]>> | undefined;
    const initialization = new AbortController();
    let closed = false;
    let ready: Promise<unknown> = Promise.resolve();
    let messages: Promise<unknown> = Promise.resolve();
    let pendingMessages = 0;
    let pendingBytes = 0;
    const cleanup = () => { closed = true; initialization.abort(); editor?.close(); };
    function start(socket: WSContext, context: OperationContext) {
      ready = service.openLiveSession(context, id, {
        snapshot: (canvas, comments) => { if (!closed) send(socket, { type: "snapshot", canvas, comments }); },
        update: update => send(socket, { type: "update", update }),
        comments: state => send(socket, { type: "comments", state }),
        metadata: metadata => send(socket, { type: "metadata", metadata }),
        deleted: () => {
          try { send(socket, { type: "deleted", canvasId: id }); }
          finally { cleanup(); socket.close(1008, "Canvas deleted"); }
        },
      }, initialization.signal).then(session => {
        editor = session;
        if (closed) session.close();
      }).catch(() => { cleanup(); socket.close(1008, "Canvas unavailable"); });
    }
    return upgradeWebSocket(() => ({
      onOpen(_event, socket) {
        if (!pending) {
          context = developmentContext;
          start(socket, context);
          return;
        }
        pending.watch();
      },
      onMessage(event, socket) {
        if (closed) return;
        if (!context) {
          if (!pending || !tickets) return socket.close(4401, "Live authentication required");
          try {
            if (typeof event.data !== "string" || Buffer.byteLength(event.data) > 256) {
              throw new Error("Invalid auth message");
            }
            const { ticket } = authMessage.parse(JSON.parse(event.data));
            context = tickets.consume(ticket, id, origin);
          } catch {
            closed = true;
            socket.close(4401, "Live authentication failed");
            pending.reject();
            return;
          }
          pending.release();
          start(socket, context);
          return;
        }
        const principal = context;
        // Reject binary input immediately rather than retaining it in the queue.
        if (typeof event.data !== "string") {
          send(socket, { type: "error", status: 400, message: "Text JSON messages only" });
          return;
        }
        const data = event.data;
        const bytes = Buffer.byteLength(data);
        // Include the in-flight message, including during room initialization.
        if (pendingMessages >= maxPendingMessages || pendingBytes + bytes > maxPendingBytes) {
          cleanup();
          socket.close(1013, "Too many pending messages; reconnect for a snapshot");
          return;
        }
        pendingMessages++;
        pendingBytes += bytes;
        messages = messages.then(async () => {
          try {
            await ready;
            if (closed) return;
            let requestId: string | undefined;
            try {
              let body: unknown;
              try { body = JSON.parse(data) as unknown; }
              catch { throw new ServiceError(400, "Invalid JSON"); }
              const message = clientMessageSchema.parse(body);
              if (message.type === "selection") { await editor?.setSelection(message.elementIds); return; }
              requestId = message.requestId;
              const update = await service.mutate(principal, id, message.mutation);
              send(socket, { type: "ack", requestId, update });
            } catch (error) {
              const status = error instanceof ServiceError ? error.status : error instanceof ZodError ? 400 : 500;
              send(socket, { type: "error", ...(requestId ? { requestId } : {}), status,
                message: error instanceof ServiceError ? error.message : status === 400 ? "Invalid live message" : "Live operation failed" });
            }
          } finally {
            pendingMessages--;
            pendingBytes -= bytes;
          }
        }).catch(() => {
          cleanup();
          socket.close(1011, "Live operation failed");
        });
      },
      onClose() { cleanup(); },
      onError() { cleanup(); },
    }), { onError: cleanup })(c, next);
  };
}
