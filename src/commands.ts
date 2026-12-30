import { z } from "zod";

/**
 * Every application command, one definition (`commands/commands.json`),
 * checked against Discord's limits before it is
 * registered on an application at its install (`custom-apps.ts`): names, descriptions, option counts, guild install only
 * (`integration_types: [0]`), contexts guild and bot DM.
 */

const NAME = /^[-_\p{L}\p{N}]{1,32}$/u;

const choice = z.object({
  name: z.string().min(1).max(100),
  value: z.string().min(1).max(100),
});

const option: z.ZodType<unknown> = z.lazy(() =>
  z
    .object({
      name: z
        .string()
        .regex(NAME)
        .refine((name) => name === name.toLowerCase(), "lowercase"),
      description: z.string().min(1).max(100),
      type: z.number().int().min(1).max(11),
      required: z.boolean().optional(),
      autocomplete: z.boolean().optional(),
      min_length: z.number().int().min(0).max(6000).optional(),
      max_length: z.number().int().min(1).max(6000).optional(),
      choices: z.array(choice).max(25).optional(),
      options: z.array(option).max(25).optional(),
    })
    .strict(),
);

const common = {
  integration_types: z.tuple([z.literal(0)]),
  contexts: z.array(z.union([z.literal(0), z.literal(1)])).min(1),
  default_member_permissions: z.string().regex(/^\d+$/).optional(),
};

export const commandSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal(1),
      name: z
        .string()
        .regex(NAME)
        .refine((name) => name === name.toLowerCase(), "lowercase"),
      description: z.string().min(1).max(100),
      options: z.array(option).max(25).optional(),
      ...common,
    })
    .strict(),
  z
    .object({
      type: z.literal(3),
      name: z.string().min(1).max(32),
      ...common,
    })
    .strict(),
]);

export type CommandDefinition = z.infer<typeof commandSchema>;

/** The definitions, or an error naming each problem: at most 100 chat-input and 5 message commands. */
export function parseCommands(value: unknown): CommandDefinition[] {
  const commands = z.array(commandSchema).parse(value);
  const names = commands.map((one) => `${one.type}:${one.name}`);
  const repeated = names.filter((name, index) => names.indexOf(name) !== index);
  if (repeated.length)
    throw new Error(`A command is defined twice: ${repeated.join(", ")}`);
  if (commands.filter((one) => one.type === 1).length > 100)
    throw new Error("Discord takes at most 100 chat-input commands.");
  if (commands.filter((one) => one.type === 3).length > 5)
    throw new Error("Discord takes at most 5 message commands.");
  return commands;
}
