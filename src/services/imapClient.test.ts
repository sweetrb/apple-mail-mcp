import { describe, it, expect, afterEach, vi } from "vitest";
import {
  IMAP_ENV,
  isImapAccount,
  shouldUseImap,
  resolveImapConfig,
  resolveMailboxPath,
  imapSearchMessages,
  imapListMessages,
  imapCreateMailbox,
  imapDeleteMailbox,
  imapRenameMailbox,
  imapAppendSentCopy,
  mailAccountSentMailbox,
  extractRawMessageId,
  isGmailHost,
  encodeImapId,
  decodeImapId,
  imapFetchMessageId,
  normalizeMessageId,
  imapGetMessage,
  imapGetMessageHeaders,
  imapGetMessageSource,
  imapGetMessageRfc822,
  MAX_RFC822_INLINE_BYTES,
  MAX_RFC822_FILE_BYTES,
  HEADER_WINDOW_BYTES,
  MAX_COMPOSE_SOURCE_BYTES,
  imapMarkRead,
  imapMarkUnread,
  imapFlagMessage,
  imapUnflagMessage,
  imapMoveMessageById,
  imapDeleteMessageById,
  imapUnreadCount,
  imapListMailboxes,
  imapMailStats,
  imapListAttachments,
  imapFetchAttachment,
  bodyStructureHasAttachments,
  base64DecodedSizeFromTail,
  decodedSizeWithoutBody,
  quotedPrintableDecodedLength,
  imapBatchMarkRead,
  imapBatchMove,
  imapBatchDelete,
  imapBatchUnflag,
  imapThread,
  listImapAccountLabels,
  imapHealthCheck,
  __setPoolConnect,
  __resetPool,
  dropAllPools,
  buildImapConnectionOptions,
  type ImapClientLike,
  type ImapConfig,
} from "@/services/imapClient.js";
import { MAX_FETCH_ATTACHMENT_BYTES, MAX_IMAP_ATTACHMENT_BYTES } from "@/utils/attachmentLimits.js";
import { ImapFlow } from "imapflow";
import { createHash } from "node:crypto";

const cfg: ImapConfig = {
  host: "imap.gmail.com",
  port: 993,
  secure: true,
  user: "rob@example.com",
  pass: "secret",
  accountLabel: "rob@example.com",
};

interface Rec {
  path?: string;
  criteria?: Record<string, unknown>;
  range?: string;
}

function makeClient(uids: number[], rec: Rec): ImapClientLike {
  return {
    connect: async () => undefined,
    getMailboxLock: async (path: string) => {
      rec.path = path;
      return { release: () => undefined };
    },
    search: async (q: Record<string, unknown>) => {
      rec.criteria = q;
      return uids;
    },
    fetch: async function* (range: string) {
      rec.range = range;
      for (const u of range.split(",").map(Number)) {
        yield {
          uid: u,
          envelope: {
            subject: `Subject ${u}`,
            date: new Date("2026-06-01T00:00:00Z"),
            from: [{ name: `Person ${u}`, address: `p${u}@example.com` }],
          },
          flags: new Set<string>(u % 2 === 0 ? ["\\Seen"] : []),
        };
      }
    },
    fetchOne: async () => false,
    list: async () => [{ path: "[Gmail]/All Mail", name: "All Mail", specialUse: "\\All" }],
    // Defaults to the mock's own uid count so the #246 search-vs-STATUS guard
    // (a search total can never exceed the mailbox's own STATUS count) does
    // not trip on every existing test that doesn't care about it.
    status: async (path: string) => ({ path, messages: uids.length, unseen: 0, recent: 0 }),
    download: async () => ({
      meta: { filename: "file.bin" },
      content: (async function* () {
        yield Buffer.from("attachment-bytes");
      })(),
    }),
    mailboxCreate: async (path: string) => ({ path, created: true }),
    mailboxRename: async (path: string, newPath: string) => ({ path, newPath }),
    mailboxDelete: async (path: string) => ({ path }),
    append: async (path: string) => ({ destination: path }),
    messageFlagsAdd: async () => true,
    messageFlagsRemove: async () => true,
    messageMove: async () => ({}),
    messageDelete: async () => true,
    noop: async () => undefined,
    logout: async () => undefined,
  };
}

describe("imapFetchMessageId / normalizeMessageId (imap→numeric bridge)", () => {
  it("normalizeMessageId strips surrounding angle brackets and whitespace", () => {
    expect(normalizeMessageId("  <abc@ex.com> ")).toBe("abc@ex.com");
    expect(normalizeMessageId("abc@ex.com")).toBe("abc@ex.com");
    expect(normalizeMessageId("<<weird>>")).toBe("weird");
  });

  it("returns null for a non-imap (numeric) id without touching IMAP", async () => {
    expect(await imapFetchMessageId("12345", { config: cfg })).toBeNull();
  });

  it("fetches and normalizes the Message-ID for an imap: id", async () => {
    const id = encodeImapId("rob@example.com", "INBOX", 42);
    const client: ImapClientLike = {
      ...makeClient([], {}),
      getMailboxLock: async () => ({ release: () => undefined }),
      fetchOne: async () => ({ uid: 42, envelope: { messageId: "<HELLO@mail.example.com>" } }),
    };
    const mid = await imapFetchMessageId(id, { config: cfg, connect: async () => client });
    expect(mid).toBe("HELLO@mail.example.com");
  });

  it("returns null when the envelope carries no Message-ID", async () => {
    const id = encodeImapId("rob@example.com", "INBOX", 7);
    const client: ImapClientLike = {
      ...makeClient([], {}),
      getMailboxLock: async () => ({ release: () => undefined }),
      fetchOne: async () => ({ uid: 7, envelope: { subject: "no msgid" } }),
    };
    expect(await imapFetchMessageId(id, { config: cfg, connect: async () => client })).toBeNull();
  });

  it("returns null (not throw) when the fetch fails", async () => {
    const id = encodeImapId("rob@example.com", "INBOX", 9);
    const client: ImapClientLike = {
      ...makeClient([], {}),
      getMailboxLock: async () => ({ release: () => undefined }),
      fetchOne: async () => {
        throw new Error("connection reset");
      },
    };
    expect(await imapFetchMessageId(id, { config: cfg, connect: async () => client })).toBeNull();
  });
});

describe("isImapAccount", () => {
  it("is false when IMAP is not configured", () => {
    expect(isImapAccount("rob@example.com", {})).toBe(false);
  });
  it("is false when the call has no explicit account", () => {
    expect(isImapAccount(undefined, { [IMAP_ENV.user]: "rob@example.com" })).toBe(false);
  });
  it("matches the configured user or account label", () => {
    const env = { [IMAP_ENV.user]: "rob@example.com", [IMAP_ENV.account]: "Work" };
    expect(isImapAccount("Work", env)).toBe(true);
    expect(isImapAccount("rob@example.com", env)).toBe(true);
    expect(isImapAccount("other@example.com", env)).toBe(false);
  });
});

describe("shouldUseImap (v2.6.0 prefer-IMAP read gate)", () => {
  const env = { [IMAP_ENV.user]: "rob@example.com", [IMAP_ENV.account]: "Work" };

  it("is false when IMAP is not configured (behavior unchanged → AppleScript)", () => {
    expect(shouldUseImap(undefined, {})).toBe(false);
    expect(shouldUseImap("anything", {})).toBe(false);
  });

  it("is true with no account when IMAP IS configured (→ merge across accounts)", () => {
    expect(shouldUseImap(undefined, env)).toBe(true);
  });

  it("is true for an explicitly-named configured IMAP account (label or user)", () => {
    expect(shouldUseImap("Work", env)).toBe(true);
    expect(shouldUseImap("rob@example.com", env)).toBe(true);
  });

  it("is FALSE for an explicitly-named NON-IMAP account (→ AppleScript)", () => {
    expect(shouldUseImap("Exchange-Work", env)).toBe(false);
    expect(shouldUseImap("someone@else.com", env)).toBe(false);
  });
});

describe("resolveImapConfig", () => {
  it("throws when user is missing", () => {
    expect(() => resolveImapConfig({})).toThrow(/IMAP not configured/);
  });
  it("applies defaults and reads password from env", () => {
    const c = resolveImapConfig({
      [IMAP_ENV.user]: "rob@example.com",
      [IMAP_ENV.password]: "pw",
    });
    expect(c.host).toBe("imap.gmail.com");
    expect(c.port).toBe(993);
    expect(c.secure).toBe(true);
    expect(c.allowPlaintext).toBe(false);
    expect(c.pass).toBe("pw");
  });
  it("requires explicit opt-in before allowing plaintext IMAP", () => {
    const c = resolveImapConfig({
      [IMAP_ENV.user]: "rob@example.com",
      [IMAP_ENV.password]: "pw",
      [IMAP_ENV.port]: "143",
      [IMAP_ENV.allowPlaintext]: "1",
    });
    expect(c.secure).toBe(false);
    expect(c.allowPlaintext).toBe(true);
    // Opportunistic (undefined), not `false`: the opt-out means "reach a server
    // that cannot do TLS", not "never encrypt even when the server offers it".
    expect(buildImapConnectionOptions(c)).toMatchObject({
      secure: false,
      doSTARTTLS: undefined,
    });
  });
  it("throws an actionable error when no password is available", () => {
    expect(() => resolveImapConfig({ [IMAP_ENV.user]: "rob@example.com" })).toThrow(
      /No IMAP password/
    );
  });
});

describe("multi-account IMAP (C2)", () => {
  const multiEnv: NodeJS.ProcessEnv = {
    [IMAP_ENV.user]: "primary@gmail.com",
    [IMAP_ENV.password]: "pw1",
    [IMAP_ENV.account]: "Personal",
    [IMAP_ENV.accounts]: JSON.stringify([
      { account: "Work", user: "me@work.com", host: "imap.work.com", password: "pw2" },
    ]),
  };

  it("lists all configured account labels (legacy + JSON array)", () => {
    expect(listImapAccountLabels(multiEnv)).toEqual(["Personal", "Work"]);
  });

  it("isImapAccount matches any configured account by label or user", () => {
    expect(isImapAccount("Personal", multiEnv)).toBe(true);
    expect(isImapAccount("me@work.com", multiEnv)).toBe(true);
    expect(isImapAccount("Work", multiEnv)).toBe(true);
    expect(isImapAccount("nobody@x.com", multiEnv)).toBe(false);
  });

  it("resolveImapConfig selects by account and defaults to the first", () => {
    expect(resolveImapConfig(multiEnv).accountLabel).toBe("Personal");
    const work = resolveImapConfig(multiEnv, "Work");
    expect(work.host).toBe("imap.work.com");
    expect(work.user).toBe("me@work.com");
    expect(work.pass).toBe("pw2");
  });

  it("throws for an unknown account and lists the configured ones", () => {
    expect(() => resolveImapConfig(multiEnv, "Ghost")).toThrow(/Personal, Work/);
  });

  it("ignores malformed ACCOUNTS json and keeps the legacy account", () => {
    const env: NodeJS.ProcessEnv = {
      [IMAP_ENV.user]: "a@b.com",
      [IMAP_ENV.password]: "p",
      [IMAP_ENV.accounts]: "{not json",
    };
    expect(listImapAccountLabels(env)).toEqual(["a@b.com"]);
  });
});

describe("account identity dedupe — same (host, port, user), different label", () => {
  // Regression: the dedupe compared LABELS only, so declaring one mailbox twice
  // (legacy singular keys + an ACCOUNTS entry under a different nickname)
  // produced two specs. Every merge-across-accounts counter then visited that
  // mailbox twice and double-counted it.
  const dupEnv: NodeJS.ProcessEnv = {
    [IMAP_ENV.user]: "rob@example.com",
    [IMAP_ENV.password]: "pw",
    [IMAP_ENV.host]: "imap.gmail.com",
    [IMAP_ENV.accounts]: JSON.stringify([
      { account: "Personal Gmail", user: "rob@example.com", host: "imap.gmail.com" },
    ]),
  };

  it("keeps exactly one spec when two labels resolve to the same mailbox", () => {
    expect(listImapAccountLabels(dupEnv)).toEqual(["rob@example.com"]);
  });

  it("the collapsed nickname still ADDRESSES the mailbox (no routing regression)", () => {
    // Deduping must not make a previously-working selector unresolvable: the
    // mailbox stops being counted twice, but both names keep working.
    expect(isImapAccount("Personal Gmail", dupEnv)).toBe(true);
    expect(isImapAccount("rob@example.com", dupEnv)).toBe(true);
    expect(resolveImapConfig(dupEnv, "Personal Gmail").user).toBe("rob@example.com");
    // …and it resolves to the SAME single account, under its canonical label.
    expect(resolveImapConfig(dupEnv, "Personal Gmail").accountLabel).toBe("rob@example.com");
    expect(isImapAccount("Not A Real Nickname", dupEnv)).toBe(false);
  });

  it("drops the duplicate from a mixed list and keeps the genuinely distinct ones", () => {
    const env: NodeJS.ProcessEnv = {
      [IMAP_ENV.user]: "rob@example.com",
      [IMAP_ENV.password]: "pw",
      [IMAP_ENV.accounts]: JSON.stringify([
        { account: "Work", user: "rob@work.example", host: "imap.gmail.com" },
        { account: "iCloud", user: "rob@icloud.example", host: "imap.mail.me.com" },
        // Same mailbox as the legacy account above, under a different nickname.
        { account: "Personal Gmail", user: "rob@example.com", host: "imap.gmail.com" },
      ]),
    };
    expect(listImapAccountLabels(env)).toEqual(["rob@example.com", "Work", "iCloud"]);
  });

  it("folds host case (DNS is case-insensitive)", () => {
    const env: NodeJS.ProcessEnv = {
      [IMAP_ENV.user]: "rob@example.com",
      [IMAP_ENV.password]: "pw",
      [IMAP_ENV.host]: "imap.gmail.com",
      [IMAP_ENV.accounts]: JSON.stringify([
        { account: "Shouty", user: "rob@example.com", host: "IMAP.GMAIL.COM" },
      ]),
    };
    expect(listImapAccountLabels(env)).toEqual(["rob@example.com"]);
  });

  it("does NOT fold the user local part — a different login stays a real account", () => {
    // RFC 5321 leaves the local part case-sensitive and only the receiving
    // server may fold it; dropping an account is worse than double-counting.
    const env: NodeJS.ProcessEnv = {
      [IMAP_ENV.user]: "Rob@example.com",
      [IMAP_ENV.password]: "pw",
      [IMAP_ENV.host]: "imap.gmail.com",
      [IMAP_ENV.accounts]: JSON.stringify([
        { account: "lowercase", user: "rob@example.com", host: "imap.gmail.com" },
      ]),
    };
    expect(listImapAccountLabels(env)).toEqual(["Rob@example.com", "lowercase"]);
  });

  it("still rejects two distinct mailboxes sharing one label", () => {
    const env: NodeJS.ProcessEnv = {
      [IMAP_ENV.user]: "rob@example.com",
      [IMAP_ENV.password]: "pw",
      [IMAP_ENV.account]: "Personal",
      [IMAP_ENV.accounts]: JSON.stringify([
        { account: "Personal", user: "someone.else@example.com", host: "imap.gmail.com" },
      ]),
    };
    expect(listImapAccountLabels(env)).toEqual(["Personal"]);
  });

  it("treats a different port as a different mailbox", () => {
    const env: NodeJS.ProcessEnv = {
      [IMAP_ENV.user]: "rob@example.com",
      [IMAP_ENV.password]: "pw",
      [IMAP_ENV.host]: "imap.example.com",
      [IMAP_ENV.accounts]: JSON.stringify([
        { account: "Plain", user: "rob@example.com", host: "imap.example.com", port: 143 },
      ]),
    };
    expect(listImapAccountLabels(env)).toEqual(["rob@example.com", "Plain"]);
  });
});

describe("imapHealthCheck configured-gate (#138)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reports NOT configured only when no account is configured at all", async () => {
    vi.stubEnv(IMAP_ENV.user, "");
    vi.stubEnv(IMAP_ENV.accounts, "");
    expect(await imapHealthCheck()).toEqual({ configured: false, ok: false });
  });

  it("sees an ACCOUNTS-only config as configured and returns a real error", async () => {
    // Regression for #138: the gate used to test the legacy singular
    // APPLE_MAIL_MCP_IMAP_USER only, so an ACCOUNTS-only setup short-circuited
    // to {configured:false, ok:false} with NO error — which doctor rendered as
    // "connection failed: undefined". No password/Keychain here, so the config
    // fails to resolve and we get a real message without touching the network.
    vi.stubEnv(IMAP_ENV.user, "");
    vi.stubEnv(IMAP_ENV.accounts, JSON.stringify([{ account: "Work", user: "me@co.com" }]));
    const h = await imapHealthCheck({ account: "Work" });
    expect(h.configured).toBe(true);
    expect(h.ok).toBe(false);
    expect(h.error).toBeDefined();
    expect(h.error).toMatch(/No IMAP password for account "Work"/);
  });
});

