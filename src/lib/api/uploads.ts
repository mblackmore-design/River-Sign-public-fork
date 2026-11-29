import {
  buildPendingUploadPrefix,
  isPendingUploadKey,
} from "../services/storage-keys.ts";

// Where an API upload named by an uploadId would be kept. River Sign takes
// every PDF in the create request itself (there is no 4.5 MB request cap on
// a long-lived server), so POST /api/v1/uploads issues no upload links; an
// uploadId still never names a file outside the caller's pending folder.

export function pendingUploadKeyFor(
  userId: string,
  uploadId: string,
): string | null {
  const key = `${buildPendingUploadPrefix(userId)}${uploadId}.pdf`;

  return isPendingUploadKey(key, userId) ? key : null;
}
