import {
  DELIVERY_HEADER,
  DELIVERY_KEY_HEADER,
  DELIVERY_ROUTE,
  deliverySignature,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  type Logger,
  type SecretCipher,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import { deliverySecretData } from "./deliveries.js";
import {
  DiscordError,
  type ChannelView,
  type DiscordPort,
  type MessageBody,
} from "./discord-port.js";
import { missingPermissions } from "./permissions.js";
import type { Route } from "./server.js";
import type { DiscordStore, Installation } from "./store.js";

/**
 * An agent's own posts: Datalayer asks, signed as a delivery is, for one new
 * message in a channel of the installation's server (`POST
 * /datalayer/deliveries/:hostUid/post`), or for a channel's name and whether
 * the bot may write there (`…/place`). Answered at once: the message's id,
 * or a refusal in one sentence. The same key posts once; nothing is posted
 * in a thread or a direct message; a mention of many is refused here and
 * again by Discord (`allowed_mentions`); the text is never logged.
 */

export const POST_ROUTE = `${DELIVERY_ROUTE}/post`;
export const PLACE_ROUTE = `${DELIVERY_ROUTE}/place`;

/** The most a request may weigh. */
export const POST_BODY_LIMIT = 16 * 1024;
/** How old a signed request may be, in seconds. */
export const POST_TOLERANCE_SECONDS = 300;
/** Discord's limit for one message, the agent's line included. */
export const POST_TEXT_LIMIT = 2000;
/** How many people one post may mention. */
export const POST_MENTION_LIMIT = 5;
/** How long a channel read for a post is kept, and how many are. */
export const PLACE_CACHE_MS = 5 * 60 * 1000;
export const PLACE_CACHE_SIZE = 500;

/** Server channels a new message is posted in: text and announcement. */
const POSTABLE_TYPES = new Set([0, 5]);
const UNKNOWN_CHANNEL = 10003;

export type PostRefusal =
  | "unknown_installation"
  | "not_verified"
  | "invalid"
  | "too_long"
  | "mass_mentions"
  | "not_in_place"
  | "direct_refused"
  | "rate_limited"
  | "provider";

const STATUS: Readonly<Record<PostRefusal, number>> = {
  direct_refused: 403,
  invalid: 422,
  mass_mentions: 422,
  not_in_place: 409,
  not_verified: 401,
  provider: 502,
  rate_limited: 429,
  too_long: 422,
  unknown_installation: 404,
};

/** What each refusal says, in one sentence. */
export const POST_WORDS = {
  direct_refused:
    "An agent does not post in a direct message on Discord: only in a channel of the server.",
  invalid: "The request is not what this route takes.",
  mass_mentions: `The text would notify many people (@everyone, @here, a role, or more than ${POST_MENTION_LIMIT} people): refused unless notifying everyone is allowed.`,
  not_in_place:
    "The bot is not in that channel of this server, may not write there, or the channel does not exist.",
  not_text_channel:
    "That is not a text channel of this server: an agent posts a new message in a text or announcement channel, never in a thread.",
  not_verified: "The request is not signed by Datalayer for this installation.",
  provider:
    "Discord did not take the message: nothing was posted, and the same key may be sent again.",
  too_large: "The request is larger than 16 KB.",
  unknown_installation: "This installation is not known here.",
} as const;

const snowflake = z.string().regex(/^\d{15,22}$/);
const placeSchema = z
  .object({ id: snowflake, kind: z.enum(["channel", "direct"]) })
  .strict();

export const postSchema = z
  .object({
    agent: z.string().min(1).max(80),
    deployment_uid: z.string().min(1).max(128),
    key: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    mass_mentions: z.boolean().optional(),
    place: placeSchema,
    post: z.string().min(1).max(64),
    // Its length is said in a sentence of its own (`too_long`).
    text: z.string().min(1).max(POST_BODY_LIMIT),
  })
  .strict();

export const placeRequestSchema = z.object({ place: placeSchema }).strict();

/**
 * The last line of a post: whose it is, in small text, on one line that
 * mentions nobody.
 */
export function agentLine(agent: string): string {
  const name = agent.replace(/[<>@]/g, " ").replace(/\s+/g, " ").trim();
  return `-# ${name || "An agent"} · an agent on Datalayer`;
}

/**
 * Whom a text would notify: everyone (`@everyone`, `@here`), roles
 * (`<@&id>`), and the distinct people it mentions (`<@id>`, `<@!id>`).
 */
export function mentionsOf(text: string): {
  everyone: boolean;
  roles: boolean;
  users: string[];
} {
  return {
    everyone: /@(everyone|here)\b/.test(text),
    roles: /<@&\d+>/.test(text),
    users: [
      ...new Set([...text.matchAll(/<@!?(\d+)>/g)].map((one) => one[1]!)),
    ],
  };
}

/**
 * What Discord may ping for a post: the people it mentions, and everyone
 * and roles only when notifying everyone was allowed. Discord holds the
 * post to it, whatever the text says.
 */
export function allowedMentionsOf(
  text: string,
  massMentions: boolean,
): MessageBody["allowed_mentions"] {
  const { users } = mentionsOf(text);
  return {
    parse: massMentions ? ["everyone", "roles"] : [],
    // Discord takes at most 100 ids.
    ...(users.length ? { users: users.slice(0, 100) } : {}),
  };
}

export type PostDependencies = Readonly<{
  store: Pick<
    DiscordStore,
    "installationByHost" | "claimEvent" | "releaseEvent"
  >;
  cipher: Pick<SecretCipher, "decrypt">;
  /** The port of an installation's application: it posts with that bot's token. */
  portOf: (applicationId: string) => Promise<DiscordPort>;
  logger: Logger;
  nowSeconds?: () => number;
  /** The clock of the channel cache, in milliseconds. */
  now?: () => number;
}>;

class Refusal extends Error {
  constructor(
    readonly code: PostRefusal,
    readonly detail: string,
    readonly retryAfter?: number,
  ) {
    super(code);
  }
}

/** The two routes, over one small cache of the channels read for them. */
export function postRoutes(deps: PostDependencies): {
  post: Route;
  place: Route;
} {
  const now = deps.now ?? (() => Date.now());
  /** Channels read lately, by application and channel: a few minutes, bounded. */
  const places = new Map<string, { view: ChannelView; until: number }>();
  /** What a key posted first, while this process remembers: bounded as well. */
  const posted = new Map<string, { id: string; name: string }>();
  const keep = <T>(map: Map<string, T>, key: string, value: T): void => {
    map.delete(key);
    map.set(key, value);
    if (map.size > PLACE_CACHE_SIZE)
      map.delete(map.keys().next().value as string);
  };

  /** What Discord refused, as this route says it. */
  const refusalOf = (error: unknown): Refusal => {
    if (error instanceof Refusal) return error;
    if (error instanceof DiscordError) {
      if (error.status === 429) {
        const seconds = Math.max(1, error.retryAfter ?? 1);
        return new Refusal(
          "rate_limited",
          `Discord is limiting posts to this channel: try again in ${seconds} second${seconds === 1 ? "" : "s"}.`,
          seconds,
        );
      }
      if (
        error.noAccess ||
        error.status === 404 ||
        error.code === UNKNOWN_CHANNEL
      )
        return new Refusal("not_in_place", POST_WORDS.not_in_place);
    }
    return new Refusal("provider", POST_WORDS.provider);
  };

  /**
   * The channel, when it is a text channel of the installation's server
   * that the bot reads: read from Discord once in a few minutes.
   */
  const placeOf = async (
    installation: Installation,
    port: DiscordPort,
    channelId: string,
  ): Promise<ChannelView> => {
    const cacheKey = `${installation.applicationId}:${channelId}`;
    const cached = places.get(cacheKey);
    let view = cached && cached.until > now() ? cached.view : undefined;
    if (!view) {
      try {
        view = await port.channel(channelId);
      } catch (error) {
        throw refusalOf(error);
      }
      keep(places, cacheKey, { until: now() + PLACE_CACHE_MS, view });
    }
    // Another server's channel is never this installation's to post in,
    // whatever bot is in both.
    if (view.guildId !== installation.guildId)
      throw new Refusal("not_in_place", POST_WORDS.not_in_place);
    if (!POSTABLE_TYPES.has(view.type))
      throw new Refusal("not_in_place", POST_WORDS.not_text_channel);
    return view;
  };

  const mayPost = (installation: Installation): boolean =>
    missingPermissions(installation.permissions, [
      "VIEW_CHANNEL",
      "SEND_MESSAGES",
    ]).length === 0;

  /** Verify, parse and run one signed request; answer what it gave or its refusal. */
  const route =
    <T>(
      schema: z.ZodType<T>,
      work: (
        installation: Installation,
        body: T,
        header: (name: string) => string | undefined,
      ) => Promise<Record<string, unknown>>,
    ): Route =>
    async (
      request: IncomingMessage & { params?: Record<string, string> },
      response: ServerResponse,
    ) => {
      const answer = (status: number, body: Record<string, unknown>) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      const hostUid = request.params?.hostUid ?? "";
      try {
        const installation = hostUid
          ? await deps.store.installationByHost(hostUid)
          : undefined;
        if (
          !installation ||
          installation.state === "removed" ||
          !installation.deliverySecret
        )
          throw new Refusal(
            "unknown_installation",
            POST_WORDS.unknown_installation,
          );
        const header = (name: string) => {
          const value = request.headers[name.toLowerCase()];
          return Array.isArray(value) ? value[0] : value;
        };
        const rawBody = await rawBodyOf(request);
        if (!rawBody) throw new Refusal("invalid", POST_WORDS.too_large);
        const secret = deps.cipher.decrypt(
          installation.deliverySecret,
          deliverySecretData(installation),
        );
        if (
          !verified({
            key: installation.deliveryKey,
            keyHeader: header(DELIVERY_KEY_HEADER),
            nowSeconds: deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000),
            rawBody,
            secret,
            signature: header(SIGNATURE_HEADER),
            timestamp: header(TIMESTAMP_HEADER),
          })
        )
          throw new Refusal("not_verified", POST_WORDS.not_verified);
        let json: unknown;
        try {
          json = JSON.parse(rawBody.toString());
        } catch {
          throw new Refusal("invalid", POST_WORDS.invalid);
        }
        const parsed = schema.safeParse(json);
        if (!parsed.success) throw new Refusal("invalid", POST_WORDS.invalid);
        return answer(200, {
          ok: true,
          ...(await work(installation, parsed.data, header)),
        });
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        deps.logger.warn("post.refused", { error: error.code, host: hostUid });
        return answer(STATUS[error.code], {
          detail: error.detail,
          error: error.code,
          ok: false,
          ...(error.retryAfter === undefined
            ? {}
            : { retry_after: error.retryAfter }),
        });
      }
    };

  return {
    place: route(placeRequestSchema, async (installation, body) => {
      if (body.place.kind === "direct")
        throw new Refusal("direct_refused", POST_WORDS.direct_refused);
      const port = await deps.portOf(installation.applicationId);
      const view = await placeOf(installation, port, body.place.id);
      return {
        member: mayPost(installation),
        place: { id: view.id, name: view.name ?? "" },
      };
    }),

    post: route(postSchema, async (installation, body, header) => {
      const named = header(DELIVERY_HEADER);
      if (named && named !== body.post)
        throw new Refusal("invalid", POST_WORDS.invalid);
      const text = body.text.trim();
      if (!text) throw new Refusal("invalid", POST_WORDS.invalid);
      const line = agentLine(body.agent);
      const room = POST_TEXT_LIMIT - line.length - 1;
      if (text.length > room)
        throw new Refusal(
          "too_long",
          `The text is ${text.length} characters: Discord takes ${POST_TEXT_LIMIT} in one message and the line naming the agent takes ${line.length + 1}, which leaves ${room}.`,
        );
      const massMentions = body.mass_mentions === true;
      const mentioned = mentionsOf(text);
      if (
        !massMentions &&
        (mentioned.everyone ||
          mentioned.roles ||
          mentioned.users.length > POST_MENTION_LIMIT)
      )
        throw new Refusal("mass_mentions", POST_WORDS.mass_mentions);
      if (body.place.kind === "direct")
        throw new Refusal("direct_refused", POST_WORDS.direct_refused);
      const port = await deps.portOf(installation.applicationId);
      const view = await placeOf(installation, port, body.place.id);
      const place = { id: view.id, name: view.name ?? "" };
      // The same key posts once, whichever replica is asked.
      const claim = `post:${installation.hostUid}:${body.key}`;
      if (!(await deps.store.claimEvent(claim)))
        return {
          duplicate: true,
          id: posted.get(claim)?.id ?? "",
          place,
        };
      let sent;
      try {
        sent = await port.createMessage(view.id, {
          allowed_mentions: allowedMentionsOf(text, massMentions),
          content: `${text}\n${line}`,
        });
      } catch (error) {
        // Nothing was posted: the key may be sent again.
        await deps.store.releaseEvent(claim);
        const refusal = refusalOf(error);
        // What was read of the channel no longer holds.
        if (refusal.code === "not_in_place")
          places.delete(`${installation.applicationId}:${view.id}`);
        throw refusal;
      }
      keep(posted, claim, { id: sent.id, name: place.name });
      deps.logger.info("post.sent", {
        characters: text.length,
        host: installation.hostUid,
        place: view.id,
        post: body.post,
      });
      return { duplicate: false, id: sent.id, place };
    }),
  };
}

