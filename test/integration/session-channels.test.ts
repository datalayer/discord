import { HostRefusedError } from "@datalayer/agent-runtimes/lib/portable/hosts";
import { beforeEach, describe, expect, it } from "vitest";

import {
  threadIdOf,
  type DiscordTurnRequest,
  type ThreadKey,
} from "../../src/domain.js";
import {
  answers,
  messageJob,
  type GatewayMessage,
  type MessageJob,
} from "../../src/gateway.js";
import { NO_MENTIONS } from "../../src/render.js";
import {
  CHANNEL_TOKEN_PATH,
  SessionChannels,
  type LinkedChannel,
  type SessionChannelSource,
} from "../../src/session-channels.js";
import { WORDS } from "../../src/words.js";
import {
  ALICE,
  APPLICATION,
  BOB,
  CHANNEL,
  FakeAgent,
  FakeClock,
  GUILD,
  id,
  installation,
  testCipher,
} from "../support/discord.js";
import { connected, harness, type Harness } from "../support/worker.js";

/**
 * A Discord channel in a session: a mention of the bot in a channel a
 * session declared is a turn of that one session, answered in a thread
 * there, by a member of the server who needs no Datalayer account. The
 * twin of the Slack service's session-channels tests, case by case.
 */

const ADDRESS = "01M8P53TTBQCWPW690WYN6S5HM:01M8P53TTBQCWPW690WYN6S5HN";
const SESSION = "01M8P53TTBQCWPW690WYN6S5HN";
const BOT = APPLICATION;
const THREAD = id(510);
const OTHER = id(4);

/** Datalayer's record of the channels sessions declared, as a stub. */
class FakeChannels implements SessionChannelSource {
  readonly asked: Array<{
    hostKey: string;
    channel: { id: string; name?: string };
    author: { id: string; name?: string };
  }> = [];
  readonly agents: FakeAgent;
  refusal?: HostRefusedError;
  /** Said by Datalayer for the first message served through a new link. */
  first?: { agent: string; by: string };
  constructor(
    clock: FakeClock,
    readonly linked = new Set([CHANNEL]),
  ) {
    this.agents = new FakeAgent(clock);
  }
  async of(
    hostKey: string,
    channel: { id: string; name?: string },
    author: { id: string; name?: string },
  ): Promise<LinkedChannel | undefined> {
    this.asked.push({ author, channel, hostKey });
    if (this.refusal) throw this.refusal;
    if (!this.linked.has(channel.id)) return undefined;
    const linked = this.first;
    this.first = undefined;
    return {
      address: ADDRESS,
      agents: this.agents,
      saidBy: `${author.name} in Discord channel #general`,
      sessionId: SESSION,
      ...(linked ? { linked } : {}),
    };
  }
}

/** A mention by a member of the server who has no Datalayer account. */
function mention(overrides: Partial<MessageJob> = {}, n = 700): MessageJob {
  return {
    applicationId: APPLICATION,
    authorId: BOB,
    authorName: "bob",
    channelId: CHANNEL,
    content: `<@${BOT}> compare the launch options`,
    guildId: GUILD,
    id: id(n),
    kind: "message",
    member: true,
    mentioned: true,
    receivedAt: Date.UTC(2026, 9, 16, 12),
    ...overrides,
  };
}

