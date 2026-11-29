// Postgres on Amazon RDS: the connection settings both the app and
// db/migrate.mjs use. Plain JavaScript for the same reason as
// database-url.mjs: migrate.mjs runs before anything is compiled.
//
// DATABASE_URL names the server, database and user, never the password:
//
//   postgres://river_sign@<host>:5432/river_sign?sslmode=verify-full
//
// DATABASE_CREDENTIALS_SM_ID names the Secrets Manager secret RDS keeps the
// password in (the JSON RDS writes, with "username" and "password"). The
// password is fetched when a connection is opened, and fetched again after a
// minute, so a rotated password is picked up without a restart. Credentials
// for Secrets Manager come from the default AWS chain only (the task role).
//
// TLS is required for any database that is not on this machine when
// NODE_ENV is production. verify-full checks RDS's certificate, so the RDS
// CA bundle must be trusted: NODE_EXTRA_CA_CERTS=/path/to/global-bundle.pem.

import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";

/** How long a fetched password is reused before it is fetched again. */
export const CREDENTIALS_TTL_MS = 60_000;

const VERIFYING_SSL_MODES = new Set(["verify-full", "verify-ca"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** @type {SecretsManagerClient | null} */
let cachedClient = null;

/** @returns {SecretsManagerClient} */
function getSecretsClient() {
  cachedClient ??= new SecretsManagerClient({});

  return cachedClient;
}

/**
 * @param {Readonly<Record<string, string | undefined>>} env
 * @param {string} name
 */
function read(env, name) {
  const value = env[name]?.trim();

  return value && !value.toLowerCase().startsWith("replace-with-")
    ? value
    : undefined;
}

/**
 * Refuses, in production, a connection to another machine that does not
 * verify the server's certificate.
 *
 * @param {string} connectionString
 * @param {Readonly<Record<string, string | undefined>>} [env]
 */
export function assertDatabaseTls(connectionString, env = process.env) {
  if (env.NODE_ENV !== "production") {
    return;
  }

  /** @type {URL} */
  let url;

  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL.");
  }

  if (LOOPBACK_HOSTS.has(url.hostname)) {
    return;
  }

  const mode = url.searchParams.get("sslmode");

  if (!mode || !VERIFYING_SSL_MODES.has(mode)) {
    throw new Error(
      "DATABASE_URL must use sslmode=verify-full (or verify-ca) in production.",
    );
  }
}

/**
 * @typedef {(secretId: string) => Promise<string | undefined>} FetchSecretString
 */

/** @type {FetchSecretString} */
async function fetchSecretString(secretId) {
  const output = await getSecretsClient().send(
    new GetSecretValueCommand({ SecretId: secretId }),
  );

  return output.SecretString;
}

/**
 * A function that returns the current database password, fetching it from
 * Secrets Manager at most once a minute. A failed fetch is not cached.
 *
 * @param {string} secretId
 * @param {{ fetchSecret?: FetchSecretString, now?: () => number }} [options]
 * @returns {() => Promise<string>}
 */
export function createPasswordProvider(
  secretId,
  { fetchSecret = fetchSecretString, now = Date.now } = {},
) {
  /** @type {{ at: number, password: string } | null} */
  let cached = null;

  return async () => {
    if (cached && now() - cached.at < CREDENTIALS_TTL_MS) {
      return cached.password;
    }

    const raw = await fetchSecret(secretId);
    /** @type {unknown} */
    let parsed;

    try {
      parsed = JSON.parse(raw ?? "");
    } catch {
      throw new Error("The database credentials secret is not JSON.");
    }

    const password =
      parsed && typeof parsed === "object" && "password" in parsed
        ? /** @type {{ password: unknown }} */ (parsed).password
        : undefined;

    if (typeof password !== "string" || password.length === 0) {
      throw new Error("The database credentials secret has no password.");
    }

    cached = { at: now(), password };

    return password;
  };
}

/**
 * pg settings for an RDS database whose password lives in Secrets Manager,
 * or null when DATABASE_CREDENTIALS_SM_ID is not set (then DATABASE_URL is
 * used as given).
 *
 * @param {string} connectionString
 * @param {Readonly<Record<string, string | undefined>>} [env]
 * @param {{ fetchSecret?: FetchSecretString }} [options]
 * @returns {null | {
 *   database: string,
 *   host: string,
 *   password: () => Promise<string>,
 *   port: number,
 *   ssl: false | { rejectUnauthorized: true, servername: string },
 *   user: string,
 * }}
 */
export function buildRdsConnectionConfig(
  connectionString,
  env = process.env,
  options = {},
) {
  const secretId = read(env, "DATABASE_CREDENTIALS_SM_ID");

  if (!secretId) {
    return null;
  }

  const url = new URL(connectionString);

  if (url.password) {
    throw new Error(
      "DATABASE_URL must not carry a password when DATABASE_CREDENTIALS_SM_ID is set.",
    );
  }

  const user = decodeURIComponent(url.username);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));

  if (!user || !database) {
    throw new Error("DATABASE_URL must name the database user and database.");
  }

  const mode = url.searchParams.get("sslmode");
  const loopback = LOOPBACK_HOSTS.has(url.hostname);

  return {
    database,
    host: url.hostname,
    password: createPasswordProvider(secretId, options),
    port: url.port ? Number(url.port) : 5432,
    // Certificates are always verified; only a database on this machine,
    // outside production, may go without TLS.
    ssl:
      loopback && mode === "disable" && env.NODE_ENV !== "production"
        ? false
        : { rejectUnauthorized: true, servername: url.hostname },
    user,
  };
}

/** Forgets the shared client, for tests. */
export function resetSecretsClientForTests() {
  cachedClient = null;
}