/** The raw body, or `undefined` when it is larger than the limit. */
async function rawBodyOf(
  request: IncomingMessage,
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > POST_BODY_LIMIT) tooLarge = true;
    else chunks.push(chunk as Buffer);
  }
  return tooLarge ? undefined : Buffer.concat(chunks);
}

/**
 * Whether a request is Datalayer's for this installation, now: a timestamp
 * within five minutes, the key the registration was answered named by the
 * request (a secret kept without a key is refused: no shared-secret window
 * for posts), and the signature of `<timestamp>.<body>` compared in
 * constant time.
 */
export function verified(input: {
  key?: string;
  keyHeader?: string;
  nowSeconds: number;
  rawBody: Buffer;
  secret: string;
  signature?: string;
  timestamp?: string;
}): boolean {
  const stamp = Number(input.timestamp);
  if (
    !input.timestamp ||
    !Number.isInteger(stamp) ||
    Math.abs(input.nowSeconds - stamp) > POST_TOLERANCE_SECONDS
  )
    return false;
  if (!input.key || input.keyHeader !== input.key) return false;
  const expected = Buffer.from(
    deliverySignature(input.secret, stamp, input.rawBody),
  );
  const given = Buffer.from(input.signature ?? "");
  return expected.length === given.length && timingSafeEqual(expected, given);
}
