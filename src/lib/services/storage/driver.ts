import { readEnv, type EnvSource } from "../../utils/env.ts";

// Which storage the app uses. Kept free of the drivers themselves so the
// request proxy can ask without loading them.

export type StorageDriver = "s3" | "local";

/** True when an S3 bucket is configured for this install. */
export function hasS3Bucket(env: EnvSource = process.env): boolean {
  return readEnv(env, "S3_BUCKET") !== undefined;
}

/**
 * - "s3": a private Amazon S3 bucket (River Sign on AWS). Chosen
 *   automatically once S3_BUCKET is set.
 * - "local": files on this machine's disk. The default everywhere else.
 *
 * STORAGE_DRIVER overrides the choice.
 */
export function resolveStorageDriver(
  env: EnvSource = process.env,
): StorageDriver {
  const configuredDriver = env.STORAGE_DRIVER?.trim().toLowerCase();

  if (configuredDriver === "s3" || configuredDriver === "local") {
    return configuredDriver;
  }

  if (configuredDriver) {
    throw new Error(
      `Unknown STORAGE_DRIVER "${configuredDriver}". Use "s3" or "local", or leave it unset.`,
    );
  }

  return hasS3Bucket(env) ? "s3" : "local";
}

/**
 * True when the browser can send a PDF straight to storage instead of
 * through the app. Never on this install: the app runs as a long-lived
 * server with no 4.5 MB request cap, so every PDF comes through the app,
 * where it is checked before it is stored.
 */
export function supportsDirectUploads(env: EnvSource = process.env): boolean {
  // Kept as a function of the environment so callers stay as upstream
  // wrote them; every driver here answers no.
  void env;

  return false;
}
