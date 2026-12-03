/**
 * Draft clean-up for `send-email` with `draftId`.
 *
 * The revision (UIDVALIDITY + SHA-256 of the stored MIME) is pinned before the
 * send. The removal itself is `imapTrashSavedDraft`, the helper `send-saved-draft`
 * uses: it rechecks that revision under the mailbox lock, moves the draft to
 * Trash and reads the result back. There is no other delete path: a draft that
 * cannot take this one is kept and the reason is reported.
 *
 * @module tools/draftCleanup
 */
import {
  imapGetMessageRfc822,
  imapTrashSavedDraft,
  MAX_RFC822_FILE_BYTES,
} from "@/services/imapClient.js";
import type { SmtpSendResult } from "@/services/smtpMailer.js";
import { decodeHeaderBytes, parseHeaderBlock } from "@/utils/headers.js";
import type { SavedDraftPreview } from "@/types.js";

export type DraftRevision = Pick<SavedDraftPreview, "sha256" | "uidValidity">;

export interface DraftOutcome {
  /** Omitted when a MOVE may have happened but its outcome is unverified. */
  draftDeleted?: boolean;
  draftError?: string;
}

/**
 * Before sending: an `imap:` `draftId` must name an active draft carrying the
 * subject being sent, otherwise nothing is sent. Returns the revision to remove
 * later. Any other id gets no revision, because it can never be removed safely.
 */
export async function checkDraftForSend(
  draftId: string,
  subject: string,
  fetch = imapGetMessageRfc822
): Promise<{ refusal: string } | { revision?: DraftRevision }> {
  if (!draftId.startsWith("imap:")) return {};
  const read = await fetch(draftId, { maxBytes: MAX_RFC822_FILE_BYTES, requireDraftMailbox: true });
  if (!read.success) return { refusal: `${read.error} Nothing was sent.` };
  const { bytes, sha256, uidValidity } = read.acquisition;
  if (!uidValidity || parseHeaderBlock(decodeHeaderBytes(bytes)).subject !== subject) {
    return {
      refusal: `draftId "${draftId}" is not a draft with subject "${subject}"; nothing was sent.`,
    };
  }
  return { revision: { sha256, uidValidity } };
}

/** Why the send does not justify removing the draft, or undefined when it does. */
function keepReason(
  revision: DraftRevision | undefined,
  smtp: SmtpSendResult | undefined
): string | undefined {
  if (!revision) return "only a draft with an imap: id can be removed safely";
  if (!smtp) return "a Mail.app send does not report which recipients accepted the message";
  if (smtp.deliveryUnknown) return "the SMTP outcome is unknown";
  if (smtp.partial) return "some recipients were rejected";
  if (!smtp.success || !smtp.accepted?.length || smtp.rejected?.length !== 0)
    return "acceptance by every recipient is unconfirmed";
  if (smtp.sentCopy !== true) return "no Sent copy was filed";
  return undefined;
}

/**
 * After sending. Never throws: the email may already have left, and an error here
 * would invite a retry that delivers it twice.
 *
 * @param smtp - The SMTP result; undefined for a Mail.app send.
 */
export async function cleanUpDraft(
  draftId: string,
  revision: DraftRevision | undefined,
  smtp: SmtpSendResult | undefined,
  trash = imapTrashSavedDraft
): Promise<DraftOutcome> {
  const reason = keepReason(revision, smtp);
  if (reason) return { draftDeleted: false, draftError: `The draft was kept: ${reason}.` };
  try {
    const removed = await trash(draftId, revision!);
    const verdict = removed.verification;
    if (removed.removed === true && verdict?.verdict === "verified") return { draftDeleted: true };
    const why =
      removed.error ??
      (verdict?.verdict === "unverified" ? verdict.why : "Draft removal could not be confirmed.");
    return { ...(removed.removed === false ? { draftDeleted: false } : {}), draftError: why };
  } catch (error) {
    return {
      draftError: `Draft clean-up failed after the send: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
