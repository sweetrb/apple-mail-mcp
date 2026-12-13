/**
 * SMTP transport for sending mail (issue #12).
 *
 * Mail.app's AppleScript send path wraps any injected body in
 * `<blockquote type="cite">` under the Apple-Mail-URLShareWrapperClass template
 * on macOS 15+, so messages render to recipients as quoted/forwarded content
 * (Apple radar FB11734014, open since Ventura). This module bypasses Mail.app
 * entirely and submits clean MIME directly over SMTP via nodemailer.
 *
 * Connection settings come from environment variables; the password is read
 * from the macOS Keychain via the `security` CLI by default so no secret is
 * ever placed in config. When SMTP is configured, `send-email` auto-prefers it
 * over AppleScript (opt out per call with `transport: "applescript"`); see
 * {@link shouldUseSmtp}.
 *
 * @module services/smtpMailer
 */

import nodemailer from "nodemailer";
// Deep import: nodemailer does not expose the raw RFC822 bytes it actually
// sent through the Promise `sendMail` resolves to, so the only way to obtain
// them for a Sent-folder copy (#220) is to independently compose the same
// mail options with the same internal class nodemailer itself composes with.
// The compiled node's `keepBcc` preserves the Bcc header in this copy on purpose: unlike the wire
// copy the recipients see, the sender's own Sent-folder archive is exactly
// where they need to see who was Bcc'd.
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { execFileSync } from "child_process";
import type { AttachmentInput } from "@/types.js";
import { decodeInlineAttachment } from "@/utils/attachmentLimits.js";
import { resolveAttachmentReadPath } from "@/utils/attachmentReadPolicy.js";
import { SETUP_HINT } from "@/utils/docsUrls.js";

/** Options for an SMTP send, mirroring the AppleScript send-email surface. */
export interface SmtpSendOptions {
  to: string[];
  subject: string;
  /** Plain-text body. Always sent as the text/plain part. */
  body: string;
  cc?: string[];
  bcc?: string[];
  /** Overrides the configured From address (must be allowed by the SMTP server). */
  from?: string;
  /** Files to attach: allowlisted absolute paths and/or inline base64 content (B4). */
  attachments?: AttachmentInput[];
  /**
   * Optional HTML body. When provided, the message is sent as
   * multipart/alternative ({@link SmtpSendOptions.body} as the text/plain part,
   * this as the text/html part) so clients pick the richer rendering while
   * plain-text clients still get a clean fallback.
   */
  htmlBody?: string;
  /**
   * RFC 5322 threading (2.5.0): the message this is replying to — emitted as the
   * `In-Reply-To` header so SMTP replies/forwards thread correctly in Gmail and
   * other clients. Pass the original message's `Message-ID`.
   */
  inReplyTo?: string;
  /**
   * RFC 5322 threading (2.5.0): the `References` chain — the original message's
   * existing `References` plus its `Message-ID`. nodemailer accepts an array.
   */
  references?: string[];
  /**
   * `Reply-To` header (2.18.0, issue #220): where replies should go when it
   * differs from the From/login address — e.g. a domain-alias setup where
   * {@link SMTP_ENV.from} is not {@link SMTP_ENV.user}. Passed straight to
   * nodemailer, which already supports it natively.
   */
  replyTo?: string;
}

/** Resolved SMTP connection configuration. */
export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  /** Deliberate insecure escape hatch; false/undefined requires STARTTLS. */
  allowPlaintext?: boolean;
  user: string;
  pass: string;
  from: string;
  allowedFrom?: string[];
}

/** Recipient acceptance for an SMTP submission; this is not final inbox delivery. */
export interface SmtpDeliveryStatus {
  /** No final SMTP result was received; the provider may already have accepted it. */
  deliveryUnknown?: boolean;
  /** True when SMTP accepted the message for some recipients but rejected others. */
  partial?: boolean;
  /** Envelope recipients accepted for the successful submission. */
  accepted?: string[];
  /** Envelope recipients rejected by the SMTP server. */
  rejected?: string[];
}