describe("resolveMailboxPath", () => {
  const rec: Rec = {};
  // Gmail-shaped account: no real mailbox literally named "Junk"/"Drafts"/etc.,
  // so every alias falls through to SPECIAL-USE (or the static map for the two
  // that have no SPECIAL-USE equivalent).
  const GMAIL_BOXES = [
    { path: "INBOX", name: "INBOX" },
    { path: "[Gmail]/All Mail", name: "All Mail", specialUse: "\\All" },
    { path: "[Gmail]/Sent Mail", name: "Sent Mail", specialUse: "\\Sent" },
    { path: "[Gmail]/Trash", name: "Trash", specialUse: "\\Trash" },
    { path: "[Gmail]/Drafts", name: "Drafts", specialUse: "\\Drafts" },
    { path: "[Gmail]/Spam", name: "Spam", specialUse: "\\Junk" },
  ];
  const gmailClient = () => ({ ...makeClient([], rec), list: async () => GMAIL_BOXES });

  it("uses the provider-neutral INBOX fallback when no path is pinned", async () => {
    expect(await resolveMailboxPath(gmailClient(), undefined, "search")).toBe("INBOX");
    expect(await resolveMailboxPath(gmailClient(), undefined, "list")).toBe("INBOX");
  });
  it("resolves common Gmail folder names via SPECIAL-USE, and the two without an equivalent via the static map", async () => {
    expect(await resolveMailboxPath(gmailClient(), "All Mail", "search")).toBe("[Gmail]/All Mail");
    expect(await resolveMailboxPath(gmailClient(), "Sent Mail", "list")).toBe("[Gmail]/Sent Mail");
    expect(await resolveMailboxPath(gmailClient(), "INBOX", "list")).toBe("INBOX");
    expect(await resolveMailboxPath(gmailClient(), "MyCustomLabel", "list")).toBe("MyCustomLabel");
    expect(await resolveMailboxPath(gmailClient(), "Important", "list")).toBe("[Gmail]/Important");
  });

  // #207: Junk/Drafts are genuine iCloud folder names — a real mailbox match
  // must win over the Gmail-shaped alias table.
  it("a literal real mailbox wins over the alias table (#207)", async () => {
    const iCloudClient = {
      ...makeClient([], rec),
      list: async () => [
        { path: "INBOX", name: "INBOX" },
        { path: "Archive", name: "Archive" },
        { path: "Drafts", name: "Drafts" },
        { path: "Junk", name: "Junk" },
        { path: "Sent Messages", name: "Sent Messages", specialUse: "\\Sent" },
        { path: "Deleted Messages", name: "Deleted Messages", specialUse: "\\Trash" },
      ],
    };
    expect(await resolveMailboxPath(iCloudClient, "Junk", "search")).toBe("Junk");
    expect(await resolveMailboxPath(iCloudClient, "Drafts", "search")).toBe("Drafts");
    // Not a real mailbox name here, but SPECIAL-USE still finds it under its
    // real iCloud name rather than guessing the Gmail path.
    expect(await resolveMailboxPath(iCloudClient, "trash", "search")).toBe("Deleted Messages");
    expect(await resolveMailboxPath(iCloudClient, "sent", "search")).toBe("Sent Messages");
  });

  it("falls back to the static Gmail guess when LIST itself fails", async () => {
    const brokenClient = {
      ...makeClient([], rec),
      list: async (): Promise<never> => {
        throw new Error("LIST failed");
      },
    };
    expect(await resolveMailboxPath(brokenClient, "Junk", "search")).toBe("[Gmail]/Spam");
  });
});

describe("imapSearchMessages", () => {
  it("body adds a server-side IMAP BODY criterion", async () => {
    const rec: Rec = {};
    await imapSearchMessages(
      { body: "Alfred", limit: 5 },
      { config: cfg, connect: async () => makeClient([1, 2, 3], rec) }
    );
    expect(rec.criteria).toEqual({ deleted: false, body: "Alfred" });
  });

  it("body combines with query and the other filters (all ANDed)", async () => {
    const rec: Rec = {};
    await imapSearchMessages(
      { query: "accounts", body: "dividend", from: "jla", dateFrom: "2026-01-01", limit: 5 },
      { config: cfg, connect: async () => makeClient([1, 2, 3], rec) }
    );
    expect(rec.criteria).toEqual({
      deleted: false,
      or: [{ subject: "accounts" }, { from: "accounts" }],
      body: "dividend",
      from: "jla",
      since: new Date("2026-01-01"),
    });
  });

  it("server-side searches, formats UID rows, newest-first, with limit", async () => {
    const rec: Rec = {};
    const res = await imapSearchMessages(
      { query: "the", limit: 2 },
      { config: cfg, connect: async () => makeClient([1, 2, 3, 4, 5], rec) }
    );
    const out = res.text;
    expect(rec.path).toBe("[Gmail]/All Mail");
    expect(rec.criteria).toEqual({
      deleted: false,
      or: [{ subject: "the" }, { from: "the" }],
    });
    expect(rec.range).toBe("5,4"); // newest two, newest first
    expect(out).toContain("via IMAP");
    // Rows now carry composite imap: ids; decode them back to UIDs.
    const uids = [...out.matchAll(/imap:[A-Za-z0-9_-]+/g)].map((m) => decodeImapId(m[0])?.uid);
    expect(uids).toEqual([5, 4]); // newest two, newest first
    expect(uids).not.toContain(3);
    // The emitted ids encode the mailbox path so mutations can route back.
    const first = decodeImapId([...out.matchAll(/imap:[A-Za-z0-9_-]+/g)][0][0]);
    expect(first?.path).toBe("[Gmail]/All Mail");
    expect(out).toContain("5 total matched");
    expect(out).toMatch(/work with get-message/);
    // One mailbox searched, named in the header: the lines don't repeat it.
    expect(out).not.toContain(' | in "');
    // structuredContent now mirrors the AppleScript path's shape (messages + count).
    expect(res.count).toBe(2);
    expect(res.messages.map((m) => decodeImapId(m.id as string)?.uid)).toEqual([5, 4]);
    expect(res.messages[0]).toMatchObject({
      subject: "Subject 5",
      mailbox: "[Gmail]/All Mail",
      isRead: false,
    });
  });

  it("returns a clear empty message when nothing matches", async () => {
    const res = await imapSearchMessages(
      { query: "zzz" },
      { config: cfg, connect: async () => makeClient([], {}) }
    );
    expect(res.text).toMatch(/No messages found via IMAP/);
    expect(res.count).toBe(0);
    expect(res.messages).toEqual([]);
  });

  it("searches every selectable mailbox when the server has no special-use All mailbox", async () => {
    let selected = "";
    const locked: string[] = [];
    const matches: Record<string, number[]> = {
      INBOX: [1],
      Archive: [2, 3],
      Projects: [],
    };
    const dates: Record<string, string> = {
      "INBOX:1": "2026-06-03T00:00:00Z",
      "Archive:2": "2026-06-01T00:00:00Z",
      "Archive:3": "2026-06-02T00:00:00Z",
    };
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [
        { path: "INBOX", name: "INBOX" },
        { path: "Archive", name: "Archive" },
        { path: "Projects", name: "Projects" },
        { path: "Folders", name: "Folders", flags: new Set(["\\Noselect"]) },
      ],
      getMailboxLock: async (path: string) => {
        selected = path;
        locked.push(path);
        return { release: () => undefined };
      },
      search: async () => matches[selected] ?? [],
      status: async (path: string) => ({ path, messages: (matches[path] ?? []).length }),
      fetch: async function* (range: string) {
        for (const uid of range.split(",").map(Number)) {
          yield {
            uid,
            envelope: {
              subject: `${selected} ${uid}`,
              date: new Date(dates[`${selected}:${uid}`]),
              from: [{ address: "sender@example.com" }],
            },
            flags: new Set<string>(),
          };
        }
      },
    };

    const res = await imapSearchMessages(
      { query: "needle", limit: 2 },
      {
        config: { ...cfg, host: "imap.mail.me.com", accountLabel: "iCloud" },
        connect: async () => client,
      }
    );

    expect(locked).toEqual(["INBOX", "Archive", "Projects"]);
    expect(res.messages.map((m) => `${m.mailbox}:${decodeImapId(m.id as string)?.uid}`)).toEqual([
      "INBOX:1",
      "Archive:3",
    ]);
    expect(res.partial).toBe(false);
    // The ids are opaque, so each line says which of the mailboxes its hit is in.
    const lines = res.text.split("\n").filter((l) => l.startsWith("  - ID: "));
    expect(lines.map((l) => l.slice(l.lastIndexOf(" | ")))).toEqual([
      ' | in "INBOX" (iCloud)',
      ' | in "Archive" (iCloud)',
    ]);
  });

  it("reports a partial all-mailbox search instead of hiding a failed mailbox", async () => {
    let selected = "";
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [
        { path: "INBOX", name: "INBOX" },
        { path: "Archive", name: "Archive" },
      ],
      getMailboxLock: async (path: string) => {
        selected = path;
        if (path === "Archive") throw new Error("cannot select");
        return { release: () => undefined };
      },
      search: async () => (selected === "INBOX" ? [7] : []),
      status: async (path: string) => ({ path, messages: path === "INBOX" ? 1 : 0 }),
    };

    const res = await imapSearchMessages(
      { query: "needle" },
      {
        config: { ...cfg, host: "imap.mail.me.com", accountLabel: "iCloud" },
        connect: async () => client,
      }
    );

    expect(res.count).toBe(1);
    expect(res.partial).toBe(true);
    expect(res.failedMailboxes).toEqual(["Archive"]);
    // #246 follow-up (@j5pu): a bare failed-mailbox path gives no way to tell
    // WHY it failed — the underlying error must ride along, both structured
    // (keyed the same as failedMailboxes) and in the prose failure note.
    expect(res.failedMailboxReasons).toEqual({ Archive: "cannot select" });
    expect(res.text).toContain('Could not search mailbox(es): "Archive" (cannot select)');
  });
});

// #246 (@j5pu): imapflow (vendored 1.7.8) can register an untagged ESEARCH
// handler even for a plain "legacy" SEARCH (no returnOptions) — servers may
// answer with an ESEARCH whose compact "ALL" sequence-set range gets expanded
// bounded by connection.mailbox.exists, not by the range's real content.
// Reproduced directly against node_modules/imapflow/lib/commands/search.js: a
// stale/wrong exists of 100085 turned a true 14-message "SEARCH ALL" into
// exactly 100085 fabricated matches. Whatever corrupts imapflow's internal
// state, a SEARCH match count can never legitimately exceed the mailbox's own
// message count — cross-checking against STATUS (a fresh round trip,
// independent of imapflow's cached state) catches it before a fabricated
// total or a fetch of nonexistent UIDs ever reaches the caller.
describe("#246 search total is cross-checked against STATUS before being trusted", () => {
  it("rejects a search total wildly exceeding the mailbox's own STATUS count", async () => {
    const rec: Rec = {};
    const client: ImapClientLike = {
      ...makeClient([], rec),
      // Simulates the fabricated result: imapflow's ESEARCH range-expansion
      // handed back ~100085 sequential "matches" for a mailbox that STATUS
      // (and a direct IMAP check) says holds only 14 messages.
      search: async () => Array.from({ length: 100085 }, (_, i) => i + 4),
      status: async (path: string) => ({ path, messages: 14 }),
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Fails loud rather than reporting a fabricated "100085 total listed" —
    // this repo's established idiom (failedMailboxes, surfaced here as a
    // thrown error since INBOX is the only requested mailbox) for "don't
    // trust it" beats silently returning a corrupted count.
    await expect(
      imapListMessages({ mailbox: "INBOX", limit: 1 }, { config: cfg, connect: async () => client })
    ).rejects.toThrow(
      // #246 follow-up (@j5pu): the underlying reason must ride along in the
      // thrown message too — a bare "failed in every requested mailbox: INBOX"
      // left the reporter with nothing to act on when their own repro hit this
      // same all-failed path for a different underlying cause.
      /IMAP list failed in every requested mailbox.*INBOX \(.*reported 100085 matches, more than the mailbox's own 14 messages.*\)\./
    );
    expect(errSpy.mock.calls.join("\n")).toMatch(
      /reported 100085 matches, more than the mailbox's own 14 messages/
    );
    errSpy.mockRestore();
  });

  it("still trusts a search total that stays within the mailbox's real size", async () => {
    const res = await imapListMessages(
      { mailbox: "INBOX", limit: 10 },
      { config: cfg, connect: async () => makeClient([7, 8], {}) }
    );
    expect(res.count).toBe(2);
    expect(res.text).toContain("2 total listed");
  });
});

// #246 follow-up (@j5pu): after the STATUS cross-check above shipped (2.19.11),
// list-messages started failing loud on their account instead of fabricating a
// count — real progress — but the failure swallowed WHY: `failedMailboxes` was
// a bare path, so neither the reporter nor a maintainer could tell a SELECT
// failure from anything else. The underlying error must now ride along, both
// in the thrown/prose text and as a structured `failedMailboxReasons` map.
describe("#246 follow-up: surfaces the underlying reason for a mailbox failure", () => {
  it("includes the reason when every requested mailbox fails", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      getMailboxLock: async () => {
        throw new Error("Mailbox does not exist");
      },
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      imapListMessages({ mailbox: "INBOX", limit: 1 }, { config: cfg, connect: async () => client })
    ).rejects.toThrow(
      /IMAP list failed in every requested mailbox for account .*: INBOX \(Mailbox does not exist\)\./
    );
    errSpy.mockRestore();
  });

  it("redacts a per-mailbox error that looks like it might carry a credential", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      getMailboxLock: async () => {
        throw new Error("NO [AUTHENTICATIONFAILED] password=hunter2 rejected");
      },
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      imapListMessages({ mailbox: "INBOX", limit: 1 }, { config: cfg, connect: async () => client })
    ).rejects.toThrow(/detail redacted/);
    const thrown = await imapListMessages(
      { mailbox: "INBOX", limit: 1 },
      { config: cfg, connect: async () => client }
    ).catch((e: Error) => e);
    expect(String(thrown)).not.toContain("hunter2");
    errSpy.mockRestore();
  });
});

describe("imapListMessages", () => {
  it("defaults to INBOX and maps unreadOnly to an unseen search", async () => {
    const rec: Rec = {};
    const res = await imapListMessages(
      { unreadOnly: true, limit: 10 },
      { config: cfg, connect: async () => makeClient([7, 8], rec) }
    );
    const out = res.text;
    expect(rec.path).toBe("INBOX");
    expect(rec.criteria).toEqual({ deleted: false, unseen: true });
    const uids = [...out.matchAll(/imap:[A-Za-z0-9_-]+/g)].map((m) => decodeImapId(m[0])?.uid);
    expect(uids).toEqual([8, 7]); // newest-first
    expect(out).toContain("2 total listed");
    expect(out).not.toContain(' | in "'); // one mailbox, named in the header
    expect(res.count).toBe(2);
    expect(res.messages.map((m) => decodeImapId(m.id as string)?.uid)).toEqual([8, 7]);
  });
});

