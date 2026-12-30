import {
  MemoryWorkQueue,
  quotaWords,
  renderApproval,
  TurnState,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { approvalCard } from "../src/approval-card.js";
import {
  commandsNamed,
  parseCommands,
  type CommandDefinition,
} from "../src/commands.js";
import {
  ApplicationKeys,
  CUSTOM_INTERACTIONS_ROUTE,
  customInteractionsRoute,
} from "../src/custom-apps.js";
import {
  asSelf,
  HttpDiscordPort,
  SELF,
  selfGrowth,
} from "../src/discord-port.js";
import { NOT_CONNECTED } from "../src/domain.js";
import {
  ASK_MESSAGE_LABEL,
  askMessageTitle,
  RESPONSE,
} from "../src/interactions.js";
import { DiscordRateLimiter } from "../src/rate-limit.js";
import { finalBodies } from "../src/render.js";
import type { DiscordJob } from "../src/resources.js";
import { MemoryStore } from "../src/store.js";
import { refusalWords, WORDS } from "../src/words.js";
import {
  ALICE,
  APPLICATION,
  APPLICATION_NAME,
  broughtApp,
  CHANNEL,
  FakeClock,
  FakeHosts,
  GUILD,
  id,
  presentation,
  quietLogger,
  serve,
  signingKey,
  testCipher,
} from "./support/discord.js";

/**
 * Every application is one a person brought, under its own name: what the
 * service says names the application it is said by — its own mention, which
 * Discord shows as its bot's name, or its name where no mention renders —
 * and never a shared "@Datalayer" application.
 */
const MENTION = `<@${APPLICATION}>`;
const NOW = Date.UTC(2026, 9, 16, 12);

const commandsJson = (): string =>
  readFileSync(new URL("../commands/commands.json", import.meta.url), "utf8");

describe("a sentence names the application it is said by", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("says no @Datalayer in any sentence of the sources, nor in a command", () => {
    const sources = new URL("../src/", import.meta.url);
    const said: string[] = [];
    for (const name of readdirSync(sources, { recursive: true })
      .map(String)
      .filter((one) => one.endsWith(".ts"))) {
      const code = readFileSync(new URL(name, sources), "utf8")
        // Comments say what they like.
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      for (const [index, line] of code.split("\n").entries())
        if (line.includes("@Datalayer")) said.push(`${name}:${index + 1}`);
    }
    expect(said).toEqual([]);
    expect(commandsJson()).not.toContain("@Datalayer");
  });

  it("puts the application's own mention in what the port sends, with no call but the one that says it", async () => {
    const sent: Array<{ url: string; body: string }> = [];
    const port = new HttpDiscordPort(
      { applicationId: APPLICATION, botToken: "test-only" },
      new DiscordRateLimiter(new FakeClock()),
      async (url, init) => {
        sent.push({ body: init?.body as string, url: url as string });
        return new Response(JSON.stringify({ channel_id: CHANNEL, id: id(7) }));
      },
    );
    const said = {
      allowed_mentions: { parse: [] },
      content: `${WORDS.mentionToContinue}\n${refusalWords("channel-denied")}`,
    };
    await port.createMessage(CHANNEL, said);
    await port.editMessage(CHANNEL, id(7), said);
    await port.editOriginal("interaction-token-for-tests", said);
    await port.followUp("interaction-token-for-tests", said);
    expect(sent).toHaveLength(4);
    for (const { body } of sent) {
      expect(body).toContain(
        `Mention ${MENTION} with your question to continue: ${MENTION} reads only messages that mention it.`,
      );
      expect(body).toContain(`${MENTION} is turned off in this channel`);
      expect(body).not.toContain(SELF);
      expect(body).not.toContain("@Datalayer");
      // Named, never pinged.
      expect(body).toContain('"allowed_mentions":{"parse":[]}');
    }
    expect(NOT_CONNECTED).toContain(`connects ${SELF} to it`);
  });

  it("keeps what is cut to Discord's limit within it once the mention is in", () => {
    // A kind the service does not know: said under the application's mention.
    const state = new TurnState();
    state.apply({
      kind: "ask",
      question: { kind: "vote", prompt: "p ".repeat(960) },
    } as never);
    for (const body of finalBodies(state)) {
      const sent = asSelf(body.content ?? "", id(99_999).padEnd(20, "0"));
      expect(sent.length).toBeLessThanOrEqual(2000);
      expect(sent).not.toContain(SELF);
    }
    expect(selfGrowth(`${SELF} and ${SELF}`)).toBe(34);
    expect(selfGrowth("nobody")).toBe(0);
  });

  it("leaves an agent's own words alone, and what names nobody as it is", () => {
    const answer = JSON.stringify({ content: "Our handle is @Datalayer." });
    expect(asSelf(answer, APPLICATION)).toBe(answer);
    expect(asSelf(`"Ask ${SELF}."`, APPLICATION)).toBe(`"Ask ${MENTION}."`);
  });

  async function endpoint() {
    const key = signingKey();
    const store = new MemoryStore();
    const cipher = testCipher();
    await broughtApp(store, cipher, key.publicKey);
    const reads: string[] = [];
    const served = await serve({
      [`POST ${CUSTOM_INTERACTIONS_ROUTE}`]: customInteractionsRoute(
        {
          cipher,
          hosts: new FakeHosts().client,
          logger: quietLogger(),
          now: () => NOW,
          queue: new MemoryWorkQueue<DiscordJob>(),
          store,
        },
        new ApplicationKeys({
          customApp: async (applicationId) => {
            reads.push(applicationId);
            return store.customApp(applicationId);
          },
        }),
      ),
    });
    close = served.close;
    const at = String(Math.floor(NOW / 1000));
    const post = async (interaction: Record<string, unknown>) => {
      const body = JSON.stringify({
        application_id: APPLICATION,
        channel: { id: CHANNEL, type: 0 },
        guild_id: GUILD,
        member: { user: { id: ALICE, username: "alice" } },
        token: "interaction-token-for-tests",
        version: 1,
        ...interaction,
      });
      const response = await fetch(
        `${served.url}/discord/interactions/${APPLICATION}`,
        {
          body,
          headers: {
            "content-type": "application/json",
            "x-signature-ed25519": key.sign(at, body),
            "x-signature-timestamp": at,
          },
          method: "POST",
        },
      );
      return (await response.json()) as {
        data: { content?: string; title?: string; components?: unknown };
        type: number;
      };
    };
    return { post, reads };
  }

  it("names the application in what the ingress says at once, and in the message command's modal, with one store read for all of them", async () => {
    const { post, reads } = await endpoint();
    const unknown = await post({
      data: { name: "nobody-knows", type: 1 },
      id: id(901),
      type: 2,
    });
    expect(unknown.data.content).toBe(
      `This command is not one ${MENTION} knows.`,
    );
    const button = await post({
      data: { component_type: 2, custom_id: "not-ours" },
      id: id(902),
      type: 3,
    });
    expect(button.data.content).toBe(
      `This button is not one ${MENTION} knows. Nothing was done.`,
    );
    const target = id(903);
    const modal = await post({
      data: {
        name: "Ask Datalayer",
        resolved: {
          messages: {
            [target]: { author: { id: ALICE }, content: "Hi.", id: target },
          },
        },
        target_id: target,
        type: 3,
      },
      id: id(904),
      type: 2,
    });
    expect(modal.type).toBe(RESPONSE.modal);
    expect(modal.data.title).toBe(`Ask ${APPLICATION_NAME}`);
    expect(JSON.stringify(modal.data.components)).toContain(ASK_MESSAGE_LABEL);
    expect(JSON.stringify(modal)).not.toContain("Datalayer do");
    // The name comes with the key the ingress already keeps: nothing more is read.
    expect(reads).toEqual([APPLICATION]);
  });

  it("keeps a modal's title and label within Discord's 45 characters, whatever the name", () => {
    expect(askMessageTitle("N".repeat(32)).length).toBeLessThanOrEqual(45);
    expect(askMessageTitle("N".repeat(80))).toHaveLength(45);
    expect(ASK_MESSAGE_LABEL.length).toBeLessThanOrEqual(45);
  });

  it("refuses an application kept without its name: it is installed again", async () => {
    const store = new MemoryStore();
    await broughtApp(store, testCipher());
    const kept = await store.customApp(APPLICATION);
    const keys = new ApplicationKeys({
      customApp: async () => ({ ...kept!, name: "" }),
    });
    await expect(keys.of(APPLICATION)).rejects.toThrow(/install it again/);
  });

  it("registers each command's description under the application's own name, within Discord's limits", () => {
    const commands = parseCommands(JSON.parse(commandsJson()));
    const named = commandsNamed(commands, APPLICATION_NAME);
    const text = JSON.stringify(named);
    expect(text).toContain(`"Administer ${APPLICATION_NAME} in this server"`);
    expect(text).toContain(`whether ${APPLICATION_NAME}'s later posts`);
    expect(text).not.toContain(SELF);
    // Names are left as they are, and so is what names nobody.
    expect(named.map((one) => one.name)).toEqual(
      commands.map((one) => one.name),
    );
    // Discord's longest application name, and a quote in one.
    const longest = commandsNamed(commands, "N".repeat(32));
    expect(parseCommands(longest)).toHaveLength(commands.length);
    expect(JSON.stringify(commandsNamed(commands, 'The "Desk"'))).toContain(
      'Pause The \\"Desk\\" in this server',
    );
    const long: CommandDefinition[] = [
      {
        contexts: [0],
        description: `${"x".repeat(90)} ${SELF}`,
        integration_types: [0],
        name: "long",
        type: 1,
      },
    ];
    expect(() => commandsNamed(long, "N".repeat(32))).toThrow(/longer than/);
  });

  it("has the shared host library name the application in its own sentences", () => {
    const quota = quotaWords(
      { limit: 60, ok: false, resetsAt: new Date(0), scope: "user" },
      "this server",
      SELF,
    );
    expect(quota.startsWith(`${SELF} has answered 60 questions`)).toBe(true);
    const unknown = presentation({ tool_name: "a_tool_nobody_renders" });
    expect(renderApproval(unknown, SELF).reasons.join(" ")).not.toContain(
      "@Datalayer",
    );
    const card = asSelf(
      JSON.stringify(
        approvalCard(unknown, {
          appName: "Desk",
          ids: { approve: "a", open: "o", reject: "r" },
        }).body,
      ),
      APPLICATION,
    );
    expect(card).toContain(`${MENTION} has no way yet to show`);
    expect(card).not.toContain("@Datalayer");
    expect(card).not.toContain(SELF);
    // The mention is whole: Markdown's escape did not break it.
    expect(card).not.toContain("\\\\<@");
  });
});
