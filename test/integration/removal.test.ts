import { afterEach, describe, expect, it, vi } from "vitest";

import { DiscordError } from "../../src/discord-port.js";
import {
  FIRST_RECONCILE_JITTER_MS,
  FIRST_RECONCILE_MS,
  purgeRemoved,
  reconcile,
  RECONCILE_EVERY_MS,
  removeInstallation,
  scheduleReconcile,
} from "../../src/removal.js";
import { MemoryStore } from "../../src/store.js";
import { UNKNOWN_GUILD, Worker } from "../../src/worker.js";
import {
  APPLICATION,
  broughtApp,
  FakeHosts,
  FakePort,
  GUILD,
  id,
  installation,
  quietLogger,
  testCipher,
} from "../support/discord.js";
import { connected, harness } from "../support/worker.js";

/**
 * Removal (DC-107): no event says a bot left a server,
 * so Unknown Guild on use and the paginated daily reconciliation find it;
 * each marks the installation removed once and revokes it at Datalayer; late
 * work does nothing; the rows go 24 hours later.
 */

function dependencies(now = Date.UTC(2026, 9, 16, 12)) {
  const store = new MemoryStore();
  const hosts = new FakeHosts();
  const cipher = testCipher();
  return {
    cipher,
    hosts,
    logger: quietLogger(),
    now: () => now,
    port: new FakePort(),
    store,
  };
}

describe("removal (DC-107)", () => {
  it("reconciles past 200 guilds a page: only the servers Discord no longer lists are removed, and revoked once", async () => {
    const removal = dependencies();
    const kept = id(150);
    const gone = id(9_999);
    const late = id(260);
    for (const guildId of [kept, gone, late])
      await removal.store.saveInstallation(
        installation(removal.cipher, { guildId }),
      );
    removal.port.guildPages = [
      Array.from({ length: 200 }, (_, n) => ({ id: id(n + 1) })),
      Array.from({ length: 80 }, (_, n) => ({ id: id(n + 201) })),
    ];
    await broughtApp(removal.store, removal.cipher);
    const removed = await reconcile({
      ...removal,
      hosts: removal.hosts.client,
      portOf: async () => removal.port,
    });
    expect(removed).toBe(1);
    expect(
      removal.port.calls
        .filter((call) => call.method === "botGuilds")
        .map((call) => call.args[0]),
    ).toEqual([undefined, id(200)]);
    expect((await removal.store.installation(APPLICATION, gone))?.state).toBe(
      "removed",
    );
    expect((await removal.store.installation(APPLICATION, kept))?.state).toBe(
      "active",
    );
    expect((await removal.store.installation(APPLICATION, late))?.state).toBe(
      "active",
    );
    expect(removal.hosts.uninstalledKeys).toEqual(["dlhk_test_key"]);
    // Again: nothing more, nothing revoked twice.
    removal.port.guildPages = [[{ id: kept }, { id: late }]];
    expect(
      await reconcile({
        ...removal,
        hosts: removal.hosts.client,
        portOf: async () => removal.port,
      }),
    ).toBe(0);
    expect(removal.hosts.uninstalledKeys).toHaveLength(1);
  });

  it("reconciles each application against its own bot's servers, and leaves one whose servers Discord does not list", async () => {
    const removal = dependencies();
    const other = id(70);
    const unread = id(71);
    const gone = id(500);
    for (const applicationId of [APPLICATION, other, unread]) {
      await broughtApp(
        removal.store,
        removal.cipher,
        "a".repeat(64),
        applicationId,
      );
      for (const guildId of [GUILD, gone])
        await removal.store.saveInstallation(
          installation(removal.cipher, {
            applicationId,
            guildId,
            hostKey: removal.cipher.encrypt(
              `dlhk_${applicationId}_${guildId}`,
              `${applicationId}:${guildId}`,
            ),
            hostUid: `host-${applicationId}-${guildId}`,
          }),
        );
    }
    const ports = new Map<string, FakePort>();
    for (const applicationId of [APPLICATION, other, unread])
      ports.set(applicationId, new FakePort());
    // APPLICATION's bot left `gone`; the other's bot is in both servers.
    ports.get(APPLICATION)!.guildPages = [[{ id: GUILD }]];
    ports.get(other)!.guildPages = [[{ id: GUILD }, { id: gone }]];
    ports
      .get(unread)!
      .failures.set("botGuilds", [
        new DiscordError(401, 0, "users:@me:guilds"),
      ]);
    const asked: string[] = [];
    const removed = await reconcile({
      ...removal,
      hosts: removal.hosts.client,
      portOf: async (applicationId) => {
        asked.push(applicationId);
        return ports.get(applicationId)!;
      },
    });
    expect(removed).toBe(1);
    expect(asked.sort()).toEqual([APPLICATION, other, unread].sort());
    expect((await removal.store.installation(APPLICATION, gone))?.state).toBe(
      "removed",
    );
    for (const [applicationId, guildId] of [
      [APPLICATION, GUILD],
      [other, GUILD],
      [other, gone],
      [unread, GUILD],
      [unread, gone],
    ] as const)
      expect(
        (await removal.store.installation(applicationId, guildId))?.state,
      ).toBe("active");
    expect(removal.hosts.uninstalledKeys).toEqual([
      `dlhk_${APPLICATION}_${gone}`,
    ]);
  });

  it("removes the servers of an application no longer connected, asking Discord nothing, and purges them like any", async () => {
    let now = Date.UTC(2026, 9, 16, 12);
    const removal = { ...dependencies(), now: () => now };
    // No application row: nobody brought APPLICATION (or it was dropped).
    await removal.store.saveInstallation(installation(removal.cipher));
    const removed = await reconcile({
      ...removal,
      hosts: removal.hosts.client,
      portOf: async () => {
        throw new Error("no port is asked for an application that is gone");
      },
    });
    expect(removed).toBe(1);
    expect((await removal.store.installation(APPLICATION, GUILD))?.state).toBe(
      "removed",
    );
    expect(removal.hosts.uninstalledKeys).toEqual(["dlhk_test_key"]);
    now += 25 * 60 * 60 * 1000;
    expect(
      await purgeRemoved({ ...removal, hosts: removal.hosts.client }),
    ).toBe(1);
    expect(
      await removal.store.installation(APPLICATION, GUILD),
    ).toBeUndefined();
  });

  it("purges a removed server's rows 24 hours after its removal, not before", async () => {
    let now = Date.UTC(2026, 9, 16, 12);
    const removal = { ...dependencies(), now: () => now };
    await removal.store.saveInstallation(installation(removal.cipher));
    await removal.store.setLinked(APPLICATION, GUILD, id(11), true);
    await removeInstallation(
      { ...removal, hosts: removal.hosts.client },
      APPLICATION,
      GUILD,
      "reconciliation",
    );
    now += 23 * 60 * 60 * 1000;
    expect(
      await purgeRemoved({ ...removal, hosts: removal.hosts.client }),
    ).toBe(0);
    now += 60 * 60 * 1000;
    expect(
      await purgeRemoved({ ...removal, hosts: removal.hosts.client }),
    ).toBe(1);
    expect(
      await removal.store.installation(APPLICATION, GUILD),
    ).toBeUndefined();
    expect(
      await removal.store.link(APPLICATION, GUILD, id(11)),
    ).toBeUndefined();
  });

  it("removes a server Discord calls unknown on use, and then a queued /ask and a button press do nothing", async () => {
    const h = harness();
    await connected(h);
    const removals: string[] = [];
    // The worker's removal hook, wired as index.ts wires it.
    const worker = new Worker({
      ...h.worker.deps,
      removed: async (applicationId, guildId) => {
        removals.push(guildId);
        await removeInstallation(
          {
            cipher: h.cipher,
            hosts: h.hosts.client,
            logger: quietLogger(),
            store: h.store,
          },
          applicationId,
          guildId,
          "unknown-guild",
        );
      },
    });
    h.port.failures.set("original", [
      new DiscordError(404, UNKNOWN_GUILD, "webhook:original"),
    ]);
    await worker.handle(h.job());
    expect(removals).toEqual([GUILD]);
    expect((await h.store.installation(APPLICATION, GUILD))?.state).toBe(
      "removed",
    );

    const before = h.port.calls.length;
    await worker.handle(h.job({ id: id(920) }));
    await worker.handle(
      h.job({
        command: undefined,
        component: { kind: "stop", renderId: "abcdefghijkl" },
        id: id(921),
        type: 3,
      }),
    );
    expect(h.port.calls.length).toBe(before);
    expect(h.agent.started).toHaveLength(0);
  });
});

