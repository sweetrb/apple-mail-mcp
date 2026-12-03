/**
 * Draft clean-up after send-email (draftId). A sent email with its draft still
 * around is harmless; a draft removed without a confirmed, complete send, or one
 * that changed meanwhile, is lost work.
 */
import { describe, it, expect, vi } from "vitest";
import { checkDraftForSend, cleanUpDraft } from "@/tools/draftCleanup.js";

const ID = "imap:abc";
const revision = { sha256: "a".repeat(64), uidValidity: "7" };
const full = {
  success: true,
  partial: false,
  accepted: ["a@example.com"],
  rejected: [],
  sentCopy: true,
};
const verified = {
  success: true,
  removed: true,
  verification: { verdict: "verified" as const, how: "gone" },
};

const fetched = (subject: string) =>
  vi.fn().mockResolvedValue({
    success: true,
    acquisition: { ...revision, bytes: Buffer.from(`Subject: ${subject}\r\n\r\nbody`) },
  });

describe("checkDraftForSend", () => {
  it("pins the revision of a draft with the same subject", async () => {
    const fetch = fetched("=?utf-8?Q?Hol=C3=A0?=");
    expect(await checkDraftForSend(ID, "Holà", fetch)).toEqual({ revision });
    expect(fetch).toHaveBeenCalledWith(ID, expect.objectContaining({ requireDraftMailbox: true }));
  });

  it("refuses a draft with another subject", async () => {
    expect(await checkDraftForSend(ID, "Hola", fetched("Otro"))).toHaveProperty("refusal");
  });

  it("refuses a draft that cannot be read, such as a stale id", async () => {
    const fetch = vi.fn().mockResolvedValue({ success: false, error: "UID 3 not found." });
    expect(await checkDraftForSend(ID, "Hola", fetch)).toEqual({
      refusal: "UID 3 not found. Nothing was sent.",
    });
  });

  it("gives a numeric id no revision, without reading anything", async () => {
    const fetch = vi.fn();
    expect(await checkDraftForSend("538965", "Hola", fetch)).toEqual({});
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("cleanUpDraft", () => {
  it("removes exactly the pinned revision after a complete send", async () => {
    const trash = vi.fn().mockResolvedValue(verified);
    expect(await cleanUpDraft(ID, revision, full, trash)).toEqual({ draftDeleted: true });
    expect(trash).toHaveBeenCalledWith(ID, revision);
  });

  it.each([
    ["no revision (numeric id)", undefined, full],
    ["a Mail.app send", revision, undefined],
    ["an unknown outcome", revision, { ...full, deliveryUnknown: true }],
    ["a partial send", revision, { ...full, partial: true, rejected: ["b@example.com"] }],
    ["unreported acceptance", revision, { success: true, sentCopy: true }],
    ["no Sent copy", revision, { ...full, sentCopy: false }],
  ])("keeps the draft on %s", async (_name, rev, smtp) => {
    const trash = vi.fn();
    const out = await cleanUpDraft(ID, rev, smtp, trash);
    expect(out.draftDeleted).toBe(false);
    expect(out.draftError).toMatch(/kept/);
    expect(trash).not.toHaveBeenCalled();
  });

  it("does not report an unverified removal as deleted", async () => {
    const trash = vi.fn().mockResolvedValue({
      success: true,
      verification: { verdict: "unverified", why: "still visible" },
    });
    expect(await cleanUpDraft(ID, revision, full, trash)).toEqual({ draftError: "still visible" });
  });

  it("reports a refused removal", async () => {
    const trash = vi.fn().mockResolvedValue({ success: false, removed: false, error: "changed" });
    expect(await cleanUpDraft(ID, revision, full, trash)).toEqual({
      draftDeleted: false,
      draftError: "changed",
    });
  });

  it("never throws after the send", async () => {
    const trash = vi.fn().mockRejectedValue(new Error("socket closed"));
    const out = await cleanUpDraft(ID, revision, full, trash);
    expect(out.draftError).toMatch(/socket closed/);
  });
});
