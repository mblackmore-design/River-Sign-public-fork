// Runs once when the server starts, before it answers any request.
// On AWS it loads the app's secrets from Secrets Manager (see
// src/lib/runtime-config.ts). Anywhere APP_CONFIG_SM_ID is unset it does
// nothing.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }

  const { loadRuntimeConfig } = await import("./lib/runtime-config");

  await loadRuntimeConfig();
}