describe("row dates: dateSent is the header date, dateReceived is arrival (#224 follow-up)", () => {
  const HEADER_DATE = "2026-06-01T00:00:00.000Z"; // what makeClient puts in envelope.date

  it("requests INTERNALDATE in the list/search fetch", async () => {
    let opts: Record<string, unknown> | undefined;
    const base = makeClient([7], {});
    const client: ImapClientLike = {
      ...base,
      fetch: async function* (range: string, o: Record<string, unknown>) {
        opts = o;
        yield* base.fetch(range, o);
      },
    };
    await imapListMessages({ limit: 10 }, { config: cfg, connect: async () => client });
    // Without this the server never sends INTERNALDATE and dateReceived can
    // only ever be the header date — the defect this fixes.
    expect(opts?.internalDate).toBe(true);
  });

  it("emits dateSent from the Date: header and dateReceived from INTERNALDATE", async () => {
    const ARRIVED = new Date("2026-08-15T12:30:00Z"); // a migration-rewritten arrival
    const base = makeClient([7], {});
    const client: ImapClientLike = {
      ...base,
      fetch: async function* () {
        yield {
          uid: 7,
          envelope: { subject: "S", date: new Date(HEADER_DATE), from: [] },
          flags: new Set<string>(),
          internalDate: ARRIVED,
        };
      },
    };
    const res = await imapListMessages({ limit: 10 }, { config: cfg, connect: async () => client });
    const row = res.messages[0] as Record<string, unknown>;
    expect(row.dateSent).toBe(HEADER_DATE);
    expect(row.dateReceived).toBe(ARRIVED.toISOString());
    // The whole point: on a mailbox whose INTERNALDATE was rewritten these
    // disagree, and chronology needs the header date.
    expect(row.dateSent).not.toBe(row.dateReceived);
  });

  it("falls back to the header date when the server withholds INTERNALDATE", async () => {
    // makeClient yields no internalDate — the pre-2.19.x behaviour, preserved
    // so a server that does not send it degrades rather than emitting "".
    const res = await imapListMessages(
      { limit: 10 },
      { config: cfg, connect: async () => makeClient([7], {}) }
    );
    const row = res.messages[0] as Record<string, unknown>;
    expect(row.dateSent).toBe(HEADER_DATE);
    expect(row.dateReceived).toBe(HEADER_DATE);
  });

  it("emits empty strings rather than Invalid Date for an unparseable header", async () => {
    const base = makeClient([7], {});
    const client: ImapClientLike = {
      ...base,
      fetch: async function* () {
        yield {
          uid: 7,
          envelope: { subject: "S", date: "not a date" as unknown as Date, from: [] },
          flags: new Set<string>(),
        };
      },
    };
    const res = await imapListMessages({ limit: 10 }, { config: cfg, connect: async () => client });
    const row = res.messages[0] as Record<string, unknown>;
    expect(row.dateSent).toBe("");
    expect(row.dateReceived).toBe("");
  });

  // #226 follow-up: @j5pu reported search-messages throwing "Invalid time
  // value" on 2.19.1 (commit 736d571, before this describe block's fix
  // landed in #228) against a mailbox migrated from Entourage/Outlook for
  // Mac with Spanish-locale Date: headers like "jue ago 30 13:55:12 2007".
  // structuredRow at 2.19.1 called `new Date(env.date).toISOString()`
  // unguarded — exactly the shape this whole describe block now covers.
  // These two confirm search-messages (query and subject-filter, the two
  // forms the reporter hit) no longer throws for that byte-exact header on
  // current main, as a side effect of isoOrEmpty landing in #228.
  const SPANISH_DATE = "jue ago 30 13:55:12 2007";
  // #234: these rows now RECOVER the date through parseDateHeader (the server's
  // ENVELOPE parse failed, so imapflow handed back the raw string). With no
  // INTERNALDATE in the mock, dateReceived falls back to that same header date.
  const SPANISH_ISO = new Date("Thu Aug 30 13:55:12 2007").toISOString();

  function spanishDateClient(uids: number[]): ImapClientLike {
    const base = makeClient(uids, {});
    return {
      ...base,
      fetch: async function* () {
        for (const u of uids) {
          yield {
            uid: u,
            envelope: { subject: "diferencial de temperatura", date: SPANISH_DATE, from: [] },
            flags: new Set<string>(),
          };
        }
      },
    };
  }

  it("search-messages (free-text query) does not throw on a Spanish-locale Date: header", async () => {
    const res = await imapSearchMessages(
      { query: "diferencial", limit: 10 },
      { config: cfg, connect: async () => spanishDateClient([7]) }
    );
    const row = res.messages[0] as Record<string, unknown>;
    expect(row.dateSent).toBe(SPANISH_ISO);
    expect(row.dateReceived).toBe(SPANISH_ISO);
  });

  it("search-messages (subject filter) does not throw on a Spanish-locale Date: header", async () => {
    const res = await imapSearchMessages(
      { subject: "diferencial", limit: 10 },
      { config: cfg, connect: async () => spanishDateClient([7]) }
    );
    const row = res.messages[0] as Record<string, unknown>;
    expect(row.dateSent).toBe(SPANISH_ISO);
    expect(row.dateReceived).toBe(SPANISH_ISO);
  });
});

// --- Phase 2: folder operations -------------------------------------------

interface FolderRec {
  created?: string;
  deleted?: string;
  renamed?: [string, string];
}

function makeFolderClient(
  existing: { path: string; name: string }[],
  rec: FolderRec
): ImapClientLike {
  const base = makeClient([], {});
  return {
    ...base,
    list: async () => existing,
    mailboxCreate: async (path: string) => {
      rec.created = path;
      return { path, created: true };
    },
    mailboxRename: async (path: string, newPath: string) => {
      rec.renamed = [path, newPath];
      return { path, newPath };
    },
    mailboxDelete: async (path: string) => {
      rec.deleted = path;
      return { path };
    },
  };
}

describe("imapCreateMailbox", () => {
  it("creates a mailbox server-side", async () => {
    const rec: FolderRec = {};
    const r = await imapCreateMailbox("Projects", {
      config: cfg,
      connect: async () => makeFolderClient([], rec),
    });
    expect(r.success).toBe(true);
    expect(rec.created).toBe("Projects");
  });
});

describe("imapDeleteMailbox", () => {
  it("resolves the path (by leaf name) and deletes it", async () => {
    const rec: FolderRec = {};
    const r = await imapDeleteMailbox("Old Stuff", {
      config: cfg,
      connect: async () =>
        makeFolderClient([{ path: "Archive/Old Stuff", name: "Old Stuff" }], rec),
    });
    expect(r.success).toBe(true);
    expect(rec.deleted).toBe("Archive/Old Stuff");
  });

  it("returns a not-found error (and does not delete) when the mailbox is absent", async () => {
    const rec: FolderRec = {};
    const r = await imapDeleteMailbox("Nope", {
      config: cfg,
      connect: async () => makeFolderClient([{ path: "INBOX", name: "INBOX" }], rec),
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not found/i);
    expect(rec.deleted).toBeUndefined();
  });
});

// #137: the leaf-name fallback used `.find()`, so a name matching two mailboxes
// under different parents silently resolved to whichever the server listed
// first — and a *move* then reported success for the wrong destination.
describe("ambiguous mailbox resolution (#137)", () => {
  const TWO_ARCHIVES = [
    { path: "Work/Archive", name: "Archive" },
    { path: "Thornlands/Archive", name: "Archive" },
  ];

  it("an exact path match still wins over a same-named leaf", async () => {
    const rec: FolderRec = {};
    const r = await imapDeleteMailbox("Archive", {
      config: cfg,
      connect: async () =>
        makeFolderClient([{ path: "Archive", name: "Archive" }, ...TWO_ARCHIVES], rec),
    });
    expect(r.success).toBe(true);
    expect(rec.deleted).toBe("Archive");
  });

  it("a single leaf match still resolves (stored pre-full-path names keep working)", async () => {
    const rec: FolderRec = {};
    const r = await imapDeleteMailbox("Home Reno", {
      config: cfg,
      connect: async () =>
        makeFolderClient([{ path: "Thornlands/Home Reno", name: "Home Reno" }], rec),
    });
    expect(r.success).toBe(true);
    expect(rec.deleted).toBe("Thornlands/Home Reno");
  });

  it("two leaf matches error, name both candidates, and delete nothing", async () => {
    const rec: FolderRec = {};
    const r = await imapDeleteMailbox("Archive", {
      config: cfg,
      connect: async () => makeFolderClient(TWO_ARCHIVES, rec),
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/ambiguous/i);
    expect(r.error).toContain("Thornlands/Archive");
    expect(r.error).toContain("Work/Archive");
    expect(r.error).toMatch(/full path/i);
    expect(rec.deleted).toBeUndefined();
  });

  it("rename refuses an ambiguous source rather than renaming the wrong mailbox", async () => {
    const rec: FolderRec = {};
    const r = await imapRenameMailbox("Archive", "Archived", {
      config: cfg,
      connect: async () => makeFolderClient(TWO_ARCHIVES, rec),
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/ambiguous/i);
    expect(rec.renamed).toBeUndefined();
  });

  // The one that motivated the issue: a silent wrong move is worse than a refusal,
  // because the call reports success and nothing surfaces the mistake.
  it("move refuses an ambiguous destination instead of picking the first", async () => {
    const rec: MsgRec = {};
    const r = await imapMoveMessageById(MID, "Archive", {
      config: cfg,
      connect: async () => ({ ...makeMsgClient(rec), list: async () => TWO_ARCHIVES }),
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/ambiguous/i);
    expect(r.error).toContain("Thornlands/Archive");
    expect(r.error).toContain("Work/Archive");
    expect(rec.moved).toBeUndefined();
  });

  it("batch move reports the ambiguity as a failure rather than moving the batch", async () => {
    const rec: MsgRec = {};
    const r = await imapBatchMove([MID], "Archive", {
      config: cfg,
      connect: async () => ({ ...makeMsgClient(rec), list: async () => TWO_ARCHIVES }),
    });
    expect(r.success).toBe(0);
    expect(r.failed).toBe(1);
    expect(r.errors.join(" ")).toMatch(/ambiguous/i);
    expect(rec.moved).toBeUndefined();
  });

  it("an unmatched destination still falls back to the literal path (unchanged)", async () => {
    const rec: MsgRec = {};
    const r = await imapMoveMessageById(MID, "Archive", {
      config: cfg,
      connect: async () => ({ ...makeMsgClient(rec), list: async () => [] }),
    });
    expect(r.success).toBe(true);
    expect(rec.moved).toEqual([[1], "Archive"]);
  });
});

describe("imapRenameMailbox", () => {
  it("renames an existing mailbox to the new path", async () => {
    const rec: FolderRec = {};
    const r = await imapRenameMailbox("Temp", "Permanent", {
      config: cfg,
      connect: async () => makeFolderClient([{ path: "Temp", name: "Temp" }], rec),
    });
    expect(r.success).toBe(true);
    expect(rec.renamed).toEqual(["Temp", "Permanent"]);
  });

  it("fails clearly when the source mailbox doesn't exist", async () => {
    const rec: FolderRec = {};
    const r = await imapRenameMailbox("Ghost", "Real", {
      config: cfg,
      connect: async () => makeFolderClient([], rec),
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not found/i);
    expect(rec.renamed).toBeUndefined();
  });
});

describe("imapAppendSentCopy (#220 SMTP Sent-folder copy)", () => {
  it("skips silently (attempted:false) when no IMAP account matches the SMTP identity", async () => {
    const r = await imapAppendSentCopy("rob@example.com", "raw mime", { config: undefined });
    expect(r).toEqual({ attempted: false });
  });

  it("resolves the Sent mailbox via the same robust resolver and appends, flagged \\Seen", async () => {
    let appended: { path: string; content: unknown; flags?: string[] } | undefined;
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [
        { path: "INBOX", name: "INBOX" },
        { path: "Sent Messages", name: "Sent Messages", specialUse: "\\Sent" },
      ],
      append: async (path: string, content: string | Buffer, flags?: string[]) => {
        appended = { path, content, flags };
        return { destination: path };
      },
    };
    const r = await imapAppendSentCopy("rob@example.com", "raw mime source", {
      config: cfg,
      connect: async () => client,
    });
    expect(r).toEqual({ attempted: true, success: true, mailbox: "Sent Messages" });
    expect(appended).toEqual({
      path: "Sent Messages",
      content: "raw mime source",
      flags: ["\\Seen"],
    });
  });

  it.each<[string | undefined, string]>([
    ["Sent Messages", "Sent Messages"],
    ["Sent", "Sent"],
    ["INBOX/Elements enviats", "INBOX/Elements enviats"],
    // Mail cannot be asked, or names a mailbox the server does not list.
    [undefined, "Sent"],
    ["Gone", "Sent"],
  ])("with %s configured as the account's Sent in Mail, files in %s", async (name, expected) => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [
        { path: "Sent", name: "Sent", specialUse: "\\Sent" },
        { path: "Sent Messages", name: "Sent Messages" },
        { path: "INBOX/Elements enviats", name: "Elements enviats" },
      ],
      append: async (path: string) => ({ destination: path }),
    };
    const r = await imapAppendSentCopy(
      "rob@example.com",
      "raw",
      { config: cfg, connect: async () => client },
      { accountSentMailbox: () => name }
    );
    expect(r).toEqual({ attempted: true, success: true, mailbox: expected });
  });

  it("uses the only mailbox the server flags \\Sent, on one LIST, without asking Mail", async () => {
    const list = vi.fn(async () => [
      { path: "Sent", name: "Sent" },
      {
        path: "Sent Messages",
        name: "Sent Messages",
        specialUse: "\\Sent",
        flags: new Set(["\\Sent"]),
      },
    ]);
    const accountSentMailbox = vi.fn(() => "Sent");
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list,
      search: async () => [],
      append: async (path: string) => ({ destination: path }),
    };
    const r = await imapAppendSentCopy(
      "rob@example.com",
      "Message-ID: <a@b>\r\n\r\nx",
      { config: { ...cfg, host: "imap.example.com" }, connect: async () => client },
      { accountSentMailbox }
    );
    expect(r).toEqual({ attempted: true, success: true, mailbox: "Sent Messages" });
    expect(accountSentMailbox).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("asks Mail when the server flags several mailboxes \\Sent", async () => {
    const flags = new Set(["\\Sent"]);
    const client: ImapClientLike = {
      ...makeClient([], {}),
      // imapflow gives `specialUse` to one of them only.
      list: async () => [
        { path: "Sent", name: "Sent", specialUse: "\\Sent", flags },
        { path: "Sent Messages", name: "Sent Messages", flags },
      ],
      append: async (path: string) => ({ destination: path }),
    };
    const r = await imapAppendSentCopy(
      "rob@example.com",
      "raw",
      { config: cfg, connect: async () => client },
      { accountSentMailbox: () => "Sent Messages" }
    );
    expect(r).toEqual({ attempted: true, success: true, mailbox: "Sent Messages" });
  });

  it("asks Mail for the Sent mailbox once per address and host, and after a failure only a minute later", async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => "Sent Messages\n");
    expect(await mailAccountSentMailbox("once@example.com", "h", run)).toBe("Sent Messages");
    expect(await mailAccountSentMailbox("once@example.com", "h", run)).toBe("Sent Messages");
    expect(run).toHaveBeenCalledTimes(1);
    const failing = vi.fn(async () => Promise.reject(new Error("timed out")));
    expect(await mailAccountSentMailbox("slow@example.com", "h", failing)).toBeUndefined();
    expect(await mailAccountSentMailbox("slow@example.com", "h", failing)).toBeUndefined();
    expect(failing).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await mailAccountSentMailbox("slow@example.com", "h", failing);
    expect(failing).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("does not append when the server filed its copy in \\Sent and Mail names another mailbox", async () => {
    let selected = "";
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [
        { path: "[Gmail]/Sent Mail", name: "Sent Mail", specialUse: "\\Sent" },
        { path: "Sent Messages", name: "Sent Messages" },
      ],
      getMailboxLock: async (path: string) => {
        selected = path;
        return { release: () => undefined };
      },
      search: async () => (selected === "[Gmail]/Sent Mail" ? [7] : []),
    };
    const r = await imapAppendSentCopy(
      "rob@example.com",
      "Message-ID: <a@b>\r\n\r\nx",
      { config: cfg, connect: async () => client },
      { accountSentMailbox: () => "Sent Messages", gmailPollMs: 0 }
    );
    expect(r).toEqual({
      attempted: true,
      success: true,
      mailbox: "[Gmail]/Sent Mail",
      alreadyFiled: true,
    });
  });

  it("does not append when the server filed its copy in a Sent mailbox it does not flag", async () => {
    let selected = "";
    let appended = 0;
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [
        { path: "Sent", name: "Sent" },
        { path: "Sent Messages", name: "Sent Messages", specialUse: "\\Sent" },
      ],
      getMailboxLock: async (path: string) => {
        selected = path;
        return { release: () => undefined };
      },
      search: async () => (selected === "Sent" ? [7] : []),
      append: async (path: string) => {
        appended++;
        return { destination: path };
      },
    };
    const r = await imapAppendSentCopy(
      "rob@example.com",
      "Message-ID: <a@b>\r\n\r\nx",
      { config: { ...cfg, host: "imap.example.com" }, connect: async () => client },
      { accountSentMailbox: () => "Sent Messages" }
    );
    expect(r).toEqual({ attempted: true, success: true, mailbox: "Sent", alreadyFiled: true });
    expect(appended).toBe(0);
  });

  it("reports a server-rejected APPEND as a failure, not a thrown error", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Sent Messages", name: "Sent Messages", specialUse: "\\Sent" }],
      append: async () => false,
    };
    const r = await imapAppendSentCopy("rob@example.com", "raw", {
      config: cfg,
      connect: async () => client,
    });
    expect(r.attempted).toBe(true);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/rejected the APPEND/);
  });

  describe("dedupe against a server-filed copy (Gmail double Sent copy)", () => {
    const MID = "<cbb23fd3-test@example.com>";
    const rawWithId = `From: rob@example.com\r\nMessage-ID: ${MID}\r\nSubject: hi\r\n\r\nbody Message-ID: <decoy@x>\r\n`;
    const nonGmail: ImapConfig = { ...cfg, host: "imap.mail.me.com" };

    /** A fake clock that only advances when the code under test sleeps. */
    function fakeClock() {
      let t = 0;
      const sleeps: number[] = [];
      return {
        sleeps,
        now: () => t,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          t += ms;
        },
      };
    }

    function dedupeClient(foundOnSearch: (n: number) => number[] | false) {
      const calls = { searches: 0, appended: 0, criteria: [] as unknown[] };
      const client: ImapClientLike = {
        ...makeClient([], {}),
        list: async () => [{ path: "[Gmail]/Sent Mail", name: "Sent Mail", specialUse: "\\Sent" }],
        search: async (q: Record<string, unknown>) => {
          calls.criteria.push(q);
          return foundOnSearch(++calls.searches);
        },
        append: async (path: string) => {
          calls.appended++;
          return { destination: path };
        },
      };
      return { client, calls };
    }

    it("skips the APPEND when the Sent mailbox already holds the Message-ID", async () => {
      const { client, calls } = dedupeClient(() => [6645]);
      const r = await imapAppendSentCopy(
        "rob@example.com",
        rawWithId,
        { config: nonGmail, connect: async () => client },
        { sleep: async () => undefined }
      );
      expect(r).toEqual({
        attempted: true,
        success: true,
        mailbox: "[Gmail]/Sent Mail",
        alreadyFiled: true,
      });
      expect(calls.appended).toBe(0);
      expect(calls.criteria[0]).toMatchObject({ header: { "message-id": MID } });
    });

    it("appends after a single check on a non-Gmail host when absent", async () => {
      const { client, calls } = dedupeClient(() => []);
      const clock = fakeClock();
      const sleeps = clock.sleeps;
      const r = await imapAppendSentCopy(
        "rob@example.com",
        Buffer.from(rawWithId),
        { config: nonGmail, connect: async () => client },
        { sleep: clock.sleep, now: clock.now }
      );
      expect(r).toEqual({ attempted: true, success: true, mailbox: "[Gmail]/Sent Mail" });
      expect(calls.searches).toBe(1);
      expect(sleeps).toEqual([]);
      expect(calls.appended).toBe(1);
    });

    it("on a Gmail host polls until the server-filed copy appears, then skips the APPEND", async () => {
      const { client, calls } = dedupeClient((n) => (n >= 3 ? [6645] : []));
      const clock = fakeClock();
      const r = await imapAppendSentCopy(
        "rob@example.com",
        rawWithId,
        { config: cfg, connect: async () => client },
        { sleep: clock.sleep, now: clock.now, gmailPollMs: 3000, gmailPollIntervalMs: 500 }
      );
      expect(r.alreadyFiled).toBe(true);
      expect(calls.searches).toBe(3);
      expect(clock.sleeps).toEqual([500, 500]);
      expect(calls.appended).toBe(0);
    });

    it("on a Gmail host appends once the poll budget is spent without a match", async () => {
      const { client, calls } = dedupeClient(() => []);
      const clock = fakeClock();
      const r = await imapAppendSentCopy(
        "rob@example.com",
        rawWithId,
        { config: nonGmail, connect: async () => client },
        {
          smtpHost: "smtp.gmail.com",
          sleep: clock.sleep,
          now: clock.now,
          gmailPollMs: 1200,
          gmailPollIntervalMs: 500,
        }
      );
      expect(r).toEqual({ attempted: true, success: true, mailbox: "[Gmail]/Sent Mail" });
      expect(clock.sleeps).toEqual([500, 500, 200]);
      expect(calls.searches).toBe(4);
      expect(calls.appended).toBe(1);
    });

    it("appends without searching when the raw message has no Message-ID", async () => {
      const { client, calls } = dedupeClient(() => [1]);
      const r = await imapAppendSentCopy(
        "rob@example.com",
        "From: rob@example.com\r\nSubject: x\r\n\r\nMessage-ID: <in-body@x>\r\n",
        { config: cfg, connect: async () => client },
        { sleep: async () => undefined }
      );
      expect(r.alreadyFiled).toBeUndefined();
      expect(calls.searches).toBe(0);
      expect(calls.appended).toBe(1);
    });

    it("treats a failed SEARCH as absent and still appends", async () => {
      const { client, calls } = dedupeClient(() => false);
      const r = await imapAppendSentCopy(
        "rob@example.com",
        rawWithId,
        { config: nonGmail, connect: async () => client },
        { sleep: async () => undefined }
      );
      expect(r.success).toBe(true);
      expect(calls.appended).toBe(1);
    });
  });

  it("extractRawMessageId reads a folded header and ignores the body", () => {
    expect(extractRawMessageId("Subject: a\r\nMessage-ID:\r\n <x@y>\r\n\r\nbody")).toBe("<x@y>");
    expect(extractRawMessageId("Subject: a\n\nMessage-ID: <x@y>\n")).toBeNull();
  });

  it("isGmailHost recognises Gmail/Google Mail hosts only", () => {
    expect(isGmailHost("imap.gmail.com")).toBe(true);
    expect(isGmailHost("smtp.googlemail.com")).toBe(true);
    expect(isGmailHost("imap.mail.me.com")).toBe(false);
    expect(isGmailHost("gmail.com.evil.example")).toBe(false);
    expect(isGmailHost(undefined)).toBe(false);
  });

  it("reports a connection failure as a non-fatal failure result", async () => {
    const r = await imapAppendSentCopy("rob@example.com", "raw", {
      config: cfg,
      connect: async () => {
        throw new Error("ECONNRESET");
      },
    });
    expect(r).toEqual({
      attempted: true,
      success: false,
      error: expect.stringContaining("ECONNRESET"),
    });
  });
});

