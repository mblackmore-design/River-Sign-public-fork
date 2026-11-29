import assert from "node:assert/strict";
import { test } from "node:test";

import type { SendEmailCommand } from "@aws-sdk/client-sesv2";

import { getEmailStatus } from "../email-status.ts";
import type { ResolvedSettings } from "../settings.ts";
import { createEmailService, resolveEmailDriver } from "./email.ts";
import { type SesSendClient } from "./email-ses.ts";
import { ServiceConfigurationError } from "./service-config.ts";

const env = { SES_FROM_EMAIL: "notifications@sign.example.com" };
const addresses = {
  senderAddress: "Prometheus Sign <notifications@sign.example.com>",
  supportAddress: "help@example.com",
};

function fakeSes(failures: Error[] = []) {
  const sent: SendEmailCommand[] = [];
  const client: SesSendClient = {
    async send(command) {
      sent.push(command);

      const failure = failures.shift();

      if (failure) {
        throw failure;
      }

      return { MessageId: `ses-${String(sent.length)}` };
    },
  };

  return { client, sent };
}

const message = {
  htmlBody: "<p>Please sign.</p>",
  subject: "Please sign: Loss run authorization",
  template: "signing_invitation" as const,
  textBody: "Please sign.",
  to: "client@example.org",
};

test("SES is the driver once SES_FROM_EMAIL is set", () => {
  assert.equal(resolveEmailDriver(env), "ses");
  assert.equal(
    resolveEmailDriver({ ...env, EMAIL_DRIVER: "capture" }),
    "capture",
  );
  assert.equal(resolveEmailDriver({ EMAIL_DRIVER: " SES " }), "ses");
  assert.equal(resolveEmailDriver({}), "resend");
  assert.throws(
    () => createEmailService({ env: { EMAIL_DRIVER: "ses" } }),
    (error: unknown) =>
      error instanceof ServiceConfigurationError &&
      /SES_FROM_EMAIL/.test(error.message),
  );
});

test("a message goes out from the install's address, with text and HTML", async () => {
  const { client, sent } = fakeSes();
  const service = createEmailService({
    env,
    resolveAddresses: async () => addresses,
    sesClient: client,
  });

  const result = await service.send(message);
  const input = sent[0]!.input;

  assert.deepEqual(result, {
    accepted: ["client@example.org"],
    messageId: "ses-1",
    rejected: [],
  });
  assert.equal(input.FromEmailAddress, addresses.senderAddress);
  assert.deepEqual(input.Destination, { ToAddresses: ["client@example.org"] });
  assert.deepEqual(input.ReplyToAddresses, ["help@example.com"]);
  assert.equal(input.Content?.Simple?.Subject?.Data, message.subject);
  assert.equal(input.Content?.Simple?.Body?.Text?.Data, "Please sign.");
  assert.equal(input.Content?.Simple?.Body?.Html?.Data, "<p>Please sign.</p>");
  assert.deepEqual(input.EmailTags, [
    { Name: "category", Value: "signing_invitation" },
  ]);
  assert.equal(input.ConfigurationSetName, undefined);
});