/** Result of an SMTP send. Partial submission remains successful: do not resend it. */
export interface SmtpSendResult extends SmtpDeliveryStatus {
  success: boolean;
  messageId?: string;
  error?: string;
  /**
   * Best-effort Sent-folder copy over IMAP (2.18.0, issue #220). Present only
   * when a copy was actually attempted — i.e. a configured IMAP account's
   * login matches the SMTP identity (see {@link imapAppendSentCopy}); absent
   * when IMAP isn't configured for this identity at all, which is not a
   * failure. `sentCopyError` carries detail only when `sentCopy` is `false`.
   * A `false`/failed copy never affects {@link SmtpSendResult.success} — the
   * send itself already happened.
   */
  sentCopy?: boolean;
  sentCopyError?: string;
  /**
   * True when `sentCopy` is true because the Sent mailbox already held this
   * Message-ID (Gmail's SMTP files its own copy), so none was appended.
   */
  sentCopyAlreadyFiled?: boolean;
}

/** Fields {@link sendViaSmtp} merges into its result for the Sent-copy step. */
type SentCopyFields = Pick<SmtpSendResult, "sentCopy" | "sentCopyError" | "sentCopyAlreadyFiled">;

/** Preserve recipient status consistently through public tools and serial results. */
export function smtpDeliveryFields(result: SmtpDeliveryStatus): SmtpDeliveryStatus {
  return {
    ...(result.deliveryUnknown !== undefined ? { deliveryUnknown: result.deliveryUnknown } : {}),
    ...(result.partial !== undefined ? { partial: result.partial } : {}),
    ...(result.accepted !== undefined ? { accepted: result.accepted } : {}),
    ...(result.rejected !== undefined ? { rejected: result.rejected } : {}),
  };
}

/** A partial submission is actionable without inviting duplicate delivery. */
export function smtpDeliveryNotice(result: SmtpDeliveryStatus & { error?: string }): string {
  if (result.deliveryUnknown) {
    return (
      "SMTP submission outcome is unknown. The provider may already have accepted the message. " +
      "Do not resend automatically; verify this submission with the provider or recipients before retrying." +
      (result.error ? ` Details: ${result.error}` : "")
    );
  }
  if (!result.partial) return "";
  return (
    `Partial SMTP submission. Accepted: ${result.accepted?.join(", ") || "not reported"}. ` +
    `Rejected: ${result.rejected?.join(", ") || "not reported"}. ` +
    "Do not resend to accepted recipients; reconsider only rejected recipients."
  );
}

/** Nodemailer may represent a recipient as a bare address or an address object. */
function recipientAddresses(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((recipient: unknown) => {
    if (typeof recipient === "string") return [recipient];
    if (
      recipient &&
      typeof recipient === "object" &&
      "address" in recipient &&
      typeof recipient.address === "string"
    ) {
      return [recipient.address];
    }
    return [];
  });
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** An unclassified transport exception cannot establish that nothing was sent. */
export function unknownSmtpResult(error: unknown): SmtpSendResult {
  const rejected = recipientAddresses(
    error && typeof error === "object" && "rejected" in error ? error.rejected : undefined
  );
  return {
    success: false,
    deliveryUnknown: true,
    error: `SMTP submission outcome unknown: ${errText(error)}`,
    ...(rejected !== undefined ? { rejected } : {}),
  };
}

/**
 * Nodemailer reports a failed certificate check as ESOCKET/CONN and keeps the
 * TLS code in `originalCode`. The check runs during the handshake, before AUTH
 * and DATA, so one of these proves nothing was submitted.
 */
const TLS_CERT_FAILURE_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

/**
 * Only protocol phases or explicit negative DATA replies prove no submission.
 * Nodemailer labels socket close/timeouts CONN even AFTER sending DATA, so a
 * generic connection error must remain unknown. RCPT acceptance is not delivery.
 */
function definiteSmtpFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, originalCode, command, responseCode, timeoutType, syscall } = error as {
    code?: string;
    originalCode?: string;
    command?: string;
    responseCode?: number;
    timeoutType?: string;
    syscall?: string;
  };
  if (code === "EAUTH" || code === "EDNS") return true;
  if (TLS_CERT_FAILURE_CODES.has(originalCode ?? code ?? "")) return true;
  // Nodemailer reports both setup and post-DATA socket timeouts as CONN.
  // Only the explicit setup phases, or an OS connect syscall, prove unsent.
  if (
    code === "ETIMEDOUT" &&
    ["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"].includes(timeoutType ?? "")
  )
    return true;
  if ((originalCode ?? code) === "ETIMEDOUT" && syscall === "connect") return true;
  if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(originalCode ?? code ?? "")) {
    return true;
  }
  if (/^(?:AUTH(?: |$)|EHLO$|HELO$|STARTTLS$|MAIL FROM$|RCPT TO$)/.test(command ?? "")) {
    return true;
  }
  if (command === "API" && (code === "EENVELOPE" || code === "EMESSAGE")) return true;
  return (
    command === "DATA" &&
    typeof responseCode === "number" &&
    responseCode >= 400 &&
    responseCode < 600
  );
}

