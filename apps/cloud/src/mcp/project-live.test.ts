import { createFakeD1, type SqliteDb } from "./fake-d1.ts";
import { ALARM_MS, CALL_TTL_MS, HEADER_CONNECTION, HEADER_ORG, HEADER_SESSION, MAX_SOCKETS, MAX_SOCKETS_PER_SESSION, ProjectLiveCore } from "./project-live-core.ts";

const cases: [string, () => Promise<void> | void][] = [];
function test(name: string, fn: () => Promise<void> | void): void {
  cases.push([name, fn]);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const NOW = new Date().toISOString();

class FakeSocket {
  sent: Record<string, unknown>[] = [];
  closed: { code: number; reason: string } | null = null;
  attachment: unknown = null;
  send(message: string): void {
    this.sent.push(JSON.parse(message) as Record<string, unknown>);
  }
  close(code = 1000, reason = ""): void {
    this.closed = { code, reason };
  }
  serializeAttachment(value: unknown): void {
    this.attachment = JSON.parse(JSON.stringify(value));
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

function world() {
  const { db, sqlite } = createFakeD1();
  sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct', 'a@x.com', '${NOW}')`);
  sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org', 'org', '${NOW}', 'acct')`);
  sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org', 'acct', 'owner', '${NOW}')`);
  sqlite.exec(
    `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at)
     VALUES ('conn', 'acct', 'u', 'cfa', 'enc', 's', '${NOW}', '${NOW}')`,
  );
  sqlite.exec(
    `INSERT INTO connections (id, account_id, refresh_token, cf_connection_id, created_at, updated_at) VALUES ('sess-1', 'cfa', 'rt', 'conn', '${NOW}', '${NOW}')`,
  );
  const sockets: FakeSocket[] = [];
  const store = new Map<string, unknown>();
  let alarm: number | null = null;
  const clock = { now: Date.now() };
  const state = {
    getWebSockets: () => sockets.filter((socket) => !socket.closed || socket.closed.code === 0),
    acceptWebSocket: (ws: unknown) => void sockets.push(ws as FakeSocket),
    storage: {
      get: async <T>(key: string) => store.get(key) as T | undefined,
      put: async (key: string, value: unknown) => void store.set(key, value),
      delete: async (key: string) => store.delete(key),
      list: async <T>({ prefix }: { prefix: string }) => new Map([...store].filter(([key]) => key.startsWith(prefix)) as [string, T][]),
      getAlarm: async () => alarm,
      setAlarm: async (time: number) => void (alarm = time),
    },
  };
  // A socket closed by the DO leaves getWebSockets (as in workerd).
  state.getWebSockets = () => sockets.filter((socket) => socket.closed === null);
  let reads = 0;
  const counted = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          if (/FROM activity a/.test(sql)) reads += 1;
          return target.prepare(sql);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const core = new ProjectLiveCore(state, { DB: counted }, {
    now: () => clock.now,
    createPair: () => {
      const server = new FakeSocket();
      return { client: new FakeSocket(), server };
    },
  });
  core.upgraded = () => ({ status: 101 }) as Response;
  const connect = async (query = "", session = "sess-1", conn = "conn") => {
    const response = await core.fetch(
      new Request(`https://do/live${query}`, { headers: { upgrade: "websocket", [HEADER_ORG]: "org", [HEADER_SESSION]: session, [HEADER_CONNECTION]: conn } }),
    );
    return { response, socket: sockets[sockets.length - 1]! };
  };
  const addActivity = (from: number, to: number) => {
    for (let seq = from; seq <= to; seq++) {
      sqlite
        .prepare(
          `INSERT INTO activity (id, org_id, seq, actor_kind, actor_client_id, actor_label, event, tool, summary, created_at)
           VALUES (?, 'org', ?, 'agent', 'client-secret', 'Claude', 'tool.end', 'projects.create', ?, ?)`,
        )
        .run(`a-${seq}`, seq, `event ${seq}`, NOW);
    }
  };
  return { core, sqlite, sockets, store, clock, connect, addActivity, reads: () => reads, alarm: () => alarm };
}

const seqs = (socket: FakeSocket) => socket.sent.filter((frame) => frame.type === "events").flatMap((frame) => (frame.events as { seq: number }[]).map((event) => event.seq));

test("replay: pages from since, then presence; frames carry no org or client ids", async () => {
  const w = world();
  w.addActivity(1, 130);
  const { response, socket } = await w.connect("?since=10");
  assertEqual(response.status, 101, "upgraded");
  assertEqual(seqs(socket), Array.from({ length: 120 }, (_, i) => i + 11), "seqs 11..130");
  assertEqual(socket.sent[socket.sent.length - 1], { type: "presence", calls: [] }, "presence last");
  const text = JSON.stringify(socket.sent);
  assertEqual([/org_id/.test(text), /actor_client_id/.test(text), /client-secret/.test(text)], [false, false, false], "no ids on the wire");
  assertEqual((socket.attachment as { sentSeq: number }).sentSeq, 130, "cursor");
});

test("replay: more than 5 pages behind sends gap with latest_seq", async () => {
  const w = world();
  w.addActivity(1, 700);
  const { socket } = await w.connect("?since=1");
  assertEqual(seqs(socket).length, 500, "five pages");
  assertEqual(socket.sent.find((frame) => frame.type === "gap"), { type: "gap", latest_seq: 700 }, "gap");
  assertEqual((socket.attachment as { sentSeq: number }).sentSeq, 700, "cursor jumps to latest");
});

test("replay: exactly 5 full pages with nothing more is not a gap", async () => {
  const w = world();
  w.addActivity(1, 501);
  const { socket } = await w.connect("?since=1");
  assertEqual([seqs(socket).length, socket.sent.some((frame) => frame.type === "gap")], [500, false], "500 rows, no gap");
});

test("replay: since beyond latest sends reset", async () => {
  const w = world();
  w.addActivity(1, 3);
  const { socket } = await w.connect("?since=99");
  assertEqual(socket.sent[0], { type: "reset" }, "reset");
  assertEqual((socket.attachment as { sentSeq: number }).sentSeq, 3, "cursor at latest");
});

test("replay: since=0 sends the newest 50", async () => {
  const w = world();
  w.addActivity(1, 80);
  const { socket } = await w.connect("");
  assertEqual(seqs(socket), Array.from({ length: 50 }, (_, i) => i + 31), "tail 31..80");
});

test("replay: a bad since is refused before accepting", async () => {
  const w = world();
  const { response } = await w.connect("?since=-1");
  assertEqual(response.status, 400, "status");
  assertEqual(w.sockets.length, 0, "no socket");
});

test("notify coalesces concurrent pokes into one read and one broadcast", async () => {
  const w = world();
  w.addActivity(1, 2);
  const { socket } = await w.connect("?since=2");
  w.addActivity(3, 4);
  const before = w.reads();
  await Promise.all([w.core.notify({ seq: 3 }), w.core.notify({ seq: 4 }), w.core.notify({ seq: 4 })]);
  const frames = socket.sent.filter((frame) => frame.type === "events");
  assertEqual(frames.length, 1, "one broadcast");
  assertEqual(seqs(socket), [3, 4], "both rows once");
  assertEqual(w.reads() - before, 1, "one D1 read");
  await w.core.notify({ seq: 4 });
  assertEqual(seqs(socket), [3, 4], "no duplicates on a repeat poke");
});

test("notify with a call_id sends tool.done and drops the in-flight call", async () => {
  const w = world();
  const { socket } = await w.connect("");
  await w.core.toolStart({ call_id: "c1", tool: "resources.attach", actor_label: "Claude", project_id: "p1", at: NOW });
  assertEqual(socket.sent[socket.sent.length - 1], { type: "tool.start", call_id: "c1", tool: "resources.attach", actor_label: "Claude", project_id: "p1", at: NOW }, "start frame");
  w.addActivity(1, 1);
  await w.core.notify({ seq: 1, call_id: "c1" });
  assertEqual(socket.sent[socket.sent.length - 1], { type: "tool.done", call_id: "c1" }, "done frame");
  const late = await w.connect("");
  assertEqual(late.socket.sent[late.socket.sent.length - 1], { type: "presence", calls: [] }, "presence empty after done");
});

test("presence lists in-flight calls and drops them after 120 s", async () => {
  const w = world();
  await w.core.toolStart({ call_id: "c1", tool: "previews.delete", actor_label: "Claude", project_id: "p1", at: NOW });
  const first = await w.connect("");
  assertEqual((first.socket.sent[first.socket.sent.length - 1]!.calls as unknown[]).length, 1, "in flight");
  w.clock.now += CALL_TTL_MS + 1;
  const second = await w.connect("");
  assertEqual(second.socket.sent[second.socket.sent.length - 1], { type: "presence", calls: [] }, "expired");
  assertEqual([...w.store.keys()].filter((key) => key.startsWith("call:")), [], "expired entry deleted");
});

test("any inbound frame closes 1003", () => {
  const w = world();
  const socket = new FakeSocket();
  w.core.webSocketMessage(socket);
  assertEqual(socket.closed, { code: 1003, reason: "unsupported_data" }, "closed");
});

test("alarm: armed on connect, re-armed while sockets remain, stops when none", async () => {
  const w = world();
  const { socket } = await w.connect("");
  assertEqual(w.alarm(), w.clock.now + ALARM_MS, "armed");
  w.clock.now += ALARM_MS;
  await w.core.alarm();
  assertEqual([socket.closed, w.alarm()], [null, w.clock.now + ALARM_MS], "valid session kept, re-armed");
  w.sqlite.exec("DELETE FROM connections");
  const rearmed = w.alarm();
  await w.core.alarm();
  assertEqual(socket.closed, { code: 4401, reason: "session_invalid" }, "closed 4401");
  assertEqual(w.alarm(), rearmed, "not re-armed with no sockets");
});

test("sessionValid fails after the session switches org or the membership is lost", async () => {
  const w = world();
  w.sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('other', 'o@x.com', '${NOW}')`);
  w.sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org-2', 'two', '${NOW}', 'other')`);
  w.sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-2', 'other', 'owner', '${NOW}'), ('org-2', 'acct', 'member', '${NOW}')`);
  const { socket: kept } = await w.connect("");
  assertEqual((kept.attachment as { orgId: string }).orgId, "org", "attachment carries orgId");
  w.sqlite.exec(`UPDATE connections SET active_org_id = 'org'`);
  await w.core.alarm();
  assertEqual(kept.closed, null, "active org equal to the DO's org stays open");

  w.sqlite.exec(`UPDATE connections SET active_org_id = 'org-2'`);
  await w.core.alarm();
  assertEqual(kept.closed?.code, 4401, "switched org closes 4401");

  const v = world();
  const { socket: stale } = await v.connect("");
  v.sqlite.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('org-elsewhere', 'e', '${NOW}')`);
  v.sqlite.exec(`UPDATE connections SET active_org_id = 'org-elsewhere'`);
  await v.core.alarm();
  assertEqual(stale.closed, null, "a stale active_org_id falls back to the personal org, which is the DO's org");

  const x = world();
  const { socket: lost } = await x.connect("");
  x.sqlite.exec(`DELETE FROM memberships WHERE org_id = 'org' AND account_id = 'acct'`);
  await x.core.alarm();
  assertEqual(lost.closed?.code, 4401, "lost membership closes 4401");
});

test("revalidate closes a removed member's socket at once and leaves valid ones", async () => {
  const w = world();
  w.sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('m', 'm@x.com', '${NOW}')`);
  w.sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org-m', 'm', '${NOW}', 'm')`);
  w.sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-m', 'm', 'owner', '${NOW}'), ('org', 'm', 'member', '${NOW}')`);
  w.sqlite.exec(`INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at) VALUES ('conn-m', 'm', 'um', 'cfm', 'e', 's', '${NOW}', '${NOW}')`);
  w.sqlite.exec(`INSERT INTO connections (id, account_id, refresh_token, cf_connection_id, active_org_id, created_at, updated_at) VALUES ('sess-m', 'cfm', 'rt', 'conn-m', 'org', '${NOW}', '${NOW}')`);
  const { socket: owner } = await w.connect("");
  const { socket: member } = await w.connect("", "sess-m", "conn-m");
  await w.core.revalidate();
  assertEqual([owner.closed, member.closed], [null, null], "both valid before removal");
  w.sqlite.exec(`DELETE FROM memberships WHERE org_id = 'org' AND account_id = 'm'`);
  const before = w.clock.now;
  await w.core.revalidate();
  assertEqual([owner.closed, member.closed?.code], [null, 4401], "removed member closed now, owner kept");
  assertEqual(w.clock.now, before, "no waiting for the 5 minute alarm");
});

async function captureLog<T>(fn: () => Promise<T>): Promise<string[]> {
  const lines: string[] = [];
  const real = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.log = real;
  }
  return lines.filter((line) => line.startsWith("live_"));
}

