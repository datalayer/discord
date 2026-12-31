import { HostKeyCredentials } from "@datalayer/agent-runtimes/lib/portable/hosts";
import { beforeEach, describe, expect, it } from "vitest";

import {
  deliverySecretData,
  type DeliveryQueueJob,
} from "../../src/deliveries.js";
import {
  DIRECT,
  discordShape,
  externalIdOf,
  hostKeyLookup,
  targetOf,
  type DiscordTurn,
  type ThreadKey,
} from "../../src/domain.js";
import type { MessageJob } from "../../src/gateway.js";
import type { InteractionJob } from "../../src/interactions.js";
import { NO_MENTIONS } from "../../src/render.js";
import { WAITING } from "../../src/worker.js";
import { refusalWords, WORDS } from "../../src/words.js";
import {
  ALICE,
  APPLICATION,
  BOB,
  CHANNEL,
  GUILD,
  id,
  installation,
  presentation,
  testCipher,
} from "../support/discord.js";
import { MemoryStore } from "../../src/store.js";
import { connected, harness, press, type Harness } from "../support/worker.js";

/**
 * Direct messages to the bot (DC-203): a DM names no server, so it goes to
 * the one server of the application where the person is linked, or the one
 * they chose among several from a select that holds their question. It is
 * the person's own session there, place `direct`: an application shipped
 * to no channel answers in the DM, and a channel no agent was shipped to
 * answers nobody. A person linked nowhere is told how to link. An approval of a
 * DM's turn is its card, in the DM.
 */

const DM = id(800);
const OTHER = id(4);

function dm(overrides: Partial<MessageJob> = {}, n = 900): MessageJob {
  return {
    applicationId: APPLICATION,
    authorId: ALICE,
    authorName: "alice",
    channelId: DM,
    content: "What is on my plate today?",
    id: id(n),
    kind: "message",
    mentioned: false,
    receivedAt: Date.UTC(2026, 9, 16, 12),
    ...overrides,
  };
}