test("a per-firm display name goes in front of the SES address, cleaned", async () => {
  const { client, sent } = fakeSes();
  const service = createEmailService({
    env: { ...env, SES_CONFIGURATION_SET: "river-sign" },
    resolveAddresses: async () => addresses,
    sesClient: client,
  });

  await service.send({
    ...message,
    fromName: 'Kore Insurance "Group" <evil@x.com>\r\nBcc: a@b.c',
  });

  const from = sent[0]!.input.FromEmailAddress ?? "";

  assert.match(from, /<notifications@sign\.example\.com>$/);
  assert.match(from, /^Kore Insurance/);
  assert.doesNotMatch(from, /[\r\n"]|evil@x\.com>/);
  assert.equal(sent[0]!.input.ConfigurationSetName, "river-sign");
});

test("attachments are sent as base64 attachments", async () => {
  const { client, sent } = fakeSes();
  const service = createEmailService({
    env,
    resolveAddresses: async () => addresses,
    sesClient: client,
  });

  await service.send({
    ...message,
    attachments: [
      {
        content: new Uint8Array([37, 80, 68, 70]),
        contentType: "application/pdf",
        filename: "signed.pdf",
      },
    ],
  });

  const [attachment] = sent[0]!.input.Content?.Simple?.Attachments ?? [];

  assert.equal(attachment?.FileName, "signed.pdf");
  assert.equal(attachment?.ContentType, "application/pdf");
  assert.equal(attachment?.ContentDisposition, "ATTACHMENT");
  assert.equal(attachment?.ContentTransferEncoding, "BASE64");
  assert.deepEqual([...(attachment?.RawContent ?? [])], [37, 80, 68, 70]);
});

test("a throttled message is tried again; other failures are not", async () => {
  const throttled = Object.assign(new Error("slow down"), {
    name: "TooManyRequestsException",
  });
  const waits: number[] = [];
  const { client } = fakeSes([throttled, throttled]);
  const service = createEmailService({
    env,
    resolveAddresses: async () => addresses,
    sesClient: client,
    wait: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });

  assert.equal((await service.send(message)).messageId, "ses-3");
  assert.equal(waits.length, 2);

  const rejected = Object.assign(new Error("not verified"), {
    name: "MessageRejected",
  });
  const failing = fakeSes([rejected]);
  const failingService = createEmailService({
    env,
    resolveAddresses: async () => addresses,
    sesClient: failing.client,
  });

  await assert.rejects(failingService.send(message), /not verified/);
  assert.equal(failing.sent.length, 1);
});

test("a batch is sent one message at a time, without attachments", async () => {
  const { client, sent } = fakeSes();
  const service = createEmailService({
    env,
    resolveAddresses: async () => addresses,
    sesClient: client,
  });

  const results = await service.sendBatch([
    message,
    { ...message, to: "second@example.org" },
  ]);

  assert.deepEqual(
    results.map((result) => result.messageId),
    ["ses-1", "ses-2"],
  );
  assert.equal(sent.length, 2);
  await assert.rejects(
    service.sendBatch([
      {
        ...message,
        attachments: [
          { content: new Uint8Array(1), contentType: "a/b", filename: "x" },
        ],
      },
    ]),
    /one by one/,
  );
});

test("the email status reports the SES identity the deployment owns", async () => {
  const marks: boolean[] = [];
  const settings = { emailReadyAt: null } as unknown as ResolvedSettings;
  const asked: string[] = [];

  const ready = await getEmailStatus({
    env,
    recordReady: async (value) => {
      marks.push(value);
    },
    sesIdentityCheck: async (identity) => {
      asked.push(identity);
      return true;
    },
    settings,
  });

  assert.deepEqual(asked, ["sign.example.com"]);
  assert.deepEqual(ready, {
    domain: "sign.example.com",
    senderAddress: "notifications@sign.example.com",
    state: "ready",
  });

  const pending = await getEmailStatus({
    env,
    recordReady: async (value) => {
      marks.push(value);
    },
    sesIdentityCheck: async () => false,
    settings,
  });

  assert.equal(pending.state, "error");
  assert.deepEqual(marks, [true, false]);

  const unreachable = await getEmailStatus({
    env,
    recordReady: async () => {
      throw new Error("must not be marked either way");
    },
    sesIdentityCheck: async () => {
      throw Object.assign(new Error("denied"), {
        name: "AccessDeniedException",
      });
    },
    settings,
  });

  assert.equal(unreachable.state, "error");
  assert.match(
    unreachable.state === "error" ? unreachable.message : "",
    /AccessDeniedException/,
  );
});

test("on SES the install's sender is the SES address, as if set by the environment", async () => {
  const { getEnv } = await import("../utils/env.ts");

  assert.equal(getEnv(env).email.senderAddress, env.SES_FROM_EMAIL);
  assert.equal(
    getEnv({ ...env, RESEND_FROM_EMAIL: "other@example.com" }).email
      .senderAddress,
    env.SES_FROM_EMAIL,
  );
});
