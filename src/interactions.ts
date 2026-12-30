import {
  usableAllowances,
  type DatalayerHostClient,
  type EncryptedSecret,
  type Logger,
  type SecretCipher,
  type WorkQueue,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import { asSelf, SELF } from "./discord-port.js";
import { DIRECT, externalIdOf, type ThreadKey } from "./domain.js";
import { EPHEMERAL, NO_MENTIONS } from "./render.js";
import type { DiscordJob } from "./resources.js";
import type { DiscordStore } from "./store.js";
import { BodyTooLargeError, rawBodyOf, signedByDiscord } from "./verify.js";

/**
 * `POST /discord/interactions/<application id>` (DC-102): find the
 * application of the path (404 otherwise), verify the signature and the
 * window on the raw body with its public key (401 otherwise), answer PING,
 * normalize, claim the interaction id and enqueue its job in one
 * transaction, and answer inline within three seconds — a deferral whose
 * ephemeral state is decided here, a modal, autocomplete from the cache, or,
 * when nothing could be persisted, an ephemeral refusal (Discord does not
 * retry an interaction). One network call at most before answering: an
 * /ask by a member whose link code is pending asks Datalayer whether they
 * are linked now, since the cached status was written before they confirmed.
 */

/** How long the ingress waits for Datalayer's link status: Discord waits three seconds in all. */
export const LINK_CHECK_MS = 1_500;

/** Interaction types (Discord). */
const PING = 1;
const APPLICATION_COMMAND = 2;
const MESSAGE_COMPONENT = 3;
const AUTOCOMPLETE = 4;
const MODAL_SUBMIT = 5;

/** Response types (Discord). */
export const RESPONSE = {
  autocomplete: 8,
  deferredMessage: 5,
  deferredUpdate: 6,
  message: 4,
  modal: 9,
  pong: 1,
} as const;

/** Thread channel types: announcement, public, private. */
const THREAD_TYPES = new Set([10, 11, 12]);
const DM_TYPES = new Set([1, 3]);

/** The component kinds a `custom_id` names (`dc:<kind>:<render id>`). */
export const COMPONENT_KINDS = [
  "stop",
  "approve",
  "reject",
  "show",
  "answer",
  "app",
  "start-over",
  "open",
  "post",
  "direct",
] as const;
export type ComponentKind = (typeof COMPONENT_KINDS)[number];

const RENDER_ID = /^[A-Za-z0-9_-]{8,40}$/;

/** A component's `custom_id`, or `undefined` for one the service never made. */
export function componentOf(
  customId: string,
): { kind: ComponentKind; renderId: string } | undefined {
  const [prefix, kind, renderId, ...rest] = customId.split(":");
  if (prefix !== "dc" || rest.length || !renderId || !RENDER_ID.test(renderId))
    return undefined;
  if (!(COMPONENT_KINDS as readonly string[]).includes(kind ?? ""))
    return undefined;
  return { kind: kind as ComponentKind, renderId };
}

/** A new render id: what a `custom_id` points at. */
export function newRenderId(): string {
  return randomBytes(12).toString("base64url");
}

const user = z.object({ id: z.string(), username: z.string().optional() });
const option: z.ZodType<{
  name: string;
  type: number;
  value?: unknown;
  focused?: boolean;
  options?: unknown[];
}> = z.lazy(() =>
  z
    .object({
      name: z.string(),
      type: z.number(),
      value: z.unknown().optional(),
      focused: z.boolean().optional(),
      options: z.array(option).optional(),
    })
    .loose(),
);

const interactionSchema = z
  .object({
    id: z.string().regex(/^\d{17,20}$/),
    application_id: z.string(),
    type: z.number().int(),
    token: z.string().min(1).optional(),
    guild_id: z.string().optional(),
    channel: z
      .object({
        id: z.string(),
        type: z.number(),
        parent_id: z.string().nullable().optional(),
      })
      .loose()
      .optional(),
    member: z.object({ user }).loose().optional(),
    user: user.optional(),
    app_permissions: z.string().optional(),
    data: z
      .object({
        name: z.string().optional(),
        type: z.number().optional(),
        custom_id: z.string().optional(),
        values: z.array(z.string()).optional(),
        options: z.array(option).optional(),
        target_id: z.string().optional(),
        resolved: z
          .object({
            messages: z
              .record(
                z.string(),
                z
                  .object({
                    id: z.string(),
                    content: z.string().optional(),
                    author: user.optional(),
                  })
                  .loose(),
              )
              .optional(),
          })
          .loose()
          .optional(),
        components: z.array(z.unknown()).optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

type Interaction = z.infer<typeof interactionSchema>;

/** What the worker is handed: the interaction normalized, its token encrypted. */
export type InteractionJob = Readonly<{
  kind: "interaction";
  id: string;
  type: number;
  key: ThreadKey;
  /** Whether `key.thread` waits for the `@original` message's id. */
  threadFromOriginal: boolean;
  userId: string;
  userName: string;
  /** Encrypted, bound to the interaction id; never logged. */
  token: EncryptedSecret;
  receivedAt: number;
  appPermissions: string;
  /** Whether the deferral was ephemeral: Discord keeps it. */
  ephemeral: boolean;
  command?: Readonly<{
    name: string;
    subcommand?: string;
    options: Readonly<Record<string, string | number | boolean>>;
  }>;
  component?: Readonly<{ kind: ComponentKind; renderId: string }>;
  values?: readonly string[];
  /** A modal's fields, by custom id. */
  fields?: Readonly<Record<string, string>>;
  modal?: string;
  /**
   * The message *Ask Datalayer* asks about (DC-206): set by the
   * worker, never by the ingress; the turn's provenance names it.
   */
  aboutMessageId?: string;
  /**
   * A turn posted as the bot from its start (a question's choice pressed,
   * DC-304): the press's `@original` is the answered message, whose text is
   * never edited and which is never deleted (its buttons only are replaced
   * by what answered). Set by the worker, never by the ingress.
   */
  asBot?: boolean;
  /**
   * A turn asked by a message over the gateway (DC-202): what is said only
   * to the person (a refusal) is a bot reply to that message instead.
   * Set by the worker, never by the ingress.
   */
  replyTo?: Readonly<{ channelId: string; messageId: string }>;
}>;

/** A message answered inline, ephemeral. */
const inline = (content: string) => ({
  data: { allowed_mentions: NO_MENTIONS, content, flags: EPHEMERAL },
  type: RESPONSE.message,
});

/** What the message command's modal asks: a label names no one (45 characters at most). */
export const ASK_MESSAGE_LABEL = "What should it do with this message?";

/** The message command's modal title: the application's own name, within Discord's 45 characters. */
export const askMessageTitle = (name: string): string =>
  `Ask ${name}`.slice(0, 45);

/** What the ingress says when the request could not be kept. */
export const NOT_TAKEN =
  "Datalayer could not take this request just now. Nothing was sent: try again in a moment.";
export const UNKNOWN_COMPONENT = `This button is not one ${SELF} knows. Nothing was done.`;

function optionsOf(
  options: readonly {
    name: string;
    type: number;
    value?: unknown;
    options?: unknown[];
  }[] = [],
): { subcommand?: string; options: Record<string, string | number | boolean> } {
  const first = options[0];
  if (first && (first.type === 1 || first.type === 2))
    return {
      subcommand: first.name,
      ...optionsOf((first.options ?? []) as typeof options),
    };
  const values: Record<string, string | number | boolean> = {};
  for (const one of options)
    if (
      typeof one.value === "string" ||
      typeof one.value === "number" ||
      typeof one.value === "boolean"
    )
      values[one.name] = one.value;
  return { options: values };
}

function focusedOf(
  options: readonly {
    name: string;
    value?: unknown;
    focused?: boolean;
    options?: unknown[];
  }[] = [],
): string | undefined {
  for (const one of options) {
    if (one.focused) return typeof one.value === "string" ? one.value : "";
    const inner = focusedOf((one.options ?? []) as typeof options);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

function fieldsOf(components: readonly unknown[] = []): Record<string, string> {
  const fields: Record<string, string> = {};
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const one = node as {
      custom_id?: unknown;
      value?: unknown;
      components?: unknown[];
      component?: unknown;
    };
    if (typeof one.custom_id === "string" && typeof one.value === "string")
      fields[one.custom_id] = one.value;
    one.components?.forEach(visit);
    if (one.component) visit(one.component);
  };
  components.forEach(visit);
  return fields;
}

/** The conversation an interaction comes from. */
export function keyOf(interaction: Interaction): {
  key: ThreadKey;
  threadFromOriginal: boolean;
} {
  const channel = interaction.channel;
  if (!channel) throw new Error("An interaction without its channel.");
  if (!interaction.guild_id || DM_TYPES.has(channel.type))
    return {
      key: {
        applicationId: interaction.application_id,
        channelId: channel.id,
        guildId: DIRECT,
        thread: channel.id,
      },
      threadFromOriginal: false,
    };
  if (THREAD_TYPES.has(channel.type) && channel.parent_id)
    return {
      key: {
        applicationId: interaction.application_id,
        channelId: channel.id,
        guildId: interaction.guild_id,
        parentId: channel.parent_id,
        thread: channel.id,
      },
      threadFromOriginal: false,
    };
  return {
    key: {
      applicationId: interaction.application_id,
      channelId: channel.id,
      guildId: interaction.guild_id,
      // Filled with the `@original` message's id by the worker.
      thread: "",
    },
    threadFromOriginal: true,
  };
}

export type InteractionDependencies = Readonly<{
  queue: WorkQueue<DiscordJob>;
  store: DiscordStore;
  cipher: SecretCipher;
  /** The link's record, asked only while a member's link code is pending. */
  hosts: Pick<DatalayerHostClient, "linkState">;
  logger: Logger;
  /** Now, in milliseconds. */
  now?: () => number;
}>;

/** Which application an interactions request is for, its name, and the key it is verified with. */
export type InteractionApplication = Readonly<{
  applicationId: string;
  /** The application's own name: what a modal's title says, where no mention renders. */
  name: string;
  publicKey: string;
}>;

/**
 * An interactions endpoint whose application is resolved per request (by
 * the id in the path: `custom-apps.ts`). Unresolved: 404, before any body
 * is read; resolved, the request is verified with that application's own
 * public key and no other.
 */
export function interactionsFor(
  dependencies: InteractionDependencies,
  resolve: (
    request: IncomingMessage & { params?: Record<string, string> },
  ) => Promise<InteractionApplication | undefined>,
) {
  const now = dependencies.now ?? Date.now;
  return async (
    request: IncomingMessage & { params?: Record<string, string> },
    response: ServerResponse,
  ): Promise<void> => {
    const application = await resolve(request);
    if (!application) {
      request.resume();
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "no such application" }));
      return;
    }
    const send = (status: number, body?: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      // What is said at once names the application it is said by: its id
      // is the path's, already in hand.
      response.end(
        body === undefined
          ? undefined
          : asSelf(JSON.stringify(body), application.applicationId),
      );
    };
    let rawBody: Buffer;
    try {
      rawBody = await rawBodyOf(request);
    } catch (error) {
      if (error instanceof BodyTooLargeError)
        return send(413, { error: "too large" });
      throw error;
    }
    if (
      !(await signedByDiscord(
        request,
        rawBody,
        application.publicKey,
        Math.floor(now() / 1000),
      ))
    )
      return send(401, { error: "invalid request signature" });
    let parsed: Interaction;
    try {
      parsed = interactionSchema.parse(JSON.parse(rawBody.toString("utf8")));
    } catch {
      return send(400, { error: "not an interaction" });
    }
    if (parsed.type === PING) return send(200, { type: RESPONSE.pong });
    if (parsed.application_id !== application.applicationId)
      return send(400, { error: "another application's interaction" });
    send(200, await answerOf(parsed, dependencies, now, application.name));
  };
}

/**
 * Whether a member is linked, for an /ask's deferral: the cached status,
 * unless a link code issued to them is pending and the cache says not
 * linked — the member may have confirmed on the web since the row was
 * written, so ai-agents is asked and the row updated. A pending code that
 * expired unconfirmed is settled. Not linked when unknown, unreadable or
 * not answered in time: the answer is then private.
 */
async function linkedNow(
  key: ThreadKey,
  userId: string,
  dependencies: InteractionDependencies,
  now: () => number,
): Promise<boolean> {
  const { store, cipher, hosts, logger } = dependencies;
  const { applicationId, guildId } = key;
  const installationId = externalIdOf(applicationId, guildId);
  try {
    const link = await store.link(applicationId, guildId, userId);
    if (link?.linked === true) return true;
    if (link?.pendingUntil === undefined) return false;
    const installation = await store.installation(applicationId, guildId);
    if (!installation || installation.state === "removed") return false;
    const hostKey = cipher.decrypt(installation.hostKey, installationId);
    let timer: NodeJS.Timeout | undefined;
    const state = await Promise.race([
      hosts.linkState(hostKey, userId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Datalayer did not say in time")),
          LINK_CHECK_MS,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    if (state.linked) {
      await store.setLinked(applicationId, guildId, userId, true);
      logger.info("interaction.link_confirmed", {
        installation: installationId,
      });
      return true;
    }
    if (link.pendingUntil <= now())
      await store.setLinkPending(applicationId, guildId, userId, undefined);
    return false;
  } catch (error) {
    logger.warn("interaction.link_unchecked", {
      error,
      installation: installationId,
    });
    return false;
  }
}

/** The inline answer to a verified interaction, after its job is kept. */
async function answerOf(
  interaction: Interaction,
  dependencies: InteractionDependencies,
  now: () => number,
  /** The application's own name, for a modal's title. */
  name: string,
): Promise<unknown> {
  const { store } = dependencies;
  const { key, threadFromOriginal } = keyOf(interaction);
  const person = interaction.member?.user ?? interaction.user;
  if (!person || !interaction.token) return inline(NOT_TAKEN);
  const data = interaction.data ?? {};

  if (interaction.type === AUTOCOMPLETE) {
    // From the cached allowance list, never a network call. In a channel
    // only an application shipped to a channel can answer: never one kept
    // to direct messages.
    const typed = (focusedOf(data.options) ?? "").toLowerCase();
    const allowances = usableAllowances(
      await store.allowances(key.applicationId, key.guildId),
    ).filter((one) => key.guildId === DIRECT || one.scope !== "direct");
    return {
      data: {
        choices: allowances
          .filter((one) => one.name.toLowerCase().includes(typed))
          .slice(0, 25)
          .map((one) => ({
            name: one.name.slice(0, 100),
            value: one.applicationId,
          })),
      },
      type: RESPONSE.autocomplete,
    };
  }

  // The message command: a modal asking what to ask, the target kept for
  // its submit (DC-206). No network call.
  if (interaction.type === APPLICATION_COMMAND && data.type === 3) {
    const target = data.target_id
      ? data.resolved?.messages?.[data.target_id]
      : undefined;
    if (!target) return inline(NOT_TAKEN);
    const renderId = newRenderId();
    try {
      await store.saveComponent({
        applicationId: key.applicationId,
        guildId: key.guildId,
        kind: "ask-message",
        ownerId: person.id,
        payload: {
          authorId: target.author?.id ?? "",
          content: target.content ?? "",
          messageId: target.id,
        },
        renderId,
      });
    } catch {
      return inline(NOT_TAKEN);
    }
    return {
      data: {
        components: [
          {
            components: [
              {
                custom_id: "question",
                label: ASK_MESSAGE_LABEL,
                max_length: 4000,
                min_length: 1,
                placeholder: "Summarize it, answer it, check it…",
                required: true,
                style: 2,
                type: 4,
              },
            ],
            type: 1,
          },
        ],
        custom_id: `dc:ask-message:${renderId}`,
        title: askMessageTitle(name),
      },
      type: RESPONSE.modal,
    };
  }

  let component: InteractionJob["component"];
  let answer: unknown;
  let ephemeral = true;
  let command: InteractionJob["command"];
  let modal: string | undefined;

  if (interaction.type === APPLICATION_COMMAND) {
    command = { name: data.name ?? "", ...optionsOf(data.options) };
    if (command.name === "ask") {
      // Public only in a server, for a linked person who did not ask for
      // privacy; Discord keeps the deferral's ephemeral state.
      ephemeral =
        key.guildId !== DIRECT &&
        (command.options.private === true ||
          !(await linkedNow(key, person.id, dependencies, now)));
    } else if (
      command.name !== "datalayer" &&
      command.name !== "datalayer-admin"
    )
      return inline(`This command is not one ${SELF} knows.`);
    answer = {
      data: ephemeral ? { flags: EPHEMERAL } : {},
      type: RESPONSE.deferredMessage,
    };
  } else if (interaction.type === MESSAGE_COMPONENT) {
    component = componentOf(data.custom_id ?? "");
    if (!component) return inline(UNKNOWN_COMPONENT);
    if (component.kind === "approve" || component.kind === "reject") {
      // The confirmation modal at once: type 9 is not allowed later.
      return {
        data: {
          components: [
            {
              components: [
                {
                  custom_id: "note",
                  label: "A note for the record (optional)",
                  max_length: 500,
                  required: false,
                  style: 2,
                  type: 4,
                },
              ],
              type: 1,
            },
          ],
          custom_id: `dc:confirm-${component.kind}:${component.renderId}`,
          title:
            component.kind === "approve"
              ? "Approve this request?"
              : "Reject this request?",
        },
        type: RESPONSE.modal,
      };
    }
    if (component.kind === "show" || component.kind === "open") {
      // Answered privately after a network read (*Open in Datalayer* makes the presser's own one-use link).
      answer = { data: { flags: EPHEMERAL }, type: RESPONSE.deferredMessage };
    } else {
      ephemeral = false;
      answer = { type: RESPONSE.deferredUpdate };
    }
  } else if (interaction.type === MODAL_SUBMIT) {
    modal = data.custom_id ?? "";
    const [prefix, kind, renderId] = modal.split(":");
    if (
      prefix !== "dc" ||
      !renderId ||
      !RENDER_ID.test(renderId) ||
      !["confirm-approve", "confirm-reject", "ask-message"].includes(kind ?? "")
    )
      return inline(UNKNOWN_COMPONENT);
    if (kind === "ask-message") {
      answer = { data: { flags: EPHEMERAL }, type: RESPONSE.deferredMessage };
    } else {
      ephemeral = false;
      answer = { type: RESPONSE.deferredUpdate };
    }
  } else {
    return inline(`This kind of request is not one ${SELF} answers.`);
  }

  const job: InteractionJob = {
    appPermissions: interaction.app_permissions ?? "0",
    ephemeral,
    id: interaction.id,
    key,
    kind: "interaction",
    receivedAt: now(),
    threadFromOriginal,
    token: dependencies.cipher.encrypt(interaction.token, interaction.id),
    type: interaction.type,
    userId: person.id,
    userName: person.username ?? "",
    ...(command ? { command } : {}),
    ...(component ? { component } : {}),
    ...(data.values ? { values: data.values } : {}),
    ...(modal ? { fields: fieldsOf(data.components), modal } : {}),
  };
  try {
    // The claim and the job in one transaction; a duplicate gets
    // the same answer it got the first time, and nothing is enqueued.
    const fresh = await dependencies.queue.enqueue(
      job,
      `interaction:${interaction.id}`,
    );
    if (!fresh)
      dependencies.logger.info("interaction.duplicate", {
        interaction: interaction.id,
      });
  } catch (error) {
    dependencies.logger.error("interaction.not_persisted", { error });
    return inline(NOT_TAKEN);
  }
  return answer;
}
