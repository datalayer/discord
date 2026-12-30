import { z } from "zod";

/**
 * The service's settings (DC-008), read once at start
 * and refused by name when one is missing or malformed: no default stands in
 * for a credential, an address or a key (fail fast). No Discord application
 * is among them: each one is brought for an agent (`custom-apps.ts`), and
 * its id, public key and bot token are kept in the store.
 */

const secret = z.string().min(1);

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]),
    PORT: z.coerce.number().int().positive().default(3000),
    /**
     * What this process does: `ingress` serves Discord's signed
     * requests and persists them, `worker` works the durable queue and reads
     * the outbox, `gateway` holds each application's gateway connection
     * (DC-201: the replica holding that application's leader lock), `all` every one of them (one process:
     * development, tests). Production runs each apart.
     */
    DATALAYER_DISCORD_ROLE: z.enum(["all", "ingress", "worker", "gateway"]),
    /**
     * The durable store: Solr's base URL (`.../solr`), its credentials and
     * the service's collection. Only development and tests may run without
     * them, in memory.
     */
    DATALAYER_SOLR_URL: z
      .url()
      .regex(/\/solr\/?$/, "Solr's base URL, ending in /solr")
      .optional(),
    DATALAYER_SOLR_USERNAME: secret.optional(),
    DATALAYER_SOLR_PASSWORD: secret.optional(),
    DATALAYER_DISCORD_SOLR_COLLECTION: z
      .string()
      .regex(/^[a-z][a-z0-9_-]*$/, "a Solr collection name")
      .default("discord"),
    /** AES-256-GCM key for host keys, bot tokens and interaction tokens at rest, base64 of 32 bytes. */
    DATALAYER_DISCORD_TOKEN_ENCRYPTION_KEY: secret,
    DATALAYER_DISCORD_TOKEN_ENCRYPTION_KEY_VERSION: z.coerce
      .number()
      .int()
      .positive(),
    /** This service's public HTTPS origin: each application's interactions endpoint, deliveries. */
    DATALAYER_DISCORD_APP_URL: z.url().startsWith("https://"),
    DATALAYER_API_URL: z.url().startsWith("https://"),
    DATALAYER_WEB_URL: z.url().startsWith("https://"),
    /** How often the outbox is read, in seconds; 0 reads it never. */
    DATALAYER_DELIVERY_POLL_SECONDS: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(30),
  })
  .superRefine((value, context) => {
    const why =
      value.NODE_ENV === "production"
        ? "production keeps its work in Solr"
        : value.DATALAYER_DISCORD_ROLE !== "all"
          ? `the ${value.DATALAYER_DISCORD_ROLE} role shares its durable queue in Solr`
          : value.DATALAYER_SOLR_URL
            ? "the Solr collection is reached with its credentials"
            : undefined;
    if (!why) return;
    for (const name of [
      "DATALAYER_SOLR_URL",
      "DATALAYER_SOLR_USERNAME",
      "DATALAYER_SOLR_PASSWORD",
    ] as const)
      if (!value[name])
        context.addIssue({ code: "custom", message: why, path: [name] });
  });

export type Config = z.infer<typeof schema>;

/** Every setting's name, as the service reads it. */
export const SETTINGS = Object.keys(schema.shape) as readonly string[];

/** The configuration, or an error naming each missing or malformed setting. */
export function readConfig(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Config {
  const parsed = schema.safeParse(environment);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map(
    (issue) =>
      `${issue.path.join(".") || "configuration"}: ${environment[String(issue.path[0])] === undefined && issue.code !== "custom" ? "missing" : issue.message}`,
  );
  throw new Error(
    `Datalayer for Discord cannot start:\n${problems.join("\n")}`,
  );
}
