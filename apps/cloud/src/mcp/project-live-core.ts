// Logic of the ProjectLive Durable Object (one per Organization): hibernating WebSockets that stream the Organization's
// redacted activity feed, ephemeral tool.start presence, and 5-minute session revalidation. This file never imports
// "cloudflare:workers" (project-live.ts holds the thin DurableObject subclass), so it loads under node for tests.
// D1 stays the source of truth: nothing here is persisted except the Organization id and in-flight calls.
import { latestSeq, readEvents, type FeedEvent } from "./activity-feed.ts";

export const MAX_SOCKETS = 50;
export const MAX_SOCKETS_PER_SESSION = 5;
export const REPLAY_PAGE = 100;
export const REPLAY_PAGES = 5;
export const TAIL_EVENTS = 50;
export const CALL_TTL_MS = 120_000;
export const ALARM_MS = 5 * 60 * 1000;
const IDLE_MS = 12 * 60 * 60 * 1000;
const ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_LABEL = 60;
const MAX_FIELD = 100;
const ORG_KEY = "org";
const CALL_PREFIX = "call:";

export const HEADER_ORG = "x-fp-live-org";
export const HEADER_SESSION = "x-fp-live-session";
export const HEADER_CONNECTION = "x-fp-live-connection";

export type LiveCall = { call_id: string; tool: string; actor_label: string | null; project_id: string; at: string };
export type ToolStartInput = LiveCall;
export type NotifyInput = { seq: number; call_id?: string };

export type LiveFrame =
  | { type: "events"; events: FeedEvent[]; latest_seq: number }
  | { type: "gap"; latest_seq: number }
  | { type: "reset" }
  | ({ type: "tool.start" } & LiveCall)
  | { type: "tool.done"; call_id: string }
  | { type: "presence"; calls: LiveCall[] };

type Attachment = { sessionId: string; cfConnectionId: string; orgId: string; sentSeq: number };

type LiveSocket = {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
};

export type LiveState = {
  getWebSockets(): LiveSocket[];
  acceptWebSocket(ws: LiveSocket): void;
  storage: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
    list<T = unknown>(options: { prefix: string }): Promise<Map<string, T>>;
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number): Promise<void>;
  };
};

export type LiveEnv = { DB: D1Database; TOKEN_ENCRYPTION_KEY?: string };

export type LiveOptions = {
  now?: () => number;
  /** Creates the client/server pair of a WebSocket (workerd's WebSocketPair), injected so tests need no workerd. */
  createPair: () => { client: LiveSocket; server: LiveSocket };
};

function json(error: string, status: number): Response {
  return Response.json({ error }, { status });
}

function parseSince(value: string | null): number | null {
  if (value === null) return 0;
  return /^\d{1,15}$/.test(value) ? Number(value) : null;
}

function capped(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, max).trim();
  return cleaned || null;
}

export class ProjectLiveCore {
  private readonly ctx: LiveState;
  private readonly env: LiveEnv;
  private readonly options: LiveOptions;
  private running: Promise<void> | null = null;
  private hint = 0;