// --- Phase 3: composite id + message-level mutations -----------------------

describe("encodeImapId / decodeImapId (#43 Phase 3)", () => {
  it("round-trips account, path, and uid", () => {
    const id = encodeImapId("iCloud", "[Gmail]/All Mail", 12345);
    expect(id.startsWith("imap:")).toBe(true);
    expect(decodeImapId(id)).toEqual({ account: "iCloud", path: "[Gmail]/All Mail", uid: 12345 });
  });
  it("returns null for a bare numeric (AppleScript) id and garbage", () => {
    expect(decodeImapId("57820")).toBeNull();
    expect(decodeImapId("imap:not-valid-base64-json")).toBeNull();
  });
});

interface MsgRec {
  opened?: string;
  flagsAdded?: string[];
  flagsRemoved?: string[];
  moved?: [number[], string];
  deleted?: number[];
}

function makeMsgClient(rec: MsgRec, source?: string): ImapClientLike {
  const base = makeClient([], {});
  return {
    ...base,
    getMailboxLock: async (path: string) => {
      rec.opened = path;
      return { release: () => undefined };
    },
    fetchOne: async () =>
      source ? { uid: 1, envelope: { subject: "Hello" }, source: Buffer.from(source) } : false,
    messageFlagsAdd: async (_r: number[], flags: string[]) => {
      rec.flagsAdded = flags;
      return true;
    },
    messageFlagsRemove: async (_r: number[], flags: string[]) => {
      rec.flagsRemoved = flags;
      return true;
    },
    messageMove: async (r: number[], dest: string) => {
      rec.moved = [r, dest];
      return {};
    },
    messageDelete: async (r: number[]) => {
      rec.deleted = r;
      return true;
    },
  };
}

const MID = encodeImapId("iCloud", "INBOX", 1);

describe("IMAP message mutations (#43 Phase 3)", () => {
  it("mark read / unread set and clear \\Seen on the right mailbox+uid", async () => {
    const rec: MsgRec = {};
    await imapMarkRead(MID, { config: cfg, connect: async () => makeMsgClient(rec) });
    expect(rec.opened).toBe("INBOX");
    expect(rec.flagsAdded).toEqual(["\\Seen"]);
    const rec2: MsgRec = {};
    await imapMarkUnread(MID, { config: cfg, connect: async () => makeMsgClient(rec2) });
    expect(rec2.flagsRemoved).toEqual(["\\Seen"]);
  });

  it("flag / unflag toggle \\Flagged", async () => {
    const recF: MsgRec = {};
    // colorIndex omitted -> plain flag, no color keywords touched
    await imapFlagMessage(MID, undefined, {
      config: cfg,
      connect: async () => makeMsgClient(recF),
    });
    expect(recF.flagsAdded).toEqual(["\\Flagged"]);
    const recU: MsgRec = {};
    await imapUnflagMessage(MID, { config: cfg, connect: async () => makeMsgClient(recU) });
    // Unflag clears the color bits too, or Mail.app keeps rendering the color.
    expect(recU.flagsRemoved).toEqual([
      "\\Flagged",
      "$MailFlagBit0",
      "$MailFlagBit1",
      "$MailFlagBit2",
    ]);
  });

  it("flagging with a color sets \\Flagged plus that color's bits", async () => {
    const rec: MsgRec = {};
    // 5 = purple = bit0 + bit2
    await imapFlagMessage(MID, 5, { config: cfg, connect: async () => makeMsgClient(rec) });
    expect(rec.flagsAdded).toEqual(["\\Flagged", "$MailFlagBit0", "$MailFlagBit2"]);
    // bit1 must be cleared, so re-flagging in a new color replaces rather than OR-ing
    expect(rec.flagsRemoved).toEqual(["$MailFlagBit1"]);
  });

  it("move routes the uid to the resolved destination", async () => {
    const rec: MsgRec = {};
    const r = await imapMoveMessageById(MID, "Archive", {
      config: cfg,
      connect: async () => makeMsgClient(rec),
    });
    expect(r.success).toBe(true);
    expect(rec.moved).toEqual([[1], "Archive"]);
  });

  it("delete moves the uid to Trash (recoverable) rather than expunging", async () => {
    // Gmail expunge on [Gmail]/All Mail is a no-op, so delete must MOVE to Trash.
    const rec: MsgRec = {};
    const client: ImapClientLike = {
      ...makeMsgClient(rec),
      list: async () => [
        { path: "INBOX", name: "INBOX" },
        { path: "[Gmail]/Trash", name: "Trash" },
      ],
    };
    const r = await imapDeleteMessageById(MID, { config: cfg, connect: async () => client });
    expect(r.success).toBe(true);
    expect(rec.moved).toEqual([[1], "[Gmail]/Trash"]);
    expect(rec.deleted).toBeUndefined();
  });

  // #181 fallout: returning the [Gmail]/Trash default for an account that has no
  // Trash at all is what made delete a silent no-op on non-Gmail servers — the
  // MOVE drew NO [TRYCREATE] and the discarded result was reported as success.
  it("delete creates a Trash mailbox when the account genuinely has none", async () => {
    const rec: MsgRec = {};
    const created: string[] = [];
    const client: ImapClientLike = {
      ...makeMsgClient(rec),
      list: async () => [{ path: "INBOX", name: "INBOX" }],
      mailboxCreate: async (path: string) => {
        created.push(path);
        return { path, created: true };
      },
    };
    const r = await imapDeleteMessageById(MID, { config: cfg, connect: async () => client });
    expect(r.success).toBe(true);
    expect(created).toEqual(["Trash"]);
    expect(rec.moved).toEqual([[1], "Trash"]);
    // never the Gmail default, which does not exist on such a server
    expect(rec.moved?.[1]).not.toBe("[Gmail]/Trash");
  });

  it("delete falls back to the Gmail default only when LIST itself fails", async () => {
    const rec: MsgRec = {};
    const created: string[] = [];
    const client: ImapClientLike = {
      ...makeMsgClient(rec),
      list: async () => {
        throw new Error("LIST unavailable");
      },
      mailboxCreate: async (path: string) => {
        created.push(path);
        return { path, created: true };
      },
    };
    const r = await imapDeleteMessageById(MID, { config: cfg, connect: async () => client });
    expect(r.success).toBe(true);
    expect(rec.moved).toEqual([[1], "[Gmail]/Trash"]);
    // must not invent a mailbox on a server we could not enumerate
    expect(created).toEqual([]);
  });

  it("delete resolves the server's \\Trash special-use mailbox", async () => {
    const rec: MsgRec = {};
    const client: ImapClientLike = {
      ...makeMsgClient(rec),
      list: async () => [
        { path: "INBOX", name: "INBOX" },
        { path: "Deleted Messages", name: "Deleted Messages", specialUse: "\\Trash" },
      ],
    };
    const r = await imapDeleteMessageById(MID, { config: cfg, connect: async () => client });
    expect(r.success).toBe(true);
    expect(rec.moved).toEqual([[1], "Deleted Messages"]);
  });

  it("delete from within Trash permanently expunges (empty-from-Trash)", async () => {
    const rec: MsgRec = {};
    const trashId = encodeImapId("iCloud", "[Gmail]/Trash", 1);
    const client: ImapClientLike = {
      ...makeMsgClient(rec),
      list: async () => [
        { path: "INBOX", name: "INBOX" },
        { path: "[Gmail]/Trash", name: "Trash" },
      ],
    };
    const r = await imapDeleteMessageById(trashId, { config: cfg, connect: async () => client });
    expect(r.success).toBe(true);
    expect(rec.deleted).toEqual([1]);
    expect(rec.moved).toBeUndefined();
  });

  it("get-message returns subject + decoded body", async () => {
    const src = "Content-Type: text/plain\r\n\r\nHello body line";
    const r = await imapGetMessage(MID, false, {
      config: cfg,
      connect: async () => makeMsgClient({}, src),
    });
    expect(r.success).toBe(true);
    expect(r.info).toContain("Subject: Hello");
    expect(r.info).toContain("Hello body line");
  });

  it("rejects an account override that disagrees with the composite message id", async () => {
    await expect(
      imapGetMessage(MID, false, {
        account: "Work",
        config: cfg,
        connect: async () => makeMsgClient({}),
      })
    ).rejects.toThrow(/belongs to account "iCloud", not "Work"/);
  });

  it("accepts the login-address selector for a label-encoded message id", async () => {
    const aliasCfg = {
      ...cfg,
      user: "person@example.com",
      accountLabel: "Personal",
    };
    const id = encodeImapId("Personal", "INBOX", 1);
    const result = await imapGetMessage(id, false, {
      account: "person@example.com",
      config: aliasCfg,
      connect: async () => makeMsgClient({}, "Content-Type: text/plain\r\n\r\nAlias body"),
    });

    expect(result.success).toBe(true);
    expect(result.info).toContain("Alias body");
  });

  it("rejects a non-IMAP id", async () => {
    const r = await imapDeleteMessageById("57820");
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Not an IMAP message id/);
  });
});

describe("true threading via References (I5)", () => {
  const MID = encodeImapId("acct", "INBOX", 10);
  function threadClient(): ImapClientLike {
    return {
      ...makeClient([], {}),
      fetchOne: async () => ({
        uid: 10,
        envelope: { subject: "Re: Plan", messageId: "<b@x>", inReplyTo: "<a@x>" },
        headers: Buffer.from("References: <a@x>\r\nIn-Reply-To: <a@x>\r\n"),
      }),
      search: async (q: Record<string, unknown>) => {
        const h = (q.header as Record<string, string>) || {};
        if (h.references === "<b@x>" || h["in-reply-to"] === "<b@x>") return [11];
        if (h["message-id"] === "<a@x>") return [9];
        return [];
      },
      fetch: async function* (range: string) {
        for (const u of range.split(",").map(Number)) {
          yield {
            uid: u,
            envelope: {
              subject: u === 9 ? "Plan" : "Re: Plan",
              date: new Date(2026, 0, u),
              from: [{ address: `p${u}@x` }],
            },
            flags: new Set<string>(),
          };
        }
      },
    };
  }

  it("assembles ancestors + descendants oldest-first", async () => {
    const t = await imapThread(MID, { config: cfg, connect: async () => threadClient() }, 50);
    expect(t).not.toBeNull();
    expect(t?.count).toBe(3); // seed 10 + descendant 11 + ancestor 9
    expect(t?.structured.messages.map((m) => m.subject)).toEqual(["Plan", "Re: Plan", "Re: Plan"]);
    expect(t?.text).toMatch(/References-linked/);
    // Each row says where it is, like every other path's rows. One mailbox is
    // read, so the text lines don't repeat it.
    expect(t?.structured.messages.map((m) => [m.mailbox, m.account])).toEqual([
      ["INBOX", "acct"],
      ["INBOX", "acct"],
      ["INBOX", "acct"],
    ]);
    expect(t?.text).not.toContain(' | in "');
  });

  it("returns null when only the seed is found (caller falls back to subject)", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      fetchOne: async () => ({
        uid: 10,
        envelope: { subject: "x", messageId: "<b@x>" },
        headers: Buffer.from(""),
      }),
      search: async () => [],
    };
    expect(await imapThread(MID, { config: cfg, connect: async () => client }, 50)).toBeNull();
  });

  it("returns null for a non-IMAP id", async () => {
    expect(await imapThread("12345")).toBeNull();
  });

  // #226 follow-up: the thread's per-message `date` field called
  // `new Date(m.envelope.date).toISOString()` unguarded — unlike
  // structuredRow (search/list-messages), which was fixed in #228, this call
  // was never touched and still threw `RangeError: Invalid time value` for
  // any thread member carrying a truthy-but-unparseable envelope date, e.g.
  // the reporter's Spanish-locale "jue ago 30 13:55:12 2007". Byte-exact
  // repro from #229/#231.
  it("recovers (never throws on) a locale Date: header in a thread member (#234)", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      fetchOne: async () => ({
        uid: 10,
        envelope: { subject: "Re: Plan", messageId: "<b@x>", inReplyTo: "<a@x>" },
        headers: Buffer.from("References: <a@x>\r\nIn-Reply-To: <a@x>\r\n"),
      }),
      search: async (q: Record<string, unknown>) => {
        const h = (q.header as Record<string, string>) || {};
        if (h["message-id"] === "<a@x>") return [9];
        return [];
      },
      fetch: async function* (range: string) {
        for (const u of range.split(",").map(Number)) {
          yield {
            uid: u,
            envelope: {
              subject: u === 9 ? "Plan" : "Re: Plan",
              date: u === 9 ? "jue ago 30 13:55:12 2007" : new Date(2026, 0, u),
              from: [{ address: `p${u}@x` }],
            },
            flags: new Set<string>(),
          };
        }
      },
    };
    const t = await imapThread(MID, { config: cfg, connect: async () => client }, 50);
    expect(t).not.toBeNull();
    const ancestor = t?.structured.messages.find((m) => m.subject === "Plan");
    expect(ancestor?.date).toBe(new Date("Thu Aug 30 13:55:12 2007").toISOString());
  });
});