/**
 * Default Sent-copy hook: builds the raw RFC822 message and best-effort
 * APPENDs it via {@link imapAppendSentCopy}. A dynamic import breaks the
 * static cycle with `imapClient.ts` (which imports {@link readKeychainPassword}
 * from this module) without disabling the feature by default; tests inject
 * their own hook via {@link sendViaSmtp}'s 4th parameter instead of exercising
 * this path.
 */
async function defaultAppendSentCopy(
  smtpUser: string,
  raw: Buffer,
  smtpHost?: string
): Promise<SentCopyFields> {
  const { imapAppendSentCopy } = await import("@/services/imapClient.js");
  const result = await imapAppendSentCopy(smtpUser, raw, {}, { smtpHost });
  if (!result.attempted) return {};
  if (!result.success) return { sentCopy: false, sentCopyError: result.error };
  return result.alreadyFiled ? { sentCopy: true, sentCopyAlreadyFiled: true } : { sentCopy: true };
}

/** Independently composes the RFC822 bytes for a sender-owned archive or draft.
 *  `keepBcc` is applied to the compiled MimeNode: MailComposer does not forward
 *  that option from its input. Recipient-bound SMTP MIME uses its own composer
 *  and must continue to omit Bcc. */
function buildRawMime(mail: Record<string, unknown>): Promise<Buffer> {
  const message = new MailComposer(mail as never).compile();
  message.keepBcc = mail.keepBcc === true;
  return message.build();
}

/**
 * Environment variables consumed by {@link resolveSmtpConfig}. Documented here
 * (and in the README) so the error path can point users at exactly what to set.
 */
export const SMTP_ENV = {
  host: "APPLE_MAIL_MCP_SMTP_HOST",
  port: "APPLE_MAIL_MCP_SMTP_PORT",
  secure: "APPLE_MAIL_MCP_SMTP_SECURE",
  allowPlaintext: "APPLE_MAIL_MCP_SMTP_ALLOW_PLAINTEXT",
  user: "APPLE_MAIL_MCP_SMTP_USER",
  from: "APPLE_MAIL_MCP_SMTP_FROM",
  allowedFrom: "APPLE_MAIL_MCP_SMTP_ALLOWED_FROM",
  password: "APPLE_MAIL_MCP_SMTP_PASSWORD",
  keychainService: "APPLE_MAIL_MCP_SMTP_KEYCHAIN_SERVICE",
  keychainAccount: "APPLE_MAIL_MCP_SMTP_KEYCHAIN_ACCOUNT",
  identities: "APPLE_MAIL_MCP_SMTP_IDENTITIES",
} as const;

/** One extra sender with its own SMTP login (a JSON entry of {@link SMTP_ENV.identities}). */
interface SmtpIdentity {
  from: string;
  user?: string;
  host?: string;
  port?: number;
  secure?: boolean;
  keychainService?: string;
  keychainAccount?: string;
}