  constructor(ctx: LiveState, env: LiveEnv, options: LiveOptions) {
    this.ctx = ctx;
    this.env = env;
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /** Internal route: only the Worker (connect.ts) can reach it, and it sets the org and session headers itself. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return json("upgrade_required", 426);
    const orgId = request.headers.get(HEADER_ORG);
    const sessionId = request.headers.get(HEADER_SESSION);
    const cfConnectionId = request.headers.get(HEADER_CONNECTION);
    if (!orgId || !sessionId || !cfConnectionId) return json("invalid_input", 400);
    const since = parseSince(new URL(request.url).searchParams.get("since"));
    if (since === null) return json("invalid_input", 400);

    await this.ctx.storage.put(ORG_KEY, orgId);
    const { client, server } = this.options.createPair();
    const open = this.ctx.getWebSockets();
    const overCap =
      open.length >= MAX_SOCKETS || open.filter((ws) => (ws.deserializeAttachment() as Attachment | null)?.sessionId === sessionId).length >= MAX_SOCKETS_PER_SESSION;
    this.ctx.acceptWebSocket(server);
    if (overCap) {
      server.close(4429, "too_many_sockets");
      return this.upgraded(client);
    }
    const attachment: Attachment = { sessionId, cfConnectionId, orgId, sentSeq: 0 };
    server.serializeAttachment(attachment);
    const replayed = await this.replay(server, attachment, orgId, since);
    console.log(`live_accept replayed=${replayed.events} pages=${replayed.pages} gap=${replayed.gap ? 1 : 0}`);
    await this.send(server, { type: "presence", calls: await this.calls() });
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(this.now() + ALARM_MS);
    return this.upgraded(client);
  }

  /** Overridden by the DurableObject subclass, which owns the 101 response (Response with a webSocket is workerd-only). */
  upgraded: (client: LiveSocket) => Response = () => new Response(null, { status: 101 });

  /** Returns counts only, for the `live_accept` log: events sent, pages read, and whether the replay ended in a gap frame. */
  private async replay(ws: LiveSocket, attachment: Attachment, orgId: string, since: number): Promise<{ events: number; pages: number; gap: boolean }> {
    const latest = await latestSeq(this.env.DB, orgId);
    if (since > latest) {
      this.setCursor(ws, attachment, latest);
      await this.send(ws, { type: "reset" });
      return { events: 0, pages: 0, gap: false };
    }
    if (since === 0) {
      const { events } = await readEvents(this.env.DB, this.env.TOKEN_ENCRYPTION_KEY, orgId, 0, TAIL_EVENTS);
      this.setCursor(ws, attachment, latest);
      if (events.length) await this.send(ws, { type: "events", events, latest_seq: latest });
      return { events: events.length, pages: 1, gap: false };
    }
    let cursor = since;
    let sent = 0;
    for (let page = 0; page < REPLAY_PAGES; page++) {
      const { events, hasMore } = await readEvents(this.env.DB, this.env.TOKEN_ENCRYPTION_KEY, orgId, cursor, REPLAY_PAGE);
      if (events.length) {
        cursor = events[events.length - 1]!.seq;
        sent += events.length;
        await this.send(ws, { type: "events", events, latest_seq: latest });
      }
      if (!hasMore) {
        this.setCursor(ws, attachment, Math.max(cursor, since));
        return { events: sent, pages: page + 1, gap: false };
      }
    }
    this.setCursor(ws, attachment, latest);
    await this.send(ws, { type: "gap", latest_seq: latest });
    return { events: sent, pages: REPLAY_PAGES, gap: true };
  }

  private setCursor(ws: LiveSocket, attachment: Attachment, sentSeq: number): void {
    attachment.sentSeq = sentSeq;
    ws.serializeAttachment(attachment);
  }

  private async send(ws: LiveSocket, frame: LiveFrame): Promise<void> {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // A socket that fails to send is dead; the close handler or the alarm removes it.
    }
  }

  private async calls(): Promise<LiveCall[]> {
    const stored = await this.ctx.storage.list<LiveCall & { expires: number }>({ prefix: CALL_PREFIX });
    const now = this.now();
    const live: LiveCall[] = [];
    for (const [key, value] of stored) {
      if (value.expires <= now) {
        await this.ctx.storage.delete(key);
        continue;
      }
      live.push({ call_id: value.call_id, tool: value.tool, actor_label: value.actor_label, project_id: value.project_id, at: value.at });
    }
    return live;
  }

  /** RPC: a write committed up to `seq`. Coalesced: one D1 read serves every socket, then one broadcast. */
  async notify(input: NotifyInput): Promise<void> {
    if (Number.isFinite(input.seq)) this.hint = Math.max(this.hint, input.seq);
    if (!this.running) {
      this.running = this.flush().finally(() => {
        this.running = null;
      });
    }
    await this.running;
    const callId = capped(input.call_id, MAX_FIELD);
    if (callId) {
      await this.ctx.storage.delete(CALL_PREFIX + callId);
      this.broadcast({ type: "tool.done", call_id: callId });
    }
  }

