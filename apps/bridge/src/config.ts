import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";

const urlString = z.string().url();

const configSchema = z.object({
  homeserver: z.object({
    domain: z.string().min(1),
    address: urlString
  }),
  appservice: z.object({
    address: urlString,
    hostname: z.string().min(1),
    port: z.number().int().positive(),
    registration: z.string().min(1)
  }),
  database: z.object({
    type: z.enum(["postgres", "sqlite"]),
    uri: z.string().min(1)
  }),
  bridge: z.object({
    username_template: z.string().min(1),
    displayname_template: z.string().min(1),
    command_prefix: z.string().min(1),
    management_room_text: z.object({
      welcome: z.string().min(1)
    })
  }),
  threema: z.object({
    environment: z.enum(["sandbox"])
  }),
  profiles_dir: z.string().min(1),
  logging: z.object({
    level: z.string().min(1),
    format: z.enum(["json"])
  })
});

export type BridgeConfig = z.infer<typeof configSchema>;

export async function loadConfig(configPath: string): Promise<BridgeConfig> {
  const rawConfig = await readFile(configPath, "utf8");
  const parsedConfig: unknown = parse(rawConfig);

  return configSchema.parse(parsedConfig);
}