/**
 * Parses {@link SMTP_ENV.identities}. Returns [] when unset; throws naming the
 * variable when the value is not a JSON array of objects that each have a `from`.
 */
export function parseSmtpIdentities(env: NodeJS.ProcessEnv): SmtpIdentity[] {
  const raw = env[SMTP_ENV.identities]?.trim();
  if (!raw) return [];
  const invalid = (reason: string) =>
    new Error(`${SMTP_ENV.identities} is invalid: ${reason}. ${SETUP_HINT}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid("not valid JSON");
  }
  if (!Array.isArray(parsed)) throw invalid("expected a JSON array");
  const seen = new Set<string>();
  return parsed.map((entry) => {
    const from = (entry as { from?: unknown } | null)?.from;
    if (typeof from !== "string" || !from.trim()) throw invalid('every entry needs a "from"');
    const fields = entry as Record<string, unknown>;
    // Passwords live in the Keychain only. This value is typically stored in
    // config.json, which must never hold a secret.
    if (fields.password !== undefined) {
      throw invalid(
        `"password" of ${from.trim()} is not allowed; store it in the Keychain ` +
          `(keychainService / keychainAccount)`
      );
    }
    const key = from.trim().toLowerCase();
    if (seen.has(key)) throw invalid(`"${from.trim()}" is listed more than once`);
    seen.add(key);
    for (const key of ["user", "host", "keychainService", "keychainAccount"]) {
      if (fields[key] !== undefined && typeof fields[key] !== "string") {
        throw invalid(`"${key}" of ${from.trim()} must be a string`);
      }
    }
    if (fields.secure !== undefined && typeof fields.secure !== "boolean") {
      throw invalid(`"secure" of ${from.trim()} must be true or false`);
    }
    if (
      fields.port !== undefined &&
      !(Number.isInteger(fields.port) && (fields.port as number) > 0)
    ) {
      throw invalid(`"port" of ${from.trim()} must be a positive integer`);
    }
    return { ...(entry as SmtpIdentity), from: from.trim() };
  });
}

/** The identity whose `from` is the requested sender, unless it is the primary From. */
function findSmtpIdentity(
  env: NodeJS.ProcessEnv,
  requestedFrom: string | undefined,
  primaryFrom: string
): SmtpIdentity | undefined {
  const wanted = requestedFrom?.trim().toLowerCase();
  const identities = parseSmtpIdentities(env);
  if (!wanted || wanted === primaryFrom.toLowerCase()) return undefined;
  return identities.find((identity) => identity.from.toLowerCase() === wanted);
}

/**
 * Cheap check for whether the SMTP transport is configured at all, i.e. the two
 * required settings ({@link SMTP_ENV.host} and {@link SMTP_ENV.user}) are
 * present. Used to auto-prefer SMTP over AppleScript when no transport is
 * explicitly requested, and by `doctor`. Does NOT touch the Keychain or verify
 * the password — a misconfigured password still surfaces a clear error at send
 * time via {@link resolveSmtpConfig}.
 */
export function isSmtpConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[SMTP_ENV.host]?.trim() && env[SMTP_ENV.user]?.trim());
}

/**
 * Decides whether `send-email` should use the SMTP transport for this call.
 *
 * - explicit `"smtp"` → always SMTP (config errors surface, no fallback);
 * - explicit `"applescript"` → always the Mail.app path;
 * - omitted → SMTP when configured, **except** when a non-email `account` label
 *   (a Mail.app account name such as `"Work"`) is supplied. That requests
 *   account-based sending, which only the AppleScript path can do, so we honor
 *   the caller's intent instead of silently switching their account. An
 *   `account` that is an email address is treated as a From override and does
 *   not block SMTP.
 */
export function shouldUseSmtp(
  transport: "applescript" | "smtp" | undefined,
  account: string | undefined,
  configured: boolean = isSmtpConfigured()
): boolean {
  if (transport === "smtp") return true;
  if (transport === "applescript") return false;
  if (!configured) return false;
  const isAccountLabel = Boolean(account && !account.includes("@"));
  return !isAccountLabel;
}

/**
 * Reads a password from the macOS login Keychain via the `security` CLI.
 *
 * Tries `find-internet-password` first (where Mail.app stores account
 * passwords) and falls back to `find-generic-password`. Returns null if no
 * matching item exists or the lookup fails for any reason — callers fall back
 * to the password env var and ultimately surface a clear configuration error.
 *
 * @param service - Keychain service / server name (typically the SMTP host)
 * @param account - Keychain account (typically the SMTP username)
 */
export function readKeychainPassword(service: string, account: string): string | null {
  for (const kind of ["find-internet-password", "find-generic-password"] as const) {
    try {
      const out = execFileSync("security", [kind, "-s", service, "-a", account, "-w"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const pass = out.replace(/\n$/, "");
      if (pass) return pass;
    } catch {
      // Not found via this kind; try the next.
    }
  }
  return null;
}

/**
 * Resolves SMTP connection configuration from environment + Keychain.
 *
 * @throws Error with an actionable message listing the missing settings.
 */
export function resolveSmtpConfig(
  env: NodeJS.ProcessEnv = process.env,
  requestedFrom?: string
): SmtpConfig {
  const host = env[SMTP_ENV.host]?.trim();
  const user = env[SMTP_ENV.user]?.trim();

  const missing: string[] = [];
  if (!host) missing.push(SMTP_ENV.host);
  if (!user) missing.push(SMTP_ENV.user);
  if (missing.length > 0) {
    throw new Error(
      `SMTP transport is not configured. Set ${missing.join(" and ")} ` +
        `(plus a password via ${SMTP_ENV.password} or the Keychain). ` +
        SETUP_HINT
    );
  }

  // secure=true => implicit TLS (port 465); otherwise STARTTLS (port 587).
  const secure = /^(1|true|yes)$/i.test(env[SMTP_ENV.secure]?.trim() ?? "");
  const port = env[SMTP_ENV.port]
    ? Number.parseInt(env[SMTP_ENV.port] as string, 10)
    : secure
      ? 465
      : 587;
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid ${SMTP_ENV.port}: "${env[SMTP_ENV.port]}" is not a valid port.`);
  }

  const from = env[SMTP_ENV.from]?.trim() || (user as string);
  const allowPlaintext = /^(1|true|yes|on)$/i.test(env[SMTP_ENV.allowPlaintext]?.trim() ?? "");

  // A requested From that names a configured identity is sent with that
  // identity's own login; it never borrows the primary password.
  const identity = findSmtpIdentity(env, requestedFrom, from);
  if (identity) {
    const identityHost = identity.host?.trim() || (host as string);
    const identityUser = identity.user?.trim() || identity.from;
    const identitySecure = identity.secure ?? secure;
    const pass = readKeychainPassword(
      identity.keychainService?.trim() || identityHost,
      identity.keychainAccount?.trim() || identityUser
    );
    if (!pass) {
      throw new Error(
        `No SMTP password found for identity "${identityUser}". Store an internet password ` +
          `in the Keychain for service "${identity.keychainService?.trim() || identityHost}" / ` +
          `account "${identity.keychainAccount?.trim() || identityUser}". ` +
          SETUP_HINT
      );
    }
    return {
      host: identityHost,
      port: identity.port ?? (identity.secure === undefined ? port : identitySecure ? 465 : 587),
      secure: identitySecure,
      allowPlaintext,
      user: identityUser,
      pass,
      from: identity.from,
      allowedFrom: [],
    };
  }

  const allowedFrom = (env[SMTP_ENV.allowedFrom] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  // Password: explicit env var wins, otherwise Keychain (service/account
  // default to the host/user but can be overridden).
  let pass = env[SMTP_ENV.password];
  if (!pass) {
    const service = env[SMTP_ENV.keychainService]?.trim() || (host as string);
    const account = env[SMTP_ENV.keychainAccount]?.trim() || (user as string);
    pass = readKeychainPassword(service, account) ?? undefined;
  }
  if (!pass) {
    throw new Error(
      `No SMTP password found. Set ${SMTP_ENV.password}, or store an internet ` +
        `password in the Keychain for service "${
          env[SMTP_ENV.keychainService]?.trim() || host
        }" / account "${env[SMTP_ENV.keychainAccount]?.trim() || user}". ` +
        SETUP_HINT
    );
  }

  return {
    host: host as string,
    port,
    secure,
    allowPlaintext,
    user: user as string,
    pass,
    from,
    allowedFrom,
  };
}