describe("batch ops via UID STORE/MOVE (I2)", () => {
  it("groups ids by mailbox and applies flags as one UID set per mailbox", async () => {
    const calls: { path: string; uids: number[]; flags: string[] }[] = [];
    let opens = 0;
    let lastPath = "";
    const client: ImapClientLike = {
      ...makeClient([], {}),
      getMailboxLock: async (path: string) => {
        opens++;
        lastPath = path;
        return { release: () => undefined };
      },
      messageFlagsAdd: async (uids: number[], flags: string[]) => {
        calls.push({ path: lastPath, uids, flags });
        return true;
      },
    };
    const ids = [
      encodeImapId("acct", "INBOX", 1),
      encodeImapId("acct", "INBOX", 2),
      encodeImapId("acct", "Archive", 9),
    ];
    const r = await imapBatchMarkRead(ids, { config: cfg, connect: async () => client });
    expect(r.success).toBe(3);
    expect(r.failed).toBe(0);
    expect(opens).toBe(2); // one lock per distinct mailbox
    expect(calls).toEqual([
      { path: "INBOX", uids: [1, 2], flags: ["\\Seen"] },
      { path: "Archive", uids: [9], flags: ["\\Seen"] },
    ]);
  });

  it("counts non-IMAP ids as failures", async () => {
    const r = await imapBatchMarkRead(["12345"], {
      config: cfg,
      connect: async () => makeClient([], {}),
    });
    expect(r.success).toBe(0);
    expect(r.failed).toBe(1);
    expect(r.errors[0]).toMatch(/Not an IMAP id/);
  });

  it("fails a group whose composite ids disagree with the requested account", async () => {
    const connect = vi.fn(async () => makeClient([], {}));
    const r = await imapBatchMarkRead([encodeImapId("Personal", "INBOX", 1)], {
      account: "Work",
      config: cfg,
      connect,
    });

    expect(r.success).toBe(0);
    expect(r.failed).toBe(1);
    expect(r.errors[0]).toMatch(/belongs to account "Personal", not "Work"/);
    expect(connect).not.toHaveBeenCalled();
  });

  it("batch-moves a label-encoded id when the account selector is its login address", async () => {
    const aliasCfg = {
      ...cfg,
      user: "person@example.com",
      accountLabel: "Personal",
    };
    const rec: MsgRec = {};
    const client: ImapClientLike = {
      ...makeMsgClient(rec),
      list: async () => [{ path: "Archive", name: "Archive" }],
    };

    const result = await imapBatchMove([encodeImapId("Personal", "INBOX", 1)], "Archive", {
      account: "person@example.com",
      config: aliasCfg,
      connect: async () => client,
    });

    expect(result).toMatchObject({ success: 1, failed: 0, errors: [] });
    expect(rec.moved).toEqual([[1], "Archive"]);
  });

  it("moves a UID set to a resolved destination mailbox", async () => {
    let moved: { uids: number[]; dest: string } | null = null;
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Archive", name: "Archive" }],
      messageMove: async (uids: number[], dest: string) => {
        moved = { uids, dest };
        return {};
      },
    };
    const ids = [encodeImapId("acct", "INBOX", 5), encodeImapId("acct", "INBOX", 6)];
    const r = await imapBatchMove(ids, "Archive", { config: cfg, connect: async () => client });
    expect(r.success).toBe(2);
    expect(moved).toEqual({ uids: [5, 6], dest: "Archive" });
  });
});

describe("attachments via BODYSTRUCTURE (I1)", () => {
  const MID = encodeImapId("acct", "INBOX", 9);
  function attClient(): ImapClientLike {
    return {
      ...makeClient([], {}),
      fetchOne: async () => ({
        uid: 9,
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            { part: "1", type: "text/plain", size: 100 }, // body, not an attachment
            {
              part: "2",
              type: "application/pdf",
              disposition: "attachment",
              dispositionParameters: { filename: "report.pdf" },
              size: 2048,
            },
            { part: "3", type: "image/png", parameters: { name: "logo.png" }, size: 512 },
          ],
        },
      }),
      download: async (_range: string, part: string) => ({
        meta: {},
        content: (async function* () {
          yield Buffer.from(`bytes-of-${part}`);
        })(),
      }),
    };
  }

  it("lists only attachment parts from BODYSTRUCTURE", async () => {
    const r = await imapListAttachments(MID, { config: cfg, connect: async () => attClient() });
    expect(r.success).toBe(true);
    expect(r.attachments?.map((a) => a.name)).toEqual(["report.pdf", "logo.png"]);
    expect(r.attachments?.[0]).toMatchObject({ mimeType: "application/pdf", size: 2048 });
  });

  // Apple Mail sends genuine file attachments as `Content-Disposition: inline`
  // — it inlines them into the message flow rather than appending them. The
  // structure below is copied from a real message (an invoice PDF this server's
  // own author sent from Mail.app): inline, named, and with NO Content-ID.
  //
  // Excluding every inline part made all of them invisible AND unfetchable over
  // IMAP, because fetch-attachment resolves by name against this same list.
  function appleMailClient(): ImapClientLike {
    return {
      ...makeClient([], {}),
      fetchOne: async () => ({
        uid: 9,
        bodyStructure: {
          type: "multipart/alternative",
          childNodes: [
            { part: "1", type: "text/plain", size: 353 },
            {
              part: "2",
              type: "multipart/mixed",
              childNodes: [
                { part: "2.1", type: "text/html", size: 443 },
                {
                  part: "2.2",
                  type: "application/pdf",
                  parameters: { name: "SEI Invoice.pdf" },
                  disposition: "inline",
                  dispositionParameters: { filename: "SEI Invoice.pdf" },
                  size: 66714,
                },
                { part: "2.3", type: "text/html", size: 3715 },
              ],
            },
          ],
        },
      }),
      download: async (_range: string, part: string) => ({
        meta: {},
        content: (async function* () {
          yield Buffer.from(`bytes-of-${part}`);
        })(),
      }),
    };
  }

  it("lists an inline-disposition file attachment (Apple Mail's shape)", async () => {
    const r = await imapListAttachments(MID, {
      config: cfg,
      connect: async () => appleMailClient(),
    });
    expect(r.success).toBe(true);
    expect(r.attachments?.map((a) => a.name)).toEqual(["SEI Invoice.pdf"]);
    expect(r.attachments?.[0]).toMatchObject({ mimeType: "application/pdf", size: 66714 });
  });

  it("can fetch that inline attachment by name", async () => {
    // Listing it is only half the fix: fetch/save resolve by name against the
    // same walk, so an unlisted part is also an unfetchable one.
    const r = await imapFetchAttachment(MID, "SEI Invoice.pdf", {
      config: cfg,
      connect: async () => appleMailClient(),
    });
    expect(r.success).toBe(true);
    expect(r.mimeType).toBe("application/pdf");
  });

  it("still excludes an embedded image referenced by Content-ID", async () => {
    // The other half: a signature logo is inline, named AND carries a
    // Content-ID because the HTML references it as cid:. That one is genuinely
    // not an attachment, and widening the rule must not start listing it.
    const client: ImapClientLike = {
      ...makeClient([], {}),
      fetchOne: async () => ({
        uid: 9,
        bodyStructure: {
          type: "multipart/related",
          childNodes: [
            { part: "1", type: "text/html", size: 900 },
            {
              part: "2",
              type: "image/png",
              id: "<image001.png@01DC.4F2>",
              parameters: { name: "image001.png" },
              disposition: "inline",
              dispositionParameters: { filename: "image001.png" },
              size: 4096,
            },
          ],
        },
      }),
    };
    const r = await imapListAttachments(MID, { config: cfg, connect: async () => client });
    expect(r.success).toBe(true);
    expect(r.attachments).toEqual([]);
  });

  it("reports hasAttachments from BODYSTRUCTURE rather than assuming false", async () => {
    // Hardcoded `false` from 2.2.0: indistinguishable from "no attachments", so
    // every IMAP-sourced message claimed to have none and a caller deciding
    // whether to call list-attachments would always skip.
    const withAtt = bodyStructureHasAttachments({
      type: "multipart/mixed",
      childNodes: [
        { part: "1", type: "text/plain", size: 10 },
        {
          part: "2",
          type: "application/pdf",
          disposition: "inline",
          dispositionParameters: { filename: "Invoice.pdf" },
          size: 99,
        },
      ],
    });
    expect(withAtt).toBe(true);

    const bodyOnly = bodyStructureHasAttachments({
      type: "multipart/alternative",
      childNodes: [
        { part: "1", type: "text/plain", size: 10 },
        { part: "2", type: "text/html", size: 20 },
      ],
    });
    expect(bodyOnly).toBe(false);

    // Absent BODYSTRUCTURE must not claim attachments exist.
    expect(bodyStructureHasAttachments(undefined)).toBe(false);
  });

  it("lists an explicit attachment even when it carries a Content-ID", async () => {
    // Observed in real mail: disposition "attachment" WITH a Content-ID. The
    // explicit disposition has to win, or Content-ID becomes an over-broad veto.
    const client: ImapClientLike = {
      ...makeClient([], {}),
      fetchOne: async () => ({
        uid: 9,
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            { part: "1", type: "text/plain", size: 10 },
            {
              part: "2",
              type: "application/pdf",
              id: "<newsletter@example>",
              disposition: "attachment",
              dispositionParameters: { filename: "Newsletter.pdf" },
              size: 1234,
            },
          ],
        },
      }),
    };
    const r = await imapListAttachments(MID, { config: cfg, connect: async () => client });
    expect(r.attachments?.map((a) => a.name)).toEqual(["Newsletter.pdf"]);
  });

  it("fetches an attachment's bytes by filename", async () => {
    const r = await imapFetchAttachment(MID, "report.pdf", {
      config: cfg,
      connect: async () => attClient(),
    });
    expect(r.success).toBe(true);
    expect(Buffer.from(r.base64 as string, "base64").toString()).toBe("bytes-of-2");
    expect(r.mimeType).toBe("application/pdf");
  });

  it("rejects a BODYSTRUCTURE attachment above the fetch limit before downloading", async () => {
    let downloaded = false;
    const base = attClient();
    const client: ImapClientLike = {
      ...base,
      fetchOne: async () => ({
        uid: 9,
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            {
              part: "2",
              type: "application/pdf",
              disposition: "attachment",
              dispositionParameters: { filename: "report.pdf" },
              size: MAX_IMAP_ATTACHMENT_BYTES + 1,
            },
          ],
        },
      }),
      download: async () => {
        downloaded = true;
        return { content: (async function* () {})() };
      },
    };

    const r = await imapFetchAttachment(MID, "report.pdf", {
      config: cfg,
      connect: async () => client,
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/25 MiB/i);
    expect(downloaded).toBe(false);
  });

  it("stops a streamed attachment when it crosses the fetch limit", async () => {
    const base = attClient();
    const client: ImapClientLike = {
      ...base,
      download: async () => ({
        content: (async function* () {
          yield Buffer.alloc(MAX_IMAP_ATTACHMENT_BYTES);
          yield Buffer.from([0]);
        })(),
      }),
    };

    const r = await imapFetchAttachment(MID, "report.pdf", {
      config: cfg,
      connect: async () => client,
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/25 MiB/i);
  });

  it("preserves a 4 MiB IMAP save while refusing it inline", async () => {
    const payload = Buffer.alloc(4 * 1024 * 1024, 0x42);
    const download = vi.fn(async () => ({
      content: (async function* () {
        yield payload;
      })(),
    }));
    const client: ImapClientLike = {
      ...attClient(),
      fetchOne: async (_range, query) =>
        query.bodyParts
          ? { uid: 9, bodyParts: new Map([["2", Buffer.from("x")]]) }
          : {
              uid: 9,
              bodyStructure: {
                part: "2",
                disposition: "attachment",
                dispositionParameters: { filename: "report.pdf" },
                size: payload.length,
              },
            },
      download,
    };
    const deps = { config: cfg, connect: async () => client };
    const inline = await imapFetchAttachment(MID, "report.pdf", deps, "inline");
    expect(inline).toMatchObject({
      success: false,
      error: expect.stringContaining("save-attachment"),
    });
    expect(download).toHaveBeenCalledWith("9", "2", {
      uid: true,
      maxBytes: MAX_IMAP_ATTACHMENT_BYTES + 1,
    });
    const saved = await imapFetchAttachment(MID, "report.pdf", deps);
    expect(saved.success).toBe(true);
    expect(Buffer.from(saved.base64!, "base64").equals(payload)).toBe(true);
    expect(download).toHaveBeenCalledWith("9", "2", { uid: true });
  });

  it("accepts an overestimated encoded part at 3 MiB and bounds its provider download", async () => {
    const payload = Buffer.alloc(MAX_FETCH_ATTACHMENT_BYTES, 0x61);
    const download = vi.fn(async () => ({
      content: (async function* () {
        yield payload;
      })(),
    }));
    const client: ImapClientLike = {
      ...attClient(),
      fetchOne: async (_range, query) =>
        query.bodyParts
          ? { uid: 9, bodyParts: new Map([["2", Buffer.from("x")]]) }
          : {
              uid: 9,
              bodyStructure: {
                part: "2",
                disposition: "attachment",
                dispositionParameters: { filename: "report.pdf" },
                encoding: "quoted-printable",
                size: MAX_FETCH_ATTACHMENT_BYTES + 4096,
              },
            },
      download,
    };
    const result = await imapFetchAttachment(
      MID,
      "report.pdf",
      { config: cfg, connect: async () => client },
      "inline"
    );
    expect(result).toMatchObject({ success: true, bytes: MAX_FETCH_ATTACHMENT_BYTES });
    expect(download).toHaveBeenCalledWith("9", "2", {
      uid: true,
      maxBytes: MAX_IMAP_ATTACHMENT_BYTES + 1,
    });
  });

  it.each(["base64", "7bit"])(
    "accepts a small inline %s part when Content-Disposition overstates its size",
    async (encoding) => {
      const payload = Buffer.from("small attachment");
      const download = vi.fn(async () => ({
        content: (async function* () {
          yield payload;
        })(),
      }));
      const client: ImapClientLike = {
        ...attClient(),
        fetchOne: async (_range, query) =>
          query.bodyParts
            ? { uid: 9, bodyParts: new Map([["2", Buffer.from("x")]]) }
            : {
                uid: 9,
                bodyStructure: {
                  part: "2",
                  disposition: "attachment",
                  dispositionParameters: {
                    filename: "report.pdf",
                    size: String(MAX_IMAP_ATTACHMENT_BYTES + 1),
                  },
                  encoding,
                  size: payload.length,
                },
              },
        download,
      };
      const deps = { config: cfg, connect: async () => client };
      const inline = await imapFetchAttachment(MID, "report.pdf", deps, "inline");
      expect(inline).toMatchObject({ success: true, bytes: payload.length });
      expect(Buffer.from(inline.base64!, "base64").equals(payload)).toBe(true);
      // Preserve the existing, separate save-mode precheck.
      const saved = await imapFetchAttachment(MID, "report.pdf", deps);
      expect(saved).toMatchObject({ success: false, error: expect.stringContaining("25 MiB") });
      expect(download).toHaveBeenCalledOnce();
    }
  );

  it("cuts off an inline stream one byte over the decoded limit", async () => {
    const client: ImapClientLike = {
      ...attClient(),
      fetchOne: async (_range, query) =>
        query.bodyParts
          ? { uid: 9, bodyParts: new Map([["2", Buffer.from("x")]]) }
          : {
              uid: 9,
              bodyStructure: {
                part: "2",
                disposition: "attachment",
                dispositionParameters: { filename: "report.pdf" },
                encoding: "base64",
                size: 1024,
              },
            },
      download: async () => ({
        content: (async function* () {
          yield Buffer.alloc(MAX_FETCH_ATTACHMENT_BYTES);
          yield Buffer.from([1]);
        })(),
      }),
    };
    const result = await imapFetchAttachment(
      MID,
      "report.pdf",
      { config: cfg, connect: async () => client },
      "inline"
    );
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("save-attachment"),
    });
    expect(result.base64).toBeUndefined();
  });

  it("refuses understated or unverifiable encoded lengths before download", async () => {
    for (const probe of [
      new Map([["2", Buffer.from("xx")]]),
      new Map([["2", Buffer.alloc(0)]]),
      undefined,
    ]) {
      const download = vi.fn();
      const client: ImapClientLike = {
        ...attClient(),
        fetchOne: async (_range, query) =>
          query.bodyParts
            ? { uid: 9, bodyParts: probe }
            : {
                uid: 9,
                bodyStructure: {
                  part: "2",
                  disposition: "attachment",
                  dispositionParameters: { filename: "report.pdf" },
                  encoding: "base64",
                  size: 64,
                },
              },
        download,
      };
      const result = await imapFetchAttachment(
        MID,
        "report.pdf",
        { config: cfg, connect: async () => client },
        "inline"
      );
      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining("save-attachment"),
      });
      expect(download).not.toHaveBeenCalled();
    }
  });

  it("refuses oversized raw input even if BODYSTRUCTURE claims base64 and MIME differs", async () => {
    const download = vi.fn(async () => ({
      meta: { contentType: "text/plain" },
      content: (async function* () {
        yield Buffer.from("clipped");
      })(),
    }));
    const client: ImapClientLike = {
      ...attClient(),
      fetchOne: async (_range, query) =>
        query.bodyParts
          ? { uid: 9, bodyParts: new Map([["2", Buffer.from("x")]]) }
          : {
              uid: 9,
              bodyStructure: {
                part: "2",
                type: "text/plain",
                disposition: "inline",
                dispositionParameters: { filename: "report.pdf" },
                encoding: "base64",
                size: MAX_IMAP_ATTACHMENT_BYTES + 1,
              },
            },
      download,
    };
    const result = await imapFetchAttachment(
      MID,
      "report.pdf",
      { config: cfg, connect: async () => client },
      "inline"
    );
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("save-attachment"),
    });
    expect(download).not.toHaveBeenCalled();
  });

  it.each(["base64", "7bit"])(
    "does not silently truncate ImapFlow's %s flowed-text decoder",
    async (encoding) => {
      const decoded = Buffer.from(`${"a".repeat(1020)} \r\n`.repeat(3078));
      expect(decoded.length).toBeGreaterThan(MAX_FETCH_ATTACHMENT_BYTES);
      const encoded = encoding === "base64" ? Buffer.from(decoded.toString("base64")) : decoded;
      const mime = Buffer.from(
        `Content-Type: text/plain; format=flowed; delsp=yes\r\nContent-Disposition: inline; filename=report.pdf\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n`
      );
      const flow = new ImapFlow({
        host: "127.0.0.1",
        port: 993,
        logger: false,
        auth: { user: "fixture", pass: "fixture" },
      });
      Object.assign(flow, {
        mailbox: { path: "INBOX" },
        autoidle: () => {},
        fetchOne: async (
          _range: string,
          query: { size?: boolean; bodyParts: Array<string | { start: number; maxLength: number }> }
        ) => {
          const part = query.bodyParts.find((p) => typeof p !== "string") as {
            start: number;
            maxLength: number;
          };
          const parts = new Map<string, Buffer>([
            ["2", encoded.subarray(part.start, part.start + part.maxLength)],
          ]);
          if (query.size) parts.set("2.mime", mime);
          return { uid: 9, size: encoded.length, bodyParts: parts };
        },
      });
      const client: ImapClientLike = {
        ...attClient(),
        fetchOne: async (_range, query) =>
          query.bodyParts
            ? { uid: 9, bodyParts: new Map([["2", Buffer.from("x")]]) }
            : {
                uid: 9,
                bodyStructure: {
                  part: "2",
                  type: "text/plain",
                  disposition: "inline",
                  dispositionParameters: { filename: "report.pdf" },
                  encoding,
                  size: encoded.length,
                },
              },
        download: async (range, part, options) => flow.download(range, part, options),
      };
      const result = await imapFetchAttachment(
        MID,
        "report.pdf",
        { config: cfg, connect: async () => client },
        "inline"
      );
      expect(result.success).toBe(true);
      expect(Buffer.from(result.base64!, "base64").toString()).toBe("a".repeat(1020 * 3078));
    }
  );

  it("errors clearly when the attachment name isn't found", async () => {
    const r = await imapFetchAttachment(MID, "missing.txt", {
      config: cfg,
      connect: async () => attClient(),
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not found/i);
  });

  it("rejects a non-IMAP id", async () => {
    expect((await imapListAttachments("12345")).success).toBe(false);
  });
});

