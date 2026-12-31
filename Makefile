.PHONY: check image push

# The image's tag: bump it for every push, never overwrite a pushed tag.
# 0.1.0: pushed 16 October 2026 (sha256:b340ed19b34a…), pinned in up.sh datalayer_discord.
# 0.1.1: the gateway role, mentions, Post in thread, questions, quiet or noisy, Start over (Node 22).
# 0.1.1: pushed 16 October 2026 (sha256:31c30a639375…), reupped on r1.
# 0.1.2: the gateway session kept for the next leader (resumed through a rollout).
# 0.1.2: pushed 16 October 2026 (sha256:14c07607309…), reupped on r1.
# 0.1.3: direct messages (DC-203).
# 0.1.4: an answered question shows the choice (DC-304), the database roles
#        (DC-403, migration 008; off until DATALAYER_DISCORD_DATABASE_ROLES),
#        the settings check without an install link (DC-007).
# 0.1.4: pushed 19 October 2026 (sha256:a837099fa946…), reupped on r1.
# 0.1.5: the first /ask after linking on the web answered in public with its
#        thread (DC-104, migration 009: a pending link code makes the ingress
#        ask Datalayer).
# 0.1.6: a Discord application the person brings (decided 28 October 2026): POST /discord/apps/install from the
#        Ship card (application id, public key, bot token, the server among the bot's guilds; the commands
#        registered on it; bound at Datalayer as a custom installation), its interactions at
#        /discord/interactions/<application_id> verified with its own key, posted as its own bot, heard on
#        its own gateway connection (migration 010, discord_custom_app; commands/ shipped in the image).
# 0.1.7: the bind asserts the provider — Datalayer's own application binds as `datalayer`, a custom one as
#        `custom` with its application id (agent-runtimes 1.5.88; ai-agents 0.0.94 refuses a bind without it).
# 0.1.8: deliveries under Datalayer's own key — the delivery secret kept with its key and version, a push
#        naming the key kept, a keyless secret accepted until 31 December 2026 only, the webhook registered
#        again when Datalayer asks (agent-runtimes 1.6.34's DeliveryRenewal; needs ai-agents 0.0.135).
# 0.1.9: pushed 13 November 2026 from f35c9a4 (v0.1.1) without this file's bump: a thread's session uid is
#        the runtime's ULID (agent-runtimes 1.6.39).
# 0.1.10: v0.2.0 — the store, the queue, quotas, dead letters and the gateway's leader lease in the cluster's
#        Solr collection `discord` (src/solr/), PostgreSQL gone: no migrations, no database roles,
#        DATALAYER_SOLR_* in place of DATABASE_URL; agent-runtimes 1.6.41.
# 0.1.11: doc links to each channel's own page.
# 0.1.12: any agent shipped to one channel or to any channel (agent-runtimes 1.14.20's portable hosts:
#        resolveApplication, the any-channel deployment, not-shipped-here); `/datalayer app` in a direct
#        message only; hosts at /agents/hosts.
# 0.1.13: an agent posts to a channel on its own — the signed routes /datalayer/deliveries/<host>/post and
#        /place (one new message in a text channel of the server, the same key posted once, mentions of
#        many refused and held by allowed_mentions); a channel a session declared — a mention there is a
#        turn of that session (src/session-channels.ts). Needs ai-agents with channel posts and Discord
#        session channels.
# 0.1.14: brought applications only — no Discord application of the service's own, no DATALAYER_DISCORD_APPLICATION_ID, _PUBLIC_KEY, _BOT_TOKEN or _CLIENT_SECRET.
#        Every sentence names the application it is said by (its own mention; its name in command descriptions and a modal's title):
#        an application connected before is installed again, which keeps its name and registers its commands anew; until then its
#        interactions are refused. The removal reconciliation runs a few minutes after a worker starts, then daily. agent-runtimes 1.14.26.
# 0.1.15: a direct message is answered — a turn carries the installation the worker resolved (its host key sealed), so the
#        credential exchange finds the key of the server the person is linked in (a direct message's key names none) and
#        reads no store; Open in Datalayer and Stop work from a direct message's card; a server with no host key is told
#        it is not connected.
VERSION ?= 0.1.15
REGISTRY ?= $(DATALAYER_DOCKER_REGISTRY)
EXPORT := $(HOME)/.cache/discord-export-$(shell git rev-parse --short HEAD)

# Built from a clean export of HEAD (git archive), never the working tree.
image:
	@test -n "$(REGISTRY)" || { echo "DATALAYER_DOCKER_REGISTRY is not set." >&2; exit 1; }
	@if docker manifest inspect $(REGISTRY)/discord:$(VERSION) >/dev/null 2>&1; then \
		echo "discord:$(VERSION) is already pushed: bump VERSION." >&2; exit 1; fi
	rm -rf $(EXPORT) && mkdir -p $(EXPORT)
	git archive HEAD | tar -x -C $(EXPORT)
	docker build -t $(REGISTRY)/discord:$(VERSION) $(EXPORT)

push:
	docker push $(REGISTRY)/discord:$(VERSION)
	docker manifest inspect $(REGISTRY)/discord:$(VERSION) >/dev/null

check:
	npm run check
