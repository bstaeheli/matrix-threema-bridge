// Live smoke test (#89): drives the two dev test logins (Alice, Bob) through the Matrix client API and
// checks that each action round-trips via live Threema into the other owner's portal.
// Run: pnpm live-smoke, with the environment variables from docs/DEVELOPMENT.md set. Test identities only (live
// Threema servers). Never logs tokens or passwords.
import { createRequire } from "node:module";
import { crc32, deflateSync } from "node:zlib";

const env = process.env;
const HS = env.LIVE_SMOKE_HS ?? "http://localhost:8008";
const DB = env.LIVE_SMOKE_DB ?? "postgres://bridge:bridge_dev@localhost:5432/matrix_threema_bridge";
const TIMEOUT = Number(env.LIVE_SMOKE_TIMEOUT_MS ?? 30_000);
const RUN = `smoke-${Date.now().toString(36)}`;
const sessions: string[] = []; // tokens from password logins, logged out at the end

type Ev = {
  event_id: string;
  type: string;
  sender: string;
  content: Record<string, any>;
  redacts?: string;
};
type User = {
  name: string;
  mxid: string;
  threemaId: string;
  token: string;
  room: string;
  since?: string;
  seen: Ev[];
  receipts: { eventId: string; userId: string }[];
};

const ghost = (threemaId: string) => `@threema_${threemaId.toLowerCase()}:${new URL(HS).hostname}`;

async function api(u: { token: string } | null, method: string, path: string, body?: unknown) {
  const res = await fetch(HS + path, {
    method,
    headers: { "content-type": "application/json", ...(u ? { authorization: `Bearer ${u.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path.split("?")[0]} → ${res.status} ${json.errcode ?? ""}`);
  return json;
}

async function token(name: string, mxid: string) {
  const key = `LIVE_SMOKE_${name.toUpperCase()}`;
  if (env[`${key}_TOKEN`]) return env[`${key}_TOKEN`]!;
  const password = env[`${key}_PASSWORD`];
  if (!password) throw new Error(`missing ${key}_TOKEN or ${key}_PASSWORD`);
  const login = await api(null, "POST", "/_matrix/client/v3/login", {
    type: "m.login.password",
    identifier: { type: "m.id.user", user: mxid },
    password,
    initial_device_display_name: "live-smoke"
  });
  sessions.push(login.access_token);
  return login.access_token as string;
}

function threemaId(name: string) {
  const id = env[`LIVE_SMOKE_${name.toUpperCase()}_THREEMA_ID`];
  if (!id) throw new Error(`missing LIVE_SMOKE_${name.toUpperCase()}_THREEMA_ID`);
  return id;
}

async function portalRoom(owner: string, contact: string) {
  const pg = createRequire(new URL("../../apps/bridge/package.json", import.meta.url))("pg");
  const client = new pg.Client({ connectionString: DB });
  await client.connect();
  try {
    const { rows } = await client.query(
      "SELECT matrix_room_id FROM portals WHERE owner_matrix_user_id = $1 AND threema_conversation_id = $2",
      [owner, `contact-${contact}`]
    );
    if (rows.length !== 1) throw new Error(`no portal for ${owner} ↔ ${contact}`);
    return rows[0].matrix_room_id as string;
  } finally {
    await client.end();
  }
}

async function sync(u: User, timeout: number) {
  const filter = JSON.stringify({
    presence: { types: [] },
    account_data: { types: [] },
    room: { rooms: [u.room], timeline: { limit: 50 }, state: { types: [] }, ephemeral: { types: ["m.receipt"] } }
  });
  const qs = new URLSearchParams({ filter, timeout: String(timeout), ...(u.since ? { since: u.since } : {}) });
  const res = await api(u, "GET", `/_matrix/client/v3/sync?${qs}`);
  const room = res.rooms?.join?.[u.room];
  if (u.since) {
    u.seen.push(...(room?.timeline?.events ?? []));
    for (const e of room?.ephemeral?.events ?? []) {
      if (e.type !== "m.receipt") continue;
      for (const [eventId, r] of Object.entries<any>(e.content))
        for (const userId of Object.keys(r["m.read"] ?? {})) u.receipts.push({ eventId, userId });
    }
  }
  u.since = res.next_batch;
}

async function waitFor<T>(u: User, what: string, find: () => T | undefined): Promise<T> {
  const deadline = Date.now() + TIMEOUT;
  for (;;) {
    const hit = find();
    if (hit !== undefined) return hit;
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`timeout: ${what} not seen in ${u.name}'s portal`);
    await sync(u, Math.min(left, 5_000));
  }
}

let txn = 0;
const send = (u: User, type: string, content: unknown) =>
  api(u, "PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(u.room)}/send/${type}/${RUN}-${txn++}`, content).then(
    (r) => r.event_id as string
  );
const redact = (u: User, eventId: string) =>
  api(
    u,
    "PUT",
    `/_matrix/client/v3/rooms/${encodeURIComponent(u.room)}/redact/${encodeURIComponent(eventId)}/${RUN}-${txn++}`,
    { reason: RUN }
  ).then((r) => r.event_id as string);
const redactsOf = (e: Ev) => (e.type === "m.room.redaction" ? (e.redacts ?? e.content.redacts) : undefined);

function png(size = 16): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, 0x40)]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(Array(size).fill(row)))),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