describe("list-attachments reports DECODED sizes (#270)", () => {
  const MID = encodeImapId("acct", "Sent Messages", 9);
  const b64 = (n: number) => Buffer.alloc(n, 0x41).toString("base64");
  const wrap = (s: string, crlfEnd = true) =>
    (s.match(/.{1,76}/g) as string[]).join("\r\n") + (crlfEnd ? "\r\n" : "");

  type Probe = { key: string; start: number; maxLength: number };
  /** A client whose BODYSTRUCTURE sizes are the encoded lengths of `bodies`,
   *  and whose bodyParts FETCH returns the requested slice of each. */
  function sizedClient(
    bodies: { part: string; body: string; encoding: string; declared?: number }[],
    rec: { probes: Probe[][] } = { probes: [] },
    opts: { probeThrows?: boolean } = {}
  ): ImapClientLike {
    return {
      ...makeClient([], {}),
      fetchOne: async (_range: string, query: Record<string, unknown>) => {
        if (query.bodyParts) {
          const ps = query.bodyParts as Probe[];
          rec.probes.push(ps);
          if (opts.probeThrows) throw new Error("socket hang up");
          const map = new Map<string, Buffer>();
          for (const p of ps) {
            const b = bodies.find((x) => x.part === p.key) as { body: string };
            map.set(
              p.key.toLowerCase(),
              Buffer.from(b.body, "latin1").subarray(p.start, p.start + p.maxLength)
            );
          }
          return { uid: 9, bodyParts: map };
        }
        return {
          uid: 9,
          bodyStructure: {
            type: "multipart/mixed",
            childNodes: [
              { part: "1", type: "text/plain", size: 10 },
              ...bodies.map((b) => ({
                part: b.part,
                type: "application/octet-stream",
                disposition: "attachment",
                dispositionParameters: {
                  filename: `f${b.part}.bin`,
                  ...(b.declared !== undefined ? { size: String(b.declared) } : {}),
                },
                encoding: b.encoding,
                size: Buffer.byteLength(b.body, "latin1"),
              })),
            ],
          },
        };
      },
    };
  }

  it("reports 29/25/14 bytes, not the 40/36/20 base64 lengths, in ONE probe fetch", async () => {
    const rec = { probes: [] as Probe[][] };
    const client = sizedClient(
      [
        { part: "2", body: b64(29), encoding: "base64" },
        { part: "3", body: b64(25), encoding: "base64" },
        { part: "4", body: b64(14), encoding: "base64" },
      ],
      rec
    );
    const r = await imapListAttachments(MID, { config: cfg, connect: async () => client });
    expect(r.success).toBe(true);
    expect(r.attachments?.map((a) => a.size)).toEqual([29, 25, 14]);
    expect(r.attachments?.some((a) => a.sizeApproximate)).toBe(false);
    expect(rec.probes).toHaveLength(1);
    expect(rec.probes[0].map((p) => p.key)).toEqual(["2", "3", "4"]);
  });

  it.each([
    [3000, true],
    [3001, true],
    [3002, true],
    [3000, false],
    [3001, false],
    [3002, false],
    [100_000, true],
  ])(
    "measures a wrapped %i-byte base64 part exactly from its tail (trailing CRLF: %s)",
    async (n, crlfEnd) => {
      const rec = { probes: [] as Probe[][] };
      const body = wrap(b64(n), crlfEnd);
      const client = sizedClient([{ part: "2", body, encoding: "base64" }], rec);
      const r = await imapListAttachments(MID, { config: cfg, connect: async () => client });
      expect(r.attachments?.[0].size).toBe(n);
      expect(r.attachments?.[0].sizeApproximate).toBeUndefined();
      // Only the tail travels, never the whole part.
      expect(rec.probes[0][0].maxLength).toBeLessThanOrEqual(1024);
    }
  );

  it("lets a Content-Disposition size= parameter win, without probing", async () => {
    const rec = { probes: [] as Probe[][] };
    const client = sizedClient(
      [{ part: "2", body: b64(29), encoding: "base64", declared: 29 }],
      rec
    );
    const r = await imapListAttachments(MID, { config: cfg, connect: async () => client });
    expect(r.attachments?.[0]).toMatchObject({ size: 29 });
    expect(r.attachments?.[0].sizeApproximate).toBeUndefined();
    expect(rec.probes).toHaveLength(0);
  });

  it("falls back to a marked estimate when the probe fetch fails", async () => {
    const client = sizedClient([{ part: "2", body: b64(29), encoding: "base64" }], undefined, {
      probeThrows: true,
    });
    const r = await imapListAttachments(MID, { config: cfg, connect: async () => client });
    expect(r.success).toBe(true);
    // 40 * 3/4 = 30: within a byte or two of 29, and no longer the 33% inflation.
    expect(r.attachments?.[0]).toMatchObject({ size: 30, sizeApproximate: true });
  });

  it("refuses to call ragged wrapping exact", async () => {
    // 10 lines wrapped at 76, the rest at 60: the tail sees a uniform 60-col
    // wrap that does not divide the total, so the answer must be an estimate.
    const s = b64(3000);
    const body = wrap(s.slice(0, 760)) + (s.slice(760).match(/.{1,60}/g) as string[]).join("\r\n");
    const client = sizedClient([{ part: "2", body: body + "\r\n", encoding: "base64" }]);
    const r = await imapListAttachments(MID, { config: cfg, connect: async () => client });
    expect(r.attachments?.[0].sizeApproximate).toBe(true);
    expect(Math.abs((r.attachments?.[0].size ?? 0) - 3000)).toBeLessThan(80);
  });

  it("counts a small quoted-printable part exactly and passes 7bit through", async () => {
    const qp = "caf=C3=A9 =\r\nlatte\r\n";
    const client = sizedClient([
      { part: "2", body: qp, encoding: "quoted-printable" },
      { part: "3", body: "plain text\r\n", encoding: "7bit" },
    ]);
    const r = await imapListAttachments(MID, { config: cfg, connect: async () => client });
    expect(r.attachments?.map((a) => a.size)).toEqual([Buffer.from("café latte\r\n").length, 12]);
    expect(r.attachments?.some((a) => a.sizeApproximate)).toBe(false);
  });

  it("pure helpers: tail measurement, padding 0/1/2, and the no-body estimate", () => {
    for (const n of [3000, 3001, 3002]) {
      const body = Buffer.from(wrap(b64(n)), "latin1");
      expect(base64DecodedSizeFromTail(body.length, body.subarray(body.length - 1024))).toBe(n);
    }
    // a single unwrapped line longer than the window cannot be measured
    const long = Buffer.from(b64(3000), "latin1");
    expect(base64DecodedSizeFromTail(long.length, long.subarray(long.length - 1024))).toBe(
      undefined
    );
    expect(quotedPrintableDecodedLength("a=3Db=\r\nc")).toBe(4);
    expect(decodedSizeWithoutBody({ encodedSize: 40, encoding: "base64" })).toEqual({
      size: 30,
      exact: false,
    });
    expect(
      decodedSizeWithoutBody({ encodedSize: 40, encoding: "base64", declaredSize: 29 })
    ).toEqual({ size: 29, exact: true });
    expect(decodedSizeWithoutBody({ encodedSize: 40, encoding: "7bit" })).toEqual({
      size: 40,
      exact: true,
    });
  });

  it("fetch-attachment's 25 MiB pre-check uses the decoded size, not the encoded one", async () => {
    // A ~20 MiB file is ~27 MiB as base64: under the limit decoded, over it encoded.
    let downloaded = false;
    const client: ImapClientLike = {
      ...makeClient([], {}),
      fetchOne: async () => ({
        uid: 9,
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            {
              part: "2",
              type: "application/pdf",
              disposition: "attachment",
              dispositionParameters: { filename: "big.pdf" },
              encoding: "base64",
              size: Math.ceil((MAX_IMAP_ATTACHMENT_BYTES * 1.1 * 4) / 3),
            },
          ],
        },
      }),
      download: async () => {
        downloaded = true;
        return {
          content: (async function* () {
            yield Buffer.from("ok");
          })(),
        };
      },
    };
    const r = await imapFetchAttachment(MID, "big.pdf", {
      config: cfg,
      connect: async () => client,
    });
    // 1.1 × the limit decoded is still over: refused before download
    expect(r.success).toBe(false);
    expect(downloaded).toBe(false);

    const under: ImapClientLike = {
      ...client,
      fetchOne: async () => ({
        uid: 9,
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            {
              part: "2",
              type: "application/pdf",
              disposition: "attachment",
              dispositionParameters: { filename: "big.pdf" },
              encoding: "base64",
              size: MAX_IMAP_ATTACHMENT_BYTES + 1, // over encoded, ~19 MiB decoded
            },
          ],
        },
      }),
    };
    const r2 = await imapFetchAttachment(MID, "big.pdf", {
      config: cfg,
      connect: async () => under,
    });
    expect(r2.success).toBe(true);
    expect(downloaded).toBe(true);
  });
});

describe("STATUS-based counts (I3/I4/I6)", () => {
  const boxes = [
    { path: "INBOX", name: "INBOX" },
    { path: "[Gmail]/Sent Mail", name: "Sent Mail" },
  ];
  function statusClient(
    map: Record<string, { messages?: number; unseen?: number }>
  ): ImapClientLike {
    return {
      ...makeClient([], {}),
      list: async () => boxes,
      status: async (path: string) => ({ path, messages: 0, unseen: 0, ...(map[path] || {}) }),
    };
  }

  it("imapUnreadCount returns UNSEEN for a specific mailbox", async () => {
    const n = await imapUnreadCount("INBOX", {
      config: cfg,
      connect: async () => statusClient({ INBOX: { unseen: 7 } }),
    });
    expect(n).toBe(7);
  });

  it("imapUnreadCount defaults to INBOX (no cross-mailbox double-count) when none given", async () => {
    const n = await imapUnreadCount(undefined, {
      config: cfg,
      connect: async () =>
        statusClient({ INBOX: { unseen: 7 }, "[Gmail]/Sent Mail": { unseen: 2 } }),
    });
    // INBOX only — the old sum-all behaviour double-counted Gmail labels/All Mail.
    expect(n).toBe(7);
  });

  it("imapListMailboxes returns per-mailbox message/unseen counts", async () => {
    const r = await imapListMailboxes({
      config: cfg,
      connect: async () => statusClient({ INBOX: { messages: 10, unseen: 7 } }),
    });
    expect(r.find((b) => b.path === "INBOX")).toMatchObject({ messages: 10, unseen: 7 });
    expect(r).toHaveLength(2);
  });

  it("imapMailStats aggregates STATUS totals and recent SEARCH counts", async () => {
    const client: ImapClientLike = {
      ...statusClient({
        INBOX: { messages: 10, unseen: 7 },
        "[Gmail]/Sent Mail": { messages: 5, unseen: 0 },
      }),
      getMailboxLock: async () => ({ release: () => undefined }),
      search: async () => [1, 2, 3],
    };
    const s = await imapMailStats({ config: cfg, connect: async () => client });
    expect(s.totalMessages).toBe(15);
    expect(s.totalUnread).toBe(7);
    expect(s.recent.last24h).toBe(3);
    expect(s.recent.last7d).toBe(3);
  });
});

