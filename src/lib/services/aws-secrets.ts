import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";

// Reading a secret from AWS Secrets Manager. Credentials come from the
// default AWS chain only (the ECS task role in production); nothing here
// reads an access key. Values are never logged: errors name the secret id
// and what was wrong with its shape, not its contents.

export type FetchSecretString = (secretId: string) => Promise<string>;

let cachedClient: SecretsManagerClient | null = null;

/** One client per process, so warm requests reuse its connections. */
function getSecretsManagerClient(): SecretsManagerClient {
  cachedClient ??= new SecretsManagerClient({});

  return cachedClient;
}

/** The secret's string value. A binary or empty secret is refused. */
export const fetchSecretString: FetchSecretString = async (secretId) => {
  const output = await getSecretsManagerClient().send(
    new GetSecretValueCommand({ SecretId: secretId }),
  );

  if (typeof output.SecretString !== "string" || !output.SecretString) {
    throw new Error(`Secret ${secretId} has no string value.`);
  }

  return output.SecretString;
};

/** The secret's value parsed as a JSON object. */
export async function fetchSecretJson(
  secretId: string,
  fetchSecret: FetchSecretString = fetchSecretString,
): Promise<Record<string, unknown>> {
  let parsed: unknown;

  try {
    parsed = JSON.parse(await fetchSecret(secretId));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Secret ${secretId} is not JSON.`);
    }

    throw error;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Secret ${secretId} is not a JSON object.`);
  }

  return parsed as Record<string, unknown>;
}

/** Forgets the shared client, for tests. */
export function resetSecretsManagerClientForTests() {
  cachedClient = null;
}
