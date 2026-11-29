import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

import { ServiceConfigurationError } from "../service-config.ts";
import { resolveStorageDriver, supportsDirectUploads } from "./driver.ts";
import { createLocalStorageService } from "./local.ts";
import {
  createS3StorageService,
  MAX_READ_URL_SECONDS,
  type PresignRead,
  type S3SendClient,
} from "./s3.ts";
import { StorageObjectNotFoundError } from "./types.ts";

type StoredObject = { body: Uint8Array; contentType: string };

function s3Error(name: string, status: number) {
  return Object.assign(new Error(name), {
    $metadata: { httpStatusCode: status },
    name,
  });
}

// An in-memory stand-in for the S3 client that records every command and
// answers the way S3 does: 404 NoSuchKey / NotFound, and 412 for a
// conditional write over an object that is there.
function createFakeS3Client() {
  const objects = new Map<string, StoredObject>();
  const commands: object[] = [];
  const client: S3SendClient = {
    async send(command) {
      commands.push(command);

      if (command instanceof PutObjectCommand) {
        const input = command.input;

        if (input.IfNoneMatch === "*" && objects.has(input.Key!)) {
          throw s3Error("PreconditionFailed", 412);
        }

        objects.set(input.Key!, {
          body: new Uint8Array(input.Body as Uint8Array),
          contentType: input.ContentType!,
        });

        return { ETag: '"etag"' };
      }

      if (command instanceof GetObjectCommand) {
        const stored = objects.get(command.input.Key!);

        if (!stored) {
          throw s3Error("NoSuchKey", 404);
        }

        return {
          Body: {
            transformToByteArray: async () => new Uint8Array(stored.body),
            transformToWebStream: () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(stored.body);
                  controller.close();
                },
              }),
          },
          ContentLength: stored.body.byteLength,
          ContentType: stored.contentType,
          ETag: '"etag"',
        };
      }

      if (command instanceof HeadObjectCommand) {
        const stored = objects.get(command.input.Key!);

        if (!stored) {
          throw s3Error("NotFound", 404);
        }

        return {
          ContentLength: stored.body.byteLength,
          ContentType: stored.contentType,
          ETag: '"etag"',
        };
      }

      if (command instanceof DeleteObjectCommand) {
        objects.delete(command.input.Key!);
        return {};
      }

      throw new Error("Unexpected command.");
    },
  };

  return { client, commands, objects };
}

const connectedEnv = {
  S3_BUCKET: "river-sign-documents",
  S3_KMS_KEY_ID: "arn:aws:kms:us-east-1:000000000000:key/test",
};
const KEY = "users/u1/envelopes/e1/original.pdf";

test("objects are written private, KMS-encrypted, and replace what was there", async () => {
  const { client, commands, objects } = createFakeS3Client();
  const storage = createS3StorageService({ client, env: connectedEnv });
  // A view into a larger buffer: only the viewed bytes may be stored.
  const body = new Uint8Array([9, 9, 1, 2, 3, 9]).subarray(2, 5);

  const reference = await storage.putObject({
    body,
    contentType: "application/pdf",
    key: `/${KEY}`,
  });

  assert.deepEqual(reference, { bucketName: "river-sign-documents", key: KEY });

  const put = commands[0] as PutObjectCommand;

  assert.ok(put instanceof PutObjectCommand);
  assert.equal(put.input.Bucket, "river-sign-documents");
  assert.equal(put.input.Key, KEY);
  assert.equal(put.input.ServerSideEncryption, "aws:kms");
  assert.equal(put.input.SSEKMSKeyId, connectedEnv.S3_KMS_KEY_ID);
  assert.equal(put.input.ContentLength, 3);
  assert.equal(put.input.IfNoneMatch, undefined);
  assert.equal(put.input.ACL, undefined, "never a public or canned ACL");
  assert.deepEqual([...(objects.get(KEY)?.body ?? [])], [1, 2, 3]);
});

