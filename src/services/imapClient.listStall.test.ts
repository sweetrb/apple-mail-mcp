/**
 * 2026-11-30 — the scheduled mail sweep aborted: `list-messages` on a Gmail
 * INBOX timed out at the client's 10s limit four times in a row. The first
 * call's IMAP connect/command stalled on Gmail's side; list-messages ran with
 * no stop signal, so it kept running after the client gave up and held the
 * serial gate, and every retry queued behind it until it too timed out.
 *
 * list-messages now runs under the same stop signal as search-messages
 * (#276), and the stages BEFORE the per-mailbox loop — the pooled liveness
 * NOOP, the connect, and the mailbox LIST — are bounded by it too. A stopped
 * call closes the stalled socket, returns a partial result at once, and the
 * next call reconnects cleanly.
 */
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  __resetPool,
  __setPoolConnect,
  imapListMessages,
  imapSearchMessages,
  type ImapClientLike,
  type ImapConfig,
} from "@/services/imapClient.js";

const cfg: ImapConfig = {
  host: "imap.gmail.com",
  port: 993,
  secure: true,
  user: "rob@example.com",
  pass: "secret",
  accountLabel: "rob@example.com",
};

/** A Gmail-like client. `hang` names the one operation that never answers
 *  until the socket is closed. */
function gmailLike(hang?: "noop" | "list") {
  const pending: ((e: Error) => void)[] = [];
  const stall = <T>() =>
    new Promise<T>((_, reject) => {
      pending.push(reject);
    });
  const client = {
    getMailboxLock: async () => ({ release: () => undefined }),
    status: async () => ({ messages: 2 }),
    search: async () => [11, 12],
    fetch: async function* (range: string) {
      for (const uid of range.split(",").map(Number)) {
        yield {
          uid,
          envelope: { subject: `m${uid}`, date: new Date(2026, 10, 30), messageId: `<${uid}@x>` },
          flags: new Set<string>(),
        };
      }
    },
    fetchOne: async () => false,
    list: vi.fn(async () =>
      hang === "list"
        ? stall<unknown[]>()
        : [
            { path: "INBOX", name: "INBOX" },
            { path: "Sales Spam", name: "Sales Spam" },
          ]
    ),
    noop: vi.fn(async () => (hang === "noop" ? stall<void>() : undefined)),
    logout: vi.fn(async () => undefined),
    close: vi.fn(() => pending.splice(0).forEach((r) => r(new Error("Connection closed")))),
    takeLastCommandError: () => undefined,
  };
  return { client: client as unknown as ImapClientLike, raw: client };
}

const cancelAfter = (ms: number) => {
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort({ kind: "cancelled" }), ms);
  return ctrl.signal;
};

afterEach(async () => {
  __setPoolConnect(null);
  await __resetPool();
});