describe("direct messages (DC-203)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = harness();
    await connected(h);
    // What a person's use of @Datalayer in the server left: linked there.
    await h.store.setLinked(APPLICATION, GUILD, ALICE, true);
    // Writer, shipped to no channel, is the server's default; no agent
    // was shipped to any channel.
    h.hosts.self = {
      ...h.hosts.self,
      anywhere: "",
      defaultDeployment: "deployment-2",
    };
  });

  /** Where the bot posted, by channel. */
  const posts = (one: Harness = h) =>
    one.port.calls
      .filter(
        (call) =>
          call.method === "createMessage" || call.method === "editMessage",
      )
      .map((call) => call.args[0]);

  it("answers a linked person in the DM as their own session, place direct, with the application kept to direct messages", async () => {
    await h.worker.handle(dm());
    const [turn] = h.agent.started;
    expect(turn?.applicationId).toBe("deployment-2");
    expect(turn?.externalUserId).toBe(ALICE);
    expect(turn?.prompt).toBe("What is on my plate today?");
    expect(turn?.provenance.key).toEqual({
      applicationId: APPLICATION,
      channelId: DM,
      guildId: DIRECT,
      thread: DM,
    });
    expect(h.agent.targets[0]?.target).toMatchObject({
      channelId: DM,
      guildId: DIRECT,
      threadId: DM,
    });
    expect(new Set(posts())).toEqual(new Set([DM]));
    for (const body of h.port.bodies("createMessage"))
      expect(body.allowed_mentions).toEqual(NO_MENTIONS);
    expect(JSON.stringify(h.port.bodies("editMessage"))).toContain("Hello.");
    expect(
      h.port.calls
        .filter((call) => call.method.endsWith("Reaction"))
        .map((call) => [call.method, call.args[2]]),
    ).toEqual([
      ["addReaction", WAITING],
      ["removeReaction", WAITING],
    ]);
    expect(h.port.count("startThread")).toBe(0);
  });

  it("tells a person linked nowhere how to link, once, and runs nothing", async () => {
    const bob = dm({ authorId: BOB, authorName: "bob" }, 901);
    await h.worker.handle(bob);
    await h.worker.handle(bob);
    expect(h.agent.started).toEqual([]);
    expect(h.port.bodies("createMessage").map((one) => one.content)).toEqual([
      WORDS.directNotLinked,
    ]);
  });

  it("refuses in a channel and in a thread no agent was shipped to, naming the channel's id", async () => {
    // /ask in the channel, the default being Writer.
    await h.worker.handle(h.job({ n: 902 }));
    // A mention in a thread.
    h.port.channels.set(id(510), { id: id(510), parentId: CHANNEL, type: 11 });
    await h.worker.message({
      ...dm({}, 903),
      channelId: id(510),
      content: `<@${APPLICATION}> Same question`,
      guildId: GUILD,
      mentioned: true,
    });
    expect(h.agent.started).toEqual([]);
    // A thread is checked as its parent channel.
    const words = refusalWords("not-shipped-here", { channelId: CHANNEL });
    expect(words).toContain(CHANNEL);
    expect(h.port.bodies("followUp").at(-1)?.content).toBe(words);
    expect(h.port.bodies("createMessage").at(-1)?.content).toBe(words);
  });

  it("asks a person linked in several servers which one, holds their question, and answers it once there, for them only", async () => {
    await h.store.saveInstallation(
      installation(h.cipher, { guildId: OTHER, hostUid: "host-other" }),
    );
    await h.store.setLinked(APPLICATION, OTHER, ALICE, true);
    await h.worker.handle(dm({}, 904));
    expect(h.agent.started).toEqual([]);
    const offer = h.port.bodies("createMessage").at(-1)!;
    const menu = (
      offer.components?.[0] as {
        components: Array<{
          custom_id: string;
          options: Array<{ value: string }>;
        }>;
      }
    ).components[0]!;
    expect(menu.options.map((one) => one.value).sort()).toEqual(
      [GUILD, OTHER].sort(),
    );
    const choose = (userId: string, n: number) => {
      const { command, ...job } = h.job({ n, userId });
      void command;
      return {
        ...job,
        component: {
          kind: "direct" as const,
          renderId: menu.custom_id.split(":")[2]!,
        },
        key: {
          applicationId: APPLICATION,
          channelId: DM,
          guildId: DIRECT,
          thread: DM,
        } satisfies ThreadKey,
        threadFromOriginal: false,
        type: 3,
        values: [OTHER],
      };
    };
    await h.worker.handle(choose(BOB, 905));
    expect(h.port.bodies("followUp").at(-1)?.content).toBe(WORDS.notYours);
    expect(h.agent.started).toEqual([]);

    await h.worker.handle(choose(ALICE, 906));
    expect(await h.store.directChoice(APPLICATION, ALICE)).toBe(OTHER);
    expect(h.port.bodies("editOriginal").at(-1)?.content).toContain(
      "Your direct messages go to",
    );
    // The held question, answered once, as the person, in the DM.
    expect(h.agent.started).toHaveLength(1);
    expect(h.agent.started[0]?.prompt).toBe("What is on my plate today?");
    expect(h.agent.started[0]?.externalUserId).toBe(ALICE);
    await h.worker.handle(choose(ALICE, 907));
    expect(h.port.bodies("followUp").at(-1)?.content).toBe(
      WORDS.alreadyAnswered,
    );
    expect(h.agent.started).toHaveLength(1);
    // Later DMs go there without asking.
    await h.worker.handle(dm({ content: "And tomorrow?" }, 908));
    expect(h.agent.started).toHaveLength(2);
    // Forgotten with the person.
    await h.store.forgetUser(APPLICATION, ALICE);
    expect(await h.store.directChoice(APPLICATION, ALICE)).toBeUndefined();
  });

  it("delivers a DM turn's approval as its card, in the DM", async () => {
    const one = installation(h.cipher);
    await h.store.saveInstallation({
      ...one,
      deliverySecret: h.cipher.encrypt("secret", deliverySecretData(one)),
    });
    await h.store.setAllowances(APPLICATION, GUILD, [
      {
        applicationId: "deployment-2",
        scope: "direct",
        enabled: true,
        name: "Writer",
      },
    ]);
    h.asPerson.approvals.set("ap-dm", {
      owner: ALICE,
      presentation: presentation(),
    });
    const delivered: DeliveryQueueJob = {
      delivery: {
        delivery: "dlv-dm",
        event: "approval.requested",
        payload: {
          approval_id: "ap-dm",
          deployment_uid: "deployment-2",
          presentation: "v1",
          session_uid: "discord-session",
          target: targetOf({
            key: {
              applicationId: APPLICATION,
              channelId: DM,
              guildId: DIRECT,
              thread: DM,
            },
            messageId: id(909),
            private: false,
            threadExists: true,
            userId: ALICE,
          }),
          tool_name: "send_email",
        },
      },
      hostUid: one.hostUid,
      kind: "delivery",
    };
    await h.worker.handle(delivered);
    const posted = h.port.calls.filter(
      (call) => call.method === "createMessage",
    );
    expect(posted).toHaveLength(1);
    expect(posted[0]?.args[0]).toBe(DM);
    const card = JSON.stringify(posted[0]?.args[1]);
    expect(card).toContain("Approve");
    expect(card).toContain("Reject");
  });
});

