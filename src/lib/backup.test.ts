import assert from "node:assert/strict";
import { test } from "node:test";

import { isBackupStoreTheAppStore, readBackupSettings } from "./backup.ts";

const backupEnv = {
  BACKUP_S3_BUCKET: "river-sign-backups",
  BACKUP_S3_KMS_KEY_ID: "alias/river-sign-backups",
};

test("backups are off until a backup bucket and key are set", () => {
  assert.equal(readBackupSettings({}), null);
  assert.equal(
    readBackupSettings({ BACKUP_S3_BUCKET: "river-sign-backups" }),
    null,
  );
  assert.deepEqual(readBackupSettings(backupEnv), {
    bucket: "river-sign-backups",
    keepDays: 30,
    kmsKeyId: "alias/river-sign-backups",
  });

  for (const [value, expected] of [
    ["7", 7],
    ["0", 30],
    ["many", 30],
    ["99999", 30],
  ] as const) {
    assert.equal(
      readBackupSettings({ ...backupEnv, BACKUP_KEEP_DAYS: value })?.keepDays,
      expected,
    );
  }
});

test("a backup bucket that is the app's own is caught", () => {
  const settings = readBackupSettings({
    ...backupEnv,
    BACKUP_S3_BUCKET: "River-Sign-Documents",
  })!;

  assert.equal(
    isBackupStoreTheAppStore(settings, { S3_BUCKET: "river-sign-documents" }),
    true,
  );
  assert.equal(
    isBackupStoreTheAppStore(settings, { S3_BUCKET: "another-bucket" }),
    false,
  );
  assert.equal(isBackupStoreTheAppStore(settings, {}), false);
});
