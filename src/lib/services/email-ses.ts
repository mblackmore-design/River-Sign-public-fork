import {
  GetEmailIdentityCommand,
  SendEmailCommand,
  SESv2Client,
} from "@aws-sdk/client-sesv2";

import { readEnv, type EnvSource } from "../utils/env.ts";
import type {
  EmailDeliveryResult,
  EmailService,
  TransactionalEmailMessage,
} from "./email.ts";
import {
  type EmailAddresses,
  extractEmailAddress,
  formatSenderAddress,
} from "./email-addresses.ts";
import { ServiceConfigurationError } from "./service-config.ts";

// Email through Amazon SES (API v2). The From address is SES_FROM_EMAIL, a
// verified SES identity the deployment owns; a message may carry its own
// display name (the firm a document is from) in front of that address.
// Credentials come from the default AWS chain only (the ECS task role).
//
// SES has no batch send with per-message bodies and no idempotency key, so
// a batch is sent one message at a time and a retry of the whole request
// can send a message twice; callers already send each message once.

export const SES_ENV_KEYS = ["SES_FROM_EMAIL"] as const;

/** How often a message SES throttled is tried again. */
const THROTTLE_RETRIES = 3;
const THROTTLE_WAIT_MS = 1_000;

/** The part of the SES client this driver uses. Replaced by a fake in tests. */
export type SesSendClient = {
  send(command: SendEmailCommand): Promise<{ MessageId?: string }>;
};

type CreateSesEmailServiceOptions = {
  client?: SesSendClient;
  env?: EnvSource;
  resolveAddresses: () => Promise<EmailAddresses>;
  wait?: (milliseconds: number) => Promise<void>;
};

let cachedClient: SESv2Client | null = null;

function getSesClient(env: EnvSource): SESv2Client {
  // Unset, the SDK reads AWS_REGION itself, as the ECS task provides it.
  cachedClient ??= new SESv2Client({ region: readEnv(env, "SES_REGION") });

  return cachedClient;
}

function isThrottled(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;

  return name === "TooManyRequestsException" || name === "ThrottlingException";
}

// SES tag values allow letters, digits, "_" and "-" only.
function tagValue(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256) || "none";
}

/** The SES request for one message. Exported for tests. */
export function buildSesRequest(
  message: TransactionalEmailMessage,
  addresses: EmailAddresses,
  {
    configurationSetName,
    fromAddress,
  }: { configurationSetName?: string; fromAddress: string },
) {
  return new SendEmailCommand({
    ...(configurationSetName
      ? { ConfigurationSetName: configurationSetName }
      : {}),
    Content: {
      Simple: {
        ...(message.attachments?.length
          ? {
              Attachments: message.attachments.map((attachment) => ({
                ContentDisposition: "ATTACHMENT" as const,
                ContentTransferEncoding: "BASE64" as const,
                ContentType: attachment.contentType,
                FileName: attachment.filename,
                RawContent: attachment.content,
              })),
            }
          : {}),
        Body: {
          ...(message.htmlBody
            ? { Html: { Charset: "UTF-8", Data: message.htmlBody } }
            : {}),
          Text: { Charset: "UTF-8", Data: message.textBody },
        },
        Subject: { Charset: "UTF-8", Data: message.subject },
      },
    },
    Destination: { ToAddresses: [message.to] },
    EmailTags: [{ Name: "category", Value: tagValue(message.template) }],
    FromEmailAddress: message.fromName
      ? formatSenderAddress(message.fromName, fromAddress)
      : addresses.senderAddress,
    ...((message.replyTo ?? addresses.supportAddress)
      ? { ReplyToAddresses: [message.replyTo ?? addresses.supportAddress!] }
      : {}),
  });
}

export function createSesEmailService({
  client,
  env = process.env,
  resolveAddresses,
  wait = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
}: CreateSesEmailServiceOptions): EmailService {
  const fromAddress = readEnv(env, "SES_FROM_EMAIL");

  if (!fromAddress) {
    throw new ServiceConfigurationError("email", [...SES_ENV_KEYS]);
  }

  const ses = client ?? getSesClient(env);
  const configurationSetName = readEnv(env, "SES_CONFIGURATION_SET");

  async function sendOne(
    message: TransactionalEmailMessage,
    addresses: EmailAddresses,
  ): Promise<EmailDeliveryResult> {
    const request = buildSesRequest(message, addresses, {
      configurationSetName,
      fromAddress: extractEmailAddress(fromAddress!),
    });

    for (let attempt = 0; ; attempt += 1) {
      try {
        const output = await ses.send(request);

        return {
          accepted: [message.to],
          messageId: output.MessageId,
          rejected: [],
        };
      } catch (error) {
        if (!isThrottled(error) || attempt >= THROTTLE_RETRIES) {
          throw error;
        }

        await wait(THROTTLE_WAIT_MS * (attempt + 1));
      }
    }
  }

  return {
    async send(message) {
      return sendOne(message, await resolveAddresses());
    },
    async sendBatch(messages) {
      if (messages.some((message) => message.attachments?.length)) {
        throw new Error("Messages with attachments must be sent one by one.");
      }

      const addresses = await resolveAddresses();
      const results: EmailDeliveryResult[] = [];

      for (const message of messages) {
        results.push(await sendOne(message, addresses));
      }

      return results;
    },
  };
}

/** Whether SES lets this install send from `identity` (a domain or address). */
export type SesIdentityCheck = (
  identity: string,
  env: EnvSource,
) => Promise<boolean>;

/**
 * Asks SES whether the sending identity is verified. The identity itself is
 * created and verified by the deployment (DNS records in its stack), not by
 * this app.
 */
export const checkSesIdentity: SesIdentityCheck = async (identity, env) => {
  const output = await getSesClient(env).send(
    new GetEmailIdentityCommand({ EmailIdentity: identity }),
  );

  return output.VerifiedForSendingStatus === true;
};

/** Forgets the shared client, for tests. */
export function resetSesClientForTests() {
  cachedClient = null;
}
