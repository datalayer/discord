import type {
  DatalayerHostClient,
  Logger,
  SecretCipher,
} from "@datalayer/agent-runtimes/lib/portable/hosts";

import type { DiscordPort } from "./discord-port.js";
import { externalIdOf } from "./domain.js";
import type { DiscordStore } from "./store.js";

/**
 * Removal from a server (DC-107). Discord sends no
 * event when a bot is removed from a server, so a removal is found by
 * Unknown Guild on use and by a daily reconciliation of each application's
 * bound servers against its bot's guild list (200 a page, paginated with
 * `after`). Each path marks the installation removed once, revokes it at
 * ai-agents (`DELETE /agents/hosts/self`), and the purge deletes its rows
 * 24 hours later. Late queued work of a removed installation is dropped by
 * the worker. An installation whose application is no longer connected
 * here has no bot to answer as: the reconciliation removes it too.
 */

/** Discord's page size for `GET /users/@me/guilds`. */
export const GUILD_PAGE = 200;
/** The audited grace before a removed server's rows are deleted. */
export const PURGE_AFTER_MS = 24 * 60 * 60 * 1000;

export type RemovalDependencies = Readonly<{
  store: DiscordStore;
  hosts: Pick<DatalayerHostClient, "uninstalled">;
  cipher: SecretCipher;
  logger: Logger;
  now?: () => number;
}>;

/** Mark one application's server removed and revoke it at Datalayer: `false` when it already was. */
export async function removeInstallation(
  dependencies: RemovalDependencies,
  applicationId: string,
  guildId: string,
  why: "unknown-guild" | "reconciliation" | "application-gone",
): Promise<boolean> {
  const { store } = dependencies;
  const now = new Date((dependencies.now ?? Date.now)());
  const installation = await store.installation(applicationId, guildId);
  if (!installation) return false;
  const changed = await store.setInstallationState(
    applicationId,
    guildId,
    "removed",
    now,
  );
  if (!changed) return false;
  const externalId = externalIdOf(applicationId, guildId);
  try {
    await dependencies.hosts.uninstalled(
      dependencies.cipher.decrypt(installation.hostKey, externalId),
    );
  } catch (error) {
    // Marked removed here whatever Datalayer said; its key opens nothing
    // once the owner disconnects it, and the purge deletes it.
    dependencies.logger.warn("removal.revoke_failed", { error });
  }
  dependencies.logger.audit("admin.changed", {
    installation: externalId,
    reason: `removed:${why}`,
  });
  return true;
}

/**
 * The daily reconciliation, one application at a time: every bound server
 * Discord no longer lists for that application's bot is removed, and so is
 * every server of an application no longer connected. An application whose
 * guilds Discord does not list now (its token refused, Discord down) is
 * left as it is until the next day. Answers how many were removed.
 */
export async function reconcile(
  dependencies: RemovalDependencies & {
    /** The port of one application, over its own bot token. */
    portOf: (applicationId: string) => Promise<Pick<DiscordPort, "botGuilds">>;
  },
): Promise<number> {
  const { store, logger } = dependencies;
  const bound = new Map<string, string[]>();
  for (const state of ["active", "paused"] as const)
    for (const installation of await store.installations(state))
      bound.set(installation.applicationId, [
        ...(bound.get(installation.applicationId) ?? []),
        installation.guildId,
      ]);
  let removed = 0;
  for (const [applicationId, guildIds] of bound) {
    let why: "reconciliation" | "application-gone" = "reconciliation";
    const listed = new Set<string>();
    if (await store.customApp(applicationId)) {
      try {
        const port = await dependencies.portOf(applicationId);
        let after: string | undefined;
        for (;;) {
          const page = await port.botGuilds(after);
          for (const guild of page) listed.add(guild.id);
          if (page.length < GUILD_PAGE) break;
          after = page[page.length - 1]!.id;
        }
      } catch (error) {
        logger.warn("removal.guilds_unread", {
          application: applicationId,
          error,
        });
        continue;
      }
    } else why = "application-gone";
    for (const guildId of guildIds)
      if (
        !listed.has(guildId) &&
        (await removeInstallation(dependencies, applicationId, guildId, why))
      )
        removed += 1;
  }
  return removed;
}

/** How long after a worker starts its first reconciliation runs, before the jitter. */
export const FIRST_RECONCILE_MS = 3 * 60 * 1000;
/** The jitter added to the first reconciliation: workers started together do not ask Discord together. */
export const FIRST_RECONCILE_JITTER_MS = 2 * 60 * 1000;
/** How often the reconciliation runs after its first. */
export const RECONCILE_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Run the reconciliation a few minutes after the worker starts, then daily
 * from its start. A worker replaced more often than daily still reconciles:
 * waiting a whole day for the first run, it never would. Answers how to
 * stop both.
 */
export function scheduleReconcile(
  run: () => void,
  random: () => number = Math.random,
): () => void {
  const first = setTimeout(
    run,
    FIRST_RECONCILE_MS + Math.floor(random() * FIRST_RECONCILE_JITTER_MS),
  );
  const every = setInterval(run, RECONCILE_EVERY_MS);
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}

/** Delete the rows of servers removed more than 24 hours ago: how many servers. */
export async function purgeRemoved(
  dependencies: RemovalDependencies,
): Promise<number> {
  const before = (dependencies.now ?? Date.now)() - PURGE_AFTER_MS;
  let purged = 0;
  for (const installation of await dependencies.store.installations("removed"))
    if (installation.removedAt && installation.removedAt.getTime() <= before) {
      await dependencies.store.purgeInstallation(
        installation.applicationId,
        installation.guildId,
      );
      dependencies.logger.audit("admin.changed", {
        installation: externalIdOf(
          installation.applicationId,
          installation.guildId,
        ),
        reason: "purged",
      });
      purged += 1;
    }
  return purged;
}
