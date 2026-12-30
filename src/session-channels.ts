import {
  HOST_KEY_HEADER,
  HostRefusedError,
  HttpAgentClient,
  type AgentClient,
} from "@datalayer/agent-runtimes/lib/portable/hosts";

import { SELF } from "./discord-port.js";
import { discordShape, type DiscordTurn } from "./domain.js";

/**
 * A session's channel: a session of an installed agent declared this Discord
 * channel, so what is asked of @Datalayer there is a turn of that session,
 * said by "<name> in Discord channel #<channel>". Datalayer is the record of
 * which channel belongs to which session: it is asked at each mention with
 * the installation's host key and never kept here, so a link removed there
 * stops at the next mention.
 */

/** Where the channel credential is asked for. */
export const CHANNEL_TOKEN_PATH =
  "/api/ai-agents/v1/agents/hosts/self/channels/token";

/** What a mention in a session's channel posts with. */
export type LinkedChannel = Readonly<{
  /** The session's address: `<AGENT_ULID>:<SESSION_ULID>`. */
  address: string;
  /** Posts to this one session only: its channel credential in hand. */
  agents: AgentClient<DiscordTurn>;
  /** "<name> in Discord channel #<channel>": how the turn is signed. */
  saidBy: string;
  /** The session's uid, as the runtime's session API names it. */
  sessionId: string;
  /**
   * Present for the first message served through a new link: what is said
   * once in the channel, whose agent the session is of and who linked it.
   */
  linked?: Readonly<{ agent: string; by: string }>;
}>;

/** What is said once in a channel, at the first mention served through a new link. */
export function linkNotice(linked: { agent: string; by: string }): string {
  const agent = linked.agent ? ` of ${linked.agent}` : "";
  const by = linked.by ? ` Linked by ${linked.by}.` : "";
  return `This channel is linked to a Datalayer session${agent}: mentions of ${SELF} here are part of it.${by}`;
}

/** What is said when Datalayer does not let a message into the channel's session. */
export function channelRefusal(detail: string): string {
  return `Datalayer did not let this message into the channel's session: ${detail}`;
}

/** Whether a Discord channel is a session's, and the credential to post in it. */
export interface SessionChannelSource {
  of(
    /** The installation's host key, as the worker holds it for the mention. */
    hostKey: string,
    /** The channel (a thread's parent), and its name when the mention's own read gave it. */
    channel: Readonly<{ id: string; name?: string }>,
    author: Readonly<{ id: string; name?: string }>,
  ): Promise<LinkedChannel | undefined>;
}

type Exchanged = {
  access_token?: unknown;
  said_by?: unknown;
  session?: { address?: unknown; agent_uid?: unknown; uid?: unknown };
  session_api?: { agent?: unknown; url?: unknown };
  deployment?: { uid?: unknown };
  link?: { agent?: unknown; declared_by_name?: unknown; first?: unknown };
};

/** One line of plain text: no line break, no Discord markup that mentions or links. */
const plain = (value: unknown): string =>
  text(value)
    .replace(/[<>@\n\r]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);

const text = (value: unknown): string =>
  typeof value === "string" ? value : "";

/**
 * The channel credential exchange: the installation's key, the channel and
 * the Discord author, exchanged at ai-agents for a short-lived credential
 * that posts in the one session that declared the channel. No account link
 * is asked of the author: they are a guest of that session, never more —
 * the credential resumes nothing, answers no approval (an approval waits
 * for a person signed in to Datalayer) and reads no memory.
 */
export class SessionChannels implements SessionChannelSource {
  constructor(
    readonly apiUrl: string,
    readonly fetchImplementation: typeof fetch = fetch,
  ) {}

  async of(
    hostKey: string,
    channel: Readonly<{ id: string; name?: string }>,
    author: Readonly<{ id: string; name?: string }>,
  ): Promise<LinkedChannel | undefined> {
    const response = await this.fetchImplementation(
      `${this.apiUrl.replace(/\/+$/, "")}${CHANNEL_TOKEN_PATH}`,
      {
        body: JSON.stringify({
          external_user_id: author.id,
          external_user_name: author.name ?? "",
          place_id: channel.id,
          place_name: channel.name ?? "",
        }),
        headers: {
          "content-type": "application/json",
          [HOST_KEY_HEADER]: hostKey,
        },
        method: "POST",
      },
    );
    // No session declared this channel: a mention like any other.
    if (response.status === 404) return undefined;
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        detail?: unknown;
      };
      throw new HostRefusedError(
        response.status,
        text(body.detail) || "refused",
        "Datalayer refused the channel credential exchange",
      );
    }
    const exchanged = (await response.json()) as Exchanged;
    const accessToken = text(exchanged.access_token);
    const sessionApiUrl = text(exchanged.session_api?.url);
    const sessionId = text(exchanged.session?.uid);
    const address = text(exchanged.session?.address);
    if (!accessToken || !sessionApiUrl || !sessionId || !address)
      throw new Error("Datalayer named no session for the channel.");
    return {
      address,
      // The session API's host is checked against Datalayer's by the client
      // before the credential is sent anywhere.
      agents: new HttpAgentClient<DiscordTurn>(
        this.apiUrl,
        {
          forTurn: async () => ({
            accessToken,
            agent: text(exchanged.session_api?.agent),
            bindable: false,
            deploymentUid: text(exchanged.deployment?.uid),
            sessionApiUrl,
          }),
        },
        discordShape,
        this.fetchImplementation,
      ),
      saidBy: text(exchanged.said_by),
      sessionId,
      ...(exchanged.link?.first === true
        ? {
            linked: {
              agent: plain(exchanged.link.agent),
              by: plain(exchanged.link.declared_by_name),
            },
          }
        : {}),
    };
  }
}