describe("a mention in a channel a session declared", () => {
  let h: Harness;
  let channels: FakeChannels;
  beforeEach(async () => {
    const clock = new FakeClock();
    channels = new FakeChannels(clock);
    h = harness(undefined, undefined, undefined, channels);
    // The installation, and Alice linked: Bob has no account.
    await connected(h);
    h.port.channels.set(THREAD, {
      guildId: GUILD,
      id: THREAD,
      name: "a thread",
      parentId: CHANNEL,
      type: 11,
    });
  });

  /** What the bot said, anywhere. */
  const said = () =>
    [...h.port.bodies("createMessage"), ...h.port.bodies("editMessage")].map(
      (body) => body.content ?? "",
    );
  const replies = () =>
    h.port
      .bodies("createMessage")
      .filter((body) => body.message_reference)
      .map((body) => body.content ?? "");

  it("is a turn of that session, said by its Discord author, who has no Datalayer account", async () => {
    await h.worker.handle(mention());
    expect(channels.asked).toEqual([
      {
        author: { id: BOB, name: "bob" },
        channel: { id: CHANNEL, name: "general" },
        hostKey: "dlhk_test_key",
      },
    ]);
    // The session's own credential posted it: no application was asked,
    // and nobody's link was read.
    expect(h.agent.started).toHaveLength(0);
    expect(channels.agents.started).toHaveLength(1);
    expect(channels.agents.started[0]).toMatchObject({
      applicationId: ADDRESS,
      externalEventId: `discord:${id(700)}`,
      externalUserId: BOB,
      principalId: "",
      prompt: "compare the launch options",
      sessionId: SESSION,
    });
    // The agent's answer is posted back in a thread on the mention.
    expect(
      h.port.calls.find((call) => call.method === "startThread")?.args,
    ).toEqual([CHANNEL, id(700), "compare the launch options"]);
    expect(said().join("\n")).toContain("Hello.");
    const posts = h.port.calls
      .filter(
        (call) =>
          call.method === "createMessage" || call.method === "editMessage",
      )
      .map((call) => call.args[0]);
    expect(new Set(posts)).toEqual(new Set([id(700)]));
    // Nobody was asked to link an account.
    expect(said()).not.toContain(WORDS.notLinked);
    // The thread is bound to no application: the channel is asked each time.
    const key: ThreadKey = {
      applicationId: APPLICATION,
      channelId: id(700),
      guildId: GUILD,
      parentId: CHANNEL,
      thread: id(700),
    };
    await expect(h.store.thread(threadIdOf(key))).resolves.toBeUndefined();
    // No Stop, no Open in Datalayer: who writes from the channel holds no account.
    for (const body of [
      ...h.port.bodies("createMessage"),
      ...h.port.bodies("editMessage"),
    ]) {
      expect(body.components ?? []).toEqual([]);
      expect(body.allowed_mentions).toEqual(NO_MENTIONS);
    }
  });

  it("asks a thread as its parent channel, and answers in that thread", async () => {
    await h.worker.handle(mention({ channelId: THREAD }, 701));
    // The parent's id; its name is not the thread's to say.
    expect(channels.asked[0]?.channel).toEqual({ id: CHANNEL });
    expect(channels.agents.started).toHaveLength(1);
    expect(h.port.count("startThread")).toBe(0);
    expect(channels.agents.started[0]?.provenance.key).toMatchObject({
      channelId: THREAD,
      parentId: CHANNEL,
      thread: THREAD,
    });
    expect(said().join("\n")).toContain("Hello.");
  });

  it("runs the same message once more with the same event id, charged once: the runtime answers from the same turn", async () => {
    await h.worker.handle(mention());
    await h.worker.handle(mention());
    expect(channels.agents.started.map((one) => one.externalEventId)).toEqual([
      `discord:${id(700)}`,
      `discord:${id(700)}`,
    ]);
    // The charge was claimed by the message's id the first time.
    await expect(h.store.claimEvent(`quota:${id(700)}`)).resolves.toBe(false);
  });

  it("leaves a channel no session declared to the agent shipped there", async () => {
    channels.linked.clear();
    channels.linked.add(OTHER);
    await h.worker.handle(mention({ authorId: ALICE, authorName: "alice" }));
    expect(channels.asked).toHaveLength(1);
    expect(channels.agents.started).toHaveLength(0);
    expect(h.agent.started).toHaveLength(1);
    expect(h.agent.started[0]?.principalId).toBe("principal-alice");
  });

  it("stops at once when the link is removed: the next mention reaches no session", async () => {
    await h.worker.handle(mention());
    channels.linked.clear();
    await h.worker.handle(mention({}, 702));
    expect(channels.asked).toHaveLength(2);
    expect(channels.agents.started).toHaveLength(1);
    // With no account: told to link, as anywhere else.
    expect(h.agent.started).toHaveLength(0);
    expect(replies()).toEqual([WORDS.notLinked]);
  });

  it("says a refusal once, as a reply, and asks no other agent in the session's place: a paused session is never resumed from the channel", async () => {
    channels.refusal = new HostRefusedError(
      409,
      "This session is paused: resume it in Datalayer first.",
      "refused",
    );
    // Alice is linked and an agent is shipped to the server: still not asked.
    const job = mention({ authorId: ALICE, authorName: "alice" });
    await h.worker.handle(job);
    await h.worker.handle(job);
    expect(replies()).toEqual([
      "Datalayer did not let this message into the channel's session: This session is paused: resume it in Datalayer first.",
    ]);
    expect(channels.agents.started).toHaveLength(0);
    expect(h.agent.started).toHaveLength(0);
    expect(h.port.count("startThread")).toBe(0);
  });

  it("fails the job, to be retried, when Datalayer does not answer the exchange", async () => {
    channels.refusal = new HostRefusedError(503, "unavailable", "refused");
    await expect(h.worker.handle(mention())).rejects.toThrow();
    expect(h.agent.started).toHaveLength(0);
    expect(replies()).toEqual([]);
  });

  it("says the runtime's refusal when the post itself is refused", async () => {
    channels.agents.refuse = new HostRefusedError(
      403,
      "A channel posts in its own session only.",
      "refused",
    );
    await h.worker.handle(mention());
    expect(replies()).toEqual([
      "Datalayer did not let this message into the channel's session: A channel posts in its own session only.",
    ]);
    expect(said().join("\n")).not.toContain("Hello.");
    expect(h.agent.started).toHaveLength(0);
  });

  it.each([
    ["somebody who is not a member of the server", { member: undefined }],
    ["a member whose job predates the member flag", { member: false }],
  ])("never lets %s into the session", async (_who, more) => {
    await h.worker.handle(mention(more));
    expect(channels.asked).toHaveLength(0);
    expect(channels.agents.started).toHaveLength(0);
    // The usual flow: no account, so told to link.
    expect(h.agent.started).toHaveLength(0);
    expect(replies()).toEqual([WORDS.notLinked]);
  });

  it("reads who is a member from Discord's own message: never a bot, a webhook, a pending member or the bot itself", () => {
    const written: GatewayMessage = {
      author: { id: BOB, username: "bob" },
      channel_id: CHANNEL,
      content: `<@${BOT}> hello`,
      guild_id: GUILD,
      id: id(710),
      member: {},
      mentions: [{ id: BOT }],
      type: 0,
    };
    expect(messageJob(written, APPLICATION, 0, BOT).member).toBe(true);
    // Pending the server's rules, or no member at all: not vouched for.
    expect(
      messageJob({ ...written, member: { pending: true } }, APPLICATION, 0, BOT)
        .member,
    ).toBeUndefined();
    expect(
      messageJob({ ...written, member: undefined }, APPLICATION, 0, BOT).member,
    ).toBeUndefined();
    // A direct message has no server to be a member of.
    expect(
      messageJob({ ...written, guild_id: undefined }, APPLICATION, 0, BOT)
        .member,
    ).toBeUndefined();
    // A bot, a webhook (a followed announcement of another server) and the
    // bot's own messages never reach the worker at all.
    expect(
      answers({ ...written, author: { bot: true, id: id(98) } }, BOT),
    ).toBe(false);
    expect(answers({ ...written, webhook_id: id(97) }, BOT)).toBe(false);
    expect(answers({ ...written, author: { id: BOT } }, BOT)).toBe(false);
  });

  it("says once, in the thread, that the channel is linked, at the first mention a new link serves", async () => {
    channels.first = { agent: "Desk", by: "Alice" };
    await h.worker.handle(mention());
    const notice =
      "This channel is linked to a Datalayer session of Desk: mentions of <@app> here are part of it. Linked by Alice.";
    const noticed = () =>
      h.port.calls.filter(
        (call) =>
          call.method === "createMessage" &&
          (call.args[1] as { content?: string }).content === notice,
      );
    expect(noticed()).toHaveLength(1);
    // In the thread started on the mention.
    expect(noticed()[0]?.args[0]).toBe(id(700));
    await h.worker.handle(mention({}, 703));
    expect(noticed()).toHaveLength(1);
    expect(channels.agents.started).toHaveLength(2);
  });

  it("never asks for a direct message, for a message that does not mention the bot, nor for a server that is paused or removed", async () => {
    channels.linked.add(id(50));
    await h.worker.handle(mention({ channelId: id(50), guildId: undefined }));
    await h.worker.handle(mention({ mentioned: false }, 704));
    expect(channels.asked).toHaveLength(0);
    await h.store.saveInstallation(installation(h.cipher, { state: "paused" }));
    await h.worker.handle(mention({}, 705));
    expect(replies()).toContain(WORDS.paused);
    await h.store.saveInstallation(
      installation(h.cipher, { state: "removed" }),
    );
    await h.worker.handle(mention({}, 706));
    expect(channels.asked).toHaveLength(0);
    expect(channels.agents.started).toHaveLength(0);
  });

  it("asks nothing when no channel source is wired: a mention is the application's", async () => {
    const plain = harness();
    await connected(plain);
    await plain.worker.handle(mention({ authorId: ALICE }));
    expect(plain.agent.started).toHaveLength(1);
  });
});