  private async flush(): Promise<void> {
    const orgId = await this.ctx.storage.get<string>(ORG_KEY);
    if (!orgId) return;
    while (true) {
      const sockets = this.ctx.getWebSockets().map((ws) => ({ ws, attachment: ws.deserializeAttachment() as Attachment | null })).filter((s) => s.attachment);
      if (!sockets.length) return;
      const from = Math.min(...sockets.map((s) => s.attachment!.sentSeq));
      if (from >= this.hint) return;
      const { events, hasMore } = await readEvents(this.env.DB, this.env.TOKEN_ENCRYPTION_KEY, orgId, from, REPLAY_PAGE);
      if (!events.length) return;
      const last = events[events.length - 1]!.seq;
      for (const { ws, attachment } of sockets) {
        const fresh = events.filter((event) => event.seq > attachment!.sentSeq);
        if (fresh.length) await this.send(ws, { type: "events", events: fresh, latest_seq: hasMore ? last : Math.max(last, this.hint) });
        this.setCursor(ws, attachment!, Math.max(attachment!.sentSeq, last));
      }
      if (!hasMore) return;
    }
  }

  /** RPC: a write tool began. Stored for 120 s (hibernation drops memory) and broadcast; never persisted to D1. */
  async toolStart(input: ToolStartInput): Promise<void> {
    const callId = capped(input.call_id, MAX_FIELD);
    const tool = capped(input.tool, MAX_FIELD);
    const projectId = capped(input.project_id, MAX_FIELD);
    if (!callId || !tool || !projectId) return;
    const call: LiveCall = { call_id: callId, tool, actor_label: capped(input.actor_label, MAX_LABEL), project_id: projectId, at: capped(input.at, MAX_FIELD) ?? new Date(this.now()).toISOString() };
    await this.ctx.storage.put(CALL_PREFIX + callId, { ...call, expires: this.now() + CALL_TTL_MS });
    this.broadcast({ type: "tool.start", ...call });
  }

  private broadcast(frame: LiveFrame): void {
    const message = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
      } catch {
        // Dead socket: removed by its close event or the next alarm.
      }
    }
  }

  /** Hibernation handler: the only legal inbound frame is the ping that setWebSocketAutoResponse answers without waking us. */
  webSocketMessage(ws: LiveSocket): void {
    ws.close(1003, "unsupported_data");
  }

  webSocketClose(ws: LiveSocket, code: number): void {
    try {
      ws.close(code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015 ? code : 1000, "closed");
    } catch {
      // Already closed.
    }
  }

  /** RPC: runs the alarm check at once (after a member is removed or leaves), so their sockets close now instead of within 5 minutes. */
  async revalidate(): Promise<void> {
    await this.alarm();
  }

  /** Revalidates every attached session; closes failures with 4401 and re-arms only while sockets remain. */
  async alarm(): Promise<void> {
    let remaining = 0;
    let total = 0;
    for (const ws of this.ctx.getWebSockets()) {
      total += 1;
      const attachment = ws.deserializeAttachment() as Attachment | null;
      if (attachment && (await this.sessionValid(attachment))) {
        remaining += 1;
        continue;
      }
      try {
        ws.close(4401, "session_invalid");
      } catch {
        // Already closed.
      }
    }
    await this.calls();
    console.log(`live_alarm sockets=${total} closed=${total - remaining}`);
    if (remaining > 0) await this.ctx.storage.setAlarm(this.now() + ALARM_MS);
  }

  private async sessionValid(attachment: Attachment): Promise<boolean> {
    // A socket accepted before attachments carried orgId cannot be checked; closing it makes the client reconnect with one.
    if (!attachment.orgId) return false;
    const row = await this.env.DB
      .prepare(
        `SELECT c.created_at, c.updated_at
           FROM connections c
           JOIN cf_connections f ON f.id = c.cf_connection_id AND f.revoked_at IS NULL
           JOIN memberships m ON m.org_id = ? AND m.account_id = f.owner_account_id
          WHERE c.id = ? AND c.cf_connection_id = ?
            AND COALESCE(
                  CASE WHEN c.active_org_id IS NOT NULL
                        AND EXISTS (SELECT 1 FROM memberships am WHERE am.org_id = c.active_org_id AND am.account_id = f.owner_account_id)
                       THEN c.active_org_id END,
                  (SELECT o.id FROM organizations o WHERE o.personal_for_account_id = f.owner_account_id)) = ?`,
      )
      .bind(attachment.orgId, attachment.sessionId, attachment.cfConnectionId, attachment.orgId)
      .first<{ created_at: string; updated_at: string }>();
    if (!row) return false;
    const created = Date.parse(row.created_at);
    const updated = Date.parse(row.updated_at);
    const now = this.now();
    return !Number.isNaN(created) && !Number.isNaN(updated) && now - created <= ABSOLUTE_MS && now - updated <= IDLE_MS;
  }
}
