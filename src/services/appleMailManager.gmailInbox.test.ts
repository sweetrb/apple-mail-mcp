/**
 * Unit tests for Gmail INBOX handling.
 *
 *   - INBOX-scoped list-messages / search-messages on a Gmail-style account
 *     read the literal INBOX mailbox (no All Mail / Important substitution),
 *     and listed ids are recorded as living in INBOX, so a following move acts
 *     on the INBOX copy (file / archive) rather than a label alias.
 *   - A2) getRecentlyReceivedStats still scans "All Mail" for Gmail-style
 *     accounts (unchanged).
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => ({
  calls: [] as string[],
  router: {
    fn: (_script: string) => ({
      success: true,
      output: "",
      error: undefined as string | undefined,
    }),
  },
}));

vi.mock("@/utils/applescript.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/applescript.js")>();
  return {
    ...actual,
    executeAppleScript: (script: string) => {
      h.calls.push(script);
      return h.router.fn(script);
    },
  };
});

import { AppleMailManager } from "@/services/appleMailManager.js";

type ScriptResult = { success: boolean; output: string; error?: string };

const FIELD_SEP = String.fromCharCode(31); // US — must match appleMailManager
const RECORD_SEP = String.fromCharCode(30); // RS

/** The last script that contains `needle`, or undefined. */
const lastScript = (needle: string) => [...h.calls].reverse().find((s) => s.includes(needle));

/**
 * Router that reports `mailboxNames` for the mailbox-name fetch and, for a
 * search/list scan, emits `searchOutput` as the payload. Everything else
 * returns empty success.
 */
function makeRouter(opts: {
  mailboxNames: string[];
  searchOutput?: string;
  serverHost?: string;
  serverFailure?: boolean;
}): (script: string) => ScriptResult {
  return (script: string): ScriptResult => {
    // Default to a real Gmail receiving host, so a reintroduced Gmail INBOX
    // redirect (previously gated on that host) would fire and fail these tests.
    if (script.includes("return server name of account")) {
      return { success: !opts.serverFailure, output: opts.serverHost ?? "imap.gmail.com" };
    }
    // fetchMailboxNames emits canonical paths after walking each container chain.
    if (script.includes("set end of mbNames to mbPath")) {
      return { success: true, output: opts.mailboxNames.join(", ") };
    }
    // A search/list scan returns its rows (the DIAG trailer is optional here).
    if (script.includes("set outputText to")) {
      return { success: true, output: opts.searchOutput ?? "" };
    }
    return { success: true, output: "" };
  };
}

/**
 * A list scan's row for id 100 shaped like Mail.app would return it: a
 * receiving-set scan (iterating mailboxes by name) carries the mailbox it found
 * the copy in — "Important" iterates before "All Mail" — while a bound-mailbox
 * scan does not.
 */
function realisticListRouter(mailboxNames: string[]): (script: string) => ScriptResult {
  const base = ["100", "Hello", "a@b.com", "2026-7-1-9-0-0", "", "false", "false", "-1"];
  return (script: string): ScriptResult => {
    if (script.includes("return server name of account")) {
      return { success: true, output: "imap.gmail.com" };
    }
    if (script.includes("set end of mbNames to mbPath")) {
      return { success: true, output: mailboxNames.join(", ") };
    }
    if (script.includes("set outputText to")) {
      const row = script.includes("_wantNames")
        ? [...base, "Important", "false"]
        : [...base, "false"];
      return { success: true, output: row.join(FIELD_SEP) };
    }
    return { success: true, output: "" };
  };
}

const GMAIL_MAILBOXES = [
  "Important",
  "Starred",
  "All Mail",
  "Drafts",
  "Sent Mail",
  "Trash",
  "Spam",
  "INBOX",
];

const NON_GMAIL_MAILBOXES = ["INBOX", "Sent", "Drafts", "Trash", "Archive"];

// Void the unused-var lint for RECORD_SEP if a future row-set test needs it.
void RECORD_SEP;

beforeEach(() => {
  h.calls = [];
});

/*
 * The receiving-set redirect (INBOX -> All Mail + Important) assumed a Gmail
 * account's literal INBOX is an empty shell. It is not: on the reporting
 * machine (2026-11-17) Mail.app's INBOX for two Gmail accounts held 152 and 21
 * real messages. The redirect returned All Mail/Important contents instead —
 * archived and sent mail included — and recorded each id's location as
 * "All Mail"/"Important", so a later move acted on that label copy and left
 * the INBOX copy where it was. INBOX now means the literal INBOX everywhere.
 */