describe("the channel credential exchange", () => {
  const exchanged = {
    access_token: "channel-token",
    deployment: { uid: "dep-1" },
    link: { agent: "Desk <@&9>\nX", declared_by_name: "Alice", first: true },
    said_by: "bob in Discord channel #general",
    session: {
      address: ADDRESS,
      agent_uid: ADDRESS.split(":")[0],
      uid: SESSION,
    },
    session_api: {
      agent: "desk",
      url: `https://datalayer.ai/rt-1/api/v1/agents/${ADDRESS.split(":")[0]}/sessions`,
    },
  };

  const request: DiscordTurnRequest = {
    applicationId: ADDRESS,
    externalEventId: `discord:${id(700)}`,
    externalUserId: BOB,
    principalId: "",
    prompt: "hello",
    provenance: {
      installation: installation(testCipher()),
      key: {
        applicationId: APPLICATION,
        channelId: id(700),
        guildId: GUILD,
        parentId: CHANNEL,
        thread: id(700),
      },
      messageId: id(700),
      private: false,
      threadExists: true,
      userId: BOB,
    },
    sessionId: SESSION,
  };

  function fetchOf(status: number, body: unknown) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetched = (async (url: unknown, init?: RequestInit) => {
      calls.push({ init: init ?? {}, url: String(url) });
      if (String(url).endsWith(CHANNEL_TOKEN_PATH))
        return new Response(JSON.stringify(body), { status });
      return new Response(
        'data: {"type":"RUN_FINISHED","threadId":"t","runId":"r"}\n\n',
        { headers: { "content-type": "text/event-stream" }, status: 200 },
      );
    }) as typeof fetch;
    return { calls, fetched };
  }

  it("asks with the installation's key, the channel and the author, and posts to the one session", async () => {
    const { calls, fetched } = fetchOf(200, exchanged);
    const channels = new SessionChannels("https://datalayer.ai", fetched);
    const linked = await channels.of(
      "dlhk_test",
      { id: CHANNEL, name: "general" },
      { id: BOB, name: "bob" },
    );
    expect(calls[0]?.url).toBe(`https://datalayer.ai${CHANNEL_TOKEN_PATH}`);
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      external_user_id: BOB,
      external_user_name: "bob",
      place_id: CHANNEL,
      place_name: "general",
    });
    expect(
      (calls[0]?.init.headers as Record<string, string>)[
        "X-Datalayer-Host-Key"
      ],
    ).toBe("dlhk_test");
    expect(linked).toMatchObject({
      address: ADDRESS,
      // What Datalayer said is one plain line: nothing in it mentions or links.
      linked: { agent: "Desk &9 X", by: "Alice" },
      saidBy: "bob in Discord channel #general",
      sessionId: SESSION,
    });
    await linked!.agents.startTurn(request).catch(() => undefined);
    expect(calls[1]?.url).toBe(
      `${exchanged.session_api.url}/${SESSION}/messages`,
    );
    const headers = calls[1]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer channel-token");
    // The installation's key never leaves for the runtime.
    expect(JSON.stringify(calls[1])).not.toContain("dlhk_test");
    expect(JSON.parse(calls[1]?.init.body as string)).toMatchObject({
      external_event_id: `discord:${id(700)}`,
      text: "hello",
    });
  });

  it("answers nothing for a channel no session declared (404), and sends no name it does not know", async () => {
    const { calls, fetched } = fetchOf(404, {
      detail: "No session declared this channel.",
    });
    const channels = new SessionChannels("https://datalayer.ai/", fetched);
    await expect(
      channels.of("dlhk_test", { id: CHANNEL }, { id: BOB }),
    ).resolves.toBeUndefined();
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      external_user_id: BOB,
      external_user_name: "",
      place_id: CHANNEL,
      place_name: "",
    });
    expect(calls).toHaveLength(1);
  });

  it("raises Datalayer's refusal with its sentence, and refuses an answer naming no session", async () => {
    const paused = fetchOf(409, { detail: "This session is paused." });
    await expect(
      new SessionChannels("https://datalayer.ai", paused.fetched).of(
        "dlhk_test",
        { id: CHANNEL },
        { id: BOB },
      ),
    ).rejects.toMatchObject({ detail: "This session is paused.", status: 409 });
    const empty = fetchOf(200, { access_token: "t" });
    await expect(
      new SessionChannels("https://datalayer.ai", empty.fetched).of(
        "dlhk_test",
        { id: CHANNEL },
        { id: BOB },
      ),
    ).rejects.toThrow("named no session");
  });

  it("never sends the credential to a session API outside Datalayer", async () => {
    const { calls, fetched } = fetchOf(200, {
      ...exchanged,
      session_api: { agent: "desk", url: "https://elsewhere.example/sessions" },
    });
    const linked = await new SessionChannels(
      "https://datalayer.ai",
      fetched,
    ).of("dlhk_test", { id: CHANNEL }, { id: BOB });
    await expect(linked!.agents.startTurn(request)).rejects.toThrow(
      "untrusted",
    );
    expect(calls).toHaveLength(1);
  });
});
