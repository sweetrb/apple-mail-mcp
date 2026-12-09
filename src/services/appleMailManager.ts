/**
 * Apple Mail Manager
 *
 * Handles all interactions with Apple Mail via AppleScript.
 * This is the core service layer for the MCP server.
 *
 * Architecture:
 * - Text escaping is handled by dedicated helper functions
 * - AppleScript generation uses template builders for consistency
 * - All public methods return typed results (no raw strings)
 * - Error handling is consistent across all operations
 *
 * @module services/appleMailManager
 */

import { spawnSync } from "child_process";
import {
  constants as fsConstants,
  chmodSync,
  existsSync,
  writeFileSync,
  readdirSync,
  unlinkSync,
  copyFileSync,
  renameSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  lstatSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
} from "fs";
import { resolve, join } from "path";
import { homedir } from "os";
import { randomUUID } from "crypto";
import { executeAppleScript, isPermissionDenied } from "@/utils/applescript.js";
import { flagColorName, isGmailHost } from "@/services/imapClient.js";
import { SETUP_HINT } from "@/utils/docsUrls.js";
import { sendSavedDraft as submitSavedDraft } from "@/services/draftSend.js";
import type { SendSavedDraftInput, SendSavedDraftResult } from "@/types.js";

import { parseMimeAttachments, extractMimeAttachment, extractHtmlBody } from "@/utils/mimeParse.js";
import { attachmentNameForms } from "@/utils/attachmentName.js";
import { plausibleDateSent } from "@/utils/headers.js";
import { mailboxNameKey } from "@/utils/mailboxName.js";
import { TemplateStore } from "@/services/templateStore.js";
import {
  StalledMailboxStore,
  STALLED_KEY_SEP,
  STALLED_MAILBOX_TTL_MS,
} from "@/services/stalledMailboxStore.js";
import { materializeAttachments } from "@/utils/attachmentMaterialize.js";
import {
  buildAccountSettingsReadScript,
  buildAccountSettingsWriteScript,
  parseAccountSettings,
  validateAccountSettingsChanges,
  type AccountSettings,
  type AccountSettingsChanges,
} from "@/utils/accountSettings.js";
import {
  FETCH_ATTACHMENT_TOO_LARGE,
  MAX_FETCH_ATTACHMENT_BYTES,
} from "@/utils/attachmentLimits.js";
import { extractAddress, pickSenderAddress, senderGuardScript } from "@/utils/senderAccount.js";
import {
  nativeEditorPreflight,
  insertNativeAuthoredBody,
  attachNativeFiles,
} from "@/services/nativeMailComposer.js";
import {
  ATTACHMENT_SAVE_ROOTS_ENV,
  isProtectedSaveTarget,
  isWithinSaveRoots,
  resolveAttachmentReadPath,
} from "@/utils/attachmentReadPolicy.js";
import { searchContactsDb } from "@/utils/contactsDb.js";
import {
  isEnvelopeIndexEnabled,
  readMessageFromStore,
  searchEnvelopeIndex,
} from "@/utils/envelopeIndex.js";
import { prepareBodySearch } from "@/utils/bodyIndexSync.js";
import { describeScopeGap, isScopeComplete } from "@/utils/bodyIndex.js";
import {
  isAuditEnabled,
  auditSubjectsEnabled,
  auditSnapshotMax,
  auditSnapshotChunk,
  SNAPSHOT_SLICE_ATTEMPTS,
  AUDIT_SNAPSHOT_MAX_ENV,
  classifyCountStatus,
  type CountDelta,
  type AuditPreImage,
  type AuditOutcome,
  type CollateralDiff,
  type DestructiveOpReport,
} from "@/services/auditLog.js";
import type {
  ComposeResult,
  Message,
  MessageContent,
  Mailbox,
  Account,
  Attachment,
  HealthCheckResult,
  MailStats,
  AccountStats,
  BatchOperationResult,
  SyncStatus,
  RecentlyReceivedStats,
  MailRule,
  RuleSpec,
  RuleConditionField,
  RuleConditionOperator,
  AttachmentInput,
  Contact,
  EmailTemplate,
  SerialEmailRecipient,
  SerialEmailResult,
  SearchBackend,
  SearchDiagnostics,
  SearchResult,
  SmartMailbox,
} from "@/types.js";

// =============================================================================
// Search Tuning (issue #24)
// =============================================================================

/**
 * Mailboxes larger than this are skipped during an unscoped (all-mailboxes)
 * search rather than scanned. Apple Mail's AppleScript bridge cannot search a
 * mailbox of this size before the Apple Event timeout fires — empirically even
 * reading the newest 20 messages of a 44k-message Gmail mailbox took ~47s — so
 * attempting it only burns the time budget and yields a misleading empty
 * result. `count of messages` is cheap (Mail keeps it cached), so the guard is
 * effectively free. The skipped mailboxes are reported back to the caller.
 *
 * Override with APPLE_MAIL_MAX_SEARCH_MAILBOX (set to 0 to disable the guard).
 */
function getMailboxScanThreshold(): number {
  const raw = process.env.APPLE_MAIL_MAX_SEARCH_MAILBOX;
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 5000;
}

/**
 * Per-account wall-clock budget (seconds) enforced *inside* the AppleScript so
 * a single account can't consume minutes. Kept comfortably below the osascript
 * process timeout (see searchMessages) so the script exits and reports a
 * partial result rather than being SIGKILLed with no diagnostics.
 */
const SEARCH_ACCOUNT_BUDGET_SECONDS = 30;

/** osascript process timeout for a per-account search (ms). */
const SEARCH_ACCOUNT_TIMEOUT_MS = 45000;

/**
 * Timeout (ms) for READ-ONLY by-id lookups — getMessageById, getMessageContent,
 * getMessageHeaders and getRawSource. These never compose, send or move
 * anything, so unlike the mutation/compose paths (which stay at 60-120s: a
 * retried send/move could duplicate work Mail.app already accepted) there is
 * no duplicate-side-effect risk to a short timeout here.
 *
 * A plain miss or scoped-mailbox hit resolves in well under a second, so
 * anything still running at this point is already pathological — issue #270
 * found a numeric id that hung for the full 60-120s on every read after an
 * AppleScript reply draft was created from it and the original was then moved
 * to Deleted Messages, with no diagnostic beyond a bare timeout. Failing fast
 * with an actionable error beats a long silent stall either way.
 */
const READ_ONLY_BYID_TIMEOUT_MS = 15000;

/**
 * User-facing error for a read-only by-id lookup that hit
 * `READ_ONLY_BYID_TIMEOUT_MS` (#270) — Mail.app's scripting bridge is wedged
 * rather than the id genuinely missing, so point at health-check instead of
 * the ordinary "not found" message.
 */
function timedOutResolvingId(id: string): string {
  return `AppleScript timed out resolving id ${Number(id)} — Mail.app's scripting bridge may be wedged; try health-check.`;
}

/**
 * Same timeout, but on the UNSCOPED cross-mailbox scan (#270). @j5pu showed
 * that this one is usually not a wedged bridge at all: `messages of mb whose id
 * is N` costs ~1s on a 25k-message mailbox, 8-17s on 255k and 10-32s on 794k,
 * so a full scan of a large account simply outlives the timeout — and
 * `health-check` passes right afterwards. Say so, and say what avoids the scan.
 */
function timedOutScanningForId(id: string): string {
  return `AppleScript timed out scanning every mailbox for id ${Number(id)} — the cross-mailbox scan did not finish within ${READ_ONLY_BYID_TIMEOUT_MS / 1000}s (very large mailboxes; if health-check also fails, Mail.app's scripting bridge may be wedged). Pass account + mailbox to read it from one mailbox, or use the message's imap: id from list-messages/search-messages.`;
}

/**
 * Mailboxes larger than this are SKIPPED by the unscoped by-id fallback scan
 * (#270) and named in the not-found error instead — the by-id counterpart of
 * search's `skippedLargeMailboxes` guard (same `count of messages` probe, same
 * "Account / Mailbox (count)" reporting).
 *
 * The value is deliberately higher than search's `APPLE_MAIL_MAX_SEARCH_MAILBOX`
 * (5000): that guard protects a predicate scan over message CONTENT, while an
 * id probe is far cheaper per message. @j5pu's osascript timings put it at
 * ~0.7-1.4s for a 25k-message mailbox, 8-17s for 255k and 10-32s for 794k — so
 * 50k (a few seconds at worst) keeps the ordinary INBOX / Sent / All Mail
 * sizes reachable from a cold index while excluding exactly the archive-sized
 * mailboxes that made a single miss outlive the 15s by-id timeout.
 *
 * Override with APPLE_MAIL_MAX_BYID_SCAN_MAILBOX (0 disables the guard).
 * An explicit `account` + `mailbox` is never subject to it.
 */
export function getByIdScanThreshold(): number {
  const raw = process.env.APPLE_MAIL_MAX_BYID_SCAN_MAILBOX;
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return 50000;
}

/**
 * Wall-clock budget (seconds) for the unscoped by-id scan, enforced INSIDE the
 * AppleScript so the scan stops and reports which part of the store it never
 * reached, rather than being SIGKILLed at READ_ONLY_BYID_TIMEOUT_MS with no
 * diagnostics. Leaves headroom for one in-flight probe of a mailbox just under
 * the size threshold — bounded to BYID_PROBE_TIMEOUT_SECONDS by the per-probe
 * timeout below (#270 follow-up), rather than merely assumed to be short.
 */
const BYID_SCAN_BUDGET_SECONDS = 9;

/**
 * Per-probe cap (seconds) on the unscoped by-id scan's own size-guard
 * `count of messages` call (#270 follow-up, @j5pu). Measured live against a
 * real multi-hundred-thousand-message store: ~5s on a 255k-message mailbox
 * and ~7s on a 794k one (three runs each) — not the "cached by Mail, cheap"
 * cost the original #270 fix assumed. That count runs on EVERY mailbox this
 * walk visits, including ones about to be skipped for size, so without a cap
 * two or three large mailboxes in a row burn through the whole
 * BYID_SCAN_BUDGET_SECONDS window before the per-mailbox budget check — which
 * only runs BETWEEN mailboxes, not while one probe is in flight — ever gets a
 * chance to stop the walk. That pushes the whole scan past
 * READ_ONLY_BYID_TIMEOUT_MS with no graceful diagnostic at all: exactly what
 * @j5pu reproduced in 2 of 2 runs on both getMessageById and getMessageContent
 * (used by get-message and get-thread). `with timeout of` bounds the Apple
 * Event itself: a count that doesn't answer within this many seconds is
 * caught by the surrounding `try` and treated the same as a confirmed
 * over-threshold mailbox — skipped, and reported with its size as "unknown"
 * rather than a real count — instead of being allowed to run unbounded.
 */
const BYID_PROBE_TIMEOUT_SECONDS = 3;

/**
 * Trailer on the unscoped by-id "not found" outcome carrying what the scan did
 * NOT cover: `{BYID_COVERAGE_MARKER}<skipped>{F}<budgetHit>{F}<probeStalled>{F}<unreached>`
 * (F = DIAG_FIELD_SEP). `skipped` is DIAG_ITEM_SEP-separated "Account /
 * Mailbox (count)" entries; `unreached` is DIAG_ITEM_SEP-separated "Account /
 * Mailbox" entries the walk never got to because it stopped early (#270
 * follow-up). The last two fields are absent from pre-2.20.8 scripts.
 */
const BYID_COVERAGE_MARKER = "\x1dCOV\x1d";

/**
 * Prefix (after LOOKUP_ERROR_MARKER) of an unscoped scan that never started
 * because Mail.app did not answer its first, trivially cheap request (the
 * account names) within BYID_PROBE_TIMEOUT_SECONDS — i.e. Mail.app is still
 * busy, typically draining a size count an earlier lookup abandoned (#270
 * follow-up). Walking on would only queue behind it and, worse, could time
 * out SMALL mailboxes' probes and wrongly remember them as stalled.
 */
const BYID_BUSY_MARKER = "\x1dBUSY\x1d";

/**
 * Whole output of a by-id script that found Mail.app not running (#270
 * follow-up, @j5pu). The script checks `application "Mail" is running`
 * BEFORE its `tell`, so a read never launches Mail.app as a side effect —
 * and says so instead of a misleading "not found".
 */
const MAIL_NOT_RUNNING_MARKER = "\x1dNOTRUNNING\x1d";

/** How many not-reached mailboxes a miss names before summarising the rest. */
const UNREACHED_LIST_MAX = 15;

/**
 * Prefix (after LOOKUP_ERROR_MARKER) of a scoped by-id lookup's own miss —
 * `noaccount`, `nomailbox`, `nomessage` or `error:<Mail's text>` — so the caller
 * can tell a definite "not in that mailbox" from a hit, and decide whether falling back
 * to the cross-mailbox scan is appropriate (it is not for an explicit hint).
 */
const SCOPED_MISS_MARKER = "\x1dSCOPED\x1d";

/** Where a by-id lookup was scoped, and whether the caller named it. */
type ByIdLocation = { account: string; mailbox: string; explicit: boolean };

/** User-facing error when a by-id read finds Mail.app not running (#270 follow-up). */
export function mailNotRunningForId(id: string): string {
  return `Mail.app is not running, so message ${Number(id)} could not be looked up by its numeric Mail.app id (this server does not launch Mail.app by itself). Open Mail.app and retry, or use the message's imap: id from list-messages/search-messages, which reads over IMAP without Mail.app.`;
}

/** User-facing error when Mail.app was too busy to start an unscoped scan (#270 follow-up). */
export function mailBusyForId(id: string): string {
  return `Mail.app did not answer within ${BYID_PROBE_TIMEOUT_SECONDS}s, so message ${Number(id)} was not looked up — it is still busy with an earlier request (most often a size count on a very large mailbox that a previous lookup gave up on; Mail.app finishes it regardless). Retry in a little while, or use the message's imap: id from list-messages/search-messages.`;
}

/** "A, B, C, … and N more" */
function summariseList(items: string[], max: number): string {
  if (items.length <= max) return items.join(", ");
  return `${items.slice(0, max).join(", ")} and ${items.length - max} more`;
}

/**
 * Turn the unscoped scan's not-found outcome (the text after
 * LOOKUP_ERROR_MARKER) into the user-facing error. A plain "Message not found"
 * stays as it was; one whose BYID_COVERAGE_MARKER trailer says mailboxes were
 * skipped for size, or the walk stopped early, says so and names them
 * (#270) — the message may well be in one of them, so a flat "not found" would
 * be false. An early stop names the mailboxes it never reached (#270
 * follow-up), so "not found" is never silently partial.
 */
export function describeUnscopedMiss(id: string, raw: string): string {
  const covIdx = raw.indexOf(BYID_COVERAGE_MARKER);
  if (covIdx === -1) return raw.trim();
  const base = raw.slice(0, covIdx).trim();
  const [skippedRaw = "", budgetRaw = "", stalledRaw = "", unreachedRaw = ""] = raw
    .slice(covIdx + BYID_COVERAGE_MARKER.length)
    .split(DIAG_FIELD_SEP);
  const list = (s: string) =>
    s
      .split(DIAG_ITEM_SEP)
      .map((x) => x.trim())
      .filter(Boolean);
  const skipped = list(skippedRaw);
  const unreached = list(unreachedRaw);
  const budgetHit = budgetRaw.trim() === "true";
  const probeStalled = stalledRaw.trim() === "true";
  const incompleteSource = base === "Source lookup incomplete";
  if (
    skipped.length === 0 &&
    !budgetHit &&
    !probeStalled &&
    !(incompleteSource && unreached.length)
  )
    return base;
  const parts = [
    incompleteSource
      ? `Message ${Number(id)} could not be uniquely verified because the scan was incomplete.`
      : `Message ${Number(id)} not found in the mailboxes scanned.`,
  ];
  if (skipped.length > 0) {
    parts.push(
      `Not scanned — too large for a cross-mailbox id scan (over ${getByIdScanThreshold()} messages; APPLE_MAIL_MAX_BYID_SCAN_MAILBOX): ${skipped.join(", ")}.`
    );
  }
  const reach =
    unreached.length > 0
      ? `before reaching: ${summariseList(unreached, UNREACHED_LIST_MAX)}.`
      : "before reaching every mailbox.";
  if (probeStalled) {
    parts.push(
      `The scan stopped early, ${reach} A mailbox's size count did not answer within ${BYID_PROBE_TIMEOUT_SECONDS}s, and Mail.app keeps working on an abandoned count, so anything asked after it would only queue behind it. That mailbox is now remembered and skipped for ${Math.round(STALLED_MAILBOX_TTL_MS / 86400000)} days — retry in a little while to scan the rest.`
    );
  } else if (budgetHit) {
    parts.push(`The scan also stopped after its ${BYID_SCAN_BUDGET_SECONDS}s budget ${reach}`);
  } else if (incompleteSource && unreached.length) {
    parts.push(
      `The scan did not reach or could not search: ${summariseList(unreached, UNREACHED_LIST_MAX)}.`
    );
  }
  parts.push(
    "If the message is in a mailbox that was not scanned, pass account + mailbox to read it from that mailbox directly, or use its imap: id from list-messages/search-messages."
  );
  return parts.join(" ");
}

/** Suffix appended to a skip entry whose probe itself timed out (vs. a confirmed over-threshold count). */
const STALLED_PROBE_SUFFIX = ` (size unknown (count probe exceeded ${BYID_PROBE_TIMEOUT_SECONDS}s))`;

/**
 * Pull "Account\x1fLeafMailboxName" keys out of an unscoped scan's skip list
 * for entries whose `count of messages` probe itself timed out — as opposed
 * to one that answered with a real count over the threshold — so the caller
 * can remember never to probe them again (#270 follow-up). Each raw entry is
 * "Account / Mailbox (size unknown (count probe exceeded Ns))", the mailbox
 * the leaf name (older scripts sent a container-walked path); " / " (spaced)
 * separates the account from it, so splitting on the first " / " and taking
 * the last "/" segment recovers the leaf name the stalled list keys on.
 */
export function extractFreshlyStalledMailboxes(raw: string): string[] {
  const covIdx = raw.indexOf(BYID_COVERAGE_MARKER);
  if (covIdx === -1) return [];
  const [skippedRaw = ""] = raw.slice(covIdx + BYID_COVERAGE_MARKER.length).split(DIAG_FIELD_SEP);
  const out: string[] = [];
  for (const entry of skippedRaw.split(DIAG_ITEM_SEP)) {
    const trimmed = entry.trim();
    if (!trimmed.endsWith(STALLED_PROBE_SUFFIX)) continue;
    const withoutSuffix = trimmed.slice(0, -STALLED_PROBE_SUFFIX.length);
    const sepIdx = withoutSuffix.indexOf(" / ");
    if (sepIdx === -1) continue;
    const account = withoutSuffix.slice(0, sepIdx);
    const path = withoutSuffix.slice(sepIdx + 3);
    const leaf = path.split("/").pop();
    if (account && leaf) out.push(`${account}${STALLED_KEY_SEP}${leaf}`);
  }
  return out;
}

/**
 * Result serialization separators (issue #30).
 *
 * AppleScript emits structured results as delimited strings that TS then splits.
 * The original delimiters were printable triple-pipe tokens, so any field value
 * that itself contained one — a subject, sender, attachment filename, or mailbox
 * name with a triple-pipe in it — shifted every subsequent field and silently
 * corrupted the parse. These are now ASCII control characters
 * (Unit/Record/Group Separator), which mail field values are not SUPPOSED to
 * contain. The same constant is used by the AppleScript emitter (interpolated
 * into the script string) and the TS parser, so the two can never drift.
 *
 * "not supposed to contain" is not "cannot contain" — see
 * `stripStreamDelimiters` / `sanitizeFragment` below.
 */
const GROUP_SEP = "\x1d"; // GS — opens/closes the tag markers built below
const FIELD_SEP = "\x1f"; // US — between fields within a record
const RECORD_SEP = "\x1e"; // RS — between records
const ITEM_SEP = "\x1c"; // FS — between items of a list field (an account's addresses)
const SENT_PREFIX = "sent:"; // compose script success, followed by the sender Mail used
const DRAFT_PREFIX = "draft created:"; // same, for create-draft
const DIAG_MARKER = "\x1dDIAG\x1d"; // GS-wrapped — payload/diagnostics boundary
const DIAG_FIELD_SEP = "\x1dF\x1d"; // between diagnostics fields
const DIAG_ITEM_SEP = "\x1dM\x1d"; // between diagnostics list items
const CONTENT_MARKER = "\x1dCONTENT\x1d"; // subject/plain-text boundary
const MSGID_MARKER = "\x1dMSGID\x1d"; // subject/RFC-Message-ID boundary (get-message content)
const DATES_MARKER = "\x1dDATES\x1d"; // RFC-Message-ID/dates boundary (get-message content, #224)
const HTML_MARKER = "\x1dHTML\x1d"; // plain-text/source boundary
const LOOKUP_ERROR_MARKER = "\x1dERR\x1d"; // GS-wrapped — by-id lookup failure; must not be a bare text prefix because the success payload of the same script leads with the sender-controlled subject
const BATCH_FATAL = "\x1dFATAL\x1d"; // prefix for a whole-batch failure (e.g. bad destination)
const ATTACHMENTS_MARKER = "\x1dATT\x1d"; // leads a found message's attachment list, so an empty list is not a miss
/**
 * Forensic record tags (#155). These ride in the SAME delimited stream as the
 * per-id outcome records, emitted by the SAME AppleScript, so the effect
 * reconciliation and the collateral snapshot cost ZERO extra `osascript`
 * invocations — the single-invocation property from issue #31 is preserved
 * exactly. A tag occupies the field where a record normally carries its 1-based
 * position, and no position can ever be one of these strings, so old and new
 * records coexist unambiguously in one stream.
 *
 * ## Invariant for EVERY emitter into this stream
 *
 * Any value interpolated into a record must first be stripped of GROUP_SEP,
 * RECORD_SEP and FIELD_SEP — `stripStreamDelimiters()` for a value interpolated
 * from TypeScript, `AppleMailManager.sanitizeFragment()` for one read inside the
 * script (a Message-ID, a subject, a `date received`, a mailbox or account name
 * Mail returns at runtime, an error string Mail composed). It holds for the
 * boring records too — outcome, `notfound`, `error:`, "mailbox not found",
 * ambiguity — not only the ones carrying obviously attacker-controlled text.
 * An invariant with exceptions is not an invariant: the next emitter will be
 * copied from whichever one its author happened to read, and one unstripped
 * value is enough to forge a RECON record and fabricate the `over` warning this
 * whole feature exists to produce.
 */
const RECON_TAG = "\x1dRECON\x1d"; // mailbox count before/after one mutation group
const SNAP_TAG = "\x1dSNAP\x1d"; // (id, Message-ID) snapshot of a mailbox
const SNAP_PAIR = "\x1dP\x1d"; // between a snapshot entry's id and Message-ID
const SNAP_ITEM = "\x1dI\x1d"; // between snapshot entries

/**
 * What replaces a stream delimiter found inside a VALUE. A visible, non-empty
 * marker on purpose: a Message-ID that arrives with control characters in it is
 * malformed (RFC 5322 `msg-id` admits no control characters), and the record
 * should say the value was altered rather than quietly hand back a shortened
 * string that looks authentic.
 */
const DELIMITER_REPLACEMENT = "�";

/**
 * Remove the stream's structural bytes from a value that is about to be
 * interpolated into it.
 *
 * The forensic stream carries values that come from INBOUND MAIL — the RFC
 * Message-ID always, the subject under `APPLE_MAIL_MCP_AUDIT_SUBJECTS` — so
 * anyone who can send mail controls those bytes. A Message-ID containing a
 * literal RECORD_SEP followed by a forged `RECON` tag would inject a
 * reconciliation record the operation never emitted, and could therefore
 * fabricate the very `over` warning this instrumentation exists to produce.
 * Reachable only with the audit log on, which is exactly when someone is
 * chasing a real incident and can least afford invented evidence.
 *
 * The AppleScript side does the same thing to the same characters at the source
 * (`AppleMailManager.sanitizeFragment`); this is the TS-side counterpart for
 * values interpolated into the emitter from here (account and mailbox names).
 */
export function stripStreamDelimiters(value: string): string {
  let out = value;
  for (const d of [GROUP_SEP, RECORD_SEP, FIELD_SEP])
    out = out.split(d).join(DELIMITER_REPLACEMENT);
  return out;
}
/**
 * Leading text of the error returned when a bare numeric id can't be pinned to
 * one mailbox. Mail.app ids are per-mailbox and a label store repeats one id
 * across INBOX / "Important" / "All Mail", so a mutation with no recorded
 * source mailbox has no safe target to pick (#152).
 */
const AMBIGUOUS_ID_PREFIX = "Message id ";
/** Same refusal, phrased for the batch path where the id isn't interpolable. */
const AMBIGUOUS_ID_BATCH = "This message id is present in more than one mailbox ";

/**
 * Fixes the sender of `compose` (the reply or forward just created) to the
 * address the original message was sent to: the address of its recipients
 * (to/cc) that belongs to the account the message sits in — or, for a message
 * the user sent, its own From address. When none of its to/cc recipients belongs to that account (a
 * message another account forwarded in, e.g. Elcine delivered to Nopuedomas), the to/cc recipients
 * are matched against every other enabled account, so the reply leaves from the address the sender
 * wrote to. Only then does it fall back to that account's first address. Without it Mail answers
 * from its default sending account, so
 * a mail received in one account was answered from another. Runs inside
 * `findMessageScript`, where `msg` is the original. It fails loudly (the
 * script's own `error:` path) instead of falling back to Mail's default, and
 * reads `sender` back, as the send-email guard does (2.20.13): Mail silently
 * ignores a `set sender` it does not accept.
 *
 * A message in an "On My Mac" mailbox has no account (`account of` its mailbox
 * raises). There the recipients are matched against every enabled account's
 * addresses instead, and with no match the sender is left to Mail, as Mail's own
 * Reply does: there is no receiving account to honour.
 */
const senderFragment = (compose: "theReply" | "theForward", verb: "reply" | "forward"): string =>
  `set _rsAddrs to {}
          set _rsOwn to true
          try
            set _rsAddrs to email addresses of (account of (mailbox of msg))
            set _rsN to count of _rsAddrs
          on error
            set _rsOwn to false
            set _rsAddrs to {}
            repeat with _rsAc in (every account whose enabled is true)
              try
                set _rsAddrs to _rsAddrs & (email addresses of _rsAc)
              end try
            end repeat
          end try
          if _rsOwn and (count of _rsAddrs) is 0 then error "The account this message arrived in has no email address to ${verb} from."
          set _rsFrom to ""
          if _rsOwn then set _rsFrom to (item 1 of _rsAddrs) as text
          set _rsCands to {}
          repeat with _rsR in ((to recipients of msg) & (cc recipients of msg))
            set end of _rsCands to (address of _rsR) as text
          end repeat
          set _rsNrc to count of _rsCands
          try
            set end of _rsCands to (extract address from (sender of msg)) as text
          end try
          set _rsDone to false
          repeat with _rsC in _rsCands
            if not _rsDone then
              repeat with _rsA in _rsAddrs
                if (_rsC as text) is (_rsA as text) then
                  set _rsFrom to (_rsA as text)
                  set _rsDone to true
                  exit repeat
                end if
              end repeat
            end if
          end repeat
          if _rsOwn and not _rsDone then
            repeat with _rsAc in (every account whose enabled is true)
              if not _rsDone then
                try
                  set _rsOther to email addresses of _rsAc
                  repeat with _rsI from 1 to _rsNrc
                    repeat with _rsA in _rsOther
                      if not _rsDone then
                        if ((item _rsI of _rsCands) as text) is (_rsA as text) then
                          set _rsFrom to (_rsA as text)
                          set _rsDone to true
                        end if
                      end if
                    end repeat
                  end repeat
                end try
              end if
            end repeat
          end if
          if _rsFrom is not "" then
            set sender of ${compose} to _rsFrom
            set _rsGot to sender of ${compose} as text
            if not (_rsGot is _rsFrom or _rsGot ends with "<" & _rsFrom & ">") then
              delete ${compose}
              error "Mail.app would ${verb} as " & _rsGot & " instead of " & _rsFrom & ", so nothing was sent or saved."
            end if
          end if`;

/** Native composition must resolve an identity before opening a compose. */
const nativeParentSender = `set _nativeAddresses to {}
  set _nativeOwningAccount to missing value
  try
    set _nativeOwningAccount to account of (mailbox of msg)
  end try
  if _nativeOwningAccount is missing value then
    repeat with _nativeAccount in (every account whose enabled is true)
      set _nativeAddresses to _nativeAddresses & (email addresses of _nativeAccount)
    end repeat
  else
    if enabled of _nativeOwningAccount is false then error "The original message account is disabled; no compose was created."
    set _nativeAddresses to email addresses of _nativeOwningAccount
  end if
  set _nativeMatches to {}
  repeat with _nativeRecipient in ((to recipients of msg) & (cc recipients of msg))
    set _nativeAddress to address of _nativeRecipient as text
    if _nativeAddress is in _nativeAddresses and _nativeAddress is not in _nativeMatches then set end of _nativeMatches to _nativeAddress
  end repeat
  if (count of _nativeMatches) is 0 then
    set _nativeAddress to extract address from (sender of msg)
    if _nativeAddress is in _nativeAddresses then set end of _nativeMatches to _nativeAddress
  end if
  if (count of _nativeMatches) is 1 then
    set _nativeSender to item 1 of _nativeMatches as text
  else if (count of _nativeMatches) is 0 and (count of _nativeAddresses) is 1 then
    set _nativeSender to item 1 of _nativeAddresses as text
  else
    error "Cannot uniquely resolve the native reply/forward sender; no compose was created."
  end if`;

/** Length-prefixed addresses detect any recipient edit without delimiter ambiguity. */
function nativeRecipientFingerprint(message: string): string {
  return `set _nativeRecipients to ""
    repeat with _nativeKind in {"to", "cc", "bcc"}
      set _nativeRecipients to _nativeRecipients & (_nativeKind as text) & ":"
      if (_nativeKind as text) is "to" then
        set _nativeList to to recipients of ${message}
      else if (_nativeKind as text) is "cc" then
        set _nativeList to cc recipients of ${message}
      else
        set _nativeList to bcc recipients of ${message}
      end if
      repeat with _nativeRecipient in _nativeList
        set _nativeAddress to address of _nativeRecipient as text
        set _nativeRecipients to _nativeRecipients & ((length of _nativeAddress) as text) & ":" & _nativeAddress
      end repeat
    end repeat`;
}

/** Preserve even control characters in Mail's original subject on restoration. */
function nativeTextLiteral(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .split(/([\x00-\x1f\x7f])/)
      .map((part) =>
        part.length === 1 && (part.charCodeAt(0) < 32 || part.charCodeAt(0) === 127)
          ? `(character id ${part.charCodeAt(0)})`
          : `"${escapeForAppleScript(part)}"`
      )
      .join(" & ")
  );
}

/**
 * Normalize an RFC 5322 Message-ID for backend-independent matching: trim and
 * drop any surrounding angle brackets. Mail.app's AppleScript `message id`
 * property returns the value bracketless already, but normalize defensively so
 * the surfaced value is consistent regardless of source. Returns "" for a
 * missing/blank value.
 */
function normalizeRfcMessageId(mid: string): string {
  return (mid || "").trim().replace(/^<+/, "").replace(/>+$/, "").trim();
}

/**
 * Record that the account list itself couldn't be read, so an unscoped search or
 * list searched nothing for want of accounts — not because nothing matched (#346).
 * Marks the diagnostics partial and names the failure for `partialCoverageBlock`.
 */
export function noteAccountListFailure(into: SearchDiagnostics, error?: string): void {
  into.partial = true;
  into.notSearchedMailboxes.push(`* / *: could not list accounts (${error ?? "unknown error"})`);
}

/**
 * Merge a per-account SearchDiagnostics into an aggregate (all-accounts) one.
 *
 * Exported for unit testing.
 */
export function mergeSearchDiagnostics(into: SearchDiagnostics, from: SearchDiagnostics): void {
  into.timedOutAccounts.push(...from.timedOutAccounts);
  into.skippedLargeMailboxes.push(...from.skippedLargeMailboxes);
  into.notSearchedMailboxes.push(...from.notSearchedMailboxes);
  if (from.partial) into.partial = true;
  if (from.backendByAccount) {
    into.backendByAccount = { ...into.backendByAccount, ...from.backendByAccount };
  }
}

/**
 * Record which backend answered `account` (#342). A no-op unless the opt-in
 * Envelope Index is enabled, so default-off results are unchanged.
 */
function tagBackend(result: SearchResult, account: string, backend: SearchBackend): SearchResult {
  if (!isEnvelopeIndexEnabled()) return result;
  result.diagnostics.backendByAccount = {
    ...result.diagnostics.backendByAccount,
    [account]: backend,
  };
  return result;
}

/**
 * Split a per-account search payload into its message-list portion and parsed
 * diagnostics. The AppleScript appends a trailer of the form (using the
 * control-character separators defined above):
 *
 *   <messages>{DIAG_MARKER}timedOut=true{DIAG_FIELD_SEP}skipped=Foo (9000){DIAG_ITEM_SEP}{DIAG_FIELD_SEP}notSearched=Bar{DIAG_ITEM_SEP}
 *
 * `skipped`/`notSearched` are DIAG_ITEM_SEP-separated mailbox names, each prefixed
 * with the account name on the way out so the aggregate result is unambiguous.
 *
 * Exported (pure, no Mail.app dependency) for unit testing — this is the logic
 * that turns a swallowed timeout into a visible partial result (issue #24).
 */
export function splitSearchDiagnostics(
  output: string,
  account: string
): { payload: string; diagnostics: SearchDiagnostics } {
  const markerIdx = output.lastIndexOf(DIAG_MARKER);
  const payload = markerIdx >= 0 ? output.slice(0, markerIdx) : output;
  const trailer = markerIdx >= 0 ? output.slice(markerIdx + DIAG_MARKER.length) : "";

  const diagnostics: SearchDiagnostics = {
    partial: false,
    timedOutAccounts: [],
    skippedLargeMailboxes: [],
    notSearchedMailboxes: [],
  };

  if (trailer) {
    const fields = trailer.split(DIAG_FIELD_SEP);
    const getField = (key: string): string => {
      const f = fields.find((x) => x.startsWith(`${key}=`));
      return f ? f.slice(key.length + 1) : "";
    };
    const splitList = (raw: string): string[] =>
      raw
        .split(DIAG_ITEM_SEP)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

    diagnostics.skippedLargeMailboxes = splitList(getField("skipped")).map(
      (mb) => `${account} / ${mb}`
    );
    diagnostics.notSearchedMailboxes = splitList(getField("notSearched")).map(
      (mb) => `${account} / ${mb}`
    );
    if (getField("timedOut") === "true") diagnostics.partial = true;
  }

  if (diagnostics.skippedLargeMailboxes.length > 0 || diagnostics.notSearchedMailboxes.length > 0) {
    diagnostics.partial = true;
  }

  return { payload, diagnostics };
}

// =============================================================================
// Text Processing Utilities
// =============================================================================

/**
 * Escapes text for safe embedding in AppleScript string literals.
 *
 * AppleScript strings use double quotes, so we need to escape:
 * 1. Backslashes (\) - escaped as \\
 * 2. Double quotes (") - escaped as \"
 *
 * @param text - Raw text to escape
 * @returns Text safe for AppleScript string embedding
 */
/**
 * True if `resolvedPath` is one of the save roots or strictly inside one.
 *
 * The roots are the ordinary document folders (Downloads, Desktop, Documents,
 * iCloud Drive, CloudStorage), the temporary directories, and any root named in
 * APPLE_MAIL_MCP_ATTACHMENT_SAVE_ROOTS — see `attachmentSaveRoots`. Uses a
 * path-segment boundary check rather than a bare `startsWith`, which would let a
 * sibling whose name merely shares the prefix slip through (`/tmpevil` vs `/tmp`,
 * audit finding #12). `resolvedPath` must already be absolute.
 */
export function isPathWithinAllowedRoots(
  resolvedPath: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return isWithinSaveRoots(resolvedPath, env);
}

const SAVE_ROOTS_HINT =
  "Save into Downloads, Desktop, Documents, iCloud Drive or a temporary directory, " +
  `or name another root in ${ATTACHMENT_SAVE_ROOTS_ENV}.`;

/** Resolve and validate an attachment save directory and its final output path. */
export function resolveAttachmentSaveTarget(
  savePath: string,
  attachmentName: string,
  env: NodeJS.ProcessEnv = process.env
): { saveDirectory: string; savedPath: string } {
  let saveDirectory: string;
  try {
    // .native returns the on-disk casing, so `~/library/launchagents` cannot
    // dodge the Library rule by respelling a segment on case-insensitive APFS.
    saveDirectory = realpathSync.native(resolve(savePath));
  } catch {
    throw new Error(`Save directory "${savePath}" does not exist`);
  }

  // Both spellings are judged, as on the read side: the path the caller typed
  // and the directory it resolves to.
  if (isProtectedSaveTarget(saveDirectory, env) || isProtectedSaveTarget(resolve(savePath), env)) {
    throw new Error(
      `Save path "${savePath}" is in a protected location (hidden folders, credential stores ` +
        `and Library folders other than iCloud Drive are never written). ${SAVE_ROOTS_HINT}`
    );
  }
  if (!isPathWithinAllowedRoots(saveDirectory, env)) {
    throw new Error(`Save path "${savePath}" is outside allowed directories. ${SAVE_ROOTS_HINT}`);
  }

  const savedPath = resolve(saveDirectory, attachmentName);
  if (!isPathWithinAllowedRoots(savedPath, env)) {
    throw new Error(
      `Output path "${savedPath}" is outside allowed directories. ${SAVE_ROOTS_HINT}`
    );
  }
  if (isProtectedSaveTarget(savedPath, env)) {
    throw new Error(`Output path "${savedPath}" is a protected location (hidden file or folder).`);
  }
  if (existsSync(savedPath)) {
    if (lstatSync(savedPath).isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symbolic link "${savedPath}"`);
    }
    throw new Error(`Refusing to overwrite existing file "${savedPath}"`);
  }

  return { saveDirectory, savedPath };
}

/**
 * Pattern in a raw AppleScript error that indicates an operation Mail.app's
 * scripting interface simply cannot perform on this target — most often a
 * server-side (IMAP / Gmail / Workspace / iCloud / Exchange) mailbox or a draft.
 * Mail throws `AppleEvent handler failed` (-10000) for these; the GUI can do
 * them, the scripting bridge cannot. See issue #42 and the audit doc.
 */
const UNSUPPORTED_APPLESCRIPT_OP = /AppleEvent handler failed|-10000/i;

/**
 * Turn a raw mailbox delete/rename failure into an actionable, non-retryable
 * message when it's the known server-side-mailbox limitation (#42); otherwise
 * return the raw error unchanged.
 *
 * Exported for unit testing.
 */
export function describeMailboxOpError(op: "create" | "delete" | "rename", raw: string): string {
  const trimmed = (raw || "").trim();
  if (UNSUPPORTED_APPLESCRIPT_OP.test(trimmed)) {
    const verb = op.charAt(0).toUpperCase() + op.slice(1);
    return (
      `Mail.app's scripting bridge will not ${op} this mailbox. That covers server-side ` +
      `(IMAP / Gmail / Workspace / iCloud / Exchange) mailboxes, and on current macOS it covers ` +
      `local "On My Mac" mailboxes too — measured 2026-08-16, see #193. ${verb} it in Mail.app ` +
      `directly; for an IMAP-configured account the IMAP path can do it instead. ` +
      `(Mail.app error: ${trimmed})`
    );
  }
  return trimmed || `Failed to ${op} mailbox`;
}

/** Env var to pin the default account (matched by account name or email). */
export const DEFAULT_ACCOUNT_ENV = "APPLE_MAIL_MCP_DEFAULT_ACCOUNT";

/**
 * Choose the account to use when a tool call omits `account`.
 *
 * Priority: explicit `override` (by name or email) → Mail's default-send
 * account *if enabled* → first enabled account → first account → null. The key
 * guarantee (issue #47): a **disabled** account is never chosen implicitly — it
 * can only be selected via an explicit override (deliberate user intent) or as
 * a last resort when no account is enabled. This prevents operations silently
 * landing in a configured-but-disabled account (e.g. an unused iCloud account
 * that's still addressable via AppleScript).
 *
 * Pure/exported for unit testing.
 */
export function chooseDefaultAccount(
  accounts: Account[],
  opts: { override?: string; defaultSendEmail?: string } = {}
): string | null {
  const norm = (s: string): string => s.trim().toLowerCase();
  const override = opts.override?.trim();
  if (override) {
    const o = norm(override);
    const m = accounts.find((a) => norm(a.name) === o || norm(a.email) === o);
    if (m) return m.name; // honor an explicit pin even if that account is disabled
  }
  if (opts.defaultSendEmail) {
    const e = norm(opts.defaultSendEmail);
    const m = accounts.find((a) => norm(a.email) === e);
    if (m && m.enabled) return m.name;
  }
  const firstEnabled = accounts.find((a) => a.enabled);
  if (firstEnabled) return firstEnabled.name;
  return accounts[0]?.name ?? null;
}

export function escapeForAppleScript(text: string): string {
  if (!text) return "";
  // Escape backslash and double-quote for the AppleScript string literal, and
  // strip ASCII control characters. An AppleScript double-quoted literal cannot
  // contain a raw newline, so an interpolated value with a `\n` (or other
  // control char) would terminate the literal early and could inject a
  // statement; stripping them closes that gap (audit finding #10).
  return (
    text
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f]/g, "")
  );
}

/**
 * Escape a message BODY for interpolation into an AppleScript string literal.
 *
 * Same injection defense as {@link escapeForAppleScript} (backslash then quote,
 * in that order), but instead of stripping line breaks it converts CRLF / CR /
 * LF to the two-character sequence `\n` (and tab to `\t`), which AppleScript
 * 2.0+ interprets as a linefeed/tab inside a double-quoted literal. No raw
 * control character ever reaches the emitted literal, so the audit finding #10
 * fix is preserved — but paragraph breaks survive in bodies instead of
 * collapsing into a wall of text. Any remaining control characters are
 * stripped exactly as in the single-line variant.
 *
 * Use ONLY for body/content values. Subjects, addresses, account/mailbox
 * names, paths, queries, and rule expressions must stay on
 * {@link escapeForAppleScript} so they remain single-line.
 */
export function escapeForAppleScriptBody(text: string): string {
  if (!text) return "";
  return (
    text
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\r\n|\r|\n/g, "\\n")
      .replace(/\t/g, "\\t")
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f]/g, "")
  );
}

/**
 * Validates attachment file paths and builds AppleScript commands to attach them.
 *
 * @param attachments - Absolute file paths in the configured read roots
 * @returns AppleScript commands to add attachments, or empty string if none
 * @throws Error if any path is not absolute, readable, regular, or allowlisted
 */
function buildAttachmentCommands(attachments?: string[]): string {
  if (!attachments || attachments.length === 0) return "";
  const readablePaths = attachments.map((filePath) => resolveAttachmentReadPath(filePath));
  let commands = "";
  for (const filePath of readablePaths) {
    const safePath = escapeForAppleScript(filePath);
    commands += `make new attachment with properties {file name:POSIX file "${safePath}"} at after the last paragraph\n`;
  }
  return commands;
}

/** Upper bound on how long a compose script waits for attachments to load. */
const ATTACHMENT_SETTLE_TIMEOUT_S = 15;
/** Extra pause after the attachments are counted, while Mail reads their data. */
const ATTACHMENT_SETTLE_GRACE_S = 1;

/**
 * AppleScript that waits for Mail.app to finish adding attachments to the
 * compose object `msgVar` before it is saved or sent.
 *
 * `make new attachment` returns before Mail has loaded the file into the
 * compose. A `save`/`send` issued straight after it races that load, and the
 * draft (or sent message) silently loses some or all of its attachments while
 * the tool reports success: observed on macOS against an Exchange account,
 * where three requested files came out as two, then none, on identical calls.
 * This polls the compose's attachment count until it reaches `expected` (or
 * the timeout passes), then pauses briefly so the data itself can land.
 * Empty string when there are no attachments, so attachment-free compose
 * scripts are unchanged.
 */
function attachmentSettleBlock(msgVar: string, expected: number): string {
  if (expected <= 0) return "";
  return `
        set attachDeadline to (current date) + ${ATTACHMENT_SETTLE_TIMEOUT_S}
        repeat
          set attachCount to 0
          try
            set attachCount to count of attachments of content of ${msgVar}
          end try
          if attachCount >= ${expected} then exit repeat
          if (current date) > attachDeadline then exit repeat
          delay 0.25
        end repeat
        delay ${ATTACHMENT_SETTLE_GRACE_S}`;
}

/** How long a draft save may take to show up in Drafts before create-draft gives up. */
const DRAFT_SAVE_CONFIRM_TIMEOUT_S = 10;

/**
 * AppleScript that saves the compose `msgVar` as a draft and closes it only
 * once the save has landed in Drafts (#312). Used by create-draft, and by
 * reply/forward with `send: false`.
 *
 * `save` on a visible compose returns before the draft is committed, and a
 * `close` issued straight after it discards the draft while the tool reports
 * success. Live on macOS 27 / Mail 16: create-draft lost 2 of 5, reply 1 of 6
 * and forward 3 of 6 that way (reply/forward compose objects are visible even
 * `without opening window`), and 0 of 5 survived `close saving yes` with no
 * `save` at all.
 *
 * "Landed" means a draft with this subject whose id was not in Drafts before
 * the save. Counting drafts is not enough: once a reply's sender is set, Mail
 * autosaves it before our `save`, and the save then REPLACES that draft under
 * a new id, so the count never grows. A fresh id is the one signal both cases
 * share. If it does not appear within the timeout, the compose is left open
 * rather than closed, so the user still has the draft, and the call fails.
 */
function draftSaveBlock(msgVar: string): string {
  const ids = "id of (messages of drafts mailbox whose subject is draftSubject)";
  return `
        set draftSubject to subject of ${msgVar}
        set priorDraftIds to ${ids}
        save ${msgVar}
        set saveDeadline to (current date) + ${DRAFT_SAVE_CONFIRM_TIMEOUT_S}
        set draftSaved to false
        repeat until draftSaved
          set nowDraftIds to ${ids}
          repeat with draftId in nowDraftIds
            if priorDraftIds does not contain (contents of draftId) then set draftSaved to true
          end repeat
          if not draftSaved then
            if (current date) > saveDeadline then return "error:Mail did not confirm the draft in Drafts within ${DRAFT_SAVE_CONFIRM_TIMEOUT_S}s; its compose window was left open so the draft is not lost."
            delay 0.1
          end if
        end repeat
        close ${msgVar} saving yes`;
}

/** Number of files a `buildAttachmentCommands` string attaches. */
function countAttachmentCommands(commands: string): number {
  return (commands.match(/make new attachment/g) || []).length;
}

/**
 * `tell <msgVar> … end tell` block attaching each file to a reply/forward
 * compose object (#267). Must run after `set content of <msgVar>`, which would
 * otherwise discard the attachment paragraphs. Followed by a wait for the
 * attachments to load (see attachmentSettleBlock). Empty string when no files.
 */
function composeAttachmentBlock(msgVar: string, paths: string[]): string {
  const commands = buildAttachmentCommands(paths);
  return commands
    ? `tell ${msgVar}\n${commands}end tell${attachmentSettleBlock(msgVar, paths.length)}`
    : "";
}

/**
 * AppleScript snippet that converts a date variable named `varName` into a
 * locale-independent numeric string: "YYYY-M-D-H-m-s".
 * Use: set <varName> to date received of msg, then inline this snippet.
 */
function asDateToString(varName: string): string {
  return `((year of ${varName}) as string) & "-" & ((month of ${varName} as integer) as string) & "-" & ((day of ${varName}) as string) & "-" & ((hours of ${varName}) as string) & "-" & ((minutes of ${varName}) as string) & "-" & ((seconds of ${varName}) as string)`;
}

/**
 * AppleScript snippet that converts a date variable `d` into a
 * locale-independent numeric string: "YYYY-M-D-H-m-s".
 * Use: set d to date received of msg, then inline this snippet.
 */
const AS_DATE_TO_STRING = asDateToString("d");

/**
 * AppleScript fragment that reads a bound `msg`'s `date sent` (the `Date:`
 * header) and `date received` (arrival in the mailbox) into `msgDates` as
 * `"<sent>|<received>"`, each in the locale-independent numeric form above or
 * empty when Mail cannot supply it. Each read is individually guarded — a
 * message with no `Date:` header has no `date sent`, and that must not cost the
 * caller the body (#224).
 */
const AS_MESSAGE_DATES_FRAGMENT = `set msgDateSent to ""
                try
                  set d to date sent of msg
                  set msgDateSent to ${AS_DATE_TO_STRING}
                end try
                set msgDateRecv to ""
                try
                  set d to date received of msg
                  set msgDateRecv to ${AS_DATE_TO_STRING}
                end try
                set msgDates to msgDateSent & "|" & msgDateRecv`;

/** Parse the `"<sent>|<received>"` pair AS_MESSAGE_DATES_FRAGMENT emits. */
function parseMessageDates(pair: string): { dateSent?: Date; dateReceived?: Date } {
  const [sent = "", received = ""] = pair.split("|");
  const parse = (v: string): Date | undefined => {
    if (!v.trim()) return undefined;
    const d = parseAppleScriptDate(v.trim());
    return Number.isNaN(d.getTime()) ? undefined : d;
  };
  return { dateSent: parse(sent), dateReceived: parse(received) };
}

/**
 * Build the AppleScript loop that turns a message collection into delimited
 * rows (C1, audit #11). It first tries a *bulk* read — one Apple Event per
 * property for the whole collection (`subject of msgs`, `sender of msgs`, …),
 * ~6 events total instead of ~6 per message — and only on error falls back to
 * the original per-message reads. The per-iteration `try` preserves the
 * malformed-message isolation (#13): one bad message can't abort the batch,
 * and if a bulk read throws (the audit's regression worry) we degrade to the
 * safe per-message path automatically.
 *
 * `date sent` (the `Date:` header) is bulk-read separately (`_sentDates` /
 * `_sentBulkOK`), not folded into the main bulk `try` — a message with no
 * `Date:` header can make the bulk `date sent of _msgs` read throw, and that
 * must not degrade the whole row (id/subject/sender/etc.) to the slow
 * per-message path just because one message lacks a send date. The per-item
 * read is additionally wrapped in its own `try` (same individually-guarded
 * style as {@link AS_MESSAGE_DATES_FRAGMENT}), so a missing `date sent`
 * yields an empty field rather than aborting the row (#224/#234 lineage).
 * Emitted unconditionally as one more field right after the `dateReceived`
 * field, so the row shape stays uniform across all six call sites and
 * `parseMessageList`'s length-based disambiguation just shifts by one.
 *
 * Expects `outputText`, `msgCount` (and, when `dedup`, `seenIds`) already in
 * scope at the call site; appends rows and advances `msgCount` up to `limit`.
 */
function buildMessageRowLoop(opts: {
  collection: string;
  limit: number;
  dedup?: boolean;
  dateFilter?: string;
  trailing?: string;
  /** Honor an `offset` by skipping the first N matched (uses a `skipped` var). */
  offset?: number;
  /** Append a hasAttachments field (counts `mail attachments` per message). */
  withAttachments?: boolean;
}): string {
  const { collection, limit, dedup, dateFilter, trailing = "", offset, withAttachments } = opts;
  const dedupOpen = dedup
    ? `if seenIds does not contain msgId then\n            set end of seenIds to msgId`
    : "";
  const dedupClose = dedup ? `end if` : "";
  const offsetOpen =
    offset !== undefined
      ? `if skipped < ${offset} then\n            set skipped to skipped + 1\n          else`
      : "";
  const offsetClose = offset !== undefined ? `end if` : "";
  const dateOpen = dateFilter
    ? `set msgDate to d\n            if not (${dateFilter}) then\n              -- outside date range; skip\n            else`
    : "";
  const dateClose = dateFilter ? `end if` : "";
  // Read per message, never as `mail attachments of _msgs`: on a list of messages that
  // returns an empty list on current macOS (counts were 1,4,2,2,0,2 one by one and 0 in
  // bulk), which turned every row into hasAttachments:false. Only rows that are kept
  // reach this line, so the cost is one Apple event per returned row.
  const attRow = withAttachments
    ? `
          set msgHasAtt to "false"
          try
            if (count of mail attachments of (item _i of _msgs)) > 0 then set msgHasAtt to "true"
          end try`
    : "";
  const attField = withAttachments ? ` & "${FIELD_SEP}" & msgHasAtt` : "";
  return `
      set _msgs to ${collection}
      set _bulkOK to true
      try
        set _ids to id of _msgs
        set _subjs to subject of _msgs
        set _sndrs to sender of _msgs
        set _dates to date received of _msgs
        set _reads to read status of _msgs
        set _flags to flagged status of _msgs
      on error
        set _bulkOK to false
      end try
      -- Its own try, like the sent dates: a getter that fails on one account type must
      -- not send every other property down the slow per-message path.
      set _flagBulkOK to true
      try
        set _flagColors to flag index of _msgs
      on error
        set _flagBulkOK to false
      end try
      set _sentBulkOK to true
      try
        set _sentDates to date sent of _msgs
      on error
        set _sentBulkOK to false
      end try
      repeat with _i from 1 to (count of _msgs)
        if msgCount >= ${limit} then exit repeat
        try
          if _bulkOK then
            set msgId to (item _i of _ids) as string
          else
            set msgId to id of (item _i of _msgs) as string
          end if
          ${dedupOpen}
          ${offsetOpen}
          if _bulkOK then
            set d to item _i of _dates
          else
            set d to date received of (item _i of _msgs)
          end if
          ${dateOpen}
          if _bulkOK then
            set msgSubject to item _i of _subjs
            set msgSender to item _i of _sndrs
            set msgRead to (item _i of _reads) as string
            set msgFlagged to (item _i of _flags) as string
          else
            set _m to item _i of _msgs
            set msgSubject to subject of _m
            set msgSender to sender of _m
            set msgRead to read status of _m as string
            set msgFlagged to flagged status of _m as string
          end if
          set msgFlagColorRaw to "-1"
          try
            if _bulkOK and _flagBulkOK then
              set msgFlagColorRaw to (item _i of _flagColors) as string
            else
              set msgFlagColorRaw to (flag index of (item _i of _msgs)) as string
            end if
          end try${attRow}
          set msgDateStr to ${AS_DATE_TO_STRING}
          set msgDateSentStr to ""
          try
            if _bulkOK and _sentBulkOK then
              set dSent to item _i of _sentDates
            else
              set dSent to date sent of (item _i of _msgs)
            end if
            set msgDateSentStr to ${asDateToString("dSent")}
          end try
          if msgCount > 0 then set outputText to outputText & "${RECORD_SEP}"
          set outputText to outputText & msgId & "${FIELD_SEP}" & msgSubject & "${FIELD_SEP}" & msgSender & "${FIELD_SEP}" & msgDateStr & "${FIELD_SEP}" & msgDateSentStr & "${FIELD_SEP}" & msgRead & "${FIELD_SEP}" & msgFlagged & "${FIELD_SEP}" & msgFlagColorRaw${trailing}${attField}
          set msgCount to msgCount + 1
          ${dateClose}
          ${offsetClose}
          ${dedupClose}
        end try
      end repeat`;
}

/**
 * Parses a locale-independent date string "YYYY-M-D-H-m-s"
 * produced by the AppleScript snippet above.
 *
 * Falls back to the locale-dependent `as string` format for
 * backwards compatibility, and finally to current date.
 *
 * @param dateStr - Date string from AppleScript
 * @returns Parsed Date, or current date if parsing fails
 */
function parseAppleScriptDate(dateStr: string): Date {
  // Try locale-independent numeric format first: "YYYY-M-D-H-m-s"
  const numParts = dateStr.split("-").map(Number);
  if (numParts.length === 6 && numParts.every((n) => !isNaN(n))) {
    return new Date(
      numParts[0],
      numParts[1] - 1,
      numParts[2],
      numParts[3],
      numParts[4],
      numParts[5]
    );
  }

  // Fallback: try legacy locale-dependent format
  const withoutPrefix = dateStr.replace(/^date\s+/, "");
  const normalized = withoutPrefix.replace(" at ", " ");
  const parsed = new Date(normalized);

  // ⛔ On failure return an INVALID Date, never `new Date()`.
  //
  // This used to fabricate the current time, which is indistinguishable from a
  // real timestamp: a message whose date could not be parsed silently claimed
  // to have arrived *now*. Worse, it made a guard downstream dead code —
  // `parseMessageDates` has always read
  //     Number.isNaN(d.getTime()) ? undefined : d
  // which could never fire, because a fabricated `new Date()` is perfectly
  // valid. So `dateSent` was emitted as today's date rather than omitted
  // (#229, @j5pu: "a value with no relation to the message ... looks like a
  // parse-failure fallback"). An Invalid Date makes the failure detectable,
  // serializes to null in JSON, and turns that guard back into live code.
  // Same principle as the IMAP row fix in 2.19.2: omitted, never invented.
  return isNaN(parsed.getTime()) ? new Date(NaN) : parsed;
}

/**
 * Emits AppleScript that builds a date into the variable `varName` from numeric
 * components.
 *
 * This is locale-independent, unlike `date "May 30, 2026"` string coercion,
 * which AppleScript parses using the system locale. On a non-English locale
 * (e.g. pt_PT) the English month name throws "Invalid date and time (-30720)";
 * because the comparison happens inside the per-message `try` in searchMessages,
 * that error is swallowed and every message is skipped, so the search returns
 * zero results even when matches exist. See issue #15.
 *
 * `day` is reset to 1 before assigning month/year so an existing day-of-month
 * (e.g. 31) cannot overflow into the next month when the month is changed.
 *
 * Exported for unit testing.
 */
export function buildAppleScriptDate(varName: string, d: Date): string {
  return [
    `set ${varName} to current date`,
    `set day of ${varName} to 1`,
    `set year of ${varName} to ${d.getFullYear()}`,
    `set month of ${varName} to ${d.getMonth() + 1}`,
    `set day of ${varName} to ${d.getDate()}`,
    `set hours of ${varName} to ${d.getHours()}`,
    `set minutes of ${varName} to ${d.getMinutes()}`,
    `set seconds of ${varName} to ${d.getSeconds()}`,
  ].join("\n      ");
}

/**
 * Builds an AppleScript command scoped to a specific account.
 */
function buildAccountScopedScript(account: string, command: string): string {
  return `
    tell application "Mail"
      tell account "${escapeForAppleScript(account)}"
        ${command}
      end tell
    end tell
  `;
}

// ---------------------------------------------------------------------------
// Mail's LOCAL store ("On My Mac") — #183
//
// Local mailboxes are NOT children of any `account`; they hang off the
// application. Every enumeration here walked `accounts` → `mailboxes of acct`,
// so local mail was invisible: not listable, not searchable, not addressable.
//
// Measured against a live Mail.app on 2026-08-16 (read-only probe, results on
// issue #183) — these are facts, not assumptions:
//   • `account of <an app-level mailbox>` returns `missing value`. It does not
//     raise, and does not return a bogus object.
//   • `account of <an account mailbox>` correctly names its account, so the
//     ownership filter below cannot mistake one for a local mailbox. That is
//     what stops it double-listing every account mailbox.
//   • App-level `mailboxes` returned ONLY the 4 local mailboxes while the
//     accounts separately held 26 — i.e. no overlap on this backend, so the
//     filter is insurance (POP is untested), not the load-bearing mechanism.
//   • Local mailboxes answer `unread count` and `count of messages` normally.
// ---------------------------------------------------------------------------

/** The synthetic account label the local store is addressed by. */
export const LOCAL_STORE_LABEL = "On My Mac";

/** Names a caller might reasonably use for the local store. */
const LOCAL_STORE_ALIASES = ["on my mac", "on my computer", "local", "local folders"];

/** True when `name` addresses Mail's local store rather than a real account. */
export function isLocalStoreLabel(name: string | undefined): boolean {
  return name !== undefined && LOCAL_STORE_ALIASES.includes(name.trim().toLowerCase());
}

/**
 * Binds `_mbs` to the application-level mailboxes that belong to no account.
 *
 * The `try` wrapper is deliberate belt-and-braces: the live probe says
 * `account of` returns `missing value` here, but a backend that RAISES instead
 * must also be treated as local rather than aborting the whole enumeration.
 * A mailbox whose `account` names something is an account mailbox and is
 * excluded — that exclusion is the only thing standing between this and
 * double-listing every account mailbox on a backend where the two sets overlap.
 */
function localMailboxBindingFragment(): string {
  return `
      set _mbs to {}
      repeat with _m in mailboxes
        set _isLoc to false
        try
          if (account of _m) is missing value then set _isLoc to true
        on error
          set _isLoc to true
        end try
        if _isLoc then set end of _mbs to (contents of _m)
      end repeat`;
}

/**
 * Key for the per-source-mailbox grouping in runBatchOperation.
 *
 * ONE definition, used by both the producer and every consumer. It was two
 * inline template literals with different separators for about an hour, which
 * silently made every reconciliation lookup miss and report `expected: 0` — the
 * exact false-alarm the #155 warning must never produce.
 *
 * The separator is written as the ESCAPE `\u0000`, never as a literal NUL
 * byte. A single raw 0x00 anywhere in this file makes it BINARY to `ripgrep` —
 * which then refuses to search it at all — and to plain `grep`, silently
 * costing everyone their tooling on the largest source file in the repo.
 */
function groupKey(account: string, mailbox: string): string {
  return `${account}\u0000${mailbox}`;
}

/**
 * One representation for a numeric Mail id, whichever side produced it.
 *
 * A Mail id above AppleScript's 2^29 integer range is a REAL there, and
 * `as string` renders it in scientific notation — `999999999` comes back as
 * `"9.99999999E+8"`. TypeScript renders that same id `"999999999"`. Comparing
 * those two strings says "different message".
 *
 * That comparison is what decides `CollateralDiff.unrequested`, so without this
 * a large-id mailbox reports a message the caller EXPLICITLY asked to delete as
 * collateral damage — a fabricated finding, handed to someone mid-incident who
 * is trying to work out what was destroyed. Both sides of the membership test go
 * through here, and so does every id the report surfaces, so the numeric id a
 * caller reads back is the one they passed in.
 *
 * Non-numeric input is returned trimmed and unchanged rather than coerced: an id
 * that will not parse must not silently become `NaN` and collide with every
 * other unparseable id.
 */
function canonicalNumericId(raw: string): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return "";
  const n = Number(trimmed);
  return Number.isFinite(n) ? String(n) : trimmed;
}

/**
 * The `note` on a move whose destination IS the source mailbox, and the reason
 * that mailbox carries `expected: null` / `status: "unknown"` rather than a
 * comparison. Shared by the single-message and the batch path so the two cannot
 * describe the same situation differently.
 */
const SELF_MOVE_NOTE =
  "Destination is the source mailbox, so no message should leave it. What Mail does to the " +
  "count when a message is re-filed into the mailbox it already occupies is unspecified, so " +
  "there is no expected delta to compare against: this mailbox is reported without a " +
  "comparison and is never warned about.";

/**
 * The `note` when the count did not move AT ALL (`unknownReason:
 * "count-did-not-move"`).
 *
 * This is the ordinary reading on a store that flags deletions instead of
 * removing them, and it must keep saying so plainly. Two things it deliberately
 * does NOT do, both of which a previous version got wrong (#155):
 *
 *   - it does not tell the reader to go check a destination. On a flag-only
 *     store the message was never moved, so there is nothing to find, and its
 *     absence reads as "the delete failed" when the delete succeeded;
 *   - it does not suggest retrying. The operation reported success per id, and
 *     a retry on the strength of a count is how one deletes twice.
 */
const COUNT_UNMOVED_NOTE =
  "Mail's count did not move. This is the ordinary reading on a store that flags deletions " +
  'instead of removing them (Gmail label mailboxes and IMAP accounts with "move deleted ' +
  'messages to Trash" off), where the message stays put and the operation still fully ' +
  "succeeded. It can also mean Mail's count simply had not caught up yet. The per-id outcomes " +
  "are what report success; this number is not, so do not retry on the strength of it.";

/**
 * The `note` when the count moved but by less than the operation accounted for
 * (`unknownReason: "count-partial"`).
 *
 * A flag-only store cannot produce this shape — its count does not move at all —
 * so unlike COUNT_UNMOVED_NOTE this one can talk about a lag without being wrong
 * on the commonest benign store.
 */
const COUNT_PARTIAL_NOTE =
  "Mail's count moved by less than this operation accounted for. That is a LOWER BOUND on " +
  "what left, not a count of what left: Mail has been observed reporting a stale count for a " +
  "delete it had already performed (issue #155), and new mail arriving mid-operation reads the " +
  "same way. No claim is made either way. To confirm where the messages went, match them at " +
  'the destination by "date received" plus sender — NOT by the numeric ids you passed, which ' +
  "are renumbered by the move and do not survive it.";

/**
 * Same key discipline for a snapshot entry's (numeric id, Message-ID) identity —
 * including writing the separator as an escape rather than a raw byte. The id
 * half is already canonicalised by `parseSnapshot`, so both phases of a
 * before/after diff key on the same representation.
 */
function snapshotKey(entry: { id: string; messageId: string }): string {
  return `${entry.id}\u0000${entry.messageId}`;
}

/**
 * Cross-check the two halves of the diff for messages that were RENUMBERED
 * rather than having left. (#155)
 *
 * `snapshotKey` is `(numeric id, Message-ID)`. Mail renumbers ids — the reporter
 * established that pre-image ids do not survive a move to Trash — so a message
 * that merely got a new id has a different key in each phase and therefore lands
 * in **both** `disappeared` and `appeared`. Its Message-ID is unchanged in both,
 * which is what makes it identifiable: the RFC Message-ID is the authoritative
 * identity here and the numeric id is not.
 *
 * A message present in both snapshots under the same Message-ID **demonstrably
 * did not leave**, so reporting it as `disappeared` — and, if the caller never
 * named it, as `unrequested` — is a fabricated finding. Removing it is correct
 * regardless of what ultimately explains #155.
 *
 * Two guards stop this inventing pairings of its own:
 *   • an EMPTY Message-ID matches nothing. The snapshot emits one when Mail
 *     would not give it up, and treating "unknown" as an identity would pair
 *     arbitrary messages together.
 *   • a Message-ID seen more than once on either side is skipped as ambiguous.
 *     Duplicates are real (a label store shows one message in several views; a
 *     resend reuses the header), and guessing which of two candidates renumbered
 *     into which would be exactly the unverified causal story this layer must
 *     not tell.
 *
 * ⚠️ This REPORTS a correlation. It does NOT establish that renumbering is the
 * mechanism behind #155's unexplained `over` symptom — that remains unproven,
 * and `runBatchOperation` re-resolving ids after prior mutations argues against
 * it. Read `renumbered` as "these ids changed", and nothing more.
 */
function crossCheckRenumbered(
  disappeared: { id: string; messageId: string }[],
  appeared: { id: string; messageId: string }[]
): { messageId: string; before: string; after: string }[] {
  const index = (
    entries: { id: string; messageId: string }[]
  ): Map<string, { id: string; messageId: string } | null> => {
    const m = new Map<string, { id: string; messageId: string } | null>();
    for (const e of entries) {
      if (!e.messageId) continue;
      // A second sighting poisons the entry permanently: null = ambiguous.
      m.set(e.messageId, m.has(e.messageId) ? null : e);
    }
    return m;
  };
  const gone = index(disappeared);
  const came = index(appeared);
  const out: { messageId: string; before: string; after: string }[] = [];
  for (const [mid, before] of gone) {
    const after = came.get(mid);
    if (!before || !after) continue;
    if (before.id === after.id) continue; // same id: not a renumber
    out.push({ messageId: mid, before: before.id, after: after.id });
  }
  return out;
}

/**
 * Builds an AppleScript command at the application level.
 */
function buildAppLevelScript(command: string): string {
  return `
    tell application "Mail"
      ${command}
    end tell
  `;
}

/**
 * Like buildAppLevelScript, but checks `application "Mail" is running` first —
 * a property test that does NOT launch the app — and returns
 * MAIL_NOT_RUNNING_MARKER instead of entering the `tell` when it is not
 * (#270 follow-up, @j5pu). Without it a by-id read launched Mail.app as a side
 * effect and, with its accounts not yet loaded, reported a misleading plain
 * "not found".
 */
function buildAppLevelScriptIfRunning(command: string): string {
  return guardMailRunning(buildAppLevelScript(command));
}

/** Wrap a whole `tell application "Mail"` script in the not-launching running check. */
function guardMailRunning(script: string): string {
  return `
    if application "Mail" is running then
      ${script}
    else
      return "${MAIL_NOT_RUNNING_MARKER}"
    end if
  `;
}

/**
 * A failed osascript whose error says Mail.app is not running — the raw
 * AppleScript text ("Application isn't running", -600) or its normalised form
 * from executeAppleScript's error mapping. Covers Mail quitting between the
 * running check and the first event.
 */
function looksLikeMailNotRunning(error: string | undefined): boolean {
  if (!error) return false;
  return /application isn't running|\(-600\)|Mail\.app is not responding\. Try opening Mail\.app/i.test(
    error
  );
}

/**
 * Read the output of a compose script: `<prefix><actual sender>` on success,
 * `error:<reason>` when the sender guard refused (nothing sent or saved).
 */
function parseComposeOutput(output: string, prefix: string): ComposeResult {
  const out = output.trim();
  if (out.startsWith(prefix)) return { success: true, from: out.slice(prefix.length) };
  if (out.startsWith("error:")) return { success: false, error: out.slice("error:".length) };
  console.error(`Unexpected compose output: ${out.slice(0, 200)}`);
  return { success: false };
}

/**
 * AppleScript fragment that writes an account-relative mailbox path into
 * `outputVar` by walking the mailbox's container chain. Mail.app exposes an
 * account's `mailboxes` collection recursively, but `name of mailbox` is only
 * the leaf (so Inbox and Archive/Inbox both report "Inbox").
 *
 * Whitelists `mailbox`/`container` rather than blacklisting a terminator:
 * Mail never reports a bare `account` class (it's always a concrete subclass
 * — `imap account`, `exchange account`, etc.), so a blacklist guard is dead
 * code and `container of <account>` raises (-1728). A local-store ("On My
 * Mac") mailbox has the same problem one hop earlier: its `container` is a
 * phantom account reference whose `class of` itself raises. Every accessor
 * that can hit either case is wrapped in its own `try`, so a future Mail
 * change degrades to the leaf name instead of emptying the walk.
 */
function mailboxPathFragment(mailboxVar: string, outputVar: string): string {
  return `
        set ${outputVar} to name of ${mailboxVar}
        set _pathParent to missing value
        try
          set _pathParent to container of ${mailboxVar}
        end try
        repeat while _pathParent is not missing value
          set _parentClass to missing value
          try
            set _parentClass to class of _pathParent
          end try
          if _parentClass is not mailbox and _parentClass is not container then exit repeat
          set ${outputVar} to (name of _pathParent) & "/" & ${outputVar}
          set _pathNext to missing value
          try
            set _pathNext to container of _pathParent
          end try
          set _pathParent to _pathNext
        end repeat`;
}

/**
 * AppleScript fragment binding `outputVar` to the single mailbox in
 * `collExpr` (a mailbox-collection expression — e.g. `mailboxes of account
 * "X"`, or the bare `mailboxes`/`_mbs` already in scope inside an
 * account-scoped `tell`) whose container-walked canonical path equals
 * `path`. The flat `mailbox "X"` addressing form only matches by leaf name,
 * so it can't find a nested destination once `resolveMailbox` starts
 * returning compound paths like "Archive/Inbox". `outputVar` is left
 * `missing value` when nothing matches.
 *
 * Working out a mailbox's path walks its containers, several Apple events each,
 * so walking all of them costs ~100 ms per mailbox (an iCloud account with 119
 * mailboxes spent ~12 s on every call). `hintIndex` is the 1-based position the
 * target had in the cached path list (same order as `collExpr`): that one
 * mailbox is checked first, by path, and the full walk runs only when it does
 * not match (the list changed since it was cached).
 */
/**
 * AppleScript that forces Mail to write its rules to disk (#400).
 *
 * Mail keeps `enabled` flips and rule deletions only in memory and writes the
 * rules file when some rule's *name* changes, so without this the change is
 * silently undone on the next Mail quit or reboot. Renames the first surviving
 * rule away and straight back, restoring the original name even when the
 * second rename fails. Best-effort: an error here never fails the tool call.
 * Must run inside a `tell application "Mail"` block, after the change.
 */
export function ruleFlushFragment(): string {
  return `
        try
          if (count of rules) > 0 then
            set _flushName to name of rule 1
            set _flushTmp to _flushName & " (saving)"
            set name of rule 1 to _flushTmp
            delay 1
            set name of (first rule whose name is _flushTmp) to _flushName
          end if
        on error
          try
            set name of (first rule whose name is _flushTmp) to _flushName
          end try
        end try`;
}

function mailboxLookupFragment(
  collExpr: string,
  path: string,
  outputVar: string,
  hintIndex?: number
): string {
  const safePath = escapeForAppleScript(path);
  const hint =
    hintIndex === undefined
      ? ""
      : `
        try
          set _mbc to item ${hintIndex} of (${collExpr})
          set _mbcPath to ""
          ${mailboxPathFragment("_mbc", "_mbcPath")}
          ignoring case
            if _mbcPath is "${safePath}" then set ${outputVar} to _mbc
          end ignoring
        end try`;
  const walk = `
        repeat with _mbc in (${collExpr})
          set _mbcPath to ""
          ${mailboxPathFragment("_mbc", "_mbcPath")}
          ignoring case
            if _mbcPath is "${safePath}" then
              set ${outputVar} to _mbc
              exit repeat
            end if
          end ignoring
        end repeat`;
  return `
        set ${outputVar} to missing value${hint}${
          hintIndex === undefined
            ? walk
            : `
        if ${outputVar} is missing value then${walk}
        end if`
        }`;
}

/**
 * Common mailbox name variations across different account types.
 * Maps normalized (lowercase) names to possible actual names.
 */
const MAILBOX_ALIASES: Record<string, string[]> = {
  inbox: ["INBOX", "Inbox", "inbox"],
  sent: ["Sent", "Sent Items", "Sent Messages", "SENT", "sent"],
  drafts: ["Drafts", "DRAFTS", "drafts", "Draft"],
  trash: ["Trash", "Deleted Items", "Deleted Messages", "TRASH", "trash"],
  junk: ["Junk", "Junk Email", "Spam", "JUNK", "junk"],
  archive: ["Archive", "ARCHIVE", "archive", "All Mail"],
};

function mailboxLeaf(path: string): string {
  return path.split("/").at(-1) ?? path;
}

/**
 * Resolve a user-supplied mailbox reference against canonical mailbox paths.
 * Exact paths win, which intentionally makes "Inbox" select the top-level
 * mailbox even when Archive/Inbox also exists. Legacy leaf names remain valid
 * only when they identify one mailbox; otherwise the caller gets the candidate
 * paths rather than an arbitrary folder.
 * Explicit compose sources set exactPathOnly: a disappeared canonical path
 * must not resolve to a different mailbox through an alias or a unique leaf.
 */
export function resolveAppleMailboxPath(
  mailbox: string,
  actualPaths: readonly string[],
  exactPathOnly = false
): string {
  if (actualPaths.length === 0) return mailbox;

  const candidates = [
    mailbox,
    ...(exactPathOnly ? [] : (MAILBOX_ALIASES[mailbox.toLowerCase()] ?? [])),
  ];
  const ambiguous = (matches: string[]): Error => {
    const sorted = [...new Set(matches)].sort();
    const paths = sorted.map((path) => `"${path}"`).join(" and ");
    // #253: NFC/NFD (or case) twins look identical; "full path" can't help.
    const twins = new Set(sorted.map(mailboxNameKey)).size === 1;
    const hint = twins
      ? " They differ only in letter case or Unicode normalization (precomposed vs decomposed accents), so no typed name can tell them apart. Rename one of them."
      : " Pass the full path.";
    return new Error(`Mailbox "${mailbox}" is ambiguous — it matches ${paths}.${hint}`);
  };
  for (const candidate of candidates) {
    const exact = actualPaths.find((path) => path === candidate);
    if (exact) return exact;
    // Case- and normalization-insensitive (#253): a typed precomposed "é"
    // (NFC) must find a mailbox Mail/iCloud stored decomposed (NFD), and the
    // stored spelling is what gets returned and addressed.
    const key = mailboxNameKey(candidate);
    const folded = [...new Set(actualPaths.filter((path) => mailboxNameKey(path) === key))];
    if (folded.length === 1) return folded[0];
    if (folded.length > 1) throw ambiguous(folded);
  }

  if (exactPathOnly) return mailbox;

  for (const candidate of candidates) {
    const key = mailboxNameKey(candidate);
    const leafMatches = [
      ...new Set(actualPaths.filter((path) => mailboxNameKey(mailboxLeaf(path)) === key)),
    ];
    if (leafMatches.length === 1) return leafMatches[0];
    if (leafMatches.length > 1) throw ambiguous(leafMatches);
  }

  return mailbox;
}

/**
 * The mailbox names (as `list-mailboxes` reports them) that hold a Gmail-style
 * account's actually-received mail. On Gmail/Google-Workspace accounts the
 * literal "INBOX" mailbox that Mail.app exposes is a virtual shell that holds
 * ~0 messages — real inbox mail lives under the "All Mail" (`\All`) and
 * "Important" (`\Important`) special mailboxes (nested in Mail.app's `[Gmail]`
 * container, so they DON'T resolve by a flat `mailbox "All Mail"` lookup and
 * must be found by iterating and matching `name of mb`). "All Mail" is the
 * superset that contains every inbox message, so scoping/scanning "INBOX" to
 * this set makes scoped search/get-thread/stats see the same mail an unscoped
 * call reports. See BUG A / issue: Gmail virtual-INBOX handling.
 */
const GMAIL_INBOX_MAILBOXES = ["All Mail", "Important"] as const;

/** Lowercased names that a caller might use to mean "the inbox". */
const INBOX_SCOPE_NAMES = new Set(["inbox"]);

/** True when `mailbox` (case-insensitively) refers to the inbox. */
function isInboxScope(mailbox: string): boolean {
  return INBOX_SCOPE_NAMES.has(mailbox.trim().toLowerCase());
}

/**
 * Apply the Gmail workaround only when Mail reports a Gmail receiving server.
 * Other providers, including Proton, can also expose an "All Mail" mailbox;
 * its mere presence does not make that mailbox an alias for their INBOX.
 * If the host is unavailable, retain the explicitly requested INBOX scope.
 */
function gmailReceivingMailboxes(
  mailboxNames: readonly string[],
  serverHost: string | undefined
): string[] | null {
  if (!isGmailHost(serverHost)) return null;
  const lower = mailboxNames.map((n) => mailboxLeaf(n).toLowerCase());
  if (!lower.includes("all mail")) return null;
  const present = GMAIL_INBOX_MAILBOXES.filter((want) => lower.includes(want.toLowerCase()));
  return present.length > 0 ? present : null;
}

/**
 * AppleScript literal list of quoted, lowercased mailbox names, e.g.
 * `{"all mail", "important"}` — for a case-insensitive `name of mb` membership
 * test inside a generated script.
 */
function appleScriptLowerNameList(names: readonly string[]): string {
  return "{" + names.map((n) => `"${escapeForAppleScript(n.toLowerCase())}"`).join(", ") + "}";
}

// =============================================================================
// Apple Mail Manager Class
// =============================================================================

/**
 * Manager class for Apple Mail operations.
 *
 * Provides methods for:
 * - Reading and searching messages
 * - Sending emails
 * - Managing mailboxes
 * - Listing accounts
 *
 * All operations are synchronous since they rely on AppleScript
 * execution via osascript. Error handling is consistent: methods
 * return null/false/empty-array on failure rather than throwing.
 */
export interface SearchConditionFilters {
  query?: string;
  from?: string;
  subject?: string;
  isRead?: boolean;
  isFlagged?: boolean;
  /** Apple's 0-6 flag-color palette index (see FLAG_COLOR_INDEX in index.ts),
   *  already resolved from the caller's color name before reaching here, same
   *  convention as flagMessage/batchFlagMessages's colorIndex (#286). */
  flagColorIndex?: number;
}

/**
 * Build the AppleScript `whose` clause for searchMessages from a filter set.
 *
 * - `query` is a subject-OR-sender substring match, parenthesized so it groups
 *   correctly when ANDed with other filters.
 * - `from` and `subject` are substring matches (`sender`/`subject` contains).
 * - `isRead` / `isFlagged` are boolean status checks.
 * - Returns "" when no filters are set. Every interpolated value is escaped.
 *
 * Exported for unit testing: the bug this addresses (filters declared in the
 * tool schema but silently dropped) lived in this logic, so it gets direct
 * coverage independent of Mail.app.
 */
export function buildSearchCondition(filters: SearchConditionFilters): string {
  const { query, from, subject, isRead, isFlagged, flagColorIndex } = filters;
  const conditions: string[] = [];
  if (query) {
    const safeQuery = escapeForAppleScript(query);
    conditions.push(`(subject contains "${safeQuery}" or sender contains "${safeQuery}")`);
  }
  if (from) {
    conditions.push(`sender contains "${escapeForAppleScript(from)}"`);
  }
  if (subject) {
    conditions.push(`subject contains "${escapeForAppleScript(subject)}"`);
  }
  if (typeof isRead === "boolean") {
    conditions.push(`read status is ${isRead ? "true" : "false"}`);
  }
  if (typeof isFlagged === "boolean") {
    conditions.push(`flagged status is ${isFlagged ? "true" : "false"}`);
  }
  // `flag index` is -1 for an unflagged message (or one flagged with Mail's
  // plain default, no explicit color), so this alone is a complete color
  // filter — no separate `flagged status is true` needed (#286). Validated to
  // 0-6 by the schema layer (FLAG_COLOR_INDEX) and a number, so safe to
  // interpolate, same reasoning as flagOperation's colorIndex below.
  if (typeof flagColorIndex === "number") {
    conditions.push(`flag index is ${flagColorIndex}`);
  }
  return conditions.length > 0 ? `whose ${conditions.join(" and ")}` : "";
}

export class AppleMailManager {
  /** Preview or submit the exact approved stored MIME; no AppleScript fallback. */
  sendSavedDraft(input: SendSavedDraftInput): Promise<SendSavedDraftResult> {
    return submitSavedDraft(input);
  }
  /**
   * Default account used when no account is specified.
   */
  private defaultAccount: string | null = null;

  /**
   * TTL cache for expensive AppleScript queries that rarely change.
   * Caches account list and per-account mailbox names to avoid
   * redundant AppleScript roundtrips on every tool call.
   */
  private cache = {
    accounts: null as { data: Account[]; expiry: number } | null,
    mailboxNames: new Map<
      string,
      { data: string[]; expiry: number; receivingServerHost?: string }
    >(),
    /** Account name → Mail account id (the host part of its mailbox URLs). */
    accountIds: null as { data: Map<string, string>; expiry: number } | null,
  };

  /** Cache TTL in milliseconds (60 seconds). */
  private readonly CACHE_TTL_MS = 60_000;

  /**
   * Last AppleScript transport error from an account/count read, or null when the
   * last one succeeded. Lets a tool report "the transport failed" instead of
   * presenting a fallback zero/empty as a real answer. (#130)
   */
  private lastAccountsError: string | null = null;

  /**
   * Same, for the mailbox listing — read via `listMailboxesChecked()`. Kept
   * separate from `lastAccountsError` so a failed mailbox read on one account
   * can't be misread as the account enumeration having failed. (#135)
   */
  private lastMailboxesError: string | null = null;

  /**
   * Remembers where each message id was last seen: id → {account, mailbox}.
   *
   * Mail.app numeric message ids are unique *per mailbox*, and by-id fetches
   * (getMessageContent/getRawSource) otherwise have to linear-scan every mailbox
   * of every account probing `whose id is N`. On a real multi-account setup that
   * is 700+ mailboxes; a message in a late-iterated folder (e.g. a large "Sent
   * Items") isn't reached before the AppleScript timeout fires, so the fetch
   * returns a false "not found" (only INBOX ids, reached early, worked). Every
   * search/list/by-id result records its id→location here so a subsequent fetch
   * opens the one right mailbox directly. A stale entry (message moved by
   * another client) misses, is EVICTED, and the read falls back to the bounded
   * cross-mailbox scan — see `resolveScopedById` (#270).
   */
  private idLocationIndex = new Map<string, { account: string; mailbox: string }>();

  /**
   * "Account\x1fLeafMailboxName" pairs whose `count of messages` size-guard
   * probe has previously exceeded BYID_PROBE_TIMEOUT_SECONDS (#270 follow-up,
   * @j5pu). The 3s `with timeout of` wrapper only stops the SERVER's script
   * from waiting — Mail.app handles Apple events one at a time and keeps
   * running the abandoned count to completion regardless, so re-probing the
   * same mailbox on the next call doesn't just waste its own 3s, it queues
   * behind whatever is still draining inside Mail.app. Once a mailbox has
   * demonstrated this, the unscoped scan skips the probe for it entirely —
   * no `count of messages` call at all — straight to "size unknown,
   * previously timed out". Keyed on the leaf mailbox name (not the
   * container-walked path `mailboxPathFragment` builds for display), matched
   * against names the scan prefetches once per account, so checking it costs
   * no Apple event per mailbox visited. Persisted across restarts and shared
   * between server processes, with a 7-day TTL (see StalledMailboxStore).
   */
  private stalledMailboxes = new StalledMailboxStore();

  /** Error from the most recent numeric message read, if it was refused. */
  private lastMessageLookupError: string | undefined;

  /** Cap on the id→location index so a long-lived process can't grow unbounded. */
  private readonly ID_LOCATION_MAX = 5000;

  /** Record (or refresh) where a message id lives, evicting oldest when full. */
  private rememberLocation(id: string, account: string, mailbox: string): void {
    if (!id || !account || !mailbox) return;
    // Re-insert to keep Map insertion order ~ recency for simple FIFO eviction.
    if (this.idLocationIndex.has(id)) this.idLocationIndex.delete(id);
    this.idLocationIndex.set(id, { account, mailbox });
    if (this.idLocationIndex.size > this.ID_LOCATION_MAX) {
      const oldest = this.idLocationIndex.keys().next().value;
      if (oldest !== undefined) this.idLocationIndex.delete(oldest);
    }
  }

  /** Where a message id was last listed/searched from, if we've seen it. */
  private locationFor(id: string): { account: string; mailbox: string } | undefined {
    return this.idLocationIndex.get(String(id));
  }

  /**
   * Publicly record where a message id lives.
   *
   * The index fills itself from list/search results, but that is per-process
   * state: a caller that carried ids across a process boundary (a stored triage
   * list, a scheduled job resuming) starts with an empty index, so every id is
   * "unlocated" and a label-store id gets refused as ambiguous. Registering the
   * known location restores scoped resolution.
   */
  noteMessageLocation(id: string, account: string, mailbox: string): void {
    this.rememberLocation(id, account, mailbox);
  }

  /** Consume the most recent read refusal so the tool layer can preserve it. */
  consumeLastMessageLookupError(): string | undefined {
    const error = this.lastMessageLookupError;
    this.lastMessageLookupError = undefined;
    return error;
  }

  /**
   * AppleScript fragment resolving `account` + `mailbox` into `_tmb`, leaving
   * `_tmb` as `missing value` when it can't be pinned down. Exact-name match
   * only, and a name matching more than one mailbox resolves to nothing rather
   * than guessing — the same rule the move destination already applies.
   */
  private resolveMailboxFragment(account: string, mailbox: string, exactPathOnly = false): string {
    const resolved = this.resolveMailbox(mailbox, account, exactPathOnly);
    if (isLocalStoreLabel(account)) {
      // Local mailboxes live at the application level, not under an account.
      // Count canonical-path matches so duplicate local names cannot silently
      // select the wrong source message.
      return `${localMailboxBindingFragment()}
        set _tmb to missing value
        set _mbM to {}
        repeat with _m in _mbs
          set _mPath to ""
          ${mailboxPathFragment("_m", "_mPath")}
          ignoring case
            if _mPath is "${escapeForAppleScript(resolved)}" then set end of _mbM to _m
          end ignoring
        end repeat
        if (count of _mbM) is 1 then set _tmb to item 1 of _mbM`;
    }
    return `
        set _tmb to missing value
        set _acctM to {}
        repeat with _a in accounts
          if (name of _a) is "${escapeForAppleScript(account)}" then set end of _acctM to _a
        end repeat
        if (count of _acctM) is 1 then
          set _mbM to {}
          repeat with _m in (mailboxes of (item 1 of _acctM))
            set _mPath to ""
            ${mailboxPathFragment("_m", "_mPath")}
            ignoring case
              if _mPath is "${escapeForAppleScript(resolved)}" then set end of _mbM to _m
            end ignoring
          end repeat
          if (count of _mbM) is 1 then set _tmb to item 1 of _mbM
        end if`;
  }

  // ===========================================================================
  // Destructive-operation forensics (#155)
  // ===========================================================================

  /**
   * What the last destructive operation observed about its own effect.
   *
   * Read once, by the tool layer, immediately after the call — every
   * AppleScript path in this class is synchronous (`spawnSync`), so there is no
   * await between the mutation and the read and no other operation can land in
   * between.
   *
   * ## Lifetime (one rule, no exceptions)
   *
   * The report belongs to the MOST RECENT message mutation, whatever it was.
   * `beginMutation()` clears it at the start of EVERY message mutation —
   * destructive or not, instrumented or not — and `consumeLastForensics()`
   * clears it on read. So the only two answers a caller can get are "the report
   * for the call I just made" and `undefined`; a mutation that produces no
   * report can never hand back the previous one's.
   *
   * It used to be cleared only by the instrumented paths, which left
   * `batch-mark-as-read` returning the preceding `batch-delete-messages`'
   * evidence if nobody had consumed it.
   */
  private lastForensics: DestructiveOpReport | undefined;

  /**
   * Start of a message mutation: invalidate whatever the previous one observed.
   *
   * Called by every single-message mutation (via `findMessageScript`), by
   * `moveMessage` (which builds its own script) and by `runBatchOperation`.
   */
  private beginMutation(): void {
    this.lastForensics = undefined;
  }

  /** Take (and clear) the forensic report for the destructive op just run. */
  consumeLastForensics(): DestructiveOpReport | undefined {
    const r = this.lastForensics;
    this.lastForensics = undefined;
    return r;
  }

  /**
   * AppleScript that reads a mailbox's message count into `varName`, leaving
   * `-1` when Mail will not answer. Two Apple Events per mutation group, inside
   * the script that is already running: no extra `osascript`.
   */
  private countFragment(varName: string, mbVar = "_tmb"): string {
    return `
        set ${varName} to -1
        try
          set ${varName} to (count of messages of ${mbVar})
        end try`;
  }

  /**
   * AppleScript that strips the stream's structural bytes out of `varName`,
   * in place, before it is appended to the record stream.
   *
   * This is the source-side half of the defence described on
   * `stripStreamDelimiters`: the values that go into a pre-image or a snapshot
   * (RFC Message-ID, `date received`, subject, mailbox and account names) are
   * attacker-influenced — a Message-ID is whatever the sender put in the
   * header — and a crafted one containing a RECORD_SEP plus a forged `RECON`
   * tag would otherwise inject a reconciliation record, fabricating an `over`
   * warning on an operation that did exactly the right thing.
   *
   * One pass: AppleScript accepts a LIST of text item delimiters when splitting
   * and uses the first when joining, so all three characters are replaced in a
   * single `text items` round trip. Verified with `osascript` directly.
   *
   * Deliberately distinct variable names (`_zTid`, `_zParts`) — AppleScript
   * identifiers are case-insensitive, so `_stid` would be the same variable as
   * the snapshot fragment's `_sTid`.
   */
  private sanitizeFragment(varName: string, indent = "        "): string {
    return `
${indent}set _zTid to AppleScript's text item delimiters
${indent}set AppleScript's text item delimiters to {"${GROUP_SEP}", "${RECORD_SEP}", "${FIELD_SEP}"}
${indent}set _zParts to text items of ${varName}
${indent}set AppleScript's text item delimiters to "${DELIMITER_REPLACEMENT}"
${indent}set ${varName} to _zParts as string
${indent}set AppleScript's text item delimiters to _zTid`;
  }

  /**
   * AppleScript emitting one `error:` outcome record into `_out`, with the
   * runtime error text sanitised first.
   *
   * Mail composes that text, and it routinely quotes back a mailbox or message
   * property, so it is a runtime-read value like any other — the same invariant
   * that covers the Message-ID and the snapshot covers it. `_zErr` (not `_e`)
   * because `sanitizeFragment` rewrites its variable in place and the handler's
   * own binding should be left alone.
   */
  private errorEmit(indent: string): string {
    return `${indent}set _zErr to (_e as string)${this.sanitizeFragment("_zErr", indent)}
${indent}set _out to _out & (_idx as string) & "${FIELD_SEP}error:" & _zErr & "${RECORD_SEP}"`;
  }

  /** AppleScript emitting one RECON record into `_out`. */
  private reconEmit(
    acctExpr: string,
    mbExpr: string,
    beforeVar: string,
    afterVar: string,
    posExpr = '""'
  ): string {
    return `
        set _out to _out & "${RECON_TAG}${FIELD_SEP}" & ${acctExpr} & "${FIELD_SEP}" & ${mbExpr} & "${FIELD_SEP}" & (${beforeVar} as string) & "${FIELD_SEP}" & (${afterVar} as string) & "${FIELD_SEP}" & ${posExpr} & "${RECORD_SEP}"`;
  }

  /**
   * RECON emission for the unlocated paths, where the account and mailbox names
   * are read from Mail at runtime (`_uacct`, `mailbox of _msg`) instead of being
   * interpolated as literals from here — so they get the same delimiter
   * stripping the literal paths get in TypeScript.
   *
   * Emits the canonical container-walked path, not the leaf — otherwise
   * `Inbox` and `Archive/Inbox` collapse into the same RECON record, and the
   * forensics comparison that reads it back (`sameMailbox` in
   * `recordSingleForensics`/the batch path) can be handed an ambiguous leaf.
   */
  private reconEmitFromMessage(
    beforeVar: string,
    afterVar: string,
    posExpr = '""',
    indent = "          "
  ): string {
    return `set _umbName to ""
${indent}try
${mailboxPathFragment("_umb", "_umbName")}
${indent}end try${this.sanitizeFragment("_uacct", indent)}${this.sanitizeFragment("_umbName", indent)}${this.reconEmit("_uacct", "_umbName", beforeVar, afterVar, posExpr)}`;
  }

  /**
   * AppleScript capturing every (numeric id, RFC Message-ID) pair in a mailbox
   * into a SNAP record — the before/after pair the collateral diff subtracts.
   *
   * Empty string when the audit log is off or the snapshot is disabled, so the
   * whole layer costs literally nothing by default. The property reads are BULK
   * (`id of messages i thru j of mb`) — two Apple Events per SLICE rather than
   * two per message — and the joining is pure in-memory AppleScript.
   *
   * ## Why it is sliced rather than one whole-mailbox read (#176)
   *
   * This used to be a single `id of messages of mb` pair. When Mail declined
   * that request the entire snapshot came back `unavailable`, and the cost of
   * the request grows with the mailbox — so the one mechanism that can attribute
   * an unrequested departure was least reliable exactly when the batch and the
   * mailbox, and therefore the blast radius, were largest. That correlation was
   * the defect, not any individual failure.
   *
   * Now the mailbox is read in `APPLE_MAIL_MCP_AUDIT_SNAPSHOT_CHUNK`-sized
   * slices; each slice is retried once on its own; and a slice that still will
   * not read costs only its own range. The unreadable ranges are emitted in
   * their own field, so the diff can report a PARTIAL snapshot that names its
   * own gap instead of an all-or-nothing `unavailable`.
   *
   * Above `APPLE_MAIL_MCP_AUDIT_SNAPSHOT_MAX` messages the snapshot is skipped,
   * and the skip is EMITTED as a record with its reason. A silently skipped
   * snapshot would read as "nothing collateral happened".
   *
   * Caveat recorded in the docs: `(id of msg) as string` renders a Mail id above
   * AppleScript's 2^29 integer range in scientific notation. The Message-ID is
   * the authoritative key in this record for exactly that reason; the numeric id
   * is a convenience — and it is put back into decimal form by
   * `canonicalNumericId` in `parseSnapshot`, because the raw exponential string
   * would otherwise fail the `unrequested` membership test and name a REQUESTED
   * message as collateral.
   */
  private snapshotFragment(
    phase: "before" | "after",
    acctExpr: string,
    mbExpr: string,
    countVar: string,
    mbVar = "_tmb"
  ): string {
    const max = auditSnapshotMax();
    if (!isAuditEnabled() || max <= 0) return "";
    const chunk = auditSnapshotChunk();
    return `
        set _sStatus to "ok"
        set _sPayload to ""
        set _sMiss to ""
        set _sPairs to {}
        set _sChunk to ${chunk}
        -- The mailbox's MEASURED length, emitted only when it disagrees with the
        -- count (#187). -1 = "not measured", which is the normal case: the probe
        -- only runs a binary search when the count's last position is unreadable.
        -- Initialised here, not in the else-branch, or the skipped/unavailable
        -- paths would reference an unbound variable when emitting.
        set _sTrue to -1
        if ${countVar} < 0 then
          set _sStatus to "unavailable"
        else if ${countVar} > ${max} then
          set _sStatus to "skipped"
          set _sPayload to "mailbox holds " & (${countVar} as string) & " messages, above ${AUDIT_SNAPSHOT_MAX_ENV}=${max}"
        else
          -- #187: the count can read HIGH, and an out-of-range range RAISES as
          -- a whole rather than clamping. On a mailbox smaller than one chunk
          -- there is only ONE slice, so a high count made it fail entirely:
          -- _sPairs stayed empty, the status collapsed to "unavailable", and
          -- the record carried no holes and no warning. The collateral
          -- instrument switched itself off in exactly the stale direction #155
          -- evidences, silently.
          --
          -- So establish a bound that actually EXISTS before slicing. If the
          -- last position the count claims is readable, the count is not high
          -- and this costs one probe. Otherwise binary-search the true end,
          -- which is O(log n) probes and also MEASURES how stale the count is.
          set _sBound to ${countVar}
          if _sBound > 0 then
            set _sEndOk to false
            try
              get id of message _sBound of ${mbVar}
              set _sEndOk to true
            end try
            if not _sEndOk then
              set _sLoB to 0
              set _sHiB to _sBound
              repeat while (_sHiB - _sLoB) > 1
                set _sMid to (_sLoB + _sHiB) div 2
                set _sMidOk to false
                try
                  get id of message _sMid of ${mbVar}
                  set _sMidOk to true
                end try
                if _sMidOk then
                  set _sLoB to _sMid
                else
                  set _sHiB to _sMid
                end if
              end repeat
              set _sBound to _sLoB
              set _sTrue to _sLoB
            end if
          end if
          set _sLo to 1
          repeat while _sLo <= _sBound
            set _sHi to _sLo + _sChunk - 1
            if _sHi > _sBound then set _sHi to _sBound
            set _sGot to false
            repeat with _sTry from 1 to ${SNAPSHOT_SLICE_ATTEMPTS}
              set _sIds to {}
              set _sMids to {}
              -- A slice is staged into _sBuf and merged only once it has been
              -- read IN FULL. Appending as we go would leave a slice that threw
              -- halfway both partially recorded AND marked unread, and the
              -- retry would then record its messages a second time.
              set _sBuf to {}
              try
                set _sIds to (id of messages _sLo thru _sHi of ${mbVar})
                set _sMids to (message id of messages _sLo thru _sHi of ${mbVar})
                if (class of _sIds) is not list then set _sIds to {_sIds}
                if (class of _sMids) is not list then set _sMids to {_sMids}
                if (count of _sIds) is (count of _sMids) then
                  repeat with _q from 1 to (count of _sIds)
                    set _sOne to ""
                    try
                      set _zSnapMid to ((item _q of _sMids) as string)${this.sanitizeFragment("_zSnapMid", "                      ")}
                      set _sOne to ((item _q of _sIds) as string) & "${SNAP_PAIR}" & _zSnapMid
                    on error
                      set _sOne to ((item _q of _sIds) as string) & "${SNAP_PAIR}"
                    end try
                    set end of _sBuf to _sOne
                  end repeat
                  set _sGot to true
                end if
              end try
              if _sGot then
                repeat with _sB in _sBuf
                  set end of _sPairs to (contents of _sB)
                end repeat
                exit repeat
              end if
            end repeat
            if not _sGot then
              if _sMiss is not "" then set _sMiss to _sMiss & ","
              set _sMiss to _sMiss & (_sLo as string) & "-" & (_sHi as string)
            end if
            set _sLo to _sHi + 1
          end repeat
          -- #179: the loop above is bounded by the count Mail JUST reported,
          -- and that count can lag the mailbox (#155). Positions past the bound
          -- are never requested, so — unlike a slice that failed — they leave
          -- no trace in _sMiss, and the record would claim a complete
          -- observation while every message past the bound looks like it
          -- disappeared. That is a FABRICATED finding with names attached,
          -- which is worse than the gap it papers over.
          --
          -- Probe exactly ONE position past the bound. One, not a slice: an
          -- out-of-range RANGE raises as a whole, so an over-requested slice
          -- could not distinguish "nothing there" from "count was low by more
          -- than a chunk". If a message is there, the count was low and the
          -- unread tail is recorded as a hole, which makes this snapshot
          -- PARTIAL under the existing rules and withholds the halves a
          -- truncation would poison.
          try
            set _sOverId to ((id of message (_sBound + 1) of ${mbVar}) as string)
            -- A specifier that CLAMPS rather than raising hands back the LAST
            -- message instead of failing. That is not evidence of a truncation,
            -- so only an id this enumeration did not already record counts.
            set _sSeen to false
            repeat with _sP in _sPairs
              if (contents of _sP) starts with (_sOverId & "${SNAP_PAIR}") then set _sSeen to true
            end repeat
            if not _sSeen then
              if _sMiss is not "" then set _sMiss to _sMiss & ","
              set _sMiss to _sMiss & ((_sBound + 1) as string) & "-end"
            end if
          end try
          if _sMiss is not "" then
            if (count of _sPairs) is 0 then
              set _sStatus to "unavailable"
            else
              set _sStatus to "partial"
            end if
          end if
          set _sTid to AppleScript's text item delimiters
          set AppleScript's text item delimiters to "${SNAP_ITEM}"
          set _sPayload to _sPairs as string
          set AppleScript's text item delimiters to _sTid
        end if
        set _out to _out & "${SNAP_TAG}${FIELD_SEP}" & ${acctExpr} & "${FIELD_SEP}" & ${mbExpr} & "${FIELD_SEP}${phase}${FIELD_SEP}" & _sStatus & "${FIELD_SEP}" & _sPayload & "${FIELD_SEP}" & _sMiss & "${FIELD_SEP}" & (_sTrue as string) & "${RECORD_SEP}"`;
  }

  /**
   * AppleScript capturing the message the op is ABOUT to touch into `_pre`,
   * appended to that id's outcome record.
   *
   * Empty when the audit log is off — the pre-image is the only per-message cost
   * in this feature, and it must not exist by default. Subjects need the second,
   * separate opt-in; message bodies are never read.
   *
   * Every value here is EXTERNALLY CONTROLLED (the Message-ID and the subject
   * are whatever the sender wrote), so each one is stripped of the stream's
   * structural bytes before it is appended — see `sanitizeFragment`.
   */
  private preImageFragment(msgVar = "_msg"): string {
    if (!isAuditEnabled()) return "";
    const ind = "                ";
    const subject = auditSubjectsEnabled()
      ? `
              if _pre is not "" then
                try
                  set _zSub to ((subject of ${msgVar}) as string)${this.sanitizeFragment("_zSub", ind + "  ")}
                  set _pre to _pre & "${FIELD_SEP}" & _zSub
                end try
              end if`
      : "";
    return `
              try
                set _zMid to ((message id of ${msgVar}) as string)${this.sanitizeFragment("_zMid", ind)}
                set _zDate to ((date received of ${msgVar}) as string)${this.sanitizeFragment("_zDate", ind)}
                set _pre to "${FIELD_SEP}" & _zMid & "${FIELD_SEP}" & _zDate
              end try${subject}`;
  }

  /**
   * Parse the delimited stream a destructive AppleScript returns: per-id
   * outcomes (with their optional pre-image), RECON records and SNAP records.
   *
   * `valid` maps 1-based positions back to the id strings the caller passed —
   * outcomes are reported BY POSITION because a Mail id past 2^29 does not
   * survive `as string` (see runBatchOperation).
   */
  private parseForensicStream(
    output: string,
    valid: { id: string; num: number }[]
  ): {
    byId: Map<string, BatchOperationResult>;
    /** 1-based positions the script reported `ok` for. Unique by construction. */
    okPositions: Set<number>;
    outcomes: AuditOutcome[];
    preImages: Map<number, { messageId: string | null; date: string | null; subject?: string }>;
    recons: {
      account: string;
      mailbox: string;
      before: number;
      after: number;
      pos: number | null;
    }[];
    snaps: {
      account: string;
      mailbox: string;
      phase: "before" | "after";
      status: string;
      payload: string;
      /** 1-based position ranges this phase could not read ("251-500,900-1000"). */
      miss: string;
      /** #187: the mailbox's MEASURED length, present only when it disagreed
       *  with the count Mail reported — i.e. the count read HIGH. */
      measuredLength?: number;
    }[];
  } {
    const byId = new Map<string, BatchOperationResult>();
    const okPositions = new Set<number>();
    const outcomes: AuditOutcome[] = [];
    const preImages = new Map<
      number,
      { messageId: string | null; date: string | null; subject?: string }
    >();
    const recons: {
      account: string;
      mailbox: string;
      before: number;
      after: number;
      pos: number | null;
    }[] = [];
    const snaps: {
      account: string;
      mailbox: string;
      phase: "before" | "after";
      status: string;
      payload: string;
      miss: string;
      measuredLength?: number;
    }[] = [];

    for (const rec of output.split(RECORD_SEP)) {
      if (!rec) continue;
      const f = rec.split(FIELD_SEP);
      if (f.length < 2) continue;

      if (f[0] === RECON_TAG) {
        recons.push({
          account: f[1] ?? "",
          mailbox: f[2] ?? "",
          before: Number(f[3]),
          after: Number(f[4]),
          pos: f[5] ? Number(f[5]) : null,
        });
        continue;
      }
      if (f[0] === SNAP_TAG) {
        // f[7] (#187) is the mailbox's MEASURED length, emitted only when it
        // disagreed with the count; -1 or absent means "not measured". Absent
        // is the normal case for a record written before 2.14.1.
        const measured = f[7] !== undefined && f[7] !== "" ? Number(f[7]) : -1;
        snaps.push({
          account: f[1] ?? "",
          mailbox: f[2] ?? "",
          phase: f[3] === "after" ? "after" : "before",
          status: f[4] ?? "",
          payload: f[5] ?? "",
          miss: f[6] ?? "",
          ...(Number.isFinite(measured) && measured >= 0 ? { measuredLength: measured } : {}),
        });
        continue;
      }

      const pos = Number(f[0]);
      const entry = valid[pos - 1];
      if (!entry) continue;
      // The status may itself contain FIELD_SEP only in the pre-image tail, and
      // a pre-image is only ever appended to an `ok`, so this split is exact.
      const status = f[1];
      const id = entry.id;
      if (status === "ok") {
        byId.set(id, { id, success: true });
        okPositions.add(pos);
        outcomes.push({ id, status: "ok" });
        if (f.length >= 4) {
          preImages.set(pos, {
            messageId: f[2] || null,
            date: f[3] || null,
            ...(f.length >= 5 ? { subject: f[4] } : {}),
          });
        }
      } else if (status === "notfound") {
        byId.set(id, { id, success: false, error: "Message not found" });
        outcomes.push({ id, status: "notfound" });
      } else if (status.startsWith("error:")) {
        const error = f.slice(1).join(FIELD_SEP).slice("error:".length);
        byId.set(id, { id, success: false, error });
        outcomes.push({ id, status: "error", error });
      } else {
        const error = status || "Unknown error";
        byId.set(id, { id, success: false, error });
        outcomes.push({ id, status: "error", error });
      }
    }

    return { byId, okPositions, outcomes, preImages, recons, snaps };
  }

  /**
   * Parse one SNAP payload into (numeric id → RFC Message-ID) entries.
   *
   * The id is CANONICALISED as it is parsed (`canonicalNumericId`), because
   * AppleScript renders a Mail id above 2^29 in scientific notation. That is the
   * only point where the AppleScript representation and the caller's own id
   * strings meet, so normalising here fixes both the `unrequested` membership
   * test and the id the report hands back to a human.
   */
  private parseSnapshot(payload: string): { id: string; messageId: string }[] {
    if (!payload) return [];
    return payload.split(SNAP_ITEM).map((entry) => {
      const i = entry.indexOf(SNAP_PAIR);
      return i < 0
        ? { id: canonicalNumericId(entry), messageId: "" }
        : {
            id: canonicalNumericId(entry.slice(0, i)),
            messageId: entry.slice(i + SNAP_PAIR.length),
          };
    });
  }

  /**
   * Turn the raw RECON/SNAP records into the report the tool layer reports on.
   *
   * `expectedFor(account, mailbox, pos)` says how many messages the operation
   * should have removed from that mailbox — the caller knows this because only
   * the caller knows which ids succeeded and whether a move's destination IS the
   * source mailbox.
   *
   * It returns **null** for "not predictable", and null propagates: the mailbox
   * is classified `unknown` and no comparison is made. That is the only honest
   * answer for a self-move — Mail's behaviour when a message is re-filed into
   * the mailbox it already occupies is unspecified, so any number here would be
   * a guess, and a guess is what turns this instrumentation into a false alarm.
   *
   * `requestedNumericIds` MUST already be canonical (`canonicalNumericId`): it is
   * compared against ids that came back through AppleScript, where a value above
   * 2^29 arrives in scientific notation.
   */
  private buildForensicReport(
    parsed: ReturnType<AppleMailManager["parseForensicStream"]>,
    valid: { id: string; num: number }[],
    expectedFor: (account: string, mailbox: string, pos: number | null) => number | null,
    locationFor: (pos: number) => { account: string; mailbox: string },
    noteFor: (account: string, mailbox: string) => string | undefined,
    requestedNumericIds: Set<string>
  ): DestructiveOpReport {
    // Merge RECON records that describe the same mailbox. The unlocated path
    // emits one per message, and consecutive records are sequential
    // observations of one mailbox: the first record's `before` is the true
    // pre-state and the last record's `after` the true post-state.
    const merged = new Map<
      string,
      { account: string; mailbox: string; before: number; after: number; expected: number | null }
    >();
    for (const r of parsed.recons) {
      const key = groupKey(r.account, r.mailbox);
      const expected = expectedFor(r.account, r.mailbox, r.pos);
      const prev = merged.get(key);
      if (prev) {
        prev.after = r.after;
        // "Not predictable" is absorbing: one unpredictable contribution makes
        // the mailbox's total unpredictable too. Treating null as 0 here would
        // quietly re-manufacture the comparison this is meant to withhold.
        prev.expected =
          prev.expected === null || expected === null ? null : prev.expected + expected;
      } else {
        merged.set(key, {
          account: r.account,
          mailbox: r.mailbox,
          before: r.before,
          after: r.after,
          expected,
        });
      }
    }

    const countDeltas: CountDelta[] = [...merged.values()].map((m) => {
      const readable = m.before >= 0 && m.after >= 0;
      const observed = readable ? m.before - m.after : null;
      const note = noteFor(m.account, m.mailbox);
      // Four disjoint ways there is nothing this server will assert. They are
      // NOT interchangeable to a reader, so each carries its own reason and its
      // own note — see the #155 retraction on CountDelta. The classification
      // itself is shared with the IMAP path so the two cannot drift (#181).
      const { status, unknownReason } = classifyCountStatus(readable, m.expected, observed);
      return {
        account: m.account,
        mailbox: m.mailbox,
        before: readable ? m.before : null,
        after: readable ? m.after : null,
        expected: m.expected,
        observed,
        status,
        ...(unknownReason ? { unknownReason } : {}),
        ...(note ? { note } : {}),
        ...(unknownReason === "count-unreadable"
          ? { note: note ?? "Mail did not report a message count for this mailbox" }
          : {}),
        ...(unknownReason === "count-did-not-move" && !note ? { note: COUNT_UNMOVED_NOTE } : {}),
        ...(unknownReason === "count-partial" && !note ? { note: COUNT_PARTIAL_NOTE } : {}),
      };
    });

    const preImages: AuditPreImage[] = [];
    for (const [pos, pre] of parsed.preImages) {
      const entry = valid[pos - 1];
      if (!entry) continue;
      const loc = locationFor(pos);
      preImages.push({
        id: entry.id,
        account: loc.account,
        mailbox: loc.mailbox,
        messageId: pre.messageId,
        date: pre.date,
        ...(pre.subject !== undefined ? { subject: pre.subject } : {}),
      });
    }

    // Collateral: subtract the after-snapshot from the before-snapshot per
    // mailbox. Keyed on the (numeric id, RFC Message-ID) PAIR — see
    // `snapshotKey`. Both phases read the same source mailbox before and after,
    // so neither half of the key moves under a message that stayed put; the
    // numeric id also correlates the entry with the caller's id list.
    const collateral: CollateralDiff[] = [];
    const byMailbox = new Map<
      string,
      {
        account: string;
        mailbox: string;
        before?: (typeof parsed.snaps)[number];
        after?: (typeof parsed.snaps)[number];
      }
    >();
    for (const s of parsed.snaps) {
      const key = groupKey(s.account, s.mailbox);
      const g = byMailbox.get(key) ?? { account: s.account, mailbox: s.mailbox };
      if (s.phase === "before") g.before = s;
      else g.after = s;
      byMailbox.set(key, g);
    }
    for (const g of byMailbox.values()) {
      const b = g.before;
      const a = g.after;
      if (!b || !a) {
        collateral.push({
          account: g.account,
          mailbox: g.mailbox,
          snapshot: "unavailable",
          skipReason: "only one of the before/after snapshots was produced",
        });
        continue;
      }
      // "skipped"/"unavailable" is terminal for the pair: nothing usable to
      // diff. "partial" is NOT — it carries real entries plus a named gap.
      const dead = (s: (typeof parsed.snaps)[number]): boolean =>
        s.status !== "ok" && s.status !== "partial";
      if (dead(b) || dead(a)) {
        const bad = dead(b) ? b : a;
        collateral.push({
          account: g.account,
          mailbox: g.mailbox,
          snapshot: bad.status === "skipped" ? "skipped" : "unavailable",
          skipReason:
            bad.payload ||
            `Mail would not produce the ${bad === b ? "before" : "after"} snapshot for this mailbox`,
        });
        continue;
      }
      const beforeEntries = this.parseSnapshot(b.payload);
      const afterEntries = this.parseSnapshot(a.payload);
      const afterKeys = new Set(afterEntries.map((e) => snapshotKey(e)));
      const beforeKeys = new Set(beforeEntries.map((e) => snapshotKey(e)));
      const rawDisappeared = beforeEntries.filter((e) => !afterKeys.has(snapshotKey(e)));
      const rawAppeared = afterEntries.filter((e) => !beforeKeys.has(snapshotKey(e)));
      // #155: a message Mail merely RENUMBERED is in both halves — same
      // Message-ID, different numeric id. It did not leave and it did not
      // arrive, so leaving it in would name an innocent message as collateral
      // (and, if the caller never asked for it, as `unrequested`).
      const renumbered = crossCheckRenumbered(rawDisappeared, rawAppeared);
      const renumberedMids = new Set(renumbered.map((r) => r.messageId));
      const disappeared = rawDisappeared.filter((e) => !renumberedMids.has(e.messageId));
      const appeared = rawAppeared.filter((e) => !renumberedMids.has(e.messageId));
      // Both sides are canonical numeric ids: the caller's, canonicalised by the
      // callers of this method, and the snapshot's, canonicalised in
      // parseSnapshot. Comparing an AppleScript "9.99999999E+8" against a
      // TypeScript "999999999" would name a REQUESTED message as collateral.
      const unrequested = disappeared.filter(
        (e) => !requestedNumericIds.has(canonicalNumericId(e.id))
      );
      // Each half of the diff is gated on the completeness of the snapshot that
      // could REFUTE it, not on both (#176). A hole in `after` means a message
      // absent from it may merely be unread, so `disappeared` would name
      // innocent messages as collateral — the fabricated finding this layer must
      // never produce. A hole in `before` only undercounts it, and symmetrically
      // poisons `appeared`.
      // #187: when Mail's count read HIGH, the snapshot measured the mailbox's
      // true length instead of letting the over-request collapse it. Surface that
      // measurement — it is DIRECT evidence of the count staleness #155 is about,
      // and discarding it would repeat the mistake of measuring and saying nothing.
      const countStale = [b, a]
        .filter((s) => s.measuredLength !== undefined)
        .map((s) => ({ phase: s.phase, measuredLength: s.measuredLength as number }));
      const holes = [b, a]
        .filter((s) => s.miss !== "")
        .map((s) => ({ phase: s.phase, ranges: s.miss }));
      if (holes.length === 0) {
        collateral.push({
          account: g.account,
          mailbox: g.mailbox,
          snapshot: "ok",
          disappeared,
          unrequested,
          appeared,
          ...(countStale.length ? { countStale } : {}),
          ...(renumbered.length ? { renumbered } : {}),
        });
        continue;
      }
      const derivable = [
        a.miss === "" ? `what left the ${beforeEntries.length} message(s) read before it` : null,
        b.miss === "" ? "what arrived during it" : null,
      ].filter((s): s is string => s !== null);
      collateral.push({
        account: g.account,
        mailbox: g.mailbox,
        snapshot: "partial",
        ...(countStale.length ? { countStale } : {}),
        ...(renumbered.length ? { renumbered } : {}),
        skipReason:
          `Mail would not read ${holes.map((h) => `${h.ranges} (${h.phase})`).join(", ")} of ` +
          `this mailbox, so the snapshot has a hole in it. ` +
          (derivable.length > 0
            ? `Still derivable and reported: ${derivable.join(" and ")}. `
            : `Neither half of the diff is derivable from it. `) +
          `Anything the unread range could refute is omitted rather than guessed — an absent ` +
          `field here means "not computable", not "empty".`,
        unobserved: holes,
        ...(a.miss === "" ? { disappeared, unrequested } : {}),
        ...(b.miss === "" ? { appeared } : {}),
      });
    }

    return { countDeltas, preImages, outcomes: parsed.outcomes, collateral };
  }

  /**
   * Returns cached accounts or fetches fresh data if cache is expired/empty.
   */
  private getCachedAccounts(options: { timeoutMs?: number } = {}): Account[] {
    const now = Date.now();
    if (this.cache.accounts && now < this.cache.accounts.expiry) {
      return this.cache.accounts.data;
    }
    const accounts = this.fetchAccounts(options);
    if (accounts === null) {
      // Transport failure. Do NOT cache it — caching an empty list here poisoned
      // every subsequent call for the whole TTL, so one timeout made Mail look
      // account-less long after it recovered. Serve the last known-good list if
      // we have one; the error stays readable via consumeAccountsError(). (#130)
      return this.cache.accounts?.data ?? [];
    }
    this.lastAccountsError = null;
    this.cache.accounts = { data: accounts, expiry: now + this.CACHE_TTL_MS };
    return accounts;
  }

  /**
   * Returns cached canonical mailbox paths for an account, or fetches fresh.
   * This caches only the path list used by resolveMailbox(), not the
   * full Mailbox objects with counts (which change frequently).
   */
  private getCachedMailboxNames(account: string): string[] {
    const now = Date.now();
    const cached = this.cache.mailboxNames.get(account);
    if (cached && now < cached.expiry) {
      return cached.data;
    }
    const names = this.fetchMailboxNames(account);
    // Mail.app not running: resolve against nothing this time, but do not
    // cache that — the real list is there as soon as Mail.app is opened.
    if (names === null) return [];
    this.cache.mailboxNames.set(account, { data: names, expiry: now + this.CACHE_TTL_MS });
    return names;
  }

  /** Gmail's inbox workaround requires a verified receiving server, not a folder name alone. */
  private gmailReceivingMailboxesForAccount(account: string): string[] | null {
    if (isLocalStoreLabel(account)) return null;
    const mailboxNames = this.getCachedMailboxNames(account);
    if (!mailboxNames.some((name) => mailboxLeaf(name).toLowerCase() === "all mail")) return null;
    // Keep provider identity on the mailbox-name entry so expiry and structural
    // invalidation discard both together. Failed/empty reads are retried rather
    // than retaining an earlier Gmail identity or caching an unreadable host.
    const cached = this.cache.mailboxNames.get(account);
    if (cached?.receivingServerHost) {
      return gmailReceivingMailboxes(mailboxNames, cached.receivingServerHost);
    }
    const safeAccount = escapeForAppleScript(account);
    const result = executeAppleScript(
      buildAppLevelScript(`
        try
          return server name of account "${safeAccount}"
        on error
          return ""
        end try
      `)
    );
    const host = result.success ? result.output.trim() : undefined;
    if (host && cached) cached.receivingServerHost = host;
    return gmailReceivingMailboxes(mailboxNames, host);
  }

  /**
   * Invalidate all caches. Call after operations that change
   * mailbox structure (create/delete/rename mailbox).
   */
  private invalidateCache(): void {
    this.cache.accounts = null;
    this.cache.mailboxNames.clear();
    this.cache.accountIds = null;
  }

  /**
   * Mail's internal id for an account (`id of account`), which is the host part
   * of every mailbox URL in the Envelope Index. Cached with the account list;
   * null when Mail can't be asked or has no such account.
   */
  private getAccountId(account: string): string | null {
    const now = Date.now();
    if (!this.cache.accountIds || now >= this.cache.accountIds.expiry) {
      const result = executeAppleScript(
        buildAppLevelScript(`
      set idList to {}
      repeat with acct in accounts
        set end of idList to (name of acct) & "${FIELD_SEP}" & (id of acct)
      end repeat
      set AppleScript's text item delimiters to "${RECORD_SEP}"
      return idList as text
    `)
      );
      if (!result.success) return null;
      const ids = new Map<string, string>();
      for (const item of result.output.split(RECORD_SEP)) {
        const [name, id] = item.split(FIELD_SEP);
        if (name && id) ids.set(name.trim(), id.trim());
      }
      this.cache.accountIds = { data: ids, expiry: now + this.CACHE_TTL_MS };
    }
    return this.cache.accountIds.data.get(account) ?? null;
  }

  /**
   * Opt-in fast path for one account's header search (and, with the body index,
   * body search): answer from Mail's Envelope Index instead of an AppleScript
   * scan. Returns null whenever the index can't answer completely, so the caller
   * falls back to AppleScript rather than reporting a false empty.
   */
  private searchViaEnvelopeIndex(
    account: string,
    filters: {
      query?: string;
      mailbox?: string;
      limit: number;
      dateFrom?: string;
      dateTo?: string;
      from?: string;
      subject?: string;
      isRead?: boolean;
      isFlagged?: boolean;
      flagColorIndex?: number;
      body?: string;
    }
  ): SearchResult | null {
    if (!isEnvelopeIndexEnabled()) return null;
    const fallback = (reason: string): null => {
      console.error(`[envelopeIndex] ${account}: falling back to AppleScript — ${reason}`);
      return null;
    };
    // Flag colors live in Mail's flag bits, which the index layout doesn't
    // document; leave those searches to AppleScript.
    if (filters.flagColorIndex !== undefined) return fallback("flagColor filter");
    const accountId = this.getAccountId(account);
    if (!accountId) return fallback("account id unavailable");

    // AppleScript can't search bodies, so from here on a body search that the
    // index can't serve is reported as not searched (with the reason), never
    // handed to the AppleScript scan and never reported as "no matches".
    const scope = `${account} / ${filters.mailbox || "*"}`;
    const notSearched = (reason: string): SearchResult => ({
      messages: [],
      diagnostics: {
        partial: true,
        timedOutAccounts: [],
        skippedLargeMailboxes: [],
        notSearchedMailboxes: [`${scope} (body search unavailable: ${reason})`],
      },
    });
    let body: { text: string; indexFile: string } | undefined;
    if (filters.body !== undefined) {
      const ready = prepareBodySearch();
      if (!ready.ok) return notSearched(ready.reason);
      body = { text: filters.body, indexFile: ready.file };
    }

    const outcome = searchEnvelopeIndex({ accountId, ...filters, body });
    if (!outcome.ok) return body ? notSearched(outcome.reason) : fallback(outcome.reason);

    const diagnostics: SearchDiagnostics = {
      partial: false,
      timedOutAccounts: [],
      skippedLargeMailboxes: [],
      notSearchedMailboxes: [],
    };
    // #346: a result built from an incomplete index is never a confirmed
    // empty. Every message in scope the body match couldn't read in full is
    // counted and named, even when there are hits.
    if (outcome.bodyCoverage && !isScopeComplete(outcome.bodyCoverage)) {
      diagnostics.partial = true;
      diagnostics.notSearchedMailboxes.push(`${scope} (${describeScopeGap(outcome.bodyCoverage)})`);
    }
    const messages: Message[] = outcome.rows.map((r) => ({
      id: String(r.id),
      subject: r.subject,
      sender: r.sender,
      ...(r.senderName ? { senderName: r.senderName } : {}),
      recipients: [],
      dateReceived: r.dateReceived,
      ...(r.dateSent ? { dateSent: r.dateSent } : {}),
      isRead: r.isRead,
      isFlagged: r.isFlagged,
      isJunk: false,
      isDeleted: false,
      mailbox: r.mailbox,
      account,
      hasAttachments: r.hasAttachments,
    }));
    return { messages, diagnostics };
  }

  /**
   * Reads the live `enabled` flag for an account directly from Mail (bypassing
   * the 60 s account cache) so a guard reflects an account that was enabled or
   * disabled out-of-band. Returns true/false when known, or null when the probe
   * is inconclusive — account not found, or the probe itself failed. Callers
   * treat null as "can't tell, don't block".
   */
  private isAccountEnabled(account: string): boolean | null {
    const safeAccount = escapeForAppleScript(account);
    const result = executeAppleScript(
      buildAppLevelScript(`
        try
          return (enabled of account "${safeAccount}") as text
        on error
          return "missing"
        end try
      `)
    );
    if (!result.success) return null;
    const out = result.output.trim();
    if (out === "true") return true;
    if (out === "false") return false;
    return null;
  }

  /**
   * Reads an account's `account type` from Mail (e.g. "imap", "iCloud", "pop",
   * ".Mac", or "unknown" for Exchange). Returns the lowercased type string, or
   * null when the probe is inconclusive (account not found / probe failed).
   * Used to decide whether AppleScript can safely create/delete/rename a
   * mailbox on the account (BUG B).
   */
  private accountTypeOf(account: string): string | null {
    const safeAccount = escapeForAppleScript(account);
    const result = executeAppleScript(
      buildAppLevelScript(`
        try
          return (account type of account "${safeAccount}") as text
        on error
          return "missing"
        end try
      `)
    );
    if (!result.success) return null;
    const out = result.output.trim().toLowerCase();
    if (!out || out === "missing") return null;
    return out;
  }

  /**
   * True when the account stores its mailboxes server-side (IMAP / iCloud /
   * Exchange), so AppleScript CANNOT reliably create, delete, or rename its
   * folders — those ops must go through the IMAP backend. POP accounts keep
   * everything local, so their mailboxes ARE AppleScript-writable.
   *
   * Returns null when the type can't be determined (fail open: an inconclusive
   * probe should not block an operation).
   */
  private isServerSideAccount(account: string): boolean | null {
    const type = this.accountTypeOf(account);
    if (type === null) return null;
    if (type === "pop") return false;
    // imap, icloud (".mac"), exchange (reported as "unknown"), and anything else
    // that isn't a plain local POP store is treated as server-side.
    return true;
  }

  /**
   * Guard for AppleScript create-mailbox on a server-side account (BUG B). When
   * the account stores mailboxes server-side, AppleScript can CREATE a folder
   * but cannot later delete or rename it — so a bare create would orphan a
   * mailbox the server can never remove. If IMAP is configured for the account
   * the tool layer routes the op to IMAP before reaching here; if it isn't, we
   * refuse rather than create something we can't remove. Returns an error string
   * when the op must be refused, else null (POP / local / indeterminate accounts
   * fall through to AppleScript).
   */
  private serverSideCreateGuard(account: string, op: "create" | "rename"): string | null {
    if (this.isServerSideAccount(account) === true) {
      const verb = op === "rename" ? "rename" : "create";
      return `Account "${account}" stores its mailboxes on the server (IMAP / iCloud / Exchange), and Mail.app cannot ${verb} server-side mailboxes via AppleScript — a ${verb} would ${op === "rename" ? "leave a half-created orphan" : "orphan a mailbox that can never be removed"}. Configure IMAP for this account (APPLE_MAIL_MCP_IMAP_*) so mailbox create/delete/rename route through the server, or manage the folder in Mail.app directly. ${SETUP_HINT}`;
    }
    return null;
  }

  /**
   * Guard for AppleScript-backed structural operations (create / delete / rename
   * mailbox). When the target account is disabled in Mail, Mail holds no live
   * server session for it, so the operation fails inside Mail with an opaque
   * AppleEvent -10000 — and a multi-step op like rename can leave half-built
   * state behind (an orphaned destination mailbox). Detect the disabled account
   * up front and refuse with an actionable message instead of attempting the
   * doomed op.
   *
   * Returns an error string when the account is known-disabled, else null —
   * including when the state can't be determined. We fail open: an inconclusive
   * probe never blocks an otherwise-valid operation.
   *
   * Applies only to the AppleScript backend. Direct-IMAP accounts talk to the
   * server independent of Mail's enabled toggle and are routed before reaching
   * the manager.
   */
  private disabledAccountGuard(account: string): string | null {
    if (this.isAccountEnabled(account) === false) {
      return `Account "${account}" is disabled in Mail, so Mail has no live connection to it — this operation would fail server-side (AppleEvent -10000) and could leave a mailbox half-changed. Enable the account (Mail ▸ Settings ▸ Accounts ▸ "Enable this account") and retry, or target an enabled account.`;
    }
    return null;
  }

  /**
   * Best-effort rollback for a failed rename: delete a just-created destination
   * mailbox, but ONLY if it is empty, so any messages that did move are never
   * destroyed. Returns true if the empty orphan was removed.
   */
  private deleteMailboxIfEmpty(name: string, account: string): boolean {
    const safeName = escapeForAppleScript(name);
    const safeAccount = escapeForAppleScript(account);
    const result = executeAppleScript(
      buildAppLevelScript(`
        try
          set mb to mailbox "${safeName}" of account "${safeAccount}"
          if (count of messages of mb) is 0 then
            delete mb
            return "deleted"
          else
            return "kept"
          end if
        on error errMsg
          return "error:" & errMsg
        end try
      `)
    );
    return result.success && result.output.trim() === "deleted";
  }

  /**
   * Resolves the account to use for an operation when the caller omits one.
   *
   * Order (see chooseDefaultAccount): the APPLE_MAIL_MCP_DEFAULT_ACCOUNT env
   * override → Mail.app's configured default-send account (if enabled) → the
   * first enabled account. A disabled account is never chosen implicitly (#47).
   */
  private resolveAccount(account?: string): string {
    if (account) return account;
    if (this.defaultAccount) return this.defaultAccount;

    const accounts = this.getCachedAccounts();

    // Mail.app's default send account (inspect a throwaway outgoing message).
    let defaultSendEmail: string | undefined;
    const defaultResult = executeAppleScript(
      buildAppLevelScript(`
        set newMsg to make new outgoing message
        set fromAddr to sender of newMsg
        delete newMsg
        return fromAddr
      `)
    );
    if (defaultResult.success && defaultResult.output.trim()) {
      // sender returns "Name <email>" — pull out the address
      const senderOutput = defaultResult.output.trim();
      const emailMatch = senderOutput.match(/<([^>]+)>/);
      defaultSendEmail = emailMatch ? emailMatch[1] : senderOutput;
    }

    const chosen = chooseDefaultAccount(accounts, {
      override: process.env[DEFAULT_ACCOUNT_ENV],
      defaultSendEmail,
    });
    if (chosen) {
      this.defaultAccount = chosen;
      return chosen;
    }

    // No accounts at all — return something rather than throw; downstream
    // AppleScript will surface a clear "account not found".
    return accounts[0]?.name ?? "iCloud";
  }

  /**
   * Mail's own name for an account given by its name or its email address.
   *
   * Refuses an ambiguous account: Mail's AppleScript addresses an account only by
   * name (`account "Name"`) and takes the first one with that name, so a name
   * shared by two accounts, or an input that matches two, could change the wrong one.
   */
  private resolveAccountName(account: string): string {
    const wanted = account.trim().toLowerCase();
    const accounts = this.getCachedAccounts();
    const matches = accounts.filter(
      (a) => a.name.toLowerCase() === wanted || a.email.toLowerCase() === wanted
    );
    if (matches.length === 0) {
      throw new Error(
        `Account "${account}" does not match any Mail account. Use list-accounts for the names.`
      );
    }
    const name = matches[0].name.toLowerCase();
    const candidates = [
      ...matches,
      ...accounts.filter((a) => a.name.toLowerCase() === name && !matches.includes(a)),
    ];
    if (candidates.length > 1) {
      const list = candidates.map((a) => `${a.name} <${a.email}>`).join(", ");
      throw new Error(
        `Account "${account}" is ambiguous (${list}). Mail can address an account only by name, ` +
          "so rename one of them in Mail first."
      );
    }
    return matches[0].name;
  }

  /**
   * The settings of one account: identity, fetch and trash behaviour, the
   * IMAP storage flags and its outgoing server. Never the password.
   */
  getAccountSettings(account: string): { account: string; settings: AccountSettings } {
    const name = this.resolveAccountName(account);
    const result = executeAppleScript(buildAppLevelScript(buildAccountSettingsReadScript(name)), {
      timeoutMs: 30000,
    });
    if (!result.success) {
      throw new Error(`Could not read the settings of "${name}": ${result.error}`);
    }
    return { account: name, settings: parseAccountSettings(result.output) };
  }

  /**
   * Changes the settings of one account that cannot lock it out or redirect its
   * mail (see utils/accountSettings). Returns the settings read back, and what
   * Mail refused. One attempt: nothing here is retried.
   */
  setAccountSettings(
    account: string,
    changes: AccountSettingsChanges
  ): { account: string; refused: string[]; settings: AccountSettings } {
    validateAccountSettingsChanges(changes);
    const name = this.resolveAccountName(account);
    const result = executeAppleScript(
      buildAppLevelScript(buildAccountSettingsWriteScript(name, changes)),
      { timeoutMs: 30000, maxRetries: 1 }
    );
    // Even a failed or partial write may have changed `enabled`: the account list
    // and the default account chosen from it must be read again, not served for up
    // to CACHE_TTL_MS, or a send would go by the old state.
    this.invalidateCache();
    this.defaultAccount = null;
    if (!result.success) {
      throw new Error(`Could not change the settings of "${name}": ${result.error}`);
    }
    const out = result.output.trim();
    const refused = out === "ok" ? [] : out.split("\x1e").filter(Boolean);
    return { account: name, refused, settings: this.getAccountSettings(name).settings };
  }

  /**
   * Resolves a mailbox name to its actual name in the account.
   *
   * Different account types (IMAP, Exchange, iCloud) use different
   * mailbox naming conventions:
   * - IMAP/Gmail: "INBOX", "Sent", "Drafts"
   * - Exchange: "Inbox", "Sent Items", "Deleted Items"
   * - iCloud: "INBOX", "Sent", "Trash"
   *
   * This method tries to find a matching mailbox by:
   * 1. Exact match
   * 2. Case-insensitive match
   * 3. Known aliases (e.g., "Sent" -> "Sent Items")
   *
   * @param mailbox - Requested mailbox name
   * @param account - Account to search in
   * @returns Actual mailbox name, or original if not found
   */
  private resolveMailbox(mailbox: string, account: string, exactPathOnly = false): string {
    return resolveAppleMailboxPath(mailbox, this.getCachedMailboxNames(account), exactPathOnly);
  }

  /**
   * The 1-based position of `path` in the account's cached mailbox list, which is
   * built by walking the account's `mailboxes` in order. `mailboxLookupFragment`
   * checks that one mailbox first instead of working out the path of every one.
   * Undefined when the path is not in the list; a stale position is harmless, the
   * fragment verifies the path and falls back to the full walk.
   */
  private mailboxIndexHint(account: string, path: string): number | undefined {
    const index = this.getCachedMailboxNames(account).indexOf(path);
    return index >= 0 ? index + 1 : undefined;
  }

  /**
   * Non-throwing `resolveMailbox`, for callers comparing mailbox names AFTER
   * a destructive op already ran (the forensics `sameMailbox` closures). An
   * ambiguous leaf there must not raise — the op already happened, and a
   * thrown error would misreport a successful move as a failure while the
   * message sits safely in its new mailbox. Falls back to the unresolved
   * input, which only degrades the self-move comparison, never the mutation.
   */
  private resolveMailboxSafe(mailbox: string, account: string): string {
    try {
      return this.resolveMailbox(mailbox, account);
    } catch {
      return mailbox;
    }
  }

  // ===========================================================================
  // Message Operations
  // ===========================================================================

  /**
   * Search for messages matching criteria.
   *
   * @param query - Text to search for in subject or sender
   * @param mailbox - Mailbox to search in (e.g., "INBOX")
   * @param account - Account to search in
   * @param limit - Maximum number of results
   * @returns Array of matching messages
   */
  searchMessages(
    query?: string,
    mailbox?: string,
    account?: string,
    limit = 50,
    dateFrom?: string,
    dateTo?: string,
    from?: string,
    subject?: string,
    isRead?: boolean,
    isFlagged?: boolean,
    flagColorIndex?: number
  ): Message[] {
    return this.searchMessagesWithDiagnostics(
      query,
      mailbox,
      account,
      limit,
      dateFrom,
      dateTo,
      from,
      subject,
      isRead,
      isFlagged,
      flagColorIndex
    ).messages;
  }

  /**
   * Search for messages, returning both the matches and diagnostics describing
   * how complete the search was.
   *
   * This is the correctness fix for issue #24. The previous implementation ran
   * an unbounded `messages of mb whose <predicate>` over every mailbox in an
   * account; on large IMAP/Gmail mailboxes (tens of thousands of messages) that
   * single Apple Event exceeded the timeout, the error was swallowed by a `try`,
   * and the function returned a clean — but wrong — empty result. Callers/agents
   * then confidently reported "no such mail."
   *
   * Two changes fix that:
   *  1. Cheap count-guard: mailboxes larger than the scan threshold are skipped
   *     (Apple Mail can't search them before timing out anyway) and reported.
   *  2. Honest diagnostics: per-account/per-mailbox timeouts are surfaced as a
   *     `partial` result with the affected scopes named, instead of an empty
   *     "success."
   */
  searchMessagesWithDiagnostics(
    query?: string,
    mailbox?: string,
    account?: string,
    limit = 50,
    dateFrom?: string,
    dateTo?: string,
    from?: string,
    subject?: string,
    isRead?: boolean,
    isFlagged?: boolean,
    flagColorIndex?: number,
    body?: string
  ): SearchResult {
    // If no account specified, search across all accounts and merge diagnostics.
    if (!account) {
      const { accounts, failed, error } = this.listAccountsChecked();
      const allMessages: Message[] = [];
      const diagnostics: SearchDiagnostics = {
        partial: false,
        timedOutAccounts: [],
        skippedLargeMailboxes: [],
        notSearchedMailboxes: [],
      };
      // A failed account read (cold cache, Mail busy) must not look like "no
      // accounts": nothing was searched, so say so instead of a confirmed empty (#346).
      if (failed) noteAccountListFailure(diagnostics, error);
      for (const acct of accounts) {
        if (allMessages.length >= limit) break;
        const remaining = limit - allMessages.length;
        // Every other per-account failure mode here (timeout, oversized
        // mailbox) is captured into diagnostics and the loop continues — an
        // ambiguous-leaf throw from resolveMailbox must behave the same way
        // instead of unwinding the whole call and discarding messages already
        // gathered from accounts processed earlier in the loop.
        try {
          const res = this.searchMessagesWithDiagnostics(
            query,
            mailbox,
            acct.name,
            remaining,
            dateFrom,
            dateTo,
            from,
            subject,
            isRead,
            isFlagged,
            flagColorIndex,
            body
          );
          allMessages.push(...res.messages);
          mergeSearchDiagnostics(diagnostics, res.diagnostics);
        } catch (err) {
          diagnostics.partial = true;
          const message = err instanceof Error ? err.message : String(err);
          diagnostics.notSearchedMailboxes.push(`${acct.name} / ${mailbox ?? "*"}: ${message}`);
        }
      }
      return { messages: allMessages.slice(0, limit), diagnostics };
    }

    // #183: same routing as list-messages — the local store is selected only by
    // an explicit label and has no `tell account` form.
    const local = isLocalStoreLabel(account);
    const targetAccount = local ? LOCAL_STORE_LABEL : this.resolveAccount(account);

    // Opt-in Envelope Index fast path (and body index, when asked for a body
    // match). It returns null whenever it can't answer completely, and the
    // AppleScript scan below runs as before.
    if (!local) {
      const fast = this.searchViaEnvelopeIndex(targetAccount, {
        query,
        mailbox,
        limit,
        dateFrom,
        dateTo,
        from,
        subject,
        isRead,
        isFlagged,
        flagColorIndex,
        body,
      });
      if (fast) return tagBackend(fast, targetAccount, "envelope-index");
    }
    // AppleScript can't search bodies (`content contains` pulls every body
    // through the Apple Event bridge and times out), so a body search that the
    // index couldn't serve is reported as not searched, never as "no matches".
    if (body !== undefined) {
      return {
        messages: [],
        diagnostics: {
          partial: true,
          timedOutAccounts: [],
          skippedLargeMailboxes: [],
          notSearchedMailboxes: [
            `${targetAccount} (body search requires the IMAP backend or the body index)`,
          ],
        },
      };
    }
    // Inside `tell account` the bare `mailboxes` is the account's; at
    // application level the local branch iterates the ownership-filtered `_mbs`.
    const mbIter = local ? "_mbs" : "mailboxes";

    // `query` is a subject-OR-sender substring match; from/subject/isRead/isFlagged
    // are additional AND filters. Date filtering stays post-fetch below — `whose`
    // date comparisons are unreliable in Mail.app AppleScript. See buildSearchCondition.
    const searchCondition = buildSearchCondition({
      query,
      from,
      subject,
      isRead,
      isFlagged,
      flagColorIndex,
    });

    // Build the date-bound comparison. The comparison dates are constructed in
    // AppleScript from numeric components (see buildAppleScriptDate) and compared
    // against `msgDate` (set per-message below) rather than coerced from a
    // locale-formatted string — `date "May 30, 2026"` throws on non-English system
    // locales, and that swallowed error silently zeroes out results. See issue #15.
    // dateFrom/dateTo are already validated by DATE_FILTER_SCHEMA as parseable dates.
    let dateSetup = "";
    let dateFilter = "";
    if (dateFrom || dateTo) {
      const dateChecks: string[] = [];
      if (dateFrom) {
        dateSetup += buildAppleScriptDate("_dateFrom", new Date(dateFrom)) + "\n      ";
        dateChecks.push("msgDate >= _dateFrom");
      }
      if (dateTo) {
        const to = new Date(dateTo);
        // A date-only upper bound (no time component) is treated as end-of-day so
        // messages received later that same day are still included.
        if (!/\d:\d/.test(dateTo)) to.setHours(23, 59, 59, 0);
        dateSetup += buildAppleScriptDate("_dateTo", to) + "\n      ";
        dateChecks.push("msgDate <= _dateTo");
      }
      dateFilter = dateChecks.join(" and ");
    }

    const scanThreshold = getMailboxScanThreshold();

    let searchCommand: string;
    let resultMailbox = mailbox || "INBOX";
    // Must track the `if (mailbox)` branch below exactly — an empty string is
    // schema-legal and falsy, so `mailbox === undefined` desyncs from it and
    // parseMessageList then misreads the all-mailboxes row shape.
    let rowsIncludeMailbox = !mailbox;

    if (mailbox) {
      // Search a specific mailbox. The caller explicitly chose this mailbox, so
      // we don't apply the count-guard skip — but we still wrap the scan so a
      // timeout is reported as a partial result rather than a false empty.
      const targetMailbox = this.resolveMailbox(mailbox, targetAccount);
      resultMailbox = targetMailbox;

      // Gmail virtual-INBOX (BUG A1): a Gmail-style account's literal "INBOX"
      // mailbox is an empty shell — the mail actually received lives under the
      // "All Mail"/"Important" special mailboxes. When the caller scopes to the
      // inbox on such an account, scan that receiving set (matched by `name of
      // mb`, since the flat names don't resolve via `mailbox "All Mail"`) and
      // dedup, so scoped search/get-thread find the same messages the unscoped
      // call reports as inbox mail.
      const gmailInbox = isInboxScope(mailbox)
        ? this.gmailReceivingMailboxesForAccount(targetAccount)
        : null;

      if (gmailInbox) {
        rowsIncludeMailbox = true;
        const nameList = appleScriptLowerNameList(gmailInbox);
        searchCommand = `
      ${dateSetup}set outputText to ""
      set _timedOut to false
      set _notSearched to ""
      set _wantNames to ${nameList}
      set msgCount to 0
      set seenIds to {}
      repeat with mb in ${mbIter}
        if msgCount >= ${limit} then exit repeat
        set mbName to ""
        try
          ${mailboxPathFragment("mb", "mbName")}
        end try
        ignoring case
          if _wantNames contains (name of mb) then
            try
              ${buildMessageRowLoop({ collection: `messages of mb ${searchCondition}`, limit, dedup: true, dateFilter, withAttachments: true, trailing: ` & "${FIELD_SEP}" & mbName` })}
            on error _errMsg number _errNum
              set _timedOut to true
              set _notSearched to _notSearched & mbName & "${DIAG_ITEM_SEP}"
            end try
          end if
        end ignoring
      end repeat
      return outputText & "${DIAG_MARKER}timedOut=" & (_timedOut as string) & "${DIAG_FIELD_SEP}skipped=${DIAG_FIELD_SEP}notSearched=" & _notSearched
    `;
      } else {
        searchCommand = `
      ${dateSetup}set outputText to ""
      set _timedOut to false
      set _notSearched to ""
      ${mailboxLookupFragment(mbIter, targetMailbox, "theMailbox", this.mailboxIndexHint(targetAccount, targetMailbox))}
      set msgCount to 0
      if theMailbox is missing value then
        set _timedOut to true
        set _notSearched to "${escapeForAppleScript(targetMailbox)}${DIAG_ITEM_SEP}"
      else
        try
          ${buildMessageRowLoop({ collection: `messages of theMailbox ${searchCondition}`, limit, dateFilter, withAttachments: true })}
        on error _errMsg number _errNum
          set _timedOut to true
          set _notSearched to "${escapeForAppleScript(targetMailbox)}${DIAG_ITEM_SEP}"
        end try
      end if
      return outputText & "${DIAG_MARKER}timedOut=" & (_timedOut as string) & "${DIAG_FIELD_SEP}skipped=${DIAG_FIELD_SEP}notSearched=" & _notSearched
    `;
      }
    } else {
      // Search ALL mailboxes — iterate every mailbox in the account, dedup by
      // message ID. Skip mailboxes that exceed the scan threshold (they can't be
      // searched before timing out), enforce a per-account wall-clock budget, and
      // capture per-mailbox timeouts. All three are reported via the DIAG trailer.
      const scanGuard = scanThreshold > 0 ? `mbCount > ${scanThreshold}` : "false";
      searchCommand = `
      ${dateSetup}set outputText to ""
      set msgCount to 0
      set seenIds to {}
      set _timedOut to false
      set _skipped to ""
      set _notSearched to ""
      set _startedAt to current date
      repeat with mb in ${mbIter}
        if msgCount >= ${limit} then exit repeat
        set mbName to ""
        try
          ${mailboxPathFragment("mb", "mbName")}
        end try
        if ((current date) - _startedAt) > ${SEARCH_ACCOUNT_BUDGET_SECONDS} then
          set _timedOut to true
          set _notSearched to _notSearched & mbName & "${DIAG_ITEM_SEP}"
        else
          set mbCount to 0
          try
            set mbCount to count of messages of mb
          end try
          if (${scanGuard}) then
            set _timedOut to true
            set _skipped to _skipped & mbName & " (" & (mbCount as string) & ")${DIAG_ITEM_SEP}"
          else
            try
              ${buildMessageRowLoop({ collection: `messages of mb ${searchCondition}`, limit, dedup: true, dateFilter, withAttachments: true, trailing: ` & "${FIELD_SEP}" & mbName` })}
            on error _errMsg number _errNum
              set _timedOut to true
              set _notSearched to _notSearched & mbName & "${DIAG_ITEM_SEP}"
            end try
          end if
        end if
      end repeat
      return outputText & "${DIAG_MARKER}timedOut=" & (_timedOut as string) & "${DIAG_FIELD_SEP}skipped=" & _skipped & "${DIAG_FIELD_SEP}notSearched=" & _notSearched
    `;
    }

    const script = local
      ? buildAppLevelScript(`${localMailboxBindingFragment()}${searchCommand}`)
      : buildAccountScopedScript(targetAccount, searchCommand);
    const result = executeAppleScript(script, { timeoutMs: SEARCH_ACCOUNT_TIMEOUT_MS });

    if (!result.success) {
      // Whole-account script failed (most often the osascript process timeout /
      // SIGKILL on an unresponsive account). Surface it as a timeout rather than
      // a false empty result — that confusion is the heart of issue #24.
      console.error(`Failed to search messages in "${targetAccount}": ${result.error}`);
      return tagBackend(
        {
          messages: [],
          diagnostics: {
            partial: true,
            timedOutAccounts: [targetAccount],
            skippedLargeMailboxes: [],
            notSearchedMailboxes: [],
          },
        },
        targetAccount,
        "applescript"
      );
    }

    return tagBackend(
      this.parseSearchResult(result.output, resultMailbox, targetAccount, rowsIncludeMailbox),
      targetAccount,
      "applescript"
    );
  }

  /**
   * Split a per-account search payload into its message list and the DIAG
   * trailer, parse both, and return a SearchResult. See searchMessagesWithDiagnostics.
   */
  private parseSearchResult(
    output: string,
    mailbox: string,
    account: string,
    rowsIncludeMailbox = false
  ): SearchResult {
    const { payload, diagnostics } = splitSearchDiagnostics(output, account);
    const messages = payload.trim()
      ? this.parseMessageList(payload, mailbox, account, rowsIncludeMailbox)
      : [];
    return { messages, diagnostics };
  }

  /**
   * Get a message by ID.
   *
   * Note: Mail.app message IDs are unique per mailbox. Resolution goes through
   * `resolveById` — the remembered location first, then the bounded
   * cross-mailbox scan — taking the FIRST copy found rather than refusing an id
   * a label store repeats across INBOX / "All Mail": every caller of this reads
   * per-message metadata (get-thread's seed subject, a mutation error's mailbox
   * hint) that is identical across those copies.
   */
  getMessageById(id: string, deepAttachmentCheck = false): Message | null {
    this.lastMessageLookupError = undefined;
    // MIME-embedded attachments are invisible to AppleScript's `mail attachments`
    // object, so the only way to detect them is to scan the raw `source of msg`.
    // That reads the entire message (can be MB-sized), so it's the slowest part
    // of this path — now opt-in via `deepAttachmentCheck` rather than run on
    // every attachmentless message (#32). Default off: hasAttachments reflects
    // the fast attachment count only.
    const deepScan = deepAttachmentCheck
      ? `if hasAtt is "false" then
                  try
                    set rawSrc to source of msg
                    if rawSrc contains "Content-Disposition: attachment" then set hasAtt to "true"
                  end try
                end if`
      : "";
    // `msg`, `_hitMb` (its mailbox) and `_hitAcct` (its account's name) are
    // bound by both resolvers before this runs.
    const innerFetch = `
                set msgSubject to subject of msg
                set msgSender to sender of msg
                set d to date received of msg
                set msgDate to ${AS_DATE_TO_STRING}
                set msgRead to read status of msg as string
                set msgFlagged to flagged status of msg as string
                set msgJunk to junk mail status of msg as string
                set msgDeleted to deleted status of msg as string
                set msgMailbox to ""
                try
                  ${mailboxPathFragment("_hitMb", "msgMailbox")}
                end try
                set msgAccount to _hitAcct
                set hasAtt to "false"
                try
                  set attCount to count of mail attachments of msg
                  if attCount > 0 then set hasAtt to "true"
                end try
                ${deepScan}
                return msgSubject & "${FIELD_SEP}" & msgSender & "${FIELD_SEP}" & msgDate & "${FIELD_SEP}" & msgRead & "${FIELD_SEP}" & msgFlagged & "${FIELD_SEP}" & msgJunk & "${FIELD_SEP}" & msgDeleted & "${FIELD_SEP}" & msgMailbox & "${FIELD_SEP}" & msgAccount & "${FIELD_SEP}" & hasAtt`;

    const output = this.resolveById(id, innerFetch, undefined, { firstHit: true });
    if (output === null) return null;

    const parts = output.split(FIELD_SEP);
    if (parts.length < 9) return null;

    // Record id→location so a subsequent content/source fetch skips the scan.
    this.rememberLocation(id.toString(), parts[8], parts[7]);

    return {
      id: id.toString(),
      subject: parts[0],
      sender: parts[1],
      recipients: [],
      dateReceived: parseAppleScriptDate(parts[2]),
      isRead: parts[3] === "true",
      isFlagged: parts[4] === "true",
      isJunk: parts[5] === "true",
      isDeleted: parts[6] === "true",
      mailbox: parts[7],
      account: parts[8],
      hasAttachments: parts.length > 9 ? parts[9] === "true" : false,
    };
  }

  /**
   * Resolve numeric `id` and run `innerAction` against it — the ONE resolution
   * path behind every read-only by-id lookup (getMessageById,
   * getMessageContent, getMessageHeaders, getRawSource), so the four cannot
   * drift apart again. Returns the action's output, or null with
   * `lastMessageLookupError` set when there is something to say (#270):
   *
   *  1. Scoped, when a location is known — the caller's explicit `account` +
   *     `mailbox`, else the `idLocationIndex` entry (see `resolveScopedById`):
   *     - explicit hint, miss → a clean "not found in <account> / <mailbox>".
   *       NO fallback: the caller said where to look, and the cross-mailbox
   *       scan it would fall back to is the 20-50s operation @j5pu timed.
   *     - index entry, miss → the entry is stale (the message was moved, by
   *       another client or in Mail itself): evict it, then fall back to (2).
   *     - timeout on either → report it; no second 15s scan on top.
   *  2. Unscoped: every mailbox of every account plus the local store, but
   *     mailboxes above `getByIdScanThreshold()` are skipped and the walk stops
   *     at `BYID_SCAN_BUDGET_SECONDS`; a miss names what was not covered.
   */
  private resolveById(
    id: string,
    innerAction: string,
    hint: { account?: string; mailbox?: string } | undefined,
    opts: {
      firstHit?: boolean;
      requireScopedLocation?: boolean;
      requireCompleteCoverage?: boolean;
    } = {}
  ): string | null {
    const remembered = this.idLocationIndex.get(String(id));
    // An explicit account-only hint must not be satisfied by a remembered
    // location in a DIFFERENT account — numeric ids are per-mailbox counters,
    // so an unrelated message there can answer to the same number (#319).
    const usable =
      hint?.account && remembered && remembered.account !== hint.account ? undefined : remembered;
    const loc: ByIdLocation | undefined =
      hint?.account && hint?.mailbox
        ? { account: hint.account, mailbox: hint.mailbox, explicit: true }
        : usable
          ? { ...usable, explicit: false }
          : undefined;

    if (loc) {
      const scoped = this.resolveScopedById(id, loc, innerAction, opts.requireScopedLocation);
      if (scoped.kind === "hit") return scoped.output;
      if (scoped.kind === "done") return null;
      // kind === "fallback": stale index entry, already evicted.
    }

    // An account without a mailbox narrows the walk to that account.
    const account = hint?.account && !hint?.mailbox ? hint.account : undefined;
    const result = executeAppleScript(
      this.unscopedByIdScript(id, innerAction, { ...opts, account }),
      {
        timeoutMs: READ_ONLY_BYID_TIMEOUT_MS,
      }
    );
    if (!result.success || !result.output.trim()) {
      if (!result.success) {
        if (result.timedOut) this.lastMessageLookupError = timedOutScanningForId(id);
        else if (looksLikeMailNotRunning(result.error))
          this.lastMessageLookupError = mailNotRunningForId(id);
        console.error(`Failed to resolve message ${id}: ${result.error}`);
      }
      return null;
    }
    if (result.output.startsWith(MAIL_NOT_RUNNING_MARKER)) {
      this.lastMessageLookupError = mailNotRunningForId(id);
      return null;
    }
    if (result.output.startsWith(LOOKUP_ERROR_MARKER + BYID_BUSY_MARKER)) {
      this.lastMessageLookupError = mailBusyForId(id);
      return null;
    }
    if (result.output.startsWith(LOOKUP_ERROR_MARKER)) {
      const rawTail = result.output.slice(LOOKUP_ERROR_MARKER.length);
      // Persisted the moment the script reports it: the walk now stops right
      // after a probe times out (see unscopedByIdScript), so this outcome
      // always arrives instead of being lost to the 15s SIGKILL.
      this.stalledMailboxes.record(extractFreshlyStalledMailboxes(rawTail));
      this.lastMessageLookupError = describeUnscopedMiss(id, rawTail);
      return null;
    }
    return result.output;
  }

  /**
   * The scoped half of `resolveById`: open exactly `loc`'s mailbox and look for
   * the id there. `hit` carries the action's output; `done` means stop with
   * `lastMessageLookupError` set; `fallback` means the remembered location was
   * stale and has been evicted, so the caller should try the bounded scan.
   */
  private resolveScopedById(
    id: string,
    loc: ByIdLocation,
    innerAction: string,
    exactPathOnly = false
  ): { kind: "hit"; output: string } | { kind: "done" } | { kind: "fallback" } {
    const result = executeAppleScript(
      this.scopedByIdScript(loc.account, loc.mailbox, id, innerAction, exactPathOnly),
      { timeoutMs: READ_ONLY_BYID_TIMEOUT_MS }
    );
    const where = `${loc.account} / ${loc.mailbox}`;

    if (
      (result.success && result.output.startsWith(MAIL_NOT_RUNNING_MARKER)) ||
      (!result.success && !result.timedOut && looksLikeMailNotRunning(result.error))
    ) {
      // No fallback: the unscoped scan would find Mail.app just as absent.
      this.lastMessageLookupError = mailNotRunningForId(id);
      return { kind: "done" };
    }

    if (!result.success) {
      console.error(`Failed to read message ${id} from ${where}: ${result.error}`);
      if (result.timedOut) {
        // One mailbox did not answer in 15s — a second full scan would only
        // push the call past the client's own timeout.
        this.lastMessageLookupError = timedOutResolvingId(id);
        return { kind: "done" };
      }
      if (loc.explicit) {
        this.lastMessageLookupError = `Could not read message ${Number(id)} from ${where}: ${result.error ?? "AppleScript error"}`;
        return { kind: "done" };
      }
      this.forgetLocation(id);
      return { kind: "fallback" };
    }

    const scopedPrefix = LOOKUP_ERROR_MARKER + SCOPED_MISS_MARKER;
    if (result.output.trim() && !result.output.startsWith(scopedPrefix)) {
      return { kind: "hit", output: result.output };
    }

    const reason = result.output.startsWith(scopedPrefix)
      ? result.output.slice(scopedPrefix.length)
      : "nomessage";
    if (reason === "ambiguous" || reason === "ambiguousaccount") {
      this.lastMessageLookupError =
        reason === "ambiguousaccount"
          ? `Account "${loc.account}" is ambiguous — message ${Number(id)} was not looked up.`
          : `Mailbox "${loc.mailbox}" in "${loc.account}" is ambiguous — message ${Number(id)} was not looked up.`;
      return { kind: "done" };
    }
    if (!loc.explicit) {
      // Stale index entry: the message is no longer where it was last seen.
      this.forgetLocation(id);
      return { kind: "fallback" };
    }

    if (reason === "noaccount") {
      this.lastMessageLookupError = `Account "${loc.account}" not found — message ${Number(id)} was not looked up. Check the name with list-accounts.`;
    } else if (reason === "nomailbox") {
      this.lastMessageLookupError = `Mailbox "${loc.mailbox}" not found in account "${loc.account}" — message ${Number(id)} was not looked up. Check the names with list-mailboxes, or omit account/mailbox to scan every mailbox.`;
    } else if (reason.startsWith("error:")) {
      this.lastMessageLookupError = `Could not read message ${Number(id)} from ${where}: ${reason.slice("error:".length)}`;
    } else {
      this.lastMessageLookupError = `Message ${Number(id)} not found in ${where} — it may have been moved or deleted. Re-list or search to get its current id, or omit account/mailbox to scan every mailbox.`;
    }
    return { kind: "done" };
  }

  /** Drop a stale id→location entry (#270) so the next read doesn't retry it. */
  private forgetLocation(id: string): void {
    this.idLocationIndex.delete(String(id));
  }

  /**
   * The unscoped by-id resolution: walk every mailbox of every account, then the
   * local store (#183), and run `innerAction` with `msg` bound when EXACTLY one
   * mailbox holds the id (or on the first hit, with `firstHit`) —
   * `{LOOKUP_ERROR_MARKER}` prefixes both the not-found and the ambiguous
   * outcome. `_hitMb` / `_hitAcct` are bound to the hit's mailbox and account
   * name alongside `msg`.
   *
   * Bounded (#270): a mailbox above `getByIdScanThreshold()` messages is
   * skipped rather than probed, and the walk stops once it has run for
   * `BYID_SCAN_BUDGET_SECONDS`. Either way the not-found outcome carries a
   * `BYID_COVERAGE_MARKER` trailer naming what was not covered, so the caller
   * can say "not found in the mailboxes scanned; these large ones were not"
   * instead of a false flat "not found". A copy that sits only in a skipped
   * mailbox therefore no longer counts toward the ambiguity check — harmless
   * for these read-only lookups, whose copies are the same message.
   *
   * #270 follow-up (@j5pu, 2.20.7 retest) — three refinements:
   *
   *  - Names are prefetched: account names once (`name of every account`)
   *    and each account's mailbox leaf names once (`name of mailboxes of
   *    acct`), so the remembered-stalled check is a local string comparison
   *    instead of two Apple events per remembered entry per mailbox visited,
   *    and an early stop can name every mailbox it never reached without
   *    asking Mail.app anything more.
   *  - The account-name prefetch is itself capped at BYID_PROBE_TIMEOUT_SECONDS.
   *    It is trivially cheap, so if it does not answer Mail.app is still busy
   *    (usually draining a count an earlier call abandoned): return
   *    BYID_BUSY_MARKER rather than walk on and let small mailboxes' probes
   *    time out behind it — which would wrongly remember THEM as stalled.
   *  - A probe that times out (-1712) STOPS the walk on the spot. Mail.app
   *    keeps running the abandoned count, so every later event — the next
   *    probe, a `whose` scan, even the container walk that used to build the
   *    skip entry's display path — would queue behind it until the 15s
   *    SIGKILL, losing the very result that records the stall. The skip entry
   *    is built from the prefetched leaf name (no Apple event) and the script
   *    returns at once, so the caller always learns and persists it.
   */
  private unscopedByIdScript(
    id: string,
    innerAction: string,
    opts: { firstHit?: boolean; account?: string; requireCompleteCoverage?: boolean } = {}
  ): string {
    const threshold = getByIdScanThreshold();
    const scopeAcct = escapeForAppleScript(opts.account ?? "");
    // Remembered stalled mailboxes as one AppleScript list of
    // "Account<US>Leaf" strings, matched against prefetched names.
    const stalledKeys = threshold > 0 ? this.stalledMailboxes.keys() : [];
    const stalledList = `{${stalledKeys
      .map((key) => {
        const i = key.indexOf(STALLED_KEY_SEP);
        return `"${escapeForAppleScript(key.slice(0, i))}${FIELD_SEP}${escapeForAppleScript(key.slice(i + 1))}"`;
      })
      .join(", ")}}`;
    const stalledLabel = `size unknown (count probe exceeded ${BYID_PROBE_TIMEOUT_SECONDS}s)`;
    // Size guard for `mbVar`, whose account label is `acctNameExpr` and leaf
    // name `mbNameExpr` (both already-bound locals: no Apple event to read).
    // Runs only when the guard is on. `count of messages` is NOT reliably
    // cheap (#270 follow-up: ~5-7s on multi-hundred-thousand-message
    // mailboxes), so it is capped at BYID_PROBE_TIMEOUT_SECONDS; a cap hit
    // sets `_probeStalled`, which the caller turns into an immediate stop.
    const sizeGuard = (mbVar: string, acctNameExpr: string, mbNameExpr: string): string => {
      if (threshold <= 0) return "";
      const skipEntry = (sizeLabelExpr: string): string => `
              set _skipPath to ""
              try
                ${mailboxPathFragment(mbVar, "_skipPath")}
              end try
              set _skipped to _skipped & ${acctNameExpr} & " / " & _skipPath & " (" & ${sizeLabelExpr} & ")${DIAG_ITEM_SEP}"
              set _probe to false`;
      const probeBlock = `set _mbCount to -1
            set _probeErr to 0
            try
              with timeout of ${BYID_PROBE_TIMEOUT_SECONDS} seconds
                set _mbCount to count of messages of ${mbVar}
              end timeout
            on error number _probeErrNum
              set _probeErr to _probeErrNum
            end try
            if _probeErr is -1712 then
              set _skipped to _skipped & ${acctNameExpr} & " / " & ${mbNameExpr} & " (${stalledLabel})${DIAG_ITEM_SEP}"
              set _probe to false
              set _probeStalled to true
            else if _mbCount < 0 or _mbCount > ${threshold} then
              set _sizeLabel to "size unknown (count failed)"
              if _mbCount > -1 then set _sizeLabel to (_mbCount as string)
              ${skipEntry("_sizeLabel")}
            end if`;
      if (stalledKeys.length === 0) return probeBlock;
      return `if _stalledKeys contains {(${acctNameExpr} & "${FIELD_SEP}" & ${mbNameExpr})} then
              ${skipEntry('"size unknown (previously timed out)"')}
            else
              ${probeBlock}
            end if`;
    };
    const budgetCheck = (
      stopAtExpr: string
    ) => `if ((current date) - _startedAt) > ${BYID_SCAN_BUDGET_SECONDS} then
              set _budgetHit to true
              set _stopAt to ${stopAtExpr}
              exit repeat
            end if`;
    const hitFound = opts.firstHit ? "(count of _hits) > 0" : "false";
    const stopOnHit = opts.firstHit ? `if (count of _hits) > 0 then exit repeat` : "";
    const scanError = (accountExpr: string) =>
      opts.requireCompleteCoverage
        ? `on error\n                  set _unreached to _unreached & ${accountExpr} & " / " & _mbName & " (message lookup failed)${DIAG_ITEM_SEP}"`
        : "";
    return buildAppLevelScriptIfRunning(`
      try
        set _hits to {}
        set _hitMbs to {}
        set _hitAccts to {}
        set _names to ""
        set _skipped to ""
        set _unreached to ""
        set _budgetHit to false
        set _probeStalled to false
        set _stopAt to 0
        set _stalledKeys to ${stalledList}
        set _scopeAcct to "${scopeAcct}"
        set _acctSeen to false
        set _startedAt to current date
        set _acctNames to {}
        try
          with timeout of ${BYID_PROBE_TIMEOUT_SECONDS} seconds
            set _acctNames to name of every account
          end timeout
        on error number _busyErrNum
          if _busyErrNum is -1712 then return "${LOOKUP_ERROR_MARKER}${BYID_BUSY_MARKER}"
        end try
        set _ai to 0
        repeat with acct in accounts
          set _ai to _ai + 1
          if ${hitFound} then exit repeat
          set _acctName to ""
          if _ai <= (length of _acctNames) then set _acctName to item _ai of _acctNames
          if _acctName is "" then set _acctName to (name of acct)
          if _scopeAcct is not "" and _acctName is not _scopeAcct then
            -- Scoped to one account: leave the others alone.
            set _ai to _ai + 0
          else if _budgetHit or _probeStalled then
            -- Stopped early: name what is left without asking Mail.app.
            set _unreached to _unreached & _acctName & " (every mailbox)${DIAG_ITEM_SEP}"
          else
            set _acctSeen to true
            set _mbNames to {}
            try
              set _mbNames to name of mailboxes of acct
            end try
            set _mi to 0
            repeat with mb in mailboxes of acct
              set _mi to _mi + 1
              ${budgetCheck("_mi")}
              set _mbName to ""
              if _mi <= (length of _mbNames) then set _mbName to item _mi of _mbNames
              if _mbName is "" then set _mbName to (name of mb)
              set _probe to true
              ${sizeGuard("mb", "_acctName", "_mbName")}
              if _probeStalled then
                set _stopAt to _mi + 1
                exit repeat
              end if
              if _probe then
                try
                  set matchingMsgs to (messages of mb whose id is ${Number(id)})
                  if (count of matchingMsgs) > 0 then
                    set end of _hits to item 1 of matchingMsgs
                    set end of _hitMbs to (contents of mb)
                    set end of _hitAccts to _acctName
                    set _names to _names & _acctName & "/" & _mbName & ", "
                  end if
                ${scanError("_acctName")}
                end try
              end if
              ${stopOnHit}
            end repeat
            if _budgetHit or _probeStalled then
              if (length of _mbNames) > 0 then
                repeat with _ri from _stopAt to (length of _mbNames)
                  set _unreached to _unreached & _acctName & " / " & (item _ri of _mbNames) & "${DIAG_ITEM_SEP}"
                end repeat
              else
                set _unreached to _unreached & _acctName & " (remaining mailboxes)${DIAG_ITEM_SEP}"
              end if
            end if
          end if
        end repeat
        -- #183: local mailboxes belong to no account, so the walk above cannot
        -- reach them. Collect into the SAME _hits/_names, which means an id
        -- present both in an account and locally is now correctly reported as
        -- ambiguous rather than silently resolving to the account copy.
        if _scopeAcct is not "" and not _acctSeen then return "${LOOKUP_ERROR_MARKER}Account \\"" & _scopeAcct & "\\" not found — check the name with list-accounts."
        if _scopeAcct is not "" then
          -- Local mailboxes belong to no account.
          set _ai to _ai + 0
        else if _budgetHit or _probeStalled then
          set _unreached to _unreached & "${LOCAL_STORE_LABEL} (any local mailboxes)${DIAG_ITEM_SEP}"
        else if not (${hitFound}) then${localMailboxBindingFragment()}
          set _mi to 0
          repeat with mb in _mbs
            set _mi to _mi + 1
            ${budgetCheck("_mi")}
            set _mbName to ""
            try
              set _mbName to (name of mb)
            end try
            set _probe to true
            ${sizeGuard("mb", `"${LOCAL_STORE_LABEL}"`, "_mbName")}
            if _probeStalled then
              set _stopAt to _mi + 1
              exit repeat
            end if
            if _probe then
              try
                set matchingMsgs to (messages of mb whose id is ${Number(id)})
                if (count of matchingMsgs) > 0 then
                  set end of _hits to item 1 of matchingMsgs
                  set end of _hitMbs to (contents of mb)
                  set end of _hitAccts to "${LOCAL_STORE_LABEL}"
                  set _names to _names & "${LOCAL_STORE_LABEL}/" & _mbName & ", "
                end if
              ${scanError(`"${LOCAL_STORE_LABEL}"`)}
              end try
            end if
            ${stopOnHit}
          end repeat
          if (_budgetHit or _probeStalled) and _stopAt <= (length of _mbs) then
            set _unreached to _unreached & "${LOCAL_STORE_LABEL} (" & ((length of _mbs) - _stopAt + 1) & " more local mailboxes)${DIAG_ITEM_SEP}"
          end if
        end if
        ${opts.firstHit ? "" : `if (count of _hits) > 1 then return "${LOOKUP_ERROR_MARKER}${AMBIGUOUS_ID_PREFIX}${Number(id)} is present in more than one mailbox (" & _names & "); list or search that mailbox first so the read targets the right copy"`}
        ${opts.requireCompleteCoverage ? `if _skipped is not "" or _budgetHit or _probeStalled or _unreached is not "" then return "${LOOKUP_ERROR_MARKER}Source lookup incomplete${BYID_COVERAGE_MARKER}" & _skipped & "${DIAG_FIELD_SEP}" & (_budgetHit as string) & "${DIAG_FIELD_SEP}" & (_probeStalled as string) & "${DIAG_FIELD_SEP}" & _unreached` : ""}
        if (count of _hits) is 0 then return "${LOOKUP_ERROR_MARKER}Message not found${BYID_COVERAGE_MARKER}" & _skipped & "${DIAG_FIELD_SEP}" & (_budgetHit as string) & "${DIAG_FIELD_SEP}" & (_probeStalled as string) & "${DIAG_FIELD_SEP}" & _unreached
        if (count of _hits) ${opts.firstHit ? "> 0" : "is 1"} then
          set msg to item 1 of _hits
          set _hitMb to item 1 of _hitMbs
          set _hitAcct to item 1 of _hitAccts
          ${innerAction}
        end if
        return ""
      on error errMsg
        return ""
      end try
    `);
  }

  /**
   * Build an app-level AppleScript that opens exactly one account+mailbox, finds
   * the message with numeric `id` in it, and runs `innerAction` (which may assume
   * `msg`, `_hitMb` and `_hitAcct` are bound). Used by the by-id fast path
   * (`resolveScopedById`) so a message in a late-iterated large folder resolves
   * directly instead of via the timeout-prone full-mailbox scan.
   *
   * The mailbox name is resolved through `resolveMailbox` (so an alias like
   * "Sent"→"Sent Items" or a casing mismatch like "INBOX"→"Inbox" still opens the
   * right folder), and matched case-insensitively by iterating the account's
   * mailboxes — `mailbox "INBOX" of account …` throws on accounts whose inbox is
   * actually named "Inbox", which would silently drop us back to the slow scan.
   *
   * A miss is reported, not swallowed (#270): `{LOOKUP_ERROR_MARKER}
   * {SCOPED_MISS_MARKER}` followed by `noaccount`, `nomailbox`, `nomessage` or
   * `error:<Mail's text>`, so the caller can return a clean "not found in
   * <mailbox>" for an explicit hint instead of guessing.
   */
  private scopedByIdScript(
    account: string,
    mailbox: string,
    id: string,
    innerAction: string,
    exactPathOnly = false
  ): string {
    const resolved = this.resolveMailbox(mailbox, account, exactPathOnly);
    const miss = `${LOOKUP_ERROR_MARKER}${SCOPED_MISS_MARKER}`;
    // #183: a recorded location can now name the LOCAL store, which is not an
    // account — `first account whose name is "On My Mac"` would raise and drop
    // us to the slow full scan every time. Bind the mailbox at the application
    // level instead, through the same ownership filter.
    const bind = isLocalStoreLabel(account)
      ? `${localMailboxBindingFragment()}
        set _hitAcct to "${LOCAL_STORE_LABEL}"
        set targetMb to missing value
        set _localMatches to {}
        ignoring case
          repeat with mb in _mbs
            set _mbPath to ""
            ${mailboxPathFragment("mb", "_mbPath")}
            if _mbPath is "${escapeForAppleScript(resolved)}" then
              set end of _localMatches to mb
            end if
          end repeat
        end ignoring
        if (count of _localMatches) > 1 then return "${miss}ambiguous"
        if (count of _localMatches) is 1 then set targetMb to item 1 of _localMatches`
      : `set _scopeAccounts to {}
        repeat with _scopeAccount in accounts
          if (name of _scopeAccount) is "${escapeForAppleScript(account)}" then set end of _scopeAccounts to _scopeAccount
        end repeat
        if (count of _scopeAccounts) > 1 then return "${miss}ambiguousaccount"
        if (count of _scopeAccounts) is 0 then return "${miss}noaccount"
        set acct to item 1 of _scopeAccounts
        set _hitAcct to (name of acct)
        set targetMb to missing value
        set _scopeMatches to {}
        ignoring case
          repeat with mb in mailboxes of acct
            set _mbPath to ""
            ${mailboxPathFragment("mb", "_mbPath")}
            if _mbPath is "${escapeForAppleScript(resolved)}" then
              set end of _scopeMatches to mb
            end if
          end repeat
        end ignoring
        if (count of _scopeMatches) > 1 then return "${miss}ambiguous"
        if (count of _scopeMatches) is 1 then set targetMb to item 1 of _scopeMatches`;
    return buildAppLevelScriptIfRunning(`
      try
        ${bind}
        if targetMb is missing value then return "${miss}nomailbox"
        set _hitMb to (contents of targetMb)
        set matchingMsgs to (messages of targetMb whose id is ${Number(id)})
        if (count of matchingMsgs) is 0 then return "${miss}nomessage"
        set msg to item 1 of matchingMsgs
        ${innerAction}
        return ""
      on error errMsg
        return "${miss}error:" & errMsg
      end try
    `);
  }

  /**
   * Get the content of a message.
   *
   * @param id - Message ID
   * @param includeHtml - When true, also fetch the raw MIME source and extract
   *   the `text/html` body part into `htmlContent`. This is opt-in because the
   *   source can be MB-sized (it includes base64 attachments) and the plain-text
   *   path doesn't need it; fetching it unconditionally was both slow and, worse,
   *   returned the entire raw MIME blob mislabeled as HTML (#32).
   * @param hint - Explicit account + mailbox (both required to take effect):
   *   the read opens that one mailbox and, on a miss, reports "not found in
   *   <account> / <mailbox>" without scanning anywhere else (#270).
   */
  getMessageContent(
    id: string,
    includeHtml = false,
    hint?: { account?: string; mailbox?: string },
    options?: { requireScopedLocation?: boolean }
  ): MessageContent | null {
    this.lastMessageLookupError = undefined;
    if (options?.requireScopedLocation && !(hint?.account && hint.mailbox)) {
      this.lastMessageLookupError = "A source account and mailbox are required for this read.";
      return null;
    }
    // Opt-in disk read (Envelope Index → .emlx): no `whose id is` lookup, which
    // times out on very large mailboxes. Any miss falls through to AppleScript.
    // Compose explicitly requires a scoped read: the local envelope index
    // resolves by numeric id alone and cannot prove that it belongs there.
    // Other reads retain the existing opt-in index behavior.
    if (isEnvelopeIndexEnabled() && /^\d+$/.test(id) && !options?.requireScopedLocation) {
      const stored = readMessageFromStore(Number(id), { includeHtml });
      if ("reason" in stored) {
        console.error(`[envelopeIndex] get ${id}: falling back to AppleScript — ${stored.reason}`);
      } else {
        return {
          id,
          subject: stored.subject,
          plainText: stored.plainText,
          ...(stored.htmlContent !== undefined ? { htmlContent: stored.htmlContent } : {}),
          rfcMessageId: stored.rfcMessageId,
          ...(stored.dateSent
            ? { dateSent: plausibleDateSent(stored.dateSent, stored.dateReceived) }
            : {}),
          ...(stored.dateReceived ? { dateReceived: stored.dateReceived } : {}),
        };
      }
    }
    // Only `source of msg` is fetched when HTML is requested. `content of msg`
    // is the plain-text body and is always cheap.
    const sourceFetch = includeHtml
      ? `set htmlSource to ""\n                try\n                  set htmlSource to source of msg\n                end try`
      : `set htmlSource to ""`;

    // Shared per-message read: subject, RFC Message-ID (`message id`; empty when
    // the message carries none), plain-text content and — only when requested —
    // the raw source. `msg` must already be bound.
    const innerFetch = `
                set msgSubject to subject of msg
                set msgRfcId to ""
                try
                  set msgRfcId to message id of msg
                end try
                set msgContent to content of msg
                ${sourceFetch}
                ${AS_MESSAGE_DATES_FRAGMENT}
                return msgSubject & "${MSGID_MARKER}" & msgRfcId & "${DATES_MARKER}" & msgDates & "${CONTENT_MARKER}" & msgContent & "${HTML_MARKER}" & htmlSource`;

    // Scoped fast path (explicit hint, else the remembered location), then the
    // bounded cross-mailbox scan — see resolveById.
    const output = this.resolveById(id, innerFetch, hint, options);
    return output === null ? null : this.parseMessageContent(id, output, includeHtml);
  }

  /**
   * Parse the marker-delimited output of a getMessageContent AppleScript into a
   * MessageContent, or null when the payload is malformed.
   */
  private parseMessageContent(
    id: string,
    output: string,
    includeHtml: boolean
  ): MessageContent | null {
    const htmlSplit = output.split(HTML_MARKER);
    const contentPart = htmlSplit[0];
    const rawSource = htmlSplit.length > 1 ? htmlSplit[1] : "";

    const parts = contentPart.split(CONTENT_MARKER);
    if (parts.length < 2) return null;

    // parts[0] is `subject{MSGID_MARKER}rfcMessageId` — split the RFC Message-ID
    // (added for stable, session-independent dedup) back out of the subject.
    const subjParts = parts[0].split(MSGID_MARKER);
    const subject = subjParts[0];
    // The Message-ID half may carry a trailing `{DATES_MARKER}sent|received` pair
    // (#224); a script that predates the marker simply yields no dates.
    const idAndDates = (subjParts.length > 1 ? subjParts[1] : "").split(DATES_MARKER);
    const rfcMessageId = normalizeRfcMessageId(idAndDates[0]);
    const { dateSent: mailDateSent, dateReceived } = parseMessageDates(idAndDates[1] ?? "");
    // #234 §2b: Mail's `date sent` is not always the Date: header. For a header
    // it cannot parse, Mail substitutes a timestamp of its own — 2024-08-24 for a
    // 2007 message that arrived 2014-01-14 in @j5pu's mailbox. A send time years
    // after arrival is impossible, so it is omitted rather than passed off as the
    // author's; ordinary sender clock skew is well inside the tolerance.
    const dateSent = plausibleDateSent(mailDateSent, dateReceived);

    // Extract the actual text/html body from the raw MIME source rather than
    // returning the whole source. Falls back to undefined when the message has
    // no HTML part (e.g. a plain-text-only email).
    const htmlContent =
      includeHtml && rawSource ? extractHtmlBody(rawSource) || undefined : undefined;

    return {
      id: id.toString(),
      subject,
      plainText: parts[1],
      htmlContent,
      rfcMessageId,
      ...(dateSent ? { dateSent } : {}),
      ...(dateReceived ? { dateReceived } : {}),
    };
  }

  /**
   * Fetch ONLY the raw RFC 5322 header block of a message (#224) — Mail's
   * `all headers` property — plus its `date received`, so the caller can show the
   * arrival timestamp beside the author's `Date:` header. Same resolution as
   * getMessageContent (resolveById); never reads the body or source.
   * Returns null (with `lastMessageLookupError` set when Mail said why) on a miss.
   */
  getMessageHeaders(
    id: string,
    hint?: { account?: string; mailbox?: string }
  ): { raw: string; dateReceived?: Date } | null {
    this.lastMessageLookupError = undefined;
    const innerFetch = `
                set msgHeaders to ""
                try
                  set msgHeaders to all headers of msg
                end try
                ${AS_MESSAGE_DATES_FRAGMENT}
                return msgDates & "${DATES_MARKER}" & msgHeaders`;

    const output = this.resolveById(id, innerFetch, hint);
    if (output === null) return null;
    const idx = output.indexOf(DATES_MARKER);
    if (idx === -1) return null;
    const { dateReceived } = parseMessageDates(output.slice(0, idx));
    const raw = output.slice(idx + DATES_MARKER.length);
    if (!raw.trim()) return null;
    return { raw, ...(dateReceived ? { dateReceived } : {}) };
  }

  /**
   * Get the raw MIME source of a message.
   * Used as fallback for attachment extraction when AppleScript
   * mail attachments returns empty.
   *
   * Uses the same short `READ_ONLY_BYID_TIMEOUT_MS` as the other by-id reads
   * (#270) — `source of msg` returning the entire raw message, base64
   * attachments included, is documented elsewhere as taking "several
   * seconds" for a 20MB attachment over Exchange/IMAP, comfortably inside
   * that budget; a call still running past it is a wedged scripting bridge,
   * not legitimate transfer time, so there is no case where the old 120s
   * ceiling was buying a real result a shorter one would have missed.
   * Same resolution as getMessageContent (resolveById).
   */
  getRawSource(
    id: string,
    hint?: { account?: string; mailbox?: string },
    options?: { requireScopedLocation?: boolean }
  ): string | null {
    this.lastMessageLookupError = undefined;
    if (options?.requireScopedLocation && !(hint?.account && hint.mailbox)) {
      this.lastMessageLookupError = "A source account and mailbox are required for this read.";
      return null;
    }
    return this.resolveById(id, "return source of msg", hint, options);
  }

  /** Read a numeric message's source and owning location in the same strict lookup. */
  getRawSourceWithLocation(id: string): { raw: string; account: string; mailbox: string } | null {
    this.lastMessageLookupError = undefined;
    const output = this.resolveById(
      id,
      `set _sourceMailbox to ""
       ${mailboxPathFragment("_hitMb", "_sourceMailbox")}
       if _hitAcct contains "${FIELD_SEP}" or _sourceMailbox contains "${FIELD_SEP}" then return "invalid-source-scope"
       return _hitAcct & "${FIELD_SEP}" & _sourceMailbox & "${FIELD_SEP}" & (source of msg)`,
      undefined,
      { requireCompleteCoverage: true }
    );
    if (output === null) return null;
    const first = output.indexOf(FIELD_SEP);
    const second = output.indexOf(FIELD_SEP, first + 1);
    if (first < 1 || second <= first + 1 || !output.slice(second + 1).trim()) {
      this.lastMessageLookupError =
        "Mail could not return a readable source with its account and mailbox.";
      return null;
    }
    return {
      account: output.slice(0, first),
      mailbox: output.slice(first + 1, second),
      raw: output.slice(second + 1),
    };
  }

  /**
   * List messages in a mailbox.
   *
   * @param mailbox - Mailbox to list from (default: INBOX)
   * @param account - Account to list from
   * @param limit - Maximum number of messages
   * @returns Array of messages
   */
  listMessages(
    mailbox?: string,
    account?: string,
    limit = 50,
    from?: string,
    offset = 0
  ): Message[] {
    return this.listMessagesWithDiagnostics(mailbox, account, limit, from, offset).messages;
  }

  /**
   * List messages, returning matches plus coverage diagnostics.
   *
   * Like `searchMessages`, the unscoped (all-mailboxes) path used to iterate
   * `messages of mb` over every mailbox with a swallowing per-mailbox `try`,
   * so a large IMAP/Gmail mailbox timed out and the method returned `[]` — a
   * false "No messages found." This applies the same #24 discipline: skip
   * mailboxes above the scan threshold (reported), enforce a per-account
   * wall-clock budget, capture per-mailbox timeouts, and surface all of it as a
   * partial result. (by-id lookups don't need this — `whose id is` is indexed
   * and returns instantly even on a 44k-message mailbox.)
   */
  listMessagesWithDiagnostics(
    mailbox?: string,
    account?: string,
    limit = 50,
    from?: string,
    offset = 0
  ): SearchResult {
    // If no account specified, list across all accounts and merge diagnostics.
    if (!account) {
      const { accounts, failed, error } = this.listAccountsChecked();
      const allMessages: Message[] = [];
      const diagnostics: SearchDiagnostics = {
        partial: false,
        timedOutAccounts: [],
        skippedLargeMailboxes: [],
        notSearchedMailboxes: [],
      };
      if (failed) noteAccountListFailure(diagnostics, error); // #346
      for (const acct of accounts) {
        if (allMessages.length >= limit) break;
        const remaining = limit - allMessages.length;
        // See the identical guard in searchMessagesWithDiagnostics: an
        // ambiguous-leaf throw from resolveMailbox must degrade like every
        // other per-account failure, not discard accounts already gathered.
        try {
          const res = this.listMessagesWithDiagnostics(mailbox, acct.name, remaining, from, offset);
          allMessages.push(...res.messages);
          mergeSearchDiagnostics(diagnostics, res.diagnostics);
        } catch (err) {
          diagnostics.partial = true;
          const message = err instanceof Error ? err.message : String(err);
          diagnostics.notSearchedMailboxes.push(`${acct.name} / ${mailbox ?? "*"}: ${message}`);
        }
      }
      return { messages: allMessages.slice(0, limit), diagnostics };
    }

    // #183: the local store is addressed by its synthetic label and has no
    // `tell account` form. Only an EXPLICIT request selects it — resolveAccount
    // is untouched and can still only ever return a real account.
    const local = isLocalStoreLabel(account);
    const targetAccount = local ? LOCAL_STORE_LABEL : this.resolveAccount(account);

    const safeFrom = from ? escapeForAppleScript(from) : "";
    const fromFilter = from ? `whose sender contains "${safeFrom}"` : "";
    const scanThreshold = getMailboxScanThreshold();
    // What the "every mailbox" loops iterate. Inside `tell account` the bare
    // `mailboxes` binds to the account's; at application level the local branch
    // iterates the ownership-filtered `_mbs` instead (#183).
    const mbIter = local ? "_mbs" : "mailboxes";

    let listCommand: string;
    let resultMailbox = mailbox || "INBOX";
    // Must track the `if (mailbox)` branch below exactly — see the identical
    // note in searchMessagesWithDiagnostics.
    let rowsIncludeMailbox = !mailbox;

    if (mailbox) {
      // List from a specific mailbox. Caller-scoped, so no count-guard skip, but
      // wrap the scan so a timeout is reported as partial, not a false empty.
      const targetMailbox = this.resolveMailbox(mailbox, targetAccount);
      resultMailbox = targetMailbox;

      // Gmail virtual-INBOX (BUG A1, ported from searchMessagesWithDiagnostics):
      // a Gmail-style account's literal "INBOX" mailbox is an empty shell — mail
      // actually received lives under the "All Mail"/"Important" special
      // mailboxes. Without this, list-messages (unlike search-messages) silently
      // returns a small, shifting subset of the account's real inbox contents.
      // See BUG A / issue: Gmail virtual-INBOX handling.
      const gmailInbox = isInboxScope(mailbox)
        ? this.gmailReceivingMailboxesForAccount(targetAccount)
        : null;

      if (gmailInbox) {
        rowsIncludeMailbox = true;
        const nameList = appleScriptLowerNameList(gmailInbox);
        listCommand = `
      set outputText to ""
      set _timedOut to false
      set _notSearched to ""
      set _wantNames to ${nameList}
      set msgCount to 0
      set skipped to 0
      set seenIds to {}
      repeat with mb in ${mbIter}
        if msgCount >= ${limit} then exit repeat
        set mbName to ""
        try
          ${mailboxPathFragment("mb", "mbName")}
        end try
        ignoring case
          if _wantNames contains (name of mb) then
            try
              ${buildMessageRowLoop({ collection: `messages of mb ${fromFilter}`, limit, offset, dedup: true, withAttachments: true, trailing: ` & "${FIELD_SEP}" & mbName` })}
            on error _errMsg number _errNum
              set _timedOut to true
              set _notSearched to _notSearched & mbName & "${DIAG_ITEM_SEP}"
            end try
          end if
        end ignoring
      end repeat
      return outputText & "${DIAG_MARKER}timedOut=" & (_timedOut as string) & "${DIAG_FIELD_SEP}skipped=${DIAG_FIELD_SEP}notSearched=" & _notSearched
    `;
      } else {
        listCommand = `
      set outputText to ""
      set _timedOut to false
      set _notSearched to ""
      ${mailboxLookupFragment(mbIter, targetMailbox, "theMailbox", this.mailboxIndexHint(targetAccount, targetMailbox))}
      set msgCount to 0
      set skipped to 0
      if theMailbox is missing value then
        set _timedOut to true
        set _notSearched to "${escapeForAppleScript(targetMailbox)}${DIAG_ITEM_SEP}"
      else
        try
          ${buildMessageRowLoop({ collection: `messages of theMailbox ${fromFilter}`, limit, offset, withAttachments: true })}
        on error _errMsg number _errNum
          set _timedOut to true
          set _notSearched to "${escapeForAppleScript(targetMailbox)}${DIAG_ITEM_SEP}"
        end try
      end if
      return outputText & "${DIAG_MARKER}timedOut=" & (_timedOut as string) & "${DIAG_FIELD_SEP}skipped=${DIAG_FIELD_SEP}notSearched=" & _notSearched
    `;
      }
    } else {
      // List from ALL mailboxes — skip mailboxes over the scan threshold, enforce
      // the per-account budget, capture per-mailbox timeouts; dedup by message ID.
      const scanGuard = scanThreshold > 0 ? `mbCount > ${scanThreshold}` : "false";
      listCommand = `
      set outputText to ""
      set msgCount to 0
      set skipped to 0
      set seenIds to {}
      set _timedOut to false
      set _skipped to ""
      set _notSearched to ""
      set _startedAt to current date
      repeat with mb in ${mbIter}
        if msgCount >= ${limit} then exit repeat
        set mbName to ""
        try
          ${mailboxPathFragment("mb", "mbName")}
        end try
        if ((current date) - _startedAt) > ${SEARCH_ACCOUNT_BUDGET_SECONDS} then
          set _timedOut to true
          set _notSearched to _notSearched & mbName & "${DIAG_ITEM_SEP}"
        else
          set mbCount to 0
          try
            set mbCount to count of messages of mb
          end try
          if (${scanGuard}) then
            set _timedOut to true
            set _skipped to _skipped & mbName & " (" & (mbCount as string) & ")${DIAG_ITEM_SEP}"
          else
            try
              ${buildMessageRowLoop({ collection: `messages of mb ${fromFilter}`, limit, dedup: true, offset, withAttachments: true, trailing: ` & "${FIELD_SEP}" & mbName` })}
            on error _errMsg number _errNum
              set _timedOut to true
              set _notSearched to _notSearched & mbName & "${DIAG_ITEM_SEP}"
            end try
          end if
        end if
      end repeat
      return outputText & "${DIAG_MARKER}timedOut=" & (_timedOut as string) & "${DIAG_FIELD_SEP}skipped=" & _skipped & "${DIAG_FIELD_SEP}notSearched=" & _notSearched
    `;
    }

    const script = local
      ? buildAppLevelScript(`${localMailboxBindingFragment()}${listCommand}`)
      : buildAccountScopedScript(targetAccount, listCommand);
    const result = executeAppleScript(script, { timeoutMs: SEARCH_ACCOUNT_TIMEOUT_MS });

    if (!result.success) {
      // Whole-account failure — surface as a timeout, not a false empty (#24/#29).
      console.error(`Failed to list messages in "${targetAccount}": ${result.error}`);
      return {
        messages: [],
        diagnostics: {
          partial: true,
          timedOutAccounts: [targetAccount],
          skippedLargeMailboxes: [],
          notSearchedMailboxes: [],
        },
      };
    }

    return this.parseSearchResult(result.output, resultMailbox, targetAccount, rowsIncludeMailbox);
  }

  /**
   * Parse message list output from AppleScript.
   *
   * Row shape (since the flagColor field was added, #286 — see
   * buildMessageRowLoop):
   *   id|subject|sender|dateReceived|dateSent|read|flagged|flagColorRaw[|mailbox][|hasAtt]
   *
   * Two emission schemas, disambiguated by length:
   *   9 fields: single-mailbox — ...|flagColorRaw|hasAtt (mailbox from caller)
   *   10 fields: all-mailboxes — ...|flagColorRaw|mailbox|hasAtt
   *
   * `hasAttachments` here is the fast-path AppleScript count only; it will
   * false-negative for MIME-embedded attachments (a known AppleScript
   * limitation). Use getMessage or list-attachments for authoritative info.
   */
  private parseMessageList(
    output: string,
    mailbox: string,
    account: string,
    rowsIncludeMailbox = false
  ): Message[] {
    const items = output.split(RECORD_SEP);
    const messages: Message[] = [];

    for (const item of items) {
      const parts = item.split(FIELD_SEP);
      if (parts.length < 8) continue;

      let msgMailbox = mailbox;
      let hasAttachments = false;
      if (rowsIncludeMailbox && parts.length >= 9) {
        msgMailbox = parts[8];
        hasAttachments = parts.length >= 10 ? parts[9] === "true" : false;
      } else if (parts.length === 9) {
        hasAttachments = parts[8] === "true";
      }

      const msgId = parts[0].trim();
      const dateReceived = parseAppleScriptDate(parts[3]);
      // Same omitted-not-invented contract as the IMAP rows and get-message
      // (#224/#234): a message with no `Date:` header, or one Mail invented a
      // date for, must not surface as a real dateSent.
      const dateSent = plausibleDateSent(parseAppleScriptDate(parts[4]), dateReceived);
      // Apple's `flag index`: -1 (or unparseable) means no explicit color —
      // unflagged, or flagged with Mail's plain default (#286).
      const flagColor = flagColorName(Number(parts[7]));
      messages.push({
        id: msgId,
        subject: parts[1],
        sender: parts[2],
        recipients: [],
        dateReceived,
        ...(dateSent ? { dateSent } : {}),
        isRead: parts[5] === "true",
        isFlagged: parts[6] === "true",
        ...(flagColor ? { flagColor } : {}),
        isJunk: false,
        isDeleted: false,
        mailbox: msgMailbox,
        account,
        hasAttachments,
      });
      // Remember where this id lives so a later by-id fetch can open the one
      // right mailbox instead of scanning every mailbox (avoids the Sent-Items
      // timeout, see idLocationIndex).
      this.rememberLocation(msgId, account, msgMailbox);
    }

    return messages;
  }

  /**
   * Send an email.
   *
   * @param to - Recipient email addresses
   * @param subject - Email subject
   * @param body - Email body (plain text)
   * @param cc - CC recipients
   * @param bcc - BCC recipients
   * @param account - Account name or exact address to send from; resolved to one
   *   address and verified before sending (see `utils/senderAccount.ts`)
   * @returns `from` is the sender Mail.app actually used
   */
  // ───────────────────────────────────────────────────────────────────
  // KNOWN BUG: outgoing emails sent via AppleScript on macOS 15+ get wrapped
  // in <blockquote type="cite"> under the Apple-Mail-URLShareWrapperClass
  // template, so they render to recipients as quoted/forwarded content.
  // Plain-text alternative gets `>` prefixes on every line.
  //
  // Reproduces with EVERY AppleScript message-creation pattern I tried:
  //   • make new outgoing message with properties {content: ..., ...}
  //   • make new outgoing message (no content) + `set content of newMessage`
  //   • setting `default message format` to plain format first
  //
  // Apple radar FB11734014 (open since Ventura, no movement).
  // Discussion: https://forums.macrumors.com/threads/applescript-creating-a-
  //   new-message-in-mail-app-is-causing-weird-formatting-issues.2385052/
  //
  // FIX (v1.6.0): send-email now accepts `transport: "smtp"`, which bypasses
  // Mail.app and submits clean MIME directly via nodemailer (creds from the
  // Keychain). See src/services/smtpMailer.ts. This AppleScript path remains
  // the default for back-compat and for users who don't configure SMTP, so the
  // wrapping behavior below is unchanged for them.
  // Tracking issue: https://github.com/sweetrb/apple-mail-mcp/issues/12
  // ───────────────────────────────────────────────────────────────────
  sendEmail(
    to: string[],
    subject: string,
    body: string,
    cc?: string[],
    bcc?: string[],
    account?: string,
    attachments?: AttachmentInput[],
    nativeEditor = false
  ): ComposeResult {
    if (nativeEditor) {
      return this.composeNative("send", body, attachments, { to, subject, cc, bcc, account });
    }
    const safeSubject = escapeForAppleScript(subject);
    const safeBody = escapeForAppleScriptBody(body);

    // Build recipient additions
    let recipientCommands = "";
    for (const addr of to) {
      recipientCommands += `make new to recipient at end of to recipients with properties {address:"${escapeForAppleScript(addr)}"}\n`;
    }
    if (cc) {
      for (const addr of cc) {
        recipientCommands += `make new cc recipient at end of cc recipients with properties {address:"${escapeForAppleScript(addr)}"}\n`;
      }
    }
    if (bcc) {
      for (const addr of bcc) {
        recipientCommands += `make new bcc recipient at end of bcc recipients with properties {address:"${escapeForAppleScript(addr)}"}\n`;
      }
    }

    // Inline (base64) attachments are written to temp files first (B4), then
    // cleaned up after the send. Plain paths are canonicalized and checked
    // against the attachment read policy first.
    const mat = materializeAttachments(attachments);
    try {
      return this.composeWithCommands(
        "send",
        recipientCommands,
        safeSubject,
        safeBody,
        account,
        buildAttachmentCommands(mat.paths)
      );
    } finally {
      mat.cleanup();
    }
  }

  /**
   * Native editor transaction: create once, paste only the authored HTML, then
   * re-identify and finalize once. Any failure leaves the compose for inspection.
   * Neither creation nor finalization assigns Mail's body/content property.
   */
  private composeNative(
    mode: "send" | "draft",
    body: string,
    attachments: AttachmentInput[] | undefined,
    options: {
      to?: string[];
      subject?: string;
      cc?: string[];
      bcc?: string[];
      account?: string;
      id?: string;
      kind?: "reply" | "forward";
      replyAll?: boolean;
      source?: { account: string; mailbox: string; messageId?: string };
    }
  ): ComposeResult {
    if (!options.kind && !options.account) {
      return {
        success: false,
        error: "Native composition requires an explicit sender account or address.",
      };
    }
    const preflight = nativeEditorPreflight();
    if (!preflight.success) return preflight;

    let pinnedAddress: string | undefined;
    if (!options.kind) {
      const sender = this.resolveSender(options.account);
      if ("error" in sender) return { success: false, error: sender.error };
      pinnedAddress = sender.address;
      if (!pinnedAddress) return { success: false, error: "Could not resolve the native sender." };
    }

    // Materialize and policy-check every attachment before creating any compose.
    const mat = materializeAttachments(attachments);
    try {
      // Authorized, canonical paths. They are pasted into the editor after the
      // prose: Mail's scripting `make new attachment` rebuilds the body from a
      // model that lacks what the editor shows, discarding prose and quotation.
      const attachmentPaths = mat.paths.map((filePath) => resolveAttachmentReadPath(filePath));
      const marker = `MCP Native ${randomUUID()}`;
      const endMarker = `:native-end:${randomUUID()}`;
      const safeMarker = escapeForAppleScript(marker);
      let creation: string;
      if (options.kind) {
        creation = `${nativeParentSender}
          set _nativeMessage to ${options.kind} msg with opening window${options.kind === "reply" && options.replyAll ? " with reply to all" : ""}
          set sender of _nativeMessage to _nativeSender`;
      } else {
        creation = `set _nativeSender to "${escapeForAppleScript(pinnedAddress!)}"
          set _nativeMessage to make new outgoing message with properties {subject:"${escapeForAppleScript(options.subject ?? "")}", visible:true}
          set sender of _nativeMessage to _nativeSender`;
      }
      for (const kind of ["to", "cc", "bcc"] as const) {
        for (const address of options[kind] ?? []) {
          creation += `\nmake new ${kind} recipient at end of ${kind} recipients of _nativeMessage with properties {address:"${escapeForAppleScript(address)}"}`;
        }
      }
      creation += `
        set _nativeActualSender to sender of _nativeMessage as text
        if not (_nativeActualSender is _nativeSender or _nativeActualSender ends with "<" & _nativeSender & ">") then error "Native compose sender verification failed; compose retained."
        set _nativeSubject to subject of _nativeMessage as text
        set subject of _nativeMessage to "${safeMarker}"
        ${nativeRecipientFingerprint("_nativeMessage")}
        return "native-compose:" & (id of _nativeMessage as text) & linefeed & _nativeSender & linefeed & _nativeRecipients & linefeed & _nativeSubject & "${endMarker}"`;
      const creationScript = options.kind
        ? this.findMessageScript(options.id!, creation, false, options.source)
        : buildAppLevelScript(
            `try\n${creation}\non error errMsg\nreturn "error:" & errMsg\nend try`
          );
      if (!options.kind) this.beginMutation();
      const created = executeAppleScript(creationScript, { timeoutMs: 60000, maxRetries: 1 });
      if (
        !created.success ||
        !created.output.startsWith("native-compose:") ||
        !created.output.endsWith(endMarker)
      ) {
        return {
          success: false,
          error:
            "Native compose creation or identity verification failed; inspect Mail drafts before retrying.",
        };
      }
      const metadata = created.output.slice("native-compose:".length, -endMarker.length);
      const first = metadata.indexOf("\n");
      const second = metadata.indexOf("\n", first + 1);
      const third = metadata.indexOf("\n", second + 1);
      const messageId = Number(metadata.slice(0, first));
      const expectedSender = metadata.slice(first + 1, second);
      const recipients = metadata.slice(second + 1, third);
      const originalSubject = metadata.slice(third + 1);
      if (
        first < 1 ||
        second < first ||
        third < second ||
        !Number.isSafeInteger(messageId) ||
        messageId < 0 ||
        !expectedSender ||
        extractAddress(expectedSender) !== expectedSender ||
        (pinnedAddress && expectedSender.toLowerCase() !== pinnedAddress.toLowerCase())
      ) {
        return {
          success: false,
          error: "Native compose returned an invalid identity; compose retained for inspection.",
        };
      }
      // Files first, at the top of the editor; the prose then goes in above
      // them, which leaves the files under the authored text and above a
      // quoted original or a signature.
      if (attachmentPaths.length) {
        const attached = attachNativeFiles({
          messageId,
          markerSubject: marker,
          expectedSender,
          paths: attachmentPaths,
        });
        if (!attached.success) return attached;
      }
      // Mail joins the last pasted line with what follows it, so an empty
      // line is added to keep the files off the closing line of the prose.
      const inserted = insertNativeAuthoredBody({
        messageId,
        markerSubject: marker,
        body: attachmentPaths.length && body.trim() ? `${body.replace(/\s+$/, "")}\n` : body,
        expectedSender,
      });
      if (!inserted.success) return inserted;

      const guard = `set _nativeMatches to (every outgoing message whose id is ${messageId})
        if (count of _nativeMatches) is not 1 then error "Native compose identity changed; nothing finalized."
        set _nativeMessage to item 1 of _nativeMatches
        if (subject of _nativeMessage as text) is not "${safeMarker}" then error "Native compose subject changed; nothing finalized."
        set _nativeActualSender to sender of _nativeMessage as text
        if not (_nativeActualSender is "${escapeForAppleScript(expectedSender)}" or _nativeActualSender ends with "<${escapeForAppleScript(expectedSender)}>") then error "Native compose sender changed; nothing finalized."
        ${nativeRecipientFingerprint("_nativeMessage")}
        if _nativeRecipients is not (${nativeTextLiteral(recipients)}) then error "Native compose recipients changed; nothing finalized."`;
      const finalized = executeAppleScript(
        buildAppLevelScript(`try
        ${guard}
        set subject of _nativeMessage to (${nativeTextLiteral(originalSubject)})
        ${mode === "send" ? 'set _nativeSent to send _nativeMessage\nif _nativeSent is not true then error "Mail did not accept the native send; inspect the compose before retrying."' : draftSaveBlock("_nativeMessage")}
        return "native-finalized"
      on error errMsg
        return "error:" & errMsg
      end try`),
        { timeoutMs: 60000, maxRetries: 1 }
      );
      if (!finalized.success || finalized.output !== "native-finalized") {
        return {
          success: false,
          error:
            "Native compose finalization failed or is uncertain; inspect Sent, Outbox, and Drafts before retrying.",
        };
      }
      return { success: true, from: expectedSender };
    } finally {
      mat.cleanup();
    }
  }

  /**
   * Build and run the AppleScript compose for send-email (`send`) and
   * create-draft (`draft`): pin the sender when `account` is given, wait for
   * any attachments to load (attachmentSettleBlock), verify the sender before
   * the message leaves, and report the sender Mail actually used. A draft is
   * saved and closed explicitly rather than left to Mail's autosave (#293).
   *
   * Both modes compose with `visible:true`. A `visible:false` outgoing message
   * has no compose window, so neither `close` nor `delete` releases it: it
   * stays in `outgoing messages` until Mail quits and autosaves into Drafts
   * later, bringing back a draft the user already deleted (#312). A visible
   * one is released by `close`/`delete` — the cost is a compose window that
   * flashes for a fraction of a second, without taking focus — but must not be
   * closed before its draft is committed (draftSaveBlock).
   */
  private composeWithCommands(
    mode: "send" | "draft",
    recipientCommands: string,
    safeSubject: string,
    safeBody: string,
    account: string | undefined,
    attachmentCommands: string
  ): ComposeResult {
    const sender = this.resolveSender(account);
    if ("error" in sender) return { success: false, error: sender.error };
    const settle = attachmentSettleBlock("newMessage", countAttachmentCommands(attachmentCommands));

    const prefix = mode === "send" ? SENT_PREFIX : DRAFT_PREFIX;
    const script = buildAppLevelScript(`
        set newMessage to make new outgoing message with properties {subject:"${safeSubject}", content:"${safeBody}", visible:true}
        tell newMessage
          ${recipientCommands}
          ${sender.setSender}
          ${attachmentCommands}
        end tell${settle}
        ${sender.guard}
        ${mode === "send" ? "send newMessage" : draftSaveBlock("newMessage")}
        return "${prefix}" & actualSender
      `);
    // Exactly one attempt. `executeAppleScript` retries on a timeout, and a
    // `send` that timed out may already have been accepted by Mail — a retry
    // would compose and submit a second copy (or leave a duplicate draft). A
    // compose is not idempotent, so the caller gets the failure and inspects
    // Sent/Outbox/Drafts instead.
    const result = executeAppleScript(script, { timeoutMs: 60000, maxRetries: 1 });

    if (!result.success) {
      console.error(
        `Failed to ${mode === "send" ? "send email" : "create draft"}: ${result.error}`
      );
      return { success: false };
    }

    return parseComposeOutput(result.output, prefix);
  }

  /**
   * Turn the caller's `account` into the AppleScript pieces that pin the
   * sender and verify it. No `account` → no pin, but the script still reports
   * the sender Mail picked. Uses the cached account list: a stale list can only
   * turn a valid account into a refusal, and the in-script guard re-checks the
   * real sender before anything leaves.
   */
  private resolveSender(
    account: string | undefined
  ): { setSender: string; guard: string; address?: string } | { error: string } {
    if (!account) return { setSender: "", guard: senderGuardScript(undefined) };

    const { accounts, failed } = this.listAccountsChecked({ timeoutMs: 30000 });
    if (failed) {
      return { error: "Could not read Mail accounts to resolve the sender; nothing was sent." };
    }
    const picked = pickSenderAddress(account, accounts);
    if ("error" in picked) return { error: picked.error };

    const safeAddress = escapeForAppleScript(picked.address);
    return {
      address: picked.address,
      setSender: `set sender to "${safeAddress}"`,
      guard: senderGuardScript(safeAddress),
    };
  }

  /**
   * Send individual personalized emails to a list of recipients (mail merge).
   *
   * Replaces {{placeholder}} tokens in subject and body with per-recipient values.
   * Each recipient receives their own individual email.
   *
   * @param recipients - List of recipient objects with email and variable values
   * @param subject - Email subject (may contain {{placeholders}})
   * @param body - Email body (may contain {{placeholders}})
   * @param account - Account to send from
   * @param delayMs - Delay between sends in milliseconds (default: 500, max: 10000)
   * @returns Array of per-recipient results
   */
  sendSerialEmail(
    recipients: SerialEmailRecipient[],
    subject: string,
    body: string,
    account?: string,
    delayMs: number = 500
  ): SerialEmailResult[] {
    const effectiveDelay = Math.min(Math.max(delayMs, 0), 10000);
    const results: SerialEmailResult[] = [];

    // An account that cannot be resolved fails the whole batch up front rather
    // than once (and one delay) per recipient.
    const sender = this.resolveSender(account);
    if ("error" in sender) {
      return recipients.map((r) => ({ email: r.email, success: false, error: sender.error }));
    }

    for (let i = 0; i < recipients.length; i++) {
      const recipient = recipients[i];
      try {
        // Replace all {{Key}} placeholders with recipient's values
        let personalizedSubject = subject;
        let personalizedBody = body;
        for (const [key, value] of Object.entries(recipient.variables)) {
          const safeKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const placeholder = new RegExp(`\\{\\{${safeKey}\\}\\}`, "g");
          personalizedSubject = personalizedSubject.replace(placeholder, () => value);
          personalizedBody = personalizedBody.replace(placeholder, () => value);
        }

        const sent = this.sendEmail(
          [recipient.email],
          personalizedSubject,
          personalizedBody,
          undefined,
          undefined,
          account
        );

        results.push({
          email: recipient.email,
          success: sent.success,
          error: sent.success ? undefined : (sent.error ?? "Failed to send email"),
        });
      } catch (error) {
        results.push({
          email: recipient.email,
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        });
      }

      // Brief delay between sends to avoid overwhelming Mail.app
      if (effectiveDelay > 0 && i < recipients.length - 1) {
        spawnSync("sleep", [(effectiveDelay / 1000).toString()], { stdio: "ignore" });
      }
    }

    return results;
  }

  /**
   * Create a draft email (saved to Drafts folder, not sent).
   *
   * @param to - Recipient email addresses
   * @param subject - Email subject
   * @param body - Email body (plain text)
   * @param cc - CC recipients
   * @param bcc - BCC recipients
   * @param account - Account to create draft in
   * @returns `from` is the sender Mail.app actually used
   */
  createDraft(
    to: string[],
    subject: string,
    body: string,
    cc?: string[],
    bcc?: string[],
    account?: string,
    attachments?: AttachmentInput[],
    nativeEditor = false
  ): ComposeResult {
    if (nativeEditor) {
      return this.composeNative("draft", body, attachments, { to, subject, cc, bcc, account });
    }
    const safeSubject = escapeForAppleScript(subject);
    const safeBody = escapeForAppleScriptBody(body);

    // Build recipient additions
    let recipientCommands = "";
    for (const addr of to) {
      recipientCommands += `make new to recipient at end of to recipients with properties {address:"${escapeForAppleScript(addr)}"}\n`;
    }
    if (cc) {
      for (const addr of cc) {
        recipientCommands += `make new cc recipient at end of cc recipients with properties {address:"${escapeForAppleScript(addr)}"}\n`;
      }
    }
    if (bcc) {
      for (const addr of bcc) {
        recipientCommands += `make new bcc recipient at end of bcc recipients with properties {address:"${escapeForAppleScript(addr)}"}\n`;
      }
    }

    // Inline (base64) attachments → temp files (B4); cleaned up after.
    const mat = materializeAttachments(attachments);
    const attachmentCommands = buildAttachmentCommands(mat.paths);
    try {
      return this.composeWithCommands(
        "draft",
        recipientCommands,
        safeSubject,
        safeBody,
        account,
        attachmentCommands
      );
    } finally {
      mat.cleanup();
    }
  }

  /**
   * Reply to a message.
   *
   * @param id - Message ID to reply to
   * @param body - Reply body
   * @param replyAll - If true, reply to all recipients
   * @param send - If true, send immediately; if false, save as draft
   * @param attachments - Files to attach (#267): allowlisted paths and/or inline
   *   base64 items (materialized to 0600 temp files, removed afterwards)
   * @returns true if reply created/sent successfully
   */
  replyToMessage(
    id: string,
    body: string,
    replyAll = false,
    send = true,
    attachments?: AttachmentInput[],
    nativeEditor = false,
    source?: { account: string; mailbox: string; messageId?: string }
  ): { success: boolean; error?: string } {
    if (nativeEditor) {
      return this.composeNative(send ? "send" : "draft", body, attachments, {
        id,
        replyAll,
        kind: "reply",
        source,
      });
    }
    const safeBody = escapeForAppleScriptBody(body);
    const replyAllClause = replyAll ? " with reply to all" : "";
    // The reply is a visible compose even `without opening window`, so a draft
    // is saved and closed only once Drafts has it (draftSaveBlock, #312).
    const finalAction = send ? "send theReply" : draftSaveBlock("theReply");

    const mat = materializeAttachments(attachments);
    try {
      // Attachments go in AFTER the content is set: `set content` replaces the
      // whole body, attachment paragraphs included (#267).
      const script = this.findMessageScript(
        id,
        `
          set theReply to reply msg without opening window${replyAllClause}
          ${senderFragment("theReply", "reply")}
          set content of theReply to "${safeBody}"
          ${composeAttachmentBlock("theReply", mat.paths)}
          ${finalAction}`,
        false,
        source
      );
      return this.runComposeScript(script, "reply to");
    } finally {
      mat.cleanup();
    }
  }

  /**
   * Forward a message.
   *
   * @param id - Message ID to forward
   * @param to - Recipients to forward to
   * @param body - Optional body to prepend
   * @param send - If true, send immediately; if false, save as draft
   * @param attachments - Additional files to attach (#267), as for replyToMessage
   * @returns true if forward created/sent successfully
   */
  forwardMessage(
    id: string,
    to: string[],
    body?: string,
    send = true,
    attachments?: AttachmentInput[],
    nativeEditor = false,
    source?: { account: string; mailbox: string; messageId?: string }
  ): { success: boolean; error?: string } {
    if (nativeEditor) {
      return this.composeNative(send ? "send" : "draft", body ?? "", attachments, {
        id,
        to,
        kind: "forward",
        source,
      });
    }
    const safeBody = body ? escapeForAppleScriptBody(body) : "";
    // See replyToMessage: a draft is closed only once Drafts has it.
    const finalAction = send ? "send theForward" : draftSaveBlock("theForward");

    // Build recipient additions
    let recipientCommands = "";
    for (const addr of to) {
      recipientCommands += `make new to recipient at end of to recipients of theForward with properties {address:"${escapeForAppleScript(addr)}"}\n`;
    }

    const mat = materializeAttachments(attachments);
    try {
      const script = this.findMessageScript(
        id,
        `
          set theForward to forward msg without opening window
          ${senderFragment("theForward", "forward")}
          ${recipientCommands}
          ${safeBody ? `set content of theForward to "${safeBody}"` : ""}
          ${composeAttachmentBlock("theForward", mat.paths)}
          ${finalAction}`,
        false,
        source
      );
      return this.runComposeScript(script, "forward");
    } finally {
      mat.cleanup();
    }
  }

  /**
   * Helper to find and operate on a message by ID, scoped to the mailbox the id
   * was listed from.
   *
   * Mail.app numeric ids are per-mailbox, and on a label store (Gmail, iCloud)
   * ONE message is present in several mailboxes under the SAME id — INBOX,
   * "Important" and "All Mail" all report id 75816 for the same mail. This used
   * to walk every account's every mailbox and mutate the FIRST hit, so whichever
   * copy `mailboxes of <account>` happened to reach first won and the mailbox the
   * id was listed from lost whenever an alias came earlier in that (store-
   * dependent) order — the op reported success while the copy the caller meant
   * stayed put and a different one was moved/deleted (#152). See
   * runBatchOperation for the observed ordering on the reporting account.
   *
   * Which mailbox a mutation lands in is semantic — deleting the INBOX copy and
   * deleting the "All Mail" copy are different operations — so scope to the
   * mailbox the id actually came from (`idLocationIndex`, populated by every
   * list/search) and never guess.
   *
   * Every single-message mutation in this class builds its script here and runs
   * it immediately, so this is also where the previous operation's forensic
   * report is invalidated — see `beginMutation()`.
   */
  /**
   * Run a reply/forward compose script and surface Mail's OWN error text.
   *
   * These used to return a bare boolean and log the reason to stderr, so the
   * tool layer could only say "Failed to reply to message X". That hid the two
   * failures a caller can actually act on — an id present in several mailboxes
   * (which names the candidates and tells you to re-list) and a missing id —
   * behind one indistinguishable message.
   */
  private runComposeScript(script: string, verb: string): { success: boolean; error?: string } {
    // Exactly one attempt, as for sendEmail/createDraft: a reply or forward
    // whose `send`/`save` timed out may already have been accepted by Mail, and
    // a retry would submit (or file) a second copy.
    const result = executeAppleScript(script, { timeoutMs: 60000, maxRetries: 1 });
    if (!result.success || result.output.startsWith("error:")) {
      const raw = result.error || result.output;
      const error = raw.startsWith("error:") ? raw.slice("error:".length) : raw;
      console.error(`Failed to ${verb} message: ${error}`);
      return { success: false, error };
    }
    return { success: true };
  }

  private findMessageScript(
    id: string,
    operation: string,
    instrument = false,
    source?: { account: string; mailbox: string; messageId?: string }
  ): string {
    this.beginMutation();
    // Explicit caller scope wins over a remembered location for the same
    // numeric id. A miss stays in this mailbox; it must never fall back to an
    // unrelated copy or account.
    const loc = source ?? this.locationFor(id);
    if (loc) {
      // Emitter-only literals: stripped of the stream's structural bytes so a
      // mailbox or account name containing one cannot shift the record it is
      // written into. The mailbox is still RESOLVED by its real name above.
      const acctLit = `"${escapeForAppleScript(stripStreamDelimiters(loc.account))}"`;
      const mbLit = `"${escapeForAppleScript(stripStreamDelimiters(loc.mailbox))}"`;
      return buildAppLevelScript(`
      try
        ${this.resolveMailboxFragment(loc.account, loc.mailbox, source !== undefined)}
        if _tmb is missing value then return "error:Message not found"
        set matchingMsgs to (messages of _tmb whose id is ${Number(id)})
        if (count of matchingMsgs) > 0 then
          set msg to item 1 of matchingMsgs${
            source?.messageId
              ? `\n          set _expectedMessageId to "${escapeForAppleScript(source.messageId)}"\n          set _actualMessageId to message id of msg as text\n          considering case\n            if _actualMessageId is not _expectedMessageId and _actualMessageId is not ("<" & _expectedMessageId & ">") then return "error:The source message changed after it was read; no reply or forward was created."\n          end considering`
              : ""
          }${
            instrument
              ? `
          set _out to ""
          set _pre to ""${this.countFragment("_cb")}${this.snapshotFragment("before", acctLit, mbLit, "_cb")}${this.preImageFragment("msg")}
          ${operation}${this.countFragment("_ca")}${this.snapshotFragment("after", acctLit, mbLit, "_ca")}${this.reconEmit(acctLit, mbLit, "_cb", "_ca")}
          return "1${FIELD_SEP}ok" & _pre & "${RECORD_SEP}" & _out`
              : `
          ${operation}
          return "ok"`
          }
        end if
        return "error:Message not found"
      on error errMsg
        return "error:" & errMsg
      end try
    `);
    }

    // No recorded location (id supplied out-of-band, or evicted from the
    // index). Collect EVERY mailbox holding this id and act only when it is
    // unambiguous — refusing beats mutating an arbitrary copy.
    return buildAppLevelScript(`
      try
        set _hits to {}
        set _names to ""
        repeat with acct in accounts
          repeat with mb in mailboxes of acct
            try
              set matchingMsgs to (messages of mb whose id is ${Number(id)})
              if (count of matchingMsgs) > 0 then
                set end of _hits to (item 1 of matchingMsgs)
                set _names to _names & (name of acct) & "/" & (name of mb) & ", "
              end if
            end try
          end repeat
        end repeat
        if (count of _hits) is 0 then return "error:Message not found"
        if (count of _hits) > 1 then return "error:${AMBIGUOUS_ID_PREFIX}${Number(id)} is present in more than one mailbox (" & _names & "); list or search that mailbox first so the operation targets the right copy"
        set msg to item 1 of _hits${
          instrument
            ? `
        set _out to ""
        set _pre to ""
        set _umb to missing value
        set _uacct to ""
        try
          set _umb to (mailbox of msg)
          set _uacct to (name of (account of _umb))
        end try
        set _cb to -1
        set _ca to -1
        if _umb is not missing value then
          try
            set _cb to (count of messages of _umb)
          end try
        end if${this.preImageFragment("msg")}
        ${operation}
        if _umb is not missing value then
          try
            set _ca to (count of messages of _umb)
          end try
          ${this.reconEmitFromMessage("_cb", "_ca")}
        end if
        return "1${FIELD_SEP}ok" & _pre & "${RECORD_SEP}" & _out`
            : `
        ${operation}
        return "ok"`
        }
      on error errMsg
        return "error:" & errMsg
      end try
    `);
  }

  /**
   * Build and stash the forensic report for a SINGLE-message destructive op.
   *
   * Same record stream, same parser and same reconciliation rules as the batch
   * path — a single-message delete is just a one-id batch as far as the evidence
   * is concerned, so there is exactly one implementation of "what did this
   * actually do".
   */
  private recordSingleForensics(
    output: string,
    id: string,
    destination?: { account: string; mailbox: string }
  ): void {
    const valid = [{ id, num: Number(id) }];
    const parsed = this.parseForensicStream(output, valid);
    // Position 1 is the only operand on this path — read from the stream's own
    // key, exactly as the batch path does.
    const succeeded = parsed.okPositions.has(1);
    const sameMailbox = (account: string, mailbox: string): boolean =>
      destination !== undefined &&
      destination.account === account &&
      this.resolveMailboxSafe(destination.mailbox, destination.account) ===
        this.resolveMailboxSafe(mailbox, account);
    const home = parsed.recons[0];
    this.lastForensics = this.buildForensicReport(
      parsed,
      valid,
      // null, not 0, for a self-move — see SELF_MOVE_NOTE.
      (account, mailbox) => (sameMailbox(account, mailbox) ? null : succeeded ? 1 : 0),
      () =>
        home
          ? { account: home.account, mailbox: home.mailbox }
          : (this.locationFor(id) ?? { account: "", mailbox: "" }),
      (account, mailbox) => (sameMailbox(account, mailbox) ? SELF_MOVE_NOTE : undefined),
      new Set([canonicalNumericId(String(Number(id)))])
    );
  }

  /**
   * Mark a message as read.
   */
  markAsRead(id: string): boolean {
    const script = this.findMessageScript(id, "set read status of msg to true");
    const result = executeAppleScript(script, { timeoutMs: 60000 });

    if (!result.success || result.output.startsWith("error:")) {
      console.error(`Failed to mark message as read: ${result.error || result.output}`);
      return false;
    }

    return true;
  }

  /**
   * Mark a message as unread.
   */
  markAsUnread(id: string): boolean {
    const script = this.findMessageScript(id, "set read status of msg to false");
    const result = executeAppleScript(script, { timeoutMs: 60000 });

    if (!result.success || result.output.startsWith("error:")) {
      console.error(`Failed to mark message as unread: ${result.error || result.output}`);
      return false;
    }

    return true;
  }

  /**
   * AppleScript statement(s) to flag a message variable, optionally setting its
   * color. `colorIndex` is Apple's flag-index palette (0 red, 1 orange,
   * 2 yellow, 3 green, 4 blue, 5 purple, 6 gray); it is validated to 0-6 by the
   * schema layer and is a number, so it is safe to interpolate. Omitting it
   * applies Mail's default flag without touching the color.
   */
  private flagOperation(varName: string, colorIndex?: number): string {
    const setFlag = `set flagged status of ${varName} to true`;
    return colorIndex === undefined
      ? setFlag
      : `${setFlag}\n          set flag index of ${varName} to ${colorIndex}`;
  }

  /**
   * Flag a message, optionally with a color (see {@link flagOperation}).
   */
  flagMessage(id: string, colorIndex?: number): boolean {
    const script = this.findMessageScript(id, this.flagOperation("msg", colorIndex));
    const result = executeAppleScript(script, { timeoutMs: 60000 });

    if (!result.success || result.output.startsWith("error:")) {
      console.error(`Failed to flag message: ${result.error || result.output}`);
      return false;
    }

    return true;
  }

  /**
   * Resolve a message's numeric Mail.app id from its RFC822 Message-ID (the
   * backend-independent join key). This bridges an `imap:` id to the numeric id
   * required by the AppleScript-only tools — `reply-to-message` and
   * `forward-message`.
   *
   * Note: flag *color* no longer needs this (since 2.10.0). Mail.app stores the
   * color as the `$MailFlagBit0/1/2` keywords, which ride alongside `\Flagged`
   * in an ordinary `UID STORE`, so flag-message/batch-flag-messages color an
   * `imap:` id directly and a smart mailbox keyed on flag color matches it.
   *
   * The Message-ID is matched both bracketless and `<bracketed>` (Mail returns
   * it bracketless; IMAP envelopes carry the brackets). When `accountName` is
   * given the search is scoped to that account, checking its INBOX first (swept
   * messages live there) to avoid scanning huge All Mail/Archive mailboxes.
   *
   * @returns the numeric id as a string, or null if no message matches.
   */
  findNumericIdByMessageId(messageId: string, accountName?: string): string | null {
    const mid = messageId.trim().replace(/^<+/, "").replace(/>+$/, "").trim();
    if (!mid) return null;

    const q = (s: string) => escapeForAppleScript(s);
    const midLit = `"${q(mid)}"`;
    const bracketedLit = `"${q(`<${mid}>`)}"`;
    const matchClause = (mbVar: string) =>
      `(messages of ${mbVar} whose message id is ${midLit} or message id is ${bracketedLit})`;

    const acctList = accountName
      ? `set acctList to (every account whose name is "${q(accountName)}")
        if (count of acctList) is 0 then set acctList to accounts`
      : `set acctList to accounts`;

    const script = buildAppLevelScript(`
      try
        ${acctList}
        repeat with acct in acctList
          -- INBOX first: swept messages live there; avoids scanning huge mailboxes.
          try
            set inMb to mailbox "INBOX" of acct
            set inHits to ${matchClause("inMb")}
            if (count of inHits) > 0 then return ((id of (item 1 of inHits)) as string) & tab & (name of inMb) & tab & (name of acct)
          end try
          repeat with mb in mailboxes of acct
            try
              set matchingMsgs to ${matchClause("mb")}
              if (count of matchingMsgs) > 0 then
                return ((id of (item 1 of matchingMsgs)) as string) & tab & (name of mb) & tab & (name of acct)
              end if
            end try
          end repeat
        end repeat
        return "error:Message not found"
      on error errMsg
        return "error:" & errMsg
      end try
    `);

    const result = executeAppleScript(script, { timeoutMs: 60000 });
    if (!result.success || result.output.startsWith("error:")) return null;
    const [numericId, mailbox, account] = result.output.trim().split("\t");
    if (!/^\d+$/.test(numericId ?? "")) return null;
    // Bind the id to the mailbox it was found in (#267 follow-up). On a label
    // store (Gmail) the same numeric id answers in INBOX, All Mail and Sent
    // Mail at once, so an UNBOUND id handed to reply/forward was always refused
    // as ambiguous — the imap:→numeric bridge never worked there.
    if (mailbox && account) this.rememberLocation(numericId, account, mailbox);
    return numericId;
  }

  /**
   * Unflag a message.
   */
  unflagMessage(id: string): boolean {
    const script = this.findMessageScript(id, "set flagged status of msg to false");
    const result = executeAppleScript(script, { timeoutMs: 60000 });

    if (!result.success || result.output.startsWith("error:")) {
      console.error(`Failed to unflag message: ${result.error || result.output}`);
      return false;
    }

    return true;
  }

  /**
   * Delete a message.
   */
  deleteMessage(id: string): { success: boolean; error?: string } {
    // (findMessageScript calls beginMutation)
    const script = this.findMessageScript(id, "delete msg", true);
    const result = executeAppleScript(script, { timeoutMs: 60000 });

    if (result.success && !result.output.startsWith("error:")) {
      this.recordSingleForensics(result.output, id);
      return { success: true };
    }

    const raw = result.success
      ? result.output.replace(/^error:/, "")
      : result.error || "Unknown error";
    const error = this.classifyMessageMutationError(id, raw, "delete");
    console.error(`Failed to delete message: ${error}`);
    return { success: false, error };
  }

  /**
   * Classify a failed message mutation (delete/move) into an actionable error.
   *
   * Mail.app's scripting bridge cannot delete or move drafts, and cannot mutate
   * messages in some server-side special mailboxes — it throws `AppleEvent
   * handler failed` rather than a useful message (#42). When that pattern is
   * seen, look up the message's mailbox (cheap, indexed `whose id is`) to give a
   * draft-specific or server-specific hint. Other errors (e.g. "Message not
   * found", "ambiguous destination") pass through unchanged.
   */
  private classifyMessageMutationError(id: string, raw: string, op: "delete" | "move"): string {
    const trimmed = (raw || "").trim();
    if (!UNSUPPORTED_APPLESCRIPT_OP.test(trimmed)) return trimmed || `Failed to ${op} message`;

    let mailbox = "";
    try {
      mailbox = this.getMessageById(id)?.mailbox ?? "";
    } catch {
      /* best-effort; fall through to the generic server-side message */
    }
    if (/draft/i.test(mailbox)) {
      return `Mail.app cannot ${op} drafts via AppleScript; ${op} it in Mail.app directly. (Mail.app error: ${trimmed})`;
    }
    return `Mail.app cannot ${op} this message via AppleScript (server-side or special mailbox${
      mailbox ? ` "${mailbox}"` : ""
    }); ${op} it in Mail.app directly. (Mail.app error: ${trimmed})`;
  }

  /**
   * Move a message to a different mailbox.
   */
  /**
   * Move a message to a destination mailbox, with full nested-mailbox support.
   *
   * Resolving the destination as `mailbox "X" of account "Y"` only finds
   * top-level mailboxes on some stores. Instead we walk the account's recursive
   * mailbox collection, reconstruct each container path, and match by path.
   * Resolution is:
   *   - account-scoped (won't move to a same-named mailbox in another account)
   *   - ambiguity-aware: if the name matches more than one mailbox in the
   *     account we refuse to guess and return an error — silently moving mail to
   *     the wrong folder is worse than failing.
   * The source message is located by walking every account's tree breadth-first
   * (top-level mailboxes like Inbox are checked first), so messages in nested
   * mailboxes are found too.
   *
   * Returns a result object so batch callers can surface the specific failure
   * (destination not found / ambiguous / message not found).
   */
  private moveMessageInternal(
    id: string,
    mailbox: string,
    account?: string
  ): { success: boolean; error?: string } {
    const targetAccount = this.resolveAccount(account);
    const targetMailbox = this.resolveMailbox(mailbox, targetAccount);
    const safeMailbox = escapeForAppleScript(targetMailbox);
    const safeAccount = escapeForAppleScript(targetAccount);

    // Locate the SOURCE copy the same way every other by-id mutation does:
    // scoped to the mailbox the id was listed from, because one Mail.app id
    // names a different message in every mailbox that holds it (#152).
    const loc = this.locationFor(id);
    // Emitter-only literals — stripped of the record stream's own bytes.
    const srcAcctLit = loc ? `"${escapeForAppleScript(stripStreamDelimiters(loc.account))}"` : '""';
    const srcMbLit = loc ? `"${escapeForAppleScript(stripStreamDelimiters(loc.mailbox))}"` : '""';
    const findAndMove = loc
      ? `
        ${this.resolveMailboxFragment(loc.account, loc.mailbox)}
        if _tmb is missing value then return "error:Message not found"
        set matchingMsgs to (messages of _tmb whose id is ${Number(id)})
        if (count of matchingMsgs) is 0 then return "error:Message not found"
        set msg to item 1 of matchingMsgs
        set _out to ""
        set _pre to ""${this.countFragment("_cb")}${this.snapshotFragment("before", srcAcctLit, srcMbLit, "_cb")}${this.preImageFragment("msg")}
        move msg to destMailbox${this.countFragment("_ca")}${this.snapshotFragment("after", srcAcctLit, srcMbLit, "_ca")}${this.reconEmit(srcAcctLit, srcMbLit, "_cb", "_ca")}
        return "1${FIELD_SEP}ok" & _pre & "${RECORD_SEP}" & _out`
      : `
        set _hits to {}
        set _names to ""
        repeat with acct in accounts
          repeat with mb in (mailboxes of acct)
            try
              set matchingMsgs to (messages of mb whose id is ${Number(id)})
              if (count of matchingMsgs) > 0 then
                set end of _hits to (item 1 of matchingMsgs)
                set _names to _names & (name of acct) & "/" & (name of mb) & ", "
              end if
            end try
          end repeat
        end repeat
        if (count of _hits) is 0 then return "error:Message not found"
        if (count of _hits) > 1 then return "error:${AMBIGUOUS_ID_PREFIX}${Number(id)} is present in more than one mailbox (" & _names & "); list or search that mailbox first so the move targets the right copy"
        set msg to item 1 of _hits
        set _out to ""
        set _pre to ""
        set _umb to missing value
        set _uacct to ""
        try
          set _umb to (mailbox of msg)
          set _uacct to (name of (account of _umb))
        end try
        set _cb to -1
        set _ca to -1
        if _umb is not missing value then
          try
            set _cb to (count of messages of _umb)
          end try
        end if${this.preImageFragment("msg")}
        move msg to destMailbox
        if _umb is not missing value then
          try
            set _ca to (count of messages of _umb)
          end try
          ${this.reconEmitFromMessage("_cb", "_ca")}
        end if
        return "1${FIELD_SEP}ok" & _pre & "${RECORD_SEP}" & _out`;

    const script = buildAppLevelScript(`
      try
        -- \`mailboxes of account\` recursively includes nested mailboxes, but
        -- \`name of mb\` is only the leaf. Reconstruct each path from its
        -- container chain so Inbox and Archive/Inbox remain distinct.
        set destName to "${safeMailbox}"
        set destMatches to {}
        repeat with mb in (mailboxes of account "${safeAccount}")
          set _destPath to ""
          ${mailboxPathFragment("mb", "_destPath")}
          ignoring case
            if _destPath is destName then set end of destMatches to mb
          end ignoring
        end repeat
        if (count of destMatches) is 0 then return "error:Destination mailbox \\"" & destName & "\\" not found in account \\"${safeAccount}\\""
        if (count of destMatches) > 1 then return "error:Destination mailbox \\"" & destName & "\\" is ambiguous (" & (count of destMatches) & " matches) in account \\"${safeAccount}\\"; disambiguate or move by full path"
        set destMailbox to item 1 of destMatches
        ${findAndMove}
      on error errMsg
        return "error:" & errMsg
      end try
    `);

    const result = executeAppleScript(script, { timeoutMs: 90000 });

    if (!result.success) {
      return { success: false, error: result.error || "AppleScript execution failed" };
    }
    if (result.output.startsWith("error:")) {
      return { success: false, error: result.output.slice("error:".length) };
    }
    this.recordSingleForensics(result.output, id, {
      account: targetAccount,
      mailbox: targetMailbox,
    });
    return { success: true };
  }

  moveMessage(id: string, mailbox: string, account?: string): { success: boolean; error?: string } {
    this.beginMutation();
    const res = this.moveMessageInternal(id, mailbox, account);
    if (res.success) return { success: true };
    const error = this.classifyMessageMutationError(
      id,
      res.error || "Failed to move message",
      "move"
    );
    console.error(`Failed to move message: ${error}`);
    return { success: false, error };
  }

  // ===========================================================================
  // Batch Operations
  // ===========================================================================

  /**
   * Turn a caller-supplied batch source scope into an account+mailbox pair.
   *
   * A numeric source scope is an account+mailbox pair. A mailbox name alone is
   * not an identity: the same mailbox can exist in several accounts, and a
   * numeric Mail id is not globally unique. Resolving a missing account from
   * mutable default-send state can therefore target the wrong account. Require
   * both fields so a caller cannot silently cross that account boundary.
   *
   * The safety property is absolute: when the account cannot be determined there
   * is NO fallback to the scan-and-guess walk. The caller gets an error naming
   * the mailbox it asked for, so it can retry with an explicit `sourceAccount`.
   * (An `account` with no `mailbox` cannot pin anything, so it scopes nothing —
   * those ids still go through the index / ambiguity-checked path. A supplied
   * whitespace-only field is rejected rather than silently discarded.)
   */
  private resolveBatchScope(scope?: {
    account?: string;
    mailbox?: string;
  }):
    | { kind: "none" }
    | { kind: "scoped"; account: string; mailbox: string }
    | { kind: "unresolvable"; error: string } {
    const rawMailbox = scope?.mailbox;
    const rawAccount = scope?.account;
    const mailbox = rawMailbox?.trim();
    const account = rawAccount?.trim();

    if (rawMailbox !== undefined && !mailbox) {
      return {
        kind: "unresolvable",
        error: "sourceMailbox must contain a mailbox name; whitespace-only scope is not allowed.",
      };
    }
    if (rawAccount !== undefined && !account) {
      return {
        kind: "unresolvable",
        error: "sourceAccount must contain an account name; whitespace-only scope is not allowed.",
      };
    }
    if (!mailbox) return { kind: "none" };
    if (!account) {
      return {
        kind: "unresolvable",
        error:
          `Cannot scope to source mailbox "${mailbox}" without sourceAccount: numeric Mail ids ` +
          `are only unique within an account and mailbox. Retry with both sourceAccount and ` +
          `sourceMailbox explicitly set.`,
      };
    }
    return { kind: "scoped", account, mailbox };
  }

  /**
   * Run one operation over many message IDs in a SINGLE osascript invocation.
   *
   * Previously each batch method looped and called the per-id method, so a
   * 100-id batch spawned 100 osascript processes — each one re-resolving
   * accounts and walking the whole account→mailbox tree — all serialized
   * through the gate (issue #31). Still one osascript invocation, but the ids
   * are now grouped by the mailbox they were listed from and each group opens
   * exactly that one mailbox. Per-id outcomes come back as control-char
   * delimited `position<FS>status` records (status: `ok`, `notfound`, or
   * `error:<msg>`), and results are returned in input order.
   *
   * Scoping is a CORRECTNESS requirement, not an optimization (#152). A Mail.app
   * numeric id is unique only within a mailbox, and a label store (Gmail,
   * iCloud) exposes one message in several mailboxes under the same id — INBOX,
   * "Important" and "All Mail" all report id 75816 for the same mail. The old
   * tree walk applied `operation` to the FIRST mailbox that matched while
   * iterating `mailboxes of <account>`, so whichever copy that iteration reached
   * first won — and the ids' real source mailbox lost whenever an alias came
   * earlier. Observed on the reporting account (`list-mailboxes`, 2026-08-13):
   * INBOX 1, "[Gmail]/All Mail" 5, "[Gmail]/Important" 9, "Sales Spam" 12 — so a
   * batch listed from "Sales Spam" was applied to the All Mail copies while the
   * Sales Spam messages stayed put, and every id still reported `ok`. That order
   * is a property of the store, not a guarantee: do not rely on it in either
   * direction — any mailbox the walk reaches late loses the same way. Grouping by
   * recorded source mailbox makes the op land on the copy the caller actually
   * listed; ids with no recorded mailbox are refused when ambiguous rather than
   * applied to an arbitrary copy.
   *
   * `setup` runs once up front (used by move to resolve the destination); it may
   * bail the whole batch by returning a `BATCH_FATAL`-prefixed string.
   *
   * ## A repeated id names ONE message, and is operated on once
   *
   * A batch is a set of messages, not a multiset: two occurrences of id `75811`
   * are the same message, and Mail can only delete it once. So the id list is
   * DEDUPED on the numeric value actually sent to AppleScript (`"75811"` and
   * `" 75811"` are the same target), and the returned array carries one entry
   * per distinct id, in first-seen order — hence `success` counts distinct
   * messages rather than list positions.
   *
   * This is a correctness requirement for the #155 reconciliation, not a
   * tidy-up. Counting a repeat as a second operand makes `expected` disagree
   * with the mailbox — the duplicate can only be reported `notfound` (the
   * message is already gone) or `ok` twice (on a flag-only store) — and either
   * way the always-on warning fires on an operation that did exactly the right
   * thing. A warning users learn to ignore is worse than no warning.
   */
  private runBatchOperation(
    ids: string[],
    operation: string,
    setup = "",
    scope?: { account?: string; mailbox?: string },
    forensics?: { destination?: { account: string; mailbox: string } }
  ): BatchOperationResult[] {
    // #155 instrumentation is opt-in PER OPERATION, not per server: only the
    // destructive batches (delete, move) ask for it, so batch mark/flag generate
    // byte-identical AppleScript to before and carry zero new cost or risk.
    const instrument = forensics !== undefined;
    // Cleared for EVERY batch, instrumented or not. An uninstrumented batch
    // produces no report, and if it left a previous one in place the next
    // `consumeLastForensics()` would attribute a delete's evidence to a
    // batch-mark-as-read. One rule, no stale window: entering any batch
    // invalidates whatever the last one observed.
    this.beginMutation();
    // Keep the numeric IDs paired with their original string form and 1-based
    // position. The AppleScript reports outcomes by POSITION, not by id: a Mail
    // id large enough to exceed AppleScript's 2^29 integer range coerces to
    // scientific notation under `as string` (999999999 -> "9.99999999E+8"), so
    // echoing the id back can't be matched to the input. Positions are always
    // small integers, so they round-trip cleanly.
    //
    // `operands` is the deduped input in first-seen order — what every return
    // path below maps over, so the caller gets exactly one result per distinct
    // id (see the class note above).
    const valid: { id: string; num: number }[] = [];
    const operands: string[] = [];
    const seenNums = new Set<number>();
    const seenInvalid = new Set<string>();
    for (const id of ids) {
      const num = Number(id);
      if (Number.isFinite(num)) {
        if (seenNums.has(num)) continue;
        seenNums.add(num);
        valid.push({ id, num });
      } else {
        if (seenInvalid.has(id)) continue;
        seenInvalid.add(id);
      }
      operands.push(id);
    }
    if (valid.length === 0) {
      return operands.map((id) => ({ id, success: false, error: "Invalid message ID" }));
    }

    // An explicit `scope` from the caller outranks the index. The index is
    // per-process state, so a caller that started a fresh server (or restored a
    // saved id list) has nothing recorded and every id would land in
    // `unlocated` — where, on a label store, it gets refused as ambiguous.
    // Naming the source mailbox is the reliable way to stay on the scoped path.
    //
    // A scope we cannot honor FAILS the batch. Silently dropping it would put
    // every id back on the whole-tree path the caller was trying to avoid.
    const resolved = this.resolveBatchScope(scope);
    if (resolved.kind === "unresolvable") {
      return operands.map((id) => ({ id, success: false, error: resolved.error }));
    }
    // #156 item 3. `runBatchOperation` never consulted this guard, so a batch
    // scoped to a disabled account went straight to AppleScript, failed
    // server-side with AppleEvent -10000, and could leave a mailbox half-changed
    // — the exact case disabledAccountGuard exists to refuse up front for the
    // single-message paths. The guard fails OPEN (an inconclusive probe returns
    // null), so this cannot block an operation on an account whose state Mail
    // will not report.
    if (resolved.kind === "scoped") {
      const disabled = this.disabledAccountGuard(resolved.account);
      if (disabled) {
        return operands.map((id) => ({ id, success: false, error: disabled }));
      }
    }
    const callerScope = resolved.kind === "scoped" ? resolved : undefined;

    // Group the ids by the mailbox they were listed from. Each group opens that
    // one mailbox and applies the op only there; ids we've never seen listed
    // fall into `unlocated` and are resolved with an ambiguity check.
    const groups = new Map<
      string,
      { account: string; mailbox: string; items: { num: number; pos: number }[] }
    >();
    const unlocated: { num: number; pos: number }[] = [];
    valid.forEach((v, i) => {
      const pos = i + 1;
      const loc = callerScope ?? this.locationFor(v.id);
      if (!loc) {
        unlocated.push({ num: v.num, pos });
        return;
      }
      const key = groupKey(loc.account, loc.mailbox);
      const g = groups.get(key) ?? { account: loc.account, mailbox: loc.mailbox, items: [] };
      g.items.push({ num: v.num, pos });
      groups.set(key, g);
    });

    const asList = (nums: number[]): string => `{${nums.join(", ")}}`;

    // One block per source mailbox: resolve it once, then apply the op to each
    // of that mailbox's ids.
    //
    // When instrumented, the SAME block also counts the mailbox before and after
    // its loop (always-on reconciliation) and, when the audit log is on,
    // snapshots (id, Message-ID) either side of it (collateral diff). All of it
    // is inline: still exactly ONE osascript invocation for the whole batch.
    const scopedBlocks = [...groups.values()]
      .map((g) => {
        // Emitter-only literals — see findMessageScript: the mailbox is resolved
        // by its real name, but what goes INTO the record stream is stripped of
        // the stream's own structural bytes. INVARIANT (see the record-tag block
        // at the top of this file): this holds for EVERY emitter, including the
        // error records below, not only the ones carrying mail-derived values.
        const acctLit = `"${escapeForAppleScript(stripStreamDelimiters(g.account))}"`;
        const mbLit = `"${escapeForAppleScript(stripStreamDelimiters(g.mailbox))}"`;
        // The "mailbox not found" record names the same two values in prose, so
        // it gets the same stripping. Unreachable today — a mailbox name with a
        // record separator in it would have to survive resolveMailbox first —
        // but an invariant with an exception is not an invariant, and the next
        // emitter gets copied from whichever one its author happened to read.
        const acctInProse = escapeForAppleScript(stripStreamDelimiters(g.account));
        const mbInProse = escapeForAppleScript(stripStreamDelimiters(g.mailbox));
        const pre = instrument ? this.preImageFragment("_msg") : "";
        return `
        ${this.resolveMailboxFragment(g.account, g.mailbox)}
        set _gids to ${asList(g.items.map((it) => it.num))}
        set _gpos to ${asList(g.items.map((it) => it.pos))}
        if _tmb is missing value then
          repeat with _k from 1 to (count of _gpos)
            set _out to _out & ((item _k of _gpos) as string) & "${FIELD_SEP}error:source mailbox \\"${mbInProse}\\" not found in account \\"${acctInProse}\\"${RECORD_SEP}"
          end repeat
        else${
          instrument
            ? `${this.countFragment("_cb")}${this.snapshotFragment("before", acctLit, mbLit, "_cb")}`
            : ""
        }
          -- WARNING: "whose id is N" is NOT an exact match -- Mail ROUNDS.
          -- Measured on Mail 2026-09-10 against a real store: "whose id is
          -- 78364.6" resolves to id 78365, a DIFFERENT, ADJACENT message that
          -- was never asked for (78364.0-.5 -> 78364, 78364.6-.0 -> 78365). So
          -- an id reaching AppleScript with the slightest imprecision does not
          -- fail; it silently selects a neighbour, and this loop then DELETES
          -- or MOVES it. That is exactly the #155 residual: "two adjacent
          -- messages that were NOT in the id list got deleted instead."
          --
          -- Reachable whenever an id survives JS's 2^53 safe-integer range or
          -- renders in exponential form -- both change the value before Mail
          -- sees it. Rather than enumerate those paths, refuse to act on any
          -- message whose OWN id is not the one requested: a mis-resolution
          -- becomes a safe notfound instead of a wrong-message mutation.
          -- Compared numerically, never as strings -- see canonicalNumericId
          -- for why the string forms cannot be trusted.
          --
          -- NB: no backticks anywhere in this comment. A backtick inside an
          -- AppleScript comment terminates the enclosing TS template literal.
          repeat with _k from 1 to (count of _gids)
            set _idx to item _k of _gpos
            set _pre to ""
            try
              set _m to (messages of _tmb whose id is (item _k of _gids))
              if (count of _m) > 0 and ((id of (item 1 of _m)) is (item _k of _gids)) then
                set _msg to item 1 of _m${pre}
                ${operation}
                set _out to _out & (_idx as string) & "${FIELD_SEP}ok" & _pre & "${RECORD_SEP}"
              else
                set _out to _out & (_idx as string) & "${FIELD_SEP}notfound${RECORD_SEP}"
              end if
            on error _e
${this.errorEmit("              ")}
            end try
          end repeat${
            instrument
              ? `${this.countFragment("_ca")}${this.snapshotFragment("after", acctLit, mbLit, "_ca")}${this.reconEmit(acctLit, mbLit, "_cb", "_ca")}`
              : ""
          }
        end if`;
      })
      .join("\n");

    // Ids with no recorded source mailbox: count every mailbox holding each id
    // and act only where exactly one does. Anything ambiguous is refused with
    // the candidates named, never applied to whichever copy sorts first.
    const unlocatedBlock = unlocated.length
      ? `
        set _uids to ${asList(unlocated.map((it) => it.num))}
        set _upos to ${asList(unlocated.map((it) => it.pos))}
        set _ucount to count of _uids
        set _uhit to {}
        set _umsg to {}
        set _unames to {}
        repeat with _k from 1 to _ucount
          set end of _uhit to 0
          set end of _umsg to missing value
          set end of _unames to ""
        end repeat
        repeat with acct in accounts
          repeat with mb in (mailboxes of acct)
            repeat with _k from 1 to _ucount
              try
                set _m to (messages of mb whose id is (item _k of _uids))
                if (count of _m) > 0 and ((id of (item 1 of _m)) is (item _k of _uids)) then
                  set item _k of _uhit to ((item _k of _uhit) + 1)
                  if (item _k of _uhit) is 1 then set item _k of _umsg to (item 1 of _m)
                  set item _k of _unames to ((item _k of _unames) & (name of acct) & "/" & (name of mb) & ", ")
                end if
              end try
            end repeat
          end repeat
        end repeat
        repeat with _k from 1 to _ucount
          set _idx to item _k of _upos
          if (item _k of _uhit) is 0 then
            set _out to _out & (_idx as string) & "${FIELD_SEP}notfound${RECORD_SEP}"
          else if (item _k of _uhit) > 1 then
            set _uname to (item _k of _unames)${this.sanitizeFragment("_uname", "            ")}
            set _out to _out & (_idx as string) & "${FIELD_SEP}error:${AMBIGUOUS_ID_BATCH}(" & _uname & "); list or search that mailbox first so the operation targets the right copy${RECORD_SEP}"
          else
            set _pre to ""
            try
              set _msg to item _k of _umsg${
                instrument
                  ? `
              set _umb to missing value
              set _uacct to ""
              try
                set _umb to (mailbox of _msg)
                set _uacct to (name of (account of _umb))
              end try
              set _ucb to -1
              set _uca to -1
              if _umb is not missing value then
                try
                  set _ucb to (count of messages of _umb)
                end try
              end if${this.preImageFragment("_msg")}`
                  : ""
              }
              ${operation}
              set _out to _out & (_idx as string) & "${FIELD_SEP}ok" & _pre & "${RECORD_SEP}"${
                instrument
                  ? `
              if _umb is not missing value then
                try
                  set _uca to (count of messages of _umb)
                end try
                ${this.reconEmitFromMessage("_ucb", "_uca", "(_idx as string)", "                ")}
              end if`
                  : ""
              }
            on error _e
${this.errorEmit("              ")}
            end try
          end if
        end repeat`
      : "";

    const script = buildAppLevelScript(`
      try
        ${setup}
        set _out to ""
        ${scopedBlocks}
        ${unlocatedBlock}
        return _out
      on error errMsg
        return "${BATCH_FATAL}" & errMsg
      end try
    `);

    // Generous timeout: one walk over the tree with indexed id probes. Scale a
    // little with batch size, capped.
    const timeoutMs = Math.min(180000, 60000 + valid.length * 500);
    const result = executeAppleScript(script, { timeoutMs });

    if (!result.success) {
      const err = result.error || "Batch operation failed";
      return operands.map((id) => ({ id, success: false, error: err }));
    }
    if (result.output.startsWith(BATCH_FATAL)) {
      const err = result.output.slice(BATCH_FATAL.length);
      return operands.map((id) => ({ id, success: false, error: err }));
    }

    // Map by-position outcomes (and, when instrumented, the RECON/SNAP records
    // riding in the same stream) back to the original id strings.
    const parsed = this.parseForensicStream(result.output, valid);
    const { byId } = parsed;

    if (instrument) {
      // Where each position's message lived, for the audit pre-image.
      const posLocation = new Map<number, { account: string; mailbox: string }>();
      for (const g of groups.values()) {
        for (const it of g.items)
          posLocation.set(it.pos, { account: g.account, mailbox: g.mailbox });
      }
      // Unlocated ids learn their mailbox from their own RECON record.
      for (const r of parsed.recons) {
        if (r.pos !== null) posLocation.set(r.pos, { account: r.account, mailbox: r.mailbox });
      }

      // Which POSITIONS the script reported `ok` for — taken straight off the
      // record stream, never re-derived through an id-keyed map. A position is
      // unique by construction; an id string is only unique because the input
      // is deduped, and `expected` is the number the always-on warning is
      // computed from, so it is read from the one key that cannot collide.
      const { okPositions } = parsed;

      // How many messages SHOULD have left a given mailbox.
      //
      // Normally one per id that reported `ok`: Apple Mail's `delete` moves the
      // message out of the mailbox it was in, and a `move` copies then removes
      // it — on a Gmail label mailbox both amount to dropping that label, so the
      // source mailbox loses exactly one entry either way.
      //
      // The one case with NO honest expectation is a move whose destination IS
      // the source mailbox: nothing should leave, but what Mail actually does to
      // the count when a message is re-filed into the mailbox it already
      // occupies is unspecified. `null` says so — the mailbox is reported,
      // annotated, and never compared. See SELF_MOVE_NOTE.
      const dest = forensics?.destination;
      const sameMailbox = (account: string, mailbox: string): boolean =>
        dest !== undefined &&
        dest.account === account &&
        this.resolveMailboxSafe(dest.mailbox, dest.account) ===
          this.resolveMailboxSafe(mailbox, account);
      const expectedFor = (account: string, mailbox: string, pos: number | null): number | null => {
        if (sameMailbox(account, mailbox)) return null;
        if (pos !== null) return okPositions.has(pos) ? 1 : 0;
        const group = groups.get(groupKey(account, mailbox));
        if (!group) return 0;
        return group.items.filter((it) => okPositions.has(it.pos)).length;
      };
      const noteFor = (account: string, mailbox: string): string | undefined =>
        sameMailbox(account, mailbox) ? SELF_MOVE_NOTE : undefined;

      this.lastForensics = this.buildForensicReport(
        parsed,
        valid,
        expectedFor,
        (pos) => posLocation.get(pos) ?? { account: "", mailbox: "" },
        noteFor,
        // Canonicalised, because the ids this is compared against come back
        // from AppleScript — see canonicalNumericId.
        new Set(valid.map((v) => canonicalNumericId(String(v.num))))
      );
    }

    // One result per DISTINCT id, in first-seen order.
    return operands.map(
      (id) =>
        byId.get(id) ??
        (Number.isFinite(Number(id))
          ? { id, success: false, error: "No result returned" }
          : { id, success: false, error: "Invalid message ID" })
    );
  }

  /**
   * Delete multiple messages at once (single tree walk — see runBatchOperation).
   */
  batchDeleteMessages(
    ids: string[],
    scope?: { account?: string; mailbox?: string }
  ): BatchOperationResult[] {
    return this.runBatchOperation(ids, "delete _msg", "", scope, {});
  }

  /**
   * Move multiple messages to a mailbox at once (single tree walk).
   *
   * The destination is resolved once (account-scoped, ambiguity-aware — a name
   * matching more than one mailbox fails the whole batch rather than guessing),
   * then every matched message is moved in the same walk.
   */
  batchMoveMessages(
    ids: string[],
    mailbox: string,
    account?: string,
    scope?: { account?: string; mailbox?: string }
  ): BatchOperationResult[] {
    const targetAccount = this.resolveAccount(account);
    const targetMailbox = this.resolveMailbox(mailbox, targetAccount);
    const safeMailbox = escapeForAppleScript(targetMailbox);
    const safeAccount = escapeForAppleScript(targetAccount);

    // Resolved once, before the walk. `mailboxes of account` includes nested
    // mailboxes, whose paths are rebuilt from their container chains. A bad or
    // ambiguous destination fails the whole batch.
    const setup = `
        set destName to "${safeMailbox}"
        set destMatches to {}
        repeat with _dmb in (mailboxes of account "${safeAccount}")
          set _destPath to ""
          ${mailboxPathFragment("_dmb", "_destPath")}
          ignoring case
            if _destPath is destName then set end of destMatches to _dmb
          end ignoring
        end repeat
        if (count of destMatches) is 0 then return "${BATCH_FATAL}Destination mailbox \\"" & destName & "\\" not found in account \\"${safeAccount}\\""
        if (count of destMatches) > 1 then return "${BATCH_FATAL}Destination mailbox \\"" & destName & "\\" is ambiguous (" & (count of destMatches) & " matches) in account \\"${safeAccount}\\"; move by full path"
        set destMailbox to item 1 of destMatches`;

    return this.runBatchOperation(ids, "move _msg to destMailbox", setup, scope, {
      destination: { account: targetAccount, mailbox: targetMailbox },
    });
  }

  /**
   * Mark multiple messages as read at once (single tree walk).
   */
  batchMarkAsRead(
    ids: string[],
    scope?: { account?: string; mailbox?: string }
  ): BatchOperationResult[] {
    return this.runBatchOperation(ids, "set read status of _msg to true", "", scope);
  }

  /**
   * Mark multiple messages as unread at once (single tree walk).
   */
  batchMarkAsUnread(
    ids: string[],
    scope?: { account?: string; mailbox?: string }
  ): BatchOperationResult[] {
    return this.runBatchOperation(ids, "set read status of _msg to false", "", scope);
  }

  /**
   * Flag multiple messages at once (single tree walk).
   */
  batchFlagMessages(
    ids: string[],
    colorIndex?: number,
    scope?: { account?: string; mailbox?: string }
  ): BatchOperationResult[] {
    return this.runBatchOperation(ids, this.flagOperation("_msg", colorIndex), "", scope);
  }

  /**
   * Unflag multiple messages at once (single tree walk).
   */
  batchUnflagMessages(
    ids: string[],
    scope?: { account?: string; mailbox?: string }
  ): BatchOperationResult[] {
    return this.runBatchOperation(ids, "set flagged status of _msg to false", "", scope);
  }

  /**
   * List attachments for a message.
   * Tries AppleScript first, falls back to MIME source parsing
   * when AppleScript returns empty (known issue across all account types).
   */
  listAttachments(id: string): Attachment[] {
    // Attempt 1: AppleScript mail attachments.
    //
    // A numeric id is only meaningful inside the mailbox it was listed from: Mail
    // numbers messages per mailbox, so the same number can exist in several. The
    // scan used to stop at the FIRST mailbox holding the id and answer for it, so
    // another message with the same id could answer "no attachments" for a message
    // that had them. The mailbox the id was listed from is used when known;
    // otherwise the id must belong to exactly one mailbox, or the call is refused
    // (see resolveById).
    const attachmentLoop = `
                set outputText to ""
                set attCount to 0
                -- Each property is read inside its own try: \`MIME type of att\` throws
                -- "AppleEvent handler failed" for attachments Apple Mail itself composed,
                -- and one unguarded throw discards the whole list, so the MIME fallback
                -- answers "no attachments". An unreadable type or size degrades to a
                -- default; only a missing name drops the entry (it cannot be addressed).
                repeat with att in mail attachments of msg
                  set attName to ""
                  set attType to "application/octet-stream"
                  set attSize to "0"
                  try
                    set attName to name of att
                  end try
                  try
                    set attType to MIME type of att
                  end try
                  try
                    set attSize to file size of att as string
                  end try
                  if attName is not "" then
                    if attCount > 0 then set outputText to outputText & "${RECORD_SEP}"
                    set outputText to outputText & attName & "${FIELD_SEP}" & attType & "${FIELD_SEP}" & attSize
                    set attCount to attCount + 1
                  end if
                end repeat`;
    // The same bounded by-id resolution as the other reads (resolveById): the
    // mailbox the id was listed from when known, else the guarded scan, which skips
    // huge mailboxes, stops at its time budget and refuses an id that several
    // mailboxes hold. The marker keeps a message with no attachments from reading
    // as a miss.
    this.lastMessageLookupError = undefined;
    const output = this.resolveById(
      id,
      `${attachmentLoop}
                return "${ATTACHMENTS_MARKER}" & outputText`,
      undefined
    );
    if (output === null) {
      const refusal = this.consumeLastMessageLookupError();
      if (refusal) throw new Error(refusal);
    }

    if (output?.startsWith(ATTACHMENTS_MARKER) && output.length > ATTACHMENTS_MARKER.length) {
      const items = output.slice(ATTACHMENTS_MARKER.length).split(RECORD_SEP);
      const attachments: Attachment[] = [];

      for (const item of items) {
        const parts = item.split(FIELD_SEP);
        if (parts.length < 3) continue;

        attachments.push({
          id: `${id}-${parts[0]}`,
          name: parts[0],
          mimeType: parts[1],
          size: parseInt(parts[2]) || 0,
        });
      }

      if (attachments.length > 0) return attachments;
    }

    // Attempt 2: MIME source fallback
    const rawSource = this.getRawSource(id);
    if (!rawSource) return [];

    const mimeAttachments = parseMimeAttachments(rawSource);
    return mimeAttachments.map((att) => ({
      id: `${id}-${att.name}`,
      name: att.name,
      mimeType: att.mimeType,
      size: att.size,
    }));
  }

  /**
   * Save an attachment from a message to disk.
   * Tries AppleScript first, falls back to MIME source extraction
   * when AppleScript can't find the attachment.
   */
  saveAttachment(id: string, attachmentName: string, savePath: string): boolean {
    // Validate attachment name: block path separators, traversal, null bytes, and backslashes
    if (/[/\\\0]/.test(attachmentName) || attachmentName.includes("..")) {
      console.error(`Invalid attachment name: "${attachmentName}"`);
      return false;
    }

    let target: { saveDirectory: string; savedPath: string };
    try {
      target = resolveAttachmentSaveTarget(savePath, attachmentName);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return false;
    }

    // AppleScript cannot normalize, so match Mail's stored name against every
    // spelling of the caller's (#370): Mail.app stores non-ASCII names NFD,
    // callers pass NFC. The file is still saved under the caller's name.
    const nameTest = attachmentNameForms(attachmentName)
      .map((form) => `_attName is "${escapeForAppleScript(form)}"`)
      .join(" or ");
    let temporaryDirectory: string;
    try {
      // Mail.app writes the attachment into a private directory created with
      // mkdtempSync, so another process cannot pre-create or swap the staging
      // path before COPYFILE_EXCL commits it to the caller's destination.
      temporaryDirectory = mkdtempSync(join(target.saveDirectory, ".apple-mail-mcp-"));
    } catch (error) {
      console.error(`Failed to create attachment staging directory: ${error}`);
      return false;
    }
    const temporaryPath = join(temporaryDirectory, "attachment");
    const safeTemporaryPath = escapeForAppleScript(temporaryPath);
    const cleanupTemporaryDirectory = () => {
      try {
        rmSync(temporaryDirectory, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; the destination was not replaced by cleanup.
      }
    };
    const numericId = Number(id);

    // Which message the id names, by the same guarded resolution as the reads: the
    // mailbox it was listed from, else the bounded scan, refused when several
    // mailboxes hold the id instead of saving from whichever came first.
    this.lastMessageLookupError = undefined;
    const located = this.resolveById(
      id,
      `set _where to ""
                try
                  ${mailboxPathFragment("_hitMb", "_where")}
                end try
                return _hitAcct & "${FIELD_SEP}" & _where`,
      undefined
    );
    if (located === null) {
      const why = this.consumeLastMessageLookupError();
      if (why) {
        cleanupTemporaryDirectory();
        console.error(`Failed to save attachment: ${why}`);
        return false;
      }
    }
    const [holderAccount, holderMailbox] = (located ?? "").split(FIELD_SEP);
    if (holderAccount && holderMailbox)
      this.rememberLocation(String(id), holderAccount, holderMailbox);

    const saveAction = `
                repeat with att in mail attachments of msg
                  set _attName to name of att
                  if ${nameTest} then
                    set savePath to POSIX file "${safeTemporaryPath}"
                    save att in savePath
                    return "ok"
                  end if
                end repeat
                return "error:Attachment not found"`;

    // Attempt 1: AppleScript save, in the mailbox just resolved when it is known.
    const script =
      holderAccount && holderMailbox
        ? this.scopedByIdScript(holderAccount, holderMailbox, id, saveAction)
        : buildAppLevelScript(`
      try
        repeat with acct in accounts
          repeat with mb in mailboxes of acct
            try
              set matchingMsgs to (messages of mb whose id is ${numericId})
              if (count of matchingMsgs) > 0 then
                set msg to item 1 of matchingMsgs
                ${saveAction}
              end if
            end try
          end repeat
        end repeat
        return "error:Message not found"
      on error errMsg
        return "error:" & errMsg
      end try
    `);

    const result = executeAppleScript(script, { timeoutMs: 60000 });

    if (result.success && result.output === "ok") {
      try {
        // The preflight above prevents ordinary overwrites. COPYFILE_EXCL also
        // closes the check/use race if another process creates the destination
        // while Mail.app is saving the attachment to its private temp path.
        copyFileSync(temporaryPath, target.savedPath, fsConstants.COPYFILE_EXCL);
        // Mail.app controls the mode of the source file. Normalize the final
        // artifact after the exclusive copy so the shipped guarantee is true
        // for the AppleScript path as well as the MIME fallback.
        chmodSync(target.savedPath, 0o600);
        cleanupTemporaryDirectory();
        return true;
      } catch (err) {
        cleanupTemporaryDirectory();
        console.error(`Failed to commit attachment to disk: ${err}`);
        return false;
      }
    }

    cleanupTemporaryDirectory();

    // Attempt 2: MIME source fallback
    const rawSource = this.getRawSource(id);
    if (!rawSource) {
      console.error(`Failed to save attachment: could not retrieve message source`);
      return false;
    }

    const attachment = extractMimeAttachment(rawSource, attachmentName);
    if (!attachment) {
      console.error(`Failed to save attachment: "${attachmentName}" not found in MIME source`);
      return false;
    }

    let mimeTemporaryDirectory: string | undefined;
    try {
      // Keep MIME staging private and on the destination filesystem. The
      // final COPYFILE_EXCL is the only operation that creates the caller's
      // path, so this fallback has the same no-overwrite boundary as the
      // AppleScript path. A staging-directory failure is a safe false result.
      mimeTemporaryDirectory = mkdtempSync(join(target.saveDirectory, ".apple-mail-mcp-"));
      const mimeTemporaryPath = join(mimeTemporaryDirectory, "attachment");
      writeFileSync(mimeTemporaryPath, attachment.data, { flag: "wx", mode: 0o600 });
      copyFileSync(mimeTemporaryPath, target.savedPath, fsConstants.COPYFILE_EXCL);
      chmodSync(target.savedPath, 0o600);
      return true;
    } catch (err) {
      console.error(`Failed to write attachment to disk: ${err}`);
      return false;
    } finally {
      if (mimeTemporaryDirectory) {
        try {
          rmSync(mimeTemporaryDirectory, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup; the destination was never replaced by cleanup.
        }
      }
    }
  }

  /**
   * Fetch an attachment's bytes as base64 (B4) — the read counterpart to
   * sending inline base64 content. Reuses saveAttachment via a throwaway temp
   * dir (under an allowed root), then reads and encodes the file.
   */
  getAttachmentBase64(
    id: string,
    attachmentName: string
  ): { success: boolean; base64?: string; bytes?: number; error?: string } {
    let dir: string | null = null;
    try {
      dir = mkdtempSync("/private/tmp/amcp-fetch-");
      const dest = join(dir, attachmentName.replace(/[/\\]/g, "_"));
      const ok = this.saveAttachment(id, attachmentName, dir);
      if (!ok) {
        return {
          success: false,
          error: `Attachment "${attachmentName}" not found on message ${id}`,
        };
      }
      // Read the same object we validate; do not follow a replaced pathname.
      const fd = openSync(
        dest,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
      );
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) return { success: false, error: "Attachment is not a regular file." };
        if (stat.size > MAX_FETCH_ATTACHMENT_BYTES) {
          return { success: false, error: FETCH_ATTACHMENT_TOO_LARGE };
        }
        const chunks: Buffer[] = [];
        let total = 0;
        while (total <= MAX_FETCH_ATTACHMENT_BYTES) {
          const chunk = Buffer.allocUnsafe(
            Math.min(64 * 1024, MAX_FETCH_ATTACHMENT_BYTES + 1 - total)
          );
          const count = readSync(fd, chunk, 0, chunk.length, null);
          if (count === 0) break;
          total += count;
          if (total > MAX_FETCH_ATTACHMENT_BYTES) {
            return { success: false, error: FETCH_ATTACHMENT_TOO_LARGE };
          }
          chunks.push(chunk.subarray(0, count));
        }
        const buf = Buffer.concat(chunks, total);
        return { success: true, base64: buf.toString("base64"), bytes: buf.length };
      } finally {
        closeSync(fd);
      }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }

  // ===========================================================================
  // Mailbox Operations
  // ===========================================================================

  /**
   * List all mailboxes for an account.
   */
  listMailboxes(account?: string, options: { timeoutMs?: number } = {}): Mailbox[] {
    // #183: `account="On My Mac"` addresses the LOCAL store, which is not an
    // account — it has no `tell account` form. Only an EXPLICIT request selects
    // it; `resolveAccount()` is untouched and still can only ever return a real
    // account, so nothing implicitly lands in the local store.
    const local = isLocalStoreLabel(account);
    const targetAccount = local ? LOCAL_STORE_LABEL : this.resolveAccount(account);

    // One command text, parameterised only by what it iterates: the account
    // branch keeps today's bare `mailboxes` (which binds to the account inside
    // `tell account`), the local branch iterates the ownership-filtered `_mbs`.
    const listCommand = (iterExpr: string): string => `
      set mailboxList to {}
      repeat with mb in ${iterExpr}
        set mbPath to ""
        ${mailboxPathFragment("mb", "mbPath")}
        set mbUnread to unread count of mb
        set mbCount to count of messages of mb
        set end of mailboxList to mbPath & "${FIELD_SEP}" & mbUnread & "${FIELD_SEP}" & mbCount
      end repeat
      set AppleScript's text item delimiters to "${RECORD_SEP}"
      return mailboxList as text
    `;

    const script = local
      ? buildAppLevelScript(`${localMailboxBindingFragment()}
      ${listCommand("_mbs")}`)
      : buildAccountScopedScript(targetAccount, listCommand("mailboxes"));
    // Counts every mailbox's message total, so it needs more than the default
    // 30s on accounts with many/large mailboxes; a timeout here silently
    // returned an empty list (audit finding #8). A caller working to an overall
    // deadline can lower it — 60s alone overruns most clients' request
    // timeouts, so "the default is generous" is not a safe assumption (#135).
    const result = executeAppleScript(script, { timeoutMs: options.timeoutMs ?? 60000 });

    if (!result.success) {
      console.error(`Failed to list mailboxes: ${result.error}`);
      this.lastMailboxesError = result.error ?? "AppleScript transport failed";
      return [];
    }

    if (!result.output.trim()) return [];

    const items = result.output.split(RECORD_SEP);
    const mailboxes: Mailbox[] = [];

    for (const item of items) {
      const parts = item.split(FIELD_SEP);
      if (parts.length < 3) continue;

      mailboxes.push({
        name: parts[0],
        account: targetAccount,
        unreadCount: parseInt(parts[1]) || 0,
        messageCount: parseInt(parts[2]) || 0,
      });
    }

    return mailboxes;
  }

  /**
   * listMailboxes() plus whether the underlying AppleScript read actually worked.
   *
   * An empty list is ambiguous on its own — Mail with no mailboxes and a timed-out
   * transport both produce `[]`, and folding the second into a total as 0 is the
   * silent-zero class #130 fixed elsewhere. A caller summing counts across
   * accounts needs to tell them apart. (#135)
   */
  listMailboxesChecked(
    account?: string,
    options: { timeoutMs?: number } = {}
  ): { mailboxes: Mailbox[]; failed: boolean; error?: string } {
    this.lastMailboxesError = null;
    const mailboxes = this.listMailboxes(account, options);
    const error = this.lastMailboxesError;
    return error ? { mailboxes, failed: true, error } : { mailboxes, failed: false };
  }

  /**
   * Get unread count for a mailbox.
   */
  getUnreadCount(mailbox?: string, account?: string): number {
    const targetAccount = this.resolveAccount(account);

    // No mailbox → INBOX. Summing unread across every mailbox was slow (audit
    // #8: could exceed 30s and then degrade silently to 0 = "all read") and
    // wrong on Gmail, where one unread message also lives in All Mail and each
    // of its labels and got counted several times. INBOX is the meaningful
    // "unread messages" figure; this mirrors an explicit mailbox:"INBOX".
    const targetMailbox = this.resolveMailbox(mailbox || "INBOX", targetAccount);
    const command = `
      ${mailboxLookupFragment("mailboxes", targetMailbox, "theMailbox", this.mailboxIndexHint(targetAccount, targetMailbox))}
      if theMailbox is missing value then error "Mailbox \\"${escapeForAppleScript(targetMailbox)}\\" not found"
      return unread count of theMailbox`;

    const script = buildAccountScopedScript(targetAccount, command);
    const result = executeAppleScript(script, { timeoutMs: 60000 });

    if (!result.success) {
      console.error(`Failed to get unread count: ${result.error}`);
      this.lastAccountsError = result.error ?? "AppleScript transport failed";
      return 0;
    }

    return parseInt(result.output) || 0;
  }

  /**
   * Create a new mailbox.
   */
  createMailbox(name: string, account?: string): { success: boolean; error?: string } {
    const targetAccount = this.resolveAccount(account);

    const disabled = this.disabledAccountGuard(targetAccount);
    if (disabled) {
      console.error(`Refusing to create mailbox: ${disabled}`);
      return { success: false, error: disabled };
    }

    // BUG B: never create a mailbox on a server-side account we couldn't later
    // delete/rename via AppleScript (IMAP-configured accounts are routed to IMAP
    // upstream and never reach here).
    const serverSide = this.serverSideCreateGuard(targetAccount, "create");
    if (serverSide) {
      console.error(`Refusing to create mailbox: ${serverSide}`);
      return { success: false, error: serverSide };
    }

    const safeName = escapeForAppleScript(name);
    const safeAccount = escapeForAppleScript(targetAccount);

    const script = buildAppLevelScript(`
      try
        make new mailbox with properties {name:"${safeName}"} at account "${safeAccount}"
        return "ok"
      on error errMsg
        return "error:" & errMsg
      end try
    `);

    const result = executeAppleScript(script);

    if (!result.success || result.output.startsWith("error:")) {
      const raw = result.success
        ? result.output.replace(/^error:/, "")
        : result.error || "Unknown error";
      const error = describeMailboxOpError("create", raw);
      console.error(`Failed to create mailbox: ${error}`);
      return { success: false, error };
    }

    this.invalidateCache();
    return { success: true };
  }

  /**
   * Delete a mailbox.
   */
  deleteMailbox(name: string, account?: string): { success: boolean; error?: string } {
    const targetAccount = this.resolveAccount(account);

    const disabled = this.disabledAccountGuard(targetAccount);
    if (disabled) {
      console.error(`Refusing to delete mailbox: ${disabled}`);
      return { success: false, error: disabled };
    }

    const targetMailbox = this.resolveMailbox(name, targetAccount);
    const safeAccount = escapeForAppleScript(targetAccount);

    const script = buildAppLevelScript(`
      try
        ${mailboxLookupFragment(`mailboxes of account "${safeAccount}"`, targetMailbox, "theMailbox")}
        if theMailbox is missing value then error "Mailbox \\"${escapeForAppleScript(targetMailbox)}\\" not found in account \\"${safeAccount}\\""
        delete theMailbox
        return "ok"
      on error errMsg
        return "error:" & errMsg
      end try
    `);

    const result = executeAppleScript(script);

    if (!result.success || result.output.startsWith("error:")) {
      const raw = result.success
        ? result.output.replace(/^error:/, "")
        : result.error || "Unknown error";
      const error = describeMailboxOpError("delete", raw);
      console.error(`Failed to delete mailbox: ${error}`);
      return { success: false, error };
    }

    this.invalidateCache();
    return { success: true };
  }

  /**
   * Rename a mailbox by creating a new one, moving messages, and deleting the old one.
   */
  renameMailbox(
    oldName: string,
    newName: string,
    account?: string
  ): { success: boolean; error?: string } {
    const targetAccount = this.resolveAccount(account);

    // BUG B: refuse a server-side rename UP FRONT, before creating the
    // destination. AppleScript can create the destination but can't delete the
    // source server-side, which historically left a half-created orphan. IMAP-
    // configured accounts are routed to IMAP upstream and never reach here.
    const serverSide = this.serverSideCreateGuard(targetAccount, "rename");
    if (serverSide) {
      console.error(`Refusing to rename mailbox: ${serverSide}`);
      return { success: false, error: serverSide };
    }

    // Resolve the source BEFORE creating anything. An ambiguous oldName must
    // be refused up front — resolving it only after createMailbox succeeded
    // (the previous order) left the newly-created destination as an orphan
    // with no rollback, since the throw from an ambiguous leaf was never
    // caught here.
    let resolvedOld: string;
    try {
      resolvedOld = this.resolveMailbox(oldName, targetAccount);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`Refusing to rename mailbox: ${error}`);
      return { success: false, error };
    }

    // Create the new mailbox. createMailbox runs the disabled-account guard, so
    // a disabled target is refused here before anything is built — no orphan can
    // be created. Propagate its (more specific) error rather than a generic one.
    const created = this.createMailbox(newName, targetAccount);
    if (!created.success) {
      return {
        success: false,
        error:
          created.error ??
          `Could not create the destination mailbox "${newName}" needed for the rename.`,
      };
    }

    // Resolve the just-created destination too — createMailbox always creates
    // a top-level mailbox, but its leaf name could coincide with an existing
    // nested mailbox elsewhere in the account and come back ambiguous. Roll
    // the orphan back rather than leave it behind an uncaught throw.
    let resolvedNew: string;
    try {
      resolvedNew = this.resolveMailbox(newName, targetAccount);
    } catch (err) {
      const rolledBack = this.deleteMailboxIfEmpty(newName, targetAccount);
      let error = err instanceof Error ? err.message : String(err);
      error += rolledBack
        ? ` The empty destination mailbox "${newName}" was rolled back, so no orphan was left.`
        : ` The destination mailbox "${newName}" was created and could not be auto-removed; delete it manually if it is an empty leftover.`;
      console.error(`Failed to rename mailbox: ${error}`);
      this.invalidateCache();
      return { success: false, error };
    }

    const safeAccount = escapeForAppleScript(targetAccount);
    const mbColl = `mailboxes of account "${safeAccount}"`;

    // Mail.app has no reliable in-place mailbox rename across account types, so
    // rename is emulated as create-new + move-all + delete-old. The risk (issue
    // #33) is that the old code iterated `messages of srcMailbox` *while moving*
    // (mutating the collection it was iterating, which can skip messages) and
    // then deleted the source unconditionally — so a move that errored or timed
    // out part-way lost the un-moved remainder. This version:
    //   - snapshots the message references up front (move can't disturb iteration),
    //   - moves each within its own `try` so one bad message doesn't abort the rest,
    //   - and deletes the source ONLY if it is empty afterwards (every message
    //     moved). On a partial move the source is left intact and we report how
    //     many remain, so no mail is lost.
    // Source/destination are found via the same container-walked path match
    // moveMessageInternal uses — the flat `mailbox "X"` form only matches a
    // leaf name and can't address a compound path like "Archive/Inbox".
    const moveScript = buildAppLevelScript(`
      try
        ${mailboxLookupFragment(mbColl, resolvedOld, "srcMailbox")}
        ${mailboxLookupFragment(mbColl, resolvedNew, "destMailbox")}
        if srcMailbox is missing value then error "Mailbox \\"${escapeForAppleScript(resolvedOld)}\\" not found in account \\"${safeAccount}\\""
        if destMailbox is missing value then error "Mailbox \\"${escapeForAppleScript(resolvedNew)}\\" not found in account \\"${safeAccount}\\""
        set srcCount to count of messages of srcMailbox
        set msgs to (every message of srcMailbox)
        repeat with m in msgs
          try
            move m to destMailbox
          end try
        end repeat
        set srcAfter to count of messages of srcMailbox
        if srcAfter is 0 then
          delete srcMailbox
          return "ok${FIELD_SEP}" & srcCount
        else
          return "partial${FIELD_SEP}" & (srcCount - srcAfter) & "${FIELD_SEP}" & srcCount & "${FIELD_SEP}" & srcAfter
        end if
      on error errMsg
        return "error:" & errMsg
      end try
    `);

    // Moving a large source mailbox is slow; give it room. If it's still killed,
    // the source is never deleted (delete only runs after a verified-empty
    // check), so a truncated move is recoverable rather than lossy.
    const result = executeAppleScript(moveScript, { timeoutMs: 120000 });

    if (!result.success || result.output.startsWith("error:")) {
      const raw = result.success
        ? result.output.replace(/^error:/, "")
        : result.error || "Unknown error";
      // Roll back the destination we just created so a failed rename doesn't
      // leave an orphan (as a partial-failure once did — the _amcp_rename_test_*
      // ghosts). deleteMailboxIfEmpty only removes it when empty, so any
      // messages that did move are never destroyed; the source is untouched
      // (its delete only runs after a verified-empty move).
      const rolledBack = this.deleteMailboxIfEmpty(resolvedNew, targetAccount);
      let error = describeMailboxOpError("rename", raw);
      error += rolledBack
        ? ` The empty destination mailbox "${resolvedNew}" was rolled back, so no orphan was left.`
        : ` The destination mailbox "${resolvedNew}" was created and could not be auto-removed; delete it manually if it is an empty leftover.`;
      console.error(`Failed to rename mailbox: ${error}`);
      this.invalidateCache();
      return { success: false, error };
    }

    if (result.output.startsWith("partial")) {
      const parts = result.output.split(FIELD_SEP);
      const remaining = parts[3] ?? "?";
      const total = parts[2] ?? "?";
      const error = `Only ${
        parts[1] ?? "?"
      } of ${total} messages moved, ${remaining} remain in "${resolvedOld}"; the source was NOT deleted (both mailboxes left intact). Retry to move the rest.`;
      console.error(`Failed to rename mailbox: ${error}`);
      this.invalidateCache(); // the new mailbox now exists and holds the moved messages
      return { success: false, error };
    }

    this.invalidateCache();
    return { success: true };
  }

  // ===========================================================================
  // Smart Mailbox (intelligente Postfächer) Operations
  // Uses plist manipulation because AppleScript terms for "smart mailbox"
  // / "intelligentes Postfach" do not compile reliably on German-localized
  // macOS (verified via osascript + JXA). Plist format is stable and
  // gives full control over criteria without UI/GUI scripting.
  // ===========================================================================

  private findSyncedSmartPlist(): string | null {
    const base = join(homedir(), "Library", "Mail");
    try {
      const versions = readdirSync(base).filter((d: string) => d.startsWith("V"));
      versions.sort().reverse();
      for (const v of versions) {
        const p = join(base, v, "MailData", "SyncedSmartMailboxes.plist");
        if (existsSync(p)) return p;
      }
    } catch {
      // no Mail data dir yet (Mail.app never launched) — treat as "no smart mailboxes"
    }
    return null;
  }

  /**
   * Read all smart-mailbox entries without ever mutating the plist.
   *
   * Fast path: `plutil -convert json`. That converter *rejects* any plist
   * containing <data>/<date> values ("Invalid object in plist for JSON
   * format") — and smart-mailbox date criteria can contain exactly those — so
   * on such libraries we fall back to structural probing with PlistBuddy. (The
   * previous implementation used the json path unconditionally and, on
   * failure, treated the whole file as empty, which then overwrote every
   * existing smart mailbox on the next save.)
   */
  private readSmartMailboxEntries(
    plistPath: string | null
  ): Array<{ name: string; id?: string; criteriaSummary?: string }> {
    if (!plistPath || !existsSync(plistPath)) return [];
    const j = spawnSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
    });
    if (j.status === 0 && j.stdout) {
      try {
        const data = JSON.parse(j.stdout);
        if (Array.isArray(data)) {
          return data.map((m: any) => ({
            name: m?.MailboxName ?? "",
            id: m?.MailboxID,
            criteriaSummary: this.summarizeCriteria(m?.MailboxCriteria),
          }));
        }
      } catch {
        // malformed json output — fall through to structural probing
      }
    }
    return this.probeSmartMailboxEntries(plistPath);
  }

  /**
   * Structural enumeration for plists the json converter rejects (date/data
   * criteria). Probes array indices via PlistBuddy until one is out of range.
   */
  private probeSmartMailboxEntries(plistPath: string): Array<{ name: string; id?: string }> {
    const buddy = "/usr/libexec/PlistBuddy";
    const out: Array<{ name: string; id?: string }> = [];
    for (let i = 0; i < 1000; i++) {
      const exists = spawnSync(buddy, ["-c", `Print :${i}`, plistPath], { encoding: "utf8" });
      if (exists.status !== 0) break;
      const nameR = spawnSync(buddy, ["-c", `Print :${i}:MailboxName`, plistPath], {
        encoding: "utf8",
      });
      const idR = spawnSync(buddy, ["-c", `Print :${i}:MailboxID`, plistPath], {
        encoding: "utf8",
      });
      out.push({
        name: nameR.status === 0 ? (nameR.stdout || "").trim() : "",
        id: idR.status === 0 ? (idR.stdout || "").trim() || undefined : undefined,
      });
    }
    return out;
  }

  private summarizeCriteria(crits: any): string | undefined {
    if (!Array.isArray(crits)) return undefined;
    const summary = crits
      .map((c: any) => {
        const n = c?.Name || c?.Header || "";
        return c?.Expression ? `${n}=${String(c.Expression).slice(0, 25)}` : n;
      })
      .filter(Boolean)
      .join("; ")
      .slice(0, 100);
    return summary || undefined;
  }

  /**
   * Back up `plistPath` to `<plist>.bak` and return a sibling temp-file path
   * (same directory → same filesystem, so the later rename is atomic) seeded
   * with the current contents. Callers mutate the temp copy, then
   * commitSmartPlist() lints and atomically renames it into place — so the live
   * plist is only ever replaced wholesale by a validated file, never edited in
   * place and never left half-written.
   */
  private prepareSmartPlistWrite(plistPath: string): string {
    copyFileSync(plistPath, `${plistPath}.bak`);
    const temp = `${plistPath}.tmp-${randomUUID()}`;
    copyFileSync(plistPath, temp);
    return temp;
  }

  /** Lint the mutated temp file and atomically move it into place. */
  private commitSmartPlist(temp: string, plistPath: string): boolean {
    const lint = spawnSync("plutil", ["-lint", temp], { encoding: "utf8" });
    if (lint.status !== 0) {
      try {
        unlinkSync(temp);
      } catch {
        // best effort
      }
      return false;
    }
    renameSync(temp, plistPath);
    return true;
  }

  private buildSmartMailboxEntry(
    name: string,
    fromContains = "",
    subjectContains = "",
    bodyContains = ""
  ): any {
    const newUuid = () => randomUUID().toUpperCase();

    const userExpr = fromContains || subjectContains || bodyContains || "";
    const userHeader = fromContains ? "From" : subjectContains ? "Subject" : "Body";

    const userCriterion = {
      AllCriteriaMustBeSatisfied: true,
      Criteria: [
        {
          CriterionUniqueId: newUuid(),
          Expression: userExpr,
          Header: userHeader,
        },
      ],
      CriterionUniqueId: newUuid(),
      Header: "Compound",
      Name: "user criteria",
    };

    return {
      IMAPMailboxAttributes: 17,
      MailboxAllCriteriaMustBeSatisfied: true,
      MailboxChildren: [],
      MailboxCriteria: [
        { CriterionUniqueId: newUuid(), Header: "NotInTrashMailbox", Name: "omit trash" },
        {
          CriterionUniqueId: newUuid(),
          Header: "NotInASpecialMailbox",
          Name: "omit sent",
          SpecialMailboxType: 3,
        },
        userCriterion,
        { CriterionUniqueId: newUuid(), Header: "NotInJunkMailbox", Name: "omit junk" },
      ],
      MailboxID: newUuid(),
      MailboxName: name,
      MailboxType: 7,
    };
  }

  /**
   * List all smart mailboxes (intelligente Postfächer).
   * Reads from the synced plist (works on German + English systems).
   */
  listSmartMailboxes(): SmartMailbox[] {
    const plist = this.findSyncedSmartPlist();
    return this.readSmartMailboxEntries(plist).map((m) => ({
      name: m.name || "",
      id: m.id,
      criteriaSummary: m.criteriaSummary,
    }));
  }

  /**
   * Create a new smart mailbox with a simple contains criterion.
   * Provide at least one of fromContains / subjectContains / bodyContains.
   *
   * The new entry is appended to SyncedSmartMailboxes.plist with a lossless
   * `plutil -insert -json` on a backed-up temp copy — existing smart mailboxes
   * (including any with date/data criteria) are preserved byte-for-byte, and
   * the live file is only ever replaced by a lint-validated copy. Does NOT quit
   * or restart Mail; the new mailbox appears the next time Mail is launched.
   */
  createSmartMailbox(
    name: string,
    fromContains = "",
    subjectContains = "",
    bodyContains = ""
  ): { created: boolean; alreadyExisted: boolean; error?: string } {
    if (!name || (!fromContains && !subjectContains && !bodyContains)) {
      return {
        created: false,
        alreadyExisted: false,
        error: "Provide a name and at least one of fromContains / subjectContains / bodyContains",
      };
    }
    const plist = this.findSyncedSmartPlist();
    if (!plist) {
      return {
        created: false,
        alreadyExisted: false,
        error: "No SyncedSmartMailboxes.plist found (launch Mail at least once)",
      };
    }
    return this.createSmartMailboxAtPath(plist, name, fromContains, subjectContains, bodyContains);
  }

  /** Path-injectable core of createSmartMailbox (unit-testable against a fixture plist). */
  private createSmartMailboxAtPath(
    plistPath: string,
    name: string,
    fromContains = "",
    subjectContains = "",
    bodyContains = ""
  ): { created: boolean; alreadyExisted: boolean; error?: string } {
    const entries = this.readSmartMailboxEntries(plistPath);
    if (entries.some((e) => e.name === name)) {
      return { created: false, alreadyExisted: true };
    }
    const entry = this.buildSmartMailboxEntry(name, fromContains, subjectContains, bodyContains);
    const temp = this.prepareSmartPlistWrite(plistPath);
    // macOS 15 regression: `plutil -insert <index>` with a bare numeric keypath at
    // an ARRAY root crashes with an NSRangeException
    // ("substringToIndex: Index 18446744073709551615 out of bounds") instead of
    // appending, so every create failed and the entry never reached the plist.
    // Reproduce outside this project:
    //   plutil -insert 1 -json '{"b":"y"}' <array-rooted.plist>   # crashes
    // PlistBuddy's `Merge` appends an array's items to an array root and preserves
    // the nested structure, and the delete path below already uses PlistBuddy, so
    // this keeps both halves on one tool.
    const entryJson = `${temp}.entry.json`;
    const entryPlist = `${temp}.entry.plist`;
    const cleanupEntryFiles = (): void => {
      for (const f of [entryJson, entryPlist]) {
        try {
          unlinkSync(f);
        } catch {
          // best effort
        }
      }
    };
    writeFileSync(entryJson, JSON.stringify([entry]), "utf8");
    const conv = spawnSync("plutil", ["-convert", "xml1", "-o", entryPlist, entryJson], {
      encoding: "utf8",
    });
    if (conv.status !== 0) {
      cleanupEntryFiles();
      try {
        unlinkSync(temp);
      } catch {
        // best effort
      }
      return {
        created: false,
        alreadyExisted: false,
        error: (conv.stderr || "plutil could not encode the smart mailbox entry").trim(),
      };
    }
    const ins = spawnSync("/usr/libexec/PlistBuddy", ["-c", `Merge ${entryPlist} :`, temp], {
      encoding: "utf8",
    });
    cleanupEntryFiles();
    if (ins.status !== 0) {
      try {
        unlinkSync(temp);
      } catch {
        // best effort
      }
      return {
        created: false,
        alreadyExisted: false,
        error: (ins.stderr || "PlistBuddy merge failed").trim(),
      };
    }
    if (!this.commitSmartPlist(temp, plistPath)) {
      return {
        created: false,
        alreadyExisted: false,
        error: "Edited plist failed validation; original left untouched",
      };
    }
    return { created: true, alreadyExisted: false };
  }

  /**
   * Delete a smart mailbox by name. Removes exactly the matching entry via
   * PlistBuddy on a backed-up temp copy; every other smart mailbox is
   * preserved. Does NOT quit or restart Mail.
   */
  deleteSmartMailbox(name: string): { deleted: boolean; error?: string } {
    const plist = this.findSyncedSmartPlist();
    if (!plist) {
      return { deleted: false, error: "No SyncedSmartMailboxes.plist found" };
    }
    return this.deleteSmartMailboxAtPath(plist, name);
  }

  /** Path-injectable core of deleteSmartMailbox (unit-testable against a fixture plist). */
  private deleteSmartMailboxAtPath(
    plistPath: string,
    name: string
  ): { deleted: boolean; error?: string } {
    const entries = this.readSmartMailboxEntries(plistPath);
    const idx = entries.findIndex((e) => e.name === name);
    if (idx < 0) {
      return { deleted: false, error: `Smart mailbox "${name}" not found` };
    }
    const temp = this.prepareSmartPlistWrite(plistPath);
    const del = spawnSync("/usr/libexec/PlistBuddy", ["-c", `Delete :${idx}`, temp], {
      encoding: "utf8",
    });
    if (del.status !== 0) {
      try {
        unlinkSync(temp);
      } catch {
        // best effort
      }
      return { deleted: false, error: (del.stderr || "PlistBuddy delete failed").trim() };
    }
    if (!this.commitSmartPlist(temp, plistPath)) {
      return { deleted: false, error: "Edited plist failed validation; original left untouched" };
    }
    return { deleted: true };
  }

  // --- Newsletter smart mailbox discovery (high level helper) ---

  private extractEmail(sender: string): string {
    const m = /<([^>]+)>/.exec(sender || "");
    return m ? m[1].toLowerCase().trim() : (sender || "").toLowerCase().trim();
  }

  /**
   * Scan recent INBOX messages and return raw [sender, subject, source] rows.
   * This is the only AppleScript-touching part of newsletter discovery; the
   * grouping/scoring is factored into groupAndScoreNewsletters() so it can be
   * unit-tested without a running Mail.
   */
  private scanInboxRows(days: number): Array<{ sender: string; subject: string; source: string }> {
    const script = `
tell application "Mail"
  set outLines to ""
  set cutoff to (current date) - (${days} * days)
  repeat with acc in accounts
    repeat with mb in mailboxes of acc
      if name of mb is "INBOX" or name of mb is "Inbox" then
        set msgs to (messages of mb whose date received > cutoff)
        set cnt to 0
        repeat with m in msgs
          if cnt > 400 then exit repeat
          try
            set snd to (sender of m as text)
            set subj to (subject of m as text)
            set src to (source of m as text)
            set outLines to outLines & snd & "|" & subj & "|" & src & linefeed
            set cnt to cnt + 1
          end try
        end repeat
      end if
    end repeat
  end repeat
  return outLines
end tell`;
    const res = executeAppleScript(script, { timeoutMs: 120000 });
    if (!res.success || !res.output) return [];
    const rows: Array<{ sender: string; subject: string; source: string }> = [];
    for (const line of res.output.split("\n")) {
      if (!line.includes("|")) continue;
      const [snd = "", subj = "", src = ""] = line.split("|", 3);
      rows.push({ sender: snd, subject: subj, source: src });
    }
    return rows;
  }

  /**
   * Pure grouping + scoring over scanned rows. Groups by sender email, keeps
   * senders at/above minCount, and scores by volume plus newsletter signals
   * (List-Unsubscribe, noreply/newsletter keywords, repetitive subjects).
   */
  private groupAndScoreNewsletters(
    rows: Array<{ sender: string; subject: string; source: string }>,
    minCount: number
  ): Array<{
    email: string;
    sender: string;
    count: number;
    score: number;
    signals: string[];
    suggestedName: string;
  }> {
    const groups: Record<string, any> = {};
    for (const { sender: snd, subject: subj, source: src } of rows) {
      const email = this.extractEmail(snd);
      if (!email || !email.includes("@")) continue;
      if (!groups[email]) {
        groups[email] = { email, sender: snd, count: 0, subjects: [] as string[], sample: "" };
      }
      const g = groups[email];
      g.count++;
      if (g.subjects.length < 6) g.subjects.push(subj);
      if (!g.sample) g.sample = (src || "").slice(0, 3000);
    }

    const out: any[] = [];
    for (const g of Object.values(groups) as any[]) {
      if (g.count < minCount) continue;
      let score = Math.min(g.count / 3, 8);
      const blob = g.email + " " + (g.sample || "").toLowerCase();
      const signals: string[] = [];
      if (/newsletter|digest|noreply|no-reply|list-unsubscribe/.test(blob)) {
        score += 4;
        signals.push("keyword_or_list");
      }
      if (g.sample && /list-unsubscribe/i.test(g.sample)) {
        score += 3;
        signals.push("list_unsubscribe");
      }
      const prefixes = g.subjects.slice(0, 5).map((s: string) => s.slice(0, 30));
      if (prefixes.length >= 2 && new Set(prefixes).size <= 2) {
        score += 2;
        signals.push("repetitive_subject");
      }
      const short = (g.sender.split("<")[0] || g.email).trim().slice(0, 30);
      out.push({
        email: g.email,
        sender: g.sender.slice(0, 80),
        count: g.count,
        score: Math.max(0.1, Math.round(score * 10) / 10),
        signals,
        suggestedName: `NL: ${short}`,
      });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, 50);
  }

  /**
   * Scan recent messages and return likely newsletter senders with scores.
   */
  findNewsletterCandidates(
    days = 90,
    minCount = 3
  ): Array<{
    email: string;
    sender: string;
    count: number;
    score: number;
    signals: string[];
    suggestedName: string;
  }> {
    return this.groupAndScoreNewsletters(this.scanInboxRows(days), minCount);
  }

  /**
   * High-level: discover likely newsletters from INBOX and (optionally) create smart mailboxes for them.
   */
  createNewsletterSmartMailboxes(
    dryRun = true,
    minCount = 3,
    days = 90
  ): {
    dryRun: boolean;
    createdOrProposed: any[];
    count: number;
  } {
    const cands = this.findNewsletterCandidates(days, minCount);
    const results: any[] = [];
    for (const c of cands) {
      const nm = c.suggestedName;
      if (dryRun) {
        results.push({ name: nm, email: c.email, wouldCreate: true, score: c.score });
        continue;
      }
      const r = this.createSmartMailbox(nm, c.email);
      results.push({
        name: nm,
        email: c.email,
        success: r.created || r.alreadyExisted,
        alreadyExisted: r.alreadyExisted,
        error: r.error,
        score: c.score,
      });
    }
    return { dryRun, createdOrProposed: results, count: results.length };
  }

  // ===========================================================================
  // Account Operations
  // ===========================================================================

  /**
   * List all mail accounts (uses cache).
   */
  listAccounts(options: { timeoutMs?: number } = {}): Account[] {
    return this.getCachedAccounts(options);
  }

  /**
   * listAccounts() plus whether the underlying AppleScript read actually worked.
   *
   * `failed: true` means the list is a fallback (stale cache or empty) because the
   * transport errored — NOT that Mail has no accounts. (#130)
   *
   * `timeoutMs` bounds the AppleScript read when the cache is cold, so a caller
   * working to an overall deadline can spend a known slice here instead of the
   * blanket 30s. A cache hit costs nothing and ignores it. (#135)
   */
  listAccountsChecked(options: { timeoutMs?: number } = {}): {
    accounts: Account[];
    failed: boolean;
    error?: string;
  } {
    this.lastAccountsError = null;
    const accounts = this.getCachedAccounts(options);
    const error = this.lastAccountsError;
    return error ? { accounts, failed: true, error } : { accounts, failed: false };
  }

  /**
   * getUnreadCount() plus whether the AppleScript read actually worked.
   *
   * On failure the count is `null` rather than 0, so a caller can never mistake a
   * wedged transport for an empty inbox. (#130)
   */
  getUnreadCountChecked(
    mailbox?: string,
    account?: string
  ): { count: number | null; failed: boolean; error?: string } {
    this.lastAccountsError = null;
    const count = this.getUnreadCount(mailbox, account);
    const error = this.lastAccountsError;
    return error ? { count: null, failed: true, error } : { count, failed: false };
  }

  /**
   * Fetches account list directly from Mail.app via AppleScript.
   * Used internally by the cache; prefer getCachedAccounts() or listAccounts().
   *
   * Returns `null` when the AppleScript transport itself failed (timeout, wedged
   * Mail, denied Automation). That is deliberately distinct from `[]`, which means
   * "Mail answered, and there genuinely are no accounts" — collapsing the two is
   * what let a wedged transport report a confident "No Mail accounts found". (#130)
   */
  private fetchAccounts(options: { timeoutMs?: number } = {}): Account[] | null {
    const script = buildAppLevelScript(`
      set accountList to {}
      repeat with acct in accounts
        set acctName to name of acct
        set acctEnabled to enabled of acct
        set AppleScript's text item delimiters to "${ITEM_SEP}"
        set emailStr to (email addresses of acct) as text
        set end of accountList to acctName & "${FIELD_SEP}" & emailStr & "${FIELD_SEP}" & acctEnabled
      end repeat
      set AppleScript's text item delimiters to "${RECORD_SEP}"
      return accountList as text
    `);

    // `execSync` blocks the event loop, so a caller cannot bound this with a
    // Promise race — the timer would not get to fire. A caller working to a
    // deadline has to pass its remaining time down here, where it becomes
    // execSync's own (SIGKILL-backed) timeout. (#135)
    const result = executeAppleScript(
      script,
      options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}
    );

    if (!result.success) {
      console.error(`Failed to list accounts: ${result.error}`);
      this.lastAccountsError = result.error ?? "AppleScript transport failed";
      return null;
    }

    if (!result.output.trim()) return [];

    const items = result.output.split(RECORD_SEP);
    const accounts: Account[] = [];

    for (const item of items) {
      const parts = item.split(FIELD_SEP);
      if (parts.length < 3) continue;

      const addresses = parts[1].split(ITEM_SEP).filter(Boolean);
      accounts.push({
        name: parts[0],
        email: addresses[0] ?? "",
        addresses,
        enabled: parts[2] === "true",
      });
    }

    return accounts;
  }

  /**
   * Fetches canonical mailbox paths for an account directly from Mail.app.
   * Used internally by the cache; prefer getCachedMailboxNames(). Returns null
   * when Mail.app is not running — checked without launching it, so resolving
   * a mailbox name (e.g. for a scoped by-id read, #270 follow-up) never starts
   * Mail.app as a side effect.
   */
  private fetchMailboxNames(account: string): string[] | null {
    const body = `
      set mbNames to {}
      repeat with mb in ${isLocalStoreLabel(account) ? "_mbs" : "mailboxes"}
        set mbPath to ""
        ${mailboxPathFragment("mb", "mbPath")}
        set end of mbNames to mbPath
      end repeat
      return mbNames
    `;
    // #183: the local store has no `tell account` form. Routing it here is what
    // makes `resolveMailbox` — and therefore every case-insensitive / alias
    // lookup downstream — work against a local mailbox name.
    const script = isLocalStoreLabel(account)
      ? buildAppLevelScript(`${localMailboxBindingFragment()}${body}`)
      : buildAccountScopedScript(account, body);

    const result = executeAppleScript(guardMailRunning(script));
    if (result.success && result.output.startsWith(MAIL_NOT_RUNNING_MARKER)) return null;
    if (!result.success) {
      // A compile-time failure (-2741: Mail's own classes unresolved because
      // its dictionary isn't loaded) never reaches the MAIL_NOT_RUNNING_MARKER
      // return above — the running guard is part of the same compiled script
      // and never gets to execute (#270 follow-up). Without this check it
      // fell through to the `return []` below, which getCachedMailboxNames
      // then wrongly cached as "this account has no mailboxes" for the full
      // TTL instead of leaving the cache empty to retry once Mail reopens.
      if (looksLikeMailNotRunning(result.error)) return null;
      return [];
    }
    if (!result.output) {
      return [];
    }

    return result.output.split(", ").map((s) => s.trim());
  }

  // ===========================================================================
  // Mail Rules
  // ===========================================================================

  /**
   * List all mail rules.
   */
  listRules(): MailRule[] {
    const script = buildAppLevelScript(`
      set ruleList to {}
      repeat with r in rules
        set ruleName to name of r
        set ruleEnabled to enabled of r
        set end of ruleList to ruleName & "${FIELD_SEP}" & (ruleEnabled as string)
      end repeat
      set AppleScript's text item delimiters to "${RECORD_SEP}"
      return ruleList as text
    `);

    const result = executeAppleScript(script);

    if (!result.success || !result.output.trim()) {
      return [];
    }

    const items = result.output.split(RECORD_SEP);
    const rules: MailRule[] = [];

    for (const item of items) {
      const parts = item.split(FIELD_SEP);
      if (parts.length < 2) continue;
      rules.push({
        name: parts[0],
        enabled: parts[1] === "true",
      });
    }

    return rules;
  }

  /**
   * Enable or disable a mail rule.
   */
  setRuleEnabled(ruleName: string, enabled: boolean): boolean {
    const safeName = escapeForAppleScript(ruleName);

    const script = buildAppLevelScript(`
      try
        repeat with r in rules
          if name of r is "${safeName}" then
            set enabled of r to ${enabled}
${ruleFlushFragment()}
            return "ok"
          end if
        end repeat
        return "error:Rule not found"
      on error errMsg
        return "error:" & errMsg
      end try
    `);

    const result = executeAppleScript(script);

    if (!result.success || result.output.startsWith("error:")) {
      console.error(`Failed to set rule state: ${result.error || result.output}`);
      return false;
    }

    return true;
  }

  /**
   * Create a mail rule (B2). Builds conditions (from/to/cc/subject/content with
   * a match operator) and actions (mark read/flagged, delete, move to a
   * mailbox) on a real Mail.app rule. Returns an error string on failure.
   */
  createRule(opts: RuleSpec): { success: boolean; error?: string } {
    const safeName = escapeForAppleScript(opts.name);
    if (!opts.conditions?.length) {
      return { success: false, error: "A rule needs at least one condition." };
    }
    const ruleTypeMap: Record<RuleConditionField, string> = {
      from: "from header",
      to: "to header",
      cc: "cc header",
      subject: "subject header",
      content: "message content",
    };
    const qualifierMap: Record<RuleConditionOperator, string> = {
      contains: "does contain value",
      notContains: "does not contain value",
      equals: "equal to value",
      beginsWith: "begins with value",
      endsWith: "ends with value",
    };
    const conditionStmts = opts.conditions
      .map((c) => {
        const rt = ruleTypeMap[c.field];
        const q = qualifierMap[c.operator];
        return `        make new rule condition at end of rule conditions of newRule with properties {rule type:${rt}, qualifier:${q}, expression:"${escapeForAppleScript(c.value)}"}`;
      })
      .join("\n");

    const actionStmts: string[] = [];
    const a = opts.actions ?? {};
    if (a.markRead) actionStmts.push(`        set mark read of newRule to true`);
    if (a.markFlagged) actionStmts.push(`        set mark flagged of newRule to true`);
    if (a.delete) actionStmts.push(`        set delete message of newRule to true`);
    if (a.moveTo) {
      actionStmts.push(`        set should move message of newRule to true`);
      if (a.moveToAccount) {
        // Scoped to an account, so resolve and address by container-walked
        // path — the flat `mailbox "X"` form only matches a leaf name and
        // can't find a nested destination like "Archive/Inbox".
        const resolvedMbox = this.resolveMailbox(a.moveTo, a.moveToAccount);
        const safeAccount = escapeForAppleScript(a.moveToAccount);
        actionStmts.push(
          `        ${mailboxLookupFragment(`mailboxes of account "${safeAccount}"`, resolvedMbox, "_ruleDestMb")}`
        );
        actionStmts.push(
          `        if _ruleDestMb is missing value then error "Mailbox \\"${escapeForAppleScript(resolvedMbox)}\\" not found in account \\"${safeAccount}\\""`
        );
        actionStmts.push(`        set move message of newRule to _ruleDestMb`);
      } else {
        // Unscoped: Mail resolves this by leaf name across every account,
        // ambiguously if more than one matches — pre-existing behavior, not
        // part of the nested-mailbox path resolution this PR adds.
        actionStmts.push(
          `        set move message of newRule to mailbox "${escapeForAppleScript(a.moveTo)}"`
        );
      }
    }
    if (!actionStmts.length) {
      return { success: false, error: "A rule needs at least one action." };
    }

    const enabled = opts.enabled === true;
    const matchAll = opts.matchAll !== false; // default: all conditions must match

    const script = buildAppLevelScript(`
      try
        repeat with existing in rules
          if name of existing is "${safeName}" then return "error:A rule named '${safeName}' already exists."
        end repeat
        set newRule to make new rule at end of rules with properties {name:"${safeName}", enabled:${enabled}}
        set all conditions must be met of newRule to ${matchAll}
${conditionStmts}
${actionStmts.join("\n")}
        return "ok"
      on error errMsg
        return "error:" & errMsg
      end try
    `);

    const result = executeAppleScript(script);
    if (!result.success || result.output.startsWith("error:")) {
      const error = result.output?.replace(/^error:/, "") || result.error || "Unknown error";
      return { success: false, error };
    }
    return { success: true };
  }

  /**
   * Delete a mail rule by name (B2). Returns false if no such rule exists.
   */
  deleteRule(ruleName: string): boolean {
    const safeName = escapeForAppleScript(ruleName);
    // Delete via a `whose` filter rather than iterating + `delete r`: mutating
    // the rules collection mid-`repeat` invalidates the loop reference
    // ("Can't get item N of every rule").
    const script = buildAppLevelScript(`
      try
        set matches to (every rule whose name is "${safeName}")
        if (count of matches) is 0 then return "error:Rule not found"
        delete (every rule whose name is "${safeName}")
${ruleFlushFragment()}
        return "ok"
      on error errMsg
        return "error:" & errMsg
      end try
    `);
    const result = executeAppleScript(script);
    if (!result.success || result.output.startsWith("error:")) {
      console.error(`Failed to delete rule: ${result.error || result.output}`);
      return false;
    }
    return true;
  }

  // ===========================================================================
  // Contacts Integration
  // ===========================================================================

  /**
   * Search contacts by name, organization, nickname, or email address.
   *
   * Reads the macOS Contacts (AddressBook) SQLite databases directly via Full
   * Disk Access — it does NOT drive Contacts.app over AppleScript, so it raises
   * no Automation / Apple-Events permission prompt (the old path would hang on
   * that unanswerable prompt on headless/scheduled hosts). See
   * {@link searchContactsDb}.
   */
  searchContacts(query: string): Contact[] {
    return searchContactsDb(query);
  }

  // ===========================================================================
  // Email Templates
  // ===========================================================================

  // Templates persist to disk (B3 / #14) so they survive server restarts.
  private templateStore = new TemplateStore();

  /**
   * List all stored templates.
   */
  listTemplates(): EmailTemplate[] {
    return this.templateStore.list();
  }

  /**
   * Get a template by ID.
   */
  getTemplate(id: string): EmailTemplate | null {
    return this.templateStore.get(id);
  }

  /**
   * Create or update a template (persisted).
   */
  saveTemplate(
    name: string,
    subject: string,
    body: string,
    to?: string[],
    cc?: string[],
    id?: string
  ): EmailTemplate {
    return this.templateStore.save(name, subject, body, to, cc, id);
  }

  /**
   * Delete a template (persisted).
   */
  deleteTemplate(id: string): boolean {
    return this.templateStore.delete(id);
  }

  /**
   * Use a template to create a draft.
   */
  useTemplate(
    id: string,
    overrides?: { to?: string[]; cc?: string[]; subject?: string; body?: string }
  ): boolean {
    const template = this.templateStore.get(id);
    if (!template) return false;

    // Use `??` (not `||`) for subject/body so an intentional empty-string
    // override is honored rather than falling back to the template value
    // (audit finding #14).
    const to = overrides?.to ?? template.to ?? [];
    const cc = overrides?.cc ?? template.cc;
    const subject = overrides?.subject ?? template.subject;
    const body = overrides?.body ?? template.body;

    if (to.length === 0) return false;

    return this.createDraft(to, subject, body, cc).success;
  }

  // ===========================================================================
  // Diagnostics
  // ===========================================================================

  /**
   * Run health check on Mail.app connectivity.
   */
  healthCheck(): HealthCheckResult {
    const checks: HealthCheckResult["checks"] = [];

    // Check 1: Mail.app is accessible
    const mailCheck = executeAppleScript('tell application "Mail" to return "ok"');
    if (mailCheck.success && mailCheck.output === "ok") {
      checks.push({
        name: "mail_app",
        passed: true,
        message: "Mail.app is accessible",
      });
    } else {
      const errorHint = isPermissionDenied(mailCheck.error)
        ? " (check System Settings > Privacy & Security > Automation)"
        : "";
      checks.push({
        name: "mail_app",
        passed: false,
        message: `Mail.app is not accessible${errorHint}`,
      });
      return { healthy: false, checks };
    }

    // Check 2: AppleScript permissions
    const permCheck = executeAppleScript('tell application "Mail" to get name of account 1');
    if (permCheck.success) {
      checks.push({
        name: "permissions",
        passed: true,
        message: "AppleScript automation permissions granted",
      });
    } else {
      const isPermError = isPermissionDenied(permCheck.error);
      checks.push({
        name: "permissions",
        passed: !isPermError,
        message: isPermError
          ? "AppleScript permissions denied. Grant access in System Settings > Privacy & Security > Automation"
          : `Permission check returned: ${permCheck.error}`,
      });
      if (isPermError) {
        return { healthy: false, checks };
      }
    }

    // Check 3: At least one account accessible
    const accounts = this.listAccounts();
    if (accounts.length > 0) {
      const accountNames = accounts.map((a) => a.name).join(", ");
      checks.push({
        name: "accounts",
        passed: true,
        message: `Found ${accounts.length} account(s): ${accountNames}`,
      });
    } else {
      checks.push({
        name: "accounts",
        passed: false,
        message: "No Mail accounts found. Set up an account in Mail.app first.",
      });
      return { healthy: false, checks };
    }

    // Check 4: Basic operations work
    const mailboxes = this.listMailboxes(accounts[0].name);
    checks.push({
      name: "operations",
      passed: true,
      message: `Basic operations working (${mailboxes.length} mailbox(es) in ${accounts[0].name})`,
    });

    return {
      healthy: checks.every((c) => c.passed),
      checks,
    };
  }

  /**
   * Get mail statistics.
   */
  getMailStats(): MailStats {
    const accounts = this.listAccounts();
    const accountStats: AccountStats[] = [];
    let totalMessages = 0;
    let totalUnread = 0;

    for (const account of accounts) {
      const mailboxes = this.listMailboxes(account.name);
      let accountMessages = 0;
      let accountUnread = 0;

      const mailboxStats = mailboxes.map((mb) => {
        accountMessages += mb.messageCount;
        accountUnread += mb.unreadCount;
        return {
          name: mb.name,
          messageCount: mb.messageCount,
          unreadCount: mb.unreadCount,
        };
      });

      totalMessages += accountMessages;
      totalUnread += accountUnread;

      accountStats.push({
        name: account.name,
        totalMessages: accountMessages,
        unreadMessages: accountUnread,
        mailboxCount: mailboxes.length,
        mailboxes: mailboxStats,
      });
    }

    // Get recently received stats
    const recentlyReceived = this.getRecentlyReceivedStats();

    return {
      totalMessages,
      totalUnread,
      accounts: accountStats,
      recentlyReceived,
    };
  }

  /**
   * Get counts of recently received messages.
   *
   * Counts messages in each account's receiving mailbox for performance
   * (scanning all mailboxes is too slow for large accounts): the literal
   * "INBOX" for ordinary accounts, or the "All Mail" superset for Gmail-style
   * accounts whose literal "INBOX" is an empty virtual shell (BUG A2).
   *
   * @returns Counts of messages received in last 24h, 7d, and 30d
   */
  getRecentlyReceivedStats(): RecentlyReceivedStats {
    // Get message counts for different time periods
    const now = new Date();
    const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    // Thresholds are built from numeric components via buildAppleScriptDate
    // rather than `date "January 5, 2026"` string coercion. The English-month
    // literal throws "Invalid date and time (-30720)" on non-English system
    // locales; that throw was swallowed by the per-inbox `try` below, so this
    // method silently returned 0/0/0 on those Macs — the same locale regression
    // fixed for searchMessages in #15 / surfaced again in #28.

    // Scan each account's receiving mailbox for performance — scanning every
    // mailbox is too slow. For an ordinary account that's the literal "INBOX".
    // For a Gmail account (BUG A2) the literal "INBOX" can be an empty shell,
    // so count its "All Mail" special mailbox instead. Other providers also
    // expose an "All Mail" folder; check the receiving server before using it.
    //
    // A `whose date received >=` filter is O(n) over the whole mailbox with no
    // AppleScript index, so on a huge "All Mail" (tens of thousands of messages)
    // three such counts blow past any reasonable timeout. Two safeguards keep
    // this fast and non-hanging:
    //   - a per-mailbox COUNT GUARD (the same APPLE_MAIL_MAX_SEARCH_MAILBOX
    //     threshold search uses): a receiving mailbox above the threshold is
    //     skipped rather than scanned. IMAP-configured accounts already get
    //     fast, correct recent counts via IMAP SEARCH SINCE upstream, so the
    //     skip only affects an un-IMAP-configured huge Gmail account — which
    //     previously also reported 0 here, just after a 60 s hang.
    //   - a single 30-day `whose` pass whose small result set is partitioned
    //     in-AppleScript into 24 h / 7 d / 30 d buckets — one O(n) scan, not
    //     three.
    const scanThreshold = getMailboxScanThreshold();
    const gmailNameList = appleScriptLowerNameList(["all mail"]);
    const countGuard =
      scanThreshold > 0
        ? `if (count of messages of theInbox) > ${scanThreshold} then error "too-large"`
        : "";
    // One 30-day pass, then bucket the (small) result by date without rescanning.
    const bucketScan = `
            ${countGuard}
            set recent30 to (messages of theInbox whose date received >= thirtyDaysAgo)
            repeat with _m in recent30
              set _d to date received of _m
              set last30d to last30d + 1
              if _d >= sevenDaysAgo then set last7d to last7d + 1
              if _d >= oneDayAgo then set last24h to last24h + 1
            end repeat`;
    const script = buildAppLevelScript(`
      set last24h to 0
      set last7d to 0
      set last30d to 0
      ${buildAppleScriptDate("oneDayAgo", oneDayAgo)}
      ${buildAppleScriptDate("sevenDaysAgo", sevenDaysAgo)}
      ${buildAppleScriptDate("thirtyDaysAgo", thirtyDaysAgo)}

      repeat with acct in accounts
        try
          -- Only Gmail hosts may use the "All Mail" workaround. If the host
          -- cannot be read, retain the ordinary INBOX rather than guessing.
          set _gmailInbox to missing value
          set _serverHost to ""
          try
            set _serverHost to (server name of acct) as text
          end try
          set _isGmailHost to false
          ignoring case
            if _serverHost is "gmail.com" or _serverHost ends with ".gmail.com" or _serverHost is "googlemail.com" or _serverHost ends with ".googlemail.com" then set _isGmailHost to true
          end ignoring
          if _isGmailHost then
            set _wantNames to ${gmailNameList}
            repeat with mb in mailboxes of acct
              set mbName to ""
              try
                set mbName to name of mb
              end try
              ignoring case
                if _wantNames contains mbName then
                  set _gmailInbox to mb
                  exit repeat
                end if
              end ignoring
            end repeat
          end if

          if _gmailInbox is not missing value then
            try
              set theInbox to _gmailInbox
              ${bucketScan}
            end try
          else
            -- Ordinary account: try common inbox names.
            set inboxNames to {"INBOX", "Inbox", "inbox"}
            repeat with inboxName in inboxNames
              try
                set theInbox to mailbox inboxName of acct
                ${bucketScan}
                exit repeat
              end try
            end repeat
          end if
        end try
      end repeat

      return (last24h as string) & "${FIELD_SEP}" & (last7d as string) & "${FIELD_SEP}" & (last30d as string)
    `);

    const result = executeAppleScript(script, { timeoutMs: 60000 });

    if (!result.success || !result.output.trim()) {
      console.error(`Failed to get recently received stats: ${result.error}`);
      return { last24h: 0, last7d: 0, last30d: 0 };
    }

    const parts = result.output.split(FIELD_SEP);
    if (parts.length < 3) {
      return { last24h: 0, last7d: 0, last30d: 0 };
    }

    return {
      last24h: parseInt(parts[0]) || 0,
      last7d: parseInt(parts[1]) || 0,
      last30d: parseInt(parts[2]) || 0,
    };
  }

  /**
   * Get sync status for Mail.app.
   *
   * Checks for sync activity indicators like:
   * - Activity monitor status
   * - Network activity status
   * - Background refresh indicators
   *
   * @returns Sync status information
   */
  getSyncStatus(): SyncStatus {
    // Check for Mail.app background activity and sync status
    // Mail.app doesn't expose sync status directly through AppleScript,
    // so we check for recent changes and activity indicators
    const script = buildAppLevelScript(`
      set syncInfo to ""

      -- Check if Mail.app is running
      tell application "System Events"
        set mailRunning to (name of processes) contains "Mail"
      end tell

      if not mailRunning then
        return "not_running"
      end if

      -- Check for background activity by looking at message counts changing
      -- This is a proxy for sync activity since Mail doesn't expose sync status
      set accountCount to count of accounts
      set totalMailboxes to 0
      repeat with acct in accounts
        set totalMailboxes to totalMailboxes + (count of mailboxes of acct)
      end repeat

      return "running${FIELD_SEP}" & accountCount & "${FIELD_SEP}" & totalMailboxes
    `);

    // Counts mailboxes across every account; give it headroom over the 30s
    // default so a slow account doesn't silently report "not syncing" (#8).
    const result = executeAppleScript(script, { timeoutMs: 60000 });

    if (!result.success) {
      return {
        syncDetected: false,
        pendingUpload: 0,
        recentActivity: false,
        secondsSinceLastChange: -1,
        error: result.error,
      };
    }

    if (result.output === "not_running") {
      return {
        syncDetected: false,
        pendingUpload: 0,
        recentActivity: false,
        secondsSinceLastChange: -1,
        error: "Mail.app is not running",
      };
    }

    // Parse the response
    const parts = result.output.split(FIELD_SEP);
    const isRunning = parts[0] === "running";
    const accountCount = parseInt(parts[1]) || 0;

    // Mail.app is running with accounts configured - assume sync is active
    // (Mail.app syncs automatically when running)
    return {
      syncDetected: isRunning && accountCount > 0,
      pendingUpload: 0, // Not exposed by Mail.app
      recentActivity: isRunning,
      secondsSinceLastChange: 0,
    };
  }
}