/**
 * Validates attachment paths the same way the AppleScript path does: absolute,
 * existing, regular, and inside an allowed read root. Returns nodemailer
 * attachment descriptors.
 */
function buildAttachments(attachments?: AttachmentInput[]) {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map((a) => {
    if (typeof a === "string") {
      return { path: resolveAttachmentReadPath(a) };
    }
    if (!a.filename || !a.contentBase64) {
      throw new Error("Inline attachment requires both filename and contentBase64.");
    }
    return { filename: a.filename, content: decodeInlineAttachment(a.contentBase64) };
  });
}

/**
 * The nodemailer message options for `opts` — shared by the SMTP send, its
 * Sent-folder copy, and the IMAP-filed threaded draft (#267), so all three
 * carry byte-for-byte the same headers, body and attachments.
 */
function buildMailOptions(
  opts: SmtpSendOptions,
  from: string,
  attachments: ReturnType<typeof buildAttachments>
) {
  const html = opts.htmlBody?.trim() ? opts.htmlBody : undefined;
  return {
    from,
    to: opts.to,
    cc: opts.cc,
    bcc: opts.bcc,
    subject: opts.subject,
    text: opts.body,
    // When present, nodemailer emits multipart/alternative (text + html).
    html,
    attachments,
    // RFC 5322 threading for SMTP replies/forwards (2.5.0). nodemailer treats
    // In-Reply-To / References as structured msg-id headers and never
    // RFC 2047-encodes them, however long the id (pinned by a test, #267).
    inReplyTo: opts.inReplyTo?.trim() || undefined,
    references: opts.references?.length ? opts.references : undefined,
    // Reply-To header (2.18.0, issue #220): nodemailer already supports this.
    replyTo: opts.replyTo?.trim() || undefined,
  };
}