test("live_accept logs counts only: replayed events, pages, gap", async () => {
  const w = world();
  w.addActivity(1, 130);
  assertEqual(await captureLog(() => w.connect("?since=10")), ["live_accept replayed=120 pages=2 gap=0"], "paged replay");
  assertEqual(await captureLog(() => w.connect("")), ["live_accept replayed=50 pages=1 gap=0"], "since=0 tail");
  assertEqual(await captureLog(() => w.connect("?since=99999")), ["live_accept replayed=0 pages=0 gap=0"], "reset");
  const g = world();
  g.addActivity(1, 700);
  assertEqual(await captureLog(() => g.connect("?since=1")), ["live_accept replayed=500 pages=5 gap=1"], "gap");
});

test("live_alarm logs socket and closed counts only", async () => {
  const w = world();
  await w.connect();
  await w.connect("", "gone-session");
  assertEqual(await captureLog(() => w.core.alarm()), ["live_alarm sockets=2 closed=1"], "one valid, one closed");
  assertEqual(await captureLog(() => w.core.alarm()), ["live_alarm sockets=1 closed=0"], "closed socket left the list");
});

test("alarm closes 4401 for a revoked connection, a changed connection and an idle-expired session", async () => {
  const w = world();
  const { socket: revoked } = await w.connect("");
  w.sqlite.exec(`UPDATE cf_connections SET revoked_at = '${NOW}'`);
  await w.core.alarm();
  assertEqual(revoked.closed?.code, 4401, "revoked");

  const v = world();
  const { socket: changed } = await v.connect("", "sess-1", "other-conn");
  await v.core.alarm();
  assertEqual(changed.closed?.code, 4401, "cf_connection_id changed");

  const x = world();
  const { socket: idle } = await x.connect("");
  x.clock.now += 13 * 60 * 60 * 1000;
  await x.core.alarm();
  assertEqual(idle.closed?.code, 4401, "idle limit");

  const y = world();
  const { socket: absolute } = await y.connect("");
  y.sqlite.exec(`UPDATE connections SET created_at = '2000-01-01T00:00:00.000Z'`);
  await y.core.alarm();
  assertEqual(absolute.closed?.code, 4401, "absolute limit");
});

