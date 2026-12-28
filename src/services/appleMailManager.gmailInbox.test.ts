/**
 * Unit tests for the Gmail virtual-INBOX handling (BUG A).
 *
 * INBOX means the literal INBOX on every account. On some Mail releases a Gmail
 * account's literal INBOX is an empty shell and the received mail is only in
 * "All Mail" (#77, #99), so an INBOX that holds 0 messages on a verified Gmail
 * host is read from "All Mail" instead. These tests mock executeAppleScript, feed
 * a receiving-server host, an INBOX count and a mailbox-name list, and assert:
 *   A1) search-messages and list-messages read INBOX when it holds messages, and
 *       record the listed ids as living there, so a following move acts on the
 *       INBOX copy.
 *   A2) getRecentlyReceivedStats scans "All Mail" only for Gmail hosts.
 *   A3) search-messages and list-messages fall back to "All Mail" only for an
 *       empty INBOX on a Gmail host, skip it when it is too large, and record
 *       the ids as living in "All Mail".
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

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
const GS = String.fromCharCode(29); // wraps the diagnostics separators there

/** The last script that contains `needle`, or undefined. */
const lastScript = (needle: string) => [...h.calls].reverse().find((s) => s.includes(needle));

/** Path of the one mailbox the last search/list scan was bound to. */
const scannedMailbox = () =>
  /if _mbcPath is "([^"]*)"/.exec(lastScript("set outputText to") ?? "")?.[1];

/**
 * Router that reports `mailboxNames` for the mailbox-name fetch, `inboxCount`
 * (default: an empty INBOX) for the INBOX count and, for a search/list scan,
 * emits `searchOutput` as the payload. Everything else returns empty success.
 */
function makeRouter(opts: {
  mailboxNames: string[];
  searchOutput?: string;
  serverHost?: string;
  serverFailure?: boolean;
  inboxCount?: string;
  inboxCountFailure?: boolean;
}): (script: string) => ScriptResult {
  return (script: string): ScriptResult => {
    if (script.includes("return server name of account")) {
      return { success: !opts.serverFailure, output: opts.serverHost ?? "" };
    }
    if (script.includes('return count of messages of mailbox "INBOX"')) {
      return { success: !opts.inboxCountFailure, output: opts.inboxCount ?? "0" };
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

beforeEach(() => {
  h.calls = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("receiving-server cache shares the mailbox-name lifetime", () => {
  const hostReads = () => h.calls.filter((s) => s.includes("return server name of account"));
  const mailboxReads = () => h.calls.filter((s) => s.includes("set end of mbNames to mbPath"));

  it.each(["imap.gmail.com", "127.0.0.1"])(
    "reuses the %s host across search and list without changing the routing decision",
    (serverHost) => {
      h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES, serverHost });
      const mgr = new AppleMailManager();
      mgr.searchMessages(undefined, "INBOX", "Account", 50);
      mgr.listMessages("INBOX", "Account", 50);
      expect(hostReads()).toHaveLength(1);
      expect(mailboxReads()).toHaveLength(1);
      expect(scannedMailbox()).toBe(serverHost === "imap.gmail.com" ? "All Mail" : "INBOX");
    }
  );

  it("keeps receiving hosts isolated by account", () => {
    const gmail = makeRouter({ mailboxNames: GMAIL_MAILBOXES, serverHost: "imap.gmail.com" });
    const other = makeRouter({ mailboxNames: GMAIL_MAILBOXES, serverHost: "127.0.0.1" });
    h.router.fn = (script) => (script.includes('account "Google"') ? gmail : other)(script);
    const mgr = new AppleMailManager();
    mgr.searchMessages(undefined, "INBOX", "Google", 50);
    expect(scannedMailbox()).toBe("All Mail");
    mgr.listMessages("INBOX", "Proton", 50);
    expect(scannedMailbox()).toBe("INBOX");
    mgr.listMessages("INBOX", "Google", 50);
    expect(scannedMailbox()).toBe("All Mail");
    expect(hostReads()).toHaveLength(2);
  });

  it("expires the host with mailbox names, including when it was fetched later", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES, serverHost: "imap.gmail.com" });
    const mgr = new AppleMailManager();
    mgr.listMessages("Sent Mail", "Account", 50);
    expect(hostReads()).toHaveLength(0);
    clock.mockReturnValue(50_000);
    mgr.listMessages("INBOX", "Account", 50);
    expect(hostReads()).toHaveLength(1);
    clock.mockReturnValue(61_000);
    h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES, serverHost: "127.0.0.1" });
    mgr.listMessages("INBOX", "Account", 50);
    expect(hostReads()).toHaveLength(2);
    expect(mailboxReads()).toHaveLength(2);
    expect(scannedMailbox()).toBe("INBOX");
  });

  it("discards the host when mailbox structure invalidates the cache", () => {
    h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES, serverHost: "imap.gmail.com" });
    const mgr = new AppleMailManager();
    mgr.listMessages("INBOX", "Account", 50);
    // Exercise the invalidation shared by successful create/delete/rename operations
    // without introducing a live mailbox mutation into this lookup test.
    mgr["invalidateCache"]();
    h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES, serverHost: "127.0.0.1" });
    mgr.searchMessages(undefined, "INBOX", "Account", 50);
    expect(hostReads()).toHaveLength(2);
    expect(mailboxReads()).toHaveLength(2);
    expect(scannedMailbox()).toBe("INBOX");
  });

  it.each([false, true])(
    "does not reuse stale Gmail identity or cache an unreadable host (transport failure: %s)",
    (serverFailure) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
      h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES, serverHost: "imap.gmail.com" });
      const mgr = new AppleMailManager();
      mgr.listMessages("INBOX", "Account", 50);
      clock.mockReturnValue(61_000);
      h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES, serverFailure, serverHost: " " });
      mgr.searchMessages(undefined, "INBOX", "Account", 50);
      expect(scannedMailbox()).toBe("INBOX");
      mgr.listMessages("INBOX", "Account", 50);
      expect(scannedMailbox()).toBe("INBOX");
      expect(hostReads()).toHaveLength(3);
      h.router.fn = makeRouter({ mailboxNames: GMAIL_MAILBOXES, serverHost: "imap.gmail.com" });
      mgr.listMessages("INBOX", "Account", 50);
      expect(scannedMailbox()).toBe("All Mail");
      expect(hostReads()).toHaveLength(4);
      expect(mailboxReads()).toHaveLength(2);
    }
  );
});

