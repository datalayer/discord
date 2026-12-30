[![Datalayer](https://images.datalayer.io/legacy/datalayer-25.svg)](https://datalayer.ai)

[![Become a Sponsor](https://img.shields.io/static/v1?label=Become%20a%20Sponsor&message=%E2%9D%A4&logo=GitHub&style=flat&color=1ABC9C)](https://github.com/sponsors/datalayer)

# ☰ 💬 Datalayer for Discord

Datalayer for Discord brings an agent into a Discord server through a Discord application its owner brings: `/ask` in a channel or thread, a mention of the bot, the _Ask Datalayer_ message command, `/datalayer` for a person's link and thread, and `/datalayer-admin` for the server. Discord is a host of Datalayer's existing session and approval contracts (the shared host kit in agent-runtimes' `src/portable/hosts`); it is not a separate agent runtime.

The service holds no Discord application of its own. Each application is created by a person for an agent, on their own Discord account, and connected with one command:

```bash
agent channels discord install <deployment-uid> --own-app <application id> …
```

The user and administrator documentation is at [datalayer.ai/docs/agents/channels/discord](https://datalayer.ai/docs/agents/channels/discord). The service's settings, roles, Solr collection and image are in [`docs/operations.md`](docs/operations.md); the decisions in [`docs/adr/`](docs/adr/).

## Bringing a Discord application

### What the person does on Discord

1. At [discord.com/developers/applications](https://discord.com/developers/applications): **New Application**, with the name and icon the agent answers under.
2. **General Information:** copy the **Application ID** and the **Public Key** (64 hex characters). Leave **Interactions Endpoint URL** empty for now.
3. **Installation:** **Guild Install** only.
4. **Bot:** **Reset Token** and copy the bot token (Discord shows it once). **Requires OAuth2 Code Grant** off. **Privileged Gateway Intents:** all three off (ADR 0003).
5. Add the bot to the server with the link the command prints (`https://discord.com/oauth2/authorize?client_id=<application id>&integration_type=0&permissions=309237763136&scope=bot+applications.commands`; the permissions are computed in `src/permissions.ts`).

### What the service needs, and where it is sent

`agent channels discord install <deployment-uid> --own-app <application id> …` makes a pending installation at Datalayer for the agent, then posts to this service:

```
POST <DATALAYER_DISCORD_APP_URL>/discord/apps/install
{ "bind_code": "…", "application_id": "…", "public_key": "…", "bot_token": "…", "guild_id": "…" }
```

| Field            | What it is                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `bind_code`      | Datalayer's one-use code of the pending installation: it says whose agent the application is for. |
| `application_id` | The application's id (General Information).                                                       |
| `public_key`     | The application's Public Key: every interaction of that application is verified with it.          |
| `bot_token`      | The bot's token: the service posts, registers the commands and listens with it.                   |
| `guild_id`       | The server's id; only needed when the bot is in several servers.                                  |

The service then, in this order, and keeps nothing when a step refuses:

1. asks Discord whose token it is (`GET /applications/@me`): the application must be the one named, and its `verify_key` the public key sent;
2. finds the server among the bot's servers (`GET /users/@me/guilds`);
3. registers the commands of [`commands/commands.json`](commands/commands.json) on the application with its own bot token (one bulk overwrite, `PUT /applications/<id>/commands`);
4. binds the installation at Datalayer (`<application id>:<server id>`) and registers where deliveries are pushed;
5. keeps the installation, the public key, and the bot token encrypted (AES-256-GCM, bound to the application's id).

It answers the **Interactions Endpoint URL** to put in the application's General Information:

```
<DATALAYER_DISCORD_APP_URL>/discord/interactions/<application id>
```

Discord saves that URL only when the service answers its test: a PING it answers, and a request with a bad signature it refuses. From then on:

- **Interactions** (slash commands, buttons, modals) arrive at that URL. A request for an application id nobody brought is refused (404) before its body is read; any other is accepted only with a valid Ed25519 signature under that application's own public key (401 otherwise), and only for that application (400 otherwise).
- **Mentions and direct messages** are heard on that application's own gateway connection, opened with its bot token by the gateway role (one connection per application, each under its own leader lock).
- **Answers and posts** go out as that bot, with its token.

The application is forgotten, its gateway connection closed and its bot token deleted, once its installation ends at Datalayer (`agent channels discord uninstall`, or Disconnect in Datalayer).

## Running the service

The service needs no Discord value to start. In development, from `datalayer-osp/src`:

```bash
cd tech/datalayer/discord
cloudflared tunnel --url http://localhost:3000   # or: ngrok http 3000
```

Keep the tunnel running and take its `https://…` origin as `DATALAYER_DISCORD_APP_URL`. In a second terminal, create `.env` (ignored by Git), readable by you alone, with a fresh encryption key that is never printed:

```bash
cd tech/datalayer/discord
umask 077
printf 'DATALAYER_DISCORD_TOKEN_ENCRYPTION_KEY=%s\n' "$(openssl rand -base64 32)" > .env
```

Then open `.env` in an editor and add the rest:

```dotenv
NODE_ENV=development
PORT=3000
DATALAYER_DISCORD_ROLE=all
DATALAYER_DISCORD_TOKEN_ENCRYPTION_KEY_VERSION=1
DATALAYER_DISCORD_APP_URL=https://<your tunnel>
DATALAYER_API_URL=https://run1.datalayer.run
DATALAYER_WEB_URL=https://datalayer.ai
```

Without `DATALAYER_SOLR_URL` development keeps everything in memory (a restart forgets the applications, installs and links); set it, with `DATALAYER_SOLR_USERNAME` and `DATALAYER_SOLR_PASSWORD`, to a Solr whose `discord` collection is made from the platform's configset to keep them. Then start the service:

```bash
npm run dev
curl --fail https://<your tunnel>/healthz
```

In the monorepo, agent-runtimes' `watch:lib` serves `lib/portable`; in a standalone clone, run `npm install` then `npm run fetch:agent-runtimes` first. The service refuses to start and names each missing or malformed setting.

### Try it

1. Connect an application to an agent with `agent channels discord install <deployment-uid> --own-app <application id> …`, and put the Interactions Endpoint URL it prints in the application's General Information.
2. In the server, run `/datalayer link`, open the link it answers (only you see it), sign in to Datalayer and choose **Link**.
3. `/datalayer status` shows the connection, your link and the agent. Then `/ask question: Summarize the launch risks` in a channel: the answer comes in a thread started from it.
4. A second member account, unlinked, should be told privately to link first.

### How an application is named

Every application is one a person brought, under its own name, and what the service says names it: a sentence carries a marker (`SELF` in `src/discord-port.ts`) that becomes the application's own mention (`<@application id>`, which Discord shows as its bot's name and which pings no one) in what is sent, at the port and in what the ingress answers at once. Where no mention renders, the application's name is used, as Discord said it at the install: in each command's description, registered at the install, and in the title of the _Ask Datalayer_ modal. The name is kept with the application; an application renamed at Discord is installed again to carry its new name. No store read is added: the application's id is in hand wherever something is sent, and its name is kept in memory with its public key.

### Where an agent answers

An agent's owner ships their agent to a server through the application they brought for it, with a scope, as for Slack:

- **Any channel**: the agent answers in every channel of the server (a thread as its parent channel). At most one agent of a server answers in any channel (`anywhere` at ai-agents).
- **One channel**: a channel rule binds the channel's id to the agent. In that channel it alone answers, the any-channel agent included.
- Neither: the agent answers in direct messages only, where `/datalayer app` picks among the server's agents (the default first).

A channel can also be turned off (`deny`): nobody answers there. The worker resolves each prompt with agent-runtimes' shared `resolveApplication` over the installation it reads before each prompt (`GET /api/ai-agents/v1/agents/hosts/self`, one call): in a channel, a thread's own agent or `/ask application:` naming another than the one shipped there is refused privately, and a channel no agent was shipped to says its own channel id, so its owner can ship one there. ai-agents checks the same rule at every host credential exchange (`place_allows`): nothing in this service authorizes alone. The agent CLI drives the same from a terminal: `agent channels discord ls|install|channel|pause|resume|uninstall|post` (agent-runtimes).

### A channel in a session

A session of an agent installed in the server can take a channel as part of itself (`agent sessions channels add <address> --discord <server> --channel <id>`). From then on a mention of the bot in that channel, or in a thread of it, is a turn of that one session, answered in a thread there, whichever agent is shipped to the channel. Whoever writes needs no Datalayer account: they are a member of the server, named in the session as "<name> in Discord channel #<channel>". At each mention the worker asks Datalayer with the installation's key (`POST /api/ai-agents/v1/agents/hosts/self/channels/token`, one call, nothing kept), so a channel removed from the session stops at the next mention. The first mention a new link serves says so once in its thread.

What comes from the channel can only post in that session. It never resumes a paused session or agent (Datalayer's sentence is given as a reply, and no other agent is asked instead), never answers an approval (it waits for a person signed in to Datalayer), has no memory, and its answers carry no Stop or Open in Datalayer button. Only a member of the server is let in (Discord's own `member` on the message, not pending the server's rules); a bot, a webhook and a direct message never are.

### An agent posts on its own

An agent may post a new message in a channel of the server without being asked there. Datalayer decides whether it may (the agent's rules, an approval, the rate limits) and then asks this service, signed as a delivery is: `POST /datalayer/deliveries/<host>/post`. The service posts one new top-level message in a text or announcement channel of that server, never in a thread or a direct message, with a small last line naming the agent (`-# <agent> · an agent on Datalayer`), and answers the message's id. The same key posts once. A text that would notify many (`@everyone`, `@here`, a role, more than 5 people) is refused unless Datalayer allowed it, and Discord is told whom the post may ping (`allowed_mentions`). The text with its last line must fit Discord's 2000 characters. `POST /datalayer/deliveries/<host>/place` answers a channel's name and whether the bot may write there. The bot never answers its own messages, so a post starts no turn. From a terminal, the installation's owner posts as the agent with `agent channels discord post`.

User and administrator documentation is published at [datalayer.ai/docs/agents/channels/discord](https://datalayer.ai/docs/agents/channels/discord).

### When something does not work

| Symptom                                                  | Check                                                                                                                                               |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| The portal will not save the interactions URL            | The application is connected (the install answered its URL), the URL ends with that application's id, and `/healthz` answers on the service's host. |
| The install says the public key is not the application's | Copy the Public Key again from General Information: Discord's own record of the application (`verify_key`) is what the service compares it with.    |
| The install says the bot is in no server                 | Add the bot to the server first, with the link the command prints.                                                                                  |
| The commands do not appear                               | The bot was added without the `applications.commands` scope: add it again with the link the command prints, then install again.                     |
| A mention is not answered                                | The gateway role runs, and the application's installation is active (`agent channels discord ls`).                                                  |
| `/ask` says a permission is missing                      | A channel override denies one of the permissions of `src/permissions.ts` to the bot; the answer names it.                                           |
| Everything is forgotten after a restart                  | Development without `DATALAYER_SOLR_URL` keeps memory only: set it and its credentials.                                                             |
| The service will not start                               | Its first line names each missing or malformed setting ([`docs/operations.md`](docs/operations.md)).                                                |

## Checks

```bash
npm run check
```

Formatting, lint, type checking, the bundle-graph gate, the tests and the esbuild bundle; the Solr tests run when `DATALAYER_SOLR_TEST_URL` names a SolrCloud with the platform's configset uploaded (`DATALAYER_SOLR_TEST_CONFIGSET`).

## The core1 and run1 hosts

Datalayer's planes are served at `core1.datalayer.run` (core: IAM) and `run1.datalayer.run` (runtimes and AI). The service keeps its own host, `discord.datalayer.run`: each application's Interactions Endpoint URL is under it.