/**
 * Compose the raw RFC 822 bytes for `opts` without sending anything — used to
 * file a threaded draft over IMAP (#267). Attachments go through the same
 * read-policy validation as {@link sendViaSmtp}; Bcc is kept (it is the
 * author's own copy). Throws on an invalid attachment.
 */
export function composeRawMime(opts: SmtpSendOptions, from: string): Promise<Buffer> {
  return buildRawMime({
    ...buildMailOptions(opts, from, buildAttachments(opts.attachments)),
    keepBcc: true,
    date: new Date(),
  });
}

/** Resolve a requested sender without changing the configured identity allowlist. */
export function resolveSmtpFrom(from: string | undefined, config: SmtpConfig): string {
  const requestedFrom = from?.trim();
  const allowedFrom = new Set(
    [config.user, config.from, ...(config.allowedFrom ?? [])].map((value) =>
      value.trim().toLowerCase()
    )
  );
  if (requestedFrom && !allowedFrom.has(requestedFrom.toLowerCase())) {
    throw new Error(`SMTP From "${requestedFrom}" is not a configured sender identity.`);
  }
  return requestedFrom || config.from;
}

/**
 * Sends an email over SMTP, producing clean MIME with no blockquote wrapping.
 *
 * Config is resolved via {@link resolveSmtpConfig} unless one is injected (the
 * `config` parameter exists for testing). The body is sent as plain text; pass
 * a transporter factory only in tests.
 */