/**
 * The same direct messages through the service's own credential exchange
 * (`HostKeyCredentials` over `hostKeyLookup`, as `index.ts` wires them):
 * a DM's key names no server, so the exchange is made with the key of the
 * installation the worker resolved from the person's link.
 */
describe("direct messages through the host key exchange", () => {
  const API = "https://datalayer.test";
  let h: Harness;
  /** The exchanges asked of Datalayer: the host key and the body of each. */
  let exchanges: Array<{ hostKey: string | null; body: unknown }>;
  /** The store's reads of an installation, counted. */
  let reads: number;

  beforeEach(async () => {
    exchanges = [];
    reads = 0;
    const cipher = testCipher();
    const store = new MemoryStore();
    const installationOf = store.installation.bind(store);
    store.installation = async (...args) => {
      reads += 1;
      return installationOf(...args);
    };
    const credentials = new HostKeyCredentials<DiscordTurn>(
      API,
      hostKeyLookup(cipher),
      discordShape,
      async (_url, init) => {
        const body = JSON.parse(init?.body as string) as {
          deployment_uid: string;
        };
        exchanges.push({
          body,
          hostKey: new Headers(init?.headers).get("x-datalayer-host-key"),
        });
        return Response.json({
          access_token: "host-token",
          deployment: {
            agentspec_name: "Writer",
            agentspec_uid: "spec-1",
            uid: body.deployment_uid,
            version: 1,
          },
          exp: 0,
          expires_in: 900,
          host_uid: "host-1",
          principal_uid: "principal-alice",
          session_api: { agent: "writer", url: `${API}/sessions` },
          token_type: "Bearer",
        });
      },
    );
    h = harness(store, undefined, cipher, undefined, credentials);
    await connected(h);
    await h.store.setLinked(APPLICATION, GUILD, ALICE, true);
    h.hosts.self = {
      ...h.hosts.self,
      anywhere: "",
      defaultDeployment: "deployment-2",
    };
  });

  const said = () =>
    [...h.port.bodies("createMessage"), ...h.port.bodies("editMessage")].map(
      (one) => JSON.stringify(one),
    );

  it("answers a direct message with the key of the server the person is linked in, read from no store", async () => {
    await h.worker.handle(dm());
    expect(said().join()).not.toContain("could not finish");
    expect(said().join()).toContain("Hello.");
    expect(h.agent.started).toHaveLength(1);
    expect(exchanges[0]).toEqual({
      body: {
        deployment_uid: "deployment-2",
        external_user_id: ALICE,
        place: { id: DM, kind: "direct" },
      },
      hostKey: "dlhk_test_key",
    });
    // The DM's key still names no server; its installation is the linked one.
    const [turn] = h.agent.started;
    expect(turn?.provenance.key.guildId).toBe(DIRECT);
    expect(turn?.provenance.installation).toEqual({
      applicationId: APPLICATION,
      guildId: GUILD,
      hostKey: (await h.store.installation(APPLICATION, GUILD))?.hostKey,
      state: "active",
    });
  });

  it("reads no installation for the exchange, in a server or in a direct message", async () => {
    await h.worker.handle(dm());
    const direct = reads;
    reads = 0;
    h.hosts.self = { ...h.hosts.self, anywhere: "deployment-1" };
    await h.worker.handle(h.job({ n: 930 }));
    expect(exchanges.length).toBeGreaterThanOrEqual(2);
    expect(exchanges.at(-1)?.hostKey).toBe("dlhk_test_key");
    // One read each: the worker's own, to find the installation.
    expect(direct).toBe(1);
    expect(reads).toBe(1);
  });

  it("exchanges with the server the person chose among several, never another's key", async () => {
    await h.store.saveInstallation({
      ...installation(h.cipher, { guildId: OTHER }),
      hostKey: h.cipher.encrypt(
        "dlhk_other_key",
        externalIdOf(APPLICATION, OTHER),
      ),
    });
    await h.store.setLinked(APPLICATION, OTHER, ALICE, true);
    await h.store.setDirectChoice(APPLICATION, ALICE, OTHER);
    await h.worker.handle(dm({}, 931));
    expect(exchanges.map((one) => one.hostKey)).toEqual(["dlhk_other_key"]);
  });

  it("exchanges nothing for a person linked nowhere, whatever their message says", async () => {
    await h.worker.handle(
      dm(
        {
          authorId: BOB,
          authorName: "bob",
          content: `guild ${GUILD} installation ${APPLICATION}:${GUILD}`,
        },
        932,
      ),
    );
    expect(exchanges).toEqual([]);
    expect(h.agent.started).toEqual([]);
    expect(h.port.bodies("createMessage").map((one) => one.content)).toEqual([
      WORDS.directNotLinked,
    ]);
  });

  it("gives no key for an installation of another server than the key's, of another application, or removed", async () => {
    const lookup = hostKeyLookup(h.cipher);
    const one = installation(h.cipher);
    const request = (
      key: Partial<ThreadKey>,
      over: Partial<DiscordTurn["installation"]> = {},
    ) => ({
      applicationId: "deployment-1",
      externalEventId: "discord:1",
      externalUserId: ALICE,
      principalId: "",
      prompt: "",
      provenance: {
        installation: { ...one, ...over },
        key: {
          applicationId: APPLICATION,
          channelId: CHANNEL,
          guildId: GUILD,
          thread: "",
          ...key,
        },
        messageId: id(1),
        private: false,
        threadExists: false,
        userId: ALICE,
      },
    });
    expect(await lookup(request({}))).toBe("dlhk_test_key");
    expect(await lookup(request({ guildId: DIRECT }))).toBe("dlhk_test_key");
    expect(await lookup(request({ guildId: OTHER }))).toBeUndefined();
    expect(await lookup(request({ applicationId: id(77) }))).toBeUndefined();
    expect(await lookup(request({}, { state: "removed" }))).toBeUndefined();
    // A sealed key opens only as the installation it was sealed for.
    await expect(lookup(request({}, { guildId: OTHER }))).resolves.toBe(
      undefined,
    );
    await expect(
      lookup(request({ guildId: DIRECT }, { guildId: OTHER })),
    ).rejects.toThrow();
  });

  it("opens in Datalayer from a direct message's card, as the server's installation", async () => {
    const renderId = "0123456789abcdef0123456789abcdef";
    await h.store.saveComponent({
      applicationId: APPLICATION,
      guildId: GUILD,
      kind: "open",
      ownerId: ALICE,
      payload: {
        applicationId: "deployment-2",
        kind: "session",
        target: "01KA0000000000000000000001",
      },
      renderId,
    });
    const pressed: InteractionJob = {
      ...press(h, "open", renderId, ALICE, 933),
      key: {
        applicationId: APPLICATION,
        channelId: DM,
        guildId: DIRECT,
        thread: DM,
      },
    };
    await h.worker.handle(pressed);
    expect(exchanges.map((one) => one.hostKey)).toEqual(["dlhk_test_key"]);
    expect(h.hosts.handoffs).toEqual([
      { kind: "session", target: "01KA0000000000000000000001", user: ALICE },
    ]);
  });

  it("says a server that is not connected as that, not as a failure", async () => {
    // No key for the turn: what the exchange throws is the shape's sentence.
    const refusing = new HostKeyCredentials<DiscordTurn>(
      API,
      async () => undefined,
      discordShape,
    );
    const store = new MemoryStore();
    const one = harness(store, undefined, testCipher(), undefined, refusing);
    await connected(one);
    await one.worker.handle(one.job({ n: 934 }));
    expect(one.port.bodies("followUp").at(-1)?.content).toBe(
      WORDS.notConnected,
    );
  });
});
