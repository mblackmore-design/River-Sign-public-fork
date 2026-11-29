// Runs one scheduled job and exits: the entrypoint an EventBridge schedule
// starts as an ECS task (same image, command override), so no job needs an
// HTTP route open to the scheduler.
//
//   node scripts/run-job.ts retention   cleanup, deletions, reminders, expiry
//   node scripts/run-job.ts webhooks    send webhook deliveries that are due
//   node scripts/run-job.ts backup      the daily copy to BACKUP_S3_BUCKET
//
// The task is trusted as the job's own caller (the role that may start the
// task is the gate), so the run is "authorized" and prints its summary as
// one JSON line. Exit code 1 when the job failed, 2 for a wrong argument.

import { pathToFileURL } from "node:url";

import { createS3BackupStore } from "../src/lib/backup-s3.ts";
import {
  isBackupStoreTheAppStore,
  readBackupSettings,
  runBackup,
} from "../src/lib/backup.ts";
import { getDb } from "../src/lib/db/connection.ts";
import {
  retentionJobFailed,
  runRetentionJob,
} from "../src/lib/retention-job.ts";
import { loadRuntimeConfig } from "../src/lib/runtime-config.ts";
import { readEnv } from "../src/lib/utils/env.ts";
import { drainWebhookDeliveries } from "../src/lib/webhooks/deliver.ts";

export const JOBS = ["retention", "webhooks", "backup"] as const;

export type JobName = (typeof JOBS)[number];

export type JobResult = { failed: boolean; summary: unknown };

/** Runs one job. Exported for tests, which pass their own job table. */
export async function runJob(
  name: JobName,
  jobs: Record<JobName, () => Promise<JobResult>> = DEFAULT_JOBS,
): Promise<JobResult> {
  return jobs[name]();
}

const DEFAULT_JOBS: Record<JobName, () => Promise<JobResult>> = {
  async backup() {
    const settings = readBackupSettings();
    const appBucket = readEnv(process.env, "S3_BUCKET");

    if (!settings || !appBucket) {
      return { failed: false, summary: { status: "not_configured" } };
    }

    if (isBackupStoreTheAppStore(settings)) {
      return {
        failed: true,
        summary: { error: "BACKUP_S3_BUCKET is the app's own bucket." },
      };
    }

    const summary = await runBackup({
      // A task is not cut off like a function, so it may take an hour.
      deadline: Date.now() + 60 * 60 * 1000,
      keepDays: settings.keepDays,
      source: createS3BackupStore({
        bucket: appBucket,
        kmsKeyId: readEnv(process.env, "S3_KMS_KEY_ID") ?? "",
      }),
      target: createS3BackupStore({
        bucket: settings.bucket,
        kmsKeyId: settings.kmsKeyId,
      }),
    });

    return { failed: summary.fileFailures.length > 0, summary };
  },
  async retention() {
    const outcome = await runRetentionJob({ caller: "authorized" });

    return {
      failed: outcome.status === "ran" && retentionJobFailed(outcome),
      summary: outcome,
    };
  },
  async webhooks() {
    const summary = await drainWebhookDeliveries({ maxBatches: 40 });

    return { failed: false, summary };
  },
};

function isJobName(value: string | undefined): value is JobName {
  return (JOBS as readonly string[]).includes(value ?? "");
}

async function main() {
  const name = process.argv[2];

  if (!isJobName(name)) {
    console.error(`Usage: node scripts/run-job.ts <${JOBS.join("|")}>`);
    process.exitCode = 2;
    return;
  }

  await loadRuntimeConfig();

  try {
    const result = await runJob(name);

    console.log(JSON.stringify({ job: name, ...result }));
    process.exitCode = result.failed ? 1 : 0;
  } catch (error) {
    console.error(`[job:${name}] failed:`, error);
    process.exitCode = 1;
  } finally {
    try {
      await getDb().end();
    } catch {
      // No database was configured, or the pool is already closed.
    }
  }
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