describe("Gmail INBOX-scoped search returns the literal INBOX", () => {
  it("binds the INBOX mailbox directly, with no All Mail / Important iteration", () => {
    h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES });
    const mgr = new AppleMailManager();

    mgr.searchMessages(undefined, "INBOX", "robert.b.sweet@gmail.com", 50);

    const scan = lastScript("set outputText to");
    expect(scan).toBeDefined();
    expect(scan).toMatch(/_mbcPath is "INBOX"/);
    expect(scan).not.toContain('"all mail"');
    expect(scan).not.toContain('"important"');
  });

  it("treats lowercase 'inbox' the same way", () => {
    h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES });
    const mgr = new AppleMailManager();

    mgr.searchMessages(undefined, "inbox", "robert.b.sweet@gmail.com", 50);

    const scan = lastScript("set outputText to");
    expect(scan).toMatch(/_mbcPath is "INBOX"/);
    expect(scan).not.toContain('"all mail"');
  });

  it("a non-INBOX scope on a Gmail account still binds that mailbox directly", () => {
    h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES });
    const mgr = new AppleMailManager();

    mgr.searchMessages(undefined, "Sent Mail", "robert.b.sweet@gmail.com", 50);

    const scan = lastScript("set outputText to");
    expect(scan).toMatch(/_mbcPath is "Sent Mail"/);
  });
});

describe("Gmail INBOX-scoped list-messages returns the literal INBOX", () => {
  it("binds the INBOX mailbox directly, with no All Mail / Important iteration", () => {
    h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES });
    const mgr = new AppleMailManager();

    mgr.listMessages("INBOX", "robert.b.sweet@gmail.com", 50);

    const scan = lastScript("set outputText to");
    expect(scan).toBeDefined();
    expect(scan).toMatch(/_mbcPath is "INBOX"/);
    expect(scan).not.toContain('"all mail"');
    expect(scan).not.toContain('"important"');
  });

  it("treats lowercase 'inbox' the same way", () => {
    h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES });
    const mgr = new AppleMailManager();

    mgr.listMessages("inbox", "robert.b.sweet@gmail.com", 50);

    const scan = lastScript("set outputText to");
    expect(scan).toMatch(/_mbcPath is "INBOX"/);
  });

  it("reports listed messages as living in INBOX", () => {
    h.router.fn = realisticListRouter(GMAIL_MAILBOXES);
    const mgr = new AppleMailManager();

    const msgs = mgr.listMessages("INBOX", "robert.b.sweet@gmail.com", 50);

    expect(msgs.map((m) => m.id)).toEqual(["100"]);
    expect(msgs[0].mailbox).toBe("INBOX");
  });
});

describe("INBOX-scoped list-messages on a NON-Gmail account is unchanged", () => {
  it("binds the single INBOX mailbox directly", () => {
    h.router.fn = makeRouter({ mailboxNames: NON_GMAIL_MAILBOXES });
    const mgr = new AppleMailManager();

    mgr.listMessages("INBOX", "rob@superiortech.io", 50);

    const scan = lastScript("set outputText to");
    expect(scan).toMatch(/_mbcPath is "INBOX"/);
  });
});

describe("Gmail: a move after an INBOX listing acts on the INBOX copy", () => {
  for (const dest of ["Receipts", "All Mail"]) {
    it(`INBOX -> ${dest}: the move's source mailbox is INBOX, not a label alias`, () => {
      h.router.fn = realisticListRouter([...GMAIL_MAILBOXES, "Receipts"]);
      const mgr = new AppleMailManager();
      mgr.listMessages("INBOX", "robert.b.sweet@gmail.com", 50);

      mgr.moveMessage("100", dest, "robert.b.sweet@gmail.com");

      const move = lastScript("move msg to destMailbox");
      expect(move).toBeDefined();
      // Source copy is located in the literal INBOX of that account.
      expect(move).toContain('if _mPath is "INBOX"');
      expect(move).not.toContain('if _mPath is "All Mail"');
      expect(move).not.toContain('if _mPath is "Important"');
      expect(move).toContain(`set destName to "${dest}"`);
    });
  }
});

/*
 * INBOX is literal on every receiving host: Gmail (both host spellings, with
 * Mail.app's real "[Gmail]/..." paths), other providers that also expose an
 * "All Mail" folder (Proton Bridge, #351), misleading host suffixes, and an
 * unreadable host.
 */
