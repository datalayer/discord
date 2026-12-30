import { readFile } from "node:fs/promises";

import { parseCommands } from "../src/commands.js";

/**
 * Check `commands/commands.json` against Discord's limits, offline (CI).
 * The service registers these definitions on each application a person
 * brings, at its install, with that application's own bot token: nothing is
 * registered from here.
 */
const commands = parseCommands(
  JSON.parse(
    await readFile(
      new URL("../commands/commands.json", import.meta.url),
      "utf8",
    ),
  ),
);
console.info(`${commands.length} commands defined, within Discord's limits.`);