describe("connection pooling (#50 / A3)", () => {
  afterEach(async () => {
    await __resetPool();
    __setPoolConnect(null);
  });

  it("reuses one kept-alive connection across calls (NOOP liveness, no per-call logout)", async () => {
    let connects = 0;
    let noops = 0;
    let logouts = 0;
    __setPoolConnect(async () => {
      connects++;
      const c = makeClient([1, 2], {});
      return {
        ...c,
        noop: async () => {
          noops++;
        },
        logout: async () => {
          logouts++;
        },
      };
    });
    // No injected connect → uses the pool.
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfg });
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfg });
    expect(connects).toBe(1); // one connection, reused
    expect(noops).toBe(1); // liveness checked before the 2nd reuse
    expect(logouts).toBe(0); // kept alive, not logged out per call
  });

  it("reconnects when the pooled connection fails its liveness check", async () => {
    let connects = 0;
    __setPoolConnect(async () => {
      connects++;
      const c = makeClient([1], {});
      // First connection reports dead on the next NOOP → forces a reconnect.
      return connects === 1
        ? {
            ...c,
            noop: async () => {
              throw new Error("connection dropped");
            },
          }
        : c;
    });
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfg });
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfg });
    expect(connects).toBe(2);
  });

  it("keeps a separate pooled connection per account", async () => {
    let connects = 0;
    __setPoolConnect(async () => {
      connects++;
      return makeClient([1], {});
    });
    const cfgA: ImapConfig = { ...cfg, user: "a@x.com" };
    const cfgB: ImapConfig = { ...cfg, user: "b@x.com" };
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfgA });
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfgB });
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfgA }); // reuse A
    expect(connects).toBe(2); // one connection per distinct account; A reused
  });

  it("dropAllPools logs out and clears every pooled connection (shutdown cleanup)", async () => {
    let connects = 0;
    let logouts = 0;
    __setPoolConnect(async () => {
      connects++;
      const c = makeClient([1], {});
      return {
        ...c,
        logout: async () => {
          logouts++;
        },
      };
    });
    const cfgA: ImapConfig = { ...cfg, user: "a@x.com" };
    const cfgB: ImapConfig = { ...cfg, user: "b@x.com" };
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfgA });
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfgB });
    expect(logouts).toBe(0); // both pooled, kept alive
    await dropAllPools(); // exactly what the server's shutdown handler now calls
    expect(logouts).toBe(2); // both pooled connections logged out on shutdown
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfgA });
    expect(connects).toBe(3); // pool was cleared → next call reconnects
  });

  it("force-closes the socket even when logout() rejects (CLOSE_WAIT leak fix)", async () => {
    let logouts = 0;
    let closes = 0;
    __setPoolConnect(async () => {
      const c = makeClient([1], {});
      return {
        ...c,
        logout: async () => {
          logouts++;
          throw new Error("socket half-closed — LOGOUT cannot complete");
        },
        close: () => {
          closes++;
        },
      };
    });
    await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfg });
    await dropAllPools(); // dropPool: logout() rejects (caught) → close() must still fire
    expect(logouts).toBe(1); // graceful logout was attempted
    expect(closes).toBe(1); // socket force-closed anyway → no leaked CLOSE_WAIT FD
  });

  it("closes the pooled connection after the idle window (at-rest → ZERO open sockets)", async () => {
    // Regression for the connection-footprint work: after the last read, the
    // pool's idle timer must fire and LOG OUT the connection, so an instance
    // that isn't actively serving IMAP holds no socket. Proven with fake timers
    // + a short idle window so the test is deterministic.
    vi.useFakeTimers();
    const prev = process.env.APPLE_MAIL_MCP_IMAP_IDLE_MS;
    process.env.APPLE_MAIL_MCP_IMAP_IDLE_MS = "1000";
    try {
      let logouts = 0;
      __setPoolConnect(async () => {
        const c = makeClient([1], {});
        return {
          ...c,
          logout: async () => {
            logouts++;
          },
        };
      });
      await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfg });
      expect(logouts).toBe(0); // still pooled immediately after the read
      await vi.advanceTimersByTimeAsync(1500); // cross the idle window
      expect(logouts).toBe(1); // idle timer fired → connection closed at rest
    } finally {
      if (prev === undefined) delete process.env.APPLE_MAIL_MCP_IMAP_IDLE_MS;
      else process.env.APPLE_MAIL_MCP_IMAP_IDLE_MS = prev;
      vi.useRealTimers();
    }
  });

  it("never closes the pooled connection when the idle window is disabled (0)", async () => {
    vi.useFakeTimers();
    const prev = process.env.APPLE_MAIL_MCP_IMAP_IDLE_MS;
    process.env.APPLE_MAIL_MCP_IMAP_IDLE_MS = "0"; // 0 = keep alive forever
    try {
      let logouts = 0;
      __setPoolConnect(async () => {
        const c = makeClient([1], {});
        return {
          ...c,
          logout: async () => {
            logouts++;
          },
        };
      });
      await imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfg });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(logouts).toBe(0); // explicitly opted out of idle-close
    } finally {
      if (prev === undefined) delete process.env.APPLE_MAIL_MCP_IMAP_IDLE_MS;
      else process.env.APPLE_MAIL_MCP_IMAP_IDLE_MS = prev;
      vi.useRealTimers();
    }
  });

  it("single-flights concurrent connects for one account (no orphaned sockets)", async () => {
    let connects = 0;
    __setPoolConnect(async () => {
      connects++;
      await new Promise((r) => setTimeout(r, 20)); // make the two acquisitions overlap
      return makeClient([1], {});
    });
    // Two reads for the SAME account fired before either has connected.
    await Promise.all([
      imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfg }),
      imapListMessages({ mailbox: "INBOX", limit: 5 }, { config: cfg }),
    ]);
    expect(connects).toBe(1); // one shared connection, not two orphaned sockets
  });

  it("does not pool when a connect is injected (per-call logout)", async () => {
    let logouts = 0;
    const make = () => {
      const c = makeClient([1], {});
      return {
        ...c,
        logout: async () => {
          logouts++;
        },
      };
    };
    await imapListMessages(
      { mailbox: "INBOX", limit: 5 },
      { config: cfg, connect: async () => make() }
    );
    await imapListMessages(
      { mailbox: "INBOX", limit: 5 },
      { config: cfg, connect: async () => make() }
    );
    expect(logouts).toBe(2); // injected path logs out each call (no pooling)
  });
});

describe("mail transport TLS policy", () => {
  it("requires STARTTLS for non-implicit IMAP connections", () => {
    expect(buildImapConnectionOptions({ ...cfg, secure: false })).toMatchObject({
      secure: false,
      doSTARTTLS: true,
    });
    expect(buildImapConnectionOptions(cfg)).toMatchObject({
      secure: true,
      doSTARTTLS: undefined,
    });
    expect(
      buildImapConnectionOptions({ ...cfg, secure: false, allowPlaintext: true })
    ).toMatchObject({
      secure: false,
      doSTARTTLS: undefined,
    });
  });
});

describe("plaintext escape hatch does not disable an offered STARTTLS upgrade", () => {
  const base = { host: "mail.example.com", port: 143, user: "u", pass: "p" };

  it("requires STARTTLS when the escape hatch is off", () => {
    expect(
      buildImapConnectionOptions({ ...base, secure: false, allowPlaintext: false }).doSTARTTLS
    ).toBe(true);
  });

  it("falls back to opportunistic (undefined), never false, when the escape hatch is on", () => {
    const opts = buildImapConnectionOptions({ ...base, secure: false, allowPlaintext: true });
    // `false` means "never STARTTLS even if advertised" — strictly weaker than the
    // pre-2.10.28 behaviour, where the option was absent and ImapFlow upgraded
    // opportunistically. The opt-out must not downgrade a server that still offers TLS.
    expect(opts.doSTARTTLS).not.toBe(false);
    expect(opts.doSTARTTLS).toBeUndefined();
  });

  it("never asks for STARTTLS on an implicit-TLS connection", () => {
    expect(
      buildImapConnectionOptions({ ...base, port: 993, secure: true, allowPlaintext: false })
        .doSTARTTLS
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// #181: imapflow reports a server NO/BAD by RESOLVING to `false`, not by
// throwing (move.js:55, copy.js:42, store.js:96, expunge.js:55 all
// catch -> log.warn -> return false). Every one of these cases reported
// {success: true} before 2.12.0 because the result was discarded and the
// try/catch could never see the rejection.
// ---------------------------------------------------------------------------
describe("#181 IMAP mutations report a rejected command as a failure", () => {
  const ID = encodeImapId("acct", "INBOX", 5);

  it("move: a rejected MOVE fails loudly instead of reporting success", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      messageMove: async () => false,
    };
    const r = await imapMoveMessageById(ID, "Archive", {
      config: cfg,
      connect: async () => client,
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/rejected the command/i);
  });

  it("delete: a rejected MOVE-to-Trash fails loudly", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Trash", name: "Trash", specialUse: "\\Trash" }],
      messageMove: async () => false,
    };
    const r = await imapDeleteMessageById(ID, { config: cfg, connect: async () => client });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/rejected the command/i);
  });

  it("delete-from-Trash: a rejected EXPUNGE fails loudly", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Trash", name: "Trash", specialUse: "\\Trash" }],
      messageDelete: async () => false,
    };
    const r = await imapDeleteMessageById(encodeImapId("acct", "Trash", 5), {
      config: cfg,
      connect: async () => client,
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/rejected the command/i);
  });

  it("batch move: a rejected MOVE counts the whole group as failed, not succeeded", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Archive", name: "Archive" }],
      messageMove: async () => false,
    };
    const ids = [encodeImapId("acct", "INBOX", 5), encodeImapId("acct", "INBOX", 6)];
    const r = await imapBatchMove(ids, "Archive", { config: cfg, connect: async () => client });
    expect(r.success).toBe(0);
    expect(r.failed).toBe(2);
    expect(r.errors.join(" ")).toMatch(/rejected the command/i);
  });

  it("batch mark-read: a rejected STORE counts the group as failed", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      messageFlagsAdd: async () => false,
    };
    const r = await imapBatchMarkRead([ID], { config: cfg, connect: async () => client });
    expect(r.success).toBe(0);
    expect(r.failed).toBe(1);
    expect(r.errors.join(" ")).toMatch(/rejected the command/i);
  });

  it("batch unflag: a rejected STORE counts the group as failed", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      messageFlagsRemove: async () => false,
    };
    const r = await imapBatchUnflag([ID], { config: cfg, connect: async () => client });
    expect(r.success).toBe(0);
    expect(r.failed).toBe(1);
  });

  it("batch delete: a rejected MOVE-to-Trash counts the group as failed", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Trash", name: "Trash", specialUse: "\\Trash" }],
      messageMove: async () => false,
    };
    const r = await imapBatchDelete([ID], { config: cfg, connect: async () => client });
    expect(r.success).toBe(0);
    expect(r.failed).toBe(1);
  });

  // Guard against the design killed in review: uidMap/uidValidity are UIDPLUS-only,
  // so treating their ABSENCE as failure hard-fails every working move on a server
  // that does not advertise the extension. Only the falsy channel means failure.
  it("a UIDPLUS-less success (no uidMap) is still a success", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Archive", name: "Archive" }],
      messageMove: async () => ({ path: "INBOX", destination: "Archive" }),
    };
    const r = await imapMoveMessageById(ID, "Archive", {
      config: cfg,
      connect: async () => client,
    });
    expect(r.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #181 part 2: an ACCEPTED mutation now reports whether its effect was
// observed. Before 2.13.0 every one of these returned a bare {success:true},
// so "confirmed" and "nobody looked" were indistinguishable — the asymmetry
// with the AppleScript path (countDelta / collateral snapshot) that #181 is
// about. `unverified` is NOT a failure and must never be rendered as one.
// ---------------------------------------------------------------------------
describe("#181 three-valued verification of accepted IMAP mutations", () => {
  const ID = encodeImapId("acct", "INBOX", 5);

  // The reported case: a Gmail draft whose move returned ok:true while the
  // message demonstrably stayed in [Gmail]/Drafts and the destination stayed
  // empty. This is the guard the issue asks for.
  it("move: accepted but the message is still in the source reads as UNVERIFIED, not success", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Archive", name: "Archive" }],
      // no uidMap => server does not advertise UIDPLUS
      messageMove: async () => ({ path: "INBOX", destination: "Archive" }),
      // the message never left
      fetchOne: async () => ({ uid: 5 }),
    };
    const r = await imapMoveMessageById(ID, "Archive", {
      config: cfg,
      connect: async () => client,
    });
    expect(r.success).toBe(true); // the server did accept it
    expect(r.verification?.verdict).toBe("unverified");
    expect(r.info).toMatch(/UNVERIFIED/);
    // and it must not be dressed up as a confirmed move
    expect(r.info).not.toMatch(/\(verified:/);
  });

  it("move: COPYUID from a UIDPLUS server verifies arrival directly", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Archive", name: "Archive" }],
      messageMove: async () => ({
        path: "INBOX",
        destination: "Archive",
        uidMap: new Map([[5, 91]]),
      }),
      // still present in source; COPYUID must win over the fallback probe
      fetchOne: async () => ({ uid: 5 }),
    };
    const r = await imapMoveMessageById(ID, "Archive", {
      config: cfg,
      connect: async () => client,
    });
    expect(r.verification).toEqual({
      verdict: "verified",
      how: 'COPYUID: UID 5 arrived in "Archive" as UID 91',
    });
    expect(r.info).toMatch(/verified/);
  });

  it("move: without UIDPLUS, the uid leaving the source verifies the move", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Archive", name: "Archive" }],
      messageMove: async () => ({ path: "INBOX", destination: "Archive" }),
      fetchOne: async () => false, // gone from the source
    };
    const r = await imapMoveMessageById(ID, "Archive", {
      config: cfg,
      connect: async () => client,
    });
    expect(r.verification?.verdict).toBe("verified");
    expect(r.verification).toMatchObject({ how: expect.stringMatching(/no longer present/) });
  });

  it("move: a probe that throws is unverified, never a failure", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Archive", name: "Archive" }],
      messageMove: async () => ({ path: "INBOX", destination: "Archive" }),
      fetchOne: async () => {
        throw new Error("connection reset");
      },
    };
    const r = await imapMoveMessageById(ID, "Archive", {
      config: cfg,
      connect: async () => client,
    });
    expect(r.success).toBe(true);
    expect(r.verification?.verdict).toBe("unverified");
    expect(r.verification).toMatchObject({ why: expect.stringMatching(/connection reset/) });
  });

  it("delete: the move to Trash is verified the same way", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [
        { path: "INBOX", name: "INBOX" },
        { path: "Trash", name: "Trash", specialUse: "\\Trash" },
      ],
      messageMove: async () => ({
        path: "INBOX",
        destination: "Trash",
        uidMap: new Map([[5, 12]]),
      }),
    };
    const r = await imapDeleteMessageById(ID, { config: cfg, connect: async () => client });
    expect(r.success).toBe(true);
    expect(r.verification?.verdict).toBe("verified");
  });

  it("delete-from-Trash: an accepted EXPUNGE that left the uid in place is unverified", async () => {
    const client: ImapClientLike = {
      ...makeClient([], {}),
      list: async () => [{ path: "Trash", name: "Trash", specialUse: "\\Trash" }],
      messageDelete: async () => true,
      fetchOne: async () => ({ uid: 5 }), // still there
    };
    const r = await imapDeleteMessageById(encodeImapId("acct", "Trash", 5), {
      config: cfg,
      connect: async () => client,
    });
    expect(r.success).toBe(true);
    expect(r.verification?.verdict).toBe("unverified");
    expect(r.verification).toMatchObject({ why: expect.stringMatching(/still present/) });
  });
});

// ---------------------------------------------------------------------------
// #181: the IMAP path reports what it did to each source mailbox, in the SAME
// countDelta shape as the AppleScript path. Before this it reported nothing,
// and its absence read as "no information" rather than "unverified" — the
// asymmetry the issue was filed for. The numbers come from the server's own
// STATUS, so unlike Mail's count they are not subject to the #155 lag.
// ---------------------------------------------------------------------------
describe("#181 IMAP batch operations reconcile the source mailbox count", () => {
  const IDS = [encodeImapId("acct", "INBOX", 5), encodeImapId("acct", "INBOX", 6)];

  /** A client whose STATUS drops by `drop` after the mutation runs. */
  function countingClient(drop: number, extra: Partial<ImapClientLike> = {}): ImapClientLike {
    let mutated = false;
    return {
      ...makeClient([], {}),
      list: async () => [
        { path: "Archive", name: "Archive" },
        { path: "Trash", name: "Trash", specialUse: "\\Trash" },
      ],
      status: async (path: string) => ({ path, messages: mutated ? 10 - drop : 10 }),
      messageMove: async () => {
        mutated = true;
        return { path: "INBOX", destination: "Archive" };
      },
      ...extra,
    };
  }

  it("reports a clean move as `match`", async () => {
    const r = await imapBatchMove(IDS, "Archive", {
      config: cfg,
      connect: async () => countingClient(2),
    });
    expect(r.countDelta).toEqual([
      {
        account: "acct",
        mailbox: "INBOX",
        before: 10,
        after: 8,
        expected: 2,
        observed: 2,
        status: "match",
      },
    ]);
  });

  it("reports MORE leaving than were asked for as `over` — the one real alarm", async () => {
    const r = await imapBatchMove(IDS, "Archive", {
      config: cfg,
      connect: async () => countingClient(5),
    });
    expect(r.countDelta?.[0]).toMatchObject({ expected: 2, observed: 5, status: "over" });
  });

  it("a count that did not move is `unknown`, and does NOT claim failure", async () => {
    const r = await imapBatchMove(IDS, "Archive", {
      config: cfg,
      connect: async () => countingClient(0),
    });
    expect(r.countDelta?.[0]).toMatchObject({
      status: "unknown",
      unknownReason: "count-did-not-move",
    });
    // A Gmail label store legitimately produces this, so it must not send the
    // reader hunting a failure — but it must mention checking the destination.
    expect(r.countDelta?.[0].note).toMatch(/all-mail view/i);
  });

  it("a short-but-nonzero drop is `count-partial`, distinct from did-not-move", async () => {
    const r = await imapBatchMove(IDS, "Archive", {
      config: cfg,
      connect: async () => countingClient(1),
    });
    expect(r.countDelta?.[0]).toMatchObject({
      expected: 2,
      observed: 1,
      status: "unknown",
      unknownReason: "count-partial",
    });
    expect(r.countDelta?.[0].note).toMatch(/LOWER BOUND/);
  });

  it("an unreadable STATUS is `count-unreadable`, never a silent zero", async () => {
    const client = countingClient(2, {
      status: async () => {
        throw new Error("STATUS refused");
      },
    });
    const r = await imapBatchMove(IDS, "Archive", { config: cfg, connect: async () => client });
    expect(r.countDelta?.[0]).toMatchObject({
      before: null,
      after: null,
      observed: null,
      status: "unknown",
      unknownReason: "count-unreadable",
    });
  });

  it("batch delete reconciles too", async () => {
    const r = await imapBatchDelete(IDS, { config: cfg, connect: async () => countingClient(2) });
    expect(r.countDelta?.[0]).toMatchObject({ expected: 2, observed: 2, status: "match" });
  });

  // The guard against manufacturing an alarm: these change no count, so a
  // countDelta of expected:2 / observed:0 would read as a failed operation.
  it("mark-read and flag report NO countDelta — they change no count", async () => {
    const read = await imapBatchMarkRead(IDS, {
      config: cfg,
      connect: async () => countingClient(0),
    });
    expect(read.countDelta).toBeUndefined();
    const unflag = await imapBatchUnflag(IDS, {
      config: cfg,
      connect: async () => countingClient(0),
    });
    expect(unflag.countDelta).toBeUndefined();
  });
});