const GMAIL_PATHS = ["[Gmail]/Important", "[Gmail]/All Mail", "[Gmail]/Sent Mail", "INBOX", "Work"];
const OTHER_PATHS = ["INBOX", "All Mail", "Sent", "Drafts", "Trash"];

/** A row of a single-mailbox scan: it does not name its mailbox. */
const ROW = [
  "42",
  "Hello",
  "test@example.com",
  "2026-10-30-1-5-48",
  "",
  "false",
  "false",
  "-1",
  "false",
].join(FIELD_SEP);

// search-messages and list-messages must agree about what INBOX means.
const TOOLS = {
  "search-messages": (m: AppleMailManager, mailbox = "INBOX") =>
    m.searchMessagesWithDiagnostics(undefined, mailbox, "Account", 50),
  "list-messages": (m: AppleMailManager, mailbox = "INBOX") =>
    m.listMessagesWithDiagnostics(mailbox, "Account", 50),
};

const inboxCounts = () =>
  h.calls.filter((s) => s.includes('return count of messages of mailbox "INBOX"'));

describe.each(Object.entries(TOOLS))("%s scoped to INBOX", (_tool, read) => {
  const gmail = { mailboxNames: GMAIL_PATHS, serverHost: "imap.gmail.com", searchOutput: ROW };

  describe("A1: reads the literal INBOX", () => {
    it.each([
      { label: "Gmail", serverHost: "imap.gmail.com", mailboxNames: GMAIL_PATHS },
      { label: "Google Mail", serverHost: "imap.googlemail.com", mailboxNames: GMAIL_PATHS },
      { label: "Gmail (flat names)", serverHost: "imap.gmail.com", mailboxNames: GMAIL_MAILBOXES },
    ])("$label, when it holds messages, also on a repeat call", ({ serverHost, mailboxNames }) => {
      h.router.fn = makeRouter({ mailboxNames, serverHost, inboxCount: "3", searchOutput: ROW });
      const mgr = new AppleMailManager();

      for (let pass = 0; pass < 2; pass++) {
        const { messages, diagnostics } = read(mgr);
        expect(scannedMailbox()).toBe("INBOX");
        expect(messages.map(({ id, mailbox }) => ({ id, mailbox }))).toEqual([
          { id: "42", mailbox: "INBOX" },
        ]);
        expect(diagnostics.partial).toBe(false);
      }
    });

    it("treats lowercase 'inbox' the same way", () => {
      h.router.fn = makeRouter({ ...gmail, inboxCount: "3" });
      expect(read(new AppleMailManager(), "inbox").messages[0].mailbox).toBe("INBOX");
      expect(scannedMailbox()).toBe("INBOX");
    });

    it("puts no size limit on it", () => {
      h.router.fn = makeRouter({ ...gmail, inboxCount: "9000" });
      read(new AppleMailManager());
      expect(scannedMailbox()).toBe("INBOX");
      expect(lastScript("set outputText to")).not.toContain("if mbCount >");
    });

    // Every router below reports an empty INBOX, so only the host gate, the
    // missing "All Mail" or the unreadable count keeps the scan on INBOX.
    it.each([
      { label: "Proton Bridge", serverHost: "127.0.0.1" },
      { label: "another IMAP provider", serverHost: "imap.example.com" },
      { label: "a misleading host suffix", serverHost: "imap.gmail.com.example.com" },
      { label: "an unavailable host", serverHost: "" },
      { label: "a failed host query", serverHost: "imap.gmail.com", serverFailure: true },
    ])("$label with an All Mail mailbox, even when INBOX is empty", (host) => {
      h.router.fn = makeRouter({ mailboxNames: OTHER_PATHS, ...host });
      read(new AppleMailManager());
      expect(scannedMailbox()).toBe("INBOX");
      expect(inboxCounts()).toHaveLength(0);
    });

    it("a Gmail account without an All Mail mailbox, even when INBOX is empty", () => {
      h.router.fn = makeRouter({ mailboxNames: NON_GMAIL_MAILBOXES, serverHost: "imap.gmail.com" });
      read(new AppleMailManager());
      expect(scannedMailbox()).toBe("INBOX");
    });

    it.each([
      { label: "an empty answer", inboxCount: "" },
      { label: "a failed query", inboxCount: "0", inboxCountFailure: true },
    ])("does not take an unreadable count for an empty INBOX ($label)", (count) => {
      h.router.fn = makeRouter({ ...gmail, ...count });
      read(new AppleMailManager());
      expect(scannedMailbox()).toBe("INBOX");
    });

    it("leaves other mailboxes of a Gmail account alone", () => {
      h.router.fn = makeRouter(gmail);
      read(new AppleMailManager(), "[Gmail]/Sent Mail");
      expect(scannedMailbox()).toBe("[Gmail]/Sent Mail");
      expect(inboxCounts()).toHaveLength(0);
    });
  });

  describe("A3: falls back to All Mail for an empty INBOX on a Gmail host", () => {
    it.each(["imap.gmail.com", "imap.googlemail.com"])("reads All Mail on %s", (serverHost) => {
      h.router.fn = makeRouter({ ...gmail, serverHost });

      const { messages } = read(new AppleMailManager());

      expect(scannedMailbox()).toBe("[Gmail]/All Mail");
      expect(lastScript("set outputText to")).not.toMatch(/important/i);
      expect(messages.map(({ id, mailbox }) => ({ id, mailbox }))).toEqual([
        { id: "42", mailbox: "[Gmail]/All Mail" },
      ]);
    });

    it("prefers Gmail's own All Mail over a label with the same leaf name", () => {
      h.router.fn = makeRouter({ ...gmail, mailboxNames: ["Old/All Mail", ...GMAIL_PATHS] });
      read(new AppleMailManager());
      expect(scannedMailbox()).toBe("[Gmail]/All Mail");
    });

    it("returns to INBOX as soon as it holds messages", () => {
      const mgr = new AppleMailManager();
      h.router.fn = makeRouter(gmail);
      read(mgr);
      expect(scannedMailbox()).toBe("[Gmail]/All Mail");
      h.router.fn = makeRouter({ ...gmail, inboxCount: "1" });
      read(mgr);
      expect(scannedMailbox()).toBe("INBOX");
    });

    it("counts All Mail before reading any of its messages", () => {
      h.router.fn = makeRouter(gmail);
      read(new AppleMailManager());
      const script = lastScript("set outputText to")!;
      const guard = script.indexOf("if mbCount > 5000 then");
      expect(guard).toBeGreaterThan(-1);
      expect(script.indexOf("set _msgs to messages of theMailbox")).toBeGreaterThan(guard);
    });

    it("names an oversized All Mail in skippedLargeMailboxes", () => {
      h.router.fn = makeRouter({
        ...gmail,
        searchOutput:
          `${GS}DIAG${GS}timedOut=true${GS}F${GS}` +
          `skipped=[Gmail]/All Mail (44287)${GS}M${GS}${GS}F${GS}notSearched=`,
      });

      const { messages, diagnostics } = read(new AppleMailManager());

      expect(messages).toEqual([]);
      expect(diagnostics.partial).toBe(true);
      expect(diagnostics.skippedLargeMailboxes).toEqual(["Account / [Gmail]/All Mail (44287)"]);
      // The script builds that entry from the path and the count, and returns it.
      const script = lastScript("set outputText to")!;
      expect(script).toContain('set _skipped to "[Gmail]/All Mail (" & (mbCount as string) & ")');
      expect(script).toContain('skipped=" & _skipped');
    });

    it("follows APPLE_MAIL_MAX_SEARCH_MAILBOX, and 0 turns the limit off", () => {
      h.router.fn = makeRouter(gmail);
      vi.stubEnv("APPLE_MAIL_MAX_SEARCH_MAILBOX", "200");
      read(new AppleMailManager());
      expect(lastScript("set outputText to")).toContain("if mbCount > 200 then");
      vi.stubEnv("APPLE_MAIL_MAX_SEARCH_MAILBOX", "0");
      read(new AppleMailManager());
      expect(lastScript("set outputText to")).not.toContain("if mbCount >");
    });
  });

  it.each([
    { inboxCount: "3", source: "INBOX", other: "[Gmail]/All Mail" },
    { inboxCount: "0", source: "[Gmail]/All Mail", other: "INBOX" },
  ])("a move afterwards acts on the copy in $source", ({ inboxCount, source, other }) => {
    h.router.fn = makeRouter({ ...gmail, inboxCount });
    const mgr = new AppleMailManager();
    read(mgr);

    mgr.moveMessage("42", "Work", "Account");

    const move = lastScript("move msg to destMailbox");
    expect(move).toBeDefined();
    expect(move).toContain(`if _mPath is "${source}"`);
    expect(move).not.toContain(`if _mPath is "${other}"`);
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
