import { describe, expect, it } from "vitest";

import { readConfig, SETTINGS } from "../src/config.js";
import { ENVIRONMENT } from "./support/environment.js";

describe("the configuration (DC-008)", () => {
  it("reads a complete environment, with its few defaults", () => {
    const config = readConfig(ENVIRONMENT);
    expect(config).toMatchObject({
      DATALAYER_DELIVERY_POLL_SECONDS: 30,
      DATALAYER_DISCORD_TOKEN_ENCRYPTION_KEY_VERSION: 1,
      DATALAYER_DISCORD_SOLR_COLLECTION: "discord",
      PORT: 3000,
    });
    expect(config.DATALAYER_SOLR_URL).toBeUndefined();
  });

  it.each([
    "DATALAYER_DISCORD_TOKEN_ENCRYPTION_KEY",
    "DATALAYER_DISCORD_APP_URL",
    "DATALAYER_API_URL",
    "DATALAYER_DISCORD_ROLE",
    "NODE_ENV",
  ])("refuses to start without %s, naming it", (name) => {
    const environment: Record<string, string> = { ...ENVIRONMENT };
    delete environment[name];
    expect(() => readConfig(environment)).toThrow(
      new RegExp(
        `^Datalayer for Discord cannot start:\\n(.*\\n)*${name}: missing`,
      ),
    );
  });

  it("holds no Discord application: its id, public key, bot token and client secret are not settings", () => {
    for (const name of [
      "DATALAYER_DISCORD_APPLICATION_ID",
      "DATALAYER_DISCORD_PUBLIC_KEY",
      "DATALAYER_DISCORD_BOT_TOKEN",
      "DATALAYER_DISCORD_CLIENT_SECRET",
      "DATALAYER_DISCORD_GUILD_ID",
    ]) {
      expect(SETTINGS).not.toContain(name);
      expect(ENVIRONMENT).not.toHaveProperty(name);
      // Set by an old chart, it is read by nothing.
      expect(
        readConfig({ ...ENVIRONMENT, [name]: "left-over" }),
      ).not.toHaveProperty(name);
    }
  });

  it("refuses a malformed address by name", () => {
    expect(() =>
      readConfig({
        ...ENVIRONMENT,
        DATALAYER_DISCORD_APP_URL: "http://plain.example",
      }),
    ).toThrow(/DATALAYER_DISCORD_APP_URL/);
  });

  it("refuses production, or a split role, without Solr and its credentials", () => {
    expect(() =>
      readConfig({ ...ENVIRONMENT, NODE_ENV: "production" }),
    ).toThrow(/DATALAYER_SOLR_URL: production keeps its work in Solr/);
    expect(() =>
      readConfig({ ...ENVIRONMENT, DATALAYER_DISCORD_ROLE: "worker" }),
    ).toThrow(
      /DATALAYER_SOLR_PASSWORD: the worker role shares its durable queue/,
    );
    const solr = {
      DATALAYER_SOLR_PASSWORD: "test-only-not-a-password",
      DATALAYER_SOLR_URL: "http://solr.example:8983/solr",
      DATALAYER_SOLR_USERNAME: "discord",
    };
    expect(() =>
      readConfig({
        ...ENVIRONMENT,
        ...solr,
        DATALAYER_SOLR_PASSWORD: undefined,
      }),
    ).toThrow(/DATALAYER_SOLR_PASSWORD/);
    expect(() =>
      readConfig({
        ...ENVIRONMENT,
        ...solr,
        DATALAYER_SOLR_URL: "http://solr.example:8983",
      }),
    ).toThrow(/DATALAYER_SOLR_URL: Solr's base URL/);
    expect(() =>
      readConfig({
        ...ENVIRONMENT,
        ...solr,
        DATALAYER_DISCORD_SOLR_COLLECTION: "Discord!",
      }),
    ).toThrow(/DATALAYER_DISCORD_SOLR_COLLECTION/);
    const config = readConfig({
      ...ENVIRONMENT,
      ...solr,
      NODE_ENV: "production",
    });
    expect(config.NODE_ENV).toBe("production");
    expect(config.DATALAYER_DISCORD_SOLR_COLLECTION).toBe("discord");
  });

  it("names every setting the README documents", async () => {
    const { readFile } = await import("node:fs/promises");
    const guide = await readFile(
      new URL("../docs/operations.md", import.meta.url),
      "utf8",
    );
    for (const name of SETTINGS) expect(guide, name).toContain(`\`${name}\``);
  });
});