describe("list-messages: a stalled IMAP server no longer wedges the call", () => {
  it("a connect that never completes is abandoned when the call stops, and the next call reconnects", async () => {
    await __resetPool();
    const healthy = gmailLike();
    let release: (() => void) | undefined;
    const connect = vi
      .fn()
      // First connect: the handshake stalls until its socket is closed.
      .mockImplementationOnce(
        (_cfg: ImapConfig, signal?: AbortSignal) =>
          new Promise<ImapClientLike>((_, reject) => {
            release = () => reject(new Error("Connection closed"));
            signal?.addEventListener("abort", () => release?.(), { once: true });
          })
      )
      .mockImplementationOnce(async () => healthy.client);
    __setPoolConnect(connect);

    const started = Date.now();
    const r1 = await imapListMessages(
      { account: cfg.accountLabel, mailbox: "INBOX", limit: 200 },
      { config: cfg, signal: cancelAfter(20) }
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(r1.partial).toBe(true);
    expect(r1.count).toBe(0);
    expect(r1.timedOutMailboxes).toEqual(["INBOX"]);
    expect(r1.stoppedBy).toBe("cancelled");
    expect(r1.text).toContain('NOT a confirmed "no such mail"');
    // The stalled connect was told to stop (its socket closed), not left running.
    expect(connect.mock.calls[0][1]?.aborted).toBe(true);

    // The retry does not join the dead handshake: one fresh connect, full page.
    const r2 = await imapListMessages(
      { account: cfg.accountLabel, mailbox: "INBOX", limit: 200 },
      { config: cfg }
    );
    expect(r2.partial).toBe(false);
    expect(r2.messages.map((m) => m.subject)).toEqual(["m12", "m11"]);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("a connect factory that ignores the signal still cannot hold the call, and a late success is not pooled over the next one", async () => {
    await __resetPool();
    const late = gmailLike();
    const healthy = gmailLike();
    let finishLate: ((c: ImapClientLike) => void) | undefined;
    const connect = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<ImapClientLike>((resolve) => {
            finishLate = resolve;
          })
      )
      .mockImplementationOnce(async () => healthy.client);
    __setPoolConnect(connect);

    const r1 = await imapListMessages(
      { mailbox: "INBOX" },
      { config: cfg, signal: cancelAfter(10) }
    );
    expect(r1.stoppedBy).toBe("cancelled");

    const r2 = await imapListMessages({ mailbox: "INBOX" }, { config: cfg });
    expect(r2.count).toBe(2);

    // The abandoned handshake finally completes: it is closed, not pooled.
    finishLate?.(late.client);
    await new Promise((r) => setTimeout(r, 5));
    expect(late.raw.close).toHaveBeenCalled();
    const r3 = await imapListMessages({ mailbox: "INBOX" }, { config: cfg });
    expect(r3.count).toBe(2);
    expect(connect).toHaveBeenCalledTimes(2); // r3 reused the healthy pooled one
  });

  it("a kept-alive connection whose NOOP never answers is closed and dropped on stop", async () => {
    await __resetPool();
    const halfDead = gmailLike("noop");
    const healthy = gmailLike();
    const connect = vi
      .fn()
      .mockImplementationOnce(async () => halfDead.client)
      .mockImplementationOnce(async () => healthy.client);
    __setPoolConnect(connect);

    // Pool the connection with a first call (a fresh connect is not NOOP-probed).
    expect((await imapListMessages({ mailbox: "INBOX" }, { config: cfg })).count).toBe(2);

    // Gmail stops answering on that socket: the liveness NOOP stalls.
    const r = await imapListMessages(
      { mailbox: "INBOX" },
      { config: cfg, signal: cancelAfter(20) }
    );
    expect(r.timedOutMailboxes).toEqual(["INBOX"]);
    expect(halfDead.raw.close).toHaveBeenCalled();
    // Closed outright: a logout would queue behind the stalled NOOP.
    expect(halfDead.raw.logout).not.toHaveBeenCalled();

    const next = await imapListMessages({ mailbox: "INBOX" }, { config: cfg });
    expect(next.count).toBe(2);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("a mailbox LIST that stalls while resolving a named mailbox is abandoned on stop", async () => {
    await __resetPool();
    const stalled = gmailLike("list");
    __setPoolConnect(async () => stalled.client);
    const r = await imapListMessages(
      { mailbox: "Sales Spam" },
      { config: cfg, signal: cancelAfter(20) }
    );
    expect(r.partial).toBe(true);
    expect(r.timedOutMailboxes).toEqual(["Sales Spam"]);
    expect(stalled.raw.close).toHaveBeenCalled();
  });

  it("the same bound applies to search-messages before its mailbox loop", async () => {
    await __resetPool();
    __setPoolConnect(() => new Promise<ImapClientLike>(() => undefined));
    const r = await imapSearchMessages(
      { mailbox: "INBOX", dateFrom: "November 27, 2026" },
      { config: cfg, signal: cancelAfter(10) }
    );
    expect(r.timedOutMailboxes).toEqual(["INBOX"]);
    expect(r.stoppedBy).toBe("cancelled");
  });

  it("without a signal nothing changes", async () => {
    await __resetPool();
    const healthy = gmailLike();
    __setPoolConnect(async () => healthy.client);
    const r = await imapListMessages({ mailbox: "INBOX", limit: 200 }, { config: cfg });
    expect(r.partial).toBe(false);
    expect(r.timedOutMailboxes).toBeUndefined();
    expect(r.count).toBe(2);
  });
});