async function main() {
  const mk = async (name: string, mxid: string, threemaId: string, contact: string): Promise<User> => ({
    name,
    mxid,
    threemaId,
    token: await token(name, mxid),
    room: await portalRoom(mxid, contact),
    seen: [],
    receipts: []
  });
  const [aliceId, bobId] = [threemaId("Alice"), threemaId("Bob")];
  const a = await mk("Alice", "@testuser:localhost", aliceId, bobId);
  const b = await mk("Bob", "@testuser2:localhost", bobId, aliceId);
  await Promise.all([sync(a, 0), sync(b, 0)]);
  console.log(`run ${RUN}: Alice ${a.room}, Bob ${b.room}, timeout ${TIMEOUT} ms`);

  // Text from `from` with body `body` as seen in `to`'s portal (sent by from's ghost).
  const arrived = (to: User, from: User, body: string, extra: (e: Ev) => boolean = () => true) =>
    waitFor(to, `"${body}"`, () =>
      to.seen.find(
        (e) =>
          e.type === "m.room.message" &&
          e.sender === ghost(from.threemaId) &&
          e.content.body?.includes(body) &&
          extra(e)
      )
    );

  const ctx: Record<string, string> = {};
  const scenarios: [string, () => Promise<void>][] = [
    [
      "1 text A→B",
      async () => {
        ctx.a1 = await send(a, "m.room.message", { msgtype: "m.text", body: `${RUN} A→B` });
        ctx.b1 = (await arrived(b, a, `${RUN} A→B`)).event_id;
      }
    ],
    [
      "2 text B→A",
      async () => {
        ctx.b2 = await send(b, "m.room.message", { msgtype: "m.text", body: `${RUN} B→A` });
        ctx.a2 = (await arrived(a, b, `${RUN} B→A`)).event_id;
      }
    ],
    [
      "3 reply A→B",
      async () => {
        ctx.a3 = await send(a, "m.room.message", {
          msgtype: "m.text",
          body: `${RUN} reply`,
          "m.relates_to": { "m.in_reply_to": { event_id: ctx.a2 } }
        });
        await arrived(b, a, `${RUN} reply`, (e) => e.content["m.relates_to"]?.["m.in_reply_to"]?.event_id === ctx.b2);
      }
    ],
    [
      "4a reaction B→A",
      async () => {
        ctx.bReact = await send(b, "m.reaction", {
          "m.relates_to": { rel_type: "m.annotation", event_id: ctx.b1, key: "👍" }
        });
        const e = await waitFor(a, "m.reaction", () =>
          a.seen.find(
            (e) =>
              e.type === "m.reaction" &&
              e.sender === ghost(b.threemaId) &&
              e.content["m.relates_to"]?.event_id === ctx.a1
          )
        );
        ctx.aReact = e.event_id;
      }
    ],
    [
      "4b reaction withdraw B→A",
      async () => {
        await redact(b, ctx.bReact);
        await waitFor(a, "reaction redaction", () => a.seen.find((e) => redactsOf(e) === ctx.aReact));
      }
    ],
    [
      "7 read receipt B→A",
      async () => {
        await api(
          b,
          "POST",
          `/_matrix/client/v3/rooms/${encodeURIComponent(b.room)}/receipt/m.read/${encodeURIComponent(ctx.b1)}`,
          {}
        );
        // The bridge marks the whole conversation as read, so the receipt lands on A's latest message (the reply).
        await waitFor(a, "read receipt on latest message", () =>
          a.receipts.find((r) => r.userId === ghost(b.threemaId) && r.eventId === ctx.a3)
        );
      }
    ],
    [
      "5 edit A→B",
      async () => {
        await send(a, "m.room.message", {
          msgtype: "m.text",
          body: `* ${RUN} edited`,
          "m.new_content": { msgtype: "m.text", body: `${RUN} edited` },
          "m.relates_to": { rel_type: "m.replace", event_id: ctx.a1 }
        });
        await waitFor(b, "m.replace", () =>
          b.seen.find(
            (e) => e.content["m.relates_to"]?.rel_type === "m.replace" && e.content["m.relates_to"]?.event_id === ctx.b1
          )
        );
      }
    ],
    [
      "6 delete A→B",
      async () => {
        await redact(a, ctx.a1);
        await waitFor(b, "redaction", () => b.seen.find((e) => redactsOf(e) === ctx.b1));
      }
    ],
    [
      "8 media A→B",
      async () => {
        const data = png();
        const res = await fetch(`${HS}/_matrix/media/v3/upload?filename=${RUN}.png`, {
          method: "POST",
          headers: { authorization: `Bearer ${a.token}`, "content-type": "image/png" },
          body: new Uint8Array(data)
        });
        if (!res.ok) throw new Error(`upload → ${res.status}`);
        const { content_uri } = await res.json();
        await send(a, "m.room.message", {
          msgtype: "m.image",
          body: `${RUN}.png`,
          url: content_uri,
          info: { mimetype: "image/png", size: data.length, w: 16, h: 16 }
        });
        const e = await waitFor(b, "m.image", () =>
          b.seen.find(
            (e) => e.content.msgtype === "m.image" && e.sender === ghost(a.threemaId) && e.content.body === `${RUN}.png`
          )
        );
        const mxc = /^mxc:\/\/([^/]+)\/(.+)$/.exec(e.content.url ?? "");
        if (!mxc) throw new Error("m.image without plain mxc url");
        const dl = await fetch(`${HS}/_matrix/client/v1/media/download/${mxc[1]}/${mxc[2]}`, {
          headers: { authorization: `Bearer ${b.token}` }
        });
        if (!dl.ok) throw new Error(`download → ${dl.status}`);
        const got = Buffer.from(await dl.arrayBuffer());
        if (got.length === 0) throw new Error("downloaded media is empty");
      }
    ],
    [
      "9 isolation",
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000)); // let late stray events arrive
        await Promise.all([sync(a, 0), sync(b, 0)]);
        for (const [u, other] of [
          [a, b],
          [b, a]
        ] as const) {
          const own = u.seen.filter((e) => e.sender === ghost(u.threemaId));
          if (own.length) throw new Error(`${u.name}'s portal has ${own.length} event(s) from her/his own ghost`);
          const foreign = u.seen.filter(
            (e) => JSON.stringify(e.content).includes(RUN) && e.sender !== u.mxid && e.sender !== ghost(other.threemaId)
          );
          if (foreign.length)
            throw new Error(`${u.name}'s portal has run events from ${foreign.map((e) => e.sender).join(", ")}`);
        }
      }
    ]
  ];

  const rows: [string, string, string, string][] = [];
  for (const [name, run] of scenarios) {
    const t0 = Date.now();
    try {
      await run();
      rows.push([name, "PASS", `${Date.now() - t0} ms`, ""]);
    } catch (err) {
      rows.push([name, "FAIL", `${Date.now() - t0} ms`, (err as Error).message]);
    }
    console.log(rows.at(-1)!.join(" | "));
  }
  console.log();
  console.table(rows.map(([scenario, result, time, detail]) => ({ scenario, result, time, detail })));
  if (rows.some((r) => r[1] === "FAIL")) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(`live-smoke: ${(err as Error).message}`);
    process.exitCode = 2;
  })
  .finally(() => Promise.allSettled(sessions.map((token) => api({ token }, "POST", "/_matrix/client/v3/logout", {}))));
