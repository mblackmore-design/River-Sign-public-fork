import { Readable } from "node:stream";

import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";

import type { BackupStore } from "./backup.ts";

// The backup store on AWS: a private S3 bucket (the app's own, as the copy
// source, or a second bucket for the backups themselves). Every write is
// KMS-encrypted with the key given. Credentials come from the default AWS
// chain only (the task role). Uploads go through @aws-sdk/lib-storage so a
// database export of unknown length streams in parts instead of being held
// in memory.

/** S3 deletes at most this many keys in one request. */
const DELETE_BATCH = 1000;

/** The part of the S3 client this store uses. Replaced by a fake in tests. */
export type BackupS3Client = Pick<S3Client, "send">;

export type UploadBody =
  Buffer | Readable | ReadableStream<Uint8Array> | string;

type UploadObject = (input: {
  body: UploadBody;
  bucket: string;
  client: BackupS3Client;
  contentType: string;
  key: string;
  kmsKeyId: string;
}) => Promise<void>;

const uploadWithLibStorage: UploadObject = async ({
  body,
  bucket,
  client,
  contentType,
  key,
  kmsKeyId,
}) => {
  await new Upload({
    client: client as S3Client,
    params: {
      Body: body,
      Bucket: bucket,
      BucketKeyEnabled: true,
      ContentType: contentType,
      Key: key,
      SSEKMSKeyId: kmsKeyId,
      ServerSideEncryption: "aws:kms",
    },
  }).done();
};

let cachedClient: S3Client | null = null;

function getClient(): S3Client {
  cachedClient ??= new S3Client({});

  return cachedClient;
}

type S3ListOutput = {
  Contents?: Array<{ Key?: string; LastModified?: Date; Size?: number }>;
  IsTruncated?: boolean;
  NextContinuationToken?: string;
};

type S3GetOutput = {
  Body?: { transformToWebStream(): ReadableStream<Uint8Array> };
  ContentType?: string;
};

function isNotFound(error: unknown): boolean {
  const failure = error as {
    $metadata?: { httpStatusCode?: number };
    name?: string;
  } | null;

  return (
    failure?.name === "NoSuchKey" || failure?.$metadata?.httpStatusCode === 404
  );
}

export function createS3BackupStore({
  bucket,
  client = getClient(),
  kmsKeyId,
  upload = uploadWithLibStorage,
}: {
  bucket: string;
  client?: BackupS3Client;
  kmsKeyId: string;
  upload?: UploadObject;
}): BackupStore {
  return {
    async delete(pathnames) {
      for (let index = 0; index < pathnames.length; index += DELETE_BATCH) {
        const output = (await client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: {
              Objects: pathnames
                .slice(index, index + DELETE_BATCH)
                .map((Key) => ({ Key })),
              Quiet: true,
            },
          }),
        )) as { Errors?: Array<{ Code?: string; Key?: string }> };

        if (output.Errors?.length) {
          throw new Error(
            `S3 could not delete ${String(output.Errors.length)} backup objects (${output.Errors[0]?.Code ?? "unknown"}).`,
          );
        }
      }
    },
    async get(pathname) {
      try {
        const output = (await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: pathname }),
        )) as S3GetOutput;

        if (!output.Body) {
          return null;
        }

        return {
          contentType: output.ContentType ?? "application/octet-stream",
          stream: output.Body.transformToWebStream(),
        };
      } catch (error) {
        if (isNotFound(error)) {
          return null;
        }

        throw error;
      }
    },
    async list({ cursor, prefix }) {
      const output = (await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          ContinuationToken: cursor,
          MaxKeys: 1000,
          Prefix: prefix,
        }),
      )) as S3ListOutput;

      return {
        blobs: (output.Contents ?? [])
          .filter((item): item is { Key: string } & typeof item =>
            Boolean(item.Key),
          )
          .map((item) => ({
            pathname: item.Key,
            size: item.Size ?? 0,
            uploadedAt: item.LastModified ?? new Date(0),
          })),
        cursor: output.NextContinuationToken,
        hasMore: output.IsTruncated === true,
      };
    },
    async put(pathname, body, { contentType }) {
      await upload({
        body,
        bucket,
        client,
        contentType,
        key: pathname,
        kmsKeyId,
      });
    },
  };
}
