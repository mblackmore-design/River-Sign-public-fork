import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { identifyRetentionCaller } from "./retention-job.ts";
import { APP_CONFIG_KEYS, loadRuntimeConfig } from "./runtime-config.ts";
import { createSelfSignedSealIdentity } from "./services/pdf-seal.ts";
import {
  getSealIdentity,
  identityFromSecretsManager,
  requiresManagedSealIdentity,
  resetSealIdentityCache,
} from "./services/seal-identity.ts";
import { isDeployedProduction } from "./utils/env.ts";

// The safety defaults River Sign tightens for a deployed production site on
// AWS: the seal key only from Secrets Manager, no anonymous scheduled jobs,
// and the app's own secrets loaded from Secrets Manager at start-up.

const deployed = {
  APP_URL: "https://sign.example.com",
  NODE_ENV: "production",
};

function makeKeyPair() {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
}

function makeIdentity() {
  const { privateKey, publicKey } = makeKeyPair();

  return createSelfSignedSealIdentity({
    commonName: "Test seal",
    privateKeyPem: privateKey,
    publicKeyPem: publicKey,
  });
}

test("a deployed production site is production off this machine", () => {
  assert.equal(isDeployedProduction(deployed), true);
  assert.equal(
    isDeployedProduction({ ...deployed, NODE_ENV: "development" }),
    false,
  );
  assert.equal(
    isDeployedProduction({
      APP_URL: "http://localhost:3000",
      NODE_ENV: "production",
    }),
    false,
  );
  // A production site whose URL cannot be read counts as deployed.
  assert.equal(
    isDeployedProduction({
      APP_URL: "http://sign.example.com",
      NODE_ENV: "production",
    }),
    true,
  );
  assert.equal(requiresManagedSealIdentity(deployed), true);
});

test("the seal identity is read from Secrets Manager as PEM", async () => {
  const generated = makeIdentity();
  const secret = JSON.stringify({
    certificate_chain_pem: generated.certificatePem,
    private_key_pem: generated.privateKeyPem,
  });

  const identity = await identityFromSecretsManager(
    "river/dev/sign-seal",
    async () => secret,
  );

  assert.equal(identity.privateKeyPem, generated.privateKeyPem);
  assert.equal(identity.certificateChainPem.length, 1);
  assert.match(identity.certificateChainPem[0]!, /BEGIN CERTIFICATE/);
});

test("a key that is not the certificate's is refused", async () => {
  const generated = makeIdentity();
  const other = makeKeyPair();

  await assert.rejects(
    identityFromSecretsManager("id", async () =>
      JSON.stringify({
        certificate_chain_pem: [generated.certificatePem],
        private_key_pem: other.privateKey,
      }),
    ),
    /does not belong to the seal certificate/,
  );
  await assert.rejects(
    identityFromSecretsManager("id", async () =>
      JSON.stringify({ nothing: 1 }),
    ),
    /must hold p12_base64, or private_key_pem and certificate_chain_pem/,
  );
});

test("in production, sealing without the managed identity fails closed", async (t) => {
  resetSealIdentityCache();
  t.after(resetSealIdentityCache);

  await assert.rejects(
    getSealIdentity({ env: deployed }),
    /SEAL_IDENTITY_SM_ID/,
  );
  // Even a PKCS#12 handed in through the environment is not used.
  await assert.rejects(
    getSealIdentity({ env: { ...deployed, SEAL_P12_BASE64: "AAAA" } }),
    /SEAL_IDENTITY_SM_ID/,
  );

  const generated = makeIdentity();
  const identity = await getSealIdentity({
    env: { ...deployed, SEAL_IDENTITY_SM_ID: "river/dev/sign-seal" },
    fetchSecret: async () =>
      JSON.stringify({
        certificate_chain_pem: [generated.certificatePem],
        private_key_pem: generated.privateKeyPem,
      }),
  });

  assert.equal(identity.privateKeyPem, generated.privateKeyPem);
});

test("a deployed production site refuses anonymous job callers", () => {
  assert.equal(identifyRetentionCaller(null, deployed), "denied");
  assert.equal(identifyRetentionCaller("Bearer anything", deployed), "denied");
  // Elsewhere, as upstream.
  assert.equal(identifyRetentionCaller(null, {}), "anonymous");
});

test("the app's secrets load from one Secrets Manager secret, by name", async (t) => {
  const env: Record<string, string | undefined> = {
    APP_CONFIG_SM_ID: "river/dev/sign-app",
    SETUP_TOKEN: "old",
  };
  const logged: string[] = [];

  t.mock.method(console, "info", (line: string) => logged.push(line));
  t.mock.method(console, "warn", (line: string) => logged.push(line));

  const result = await loadRuntimeConfig({
    env,
    fetchSecret: async () =>
      JSON.stringify({
        BETTER_AUTH_SECRET: "a".repeat(40),
        SETUP_TOKEN: "new-setup-token-value",
        UNRELATED: "ignored-value",
      }),
  });

  assert.deepEqual(result.loaded.sort(), ["BETTER_AUTH_SECRET", "SETUP_TOKEN"]);
  assert.deepEqual(result.ignored, ["UNRELATED"]);
  assert.equal(env.BETTER_AUTH_SECRET, "a".repeat(40));
  assert.equal(env.SETUP_TOKEN, "new-setup-token-value");
  assert.equal(env.UNRELATED, undefined);
  // Names only in the log, never a value.
  assert.ok(logged.every((line) => !/aaaa|new-setup|ignored-value/.test(line)));
  assert.ok(APP_CONFIG_KEYS.includes("CRON_SECRET"));
});

test("without APP_CONFIG_SM_ID nothing is fetched; a bad secret stops start-up", async () => {
  let fetched = false;

  assert.deepEqual(
    await loadRuntimeConfig({
      env: {},
      fetchSecret: async () => {
        fetched = true;
        return "{}";
      },
    }),
    { ignored: [], loaded: [], secretId: null },
  );
  assert.equal(fetched, false);

  await assert.rejects(
    loadRuntimeConfig({
      env: { APP_CONFIG_SM_ID: "id" },
      fetchSecret: async () => JSON.stringify({ SETUP_TOKEN: 7 }),
    }),
    /SETUP_TOKEN must be a non-empty string/,
  );
  await assert.rejects(
    loadRuntimeConfig({
      env: { APP_CONFIG_SM_ID: "id" },
      fetchSecret: async () => "not json",
    }),
    /is not JSON/,
  );
});
