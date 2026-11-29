import { type EnvSource } from "../utils/env.ts";
import { resolveStorageDriver } from "./storage/driver.ts";
import { createLocalStorageService } from "./storage/local.ts";
import { createS3StorageService } from "./storage/s3.ts";
import { type StorageService } from "./storage/types.ts";

export {
  StorageObjectNotFoundError,
  type StorageObject,
  type StorageObjectHead,
  type StorageObjectRef,
  type StorageObjectStream,
  type StorageService,
} from "./storage/types.ts";

export { buildContentDisposition } from "./storage/content-disposition.ts";

export {
  hasS3Bucket,
  resolveStorageDriver,
  supportsDirectUploads,
  type StorageDriver,
} from "./storage/driver.ts";

type CreateStorageServiceOptions = {
  env?: EnvSource;
};

export function createStorageService({
  env = process.env,
}: CreateStorageServiceOptions = {}): StorageService {
  switch (resolveStorageDriver(env)) {
    case "s3":
      return createS3StorageService({ env });
    case "local":
      return createLocalStorageService({ env });
  }
}
