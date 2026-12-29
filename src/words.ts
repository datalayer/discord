import type { ApplicationRefusal } from "@datalayer/agent-runtimes/lib/portable/hosts";

/**
 * What @Datalayer says in Discord, in one place (no silent degradation —
 * each refusal has its sentence and its repair). The
 * landing's `/docs/agents/channels/discord#troubleshooting` section names the same cases.
 */
export const WORDS = {
  notConnected:
    "This server is not connected to Datalayer. An owner of a Datalayer application adds @Datalayer from Ship → Discord in Datalayer.",
  paused:
    "@Datalayer is paused in this server by its Datalayer owner. Ask them to resume it from Ship → Discord in Datalayer.",
  notLinked:
    "Link your Datalayer account first: run `/datalayer link`, sign in to Datalayer and confirm. Then ask again.",
  directLater:
    "Run this in a server where @Datalayer is added. Here, write your question, or use `/ask`.",
  directNotLinked:
    "Link your Datalayer account in a server where @Datalayer is added first: run `/datalayer link` there, then write to @Datalayer here.",
  writeQuestion: "Write your question as text.",
  busy: "A turn is already running in this thread. Press Stop on it, or wait for it to finish.",
  switchExplicitly:
    "This conversation runs another application. Run `/datalayer app` here to switch, which starts a new session.",
  appInDirect:
    "In a channel, the agent shipped to that channel answers: nobody switches it there. To talk with another agent, run `/datalayer app` in a direct message with @Datalayer.",
  refusedByDatalayer:
    "Datalayer refused this request for your account: you may not open this application here. Ask its owner for access.",
  failed:
    "@Datalayer could not finish this request. Nothing more was done; try again in a moment.",
  waitsInDatalayer:
    "This answer takes longer than Discord lets @Datalayer answer here, and @Datalayer cannot post in this channel. It waits in Datalayer: open the application there.",
  private: "The answer holds something private, so it is shown only to you.",
  privateAfterExpiry:
    "The answer holds something private and Discord no longer lets @Datalayer show it only to you. Open it in Datalayer.",
  endedEarly: "The run ended without an answer.",
  finishedInDatalayer:
    "@Datalayer finished this request. Its answer is shown in Datalayer only: open it there.",
  removed: "@Datalayer was removed from this server.",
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
  cannotPostThread:
    "@Datalayer may not start a thread or post in it here: a server admin gives it Create Public Threads and Send Messages in Threads in this channel.",
  mentionToContinue:
    "Mention @Datalayer with your question to continue: @Datalayer reads only messages that mention it.",
  mentionReliable:
    "Mention @Datalayer in this thread to continue: other messages here do not reach it.",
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
      return "@Datalayer is turned off in this channel by its Datalayer owner. Ask it in a direct message instead.";
    case "not-shipped-here":
      return context.name
        ? `${context.name} does not answer in this channel any more. Mention @Datalayer in a new message to ask the agent shipped here, or ask in a direct message.`
        : `No agent was shipped to this channel yet. The agent's owner ships one here from Datalayer with this channel's id${context.channelId ? `, ${context.channelId}` : ""}; meanwhile ask in a direct message.`;
    case "no-application":
      return "No application answers here yet. Run `/datalayer app` here to choose one, or ask the owner to set a default.";
    case "not-allowed":
      return "That application is no longer available from Discord in this server. Run `/datalayer app` in a direct message with @Datalayer to see those it allows.";
  }
}