describe("when the reconciliation runs", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs once a few minutes after the worker starts, jittered, then daily: a worker replaced within a day still reconciles", () => {
    vi.useFakeTimers();
    for (const [random, first] of [
      [0, FIRST_RECONCILE_MS],
      [0.5, FIRST_RECONCILE_MS + FIRST_RECONCILE_JITTER_MS / 2],
    ] as const) {
      let runs = 0;
      const stop = scheduleReconcile(
        () => (runs += 1),
        () => random,
      );
      vi.advanceTimersByTime(first - 1);
      expect(runs).toBe(0);
      vi.advanceTimersByTime(1);
      expect(runs).toBe(1);
      // Daily from the start, not from the first run.
      vi.advanceTimersByTime(RECONCILE_EVERY_MS - first);
      expect(runs).toBe(2);
      vi.advanceTimersByTime(RECONCILE_EVERY_MS);
      expect(runs).toBe(3);
      stop();
      vi.advanceTimersByTime(2 * RECONCILE_EVERY_MS);
      expect(runs).toBe(3);
    }
    // Within minutes, never a day.
    expect(FIRST_RECONCILE_MS + FIRST_RECONCILE_JITTER_MS).toBeLessThanOrEqual(
      5 * 60 * 1000,
    );
  });

  it("does not run at all once stopped before its first", () => {
    vi.useFakeTimers();
    let runs = 0;
    scheduleReconcile(() => (runs += 1))();
    vi.advanceTimersByTime(2 * RECONCILE_EVERY_MS);
    expect(runs).toBe(0);
  });
});
