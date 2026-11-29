import { NextResponse } from "next/server";

import {
  isBackupStoreTheAppStore,
  readBackupSettings,
  runBackup,
} from "@/lib/backup";
import { createS3BackupStore } from "@/lib/backup-s3";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { identifyRetentionCaller } from "@/lib/retention-job";
import { logRouteError, logSecurityEvent } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { resolveStorageDriver } from "@/lib/services/storage/driver";

// The daily backup to a second S3 bucket (src/lib/backup.ts), run by the
// scheduler (EventBridge: this route with the job secret, or
// scripts/run-job.ts backup). It does nothing until BACKUP_S3_BUCKET is set.
//
// Callers are trusted the same way as the daily cleanup's: with a job secret
// set, only a caller that presents it gets in. Without one, a deployed
// production site refuses everyone; elsewhere a run happens at most once in
// 20 hours whoever asks.

export const maxDuration = 300;

const ANONYMOUS_RUN_INTERVAL_MS = 20 * 60 * 60 * 1000;
/** Leaves time to write the summary before the function is stopped. */
const COPY_BUDGET_MS = 240_000;

async function handle(request: Request) {
  const startedAt = Date.now();
  const caller = identifyRetentionCaller(request.headers.get("authorization"));

  if (caller === "denied") {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const settings = readBackupSettings();

  if (!settings || resolveStorageDriver() !== "s3") {
    return caller === "authorized"
      ? NextResponse.json({ status: "not_configured" })
      : new NextResponse(null, { status: 204 });
  }

  if (isBackupStoreTheAppStore(settings)) {
    logSecurityEvent("error", {
      category: "backup_misconfigured",
      message:
        "BACKUP_S3_BUCKET is the app's own bucket. Make a second bucket for backups and name it.",
      path: getRequestPathname(request),
    });

    return NextResponse.json(
      { error: "The backup store is the app's own store." },
      { status: 500 },
    );
  }

  if (caller === "anonymous") {
    const ration = await consumeRateLimit({
      key: "job:backup",
      limit: 1,
      windowMs: ANONYMOUS_RUN_INTERVAL_MS,
    });

    if (!ration.allowed) {
      return new NextResponse(null, { status: 204 });
    }
  }

  try {
    const summary = await runBackup({
      deadline: startedAt + COPY_BUDGET_MS,
      keepDays: settings.keepDays,
      source: createS3BackupStore({
        bucket: process.env.S3_BUCKET!.trim(),
        kmsKeyId: process.env.S3_KMS_KEY_ID?.trim() ?? "",
      }),
      target: createS3BackupStore({
        bucket: settings.bucket,
        kmsKeyId: settings.kmsKeyId,
      }),
    });
    const failed = summary.fileFailures.length > 0;

    logSecurityEvent(failed ? "error" : "info", {
      category: "backup_finished",
      message: failed
        ? `The backup finished, but ${String(summary.fileFailures.length)} files could not be copied.`
        : "The backup finished.",
      metadata: { ...summary, fileFailures: summary.fileFailures.slice(0, 20) },
    });

    if (caller === "authorized") {
      return NextResponse.json(summary, { status: failed ? 500 : 200 });
    }

    return new NextResponse(null, { status: failed ? 500 : 204 });
  } catch (error) {
    logRouteError(error, {
      category: "backup_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "The backup failed.",
      path: getRequestPathname(request),
    });

    return new NextResponse(null, { status: 500 });
  }
}

export function GET(request: Request) {
  return handle(request);
}

export function POST(request: Request) {
  return handle(request);
}
