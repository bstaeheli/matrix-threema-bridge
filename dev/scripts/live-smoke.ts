// Live smoke test (#89): drives the two dev test logins (Alice, Bob) through the Matrix client API and
// checks that each action round-trips via live Threema into the other owner's portal.
// Run: pnpm live-smoke [--restart], with the environment variables from docs/DEVELOPMENT.md set. Test identities
// only (live Threema servers). Never logs tokens or passwords.
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const env = process.env;
const HS = env.LIVE_SMOKE_HS ?? "http://localhost:8008";
const DB = env.LIVE_SMOKE_DB ?? "postgres://bridge:bridge_dev@localhost:5432/matrix_threema_bridge";
const TIMEOUT = Number(env.LIVE_SMOKE_TIMEOUT_MS ?? 30_000);
const RUN = `smoke-${Date.now().toString(36)}`;
const RESTART = process.argv.includes("--restart");
// Synapse retries its first events to a bridge that was down with a growing delay.
const RESTART_TIMEOUT = Math.max(TIMEOUT, 120_000);
const GROUP = env.LIVE_SMOKE_GROUP;
const SESSION_FILE =
  env.LIVE_SMOKE_SESSION_FILE ??
  path.join(env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"), "matrix-threema-bridge", "live-smoke.json");
const DEV_BRIDGE = fileURLToPath(new URL("dev-bridge.sh", import.meta.url));

class Skip extends Error {}

type Ev = {
  room: string;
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
  group?: string;
  start?: string;
  since?: string;
  seen: Ev[];
  receipts: { eventId: string; userId: string }[];
};

const ghost = (threemaId: string) => `@threema_${threemaId.toLowerCase()}:${new URL(HS).hostname}`;

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number
  ) {
    super(message);
  }
}

