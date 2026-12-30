import type { ApplicationRefusal } from "@datalayer/agent-runtimes/lib/portable/hosts";

import { SELF } from "./discord-port.js";
import { NOT_CONNECTED } from "./domain.js";

/**
 * What an application says in Discord, naming itself ({@link SELF}), in one place (no silent degradation —
 * each refusal has its sentence and its repair). The
 * landing's `/docs/agents/channels/discord#troubleshooting` section names the same cases.
 */
export const WORDS = {
  notConnected: NOT_CONNECTED,
  paused: `${SELF} is paused in this server by its Datalayer owner. Ask them to resume it from Ship → Discord in Datalayer.`,
  notLinked:
    "Link your Datalayer account first: run `/datalayer link`, sign in to Datalayer and confirm. Then ask again.",
  directLater: `Run this in a server where ${SELF} is added. Here, write your question, or use \`/ask\`.`,
  directNotLinked: `Link your Datalayer account in a server where ${SELF} is added first: run \`/datalayer link\` there, then write to ${SELF} here.`,
  writeQuestion: "Write your question as text.",
  busy: "A turn is already running in this thread. Press Stop on it, or wait for it to finish.",
  switchExplicitly:
    "This conversation runs another application. Run `/datalayer app` here to switch, which starts a new session.",
  appInDirect: `In a channel, the agent shipped to that channel answers: nobody switches it there. To talk with another agent, run \`/datalayer app\` in a direct message with ${SELF}.`,
  refusedByDatalayer:
    "Datalayer refused this request for your account: you may not open this application here. Ask its owner for access.",
  failed: `${SELF} could not finish this request. Nothing more was done; try again in a moment.`,
  waitsInDatalayer: `This answer takes longer than Discord lets ${SELF} answer here, and ${SELF} cannot post in this channel. It waits in Datalayer: open the application there.`,
  private: "The answer holds something private, so it is shown only to you.",
  privateAfterExpiry: `The answer holds something private and Discord no longer lets ${SELF} show it only to you. Open it in Datalayer.`,
  endedEarly: "The run ended without an answer.",
  finishedInDatalayer: `${SELF} finished this request. Its answer is shown in Datalayer only: open it there.`,
  removed: `${SELF} was removed from this server.`,
  notOwner:
    "Only an owner of this server's Datalayer connection may do this, and only with Discord's Manage Server permission.",
  alreadyAnswered: "This was already answered.",
  notYours: "This is not yours to answer: it waits on someone else.",
  openNotYours:
    "This opens the conversation of the person who asked. Ask with /ask to have one of your own.",
  openHere:
    "Open your conversation in Datalayer (this link works once, for you, for ten minutes):",
  approvalChanged:
    "This request is no longer the one shown, or it is decided in Datalayer only: review it in Datalayer.",
  cannotPostThread: `${SELF} may not start a thread or post in it here: a server admin gives it Create Public Threads and Send Messages in Threads in this channel.`,
  mentionToContinue: `Mention ${SELF} with your question to continue: ${SELF} reads only messages that mention it.`,
  mentionReliable: `Mention ${SELF} in this thread to continue: other messages here do not reach it.`,
  notOpener:
    "Only the person who started this thread's session may start it over or switch its application.",
} as const;

/** Who decides an approval, named without a ping (every message parses no mention). */
export function whoDecides(ownerId: string): string {
  return `Only <@${ownerId}> decides this request: it waits on them.`;
}

/**
 * A resolution refusal in Discord's words. `not-shipped-here` names the
 * application asked for when there is one (a thread's own, or `/ask
 * application:`), else the channel's id, which the agent's owner ships an
 * agent to from Datalayer.
 */
export function refusalWords(
  refusal: ApplicationRefusal,
  context: Readonly<{ name?: string; channelId?: string }> = {},
): string {
  switch (refusal) {
    case "channel-denied":
      return `${SELF} is turned off in this channel by its Datalayer owner. Ask it in a direct message instead.`;
    case "not-shipped-here":
      return context.name
        ? `${context.name} does not answer in this channel any more. Mention ${SELF} in a new message to ask the agent shipped here, or ask in a direct message.`
        : `No agent was shipped to this channel yet. The agent's owner ships one here from Datalayer with this channel's id${context.channelId ? `, ${context.channelId}` : ""}; meanwhile ask in a direct message.`;
    case "no-application":
      return "No application answers here yet. Run `/datalayer app` here to choose one, or ask the owner to set a default.";
    case "not-allowed":
      return `That application is no longer available from Discord in this server. Run \`/datalayer app\` in a direct message with ${SELF} to see those it allows.`;
  }
}
