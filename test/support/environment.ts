import { randomBytes } from "node:crypto";

/** A complete development environment. Test values: nothing here is a credential. */
export const ENVIRONMENT = {
  DATALAYER_API_URL: "https://run1.datalayer.run",
  DATALAYER_DISCORD_ROLE: "all",
  DATALAYER_WEB_URL: "https://datalayer.ai",
  DATALAYER_DISCORD_APP_URL: "https://discord.example.datalayer.run",
  DATALAYER_DISCORD_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  DATALAYER_DISCORD_TOKEN_ENCRYPTION_KEY_VERSION: "1",
  NODE_ENV: "development",
} as const;