test("an object that is to be kept is not written over", async () => {
  const { client, commands, objects } = createFakeS3Client();
  const storage = createS3StorageService({ client, env: connectedEnv });

  await storage.putObject({
    body: new Uint8Array([1, 2, 3]),
    contentType: "image/jpeg",
    keepExisting: true,
    key: KEY,
  });

  // The first write is conditional too: it is S3 that decides, so of two
  // writers at once only one can be kept.
  assert.equal((commands[0] as PutObjectCommand).input.IfNoneMatch, "*");

  const reference = await storage.putObject({
    body: new Uint8Array([4, 5, 6]),
    contentType: "image/jpeg",
    keepExisting: true,
    key: KEY,
  });

  assert.equal(reference.key, KEY);
  assert.deepEqual([...(objects.get(KEY)?.body ?? [])], [1, 2, 3]);

  // Without it, a write still replaces what is there.
  await storage.putObject({
    body: new Uint8Array([7, 8, 9]),
    contentType: "image/jpeg",
    key: KEY,
  });

  assert.deepEqual([...(objects.get(KEY)?.body ?? [])], [7, 8, 9]);
});

test("a write that fails with nothing stored is still a failure", async () => {
  const { client } = createFakeS3Client();
  const failing: S3SendClient = {
    async send(command) {
      if (command instanceof PutObjectCommand) {
        throw s3Error("AccessDenied", 403);
      }

      return client.send(command);
    },
  };
  const storage = createS3StorageService({
    client: failing,
    env: connectedEnv,
  });

  await assert.rejects(
    storage.putObject({
      body: new Uint8Array([1, 2, 3]),
      contentType: "image/jpeg",
      keepExisting: true,
      key: KEY,
    }),
    /AccessDenied/,
  );
});

test("objects are read back whole or as a stream", async () => {
  const { client } = createFakeS3Client();
  const storage = createS3StorageService({ client, env: connectedEnv });

  await storage.putObject({
    body: new Uint8Array([1, 2, 3, 4]),
    contentType: "application/pdf",
    key: KEY,
  });

  const object = await storage.getObject(KEY);

  assert.deepEqual([...object.body], [1, 2, 3, 4]);
  assert.equal(object.contentLength, 4);
  assert.equal(object.contentType, "application/pdf");

  const streamed = await storage.getObjectStream(KEY);

  assert.equal(streamed.contentLength, 4);
  assert.equal(streamed.contentType, "application/pdf");
  assert.deepEqual(
    [...new Uint8Array(await new Response(streamed.stream).arrayBuffer())],
    [1, 2, 3, 4],
  );
});

test("a missing object is reported the way the rest of the app expects", async () => {
  const { client } = createFakeS3Client();
  const storage = createS3StorageService({ client, env: connectedEnv });

  await assert.rejects(storage.getObject(KEY), StorageObjectNotFoundError);
  await assert.rejects(
    storage.getObjectStream(KEY),
    StorageObjectNotFoundError,
  );
  assert.deepEqual(await storage.headObject(KEY), {
    bucketName: "river-sign-documents",
    exists: false,
    key: KEY,
  });
});

test("head and delete work on stored objects", async () => {
  const { client, objects } = createFakeS3Client();
  const storage = createS3StorageService({ client, env: connectedEnv });

  await storage.putObject({
    body: new Uint8Array(7),
    contentType: "image/png",
    key: KEY,
  });

  const head = await storage.headObject(KEY);

  assert.equal(head.exists, true);
  assert.equal(head.contentLength, 7);
  assert.equal(head.contentType, "image/png");

  await storage.deleteObject(KEY);

  assert.equal(objects.size, 0);
});

test("signed read links are short-lived and name the file", async () => {
  const { client } = createFakeS3Client();
  const presigned: Array<{ command: GetObjectCommand; expiresIn: number }> = [];
  const presign: PresignRead = async (_client, command, { expiresIn }) => {
    presigned.push({ command, expiresIn });
    return "https://signed.example/read";
  };
  const storage = createS3StorageService({
    client,
    env: connectedEnv,
    presign,
  });

  assert.equal(
    await storage.getObjectUrl!(KEY, {
      expiresInSeconds: 3600,
      fileName: "Signed lease.pdf",
    }),
    "https://signed.example/read",
  );
  await storage.getObjectUrl!(KEY);

  assert.equal(presigned[0]?.expiresIn, MAX_READ_URL_SECONDS);
  assert.equal(presigned[0]?.command.input.Key, KEY);
  assert.match(
    presigned[0]?.command.input.ResponseContentDisposition ?? "",
    /^attachment; filename="Signed lease\.pdf"/,
  );
  assert.ok((presigned[1]?.expiresIn ?? 0) <= 60);
  await assert.rejects(storage.getObjectUrl!("users/../x.pdf"));
});

