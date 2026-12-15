import { ProtocolError, type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { Actor } from '../domain/core.ts';
import { EVENTS_EXTENSION_ID, EventsError, type EventSubscriptions } from '../webhooks/events.ts';

/**
 * The MCP Events extension (SEP-3415) over MCP: events/list, events/poll, events/stream, events/subscribe and
 * events/unsubscribe (#544). The rules live in `EventSubscriptions`; this only maps requests and errors.
 *
 * The capability is announced in both forms in use: the SEP's `extensions` entry, and the top-level `events` key that
 * ChatGPT's guide reads. A client that reads either one finds it.
 */
export function registerEvents(mcp: McpServer, events: EventSubscriptions, actorOf: () => Actor): void {
  const server = mcp.server;
  const args = z.record(z.string(), z.unknown()).optional();
  const cursor = z.string().max(100).nullable().optional();
  const name = z.string().min(1).max(100);
  const maxAge = z.number().int().min(0).optional();

  // A failure is the extension's JSON-RPC error with its code and data, not a tool result.
  const guard = <P, R>(fn: (params: P, ctx: Ctx) => R | Promise<R>) => async (params: P, ctx: Ctx): Promise<R> => {
    try {
      return await fn(params, ctx);
    } catch (e) {
      if (e instanceof EventsError) throw new ProtocolError(e.code, e.message, e.data);
      throw e;
    }
  };
  type Ctx = { mcpReq: { id: string | number; signal: AbortSignal; notify: (n: { method: string; params?: Record<string, unknown> }) => Promise<void> }; http?: { authInfo?: { expiresAt?: number } } };

  server.setRequestHandler('events/list', { params: z.object({ cursor: z.string().optional() }).loose().optional() }, guard(() => events.list()));
  server.setRequestHandler(
    'events/poll',
    { params: z.object({ name, arguments: args, cursor, maxAgeMs: maxAge, maxEvents: z.number().int().min(1).optional() }).loose() },
    guard((p) => events.poll(actorOf(), p)),
  );
  server.setRequestHandler(
    'events/stream',
    { params: z.object({ name, arguments: args, cursor, maxAgeMs: maxAge, heartbeatMs: z.number().int().min(1).optional() }).loose() },
    guard((p, ctx) =>
      events.stream(actorOf(), p, {
        requestId: ctx.mcpReq.id,
        signal: ctx.mcpReq.signal,
        notify: (n) => ctx.mcpReq.notify(n),
        expiresAtMs: ctx.http?.authInfo?.expiresAt ? ctx.http.authInfo.expiresAt * 1000 : undefined,
      }),
    ),
  );
  server.setRequestHandler(
    'events/subscribe',
    {
      params: z
        .object({
          name,
          arguments: args,
          delivery: z.object({ mode: z.string().max(40), url: z.string().max(4000), secret: z.string().max(400) }).loose(),
          cursor,
          maxAgeMs: maxAge,
          ttlMs: z.number().int().min(0).nullable().optional(),
        })
        .loose(),
    },
    guard((p) => events.subscribe(actorOf(), p)),
  );
  server.setRequestHandler(
    'events/unsubscribe',
    { params: z.object({ name, arguments: args, delivery: z.object({ url: z.string().max(4000) }).loose() }).loose() },
    guard((p) => events.unsubscribe(actorOf(), p)),
  );

  server.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: { listChanged: false } }, events: {} } as never);
}