export async function sendViaSmtp(
  opts: SmtpSendOptions,
  config?: SmtpConfig,
  createTransport: typeof nodemailer.createTransport = nodemailer.createTransport,
  appendSentCopy: (
    smtpUser: string,
    raw: Buffer,
    smtpHost?: string
  ) => Promise<SentCopyFields> = defaultAppendSentCopy
): Promise<SmtpSendResult> {
  let cfg: SmtpConfig;
  let from: string;
  try {
    cfg = config ?? resolveSmtpConfig(process.env, opts.from);
    from = resolveSmtpFrom(opts.from, cfg);
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }

  let attachments;
  try {
    attachments = buildAttachments(opts.attachments);
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }

  const requireTLS = !cfg.secure && !cfg.allowPlaintext;
  if (!cfg.secure && cfg.allowPlaintext) {
    console.warn(
      `SMTP plaintext explicitly enabled via ${SMTP_ENV.allowPlaintext}; credentials and message content may be exposed.`
    );
  }
  let transporter: ReturnType<typeof createTransport> | undefined;
  let submissionAttempted = false;

  try {
    // Pin Date so the Sent-folder copy carries the delivered message's date.
    // Preparation/factory failures before sendMail are known to be unsent.
    const mailOptions = {
      ...buildMailOptions(opts, from, attachments),
      date: new Date(),
    };
    transporter = createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      // Port 587-style configurations must not silently downgrade to plaintext.
      requireTLS,
      auth: { user: cfg.user, pass: cfg.pass },
    });
    submissionAttempted = true;
    const info = await transporter.sendMail(mailOptions);
    const accepted = recipientAddresses(info.accepted);
    const rejected = recipientAddresses(info.rejected);
    // Stream/other test transports have no SMTP acceptance result. Do not
    // manufacture one from requested recipients or a generated envelope.
    const delivery: SmtpDeliveryStatus = {
      ...(accepted !== undefined ? { accepted } : {}),
      ...(rejected !== undefined ? { rejected } : {}),
      ...(accepted !== undefined && rejected !== undefined
        ? { partial: accepted.length > 0 && rejected.length > 0 }
        : {}),
    };

    // Best-effort Sent-folder copy (2.18.0, issue #220): never lets a copy
    // failure affect the send that already succeeded above.
    let copyFields: SentCopyFields = {};
    try {
      // `messageId` MUST be pinned to the one nodemailer actually sent.
      // buildRawMime composes independently, so left to itself MailComposer
      // mints a SECOND, different Message-ID — the archived copy would then
      // carry an id no recipient ever saw. When someone replies, their
      // `In-Reply-To` names the delivered id, which appears nowhere in the
      // Sent mailbox, so the client cannot thread the reply against the
      // message that provoked it. That is the very threading this file
      // already carries `inReplyTo`/`references` to preserve.
      const raw = await buildRawMime({
        ...mailOptions,
        keepBcc: true,
        messageId: info.messageId,
      });
      copyFields = await appendSentCopy(cfg.user, raw, cfg.host);
    } catch (copyError) {
      copyFields = { sentCopy: false, sentCopyError: errText(copyError) };
    }

    return { success: true, messageId: info.messageId, ...delivery, ...copyFields };
  } catch (error) {
    if (submissionAttempted && !definiteSmtpFailure(error)) return unknownSmtpResult(error);
    const detail = error instanceof Error ? error.message : String(error);
    const rejected = recipientAddresses(
      error && typeof error === "object" && "rejected" in error ? error.rejected : undefined
    );
    const tlsHint = requireTLS
      ? ` STARTTLS is required for non-implicit TLS; to explicitly allow plaintext (not recommended), set ${SMTP_ENV.allowPlaintext}=1.`
      : "";
    return {
      success: false,
      error: `SMTP send failed: ${detail}.${tlsHint}`,
      ...(rejected !== undefined ? { rejected } : {}),
    };
  } finally {
    try {
      transporter?.close();
    } catch (error) {
      // Cleanup must not turn an acknowledged submission into a retryable failure.
      console.error(`Failed to close SMTP transport: ${errText(error)}`);
    }
  }
}

/** Submit an already approved MIME snapshot once, without recomposing or filing it.
 * Uses the same recipient/outcome classification as the ordinary SMTP path.
 * The caller owns its independent Sent-copy and revision-checked cleanup steps.
 */