test("keys that could escape their folder are refused", async () => {
  const { client } = createFakeS3Client();
  const storage = createS3StorageService({ client, env: connectedEnv });

  await assert.rejects(storage.getObject("users/../secrets.pdf"));
  await assert.rejects(storage.deleteObject(""));
});

test("without a bucket and key the driver says what is missing", () => {
  assert.throws(
    () => createS3StorageService({ env: {} }),
    (error: unknown) =>
      error instanceof ServiceConfigurationError &&
      /S3_BUCKET, S3_KMS_KEY_ID/.test(error.message),
  );
  assert.throws(
    () => createS3StorageService({ env: { S3_BUCKET: "b" } }),
    /S3_KMS_KEY_ID/,
  );
});

test("the storage driver is chosen from what is configured", () => {
  assert.equal(resolveStorageDriver({}), "local");
  assert.equal(resolveStorageDriver(connectedEnv), "s3");
  assert.equal(
    resolveStorageDriver({ ...connectedEnv, STORAGE_DRIVER: "local" }),
    "local",
  );
  assert.equal(resolveStorageDriver({ STORAGE_DRIVER: " S3 " }), "s3");
  assert.throws(() => resolveStorageDriver({ STORAGE_DRIVER: "blob" }), /blob/);

  // Every PDF comes through the app on this install.
  assert.equal(supportsDirectUploads(connectedEnv), false);
  assert.equal(supportsDirectUploads({}), false);
});

test("the local store keeps the first object too, and keeps it whole", async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), "signudoc-storage-"));

  try {
    const storage = createLocalStorageService({ rootDir });
    const bodies = Array.from({ length: 12 }, (_, index) =>
      new Uint8Array(4096).fill(index + 1),
    );

    // Twelve writers at once, each with its own bytes.
    await Promise.all(
      bodies.map((body) =>
        storage.putObject({
          body,
          contentType: "image/jpeg",
          keepExisting: true,
          key: KEY,
        }),
      ),
    );

    const kept = (await storage.getObject(KEY)).body;

    // One of them was kept, all of it.
    assert.equal(kept.byteLength, 4096);
    assert.ok(kept.every((byte) => byte === kept[0]));

    await storage.putObject({
      body: new Uint8Array(4096).fill(99),
      contentType: "image/jpeg",
      keepExisting: true,
      key: KEY,
    });

    assert.deepEqual(
      [...(await storage.getObject(KEY)).body],
      [...kept],
      "a later writer does not replace it",
    );
    assert.equal((await storage.getObject(KEY)).contentType, "image/jpeg");

    // No temporary files are left beside it.
    const leftovers = (
      await readdir(path.dirname(path.join(rootDir, KEY)))
    ).filter((name) => name.endsWith(".tmp"));

    assert.deepEqual(leftovers, []);
  } finally {
    await rm(rootDir, { force: true, recursive: true });
  }
});

test("an empty STORAGE_LOCAL_DIR keeps files in the default folder", async (t) => {
  const workDir = await mkdtemp(path.join(tmpdir(), "signudoc-storage-"));
  const previousDir = process.cwd();

  t.mock.method(console, "warn", () => {});
  process.chdir(workDir);

  try {
    const storage = createLocalStorageService({
      env: { STORAGE_LOCAL_DIR: " " },
    });

    await storage.putObject({
      body: new Uint8Array([1, 2, 3]),
      contentType: "application/pdf",
      key: KEY,
    });

    // Not in the working directory itself.
    assert.deepEqual(await readdir(workDir), [".data"]);
    assert.deepEqual([...(await storage.getObject(KEY)).body], [1, 2, 3]);
  } finally {
    process.chdir(previousDir);
    await rm(workDir, { force: true, recursive: true });
  }
});
