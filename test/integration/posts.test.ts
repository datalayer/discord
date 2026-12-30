import {
  DELIVERY_ROUTE,
  deliveryRoute,
  deliverySignature,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { deliverySecretData, deliverySinkOf } from "../../src/deliveries.js";
import { DiscordError } from "../../src/discord-port.js";
import { answers, type GatewayMessage } from "../../src/gateway.js";
import {
  agentLine,
  PLACE_CACHE_MS,
  PLACE_ROUTE,
  POST_ROUTE,
  POST_WORDS,
  postRoutes,
} from "../../src/posts.js";
import { MemoryStore } from "../../src/store.js";
import {
  ALICE,
  APPLICATION,
  BOB,
  CHANNEL,
  FakePort,
  GUILD,
  id,
  installation,
  quietLogger,
  serve,
  testCipher,
} from "../support/discord.js";

/**
 * An agent's own posts: the two signed routes beside the delivery route.
 * The signature, the window and the key; the body; mentions of many; a
 * direct message; a channel of another server, a thread, a channel the bot
 * cannot read or write in; the same key posted once; Discord's failures
 * releasing the key; the channel's name and whether the bot may write; and
 * the bot's own post, echoed back by the gateway, running nothing.
 */

const HOST = `host-${GUILD}`;
const SECRET = "delivery-secret-for-tests";
const KEY = "ai-agents-host-deliveries-v1";
const POST = "01M8P53TTBQCWPW690WYN6S5HP";
const NOW = 1_790_000_000;

type Sent = Readonly<{ status: number; body: Record<string, unknown> }>;

describe("an agent's own posts", () => {
  let store: MemoryStore;
  let port: FakePort;
  let lines: string[];
  let url: string;
  let clock: number;
  let close: (() => Promise<void>) | undefined;
  const cipher = testCipher();

  beforeEach(async () => {
    store = new MemoryStore();
    port = new FakePort();
    lines = [];
    clock = 0;
    const one = installation(cipher);
    await store.saveInstallation({
      ...one,
      deliveryKey: KEY,
      deliverySecret: cipher.encrypt(SECRET, deliverySecretData(one)),
      deliveryVersion: 1,
    });
    const routes = postRoutes({
      cipher,
      logger: quietLogger(lines),
      now: () => clock,
      nowSeconds: () => NOW,
      portOf: async () => port,
      store,
    });
    const served = await serve({
      [`POST ${DELIVERY_ROUTE}`]: deliveryRoute(
        deliverySinkOf(store, cipher),
        async () => {},
        () => NOW,
      ),
      [`POST ${PLACE_ROUTE}`]: routes.place,
      [`POST ${POST_ROUTE}`]: routes.post,
    });
    url = served.url;
    close = served.close;
  });
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  const bodyOf = (overrides: Record<string, unknown> = {}) => ({
    agent: "Desk",
    deployment_uid: "deployment-1",
    key: "call-0001-abcdef",
    mass_mentions: false,
    place: { id: CHANNEL, kind: "channel" },
    post: POST,
    text: "The launch review is ready.",
    ...overrides,
  });

  async function send(
    path: "post" | "place",
    body: unknown,
    options: {
      host?: string;
      key?: string | null;
      secret?: string;
      timestamp?: number;
      delivery?: string;
    } = {},
  ): Promise<Sent> {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const timestamp = options.timestamp ?? NOW;
    const response = await fetch(
      `${url}/datalayer/deliveries/${options.host ?? HOST}/${path}`,
      {
        body: raw,
        headers: {
          ...(options.key === null
            ? {}
            : { "x-datalayer-delivery-key": options.key ?? KEY }),
          ...(options.delivery
            ? { "x-datalayer-delivery": options.delivery }
            : {}),
          "x-datalayer-signature": deliverySignature(
            options.secret ?? SECRET,
            timestamp,
            raw,
          ),
          "x-datalayer-timestamp": String(timestamp),
        },
        method: "POST",
      },
    );
    return {
      body: (await response.json()) as Record<string, unknown>,
      status: response.status,
    };
  }

  const created = () => port.calls.filter((c) => c.method === "createMessage");

  it("posts one new message in the channel, marked as the agent's, and answers its id and the channel's name", async () => {
    const sent = await send("post", bodyOf(), { delivery: POST });
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({
      duplicate: false,
      id: id(601),
      ok: true,
      place: { id: CHANNEL, name: "general" },
    });
    expect(created()).toHaveLength(1);
    // In the channel itself: no thread started, no reply to a message.
    expect(created()[0]?.args).toEqual([
      CHANNEL,
      {
        allowed_mentions: { parse: [] },
        content: "The launch review is ready.\n-# Desk · an agent on Datalayer",
      },
    ]);
    expect(port.count("startThread")).toBe(0);
    // The text is never logged.
    expect(lines.join("\n")).not.toContain("launch review");
    expect(lines.join("\n")).toContain("post.sent");
  });

  it("refuses a request that is not Datalayer's for this installation: forged, old, another key, no key, and one whose secret was kept without a key", async () => {
    const refused = { detail: POST_WORDS.not_verified, error: "not_verified" };
    for (const options of [
      { secret: "another" },
      { timestamp: NOW - 301 },
      { timestamp: NOW + 301 },
      { key: "ai-agents-host-deliveries-v2" },
      { key: null },
    ]) {
      const sent = await send("post", bodyOf(), options);
      expect(sent.status).toBe(401);
      expect(sent.body).toMatchObject(refused);
    }
    // A secret kept without a key: no shared-secret window for posts.
    const one = (await store.installationByHost(HOST))!;
    await store.saveInstallation({ ...one, deliveryKey: undefined });
    expect((await send("post", bodyOf(), { key: null })).status).toBe(401);
    expect((await send("place", { place: bodyOf().place })).status).toBe(401);
    expect(created()).toHaveLength(0);
  });

  it("answers 404 for an installation that is unknown, removed, or has no delivery secret", async () => {
    const unknown = await send("post", bodyOf(), { host: "host-none" });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({
      detail: POST_WORDS.unknown_installation,
      error: "unknown_installation",
      ok: false,
    });
    const one = (await store.installationByHost(HOST))!;
    await store.saveInstallation({ ...one, state: "removed" });
    expect((await send("post", bodyOf())).status).toBe(404);
    await store.saveInstallation({ ...one, deliverySecret: undefined });
    expect((await send("place", { place: bodyOf().place })).status).toBe(404);
    expect(port.calls).toHaveLength(0);
  });

  it("refuses a body that is not the route's: an unknown field, a bad key, no text, not JSON, another post named, more than 16 KB", async () => {
    for (const body of [
      bodyOf({ thread: id(40) }),
      bodyOf({ key: "short" }),
      bodyOf({ text: "   " }),
      bodyOf({ place: { id: "general", kind: "channel" } }),
      bodyOf({ agent: "x".repeat(81) }),
      "{not json",
    ]) {
      const sent = await send("post", body);
      expect(sent.status).toBe(422);
      expect(sent.body).toMatchObject({ error: "invalid", ok: false });
    }
    const other = await send("post", bodyOf(), { delivery: "another-post" });
    expect(other.body).toMatchObject({ error: "invalid" });
    const large = await send("post", bodyOf({ text: "x".repeat(17_000) }));
    expect(large.status).toBe(422);
    expect(large.body).toMatchObject({
      detail: POST_WORDS.too_large,
      error: "invalid",
    });
    expect(port.calls).toHaveLength(0);
  });

  it("refuses a text that does not fit Discord's 2000 with the agent's line, saying the room left", async () => {
    const line = agentLine("Desk");
    const room = 2000 - line.length - 1;
    const fits = await send("post", bodyOf({ text: "x".repeat(room) }));
    expect(fits.status).toBe(200);
    expect((created()[0]?.args[1] as { content: string }).content).toHaveLength(
      2000,
    );
    const sent = await send(
      "post",
      bodyOf({ key: "call-0002-abcdef", text: "x".repeat(room + 1) }),
    );
    expect(sent.status).toBe(422);
    expect(sent.body).toEqual({
      detail: `The text is ${room + 1} characters: Discord takes 2000 in one message and the line naming the agent takes ${line.length + 1}, which leaves ${room}.`,
      error: "too_long",
      ok: false,
    });
    expect(created()).toHaveLength(1);
  });

  it("refuses a text that would notify many, and has Discord hold a post to the people it mentions", async () => {
    const six = [21, 22, 23, 24, 25, 26].map((n) => `<@${id(n)}>`).join(" ");
    for (const text of [
      "@everyone the review is ready",
      "ready, @here",
      `<@&${id(30)}> please read`,
      `${six} please read`,
    ]) {
      const sent = await send("post", bodyOf({ text }));
      expect(sent.status).toBe(422);
      expect(sent.body).toEqual({
        detail: POST_WORDS.mass_mentions,
        error: "mass_mentions",
        ok: false,
      });
    }
    expect(port.calls).toHaveLength(0);
    // Two people, one of them twice: they alone may be pinged.
    await send(
      "post",
      bodyOf({ text: `<@${ALICE}> and <@!${BOB}>, then <@${ALICE}> again` }),
    );
    expect(port.bodies("createMessage")[0]?.allowed_mentions).toEqual({
      parse: [],
      users: [ALICE, BOB],
    });
    // Allowed to notify everyone: said to Discord, and only then.
    const allowed = await send(
      "post",
      bodyOf({
        key: "call-0003-abcdef",
        mass_mentions: true,
        text: `@everyone <@&${id(30)}> ${six}`,
      }),
    );
    expect(allowed.status).toBe(200);
    expect(port.bodies("createMessage")[1]?.allowed_mentions).toEqual({
      parse: ["everyone", "roles"],
      users: [21, 22, 23, 24, 25, 26].map((n) => id(n)),
    });
  });

  it("names the agent on one line that mentions nobody", () => {
    expect(agentLine("Desk\n@everyone <@&1>")).toBe(
      "-# Desk everyone &1 · an agent on Datalayer",
    );
  });

  it("refuses a direct message, on both routes", async () => {
    const place = { id: ALICE, kind: "direct" };
    for (const sent of [
      await send("post", bodyOf({ place })),
      await send("place", { place }),
    ]) {
      expect(sent.status).toBe(403);
      expect(sent.body).toEqual({
        detail: POST_WORDS.direct_refused,
        error: "direct_refused",
        ok: false,
      });
    }
    expect(port.calls).toHaveLength(0);
  });

  it("refuses a channel of another server, a thread, and a channel the bot cannot read", async () => {
    port.channels.set(id(40), { guildId: id(9), id: id(40), type: 0 });
    port.channels.set(id(41), {
      guildId: GUILD,
      id: id(41),
      parentId: CHANNEL,
      type: 11,
    });
    const elsewhere = await send(
      "post",
      bodyOf({ place: { id: id(40), kind: "channel" } }),
    );
    expect(elsewhere.status).toBe(409);
    expect(elsewhere.body).toMatchObject({
      detail: POST_WORDS.not_in_place,
      error: "not_in_place",
    });
    const thread = await send(
      "post",
      bodyOf({ place: { id: id(41), kind: "channel" } }),
    );
    expect(thread.status).toBe(409);
    expect(thread.body).toMatchObject({
      detail: POST_WORDS.not_text_channel,
      error: "not_in_place",
    });
    port.failures.set("channel", [new DiscordError(404, 10003, "channel")]);
    const gone = await send("place", {
      place: { id: id(42), kind: "channel" },
    });
    expect(gone.status).toBe(409);
    expect(gone.body).toMatchObject({ error: "not_in_place" });
    expect(created()).toHaveLength(0);
    // Nothing was claimed: the key is still free.
    expect(await store.claimEvent(`post:${HOST}:${bodyOf().key}`)).toBe(true);
  });

  it("posts the same key once: a second request answers duplicate with the first id and posts nothing", async () => {
    const first = await send("post", bodyOf());
    const again = await send("post", bodyOf({ text: "Another text." }));
    expect(again.status).toBe(200);
    expect(again.body).toEqual({
      duplicate: true,
      id: first.body.id,
      ok: true,
      place: { id: CHANNEL, name: "general" },
    });
    expect(created()).toHaveLength(1);
    // Another key posts.
    await send("post", bodyOf({ key: "call-0002-abcdef" }));
    expect(created()).toHaveLength(2);
  });

  it("releases the key when Discord fails, saying why: no access, a rate limit, anything else", async () => {
    port.failures.set("createMessage", [
      new DiscordError(403, 50013, "channel:messages"),
      new DiscordError(429, undefined, "channel:messages", 7),
      new DiscordError(500, undefined, "channel:messages"),
      new Error("socket hang up"),
    ]);
    const denied = await send("post", bodyOf());
    expect(denied.status).toBe(409);
    expect(denied.body).toMatchObject({ error: "not_in_place" });
    const limited = await send("post", bodyOf());
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({
      detail:
        "Discord is limiting posts to this channel: try again in 7 seconds.",
      error: "rate_limited",
      ok: false,
      retry_after: 7,
    });
    for (const sent of [
      await send("post", bodyOf()),
      await send("post", bodyOf()),
    ]) {
      expect(sent.status).toBe(502);
      expect(sent.body).toEqual({
        detail: POST_WORDS.provider,
        error: "provider",
        ok: false,
      });
    }
    // The same key, sent again, posts.
    const sent = await send("post", bodyOf());
    expect(sent.body).toMatchObject({ duplicate: false, ok: true });
    expect(lines.join("\n")).not.toContain("launch review");
  });

  it("says a channel's name and whether the bot may write there, reading Discord once in a few minutes", async () => {
    const place = { id: CHANNEL, kind: "channel" };
    const first = await send("place", { place });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      member: true,
      ok: true,
      place: { id: CHANNEL, name: "general" },
    });
    await send("place", { place });
    await send("post", bodyOf());
    expect(port.count("channel")).toBe(1);
    clock += PLACE_CACHE_MS;
    await send("place", { place });
    expect(port.count("channel")).toBe(2);
    // Installed without the permission to send: read, but not written in.
    const one = (await store.installationByHost(HOST))!;
    await store.saveInstallation({ ...one, permissions: "1024" });
    expect((await send("place", { place })).body).toMatchObject({
      member: false,
    });
    expect((await send("place", { place, text: "x" })).body).toMatchObject({
      error: "invalid",
    });
  });

  it("never answers its own post: echoed back by the gateway, it runs nothing", async () => {
    // A text that mentions the bot itself, the worst case.
    await send("post", bodyOf({ text: `<@${APPLICATION}> summarize this` }));
    const [channelId, body] = created()[0]!.args as [
      string,
      { content: string },
    ];
    const echo: GatewayMessage = {
      author: { bot: true, id: APPLICATION, username: "Datalayer" },
      channel_id: channelId,
      content: body.content,
      guild_id: GUILD,
      id: id(601),
      mentions: [{ id: APPLICATION }],
      type: 0,
    };
    expect(answers(echo, APPLICATION)).toBe(false);
    // Its own id is enough, whatever the flag says.
    expect(answers({ ...echo, author: { id: APPLICATION } }, APPLICATION)).toBe(
      false,
    );
    // A person writing the same is answered.
    expect(answers({ ...echo, author: { id: ALICE } }, APPLICATION)).toBe(true);
  });
});
