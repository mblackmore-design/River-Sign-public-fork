import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assertDatabaseTls,
  buildRdsConnectionConfig,
  createPasswordProvider,
  CREDENTIALS_TTL_MS,
} from "./aws-database.mjs";

const RDS_URL =
  "postgres://river_sign@db.cluster.example.us-east-1.rds.amazonaws.com:5432/river_sign?sslmode=verify-full";

test("production refuses a remote database without verified TLS", () => {
  const production = { NODE_ENV: "production" };

  assert.doesNotThrow(() => assertDatabaseTls(RDS_URL, production));
  assert.doesNotThrow(() =>
    assertDatabaseTls(
      "postgres://u@db.example.com/d?sslmode=verify-ca",
      production,
    ),
  );

  for (const url of [
    "postgres://u@db.example.com/d",
    "postgres://u@db.example.com/d?sslmode=require",
    "postgres://u@db.example.com/d?sslmode=disable",
    "postgres://u@db.example.com/d?sslmode=no-verify",
  ]) {
    assert.throws(() => assertDatabaseTls(url, production), /verify-full/);
  }

  // This machine, and anything outside production, as before.
  assert.doesNotThrow(() =>
    assertDatabaseTls("postgres://u:p@localhost:5432/d", production),
  );
  assert.doesNotThrow(() =>
    assertDatabaseTls("postgres://u@db.example.com/d", {}),
  );
  assert.throws(() => assertDatabaseTls("not a url", production), /valid URL/);
});

test("without a credentials secret the URL is used as given", () => {
  assert.equal(buildRdsConnectionConfig(RDS_URL, {}), null);
});

test("with a credentials secret the password comes from Secrets Manager", async () => {
  const asked = [];
  const config = buildRdsConnectionConfig(
    RDS_URL,
    { DATABASE_CREDENTIALS_SM_ID: "river/dev/sign-db" },
    {
      fetchSecret: async (id) => {
        asked.push(id);
        return JSON.stringify({
          password: "from-secrets-manager",
          username: "river_sign",
        });
      },
    },
  );

  assert.ok(config);
  assert.equal(config.host, "db.cluster.example.us-east-1.rds.amazonaws.com");
  assert.equal(config.port, 5432);
  assert.equal(config.database, "river_sign");
  assert.equal(config.user, "river_sign");
  assert.deepEqual(config.ssl, {
    rejectUnauthorized: true,
    servername: "db.cluster.example.us-east-1.rds.amazonaws.com",
  });
  assert.equal(await config.password(), "from-secrets-manager");
  assert.deepEqual(asked, ["river/dev/sign-db"]);
});

test("a password in the URL beside a credentials secret is refused", () => {
  assert.throws(
    () =>
      buildRdsConnectionConfig(
        "postgres://river_sign:leaked@db.example.com/river_sign?sslmode=verify-full",
        { DATABASE_CREDENTIALS_SM_ID: "id" },
      ),
    /must not carry a password/,
  );
  assert.throws(
    () =>
      buildRdsConnectionConfig(
        "postgres://db.example.com/?sslmode=verify-full",
        {
          DATABASE_CREDENTIALS_SM_ID: "id",
        },
      ),
    /name the database user and database/,
  );
});

test("TLS is only skipped for a local database outside production", () => {
  const local = buildRdsConnectionConfig(
    "postgres://u@localhost:5432/d?sslmode=disable",
    { DATABASE_CREDENTIALS_SM_ID: "id" },
  );
  const localProduction = buildRdsConnectionConfig(
    "postgres://u@localhost:5432/d?sslmode=disable",
    { DATABASE_CREDENTIALS_SM_ID: "id", NODE_ENV: "production" },
  );

  assert.equal(local?.ssl, false);
  assert.deepEqual(localProduction?.ssl, {
    rejectUnauthorized: true,
    servername: "localhost",
  });
});

test("the password is cached for a minute, so a rotation is picked up", async () => {
  let now = 0;
  let password = "first";
  let fetches = 0;
  const provider = createPasswordProvider("id", {
    fetchSecret: async () => {
      fetches += 1;
      return JSON.stringify({ password });
    },
    now: () => now,
  });

  assert.equal(await provider(), "first");
  password = "rotated";
  now = CREDENTIALS_TTL_MS - 1;
  assert.equal(await provider(), "first");
  now = CREDENTIALS_TTL_MS;
  assert.equal(await provider(), "rotated");
  assert.equal(fetches, 2);
});

test("a malformed credentials secret is refused without echoing it", async () => {
  const notJson = createPasswordProvider("id", {
    fetchSecret: async () => "hunter2",
  });
  const noPassword = createPasswordProvider("id", {
    fetchSecret: async () => JSON.stringify({ username: "u" }),
  });

  await assert.rejects(notJson(), (error) => {
    assert.match(error.message, /not JSON/);
    assert.doesNotMatch(error.message, /hunter2/);
    return true;
  });
  await assert.rejects(noPassword(), /has no password/);
});