describe("INBOX is literal on every receiving host", () => {
  const inboxRow = [
    "42",
    "Received self-test",
    "test@example.com",
    "2026-10-30-1-5-48",
    "",
    "false",
    "false",
    "-1",
    "false",
  ].join(FIELD_SEP);
  const gmailPaths = ["INBOX", "[Gmail]/All Mail", "[Gmail]/Important", "[Gmail]/Sent Mail"];
  const otherPaths = ["INBOX", "All Mail", "Sent", "Drafts", "Trash"];

  it.each([
    { serverHost: "imap.gmail.com", mailboxNames: gmailPaths, label: "Gmail" },
    { serverHost: "imap.googlemail.com", mailboxNames: gmailPaths, label: "Google Mail" },
    { serverHost: "imap.gmail.com", mailboxNames: GMAIL_MAILBOXES, label: "Gmail (flat names)" },
    { serverHost: "127.0.0.1", mailboxNames: otherPaths, label: "Proton Bridge" },
    { serverHost: "imap.example.com", mailboxNames: otherPaths, label: "another IMAP provider" },
    {
      serverHost: "imap.gmail.com.example.com",
      mailboxNames: otherPaths,
      label: "a misleading host suffix",
    },
    { serverHost: "", mailboxNames: otherPaths, label: "an unavailable host" },
  ])(
    "$label: search and list read INBOX, also on a repeat call",
    ({ serverHost, mailboxNames }) => {
      h.router.fn = makeRouter({ mailboxNames, serverHost, searchOutput: inboxRow });
      const mgr = new AppleMailManager();

      for (let pass = 0; pass < 2; pass++) {
        const searched = mgr.searchMessages(undefined, "INBOX", "Account", 50);
        let scan = lastScript("set outputText to");
        expect(scan).toMatch(/if _mbcPath is "INBOX"/);
        expect(scan).not.toContain('"all mail"');
        expect(scan).not.toContain('"important"');
        expect(searched.map(({ id, mailbox }) => ({ id, mailbox }))).toEqual([
          { id: "42", mailbox: "INBOX" },
        ]);

        const listed = mgr.listMessages("INBOX", "Account", 50);
        scan = lastScript("set outputText to");
        expect(scan).toMatch(/if _mbcPath is "INBOX"/);
        expect(scan).not.toContain('"all mail"');
        expect(scan).not.toContain('"important"');
        expect(listed.map(({ id, mailbox }) => ({ id, mailbox }))).toEqual([
          { id: "42", mailbox: "INBOX" },
        ]);
      }
    }
  );

  it("keeps INBOX scope when the receiving-server query fails", () => {
    h.router.fn = makeRouter({
      mailboxNames: gmailPaths,
      serverFailure: true,
      searchOutput: inboxRow,
    });
    const mgr = new AppleMailManager();

    expect(mgr.searchMessages(undefined, "INBOX", "Account", 50)[0].mailbox).toBe("INBOX");
    expect(lastScript("set outputText to")).toMatch(/if _mbcPath is "INBOX"/);
    expect(mgr.listMessages("INBOX", "Account", 50)[0].mailbox).toBe("INBOX");
    expect(lastScript("set outputText to")).toMatch(/if _mbcPath is "INBOX"/);
  });

  it("a move after an INBOX search acts on the INBOX copy", () => {
    h.router.fn = makeRouter({ mailboxNames: [...gmailPaths, "Receipts"], searchOutput: inboxRow });
    const mgr = new AppleMailManager();
    mgr.searchMessages(undefined, "INBOX", "Account", 50);

    mgr.moveMessage("42", "Receipts", "Account");

    const move = lastScript("move msg to destMailbox");
    expect(move).toBeDefined();
    expect(move).toContain('if _mPath is "INBOX"');
    expect(move).not.toContain('if _mPath is "[Gmail]/All Mail"');
    expect(move).not.toContain('if _mPath is "[Gmail]/Important"');
  });
});

describe("A2: getRecentlyReceivedStats scans the Gmail receiving set", () => {
  it("gates the All Mail scan on the receiving host and retains the count guard", () => {
    h.router.fn = (script: string): ScriptResult => {
      if (script.includes("date received >=")) {
        // Assert the stats script iterates mailboxes and looks for "all mail".
        expect(script).toMatch(/repeat with mb in mailboxes of acct/);
        expect(script).toContain('"all mail"');
        expect(script).toContain('set _serverHost to ""');
        expect(script).toMatch(
          /try\s+set _serverHost to \(server name of acct\) as text\s+end try/
        );
        expect(script).toContain('_serverHost ends with ".gmail.com"');
        expect(script).toContain('_serverHost ends with ".googlemail.com"');
        expect(script).toMatch(/if _isGmailHost then[\s\S]*repeat with mb in mailboxes of acct/);
        // A per-mailbox count guard bounds the O(n) `whose` scan on a huge
        // "All Mail" so it can't hang (BUG A2 perf).
        expect(script).toMatch(/count of messages of theInbox\) > \d+ then error/);
        // A single 30-day pass is bucketed in-AppleScript (not three whose scans).
        expect(script).toContain("date received >= thirtyDaysAgo");
        return { success: true, output: [3, 5, 7].join(FIELD_SEP) };
      }
      return { success: true, output: "" };
    };
    const mgr = new AppleMailManager();

    const stats = mgr.getRecentlyReceivedStats();

    expect(stats).toEqual({ last24h: 3, last7d: 5, last30d: 7 });
  });

  it("still falls back to the literal INBOX for non-Gmail accounts", () => {
    h.router.fn = (script: string): ScriptResult => {
      if (script.includes("date received >=")) {
        // The fallback branch tries the common inbox names.
        expect(script).toContain('{"INBOX", "Inbox", "inbox"}');
        return { success: true, output: [1, 2, 3].join(FIELD_SEP) };
      }
      return { success: true, output: "" };
    };
    const mgr = new AppleMailManager();

    const stats = mgr.getRecentlyReceivedStats();

    expect(stats).toEqual({ last24h: 1, last7d: 2, last30d: 3 });
  });
});