test("caps: the 6th socket of a session and the 51st of the org get 4429", async () => {
  const w = world();
  for (let i = 0; i < MAX_SOCKETS_PER_SESSION; i++) assertEqual((await w.connect("")).socket.closed, null, `session socket ${i + 1} open`);
  assertEqual((await w.connect("")).socket.closed?.code, 4429, "session cap");

  const v = world();
  for (let i = 0; i < MAX_SOCKETS; i++) {
    v.sqlite.exec(`INSERT INTO connections (id, account_id, refresh_token, cf_connection_id, created_at, updated_at) VALUES ('s-${i}', 'cfa', 'rt', 'conn', '${NOW}', '${NOW}')`);
    assertEqual((await v.connect("", `s-${i}`)).socket.closed, null, `org socket ${i + 1} open`);
  }
  const over = await v.connect("", "sess-1");
  assertEqual(over.socket.closed?.code, 4429, "org cap");
  assertEqual(over.socket.sent.length, 0, "refused socket receives nothing");
});

test("no Cloudflare fetch is made", async () => {
  const w = world();
  const real = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("unexpected Cloudflare call");
  }) as typeof fetch;
  try {
    w.addActivity(1, 2);
    await w.connect("?since=0");
    await w.core.notify({ seq: 2 });
    await w.core.alarm();
  } finally {
    globalThis.fetch = real;
  }
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("project-live tests passed");
