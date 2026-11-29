# River Sign on AWS

What the AWS stack must give the app: every environment variable, every
secret, every permission, and the scheduled jobs. Variable names only; no
account ids, ARNs or values belong in this file (the repository is public).

`.env.example` is upstream's local-development template and is not the
deployment contract; this file is.

## How the app runs

- **One container image** (Next.js server, `npm start`) on ECS Fargate in
  private subnets, behind the load balancer and the edge (CloudFront + AWS
  WAF). `NODE_ENV=production`.
- **Credentials**: the ECS task role only. No access key is read anywhere;
  every AWS client uses the SDK's default credential chain.
- **Secrets** live in Secrets Manager. The task definition holds secret
  **ids**, never values. The app reads them itself at start-up
  (`src/instrumentation.ts` -> `src/lib/runtime-config.ts`), when it seals
  (`src/lib/services/seal-identity.ts`) and when it opens a database
  connection (`db/aws-database.mjs`).
- **Migrations** run as a one-off ECS task from the same image before a new
  version takes traffic: `node db/migrate.mjs`.
- **Scheduled jobs** run as ECS tasks started by EventBridge Scheduler, same
  image, command override (see "Scheduled jobs"). The image must therefore
  ship `scripts/`, `src/`, `db/` and `node_modules`, not only the Next.js
  output.

## Environment variables (task definition, not secret)

| Variable                     | Required       | What it is                                                                                                                                                                                            |
| ---------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                   | yes            | `production`. Turns on the fail-closed rules below.                                                                                                                                                   |
| `APP_URL`                    | yes            | `https://sign.prometheuslabscom.com` (signing links, auth callbacks).                                                                                                                                 |
| `BETTER_AUTH_URL`            | no             | Only if auth is served on another origin; defaults to `APP_URL`.                                                                                                                                      |
| `DATABASE_URL`               | yes            | `postgres://<user>@<rds-endpoint>:5432/<db>?sslmode=verify-full`. **No password.**                                                                                                                    |
| `DATABASE_CREDENTIALS_SM_ID` | yes            | Secrets Manager id of the RDS-managed credentials secret (JSON with `username`, `password`).                                                                                                          |
| `NODE_EXTRA_CA_CERTS`        | yes            | Path in the image to the RDS CA bundle (`global-bundle.pem`), so `verify-full` can check RDS's certificate.                                                                                           |
| `S3_BUCKET`                  | yes            | The private documents bucket. Selects the S3 storage driver.                                                                                                                                          |
| `S3_KMS_KEY_ID`              | yes            | The customer-managed KMS key every object is written with (SSE-KMS, bucket key on).                                                                                                                   |
| `S3_REGION`                  | no             | Only if the bucket is outside `AWS_REGION`.                                                                                                                                                           |
| `SES_FROM_EMAIL`             | yes            | The From address, on a domain verified in SES (e.g. `notifications@sign.prometheuslabscom.com`). Selects the SES email driver.                                                                        |
| `SES_CONFIGURATION_SET`      | no             | An SES configuration set for bounce / complaint events.                                                                                                                                               |
| `SES_REGION`                 | no             | Only if SES is used outside `AWS_REGION`.                                                                                                                                                             |
| `SUPPORT_EMAIL`              | yes            | Reply-to and the contact signers are told to write to.                                                                                                                                                |
| `SEAL_IDENTITY_SM_ID`        | yes            | Secrets Manager id of the seal key + certificate. Without it, sealing fails in production.                                                                                                            |
| `SEAL_TIMESTAMP_URL`         | recommended    | An RFC 3161 time-stamp service (PAdES B-T / B-LTA). Owner call: which one.                                                                                                                            |
| `APP_CONFIG_SM_ID`           | yes            | Secrets Manager id of the app's own secrets (next section).                                                                                                                                           |
| `TRUSTED_PROXY_HOPS`         | yes            | Public proxies of our own in front of the app: `1` behind CloudFront. The audit trail records the signer's address, not the edge's.                                                                   |
| `CLIENT_IP_HEADER`           | recommended    | `cloudfront-viewer-address` when CloudFront is set to forward it; read before `X-Forwarded-For`. The load balancer must only accept CloudFront (managed prefix list), or this header could be forged. |
| `BACKUP_S3_BUCKET`           | no             | A second bucket (ideally another account) for the daily backup. Unset = no app-level backup; RDS PITR and S3 versioning still apply.                                                                  |
| `BACKUP_S3_KMS_KEY_ID`       | with the above | The KMS key for the backup bucket.                                                                                                                                                                    |
| `BACKUP_KEEP_DAYS`           | no             | Days of backups kept (default 30).                                                                                                                                                                    |
| `PASSWORD_SIGN_IN` etc.      | no             | Upstream auth options, unchanged; see `docs/self-hosting.md`.                                                                                                                                         |

