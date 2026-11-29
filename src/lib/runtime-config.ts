import {
  fetchSecretJson,
  type FetchSecretString,
} from "./services/aws-secrets.ts";
import { readEnv } from "./utils/env.ts";

// The app's own secrets on AWS, loaded once at start-up from one Secrets
// Manager secret (APP_CONFIG_SM_ID, a JSON object) into this process's
// environment, before the first request. They are never written into the
// task definition, a file or a log line, so a container's configuration
// holds secret ids and nothing secret.
//
// Only the names below are taken; anything else in the secret is ignored
// (and named in the log, never its value). A value from the secret replaces
// one already in the environment.

export const APP_CONFIG_KEYS = [
  "BETTER_AUTH_SECRET",
  "CRON_SECRET",
  "RETENTION_JOB_SECRET",
  "SETUP_TOKEN",
] as const;

type MutableEnv = Record<string, string | undefined>;

export type LoadRuntimeConfigResult = {
  ignored: string[];
  loaded: string[];
  secretId: string | null;
};

/**
 * Loads the app's secrets into `env` (process.env by default). Does nothing
 * when APP_CONFIG_SM_ID is not set. A secret that cannot be read stops the
 * start-up: an app running without its secrets would refuse sign-ins and
 * jobs in ways that are much harder to see.
 */
export async function loadRuntimeConfig({
  env = process.env as MutableEnv,
  fetchSecret,
}: {
  env?: MutableEnv;
  fetchSecret?: FetchSecretString;
} = {}): Promise<LoadRuntimeConfigResult> {
  const secretId = readEnv(env, "APP_CONFIG_SM_ID") ?? null;

  if (!secretId) {
    return { ignored: [], loaded: [], secretId: null };
  }

  const values = await fetchSecretJson(secretId, fetchSecret);
  const allowed = new Set<string>(APP_CONFIG_KEYS);
  const loaded: string[] = [];
  const ignored: string[] = [];

  for (const [name, value] of Object.entries(values)) {
    if (!allowed.has(name)) {
      ignored.push(name);
      continue;
    }

    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(
        `Secret ${secretId}: ${name} must be a non-empty string.`,
      );
    }

    env[name] = value;
    loaded.push(name);
  }

  if (ignored.length > 0) {
    console.warn(
      `[config] Ignored names in ${secretId}: ${ignored.sort().join(", ")}.`,
    );
  }

  console.info(
    `[config] Loaded ${loaded.length > 0 ? loaded.sort().join(", ") : "nothing"} from ${secretId}.`,
  );

  return { ignored, loaded, secretId };
}
