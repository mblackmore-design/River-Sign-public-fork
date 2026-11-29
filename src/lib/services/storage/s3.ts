import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { buildContentDisposition } from "./content-disposition.ts";
import { readEnv, type EnvSource } from "../../utils/env.ts";
import { ServiceConfigurationError } from "../service-config.ts";
import {
  normalizeStorageKey,
  type StorageObjectHead,
  StorageObjectNotFoundError,
  type StorageService,
} from "./types.ts";

// Amazon S3 storage, in a private bucket: nothing in it has a public URL,
// and every read goes through the app, which checks who is asking first
// (or through a short-lived signed link the app hands to a caller it has
// already authorised).
//
// Every write is encrypted with the customer-managed KMS key named by
// S3_KMS_KEY_ID. Credentials come from the default AWS chain only (the ECS
// task role in production); this file never reads an access key.

/** Longest a signed read link may live. Short on purpose. */
export const MAX_READ_URL_SECONDS = 300;
const DEFAULT_READ_URL_SECONDS = 60;

/** The part of the S3 client this driver uses. Replaced by a fake in tests. */
export type S3SendClient = {
  send(command: object): Promise<unknown>;
};

export type PresignRead = (
  client: S3SendClient,
  command: GetObjectCommand,
  options: { expiresIn: number },
) => Promise<string>;

type CreateS3StorageServiceOptions = {
  client?: S3SendClient;
  env?: EnvSource;
  presign?: PresignRead;
};

type S3Error = {
  $metadata?: { httpStatusCode?: number };
  name?: string;
};

let cachedClient: S3Client | null = null;

/** One client per process, so warm requests reuse its connections. */
function getS3Client(env: EnvSource): S3Client {
  cachedClient ??= new S3Client({
    // Unset, the SDK reads AWS_REGION itself, as the ECS task provides it.
    region: readEnv(env, "S3_REGION"),
  });

  return cachedClient;
}

function statusOf(error: unknown): number | undefined {
  return (error as S3Error | null)?.$metadata?.httpStatusCode;
}

function isNotFound(error: unknown): boolean {
  const name = (error as S3Error | null)?.name;

  return name === "NoSuchKey" || name === "NotFound" || statusOf(error) === 404;
}

/** S3's answer to a conditional write that found an object already there. */
function isAlreadyStored(error: unknown): boolean {
  const name = (error as S3Error | null)?.name;

  return (
    name === "PreconditionFailed" ||
    name === "ConditionalRequestConflict" ||
    statusOf(error) === 412 ||
    statusOf(error) === 409
  );
}

type GetObjectOutput = {
  Body?: {
    transformToByteArray(): Promise<Uint8Array>;
    transformToWebStream(): ReadableStream<Uint8Array>;
  };
  ContentLength?: number;
  ContentType?: string;
  ETag?: string;
};

type HeadObjectOutput = {
  ContentLength?: number;
  ContentType?: string;
  ETag?: string;
};

export function createS3StorageService({
  client,
  env = process.env,
  presign = getSignedUrl as unknown as PresignRead,
}: CreateS3StorageServiceOptions = {}): StorageService {
  const bucket = readEnv(env, "S3_BUCKET");
  const kmsKeyId = readEnv(env, "S3_KMS_KEY_ID");

  if (!bucket || !kmsKeyId) {
    throw new ServiceConfigurationError(
      "storage",
      [!bucket && "S3_BUCKET", !kmsKeyId && "S3_KMS_KEY_ID"].filter(
        (name): name is string => Boolean(name),
      ),
    );
  }

  const s3 = client ?? getS3Client(env);

  async function fetchObject(key: string) {
    const normalizedKey = normalizeStorageKey(key);

    try {
      const output = (await s3.send(
        new GetObjectCommand({ Bucket: bucket, Key: normalizedKey }),
      )) as GetObjectOutput;

      if (!output.Body) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }

      return {
        normalizedKey,
        output: output as Required<Pick<GetObjectOutput, "Body">> &
          GetObjectOutput,
      };
    } catch (error) {
      if (isNotFound(error)) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }

      throw error;
    }
  }

  async function headObject(key: string): Promise<StorageObjectHead> {
    const normalizedKey = normalizeStorageKey(key);

    try {
      const metadata = (await s3.send(
        new HeadObjectCommand({ Bucket: bucket, Key: normalizedKey }),
      )) as HeadObjectOutput;

      return {
        bucketName: bucket!,
        contentLength: metadata.ContentLength,
        contentType: metadata.ContentType,
        etag: metadata.ETag,
        exists: true,
        key: normalizedKey,
      };
    } catch (error) {
      if (isNotFound(error)) {
        return { bucketName: bucket!, exists: false, key: normalizedKey };
      }

      throw error;
    }
  }

  return {
    async deleteObject(key) {
      // S3 answers a delete of a missing key with success, as the other
      // drivers do.
      await s3.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: normalizeStorageKey(key),
        }),
      );
    },
    async getObject(key) {
      const { normalizedKey, output } = await fetchObject(key);
      const body = await output.Body.transformToByteArray();

      return {
        body,
        bucketName: bucket!,
        contentLength: body.byteLength,
        contentType: output.ContentType,
        etag: output.ETag,
        key: normalizedKey,
      };
    },
    async getObjectStream(key) {
      const { normalizedKey, output } = await fetchObject(key);

      return {
        bucketName: bucket!,
        contentLength: output.ContentLength,
        contentType: output.ContentType,
        key: normalizedKey,
        stream: output.Body.transformToWebStream(),
      };
    },
    async getObjectUrl(key, options = {}) {
      const expiresIn = Math.min(
        Math.max(
          1,
          Math.floor(options.expiresInSeconds ?? DEFAULT_READ_URL_SECONDS),
        ),
        MAX_READ_URL_SECONDS,
      );

      return presign(
        s3,
        new GetObjectCommand({
          Bucket: bucket,
          Key: normalizeStorageKey(key),
          ...(options.fileName
            ? {
                ResponseContentDisposition: buildContentDisposition(
                  options.fileName,
                  options.dispositionType,
                ),
              }
            : {}),
        }),
        { expiresIn },
      );
    },
    headObject,
    async putObject(input) {
      const normalizedKey = normalizeStorageKey(input.key);

      try {
        await s3.send(
          new PutObjectCommand({
            Body: input.body,
            Bucket: bucket,
            BucketKeyEnabled: true,
            ContentLength: input.body.byteLength,
            ContentType: input.contentType,
            // Keys are complete and deterministic: the same key must always
            // name the same object. A write that must keep what is there is
            // conditional, so S3 itself refuses the second of two writers.
            ...(input.keepExisting ? { IfNoneMatch: "*" } : {}),
            Key: normalizedKey,
            SSEKMSKeyId: kmsKeyId,
            ServerSideEncryption: "aws:kms",
          }),
        );
      } catch (error) {
        // An object that is there is what was asked for; a write that
        // failed for any other reason is still a failure.
        if (
          !input.keepExisting ||
          !isAlreadyStored(error) ||
          !(await headObject(normalizedKey)).exists
        ) {
          throw error;
        }
      }

      return { bucketName: bucket!, key: normalizedKey };
    },
  };
}

/** Forgets the shared client, for tests. */
export function resetS3ClientForTests() {
  cachedClient = null;
}