async function api(u: { token: string } | null, method: string, path: string, body?: unknown) {
  const res = await fetch(HS + path, {
    method,
    headers: { "content-type": "application/json", ...(u ? { authorization: `Bearer ${u.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new ApiError(
      `${method} ${path.split("?")[0]} → ${res.status} ${json.errcode ?? ""}`,
      res.status,
      json.retry_after_ms
    );
  return json;
}

async function login(name: string, mxid: string): Promise<string> {
  const password = env[`LIVE_SMOKE_${name.toUpperCase()}_PASSWORD`];
  if (!password)
    throw new Error(`no saved session for ${name}: set LIVE_SMOKE_${name.toUpperCase()}_PASSWORD (or _TOKEN)`);
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await api(null, "POST", "/_matrix/client/v3/login", {
        type: "m.login.password",
        identifier: { type: "m.id.user", user: mxid },
        password,
        device_id: "LIVE_SMOKE", // the same device every time, so a new login replaces the old token
        initial_device_display_name: "live-smoke"
      });
      return res.access_token;
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 429 || attempt === 3) throw err;
      const wait = (err.retryAfterMs ?? 10_000) + 500;
      console.log(`login of ${name} is rate-limited, waiting ${Math.ceil(wait / 1000)} s`);
      await sleep(wait);
    }
  }
}

// Token from the environment, else the saved session, else a password login that is saved for the next run.
async function token(name: string, mxid: string): Promise<string> {
  const fromEnv = env[`LIVE_SMOKE_${name.toUpperCase()}_TOKEN`];
  if (fromEnv) return fromEnv;
  const key = `${HS} ${mxid}`;
  const saved: Record<string, string> = await readFile(SESSION_FILE, "utf8").then(JSON.parse, (err) => {
    if (err.code === "ENOENT") return {};
    throw err;
  });
  if (saved[key]) {
    try {
      const { user_id } = await api({ token: saved[key] }, "GET", "/_matrix/client/v3/account/whoami");
      if (user_id === mxid) return saved[key];
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 401) throw err;
    }
  }
  saved[key] = await login(name, mxid);
  await mkdir(path.dirname(SESSION_FILE), { recursive: true, mode: 0o700 });
  await writeFile(SESSION_FILE, "{}", { flag: "a", mode: 0o600 });
  await chmod(SESSION_FILE, 0o600); // before the token goes in, also if the file existed with a wider mode
  await writeFile(SESSION_FILE, JSON.stringify(saved));
  return saved[key];
}

function threemaId(name: string) {
  const id = env[`LIVE_SMOKE_${name.toUpperCase()}_THREEMA_ID`];
  if (!id) throw new Error(`missing LIVE_SMOKE_${name.toUpperCase()}_THREEMA_ID`);
  return id;
}

async function portalRoom(owner: string, conversation: string) {
  const pg = createRequire(new URL("../../apps/bridge/package.json", import.meta.url))("pg");
  const client = new pg.Client({ connectionString: DB });
  await client.connect();
  try {
    const { rows } = await client.query(
      "SELECT matrix_room_id FROM portals WHERE owner_matrix_user_id = $1 AND threema_conversation_id = $2",
      [owner, conversation]
    );
    if (rows.length !== 1) throw new Error(`no portal of ${owner} for ${conversation}`);
    return rows[0].matrix_room_id as string;
  } finally {
    await client.end();
  }
}

const rooms = (u: User) => (u.group ? [u.room, u.group] : [u.room]);

async function sync(u: User, timeout: number) {
  const filter = JSON.stringify({
    presence: { types: [] },
    account_data: { types: [] },
    room: { rooms: rooms(u), timeline: { limit: 50 }, state: { types: [] }, ephemeral: { types: ["m.receipt"] } }
  });
  const qs = new URLSearchParams({ filter, timeout: String(timeout), ...(u.since ? { since: u.since } : {}) });
  const res = await api(u, "GET", `/_matrix/client/v3/sync?${qs}`);
  if (u.since) {
    for (const [roomId, room] of Object.entries<any>(res.rooms?.join ?? {})) {
      for (const e of room.timeline?.events ?? []) u.seen.push({ ...e, room: roomId });
      for (const e of room.ephemeral?.events ?? []) {
        if (e.type !== "m.receipt") continue;
        for (const [eventId, r] of Object.entries<any>(e.content))
          for (const userId of Object.keys(r["m.read"] ?? {})) u.receipts.push({ eventId, userId });
      }
    }
  } else u.start = res.next_batch;
  u.since = res.next_batch;
}

async function waitFor<T>(u: User, what: string, find: () => T | undefined, timeout = TIMEOUT): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const hit = find();
    if (hit !== undefined) return hit;
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`timeout: ${what} not seen in ${u.name}'s portal`);
    await sync(u, Math.min(left, 5_000));
  }
}

let txn = 0;
const send = (u: User, type: string, content: unknown, room = u.room) =>
  api(u, "PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(room)}/send/${type}/${RUN}-${txn++}`, content).then(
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

async function upload(u: User, name: string, mimetype: string, data: Buffer): Promise<string> {
  const res = await fetch(`${HS}/_matrix/media/v3/upload?filename=${name}`, {
    method: "POST",
    headers: { authorization: `Bearer ${u.token}`, "content-type": mimetype },
    body: new Uint8Array(data)
  });
  if (!res.ok) throw new Error(`upload → ${res.status}`);
  return (await res.json()).content_uri;
}

async function download(u: User, url: unknown): Promise<Buffer> {
  const mxc = /^mxc:\/\/([^/]+)\/(.+)$/.exec(String(url));
  if (!mxc) throw new Error("media event without plain mxc url");
  const res = await fetch(`${HS}/_matrix/client/v1/media/download/${mxc[1]}/${mxc[2]}`, {
    headers: { authorization: `Bearer ${u.token}` }
  });
  if (!res.ok) throw new Error(`download → ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// The group must consist of the two test identities only: a message to any other group reaches real people.
async function assertTestGroup(u: User, ghosts: string[]) {
  const { joined } = await api(u, "GET", `/_matrix/client/v3/rooms/${encodeURIComponent(u.group!)}/joined_members`);
  const { chunk } = await api(
    u,
    "GET",
    `/_matrix/client/v3/rooms/${encodeURIComponent(u.group!)}/members?membership=invite`
  );
  const members = [...Object.keys(joined), ...chunk.map((e: any) => e.state_key as string)];
  if (members.some((m) => m.startsWith("@threema_") && !ghosts.includes(m)))
    throw new Error(`LIVE_SMOKE_GROUP has members other than the two test identities (${u.name}'s portal)`);
}

async function main() {
  try {
    console.log(execFileSync(DEV_BRIDGE, ["status"], { encoding: "utf8", stdio: "pipe" }).trim());
  } catch (err) {
    if (RESTART) throw new Error("--restart needs a bridge that was started on this host (see dev-bridge.sh status)");
    console.log("bridge under test: not found on this host");
  }
  const mk = async (name: string, mxid: string, threemaId: string, contact: string): Promise<User> => ({
    name,
    mxid,
    threemaId,
    token: await token(name, mxid),
    room: await portalRoom(mxid, `contact-${contact}`),
    group: GROUP ? await portalRoom(mxid, GROUP) : undefined,
    seen: [],
    receipts: []
  });
  const [aliceId, bobId] = [threemaId("Alice"), threemaId("Bob")];
  const a = await mk("Alice", "@testuser:localhost", aliceId, bobId);
  const b = await mk("Bob", "@testuser2:localhost", bobId, aliceId);
  if (GROUP) {
    if (![aliceId, bobId].some((id) => GROUP.startsWith(`group-${id}-`)))
      throw new Error("LIVE_SMOKE_GROUP was not created by one of the two test identities");
    for (const u of [a, b]) await assertTestGroup(u, [ghost(aliceId), ghost(bobId)]);
  }
  await Promise.all([sync(a, 0), sync(b, 0)]);
  console.log(`run ${RUN}: Alice ${a.room}, Bob ${b.room}, timeout ${TIMEOUT} ms`);

  // Text from `from` with body `body` as seen in `to`'s portal (sent by from's ghost).
  const arrived = (
    to: User,
    from: User,
    body: string,
    { room = to.room, timeout = TIMEOUT, extra = (_: Ev): boolean => true } = {}
  ) =>
    waitFor(
      to,
      `"${body}"`,
      () =>
        to.seen.find(
          (e) =>
            e.room === room &&
            e.type === "m.room.message" &&
            e.sender === ghost(from.threemaId) &&
            e.content.body?.includes(body) &&
            extra(e)
        ),
      timeout
    );
  const repliesTo = (eventId: string) => (e: Ev) => e.content["m.relates_to"]?.["m.in_reply_to"]?.event_id === eventId;
  const media = async (msgtype: string, name: string, mimetype: string, data: Buffer, info = {}) => {
    const url = await upload(a, name, mimetype, data);
    await send(a, "m.room.message", { msgtype, body: name, url, info: { mimetype, size: data.length, ...info } });
    const e = await arrived(b, a, name, { extra: (e) => e.content.msgtype === msgtype });
    return await download(b, e.content.url);
  };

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
        await send(a, "m.room.message", {
          msgtype: "m.text",
          body: `${RUN} reply`,
          "m.relates_to": { "m.in_reply_to": { event_id: ctx.a2 } }
        });
        await arrived(b, a, `${RUN} reply`, { extra: repliesTo(ctx.b2) });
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
        // The bridge drops a read receipt that follows the previous one within 1.5 s. A Matrix client that is open
        // for Bob also sends receipts, so leave a gap and use a message that nobody has read yet.
        await sleep(2_000);
        const sent = await send(a, "m.room.message", { msgtype: "m.text", body: `${RUN} read me` });
        const got = await arrived(b, a, `${RUN} read me`);
        await api(
          b,
          "POST",
          `/_matrix/client/v3/rooms/${encodeURIComponent(b.room)}/receipt/m.read/${encodeURIComponent(got.event_id)}`,
          {}
        );
        await waitFor(a, "read receipt", () =>
          a.receipts.find((r) => r.userId === ghost(b.threemaId) && r.eventId === sent)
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
      "8a image A→B",
      async () => {
        const got = await media("m.image", `${RUN}.png`, "image/png", png(), { w: 16, h: 16 });
        if (got.length === 0) throw new Error("downloaded image is empty");
      }
    ],
    [
      "8b file A→B",
      async () => {
        const data = Buffer.from(`${RUN} file content\n`);
        const got = await media("m.file", `${RUN}.txt`, "text/plain", data);
        if (!got.equals(data)) throw new Error("downloaded file differs from the sent one");
      }
    ],
    [
      "9 group both ways",
      async () => {
        if (!GROUP) throw new Skip("LIVE_SMOKE_GROUP is not set");
        for (const [from, to] of [
          [a, b],
          [b, a]
        ] as const) {
          const body = `${RUN} group from ${from.name}`;
          await send(from, "m.room.message", { msgtype: "m.text", body }, from.group);
          await arrived(to, from, body, { room: to.group });
        }
      }
    ],
    [
      "10 restart persistence",
      async () => {
        if (!RESTART) throw new Skip("only with --restart");
        execFileSync(DEV_BRIDGE, ["restart"], { stdio: "inherit" });
        // Both directions, as replies to messages from before the restart: this needs the stored event mapping.
        for (const [from, to, target, expected] of [
          [a, b, ctx.a2, ctx.b2],
          [b, a, ctx.b2, ctx.a2]
        ] as const) {
          const body = `${RUN} after restart from ${from.name}`;
          await send(from, "m.room.message", {
            msgtype: "m.text",
            body,
            "m.relates_to": { "m.in_reply_to": { event_id: target } }
          });
          await arrived(to, from, body, { timeout: RESTART_TIMEOUT, extra: repliesTo(expected) });
        }
      }
    ],
    [
      "11 isolation, no duplicates",
      async () => {
        await sleep(2_000); // let late stray events arrive
        for (const [u, other] of [
          [a, b],
          [b, a]
        ] as const) {
          // Everything since the start of the run, in all rooms of the user and not only in the portals.
          const filter = JSON.stringify({ room: { timeline: { limit: 100 } } });
          const qs = new URLSearchParams({ filter, since: u.start! });
          const res = await api(u, "GET", `/_matrix/client/v3/sync?${qs}`);
          const invites = Object.keys(res.rooms?.invite ?? {});
          if (invites.length) throw new Error(`${u.name} was invited to ${invites.length} new room(s)`);
          const bodies = new Set<string>();
          for (const [roomId, room] of Object.entries<any>(res.rooms?.join ?? {})) {
            for (const e of (room.timeline?.events ?? []) as Ev[]) {
              if (rooms(u).includes(roomId) && e.sender === ghost(u.threemaId))
                throw new Error(`${u.name}'s portal has an event from the own ghost`);
              if (!JSON.stringify(e.content).includes(RUN)) continue;
              if (!rooms(u).includes(roomId)) throw new Error(`run event of ${u.name} in the foreign room ${roomId}`);
              if (e.sender === u.mxid) continue;
              if (e.sender !== ghost(other.threemaId))
                throw new Error(`${u.name}'s portal has a run event from ${e.sender}`);
              if (e.type !== "m.room.message") continue;
              if (bodies.has(e.content.body)) throw new Error(`"${e.content.body}" arrived twice at ${u.name}`);
              bodies.add(e.content.body);
            }
          }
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
      rows.push([name, err instanceof Skip ? "SKIP" : "FAIL", `${Date.now() - t0} ms`, (err as Error).message]);
    }
    console.log(rows.at(-1)!.join(" | "));
  }
  console.log();
  console.table(rows.map(([scenario, result, time, detail]) => ({ scenario, result, time, detail })));
  if (rows.some((r) => r[1] === "FAIL")) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`live-smoke: ${(err as Error).message}`);
  process.exitCode = 2;
});