describe("get-message dates and get-message-headers (#224)", () => {
  const RAW_HEADERS =
    "Received: from a.example (a.example [10.0.0.1])\r\n\tby b.example; Mon, 1 Jun 2020 10:00:02 +0000\r\n" +
    "Date: Mon, 1 Jun 2020 09:59:58 +0000\r\n" +
    "From: Sender <s@example.org>\r\n" +
    "Subject: Hello\r\n" +
    "Message-ID: <hello@example.org>\r\n";
  const internalDate = new Date("2026-03-04T05:06:07Z");
  const envelopeDate = new Date("2020-06-01T09:59:58Z");

  // Like a real server, the mock returns only what the query asked for:
  // `source` for BODY[] (full or a window), `headers` for BODY[HEADER].
  function headerClient(
    overrides: Partial<{ headers: Buffer | string; source: Buffer | string; found: boolean }> = {}
  ) {
    const rec: MsgRec = {};
    const fetchOne = vi.fn(async (_uid: string, q: Record<string, unknown>) =>
      overrides.found === false
        ? false
        : {
            uid: 1,
            envelope: { subject: "Hello", date: envelopeDate, messageId: "<hello@example.org>" },
            internalDate,
            ...(q.headers ? { headers: overrides.headers ?? Buffer.from(RAW_HEADERS) } : {}),
            ...(q.source
              ? {
                  source:
                    overrides.source ??
                    Buffer.from(RAW_HEADERS + "Content-Type: text/plain\r\n\r\nbody"),
                }
              : {}),
          }
    );
    const client = { ...makeMsgClient(rec), fetchOne };
    return { fetchOne, deps: { config: cfg, connect: async () => client } };
  }

  it("get-message asks for INTERNALDATE and reports both dates in meta", async () => {
    const c = headerClient();
    const r = await imapGetMessage(MID, false, c.deps);
    expect(r.success).toBe(true);
    expect(c.fetchOne).toHaveBeenCalledWith(
      "1",
      { envelope: true, internalDate: true, source: true },
      { uid: true }
    );
    expect(r.meta).toEqual({
      isHtml: false,
      dateSent: "2020-06-01T09:59:58.000Z",
      dateReceived: "2026-03-04T05:06:07.000Z",
      rfcMessageId: "hello@example.org",
    });
  });

  it("get-message leaves a date undefined rather than inventing one", async () => {
    const c = headerClient();
    c.fetchOne.mockResolvedValueOnce({
      uid: 1,
      envelope: { subject: "Hello" },
      source: Buffer.from("Content-Type: text/plain\r\n\r\nbody"),
    });
    const r = await imapGetMessage(MID, false, c.deps);
    expect(r.success).toBe(true);
    expect(r.meta).toEqual({
      isHtml: false,
      dateSent: undefined,
      dateReceived: undefined,
      rfcMessageId: "",
    });
  });

  it("headers: reads a bounded BODY[] window plus INTERNALDATE, never the whole source (#234)", async () => {
    // BODY[] rather than BODY[HEADER]: iCloud rewrites 8-bit header bytes to `*`
    // in BODY[HEADER]; only BODY[] returns them as stored. Bounded, so a message
    // with a 20 MB attachment still costs one small window.
    const c = headerClient();
    const r = await imapGetMessageHeaders(MID, c.deps);
    expect(r.success).toBe(true);
    expect(c.fetchOne).toHaveBeenCalledTimes(1);
    expect(c.fetchOne).toHaveBeenCalledWith(
      "1",
      { envelope: true, internalDate: true, source: { start: 0, maxLength: HEADER_WINDOW_BYTES } },
      { uid: true }
    );
    // The block ends at the blank line; the body is never part of it.
    expect(r.info).toBe(RAW_HEADERS + "Content-Type: text/plain");
    expect(r.meta).toEqual({ dateReceived: "2026-03-04T05:06:07.000Z" });
  });

  it("headers: accepts a string source", async () => {
    const c = headerClient({ source: "Subject: s\r\n\r\nbody" });
    const r = await imapGetMessageHeaders(MID, c.deps);
    expect(r.success).toBe(true);
    expect(r.info).toBe("Subject: s");
  });

  it("headers: falls back to BODY[HEADER] when the header block overflows the window", async () => {
    const c = headerClient({
      source: "X-Huge: " + "a".repeat(HEADER_WINDOW_BYTES),
      headers: "Subject: s\r\n",
    });
    const r = await imapGetMessageHeaders(MID, c.deps);
    expect(r.success).toBe(true);
    expect(c.fetchOne).toHaveBeenCalledTimes(2);
    expect(c.fetchOne).toHaveBeenLastCalledWith("1", { headers: true }, { uid: true });
    expect(r.info).toBe("Subject: s\r\n");
  });

  it("headers: reports a missing message", async () => {
    const c = headerClient({ found: false });
    const r = await imapGetMessageHeaders(MID, c.deps);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/UID 1 not found/);
  });

  it("headers: refuses an empty header block instead of returning success with nothing", async () => {
    const c = headerClient({ source: "", headers: "" });
    const r = await imapGetMessageHeaders(MID, c.deps);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/no header block/);
  });

  it("headers: rejects a non-IMAP id without connecting", async () => {
    const c = headerClient();
    const r = await imapGetMessageHeaders("12345", c.deps);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Not an IMAP message id/);
    expect(c.fetchOne).not.toHaveBeenCalled();
  });

  it("headers: rejects an account override that disagrees with the id", async () => {
    const c = headerClient();
    await expect(imapGetMessageHeaders(MID, { ...c.deps, account: "Work" })).rejects.toThrow(
      /belongs to account/
    );
  });
});

describe("imapGetMessageSource", () => {
  const id = encodeImapId(cfg.accountLabel, "Archive/Inbox", 42);
  const raw = "Message-ID: <parent@example.com>\r\nSubject: Hello\r\n\r\nOriginal body";
  function sourceClient(source: Buffer | string = raw) {
    const release = vi.fn();
    const client = {
      ...makeClient([], {}),
      getMailboxLock: vi.fn(async () => ({ release })),
      fetchOne: vi.fn(async () => ({ uid: 42, source, envelope: { subject: "Hello" } })),
    };
    const connect = vi.fn(async () => client);
    return { client, release, connect, deps: { config: cfg, connect } };
  }

  it("fetches the exact mailbox and UID with a bounded source query", async () => {
    const d = sourceClient(Buffer.from(raw));
    expect(await imapGetMessageSource(id, d.deps)).toEqual({
      raw,
      subject: "Hello",
      accountUser: cfg.user,
    });
    expect(d.connect).toHaveBeenCalledWith(cfg);
    expect(d.client.getMailboxLock).toHaveBeenCalledWith("Archive/Inbox");
    expect(d.client.fetchOne).toHaveBeenCalledWith(
      "42",
      { envelope: true, source: { start: 0, maxLength: MAX_COMPOSE_SOURCE_BYTES + 1 } },
      { uid: true }
    );
    expect(d.release).toHaveBeenCalledTimes(1);
  });

  it("rejects non-IMAP ids without connecting", async () => {
    const d = sourceClient();
    await expect(imapGetMessageSource("42", d.deps)).rejects.toThrow("Not an IMAP");
    expect(d.connect).not.toHaveBeenCalled();
  });

  it("rejects a mismatched account selector before connecting", async () => {
    const d = sourceClient();
    await expect(imapGetMessageSource(id, { ...d.deps, account: "Other" })).rejects.toThrow(
      "belongs to account"
    );
    expect(d.connect).not.toHaveBeenCalled();
  });

  it("releases the mailbox after fetch failure", async () => {
    const d = sourceClient();
    d.client.fetchOne.mockRejectedValue(new Error("connection reset"));
    await expect(imapGetMessageSource(id, d.deps)).rejects.toThrow("connection reset");
    expect(d.release).toHaveBeenCalledTimes(1);
  });

  it("reports missing messages and releases the lock", async () => {
    const d = sourceClient();
    d.client.fetchOne.mockResolvedValue(false);
    await expect(imapGetMessageSource(id, d.deps)).rejects.toThrow("not found");
    expect(d.release).toHaveBeenCalledTimes(1);
  });

  it("refuses a missing source rather than forwarding an empty body", async () => {
    const d = sourceClient("");
    await expect(imapGetMessageSource(id, d.deps)).rejects.toThrow("no original message source");
    expect(d.release).toHaveBeenCalledTimes(1);
  });

  it("accepts the exact limit but refuses a truncated oversized source", async () => {
    const exact = sourceClient(Buffer.alloc(MAX_COMPOSE_SOURCE_BYTES, 65));
    expect((await imapGetMessageSource(id, exact.deps)).raw.length).toBe(MAX_COMPOSE_SOURCE_BYTES);
    const tooBig = sourceClient(Buffer.alloc(MAX_COMPOSE_SOURCE_BYTES + 1, 65));
    await expect(imapGetMessageSource(id, tooBig.deps)).rejects.toThrow("25 MiB");
    expect(tooBig.release).toHaveBeenCalledTimes(1);
  });
});

describe("imapGetMessageRfc822 (#244 — raw bytes with IMAP identity)", () => {
  const id = encodeImapId(cfg.accountLabel, "Archive/Inbox", 42);
  const raw = Buffer.from(
    "Message-ID: <evidence@example.com>\r\nSubject: =?ISO-8859-1?Q?caf=E9?=\r\n\r\nBody é\r\n",
    "latin1"
  );
  function rfcClient(
    source: Buffer | string = raw,
    overrides: Record<string, unknown> = {},
    withMailbox = true
  ) {
    const release = vi.fn();
    const client = {
      ...makeClient([], {}),
      ...(withMailbox
        ? { mailbox: { path: "Archive/Inbox", uidValidity: 1234567890n, readOnly: true } }
        : {}),
      getMailboxLock: vi.fn(async () => ({ release })),
      fetchOne: vi.fn(async () => ({
        uid: 42,
        source,
        flags: new Set(["\\Seen", "$Forwarded"]),
        internalDate: new Date("2026-06-01T12:00:00Z"),
        size: Buffer.byteLength(source),
        envelope: {
          messageId: "<evidence@example.com>",
          to: [{ address: "ada@example.com" }],
          bcc: [{ address: "hidden@example.com" }],
        },
        ...overrides,
      })),
    };
    const connect = vi.fn(async () => client);
    return { client, release, connect, deps: { config: cfg, connect } };
  }

  it("opens the mailbox read-only, fetches BODY.PEEK[] and returns identity + sha256", async () => {
    const d = rfcClient();
    const r = await imapGetMessageRfc822(id, {}, d.deps);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(d.connect).toHaveBeenCalledWith(cfg);
    expect(d.client.getMailboxLock).toHaveBeenCalledWith("Archive/Inbox", { readOnly: true });
    expect(d.client.fetchOne).toHaveBeenCalledWith(
      "42",
      {
        uid: true,
        flags: true,
        internalDate: true,
        size: true,
        envelope: true,
        source: { start: 0, maxLength: MAX_RFC822_INLINE_BYTES + 1 },
      },
      { uid: true }
    );
    // Bytes are the wire payload, untouched — the latin-1 é survives as 0xE9.
    expect(r.acquisition.bytes.equals(raw)).toBe(true);
    expect(r.acquisition.sha256).toBe(createHash("sha256").update(raw).digest("hex"));
    expect(r.acquisition).toMatchObject({
      account: cfg.accountLabel,
      accountUser: cfg.user,
      envelopeRecipients: {
        to: ["ada@example.com"],
        cc: [],
        bcc: ["hidden@example.com"],
      },
      mailbox: "Archive/Inbox",
      uid: 42,
      uidValidity: "1234567890",
      internalDate: "2026-06-01T12:00:00.000Z",
      flags: ["\\Seen", "$Forwarded"],
      size: raw.length,
      messageId: "evidence@example.com",
      warnings: [],
    });
    expect(r.acquisition.readMethod).toContain("EXAMINE");
    expect(r.acquisition.readMethod).toContain("BODY.PEEK[]");
    expect(d.release).toHaveBeenCalledTimes(1);
  });

  it("rejects a numeric id without connecting", async () => {
    const d = rfcClient();
    const r = await imapGetMessageRfc822("42", {}, d.deps);
    expect(r).toEqual({ success: false, error: expect.stringContaining("Not an IMAP") });
    expect(d.connect).not.toHaveBeenCalled();
  });

  it("requires the server's special-use Drafts mailbox before a saved-draft send", async () => {
    const d = rfcClient(raw, { flags: new Set(["\\Draft"]) });
    const draftId = encodeImapId(cfg.accountLabel, "Drafts", 42);
    vi.spyOn(d.client, "list").mockResolvedValue([
      { path: "Drafts", name: "Drafts", specialUse: "\\Drafts" },
    ]);
    const allowed = await imapGetMessageRfc822(draftId, { requireDraftMailbox: true }, d.deps);
    expect(allowed.success).toBe(true);
    expect(d.client.getMailboxLock).toHaveBeenCalledWith("Drafts", { readOnly: true });

    vi.mocked(d.client.list).mockResolvedValue([
      { path: "Archive/Drafts", name: "Drafts", specialUse: "\\Drafts" },
    ]);
    const refused = await imapGetMessageRfc822(draftId, { requireDraftMailbox: true }, d.deps);
    expect(refused).toEqual({
      success: false,
      error: expect.stringContaining("not the account's Drafts mailbox"),
    });
    expect(d.client.fetchOne).toHaveBeenCalledTimes(1);
  });

  it("reports a missing message and releases the lock", async () => {
    const d = rfcClient();
    d.client.fetchOne.mockResolvedValue(false);
    const r = await imapGetMessageRfc822(id, {}, d.deps);
    expect(r).toEqual({ success: false, error: expect.stringContaining("not found") });
    expect(d.release).toHaveBeenCalledTimes(1);
  });

  it("refuses a message over maxBytes instead of truncating, and accepts one at the limit", async () => {
    const exact = rfcClient(Buffer.alloc(10, 65));
    const ok = await imapGetMessageRfc822(id, { maxBytes: 10 }, exact.deps);
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.acquisition.bytes.length).toBe(10);
    expect(exact.client.fetchOne).toHaveBeenCalledWith(
      "42",
      expect.objectContaining({ source: { start: 0, maxLength: 11 } }),
      { uid: true }
    );

    const tooBig = rfcClient(Buffer.alloc(11, 65), { size: 5000 });
    const r = await imapGetMessageRfc822(id, { maxBytes: 10 }, tooBig.deps);
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error).toContain("larger than 10 bytes");
      expect(r.error).toContain("RFC822.SIZE 5000");
      expect(r.error).toContain("savePath");
    }
    expect(tooBig.release).toHaveBeenCalledTimes(1);
  });

  it("clamps maxBytes to the file ceiling", async () => {
    const d = rfcClient();
    await imapGetMessageRfc822(id, { maxBytes: MAX_RFC822_FILE_BYTES * 4 }, d.deps);
    expect(d.client.fetchOne).toHaveBeenCalledWith(
      "42",
      expect.objectContaining({ source: { start: 0, maxLength: MAX_RFC822_FILE_BYTES + 1 } }),
      { uid: true }
    );
  });

  it("warns when RFC822.SIZE disagrees with the bytes received, and when UIDVALIDITY is absent", async () => {
    const mismatch = rfcClient(raw, { size: raw.length + 7 });
    const r = await imapGetMessageRfc822(id, {}, mismatch.deps);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.acquisition.size).toBe(raw.length + 7);
      expect(r.acquisition.warnings).toEqual([expect.stringContaining("RFC822.SIZE is")]);
      // The hash is still over what was received, never over the claimed size.
      expect(r.acquisition.sha256).toBe(createHash("sha256").update(raw).digest("hex"));
    }

    const noValidity = rfcClient(raw, {}, false);
    const r2 = await imapGetMessageRfc822(id, {}, noValidity.deps);
    expect(r2.success).toBe(true);
    if (r2.success) {
      expect(r2.acquisition.uidValidity).toBeUndefined();
      expect(r2.acquisition.warnings).toEqual([expect.stringContaining("UIDVALIDITY")]);
    }
  });

  it("refuses an empty source rather than hashing nothing", async () => {
    const d = rfcClient("");
    const r = await imapGetMessageRfc822(id, {}, d.deps);
    expect(r).toEqual({ success: false, error: expect.stringContaining("no message source") });
    expect(d.release).toHaveBeenCalledTimes(1);
  });
});