export async function submitRawViaSmtp(
  raw: Buffer,
  envelope: { from: string; to: string[] },
  config: SmtpConfig,
  createTransport: typeof nodemailer.createTransport = nodemailer.createTransport
): Promise<SmtpSendResult> {
  let transporter: ReturnType<typeof createTransport> | undefined;
  let attempted = false;
  try {
    resolveSmtpFrom(envelope.from, config);
    transporter = createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      requireTLS: !config.secure && !config.allowPlaintext,
      auth: { user: config.user, pass: config.pass },
    });
    attempted = true;
    const info = await transporter.sendMail({ raw, envelope });
    const accepted = recipientAddresses(info.accepted);
    const rejected = recipientAddresses(info.rejected);
    return {
      success: true,
      messageId: info.messageId,
      ...(accepted !== undefined ? { accepted } : {}),
      ...(rejected !== undefined ? { rejected } : {}),
      ...(accepted !== undefined && rejected !== undefined
        ? { partial: accepted.length > 0 && rejected.length > 0 }
        : {}),
    };
  } catch (error) {
    if (attempted && !definiteSmtpFailure(error)) return unknownSmtpResult(error);
    const rejected = recipientAddresses(
      error && typeof error === "object" && "rejected" in error ? error.rejected : undefined
    );
    return {
      success: false,
      error: `SMTP send failed: ${errText(error)}`,
      ...(rejected !== undefined ? { rejected } : {}),
    };
  } finally {
    try {
      transporter?.close();
    } catch (error) {
      console.error(`Failed to close SMTP transport: ${errText(error)}`);
    }
  }
}

/** One recipient of a mail-merge batch (mirrors the AppleScript serial path). */
export interface SerialSmtpRecipient {
  email: string;
  variables: Record<string, string>;
}

/** Per-recipient outcome of a serial SMTP send. */
export interface SerialSmtpResult extends SmtpDeliveryStatus {
  email: string;
  success: boolean;
  error?: string;
}

/**
 * Replace every `{{Key}}` token in `template` with the matching value from
 * `variables`. Keys are escaped so regex metacharacters in a key are literal.
 * Mirrors the substitution in {@link AppleMailManager.sendSerialEmail} so the
 * two transports personalize identically.
 */
export function applyPlaceholders(template: string, variables: Record<string, string>): string {
  let out = template;
  for (const [key, value] of Object.entries(variables)) {
    const safeKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`\\{\\{${safeKey}\\}\\}`, "g"), () => value);
  }
  return out;
}

/**
 * Send a personalized mail-merge batch over SMTP — one individual message per
 * recipient (recipients never see each other), with `{{Key}}` placeholders in
 * the subject/body replaced per recipient. Returns a per-recipient result list;
 * a single recipient's failure does not abort the batch.
 *
 * `opts.send` and `opts.sleep` are injectable for tests (no real SMTP / no real
 * delay). The default `sleep` waits `delayMs` (clamped 0–10000) between sends.
 */
export async function sendSerialViaSmtp(
  recipients: SerialSmtpRecipient[],
  subject: string,
  body: string,
  config: SmtpConfig,
  opts: {
    delayMs?: number;
    /** A configured sender identity; validated before the batch starts. */
    from?: string;
    send?: typeof sendViaSmtp;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<SerialSmtpResult[]> {
  const from = resolveSmtpFrom(opts.from, config);
  const send = opts.send ?? sendViaSmtp;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delay = Math.min(Math.max(opts.delayMs ?? 500, 0), 10000);

  const results: SerialSmtpResult[] = [];
  for (let i = 0; i < recipients.length; i++) {
    const r = recipients[i];
    try {
      const res = await send(
        {
          to: [r.email],
          subject: applyPlaceholders(subject, r.variables),
          body: applyPlaceholders(body, r.variables),
          from,
        },
        config
      );
      results.push({
        email: r.email,
        success: res.success,
        error: res.error,
        ...smtpDeliveryFields(res),
      });
    } catch (error) {
      results.push({
        email: r.email,
        ...unknownSmtpResult(error),
      });
    }
    if (delay > 0 && i < recipients.length - 1) {
      await sleep(delay);
    }
  }
  return results;
}
