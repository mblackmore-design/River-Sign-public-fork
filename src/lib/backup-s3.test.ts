import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";

import { createS3BackupStore, type BackupS3Client } from "./backup-s3.ts";

function fakeClient(answers: Map<string, unknown>) {
  const commands: object[] = [];
  const client = {
    async send(command: object) {
      commands.push(command);

      const answer = answers.get(command.constructor.name);

      if (answer instanceof Error) {
        throw answer;
      }

      return answer ?? {};
    },
  } as unknown as BackupS3Client;

  return { client, commands };
}

test("listing pages through the bucket under a prefix", async () => {
  const uploadedAt = new Date("2026-11-20T08:00:00Z");
  const { client, commands } = fakeClient(
    new Map([
      [
        "ListObjectsV2Command",
        {
          Contents: [
            {
              Key: "database/2026-11-20.ndjson.gz",
              LastModified: uploadedAt,
              Size: 2048,
            },
            { Size: 1 },
          ],
          IsTruncated: true,
          NextContinuationToken: "next",
        },
      ],
    ]),
  );
  const store = createS3BackupStore({
    bucket: "backups",
    client,
    kmsKeyId: "k",
  });

  const page = await store.list({ cursor: "start", prefix: "database/" });
  const command = commands[0] as ListObjectsV2Command;

  assert.equal(command.input.Bucket, "backups");
  assert.equal(command.input.Prefix, "database/");
  assert.equal(command.input.ContinuationToken, "start");
  assert.deepEqual(page, {
    blobs: [
      { pathname: "database/2026-11-20.ndjson.gz", size: 2048, uploadedAt },
    ],
    cursor: "next",
    hasMore: true,
  });
});

test("a missing object reads as null, and other failures are failures", async () => {
  const missing = fakeClient(
    new Map([
      [
        "GetObjectCommand",
        Object.assign(new Error("gone"), {
          $metadata: { httpStatusCode: 404 },
          name: "NoSuchKey",
        }),
      ],
    ]),
  );

  assert.equal(
    await createS3BackupStore({
      bucket: "b",
      client: missing.client,
      kmsKeyId: "k",
    }).get("x"),
    null,
  );
  assert.ok(missing.commands[0] instanceof GetObjectCommand);

  const denied = fakeClient(
    new Map([
      [
        "GetObjectCommand",
        Object.assign(new Error("no"), { name: "AccessDenied" }),
      ],
    ]),
  );

  await assert.rejects(
    createS3BackupStore({
      bucket: "b",
      client: denied.client,
      kmsKeyId: "k",
    }).get("x"),
    /no/,
  );
});

test("deletes go in batches of 1,000 and a partial failure is reported", async () => {
  const { client, commands } = fakeClient(new Map());
  const store = createS3BackupStore({ bucket: "b", client, kmsKeyId: "k" });
  const keys = Array.from(
    { length: 1500 },
    (_, index) => `files/${String(index)}`,
  );

  await store.delete(keys);

  assert.equal(commands.length, 2);
  assert.equal(
    (commands[0] as DeleteObjectsCommand).input.Delete?.Objects?.length,
    1000,
  );
  assert.equal(
    (commands[1] as DeleteObjectsCommand).input.Delete?.Objects?.length,
    500,
  );

  const failing = fakeClient(
    new Map([
      [
        "DeleteObjectsCommand",
        { Errors: [{ Code: "AccessDenied", Key: "files/1" }] },
      ],
    ]),
  );

  await assert.rejects(
    createS3BackupStore({
      bucket: "b",
      client: failing.client,
      kmsKeyId: "k",
    }).delete(["files/1"]),
    /could not delete 1 backup objects \(AccessDenied\)/,
  );
  await store.delete([]);
  assert.equal(commands.length, 2, "nothing to delete sends nothing");
});

test("writes are KMS-encrypted uploads to the named bucket", async () => {
  const { client } = fakeClient(new Map());
  const uploads: Array<Record<string, unknown>> = [];
  const store = createS3BackupStore({
    bucket: "backups",
    client,
    kmsKeyId: "alias/backups",
    upload: async (input) => {
      uploads.push({ ...input, client: undefined });
    },
  });

  await store.put("manifest.json", "{}", { contentType: "application/json" });

  assert.deepEqual(uploads, [
    {
      body: "{}",
      bucket: "backups",
      client: undefined,
      contentType: "application/json",
      key: "manifest.json",
      kmsKeyId: "alias/backups",
    },
  ]);
});