Not used on AWS (upstream's, left unset): `STORAGE_DRIVER` (inferred),
`EMAIL_DRIVER` (inferred), `RESEND_*`, `BLOB_*`, `SEAL_P12_*` (refused in
production), `VERCEL*`.

## Secrets (Secrets Manager)

| Secret                                         | Shape                                                                                                                                                                                                                                                               | Read by                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| RDS credentials (`DATABASE_CREDENTIALS_SM_ID`) | RDS-managed JSON: `username`, `password` (+ host fields, ignored). Rotation is fine: the password is re-read at most a minute after it changes.                                                                                                                     | `db/aws-database.mjs` (app + migrations + restore)    |
| App config (`APP_CONFIG_SM_ID`)                | JSON object. Allowed names: `BETTER_AUTH_SECRET` (>= 32 chars, required), `CRON_SECRET` (job secret for the HTTP job routes), `RETENTION_JOB_SECRET` (older name, optional), `SETUP_TOKEN` (required: first-run setup refuses without it). Other names are ignored. | `src/lib/runtime-config.ts`, once at start-up         |
| Seal identity (`SEAL_IDENTITY_SM_ID`)          | JSON: `private_key_pem` + `certificate_chain_pem` (seal certificate first; a PEM string or an array), or `p12_base64` + `p12_password`. The key must match the certificate.                                                                                         | `src/lib/services/seal-identity.ts`, once per process |

`BETTER_AUTH_SECRET` also keys the email-code HMAC and the encryption of
webhook signing secrets and signing-provider credentials in the database
(`secretKeyFor`). Rotating it signs everyone out and makes stored webhook
secrets unreadable: rotate deliberately, not on a schedule.

## Task role permissions (least privilege)

- `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on `<documents-bucket>/*`;
  `s3:ListBucket` on the bucket only if the backup job runs in this task.
- `kms:GenerateDataKey`, `kms:Decrypt` on the documents key (and the backup
  key for the backup job), conditioned on `kms:ViaService = s3.<region>.amazonaws.com`.
- `ses:SendEmail` on the sending identity (and the configuration set);
  `ses:GetEmailIdentity` on the identity (the Settings email status).
- `secretsmanager:GetSecretValue` on exactly the three secrets above (plus
  `kms:Decrypt` on their key if it is customer-managed).
- Backup job only: `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`,
  `s3:DeleteObject` on the backup bucket.

## Scheduled jobs (EventBridge Scheduler -> ECS RunTask)

Command override `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/run-job.ts <job>`
(or `npm run job -- <job>`). Exit 0 = done, 1 = the job failed, 2 = wrong
argument; one JSON summary line on stdout.

| Job         | Suggested schedule | What it does                                                                                                                                                                                    |
| ----------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retention` | hourly             | Cleanup, scheduled deletions, automatic reminders, deadline expiry notices. Upstream runs it daily; hourly makes reminders and expiry timely. Holds its own lock, so overlapping runs are safe. |
| `webhooks`  | every 5 minutes    | Sends webhook deliveries that are due a retry (first tries go out at once from the request that queued them).                                                                                   |
| `backup`    | daily              | Database export + changed files to `BACKUP_S3_BUCKET`. Does nothing when unset.                                                                                                                 |

The HTTP routes `/api/internal/{retention,webhooks,backup}` still exist for
an EventBridge API destination, but on a deployed production site they
refuse any caller without `Authorization: Bearer <CRON_SECRET>`. Prefer the
ECS task: it needs no route open to the scheduler.

## What the edge must allow

- Request bodies up to 21 MB on `POST /api/envelopes` and `POST /api/v1/envelopes`
  (PDF uploads go through the app; there are no direct-to-storage uploads).
  River's WAF body-size rule needs an exception for these two paths.
- `POST /api/v1/uploads` answers 404 on this install: send the PDF in the
  create request.

## Outbound calls (egress)

| Call                                        | When                                    | Switch                                                  |
| ------------------------------------------- | --------------------------------------- | ------------------------------------------------------- |
| S3, SES, Secrets Manager, KMS               | always                                  | VPC endpoints recommended                               |
| Have I Been Pwned (k-anonymity range API)   | password sign-up / change               | upstream setting; only a 5-character hash prefix leaves |
| GitHub release check                        | Settings, Check for updates (on demand) | not called unless an administrator asks                 |
| RFC 3161 time-stamp service                 | each seal                               | `SEAL_TIMESTAMP_URL`                                    |
| OCSP / CRL of the seal certificate's issuer | each seal, CA-issued certificates only  | none (self-signed: no calls)                            |
| Webhook endpoints                           | envelope events                         | Settings, Webhooks (River's own endpoint only)          |
| eIDEasy (qualified signatures)              | only if configured                      | off unless configured                                   |

No call goes to a Vercel or Resend service unless `EMAIL_DRIVER=resend` is
set, which River Sign never does.

## Fail-closed rules on a deployed production site

A deployed production site is `NODE_ENV=production` with an `APP_URL` that
is not this machine (`isDeployedProduction` in `src/lib/utils/env.ts`).

- Sealing refuses without `SEAL_IDENTITY_SM_ID`; no key is generated or
  stored in the database, and `SEAL_P12_BASE64` is not used.
- Scheduled-job routes refuse anonymous callers.
- First-run setup refuses without `SETUP_TOKEN`.
- The database must be `sslmode=verify-full` (or `verify-ca`) unless it is on
  this machine; with `DATABASE_CREDENTIALS_SM_ID`, `DATABASE_URL` may not
  carry a password.
- With the RDS secret there is no password in `DATABASE_URL`, so upstream's
  "auth secret derived from the database password" yields nothing and auth
  requires `BETTER_AUTH_SECRET`.

## Known stale surfaces (upstream text, not yet changed)

Left as upstream wrote them in S1 so upstream merges stay small; each is
wording, not behaviour:

- `docs/api.md` and the OpenAPI document (`src/lib/api/openapi.ts`) still
  describe `POST /api/v1/uploads` upload links, which answer 404 here.
- `docs/self-hosting.md` and `docs/backup-and-restore.md` still describe
  Vercel Blob, BotID and Vercel cron.
- Settings, Organization, Email speaks of Resend (domains, API keys) and
  "Set by the RESEND_FROM_EMAIL environment variable"; on SES the sender is
  fixed by `SES_FROM_EMAIL` and an unverified identity shows as an error
  with SES's own wording.
- The `fromName` per-firm display name is supported by the SES driver but
  no caller passes it yet: per-envelope firm branding is S2.
