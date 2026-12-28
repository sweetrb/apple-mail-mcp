## [Unreleased]

## [2.20.82] - 2026-12-28

### Fixed

- **`list-messages`, `search-messages` and `get-thread` scoped to a Gmail account's `INBOX` read `[Gmail]/All Mail` and `[Gmail]/Important` instead.** The redirect (#77, #99, #351) assumed that Mail's literal Gmail INBOX is an empty shell. On macOS 27.3 with Mail 16.0 it holds the inbox, so these calls returned the contents of those mailboxes instead of the inbox, and recorded each id as living in the other mailbox, so a following `move-message` acted on that copy. `INBOX` now means the literal INBOX on every account. Only when it holds 0 messages on a verified Gmail host is `[Gmail]/All Mail` read instead (no longer Important), and the rows (in the text output too) and remembered ids then name `[Gmail]/All Mail`. An INBOX whose count can't be read is not treated as empty.
- **That fallback now respects `APPLE_MAIL_MAX_SEARCH_MAILBOX`.** The redirect read All Mail whatever its size, which on a very large one ran into the timeout and left Mail busy long after the call had returned. An All Mail above the limit is now skipped and named in `skippedLargeMailboxes`, with `partial: true`. `get-mail-stats` is unchanged.

## [2.20.81] - 2026-12-23

### Security

- **Updated `nodemailer` to 10.6.7** (GHSA-2rr7-3r8j-j22f and related address-parser fixes): an address entry holding a second `@`, or two mailboxes with no comma between them, now names no recipient instead of being delivered to one of them.
- **Raised the `hono` override floor to `>=4.13.26 <5`** (GHSA-fchq-xxfc-3c5m, low: AWS Lambda adapters did not check the `Host` header). Reached via `@modelcontextprotocol/sdk`; this stdio server does not ship the affected adapters.

### Changed
- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.80] - 2026-12-16

### Security

- **Raised the `semver` override floor to `>=7.8.6 <8`** (GHSA-rfgr-cjwv-66j6, moderate: ReDoS in range parsing). Dev-only, reached via `@vitest/coverage-v8` -> `istanbul-lib-report` -> `make-dir`; not in the shipped bundle.

## [2.20.79] - 2026-12-16
### Changed
- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.78] - 2026-12-12

### Fixed

- **A rejected TLS certificate no longer reports `deliveryUnknown`.** Nodemailer labels a failed certificate check `ESOCKET`/`CONN` and keeps the TLS code in `originalCode`. `ESOCKET`/`CONN` alone has to stay unknown, because a socket can close after DATA, so a hostname mismatch, an incomplete chain or an expired certificate came back as an unknown outcome with no error text, although the check runs during the handshake, before AUTH and DATA. `ERR_TLS_CERT_ALTNAME_INVALID`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `UNABLE_TO_GET_ISSUER_CERT(_LOCALLY)`, `SELF_SIGNED_CERT_IN_CHAIN`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `CERT_HAS_EXPIRED`, `CERT_NOT_YET_VALID`, `CERT_REVOKED` and `CERT_UNTRUSTED` are now a known unsent failure that carries the error. A reset connection stays unknown. `build/` is regenerated.

## [2.20.77] - 2026-12-11

### Removed

- **The unused `paste-unavailable` error of `composition: "native-editor"`.** The code has been in the native bridge's list of reportable errors, with a message of its own, since #337, but nothing ever raised it: there is no check of Mail's Paste command on the prose path or on the attachment path added in 2.20.76. A check would have nothing to read. Mail's Paste menu item (found by its key equivalent, `V` with no extra modifiers) reported `AXEnabled` as true in every state the bridge can reach on macOS 27.2.1 with Mail 16.0: the editor focused with a string, an empty clipboard or a file URL on the clipboard, no focused element at all, and the Edit menu open. Both paths already confirm, directly before Cmd+V, that the focused element is the `message body` web area of the marked window, and a paste that does nothing is still caught afterwards as `readback` (prose) or `attachment` (files). No behavior changes: the code could not be returned. A test in `src/services/nativeMailComposer.test.ts` asserts that the bridge script no longer names it.

### Documentation

- **Known Limitations: replying can replace an earlier reply draft.** Mail keeps one reply draft per original message. On macOS 27.2.1 with Mail 16.0, a second `reply-to-message` with `send: false` to the same original left only the second draft (Gmail, on the default and the `native-editor` composition), and a saved reply draft was gone after a reply to that original was sent (Exchange). The server deletes no draft on these paths.

## [2.20.76] - 2026-12-10

### Fixed

- **`composition: "native-editor"` with `attachments` saved or sent a message with an empty body, and reported success.** The native path pasted the prose into Mail's editor and then added the files with AppleScript's `make new attachment`. Mail rebuilds the body from its scripting model when an attachment is added that way, and that model does not hold what the editor shows: for a reply opened with `reply ... with opening window` the scripting `content` is empty while the editor shows the quoted original. The body was therefore replaced by the attachments alone. On the reporting Mac (macOS 27.2.1, Mail 16.0, Exchange) a reply editor of 82 accessibility elements dropped to 3 for every placement tried (`after the last paragraph`, `after the last character`, inside `content`, no location), and the saved drafts of a reply and of a new message both held the attachments and a 2-character body. The tool answered `Reply saved as draft with 2 attachment(s)`. Attachments are now pasted into the verified editor instead: a run of the native bridge of its own puts the authorized files on the clipboard as file URLs with the same ownership token and transient markers as the prose, moves to the start of the body with Cmd+Up, pastes once, and waits up to five seconds for one new element per file, described by its name, beside everything that was already in the editor. The prose is then pasted above the files, followed by an empty line, so the message reads: authored text, files, quoted original or signature. A missing file, or an editor that lost content, fails with a new `attachment` error before anything is saved or sent. The same reply with two PDFs is now saved with its prose, its quoted original and both files, and a new message with a PDF, an image and an inline text file keeps its prose and all three. Regression coverage in `src/services/nativeMailComposer.test.ts` and `src/services/appleMailManager.nativeComposer.test.ts`, which also asserts that no script on the native path contains `make new attachment`. Fixes #408.

## [2.20.75] - 2026-12-09
### Changed
- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.74] - 2026-12-08

### Fixed

- **`composition: "native-editor"` timed out on a reply to an ordinary email.** Every accessibility read the native bridge makes is a separate Apple Event, measured at about 18 ms each on the reporting Mac (macOS 27, Mail with an Exchange account). The bridge walked the whole compose window to find the editor, quoted original included, then read the whole body before the paste and again after it, several reads per element. A reply's editor holds the quoted original, so the work grew with that message while the subprocess had a fixed 15 seconds. A reply to a business email whose quoted body was only 96 accessibility elements failed every time with `[stage=readback; runtime=timeout]`. The prose had already been pasted correctly; only the verification ran out of time, and each attempt left a composer behind under its temporary `MCP Native ...` subject with no attachments. The bridge now treats a web area as a leaf while it looks for the editor, so the quoted history is never walked to find it. The body is read in document order within a budget of 40 nodes. A body that fits (a new message, with or without a signature) is still read whole and compared exactly, as before. A larger one is verified by its head: the editor must start with exactly the authored prose, followed at a node boundary by the unchanged beginning of what was there before. Cmd+Up collapses the selection to the start of the body before the paste, so a paste cannot replace content beyond that head. Because each authored line is read back, the time limit is now 15 seconds plus 200 ms per authored line, capped at 60 seconds. The same reply now completes with 401 reads in 8.2 seconds and saves its draft with both attachments. Each insertion also writes one line to stderr with the stage names and their millisecond offsets (fixed names and integers only), since a timeout was reported by its last stage alone, which says where the budget ran out but not which stage spent it. Fixes #406. Regression coverage in `src/services/nativeMailComposer.test.ts` runs the production helpers against a fake accessibility tree and asserts that the number of reads is the same for a 500-line and a 5,000-line quoted message.

## [2.20.73] - 2026-12-08

### Security

- **minimatch floor raised to `>=11.0.10 <12`** (both the 3.x and 10.x override keys) for GHSA-3924-r96c-gp9w (low, proto key bypasses cache-key weighting in the shared matcher cache; Dependabot alert #56), fixed in 11.0.10. Dev-only install-tree fix: minimatch is reached via eslint and typescript-eslint and is not in the shipped bundle, so `build/` is byte-identical. 11.0.11 (published 2026-12-07) is still inside the 7-day `minimumReleaseAge` soak, so the floor stops at 11.0.10; no carve-out was used.

## [2.20.72] - 2026-12-06

### Security

- **cross-spawn floored at `>=7.1.2 <8`** for GHSA-ghv9-86vm-4v8m (critical), GHSA-m6qr-m48x-3xhh (high) and GHSA-w3gc-668g-rf8f (high), all fixed in 7.1.1; the tree held 7.0.6. Reached via `@modelcontextprotocol/sdk` (its stdio client transport, which this server does not import, so cross-spawn is absent from `build/`) and dev-only via eslint. 7.1.2 had cleared the 7-day `minimumReleaseAge` soak; no carve-out was used. Two-sided range, so it stays on the 7.x major.

## [2.20.71] - 2026-12-04

### Fixed

- **`enable-rule`, `disable-rule` and `delete-rule` changes now survive a Mail restart.** Mail holds those changes only in memory and writes its rules to disk when some rule's name changes, so a deleted rule came back, and a disabled one was enabled again, after a normal quit or a reboot, while every call had reported success. Each of the three now renames the first remaining rule away and straight back after the change, which makes Mail save. The original name is restored even if the second rename fails, and a failed flush never fails the call. With no rule left (the last one deleted) there is nothing to rename, so that case still depends on Mail's own save. Reported with the exact rename workaround by @marat-y (#400); not verified against live Mail.app in this headless run.

## [2.20.70] - 2026-12-03

### Added

- **`send-email` takes a `draftId` and moves that draft to Trash after the send.** The draft must be given by its `imap:` id to be removed. It is checked before anything is sent (an active draft in the account's Drafts mailbox with the same subject, or nothing is sent) and its UIDVALIDITY and MIME SHA-256 are pinned. It is removed only after SMTP accepted every recipient and filed a Sent copy, through the same helper as `send-saved-draft`: revision rechecked under the mailbox lock, server-side MOVE only, verified readback. `draftDeleted: true` means a verified removal; otherwise `draftError` says why, and `draftDeleted` is omitted when the removal is unconfirmed. A partial or unknown send, a numeric id and a Mail.app send keep the draft. A failing clean-up never turns a send that already went out into an error.

Carried forward from #382 (@JaumeAP) as a continuation: the recovery commit that PR also carried stays in #381.

## [2.20.69] - 2026-12-02

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.68] - 2026-12-01

### Added

- **Per-account sender address for threaded drafts (`from` / `APPLE_MAIL_MCP_IMAP_FROM`).** `create-draft` with `inReplyTo`/`references` composes the draft itself and files it over IMAP, and when SMTP was not configured for that account its From was the IMAP login. Where the login is an account ID rather than an address (some hosting providers use logins like `m0123456`), the draft got `From: m0123456`, and Mail showed it with no sender. Setting `APPLE_MAIL_MCP_SMTP_USER`/`_FROM` fixed this for the primary SMTP account only, so a Mac with several such desk addresses had no way to give each its own. An entry in `APPLE_MAIL_MCP_IMAP_ACCOUNTS` now takes an optional `from`, and `APPLE_MAIL_MCP_IMAP_FROM` does the same for the single-account form; a display name is allowed. The order is: the SMTP From when SMTP is this account (unchanged, so a threaded draft and the Sent copy of an SMTP send from that account name the same sender), then the account's `from`, then the login (unchanged when `from` is absent). The Sent copy itself needs no change: it is built from the exact message SMTP delivered, so its From is already the delivered one. `from` must be exactly one address with no CR/LF/NUL. An invalid value is never silently dropped back to the login: a threaded draft for that account fails with the reason and files nothing, `doctor` warns, and other accounts keep working. Documented in `docs/IMAP-SETUP.md`; coverage in `src/tools/threading.test.ts`. Contributed by @jacksoncalling (#392).

## [2.20.67] - 2026-11-30

### Fixed

- **Installing with npm's `strict-allow-scripts` failed with `ESTRICTALLOWSCRIPTS`.** The published package carried a `preinstall` script — a contributor-only guard that rejects `npm install`/`yarn` inside a git checkout of this repo — so `npm install --strict-allow-scripts=true apple-mail-mcp` (npm 11.20) refused the package as having an install script not covered by `allowScripts`, even though the guard was a no-op outside a checkout. The package now ships no install-time scripts: the unchanged pnpm-only guard moved to the front of the `prepare` script, which npm never runs when installing a registry tarball, and still hard-fails a plain `npm install` in a clone. Reported against apple-notes-mcp as sweetrb/apple-notes-mcp#345 by @wsmartf.

## [2.20.66] - 2026-11-30

### Fixed

- **`list-messages` could hold every later tool call hostage when the IMAP server stalled.** Its IMAP path ran with no stop signal, and for both `list-messages` and `search-messages` the stages before the per-mailbox loop — the connect, the liveness NOOP on a kept-alive connection, and the mailbox LIST — were not bounded by one either. When Gmail stopped answering mid-handshake or mid-command, the call kept running after the MCP client had timed out, holding the serial gate. Every retry queued behind it and timed out in turn: a scheduled triage run on 2026-11-30 aborted after four consecutive 10s timeouts on one INBOX, even though the same mailbox answered a direct IMAP session in under a second. `list-messages` now uses the same cancel-or-deadline stop as `search-messages` (`APPLE_MAIL_MCP_SEARCH_DEADLINE_MS`, default 45s, measured from arrival). A stalled connect has its socket closed, and a stalled NOOP or LIST abandons the connection without a logout that would queue behind it. The call then returns at once with `partial: true` and `timedOutMailboxes` naming the mailbox it never reached. A stopped connect is also dropped from the single-flight map, so the next call reconnects instead of joining the dead handshake, and a late completion is closed rather than pooled over the new connection. Regression coverage is in `src/services/imapClient.listStall.test.ts`. One existing expectation changed: a search cancelled before it starts now reports `timedOutMailboxes: ["*"]`, because the mailbox LIST is no longer awaited once the call has stopped.

## [2.20.65] - 2026-11-25

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.64] - 2026-11-24

### Fixed

- **`update-saved-draft` and `send-saved-draft` tool schemas broke every request on DeepSeek models.** The `header` validation schema shared by both tools used the bare ECMAScript null escape (`\0`) in its pattern. Zod serialises that regex into the tool's JSON Schema `pattern` as `^[^\\r\\n\\0]*$`, and the DeepSeek API rejects a tool schema containing it with `Invalid schema for function '...': "..." is not a "regex"` (HTTP 400). Because tool schemas are sent with every model request, a client connected to this server while a DeepSeek model was selected failed on **every** turn — not only when a draft tool was called — and the error named neither this server nor the offending tool. The NUL guard now uses the Unicode escape (`\u0000`), which serialises to `^[^\\r\\n\\u0000]*$` and validates identically in V8: CR, LF and NUL are still rejected exactly as before. Regression coverage in `src/security.test.ts` asserts that no pattern emitted by either saved-draft schema contains a bare `\0`, and that the header patterns still reject CR, LF and NUL. Reported with a reproduction by @HernandoR.

## [2.20.63] - 2026-11-20

### Added

- `send-saved-draft`: preview a stored IMAP draft and submit only its approved UIDVALIDITY/UID/MIME SHA-256 revision through the matching SMTP identity. Continues @maxschuetz06's stored-MIME design in #241, with the approach agreed in #372. Preserves bodies, attachments and threading; strips Bcc only from the wire copy. Partial/unknown acceptance preserves the draft and reports accepted/rejected recipients without retries or transport fallback. Sent-copy filing/deduplication and revision-checked MOVE-to-Trash cleanup have separate outcomes; unverified removal is never reported as confirmed. Repeated attempted revisions are guarded within the server process; after restart an uncertain submission needs provider reconciliation. The tool is unavailable in no_send/read_only modes. Existing create-draft/native-editor behavior remains unchanged.

## [2.20.62] - 2026-11-18

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.61] - 2026-11-17

### Added

- **`get-account-settings` and `set-account-settings`.** Read the settings of one Mail account (full name, addresses, enabled, server and port, Trash and Junk behaviour, which IMAP folders are kept on the server, outgoing server; never the password) and change the ones that cannot lock the account out or redirect its mail: `enabled`, `fullName`, `includeWhenGettingNewMail`, `moveDeletedMessagesToTrash`, `emptyTrashOnQuit`, `emptyJunkOnQuit`, `emptySentOnQuit`, `storeDraftsOnServer`, `storeJunkOnServer`, `storeSentOnServer`, `storeDeletedOnServer` and `compactMailboxesWhenClosing`. Servers, ports, user names, passwords and addresses stay read-only. The account is given by name or address; an ambiguous one is refused, because Mail addresses an account only by name. The write returns the settings read back, and when Mail refuses part of a change it says which settings were applied and which were refused. Control characters are stripped from a written value. `set-account-settings` is classified destructive and is allowed in `no_send` mode but not in `read_only`. Its Safety note names the settings that lose mail: `moveDeletedMessagesToTrash: false` makes later deletes permanent, the `empty…OnQuit` settings purge those folders, and `store…OnServer: false` drops the server copies. Contributed by @JaumeAP (#380).

## [2.20.60] - 2026-11-17

### Added

- **Server-side tool gate (`APPLE_MAIL_MCP_MODE`).** A tool description that says "confirm with the user" is advice to the model, and a prompt injection carried in an email body can ignore it. `APPLE_MAIL_MCP_MODE` removes tools from the server, so they are neither listed nor callable: `full` (default) offers every tool, `no_send` drops `send-email`, `send-serial-email`, `reply-to-message`, `forward-message` and `enable-rule`, and `read_only` offers only an explicit allow-list of reads. An unknown value, or a `config.json` that names the mode but could not be applied or read, stops the server instead of falling back to `full`. `read_only` is an allow-list, and `src/utils/toolMode.test.ts` fails while any registered tool is unclassified. The `compose-reply` prompt is dropped when `reply-to-message` is not offered, and the `apple-mail-send` CLI refuses to send when the mode removes sending. Tools that send or delete also carry `destructiveHint`, and allow-listed reads carry `readOnlyHint`. The CLI reads the mode from its environment only, and a mode set in the client's MCP `env` wins over `config.json`. Contributed by @JaumeAP (#379).

## [2.20.59] - 2026-11-17

### Added

- **SMTP sender identities (`APPLE_MAIL_MCP_SMTP_IDENTITIES`).** A JSON array of extra senders, each with its own SMTP login. A requested From that matches an identity's `from` is sent with that identity's user and Keychain password; `host`, `port` and `secure` default to the primary values, and an identity never falls back to the primary password. Any other From behaves as before. Applies to `send-email`, `send-serial-email` and the `apple-mail-send` CLI; `reply-to-message` and `forward-message` stay on the primary login. Identity fields are validated, and `doctor` reports how many identities are configured and flags an invalid list. See `docs/IMAP-SETUP.md`. Identity passwords come from the Keychain only: a `password` field is rejected (the list usually lives in `config.json`, which never holds secrets), as is the same `from` listed twice. Contributed by @JaumeAP (#378).

## [2.20.58] - 2026-11-17

### Fixed

- **Windows-1252 text decoded to C1 control characters on some Node releases.** Node 22.22.0 decodes `windows-1252` as plain ISO-8859-1, so bytes 0x80–0x9F (`€`, `…`, `‘’`, `“”`, `–`, `—`, `™`) came back as invisible control characters. WHATWG maps the `latin1`, `iso-8859-1` and `us-ascii` labels to windows-1252 too, so every 8-bit fallback in the header and MIME decoders was affected. A new `src/utils/textDecode.ts` decodes that one encoding by table (`decodeWindows1252`, `decodeText`), so the result no longer depends on the Node build. Other encodings still go through `TextDecoder`, and an unknown label still throws `RangeError`.

## [2.20.57] - 2026-11-11

### Added

- **`update-saved-draft` (#372):** preview and partially edit stored IMAP drafts, including subject, To/Cc/Bcc, existing plain/HTML bodies and explicit attachment additions/removals. Unchanged headers, native formatting, signatures, threading and encoded attachments are retained. The current UIDVALIDITY, UID and MIME SHA-256 pin the source revision. The tool never sends mail or uses SMTP/AppleScript. A replacement is APPENDed and verified before targeted UID EXPUNGE removes the old revision; UIDPLUS is required, uncertain APPENDs preserve the source, and cleanup failures return both IDs and the saved replacement preview without retrying. Includes stale-revision, non-draft, ambiguous-account/mailbox and failure-path tests. Verified live against a Gmail Drafts mailbox (preview, apply, UID replacement, stale-revision refusal); that run found Gmail's `RFC822.SIZE` differs from the fetched bytes by a few bytes, so the size cross-check now tolerates drift (1 KiB + 2%) instead of requiring equality.

## [2.20.56] - 2026-11-11

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.55] - 2026-11-04

### Fixed

- **`save-attachment` and `fetch-attachment` could not find attachments whose names contain non-ASCII characters (#370).** Mail.app stores those filenames decomposed (NFD — `ä` as `a` + U+0308) for messages sent from a Mac, while clients pass them precomposed (NFC), so the exact comparisons failed with "Attachment … not found … Available: <the same-looking name>". Attachment names are now compared NFC on both sides on every path: the IMAP backend (`imapFetchAttachment`), the MIME-source fallback (`extractMimeAttachment`), and the AppleScript save, which now tests Mail's stored name against the caller's spelling and its NFC and NFD forms. Case is still significant, and the saved file keeps the caller's name. Same class as #253 (mailbox names). Reported, with both comparisons pinpointed, by @SandroK — thank you.

## [2.20.54] - 2026-11-04

### Security

- **`save-attachment` could create files anywhere under the home folder.** The protected-path rules (hidden segments, credential roots, `~/Library` outside iCloud Drive and CloudStorage) were applied only to outbound attachment _reads_; the save side checked nothing but "under `$HOME`, `/tmp` or `/Volumes`" plus no-overwrite. An instruction smuggled into an email could therefore lead the model to write a new `~/Library/LaunchAgents/*.plist`, a `~/.zshenv`, or this server's own `~/Library/Application Support/apple-mail-mcp/config.json` (whose keys, including the SMTP settings, are merged into the environment). Every save target (`save-attachment` on both backends and `get-message-rfc822`'s `savePath`) is now checked against those rules on both the typed and the resolved path, and saves are limited to `~/Downloads`, `~/Desktop`, `~/Documents`, iCloud Drive, `~/Library/CloudStorage` and the temporary directories. Reported privately by Alejandro San Martin Lamas — thank you.
- **Every tool now declares MCP annotations.** Only one tool carried a hint before, so clients could not auto-approve reads while still asking before a send. Reads are `readOnlyHint: true`; deletes, overwrites (`save-template`) and rule creation/enabling are `destructiveHint: true`; `send-email`, `send-serial-email`, `reply-to-message` and `forward-message` are destructive and `openWorldHint: true`. A new tool cannot register without a classification (`src/tools/toolAnnotations.ts`).

### Changed

- **Saving to other folders now needs `APPLE_MAIL_MCP_ATTACHMENT_SAVE_ROOTS`.** The home folder as a whole and `/Volumes` are no longer default save roots. To keep saving somewhere else (an external disk, a project folder), set `APPLE_MAIL_MCP_ATTACHMENT_SAVE_ROOTS` to a colon-separated list of absolute paths, in the environment or `config.json`. Hidden and credential locations stay refused even inside a configured root, and a root containing the whole home folder does not lift the `~/Library` rule.

## [2.20.53] - 2026-11-04

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.52] - 2026-11-02

### Fixed

- **`reply-to-message` and `forward-message` (AppleScript path) answered a forwarded-in message from the wrong address.** A mail sent to `a@work.example` and forwarded by the server into a mailbox of another account (`b@home.example`) sits in an account none of whose addresses appear in its to/cc. The sender fell back to that account's first address, so the reply left from `b@home.example` although the sender had written to `a@work.example`. When the account the message sits in has no matching to/cc address, the to/cc addresses are now matched against every other enabled account before that fallback, so the reply leaves from the address the sender wrote to. The original's own sender is not used in this second pass, and the existing read-back of `sender` still refuses a mismatch.
- Removed two stray `|||||||` merge-conflict marker lines that #357 and #359 had left in this changelog (documentation only).

## [2.20.51] - 2026-11-01

### Changed

- `fetch-attachment` now refuses inline results over 3 MiB of decoded bytes
  on both backends. A 4 MiB attachment that previously returned inline must be
  saved with `save-attachment` to an allowed directory instead. IMAP saves keep
  their separate 25 MiB limit; allowed roots are unchanged. Oversized or
  unverifiable inline results return an error rather than truncated content.

## [2.20.50] - 2026-10-31

### Changed

- **Search, list and thread results say which mailbox each message is in.**
  `search-messages`, `list-messages` and `get-thread` return each message's
  `mailbox` and `account` in the structured result, but not in the text, and
  some clients show a model only the text. When the results can come from more
  than one mailbox or account, each text line now ends with where that message
  is: `| in "Deleted Items" (Exchange)`. (The rows of `get-thread`'s IMAP
  References path, which reads only the seed's mailbox, now carry the two
  fields too.)
  - **Why.** On a real store, a search for one sent Exchange message matched
    four times: once in Sent Items, and three times in Deleted Items, where
    Exchange keeps the drafts Mail replaced while the message was being
    written. With only ids, dates, subjects and senders, the four lines read as
    duplicates of one message.
  - **When.** A call that names one mailbox of one account prints its lines as
    before, unless that mailbox is read from several (a Gmail-style INBOX is
    read from All Mail and Important). A merged multi-account result always
    names them. Over IMAP, a search names them when it covers more than one
    mailbox; its `imap:` ids encode the mailbox, but not readably.

## [2.20.49] - 2026-10-31

### Fixed

- Preserve SMTP recipient acceptance through send, reply, forward, serial-send,
  and CLI results. Partial submission reports the accepted and rejected
  addresses without retrying; a lost final acknowledgment reports
  `deliveryUnknown` rather than claiming that nothing was sent. Known
  connection-timeout failures remain ordinary errors.
- Partial and unknown SMTP outcomes are non-error MCP responses with
  `ok: false`. Callers must inspect the structured result, not only `isError`.
  An unknown outcome omits `sent`; serial results count it separately from
  successful and failed submissions. CLI exit status `2` means partial
  acceptance and `3` means unknown; neither permits an automatic full retry.
- Parse reply address headers as structured address lists, retaining quoted
  display names and groups without creating unintended recipients. Refuse
  computed mailbox forms that would change meaning during SMTP serialization.
- Require unscoped numeric SMTP replies and forwards to establish the source's
  account and mailbox before composition. The configured From mailbox must
  belong to that enabled account; an SMTP login or `allowedFrom` entry alone
  does not authorize a different From. Display names around a single valid
  sender mailbox remain supported. Incomplete unscoped scans now require
  explicit account and mailbox inputs.
- Build the quotation for an unscoped numeric SMTP source from its bound raw
  MIME instead of a second content lookup. An unreadable original stops the
  operation. Preserve Unicode returned by Mail and recognize multipart
  boundaries only as MIME delimiter lines, so body text cannot silently
  truncate the quotation. Existing AppleScript composition and IMAP account
  matching are unchanged.

## [2.20.48] - 2026-10-31

### Fixed

Fixes to the opt-in Envelope Index
([#345](https://github.com/sweetrb/apple-mail-mcp/pull/345)) and body index
([#353](https://github.com/sweetrb/apple-mail-mcp/pull/353)), found by
attacking them with hostile input and permission failures. Each has a
regression test.

- **Envelope Index search ignores case outside ASCII.** SQLite's `lower()` and
  `LIKE` fold ASCII letters only, so a `query`, `subject` or `from` of `über`
  missed `Über`, and `café` missed `CAFÉ`, where AppleScript finds them (on
  the test store, `é` now finds 143 subjects instead of 140). Text with such a
  letter is matched through a GLOB pattern with a class of every case form per
  letter (`[Üü]`, `[ßẞ]`, `[ςΣσ]`; GLOB's own `*`, `?` and `[` taken literally);
  other text keeps `LIKE`, which is about twice as fast. A filter with a NUL
  character, a date that doesn't parse, or text too long for a SQLite pattern
  (over 50,000 bytes) falls back to AppleScript instead of matching nothing.
- **Envelope Index: no files are created in the mail store.** A read-only
  SQLite connection to a WAL database creates its `-wal` and `-shm` files when
  they are missing, as they are after Mail quits; the search and `get-message`
  disk read would have created them in `~/Library/Mail/V10/MailData`. When Mail
  has the index closed, they now fall back to AppleScript, which starts Mail.
  (The check sees whether the files exist, not whether Mail holds them: after
  a Mail crash leaves them behind, a read can still update `-shm`, which SQLite
  rebuilds when Mail next opens the index.)
- **Envelope Index: mailbox names match across Unicode normalization**, as the
  AppleScript resolver does since #253 (`Büro` finds a mailbox stored as NFD).
- **`get-message` from the store doesn't return an empty body.** A message
  Mail has downloaded only the headers of (4,710 `.partial.emlx` files on the
  test store, 10 with no body text) is read through AppleScript, which downloads
  it. A blank `text/plain` part no longer hides the HTML body, there and in the
  body index.
- **HTML-to-text runs in linear time.** Its regexes rescanned the rest of the
  input from every `<` without a `>` and every unclosed `<style>`/`<script>`:
  20,000 `<script`s took 1.6 s and it grows with the square, so one hostile
  spam message could hold the body index build for hours. Every scan now moves
  forward only, openers sharing one distant `>` included. The output is
  unchanged: a test checks it against the old regexes on 10,000 random tag-soup
  inputs, and another counts the characters scanned on hostile input (at most
  about 3 per input character).
- **Body search finds what a "contains" search finds wherever a word begins.**
  The last word of the text matches as a prefix when the text ends inside it
  (`invoice` finds `invoices`; a Korean word finds itself with a particle
  attached; `invoice ` with a trailing space doesn't). Text the word index can't
  match faithfully — no letters or digits (`@`), or Chinese, Japanese, Thai,
  Lao, Khmer or Burmese, written without spaces between words — reports the
  account as not searched, with the reason, instead of as no match.
- **Body index: one bad file stops nothing and isn't counted as searched.** A
  message file that can't be read (no permission, an I/O error) or that makes
  the parser throw was marked indexed (searched, no match) or failed the whole
  batch, every retry. It is now recorded as unreadable — counted in a search's
  coverage (`3 that couldn't be read`) and in `doctor`, with the error code in
  `lastError` — and read again on the next full walk. A file that vanished
  before it was read drops its row. The index layout is now v4 (that new state);
  a v3 index from 2.20.46 is upgraded in place, without a rebuild, and every
  message it marked indexed without a body is read again, so the ones it
  couldn't read stop being a silent "no match" (11 of 21,933 on the test
  store). A 2.20.46 instance reports a v4 index as being rebuilt rather than
  miscounting it.
- **Body index: only Mail's message files are indexed.** An attachment saved
  as `…/Attachments/…/123.emlx` was indexed as message 123; only files in a
  `Messages` folder count now.
- **Body index: a search's catch-up never parses a file over 1 MB**; the build
  does, so the search keeps to its 50 ms.
- **Body index: until the first walk has finished**, messages it hasn't reached
  are reported as not indexed yet, not as not downloaded.
- **Body index build process (follow-ups from the review of
  [#354](https://github.com/sweetrb/apple-mail-mcp/pull/354)).**
  - File events handed to a build process that stops before reporting them
    done (a crash, a stall, a failed step) are no longer dropped until the next
    timed walk: a walk is asked for at once.
  - After a failed step the background loop waits at least 5 s before trying
    again; a walk that was due could otherwise retry every millisecond.
  - On Electron's Node the build runs on the main thread: the build process
    gets an empty environment, and without `ELECTRON_RUN_AS_NODE` a fork of
    that binary starts the app.
  - The start message carries the bundle file's identity (device, inode, size
    and mtime) as the server loaded it, so a build process started from a
    bundle an update replaced refuses to run, whatever its version number,
    and the server builds with its own code instead.
  - The build process is started with `--disable-warning=ExperimentalWarning`,
    so Node 22–24 don't print the `node:sqlite` warning into the server's log
    on every build.

## [2.20.47] - 2026-10-30

### Changed

- **The opt-in body index builds in a short-lived child process, and gives the
  memory back.** Follow-up to
  [#353](https://github.com/sweetrb/apple-mail-mcp/pull/353). With
  `APPLE_MAIL_MCP_BODY_INDEX=1`, walking the Mail store and parsing `.emlx`
  files no longer run in the server: the writer forks its own bundle
  (`build/index.js --body-index-builder`) when there is such work and stops it as
  soon as it reports it has caught up. The writer lock, the FSEvents watcher and
  the cheap work (applying file events, a search's catch-up) stay in the server.
  - **Memory.** On a 21,924-message store the server's physical footprint stays
    at the flag-off level through the first build and after it (68 MB; flag off
    66–68 MB), instead of peaking at 291–309 MB and holding 212–274 MB until
    restart. The build process itself peaks at 306–330 MB RSS and exits when it
    has caught up. While it runs, server and build process together use more
    than the in-process build did (420–444 MB vs 324–335 MB RSS), because the
    build process loads the whole server bundle; all of it is returned when it
    exits.
  - **Responsiveness.** The server's main thread no longer runs the build's
    slices: MCP `ping` p95 during a build went from 46–49 ms to 0.3 ms.
  - **Why not a `worker_thread`.** Measured first: a terminated worker's V8
    heap pages stay in the process (114 MB of worker garbage was still there
    30 s after `terminate()`, with or without `--no-memory-pool`, on Node 26.5
    and 26.13), so a worker fixes the latency but not the memory.
  - **One writer at a time.** While the build process runs it owns the index's
    writes; the server hands it file events instead of writing them. Every write
    transaction is now `BEGIN IMMEDIATE` under `busy_timeout`, so the rare
    overlap waits instead of failing with `SQLITE_BUSY`.
  - **Never outlives the server.** The build process gets an empty environment
    (the index path and store directory come over IPC), no Node flags but
    `--experimental-sqlite` when the server has it, and a discarded stdout, so
    nothing it prints can reach the MCP stream. It exits when its IPC channel
    closes or when it is orphaned (`ppid` 1), and never holds the writer lock.
    With no `TMPDIR`, its SQLite connection keeps temporary files in memory
    rather than in the shared `/var/tmp` (the server's does too).
  - **Failures don't stop the index.** A build process that crashes, fails a
    step or stops responding (it reports every 5 s; nothing for 60 s and it is
    stopped) is noted in `lastError` and `doctor` and started again after 5 s,
    then at the walk interval while it keeps failing; a search never waits on
    it. One that can't start, can't read a Mail store the server itself can
    read, or runs other code than the server (its files were updated on disk
    while the server ran; the two compare a protocol and schema number) is
    noted, and the build runs on the server's main thread as before — for an
    hour, then a build process is tried again. A store the server can't read
    either is not blamed on the build process. `doctor` reports where the build
    runs and whether it is running.
  - **Full Disk Access.** The build process is the same Node binary, forked by
    the server, so macOS attributes its file access to the same responsible
    process as the server's — verified on a host-launched server (Claude Desktop
    launches it through its `disclaimer` helper, which makes the server its own
    responsible process).

### Fixed

- **Body index: a walk that can't list the Mail store fails instead of reading
  it as empty.** Before, losing access to the store's root (Full Disk Access
  revoked, the store moved) let the walk finish with no files and drop every
  indexed message; now the walk fails, the error is noted, and nothing is
  dropped.
- **Body index: a walk requested by a coalesced file event or a renamed mailbox
  is no longer lost** when the build stops before finishing it; it is asked for
  again.

## [2.20.46] - 2026-10-30

### Added

- **Opt-in local body index: body search for AppleScript-only accounts.** With
  `APPLE_MAIL_MCP_BODY_INDEX=1` on top of `APPLE_MAIL_MCP_ENVELOPE_INDEX=1`,
  `search-messages` answers `body` queries for accounts with no IMAP config from
  a local SQLite FTS5 index of the `.emlx` files Mail already keeps on disk,
  instead of reporting those accounts as not searched. The body match runs in
  the same query as the header filters, against the index attached read-only.
  ([#349](https://github.com/sweetrb/apple-mail-mcp/issues/349))
  - **Never a false empty (#346).** Every message in the searched scope that
    the index could not read in full — not downloaded, not indexed yet, only
    headers downloaded, or over the 25 MB cap — is counted, and the result is
    `partial: true` with `notSearchedMailboxes`, e.g.
    `Google / * (1,234 messages not downloaded)`, even when there are hits. An
    unreadable index, a file that isn't ours, or a schema mismatch reports the
    account as not searched, with the reason.
  - **Privacy.** Contentless FTS5 (`content=''`): only the token index is
    stored, never a second copy of any body. The directory is created `0700`;
    the database, its `-wal`/`-shm` and the writer lock are `0600`. Default
    location `~/Library/Application Support/apple-mail-mcp/body-index.db`
    (`APPLE_MAIL_MCP_BODY_INDEX_FILE` to move it).
  - **Our file only.** The index is stamped with `PRAGMA application_id` and
    `user_version`. A file at the index path without our application id is
    never modified or deleted. One of ours that is damaged or has an older
    layout is rebuilt by the writer, and the rebuild is noted in `doctor`.
  - **One writer per index file.** Several server instances share the file;
    the first takes an OS-released lock and is the only one that walks,
    watches and writes. The others attach it read-only and take over when it
    exits or crashes. A reader never rebuilds.
  - **Kept current by FSEvents plus a full walk.** A recursive `fs.watch`
    makes new mail searchable within seconds; a full walk every 10 minutes
    (5 without a watcher, and at once after a coalesced event, a renamed
    mailbox or a watcher error) is the guarantee. The walk compares
    `(path, size, mtime)` and only parses changed files.
  - **Bounded work.** Walking and indexing run in 50 ms slices with 100 ms
    pauses, on `unref()`'d timers, and stop on shutdown. A search never waits
    for the build: it indexes queued file events for at most 50 ms, then
    answers with the coverage it has.
  - **`doctor`** reports the body index: path, writer or reader, watcher,
    coverage, last full walk, last rebuild and last error.
  - Off by default and inert when off: no file, watcher or timer. Turns itself
    off with a diagnostic on Node < 22.5 (no `node:sqlite`) or a SQLite without
    FTS5 `contentless_delete`.

## [2.20.45] - 2026-10-30

### Changed

- **Inbox searches and lists reuse the receiving-server lookup while mailbox
  names remain cached.** Both values expire together after 60 seconds and are
  discarded on mailbox-structure changes. Failed or empty host reads are retried;
  an expired Gmail identity is not reused when the next lookup fails, so an
  unreadable host still keeps the request scoped to the literal Inbox.

## [2.20.44] - 2026-10-30

### Fixed

- **Inbox lookups no longer classify Proton or other providers as Gmail merely
  because they expose an All Mail folder.** Search, list, and recent-message
  statistics now require a Gmail receiving-server host before applying the
  existing All Mail workaround. Other providers retain their literal Inbox;
  an unavailable host does not broaden the requested mailbox scope.
- **Scoped message reads distinguish a missing account from a missing mailbox.**
  A nonexistent explicit account now names the account in the error and directs
  callers to `list-accounts`, without a fallback scan. Stale remembered accounts
  retain their existing bounded lookup behavior.

## [2.20.43] - 2026-10-29

### Fixed

- **Replies and forwards can target the numeric ID's source mailbox explicitly.**
  Pass `account` and `mailbox` together to bind the original read and Mail's
  compose target to that source. Missing or ambiguous scopes fail without a
  cross-mailbox fallback; Mail composition also checks the original Message-ID
  again before creating a composer. Scoped SMTP checks its From address against
  the selected account. `imap:` IDs retain their encoded scope and reject the
  extra fields. Unscoped calls retain the remembered-location and bounded-scan
  strategy, but an ambiguous remembered account or mailbox now stops without
  falling back to a scan.
- **Native composition tolerates delayed editor accessibility state.** The
  marked composer window, subject, and body are re-observed briefly as Mail
  publishes them; missing or ambiguous targets still stop without inserting or
  sending. Failure diagnostics identify which part was missing or ambiguous.

## [2.20.42] - 2026-10-29

### Fixed

- **Unscoped `search-messages` / `list-messages` / `get-thread` no longer report a confirmed
  empty result when Mail never answered the account-list request** (#346, reported by
  @ToxicalNoob3062). With a cold account cache and Mail busy, the account read timed out, the
  per-account loop ran zero times and the result stayed `partial: false` — indistinguishable
  from "no such mail". Both paths (the AppleScript-only loops in the manager and the
  prefer-IMAP merge in the tool layer) now use `listAccountsChecked()`; on a failed read the
  result is `partial: true` with `* / *: could not list accounts (<error>)` in
  `notSearchedMailboxes`, so the existing partial-coverage warning appears.

## [2.20.41] - 2026-10-29

### Added

- **Opt-in Envelope Index search for AppleScript-only accounts** (#342). With
  `APPLE_MAIL_MCP_ENVELOPE_INDEX=1`, `search-messages` answers an account's header
  search (`query`, `from`, `subject`, read/flagged state, dates, mailbox) from Mail's
  on-disk Envelope Index, opened read-only, instead of an AppleScript scan, so large
  mailboxes are searched completely instead of skipped. Gmail label mailboxes such as
  INBOX are resolved through the index's labels table. Date-only `dateFrom`/`dateTo`
  are read as local days. Needs Full Disk Access for the server's Node runtime; off by
  default.
- With the same switch, `get-message` reads a numeric id's `.emlx` file directly,
  avoiding the `whose id is` lookup that times out on very large mailboxes.
- `search-messages` reports which backend answered in `structuredContent.backend`
  (`"envelope-index"`, `"applescript"`, or `"mixed"` with per-account
  `backendByAccount`), and names it on the summary line while the index is enabled.

### Changed

- Anything the index can't answer completely falls back to the existing AppleScript
  path: a `flagColor` filter, an unknown or ambiguous mailbox, an unreadable index (no
  Full Disk Access), an unrecognised schema, or a corrupt, truncated or locked
  database. A `get-message` miss on disk falls back the same way. With the switch off,
  behaviour and output are unchanged.

## [2.20.40] - 2026-10-29

### Security

- **`body-parser` floor added at 2.4.0** for GHSA-27r3-jxmh-p828 (high). Reached through
  `@modelcontextprotocol/sdk` → express, the HTTP transport this stdio server never enters, so
  exposure is near-zero. 2.4.0 was published 2026-10-22 and floored once the 7-day
  `minimumReleaseAge` soak cleared; no `minimumReleaseAgeExclude` was used.
- **`@hono/node-server` exact pin `2.0.10` replaced by the two-sided floor `>=2.1.3 <3`** for
  GHSA-rmxm-3fg6-px4f (moderate: `serveStatic` double-decode, fixed in 2.1.3). An exact pin is a
  ceiling and had held the tree on the vulnerable version. Same reachability as above.

## [2.20.39] - 2026-10-28

### Security

- **`qs` floor raised to 6.16.1** for GHSA-6pq8-jhm2-2vcw (medium: `qs.stringify` with
  `arrayFormat: 'comma'` throws an uncaught TypeError on array elements carrying a
  non-callable own `toString`). Reached through `@modelcontextprotocol/sdk` → express, the
  HTTP transport this stdio server never enters, so exposure is near-zero. 6.16.1 was
  published 2026-10-14, past the 7-day `minimumReleaseAge` soak. Clears Dependabot alert #48.

## [2.20.38] - 2026-10-28

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.37] - 2026-10-27

### Fixed

- Native composition preserves ordinary image and file clipboard contents
  instead of rejecting snapshots over 256 KiB. Snapshot, subprocess-output,
  and restoration limits now share a bounded in-memory budget. Oversized or
  unreadable data still stops composition before clipboard mutation, and a
  newer clipboard owner is never overwritten.
- Native insertion focuses the editor's interior rather than its top-left
  corner, avoiding Mail's floating Siri writing control. The verified body
  must still own keyboard focus before any paste.
- Native-editor drafts use the save-confirmation guard introduced in 2.20.35.
  New messages, replies, and forwards close only after a fresh draft ID appears;
  an unconfirmed save leaves the composer open and reports failure without retrying.

### Added

- Opt-in `composition: "native-editor"` on send, draft, reply, and forward tools.
  New prose is inserted through Mail's visible editor, preserving native
  signatures and reply history without assigning the AppleScript body property.
  The operation verifies the composer, sender, recipients, focus, and insertion;
  failures stop without retrying or changing transports. Existing macOS
  Accessibility and Automation permissions are required.
- Preserve the clipboard during native insertion, with a parent-held recovery
  snapshot for an interrupted editor process. Clipboard data stays in memory.

### Changed

- Generic MCP resource discovery no longer enumerates Mail accounts or
  mailboxes. Explicit resource reads remain available.

## [2.20.36] - 2026-10-27

### Security

- Raised the `fast-uri` override floor from `>=3.1.7 <4` to `>=3.1.9 <4`,
  clearing four Dependabot alerts: #41
  ([GHSA-333x-w4r6-6crp](https://github.com/advisories/GHSA-333x-w4r6-6crp),
  low), #42
  ([GHSA-wjr9-j795-jxcr](https://github.com/advisories/GHSA-wjr9-j795-jxcr),
  medium), #43
  ([GHSA-xhq7-xmqj-769h](https://github.com/advisories/GHSA-xhq7-xmqj-769h),
  low), and #44
  ([GHSA-w74x-v6f9-j3xg](https://github.com/advisories/GHSA-w74x-v6f9-j3xg),
  medium) — all fixed in `fast-uri@3.1.9`. `3.1.9` published
  2026-10-19T23:06Z; deferred until this repo's 7-day `minimumReleaseAge`
  supply-chain soak cleared on 2026-10-26T23:06Z. `fast-uri` is reachable in
  the shipped bundle (via `ajv`), so `build/index.js` was rebuilt.

## [2.20.35] - 2026-10-26

### Fixed

- **`reply-to-message` and `forward-message` with `send: false` could lose the
  draft while reporting success** (#312 follow-up). Their compose objects are
  visible even `without opening window`, so they had the same race 2.20.34
  fixed for `create-draft`: `save` returns before the draft is committed, and
  the `close` straight after it discarded it. Live, 1 of 6 reply drafts and 3
  of 6 forward drafts vanished. Both now close only after the save has landed
  in Drafts, as `create-draft` does. 12 of 12 were kept live, half of them
  replacing an existing draft of the same message.
- **2.20.34's save confirmation now looks for a new draft id, not a higher
  count.** Once a reply's sender is set, Mail autosaves it before the explicit
  `save`, which then replaces that draft under a new id, so a count of drafts
  with the subject never grows. A draft id that was not in Drafts before the
  save covers both that case and a fresh compose.

## [2.20.34] - 2026-10-26

### Fixed

- **A draft deleted after `create-draft` no longer comes back** (#312). The
  AppleScript compose built the draft as an invisible outgoing message, which
  no `close` or `delete` releases: it stayed in Mail's `outgoing messages`
  until Mail quit, and autosaved into Drafts again after the user (or an
  agent) had deleted the draft. `create-draft` now composes visible, like
  `send-email` already did, so closing the compose releases it. The visible
  compose window flashes for a fraction of a second and does not take focus.
  A wrong-account draft refused by the sender guard is now discarded for real
  too, instead of lingering to be autosaved later.
- `create-draft` now closes the compose only after the draft is in Drafts. On
  a visible compose, `save` returns before the draft is committed, and an
  immediate close discarded it while the tool still reported success (2 of 5
  drafts lost in live testing; 11 of 11 kept with the wait). If Mail does not
  confirm the draft within 10 seconds, the call fails and the compose window
  is left open so the draft is not lost.

## [2.20.33] - 2026-10-26

### Added

- Distribute a standalone Codex plugin archive with the bundled server, so the
  plugin installs without fetching a runtime from npm. CI builds and verifies
  it, and the release job attaches the archive to the matching GitHub release
  only after confirming the tag resolves to the packaged commit. Optional — the
  npm-pinned marketplace install is unchanged (#334, @jjoanna2-debug).
- Ship a portable Codex plugin manifest (`codex/plugin.json`) and typed stdio
  MCP configuration (`codex/mcp.json`) beside the existing compatibility
  layout; release sync now updates both runtime pins, with parity tests (#334).
- `scripts/package-codex-plugin.mjs --icon <png>` embeds local artwork in a
  personal build; the standard archive is unchanged (#334).
- `scripts/render-authored-body.mjs`, shipped in the npm package: renders
  authored prose as inherited-size HTML for hosts that compose through Mail's
  native editor. The server does not call it (#333, @jjoanna2-debug).

### Documentation

- Skill: an **optional** native-editor workflow for hosts that provide computer
  control, preserving configured signatures and native reply quotation. The
  existing `send-email` / `create-draft` / `reply-to-message` /
  `forward-message` guidance remains the default (#333, #334).
- `docs/NATIVE-COMPOSITION.md`, plus Codex update/migration notes in
  `docs/CODEX-SETUP.md` (#333, #334).

## [2.20.32] - 2026-10-26

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.31] - 2026-10-25

### Fixed

- Stop reply drafts and sends when the original source or text cannot be read,
  instead of silently omitting the quoted message. Preserve lookup diagnostics
  and recover numeric-message reply text from raw MIME when Mail.app's decoded
  content is unavailable. Genuinely empty original text remains supported.

## [2.20.30] - 2026-10-24

### Fixed

- Stop mail merge before sending when selected SMTP credentials or configuration
  cannot be resolved, instead of silently switching to Mail.app. Report the
  selected transport in attempted-batch results, including complete failures.
- Let mail merge explicitly select SMTP or AppleScript and honor allowed SMTP
  sender overrides. Reject ambiguous SMTP account labels and unapproved senders
  before sending the batch.
- Reject a bare Mail.app account label on explicit SMTP single-message sends
  instead of silently sending from the configured SMTP identity.
- Make setup diagnostics distinguish SMTP configuration from authenticated
  delivery, and describe the existing best-effort IMAP Sent-folder copy.
- Preserve literal dollar sequences in personalized SMTP and Mail.app messages.
- Retain Bcc recipients in the author's saved IMAP draft and Sent-folder copy,
  while keeping the delivered message's Bcc header hidden.
- Clarify account-label routing and quoted-body limitations in the tool
  description and bundled Apple Mail skill for Codex and other hosts.

### Documentation

- README Tool Reference: document `send-serial-email`'s new `transport` parameter
  and returned `transport`, and `send-email`'s account-label routing and
  explicit-SMTP label rejection (#329).

## [2.20.29] - 2026-10-24

### Security

- **Upgrade Zod to `^4.6.6`** to address GHSA-mrhx-c7xc-m3w5. Preserve the
  existing tool input/output JSON Schema contracts, integer validation, and
  string-valued template records across the Zod 4 migration. The dependency
  retains the repository's seven-day minimum release age.

## [2.20.28] - 2026-10-23

### Security

- **`ip-address` floor raised to `>=10.7.4 <11`** (Dependabot alert #39, medium). The
  tree carried 10.7.2/10.7.3 duplicates inside the vulnerable range, and the fix ships in
  the bundle (reached via `@modelcontextprotocol/sdk` and `imapflow` → `socks`).
- **`vitest` / `@vitest/coverage-v8` raised to `^4.1.12`**, pulling `@vitest/mocker`
  4.1.12 (alerts #37/#38, medium). Dev scope only; `@vitest/mocker` is an exact-version
  dependency of vitest, so it moves with vitest rather than through an override.

## [2.20.27] - 2026-10-23

### Fixed

- **`resolveById` no longer discards an explicit account-only hint in favor of a
  remembered location in a different account (#319).** `get-message`,
  `get-message-headers` and the content/source reads accept `account` without
  `mailbox`; previously that hint was dropped the moment an `idLocationIndex` entry
  existed for the id, even when the remembered entry pointed at a different account —
  and since numeric ids are per-mailbox counters, an unrelated message there could
  answer to the same number and be returned silently. A remembered location is now
  used only when its account matches an explicitly supplied `account`; otherwise the
  hint falls through to the already-correct account-scoped scan (the recovery path
  added by #315), not to a fabricated "explicit" hit.

## [2.20.26] - 2026-10-22

### Fixed

- **SMTP sends no longer leave two copies in a Gmail Sent mailbox.** The best-effort
  Sent-folder copy (#220) was APPENDed unconditionally, but `smtp.gmail.com` already
  files every submitted message into `[Gmail]/Sent Mail`, so each `send-email`,
  `reply-to-message` and `forward-message` over SMTP produced a duplicate with the same
  Message-ID. Before appending, the Sent mailbox is now searched for the message's
  Message-ID; when it is already there nothing is appended, and the result reports
  `sentCopy: true` plus the new optional `sentCopyAlreadyFiled: true`. Gmail files its
  copy asynchronously, so on a Gmail IMAP/SMTP host the search is retried for up to ~3 s
  before falling back to appending; other hosts get one check. A message with no
  Message-ID, or a failed search, still appends (a duplicate beats a missing copy).
- The Sent-folder copy now carries the same `Date:` header as the delivered message;
  it was composed after the send and so was stamped seconds later.

## [2.20.25] - 2026-10-21

### Security

- Raised the `vite` floor to `>=8.2.4 <9` (dev-only, via vitest/@vitest/coverage-v8;
  not in the shipped bundle), closing GHSA-r825-w8mm-5pxw (medium, alert #36),
  GHSA-587h-7wmj-h5pm (high, alert #35), and GHSA-698v-4r3x-3vcv (medium, alert #34).
  vite is reached only as a peerDependency with no real dependency edge, so a
  `pnpm-workspace.yaml` overrides range doesn't force pnpm to re-resolve it off the
  stale 8.2.1 — it is pinned as an explicit devDependency range instead, which
  resolves correctly (landed on 8.3.4).

## [2.20.24] - 2026-10-21

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.23] - 2026-10-19

### Security

- **The outbound attachment read policy now treats app state under a user `~/Library`
  as protected.** `resolveAttachmentReadPath` refused hidden segments, four credential
  roots and `Application Support/*/config.json`, and allowed the rest of the home
  directory. It now also refuses anything under a user Library except iCloud Drive and
  CloudStorage, unless `APPLE_MAIL_MCP_ATTACHMENT_READ_ROOTS` names a root for it (a root
  that holds the whole home directory never lifts the rule). Both the canonical path and
  the path as given are judged, so a hidden symlink to an ordinary file is refused too.
  A Library is recognised at the top of the boot volume, of a volume under `/Volumes` and
  of `/System/Volumes/Data`, and the filesystem root is no longer an allowed root. The
  function keeps its signature.

## [2.20.22] - 2026-10-19

### Performance

- **`list-messages`, `search-messages` and `get-unread-count` recomputed every
  mailbox's path on every call** (#311, @JaumeAP), even though the mailbox list
  itself is already cached for 60 s. Working out one mailbox's path walks
  `container of` up the tree — several Apple events each — and
  `mailboxLookupFragment` did that for every mailbox until one matched, so an
  iCloud account with 119 mailboxes spent ~12 s per call just finding the
  mailbox it had been asked for. `mailboxLookupFragment` now takes an optional
  `hintIndex`: the position the target holds in the cached path list, which is
  built by walking the account's `mailboxes` in order and so corresponds
  directly to a position in that collection. The mailbox at that position is
  checked first, by path, and the full walk runs only if the path does not match
  — i.e. only when the list changed since it was cached. A stale or
  out-of-range hint is harmless: the path check rejects it and the walk runs as
  before, just no faster.

  Measured on a read-only iCloud account with 119 mailboxes: `list` 10 rows
  (2nd call) 12.9 s → 1.7 s; `list` 50 rows 19 s → 7.7 s; `list` 200 rows 42 s
  → 30 s; first call of a process 24.7 s → 13.5 s. The remaining ~150 ms per row
  is the row loop, not touched here. An account with few mailboxes gains little,
  and the first call after the cache expires still pays the path listing.

## [2.20.21] - 2026-10-19

### Fixed

- **`save-attachment` could write a different message's attachment** under the
  name the caller asked for, and **`list-attachments` could answer for the wrong
  message** — including reporting "no attachments" for a message that has them
  (#310, @JaumeAP). Both walked every mailbox of every account and took the
  **first** message whose numeric id matched. Mail.app numbers messages per
  mailbox, and a label store (Gmail, iCloud) repeats one id across `INBOX`,
  `Important` and `All Mail`, so the first hit could be a different message than
  the one the caller listed. Both tools now resolve the message through the same
  guarded `resolveById` path the read tools already use — the mailbox the id was
  listed from when known, else the bounded scan that skips very large mailboxes
  and stops at its time budget — and **refuse** an id that several mailboxes
  hold instead of acting on an arbitrary copy. `save-attachment` then saves from
  the resolved mailbox via `scopedByIdScript` and remembers the location; an
  ambiguous id saves nothing. `list-attachments` leads a found message's list
  with a marker, so a message with genuinely no attachments is not mistaken for
  a lookup miss and still reaches the MIME fallback. An id the lookup cannot
  locate, with no reason to report, still falls back to the previous
  whole-account script, so behaviour for an unlocated id is unchanged.

### Documentation

- README: `list-attachments` and `save-attachment` now document the guarded
  by-id resolution and the ambiguous-id refusal, which previously applied only
  to the read tools.

## [2.20.20] - 2026-10-19

### Fixed

- **A failing `flag index` getter dragged every other row property down the slow
  per-message path** (#309, @JaumeAP). The flag colour added in #286/#289 was
  bulk-read inside the same `try` as id/subject/sender/date/read/flagged, so on
  an account type where `flag index of _msgs` throws, the whole bulk read was
  abandoned and all six properties fell back to one Apple event each, per row.
  `flag index` now gets its own `try` and `_flagBulkOK` flag — the same
  individually-guarded pattern already used for `date sent` — and the colour
  degrades on its own: bulk, then a per-message read, then `-1`.
- **The IMAP colour filter could exceed the server's command-line limit**
  (#309, @JaumeAP). `filterUidsByColor` put every FLAGGED-search candidate UID
  into a single flags-only `FETCH`, and a few thousand UIDs pass the 8 KiB line
  limit that Dovecot-style servers keep as a floor. The FETCH now goes in slices
  of 500 UIDs; the caller's search-result ordering is still preserved.

## [2.20.19] - 2026-10-19

### Fixed

- **A by-id lookup given an `account` but no `mailbox` still scanned every
  account** (#308, @JaumeAP), plus the local "On My Mac" mailboxes, instead of
  honouring the account the caller named. The unscoped AppleScript walk now
  takes that account and skips the others — and skips the local store, which
  belongs to no account — so `get-message` / `get-message-headers` with only an
  `account` do a fraction of the work. An `account` that matches nothing now
  fails with `Account "<name>" not found — check the name with list-accounts.`
  instead of the misleading "message not found" that an exhaustive miss
  produced. A lookup with no account, or with both an account and a mailbox, is
  unchanged.

## [2.20.18] - 2026-10-19

### Fixed

- **Encoded attachment filenames were returned as raw encoded text** on the MIME
  fallback path (#307, @JaumeAP). `extractFilename` matched `filename=` /
  `name=` with a regex that could not see RFC 2231 parameters (`filename*=`,
  `filename*0*=` continuations, `charset'lang'%XX`) or RFC 2047 encoded words
  (`=?UTF-8?B?...?=`, `=?ISO-8859-1?Q?...?=`), so a name like
  `filename*=UTF-8''caf%C3%A9.pdf` surfaced verbatim instead of `café.pdf`.
  Header parameters are now parsed quote-aware (a quoted `;` no longer splits a
  value) and both encodings are decoded, with the charset honoured and a UTF-8
  fallback for an unknown label.
- **A `cid:` reference matched as a substring**, so an inline part was
  misclassified as embedded rather than as a real attachment (#307, @JaumeAP).
  The HTML was searched for the literal text `cid:<id>`, which meant `cid:logo`
  matched inside `cid:logo2`, and a percent-encoded reference (`cid:logo%40x`
  for Content-ID `logo@x`) was missed entirely. References are now parsed as
  whole tokens — ending at a quote, whitespace, bracket or parenthesis — then
  lower-cased and percent-decoded before being compared against the part's
  Content-ID. An inline part nothing refers to is still treated as a file. The
  HTML bodies are now also decoded lazily, only when a named inline part with a
  Content-ID actually requires the reference set.

## [2.20.17] - 2026-10-19

### Fixed

- **`hasAttachments` was `false` on every AppleScript row** of `search-messages`
  and `list-messages` (#305, @JaumeAP), even for messages `list-attachments`
  happily listed. Two causes: `buildMessageRowLoop` read `mail attachments` as a
  bulk property of the message list (`mail attachments of _msgs`), which returns
  an empty list on current macOS — measured against a real Mail.app, six messages
  whose per-message counts were 1, 4, 2, 2, 0, 2 gave a bulk list of count 0 — so
  the row loop errored inside its own swallowing `try` and left `false`; and
  `search-messages` never passed `withAttachments` to any of its three row loops,
  so it never read attachments at all. Both paths now count `mail attachments`
  per message, and only for the rows actually returned (after the limit, offset,
  date-range and dedup checks), so the cost is one Apple event per emitted row.
  The IMAP route is unaffected — it reads BODYSTRUCTURE.

## [2.20.16] - 2026-10-17

### Fixed

- **AppleScript compose could silently drop attachments** (#293, @markitwecode).
  `create-draft`, `send-email`, `reply-to-message` and `forward-message` issued
  `save`/`send` straight after `make new attachment`, which returns before Mail.app
  has loaded the file, so the message could lose some or all of its files while the
  tool still reported success (seen against an Exchange account: 3 requested files
  saved as 2, then 0, on identical calls). Compose scripts now poll the attachment
  count until every file is present (bounded at 15 s), pause 1 s, and only then
  save or send; scripts without attachments do not wait. `create-draft` now also
  saves and closes the draft explicitly instead of leaving it to Mail's autosave,
  so the draft is in Drafts when the tool returns.

## [2.20.15] - 2026-10-17

### Fixed

- **`reply-to-message` / `forward-message` (AppleScript path) answered from Mail's
  default sending account** (#294, @JaumeAP), not from the account the message
  arrived in: neither `reply … without opening window` nor `forward … without
opening window` sets a sender. The sender is now the address of the original's
  to/cc recipients that belongs to the account the message sits in — or, for a
  message you sent, its own From address — else that account's first address. It
  is read back before the reply or forward is saved or sent, and a mismatch deletes
  it and returns an error, as for `send-email` (2.20.13). An account with no
  address is an error instead of a silent fallback to Mail's default. A message in
  an "On My Mac" mailbox has no account: its recipients are matched against every
  enabled account, and with no match the sender is left to Mail, as Mail's own
  Reply does.

## [2.20.14] - 2026-10-17

### Fixed

- **`list-attachments` returned nothing for a message Apple Mail composed itself**
  (#295, @JaumeAP),
  although the message carried its file and `save-attachment` by name worked. Two
  defects stacked. (1) The AppleScript attempt read `name`, `MIME type` and
  `file size` with no guard; `MIME type of att` throws "AppleEvent handler failed"
  for those attachments and the one throw discarded the whole list. Each property
  is now read in its own `try`; an unreadable type or size degrades to
  `application/octet-stream` / `0`, and only a missing name drops the entry.
  (2) The MIME fallback skipped every `Content-Disposition: inline` part, but Apple
  Mail writes the files it attaches as `inline` (with a `filename`). A part is now
  left out only when the HTML body embeds it with `cid:<its Content-Id>`; a logo the
  HTML points at is still skipped, an attached PDF or photo is listed.

## [2.20.13] - 2026-10-16

### Fixed

- **`send-email` / `send-serial-email` / `create-draft` (AppleScript path) could
  send from the wrong account while reporting success.** `account` was passed
  straight to `set sender to`, which Mail.app silently ignores for anything that
  is not a configured address — an account _name_ like `me@gmail`, a typo — so
  the message went out from Mail's default account. `account` is now resolved to
  one address of an enabled account (name or exact address), the compose script
  reads `sender` back before sending, and a mismatch deletes the message and
  returns an error instead of sending. The sender actually used is returned as
  `from`, with or without `account`. `list-accounts` structured output now also
  carries every address of each account (`addresses`). Two enabled accounts that
  share one address are not distinguished: the guard checks the address Mail
  will put in `From:`, not which account's server sends it.

## [2.20.12] - 2026-10-14

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.11] - 2026-10-14

### Fixed

- **An unscoped `flagColor` search (no `mailbox`) could time out and miss real
  matches on large accounts** (#286 follow-up, @j5pu). 2.20.10's `flagColor`
  filter sent a compound `$MailFlagBit0/1/2` NOT/OR keyword clause to the IMAP
  server; on iCloud that clause cost a near-linear scan of each mailbox even
  ANDed with `FLAGGED`, so one or two huge mailboxes (255k/794k messages)
  burned through the whole shared 45s search deadline before the other ~30
  mailboxes — including the one holding the actual match — were ever reached.
  Reported live: `partial: true` with every large mailbox in
  `timedOutMailboxes`, and a known orange/yellow match returned 0 results.
  The server-side query is now `FLAGGED` alone (confirmed fast by the
  reporter), with the exact color decided client-side from the flags every
  row fetch already carries — no extra round trip, and every mailbox in the
  fan-out gets a chance to be searched. Scoped (`mailbox` given) searches are
  unaffected either way; this only changes the unscoped, large-account case.

## [2.20.10] - 2026-10-13

### Added

- **`search-messages`/`list-messages` now report a message's flag color, and
  `search-messages` can filter by it** (#286, thanks @j5pu). Flag colors could
  be SET since 2.10.0 (`flag-message`/`batch-flag-messages`, `color`) but never
  read back or searched, so they couldn't be used as cross-mailbox labels: tag
  a set of messages one color, then later ask for exactly that set, without
  moving anything into a dedicated folder.
  - Rows from both backends now carry `flagColor` (the palette name — red,
    orange, yellow, green, blue, purple, gray) whenever a message is flagged
    with an explicit color; omitted for an unflagged message or one flagged
    with Mail's plain default (no color chosen). The IMAP route had already
    been computing a raw `flagColorIndex` internally since 2.19.x — it just
    never reached a caller in friendly form; `flagColorIndex` stays for
    back-compat alongside the new `flagColor`.
  - `search-messages` gains a `flagColor` input filter, accepting the same
    palette as `flag-message` (`grey` also accepted). Over IMAP this compiles
    to a single `imapflow` `SearchObject` — most colors need 2-3
    `KEYWORD`/`UNKEYWORD` `$MailFlagBit0/1/2` conditions ANDed together, which
    a plain query object can't express directly (it can carry only one
    `keyword` and one `unKeyword` key), so it's built as a `NOT`/`OR` of the
    negated terms (De Morgan's law). Over AppleScript it compiles to
    `whose flag index is N`. Passing `isFlagged: false` together with
    `flagColor` is rejected as contradictory.
  - **Known limitation, inherent to Apple's `$MailFlagBit0/1/2` wire encoding,
    not specific to this server:** "red" (palette index 0) sets no keyword
    bits, so over IMAP it is indistinguishable from a plain colorless flag —
    both when reading `flagColor` back and when filtering on it. The
    AppleScript route is unaffected (Mail's own `flag index` property is `0`
    for red, `-1` for none).
  - `get-message`/`get-message-headers` do not yet surface flag color — out
    of scope for this change; `search-messages`/`list-messages` already cover
    the "find my labeled messages" use case the issue asked for.

## [2.20.9] - 2026-10-09

### Fixed

- **With Mail.app quit, numeric-id reads now say so even when the running
  check itself can't run.** @j5pu retested 2.20.8's guard and found Mail
  closed still produced the plain `Message with ID "N" not found` — on
  macOS 27.2, `tell application "Mail" to get name of every account` fails
  to _compile_ (not merely execute) with `-2741` ("Expected class name but
  found identifier") when Mail.app isn't already running, because osascript
  can't resolve Mail's own classes until its dictionary is loaded. The
  `if application "Mail" is running then … end if` guard added in 2.20.8
  can't help: the whole script compiles as one unit before any line
  executes, so the compile error fires before the `if` is ever evaluated.
  `-2741` is now mapped to the same friendly "Mail.app is not responding"
  classification as every other not-running case, and the mailbox-name
  lookup a scoped read does first no longer mis-caches that failure as "this
  account has no mailboxes" (#270 follow-up, thanks @j5pu for the minimal
  `osascript` repro that pinned down the exact failure mode).

## [2.20.8] - 2026-10-09

### Fixed

Four gaps @j5pu found re-testing 2.20.7 on a store with 255k- and
794k-message mailboxes (#270 follow-up):

- **A timed-out size probe is now learned on the spot, not only when the
  walk happens to finish.** When a mailbox's `count of messages` probe hit
  its 3s cap, 2.20.7 kept walking — and Mail.app, still running the abandoned
  count, made every later event queue behind it: the next probes (which then
  also "timed out", so small mailboxes could be wrongly remembered as
  stalled), the `whose id` scans, and even the container walk that built the
  skipped mailbox's display path. The walk was then SIGKILLed at the 15s
  by-id timeout and the result recording the stall was lost, so each large
  mailbox cost at least one failed call. The scan now stops the moment a
  probe times out (error -1712), builds that entry from a prefetched name
  with no further Apple event, and returns within a few seconds, so the
  stall is always recorded. A count that fails for any other reason is
  skipped as "size unknown (count failed)" and is not remembered.
- **The learned list is persisted.** It now lives in
  `~/Library/Application Support/apple-mail-mcp/stalled-mailboxes.json`
  (`APPLE_MAIL_MCP_STALLED_MAILBOXES_FILE`), keyed by account + mailbox with
  a 7-day TTL, so a client restart no longer repeats the failed calls, and
  every server process on the Mac shares it. Writes are atomic (temp file +
  rename) and merge with other processes' entries; a missing, corrupt or
  unwritable file is treated as an empty list (the in-memory copy still
  works) and is never fatal. Delete the file to forget the list.
- **A scan that stops early now names the mailboxes it never reached**
  ("…stopped after its 9s budget before reaching: Work / Projects, Gmail
  (every mailbox), …", the first 15 named, then a count), so "not found" is
  no longer silently partial. Investigating why the budget still ran out
  after learning turned up one real cost: 2.20.7's remembered-mailbox check
  sent Mail.app two Apple events (`name of acct`, `name of mb`) per
  remembered entry for every mailbox visited. Account and mailbox names are
  now prefetched once per account and compared locally. The rest of the
  budget goes on the `whose id is` probes themselves (about 1s per 25k
  messages), so a store with many mid-size mailboxes can still exceed 9s —
  which is now stated, with the unreached mailboxes listed. Mail.app being
  busy when a lookup starts (its first, trivially cheap request does not
  answer within 3s — typically while it finishes a count an earlier call
  abandoned) now returns a clear "Mail.app did not answer" error instead of
  walking on and mislearning small mailboxes.
- **With Mail.app not running, numeric-id reads say so — and no longer
  launch it.** `get-message`, `get-thread`, `get-message-headers` and the
  other by-id reads returned a plain `Message with ID "N" not found` within
  ~2s. Their scripts — and the mailbox-name lookup a scoped read does first —
  now check `application "Mail" is running` (which does not launch the app)
  before addressing Mail.app, and return "Mail.app is not running, so
  message N could not be looked up…", pointing at `imap:` ids, which work
  without Mail.app. A remembered location is not evicted, and no fallback
  scan is attempted, when Mail.app is simply not running.

## [2.20.7] - 2026-10-09

### Fixed

- **The unscoped by-id scan no longer re-probes a mailbox that has already
  demonstrated it stalls the size-guard count** (#270 follow-up, found by
  @j5pu re-testing 2.20.6's own fix). 2.20.6 capped the `count of messages`
  probe at 3s so a slow count couldn't exhaust the whole scan budget, but
  @j5pu measured that the cap doesn't free Mail.app: Mail.app handles Apple
  events one at a time, so an abandoned count on a 794k-message mailbox keeps
  running inside Mail.app to completion regardless of the client giving up
  waiting on it, and every later probe — including on small mailboxes —
  queues behind it. The scan now remembers, for the life of the server
  process, every "Account / Mailbox" whose probe has ever timed out, and
  skips the `count of messages` call entirely for it on every subsequent
  unscoped by-id lookup (`get-message` / `get-thread` / `get-message-headers`
  / `get-raw-source`), going straight to "size unknown, previously timed
  out" with no Apple event sent to Mail.app at all. A mailbox whose probe
  returns a real count over the threshold (confirmed large, not stalled) is
  not remembered and is still probed next time, since a fast confirmed count
  carries no cost to repeat. This does not need IMAP `STATUS` or the
  connection-pool leasing work tracked separately in #276(a); it only avoids
  re-entering Mail.app for a mailbox that has already shown doing so is
  unsafe.

## [2.20.6] - 2026-10-08

### Fixed

- **The unscoped by-id scan's own size-guard probe could outlast the 15s
  by-id timeout, losing its graceful diagnostic** (#270 follow-up, found by
  @j5pu after the #278 fix shipped). `count of messages of mb` — the cheap
  probe used to skip mailboxes above `APPLE_MAIL_MAX_BYID_SCAN_MAILBOX` — is
  not reliably cheap: @j5pu measured ~5s on a real 255k-message mailbox and
  ~7s on a 794k one (three runs each). That probe runs on every mailbox the
  unscoped scan visits, including ones about to be skipped for size, so two
  or three large mailboxes in a row burned through the whole in-script
  budget before the per-mailbox check — which only fires BETWEEN
  mailboxes — ever got a chance to stop the walk, and the whole scan was
  SIGKILLed with no diagnostic. Reproduced by @j5pu in 2 of 2 runs on both
  `get-message` and `get-thread`. The probe is now wrapped in its own
  `with timeout of 3 seconds`: a count that doesn't answer in time is caught
  and treated exactly like a confirmed over-threshold mailbox — skipped, and
  named with "size unknown" rather than a real count — instead of running
  unbounded.

## [2.20.5] - 2026-10-07

### Fixed

- **One slow IMAP `search-messages` no longer blocks every other tool call
  until it finishes** (#276, reported with a precise stdio repro by @j5pu). An
  unscoped body search over 32 iCloud mailboxes ran 134–141s (Archive alone
  96s); because tool calls are serialized so they cannot race into Mail.app
  (#11), `list-accounts` sent 3s later returned after 126s, and
  `notifications/cancelled` changed nothing — the search ran to completion
  and kept the queue. Now:
  - **Cancellation is honoured.** The request's abort signal (`extra.signal`)
    reaches the handler; the IMAP mailbox fan-out stops, abandons the mailbox
    in flight by hard-closing its connection (the server drops the command,
    the pooled slot is freed, the next call reconnects — one connection
    replaced by one), starts no further mailboxes or accounts, and releases
    the queue. A request cancelled while still queued is skipped outright.
  - **A per-call deadline**, `APPLE_MAIL_MCP_SEARCH_DEADLINE_MS` (default
    `45000`, minimum `2000`), measured from the request's arrival like
    `APPLE_MAIL_MCP_STATS_DEADLINE_MS`, so time spent queued counts. On expiry
    the search returns the matches it already has with `partial: true`,
    `timedOutMailboxes` (`"Account / Mailbox"`; `"Account / *"` for an account
    never reached) and `stoppedBy: "deadline" | "cancelled"`, plus a prose
    note. AppleScript-only accounts are not started once the call is stopped
    and are reported under `timedOutAccounts`.

  Live-verified against real Gmail and iCloud IMAP: with a 5s deadline an
  all-account body search returned at 5.0s with the in-flight
  `[Gmail]/All Mail` and the two accounts it never reached listed in
  `timedOutMailboxes`, and the next search on the abandoned account succeeded
  on a fresh connection. Letting IMAP-only calls bypass the queue (option (a)
  in the issue) is **not** in this release: the IMAP connection pool keeps
  one connection per account and relies on that serialization (any error
  drops the shared connection; the idle timer can close it under a concurrent
  call), and the "IMAP" search path still reads Mail.app's account list over
  AppleScript to partition accounts. A slow search can still hold the queue
  for up to the deadline.

## [2.20.4] - 2026-10-07

### Fixed

- **A numeric id that is not where the lookup expects it no longer scans every
  mailbox until the 15s timeout** (#270, root cause found by @j5pu). When a
  numeric id missed, `get-message`, `get-message-headers`, `get-thread`'s seed
  lookup and the raw-source reads behind `reply-to-message` / `forward-message`
  and the attachment tools fell back to `messages of mb whose id is N` over
  every mailbox of every account. @j5pu timed that probe directly: ~1s on a
  25k-message mailbox, 8–17s on 255k and 10–32s on 794k, so the full scan took
  21–53s — the 2.20.3 "timed out resolving id" error was this scan, not a
  wedged bridge (`health-check` passed right after), and the draft and the
  trash were irrelevant. Earlier instant "not found" results were warm-cache
  luck. Now:
  - an explicit `account` + `mailbox` that misses returns
    `Message N not found in <account> / <mailbox>` (or that the mailbox does not
    exist) and **never** falls back to the cross-mailbox scan;
  - a remembered location that turns out stale (the message was moved, e.g. by
    another client) is evicted, and the read falls back to the bounded scan;
  - the cross-mailbox scan skips mailboxes holding more than
    `APPLE_MAIL_MAX_BYID_SCAN_MAILBOX` messages (default `50000`; `0` disables)
    — the by-id counterpart of search's `skippedLargeMailboxes` guard, set
    higher because an id probe is far cheaper than a content scan — and stops
    after a 9s in-script budget. A miss then names the mailboxes it did not
    scan and says to pass `account` + `mailbox` or use the `imap:` id;
  - a timeout of the scoped read is reported without a second 15s scan on top,
    and a timeout of the cross-mailbox scan now says it was the scan (large
    mailboxes) rather than only suggesting a wedged bridge.

  All four read-only by-id lookups (`getMessageById`, `getMessageContent`,
  `getMessageHeaders`, `getRawSource`) now go through one resolver, so the
  seven call sites 2.20.3 touched cannot drift apart again; `getMessageById`
  also gains the remembered-location fast path and the local-store walk the
  others had. `reply-to-message` / `forward-message` over SMTP now include the
  lookup's reason when the original's source cannot be read. Mutation paths
  are unchanged. Verified with unit tests only (AppleScript is mocked); no live
  Mail.app run.

### Security

- Floored the transitive `source-map-js` to `>=1.2.2 <2` (#277), clearing
  [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q)
  (high, event-loop denial of service via indexed source-map section offsets).
  Development scope only (vitest → vite → postcss, and
  `@vitest/coverage-v8` → magicast); not in the shipped bundle, which that
  change left byte-identical.

## [2.20.3] - 2026-10-07

### Fixed

- A numeric Mail.app id whose AppleScript resolution is wedged — observed
  (#270) after an AppleScript reply draft was created from it via
  `reply-to-message`/`send: false` and the original was then moved to Deleted
  Messages — hung every subsequent read (`get-message`, `get-message-headers`,
  `get-thread`, raw-source fetches) for the full 60-120s mutation timeout, with
  no diagnostic beyond a bare "Operation timed out" message. These read-only
  by-id lookups now use a much shorter 15s timeout — a plain miss or
  scoped-mailbox hit normally resolves in well under a second, so anything
  still running past 15s is already pathological — and surface a specific
  "AppleScript timed out resolving id N — Mail.app's scripting bridge may be
  wedged; try health-check" error instead of stalling silently. Mutation and
  compose paths (mark-as-read, flag, delete, move, reply, forward) are
  unchanged and still use their existing 60s timeout with no retry, since a
  retried send/move could duplicate work Mail.app already accepted. The
  underlying cause of the wedge itself is not fixed here and remains open.

## [2.20.2] - 2026-10-07

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.20.1] - 2026-10-06

### Fixed

- **`list-attachments` reported base64-encoded sizes instead of file sizes**
  (#270, reported by @j5pu). Over IMAP the size came straight from
  `BODYSTRUCTURE`, which counts a part in its transfer encoding — a 29-byte
  attachment listed as 40, 25 as 36, 14 as 20. Sizes are now the decoded byte
  count `fetch-attachment` returns: a `Content-Disposition` `size=` parameter
  wins when present; base64 parts are measured exactly from a short tail of
  each part (padding + line wrap), all in one batched `FETCH`; quoted-printable
  parts up to 64 KiB are counted exactly. A part that can't be measured gets an
  estimate (base64 within a few bytes) flagged `sizeApproximate: true`. The
  text summary now shows sub-KiB files in bytes rather than "0 KB".
- The AppleScript/MIME fallback path ignored `=` padding when sizing a base64
  attachment (29 bytes → 30) and used the encoded length for quoted-printable;
  both are now exact. Its `size=` parameter match is anchored so a
  `x-file-size=` parameter can't be mistaken for it.
- `fetch-attachment` / `save-attachment` over IMAP checked the 25 MiB limit
  against the encoded size, refusing base64 files of ~19–25 MiB before
  download; the pre-check now uses the decoded estimate (the streaming cut-off
  is unchanged).

## [2.20.0] - 2026-10-05

### Added

- **`attachments` on `reply-to-message` and `forward-message`** (#267, requested
  by @j5pu). Same schema, limits (20 items, 25 MiB each) and read roots as
  `send-email` / `create-draft` — absolute paths and/or inline
  `{filename, contentBase64}` items, mixed freely. Validated before the original
  is fetched, so an out-of-roots path fails with `send-email`'s exact error.
  Works on both transports: over SMTP the files ride the same `sendViaSmtp`
  builder `send-email` uses, so the Sent-folder copy carries them too; over
  AppleScript they are added with `make new attachment` after the reply/forward
  content is set and before `save`/`send` (inline items become `0600` temp files,
  removed afterwards), so `send: false` drafts contain them. Recipients,
  `In-Reply-To`/`References` and the quote are identical to the same call
  without attachments. Results report `attachmentCount`.
- **`inReplyTo` / `references` on `send-email` and `create-draft`** (#267), for
  callers that build recipients and quoted text themselves. Values must be
  `<id@host>` msg-id tokens; `references` defaults to `[inReplyTo]`. They are
  never silently dropped: `send-email` refuses them unless SMTP is the
  transport (Mail.app's AppleScript cannot set these headers), and
  `create-draft` composes a threaded draft with the SMTP builder and files it
  over IMAP into the account's `\Drafts` mailbox, flagged `\Draft` — refusing,
  with nothing filed, when no IMAP account can carry it.
- `send-email` over SMTP now returns the delivered `messageId`.

### Fixed

- `In-Reply-To` / `References` are pinned by tests to stay plain `<id>` tokens —
  never RFC 2047-encoded — for Message-IDs longer than 76 characters
  (Outlook/Exchange), on the wire and in the Sent copy.
- AppleScript `reply-to-message` / `forward-message` with an `imap:` id on a
  label store (Gmail) were always refused as "present in more than one
  mailbox": the imap→numeric bridge returned a bare id that INBOX, All Mail and
  Sent Mail all answer to. The resolved id is now bound to the mailbox it was
  found in.
- AppleScript reply/forward compose scripts are now single-attempt
  (`maxRetries: 1`), like `send-email` / `create-draft`: a retried `send` that
  had timed out could deliver a second copy.

### Changed

- README: the reply/forward Delivery note no longer claims SMTP replies get no
  Sent copy (best-effort `sentCopy` has applied to them since 2.18.0).

## [2.19.22] - 2026-09-30

### Security

- Raised the `ip-address` override floor from `>=10.5.1 <11` to `>=10.7.1
<11`, fixing
  [GHSA-j6r3-76f7-8jcv](https://github.com/advisories/GHSA-j6r3-76f7-8jcv)
  and [GHSA-h3mg-xc3c-68pw](https://github.com/advisories/GHSA-h3mg-xc3c-68pw)
  (both medium) — 10.5.1 was not actually the patched release. `ip-address`
  is reachable in the shipped bundle, so this changes shipped bytes;
  resolution lands on 10.7.2.
- Raised the `brace-expansion` override pinned values from `1.1.18` to
  `1.1.21` (1.x line) and from `5.0.9` to `5.0.12` (5.x line), fixing
  [GHSA-q2hr-2g5m-vwhr](https://github.com/advisories/GHSA-q2hr-2g5m-vwhr)
  (medium). `brace-expansion` is dev-scope only (reached via eslint's glob
  tooling) and does not reach the shipped bundle.

## [2.19.21] - 2026-09-29

### Security

- Bumped `nodemailer` from `9.1.1` to `10.0.10` (range `^10.0.2`), fixing
  [GHSA-6vj9-mwq6-2f5v](https://github.com/advisories/GHSA-6vj9-mwq6-2f5v)
  (medium, CVSS 5.9) — a process-global DNS cache that reused a TLS
  `servername` across transports, allowing cross-tenant SMTP credential
  disclosure. `nodemailer` is a direct runtime dependency reachable in the
  shipped bundle via `smtpMailer.ts`'s direct-SMTP send path. Dependabot's
  own PR (#262) bumped `package.json`/`pnpm-lock.yaml` only and failed CI —
  not from a nodemailer 9→10 API break (none found: `tsc --noEmit`, the full
  926-test suite, lint, and format:check are all clean against 10.0.10, and
  the `nodemailer/lib/mail-composer/index.js` deep import used to build raw
  RFC822 bytes still resolves), but because the Dependabot-generated
  lockfile also dragged an unrelated transitive (`rolldown`, via `vitest`)
  forward to a build published within the repo's 7-day `minimumReleaseAge`
  supply-chain soak. Fixed by a fresh `pnpm install` resolution (`rm
pnpm-lock.yaml && pnpm install`) rather than accepting Dependabot's
  lockfile — pnpm re-resolves every entry honoring the age policy, landing
  nodemailer 10.0.10 (10.0.12 exists but is itself too fresh) and reverting
  `rolldown` to an already-aged version.

## [2.19.20] - 2026-09-29

### Security

- Raised the `fast-uri` override floor from `>=3.1.6 <4` to `>=3.1.7 <4`,
  fixing [GHSA-58mr-gqgx-xq4g](https://github.com/advisories/GHSA-58mr-gqgx-xq4g)
  (high). `fast-uri` is reachable in the shipped bundle (via ajv), so this
  changes shipped bytes.
- Raised the `ip-address` override floor from the caret range `^10.3.1` (which
  had stopped enforcing anything once the fix landed mid-major) to the
  two-sided range `>=10.5.1 <11`, fixing
  [GHSA-2vr4-cq9g-pvrc](https://github.com/advisories/GHSA-2vr4-cq9g-pvrc)
  (medium) and deduping the tree's lingering 10.4.0/10.7.0 copies onto a
  single resolved 10.7.0.

## [2.19.19] - 2026-09-27

### Fixed

- **A deep `offset` no longer times out on a very large mailbox**
  ([#256](https://github.com/sweetrb/apple-mail-mcp/issues/256) follow-up,
  isolated by @j5pu with sequential single calls, a health-check control and a
  two-mailbox comparison): `list-messages({ limit: 1, offset: 350000 })` on a
  ~793k-message iCloud mailbox hit the ~60 s timeout while offset 280,000 and
  below worked. The unfiltered large-mailbox path read UID + FLAGS for every
  skipped message, 50,000 at a time, so its cost grew with the offset. It now
  computes the page's sequence range directly — `N-offset-limit+1 ..
N-offset`, against the selected mailbox's EXISTS — and fetches only that
  range plus a 32-message margin: offset 790,000 costs the same one small
  `FETCH` as offset 0. `\Deleted` messages inside the window are still dropped
  (never returned, #246) and the page is topped up from just below it.
  **Offsets now count sequence positions.** On iCloud, where messages awaiting
  expunge are outside the sequence space, that is exact; on a server that keeps
  them in it, a page shifts by the number of such messages above it (2.19.18
  skipped them, at a cost proportional to the offset). Correcting that would
  need a `SEARCH DELETED` over the whole skipped range — the same
  offset-proportional server work this removes — so it is documented instead.
  Retries, `omittedMessages`/`partial`, `metadataIncomplete`, newest-first
  order and the STATUS guard are unchanged.
- **`search-messages` honours `offset`** instead of silently dropping it (the
  parameter was never in its schema). It pages a single mailbox by skipping
  matches, and a merged all-mailbox search the same way `list-messages` does.
  Where it can't be served it is refused with the reason: without a `mailbox`,
  `offset` + `limit` above 5,000 (each mailbox would contribute that many full
  rows to the merge — name a mailbox to page deeper), and on an
  AppleScript-only account, whose search has no offset. A filtered deep offset
  still costs one windowed `SEARCH` per 50,000 skipped messages, since which
  messages match is only known by searching them; the README says so.

## [2.19.18] - 2026-09-26

### Fixed

- **An IMAP page is never silently short**
  ([#256](https://github.com/sweetrb/apple-mail-mcp/issues/256) follow-up,
  reported by @j5pu with the exact missing UIDs and a positive control):
  `list-messages({ limit: 500 })` on a 255,104-message iCloud mailbox returned
  497 rows with `partial: false`. imapflow drops an untagged `FETCH` response
  it cannot parse — its token parser stops at 25 levels of nesting, and
  `BODYSTRUCTURE` nests one list per MIME level, so a message forwarded as an
  attachment roughly eleven levels deep exceeds it — while the command still
  completes `OK`, and the row fetch then filtered out every requested UID it
  had not received. The fetched set is now checked against the requested one.
  Anything missing is retried once with the same items, then without
  `BODYSTRUCTURE` (`hasAttachments` inferred from `Content-Type`), then per UID
  from raw headers alone; a row read that way carries a `metadataIncomplete`
  note. Whatever still cannot be read is listed in a new `omittedMessages`
  field (`{ id, mailbox, uid, reason }`, with imapflow's recorded parse error
  as the reason) and sets `partial: true`. Applies to `list-messages`,
  `search-messages` and `get-thread`, on both the large-mailbox and the
  ordinary path, and through the multi-account merge.
- A UID answered in more than one untagged `FETCH` response (a server may send
  `FLAGS` on their own at any time) is merged instead of the last response
  replacing the earlier ones, so a late flags-only update can no longer strip a
  row's envelope.

## [2.19.17] - 2026-09-26

### Fixed

- **`list-messages` works on IMAP mailboxes with hundreds of thousands of
  messages** ([#256](https://github.com/sweetrb/apple-mail-mcp/issues/256),
  diagnosed by @j5pu): every IMAP list ran a whole-mailbox `UID SEARCH` before
  applying `limit`/`offset`, so `list-messages({ limit: 1 })` failed with
  `IMAP list failed in every requested mailbox` on @j5pu's 793,614- and
  255,104-message iCloud mailboxes while a 25k one worked. Above 10,000
  messages (per `STATUS`), an unfiltered list now pages by **sequence number
  from the top of the mailbox**: a flags-only `FETCH` of just enough of the
  newest messages to cover `limit` + `offset`, skipping any still flagged
  `\Deleted`, then full rows for the requested page alone. Order is unchanged
  (newest first). A filtered search on such a mailbox runs the same criteria
  over newest-first sequence windows (5,000, growing to at most 50,000
  messages each) and stops once the page is full, so no single response holds
  more than one window's UIDs; its total reads `at least N` when the walk
  stopped early. The #246 STATUS guard stays on the whole-mailbox path and
  applies per window on the new one.
- **A failed IMAP `SEARCH` is an error, not "no messages"**: imapflow resolves
  `false` instead of throwing when the server rejects a `SEARCH` or the
  connection drops mid-command, and that was read as zero matches. It now fails
  the mailbox with the server's own reason (captured from imapflow's logger) or,
  when there is none, says the connection dropped — usually a server-side
  timeout — and every large-mailbox failure names the mailbox and its size.
- A single-mailbox list or search now fetches full rows only for the requested
  page, not for every message the `offset` skips.

## [2.19.16] - 2026-09-25

### Fixed

- **A filter-less `list-messages` no longer fails on iCloud mailboxes holding
  deleted-but-never-expunged mail**
  ([#246](https://github.com/sweetrb/apple-mail-mcp/issues/246), diagnosed by
  @j5pu): iCloud leaves messages flagged `\Deleted` but never expunged out of
  `EXISTS`, `STATUS` and `FETCH`, yet returns them from `UID SEARCH` for
  flag-only criteria (`ALL`, `SEEN`, `UNSEEN`) — @j5pu captured a plain
  `* SEARCH` of 100,011 UIDs for a 48-message INBOX, 99,963 of them
  `\Deleted`. The 2.19.11 STATUS cross-check correctly refused that total, so
  `list-messages` with no filters, and any search filtered only by
  `isRead`/`unreadOnly`, failed on every call. Every enumerating IMAP search
  (list, search, get-thread, mail-stats' recent counts) now carries
  `UNDELETED`; the STATUS guard stays as a safety net. This also corrects the
  2.19.11 note's attribution: on this account the inflated count came from the
  server's own SEARCH reply, not imapflow's ESEARCH range expansion.

## [2.19.15] - 2026-09-25

### Fixed

- **Mailbox names now match regardless of Unicode normalization form**
  ([#253](https://github.com/sweetrb/apple-mail-mcp/issues/253), reported by
  @j5pu): iCloud stored a Mac-created `Xxxxx México` **decomposed** (NFD —
  `e` + U+0301, modified UTF-7 `Me&AwE-xico`), while the name a user or model
  types is **precomposed** (NFC — U+00E9, `M&AOk-xico`). The resolver compared
  with `toLowerCase()` alone, found nothing, fell back to the caller's literal
  spelling, and the server answered `NO [NONEXISTENT]` — so the mailbox showed
  up in `list-mailboxes`/`get-mail-stats` but `list-messages`/`search-messages`
  on it always failed. Both resolvers (IMAP and AppleScript) now compare names
  NFC-folded and case-insensitively, then address the server with its **own**
  stored path, which round-trips to exactly the modified-UTF-7 name it LISTed.
  This covers every mailbox-taking operation: list, search, unread count,
  move, batch-move, delete-mailbox, rename-mailbox and rule `moveTo`.
- **Mailboxes that differ only in case or normalization are refused, not
  guessed**: when a name matches two such visually identical mailboxes, the
  error says so and asks for one to be renamed (a "full path" hint cannot help
  there). A read scoped to an ambiguous leaf name is now refused too, instead
  of falling back to SELECTing the caller's literal spelling. `create-mailbox`
  reports a normalization-equivalent existing mailbox as already existing
  rather than creating an unaddressable twin, and `rename-mailbox` refuses to
  create one.
- **A server's NO/BAD text now reaches the caller**: imapflow reports every
  tagged NO/BAD as a generic `Command failed`, keeping the server's reply on
  side fields. Error text now reads e.g. `NO [NONEXISTENT] Mailbox does not
exist` — completing what 2.19.14 set out to surface.

## [2.19.14] - 2026-09-23

### Fixed

- **A failed IMAP mailbox now reports WHY, not just that it failed**
  ([#246](https://github.com/sweetrb/apple-mail-mcp/issues/246) follow-up,
  reported by @j5pu): after the STATUS cross-check guard shipped in 2.19.11,
  @j5pu confirmed `list-mailboxes` now correctly reports their real INBOX
  count (the original fabricated-count bug is fixed) — but `list-messages`
  started failing outright with `IMAP list failed in every requested mailbox
for account user@icloud.com: INBOX.` and no further detail. The per-mailbox
  error was logged server-side and then discarded before reaching the tool
  response, so neither the reporter nor a maintainer could tell a SELECT
  failure from anything else. A new `failedMailboxReasons` map (keyed the
  same as the existing `failedMailboxes`) now carries the underlying IMAP
  error text, and both the thrown all-mailboxes-failed error and the
  partial-failure note include it inline. Per-mailbox errors here are always
  post-authentication, but as defense in depth, anything that looks like it
  might carry a credential is redacted rather than passed through raw.

## [2.19.13] - 2026-09-23

### Fixed

- **`reply-to-message`/`forward-message` no longer leave a saved draft's
  compose window open in Mail.app** ([#251](https://github.com/sweetrb/apple-mail-mcp/pull/251),
  contributed by @maxschuetz06): on a `send: false` reply/forward, AppleScript
  can still display a compose window for the reply/forward even though it was
  created "without opening window" — so `save theReply`/`save theForward`
  alone left Mail holding that window open even though the draft was safely
  saved. The fix appends `close theReply saving yes`/`close theForward saving
yes` after the existing save, closing the window without discarding the
  save. New regression tests pin the save-before-close ordering and confirm
  the send path (`send: true`) is untouched.

## [2.19.12] - 2026-09-22

### Fixed

- **`reply-to-message`/`forward-message` no longer drop the quoted original
  on the AppleScript transport**
  ([#249](https://github.com/sweetrb/apple-mail-mcp/issues/249), reported by
  @Sealjay): a saved draft (`send: false`) — and any send that falls back to
  AppleScript because SMTP isn't configured — set Mail's `content` property to
  just the new text, discarding the "On \<date\>, \<sender\> wrote:" quote Mail
  normally adds. The reporter traced this precisely: `content of theReply`
  reads back as empty immediately after `reply`, and still after `save`, so
  the quote Mail builds internally is real (a draft saved _without_ touching
  `content` shows it) but unreadable through AppleScript — there is nothing to
  read back and prepend to. `replyToMessage`/`forwardMessage` now build the
  quoted body in TypeScript, reusing the same `quoteBody`/attribution/
  forwarded-message-header helpers the SMTP transport already uses, so an
  AppleScript-transport draft or send matches what SMTP sends. A forward with
  no `body` to prepend is left untouched, matching its pre-existing (already
  correct) behavior.
- **`reply-to-message`'s `body` parameter now documents that it's plain
  text** (`send-email`/`create-draft` already said so; `reply-to-message`
  didn't, and the reporter sent literal `<br>` tags expecting HTML rendering).
  `forward-message`'s `body` now says the same.

## [2.19.11] - 2026-09-21

### Fixed

- **`list-messages`/`search-messages` no longer trust an IMAP search total
  that exceeds the mailbox's own message count**
  ([#246](https://github.com/sweetrb/apple-mail-mcp/issues/246), reported by
  @j5pu): on their `user@icloud.com` account, `list-messages` on `INBOX`
  reported `100085` total listed against a mailbox `list-mailboxes` and a
  direct IMAP `SEARCH ALL` both agreed held exactly 14 messages, and paginated
  `list-messages` calls beyond offset 0 silently returned zero messages with
  no error. Reproduced directly against the vendored `imapflow` dependency
  (1.7.8, `node_modules/imapflow/lib/commands/search.js`): even though this
  server never requests `returnOptions` (the "legacy" SEARCH path), that path
  still registers an untagged `ESEARCH` handler alongside `SEARCH` — some
  servers answer even a plain `SEARCH` with an `ESEARCH` response — and when
  the server's `ESEARCH` `ALL` attribute is a compact sequence-set range
  (e.g. `"4:739330"`), `imapflow` expands it in a loop bounded by
  `connection.mailbox.exists` rather than by the range's actual content. If
  that cached count is wrong at the moment the response is parsed, the loop
  fabricates that many sequential "matches" that were never real search hits.
  A crafted reproduction against the exact shipped `search.js` confirmed this:
  a stale/wrong `exists` of 100085 against a true 14-message mailbox produces
  exactly 100085 bogus results, and reversing/paging into that fabricated,
  mostly-sequential list explains both the wrong total and why only messages
  near offset 0 (where the fabricated range coincidentally overlaps real
  UIDs) resolved to real messages while every deeper page came back empty.
  `list-messages`/`search-messages` now cross-check the search-derived match
  count against a fresh `STATUS` call — the same one `list-mailboxes` already
  relies on, and always a live server round trip independent of `imapflow`'s
  cached mailbox state — before trusting it: a mailbox whose search total
  exceeds its own `STATUS` message count is now treated as a failed mailbox
  (surfaced via the existing `failedMailboxes` reporting) rather than
  returning a fabricated total or paging into nonexistent UIDs. The exact
  trigger for the corrupted `exists` value in this account's live session
  (stale reuse of an already-selected mailbox, an out-of-band untagged
  `EXISTS` landing mid-command, or an iCloud-specific `ESEARCH` quirk) was not
  independently confirmed against a live server or a raw protocol capture —
  this guard is a defensive invariant that holds regardless of the root
  cause, not a claim about which mechanism produced it.

## [2.19.10] - 2026-09-20

### Added

- **`get-message-rfc822`** acquires a message's complete original RFC 822
  bytes exactly as the IMAP server stores them, with the identity that links
  the copy back to its source
  ([#244](https://github.com/sweetrb/apple-mail-mcp/issues/244), requested by
  @j5pu): `uid`, `uidValidity`, `internalDate`, `flags`, `size`
  (`RFC822.SIZE`), the byte count actually acquired, a SHA-256 over exactly
  those bytes, the `Message-ID`, and the IMAP commands used. Nothing is
  decoded, charset-converted, line-ending-normalized or re-serialized.
  Read-only by construction — the mailbox is opened with `EXAMINE` and the
  body fetched with `BODY.PEEK[]`, so `\Seen` is untouched and no
  `STORE`/`COPY`/`MOVE`/`APPEND`/`EXPUNGE` is issued — and IMAP-only, with no
  Mail.app, AppleScript or osascript involvement (a numeric id is refused with
  an explanation rather than served from Mail's rendering). The bytes come
  back as `contentBase64` in `structuredContent` only — the text block never
  repeats them, so a 6 MiB message stays under the MCP stdio client's 10 MB
  hard cap — or, with `savePath`, are written to one new `.eml` (never
  overwrites, mode 0600, allowed roots only) for messages up to 25 MiB.
  `maxBytes` is a refusal ceiling, never a truncation point; `warnings[]`
  reports an `RFC822.SIZE` that disagrees with the bytes received, or a
  missing `UIDVALIDITY`.

## [2.19.9] - 2026-09-20

### Added

- **`search-messages` gains a `body` parameter for server-side body search.**
  On an IMAP-configured account it adds an IMAP `BODY` criterion, ANDed with
  the other filters, so a word that appears only in the text of a message can
  be found in one call instead of listing a sender's mail and reading each
  message. `query` still matches subject and sender only; its schema
  description claimed "subject, sender, or content" and now says what it does.
  Body search is IMAP-only because AppleScript's `content contains` has to pull
  every body through the Apple Event bridge. An explicit AppleScript account
  returns an error naming the IMAP requirement, and an unscoped search reports
  AppleScript-only accounts under `notSearchedMailboxes` rather than silently
  returning subject/sender matches as if they were body matches. Verified
  against iCloud (`imap.mail.me.com`), which honours `SEARCH BODY`.

## [2.19.8] - 2026-09-19

### Fixed

- **`send-email` (AppleScript transport) and `create-draft` no longer retry a
  timed-out compose.** Both ran `executeAppleScript` with `maxRetries: 2`, and
  that helper retries on a timeout and on Mail's "timed out" / "busy" error
  strings — so a `send newMessage` that Mail had already accepted before the
  Apple Event timed out was composed and submitted a second time, and a slow
  draft save could leave a duplicate in Drafts. Both paths now make exactly one
  attempt and report the failure; the caller inspects Sent/Outbox or Drafts
  before repeating, the same contract `reply-to-message` and `forward-message`
  already had. `send-serial-email` goes through the same send path and inherits
  the fix. Surfaced while reviewing #241, whose new draft tools deliberately
  use a single attempt.

## [2.19.7] - 2026-09-15

### Added

- **`search-messages` and `list-messages` rows now carry `dateSent`** on the
  AppleScript backend, matching what the IMAP backend has emitted since 2.19.2
  and what `get-message` has emitted since 2.19.0/2.19.6. Every row now reports
  both `dateSent` (the message's `Date:` header) and `dateReceived` (mailbox
  arrival), so a mailbox whose `INTERNALDATE`/`date received` was reset by a
  migration or re-import no longer loses its real chronology on these two
  tools — the last two AppleScript-backed tools that only had the arrival time.
  `buildMessageRowLoop` bulk-reads `date sent of _msgs` as one additional Apple
  Event per batch (not per message), separately guarded from the existing bulk
  read so a message with no `Date:` header can't force the whole row — id,
  subject, sender, etc. — down the slow per-message fallback path; the same
  `plausibleDateSent` guard already used by `get-message` and the IMAP rows
  omits (never invents) a `dateSent` that is absent or implausibly later than
  `dateReceived` (#234 lineage). Tracked as the AppleScript half of
  [#224](https://github.com/sweetrb/apple-mail-mcp/issues/224).

## [2.19.6] - 2026-09-14

All four findings from @j5pu's #234 (tested on 2.19.5).

### Fixed

- **`get-message` no longer reports an invented `dateSent`** (#234 §2b). On the
  AppleScript path `dateSent` is Mail's own `date sent` property, and for a
  `Date:` header Mail cannot parse that is a timestamp of Mail's choosing: the
  reporter saw `2024-08-24` for a 2007 message that _arrived_ `2014-01-14` — a
  send time a decade after arrival. A `dateSent` more than **7 days** later than
  `dateReceived` is now omitted, on both backends, through one shared helper
  (`plausibleDateSent`). Seven days clears real sender clock skew (minutes,
  hours, a wrong zone offset) with margin; the inversions it exists to catch are
  years.
- **IMAP `search-messages` / `list-messages` / `get-message` / `get-thread`
  recover a `Date:` the server could not parse** (#234 §3). They read only the
  server's ENVELOPE parse, which for a legacy locale date such as
  `jue ago 30 13:55:12 2007` is the raw string or nothing, so `dateSent` was
  empty while `get-message-headers` recovered `2007-08-30` for the same message
  in the same session. They now run the same tolerant parser over the envelope
  string and, failing that, over the `Date:` header — which rides in the **same**
  FETCH command as the envelope (measured on 50 real messages: no detectable
  latency, ~44 bytes each, so it is unconditional rather than opt-in). An
  unscoped IMAP search now sorts these messages by that recovered date instead
  of sinking them to the bottom.
- **`get-message-headers` splits a `Date:` header Mail.app pre-fused with the
  next header** (#234 §2). For a `Date:` value it cannot parse, Mail's
  `all headers` property drops the value and joins the following line onto the
  name — `Date: Subject: diferencial` — so the tool reported a Subject string as
  the date and lost the Subject. The reporter isolated this to Mail itself in
  Script Editor. The date is now reported **absent**, the swallowed header is
  restored, and `warnings[]` says what was repaired. Only a `Date:` value that
  begins with a known header name is touched; `raw` is never rewritten.
- **8-bit header and body bytes on the IMAP path** (#234 §4). Verified against
  iCloud with a probe message: the **server** rewrites each non-ASCII header byte
  to `*` in ENVELOPE and in `BODY[HEADER]` (and to U+FFFD in
  `BODY[HEADER.FIELDS]`); only `BODY[]` returns the stored bytes.
  `get-message-headers` therefore reads its header block from a bounded
  `BODY[]` window (64 KiB, falling back to `BODY[HEADER]` if the block is larger)
  and decodes each line as UTF-8, falling back to windows-1252 — a raw latin-1
  display name now comes back intact. `get-message` takes its subject from the
  source the same way. Message bodies honour the part's declared `charset`
  (falling back to windows-1252 for invalid UTF-8) instead of decoding every
  part as UTF-8, and a returned HTML part is flagged `isHtml: true` rather than
  `false`.

### Added

- `get-message-headers` returns `backend` (`"imap"` or `"applescript"`), so a
  backend-specific defect like the §2 fusion is visible in the response, and
  `warnings[]` when a malformed block was repaired.

### Known limitations

- `search-messages` / `list-messages` rows on **iCloud** still show `*` in a
  `sender` display name written as raw 8-bit bytes. That value is the server's
  ENVELOPE, already rewritten before it reaches the client, and recovering it
  would mean downloading every row's full source. `get-message-headers` returns
  the real name.

## [2.19.5] - 2026-09-14

### Fixed

- **`get-thread`** threw `RangeError: Invalid time value` for any thread
  member carrying a truthy-but-unparseable envelope date (#226 follow-up) —
  its per-message `date` field called `new Date(m.envelope.date)
.toISOString()` unguarded, the same shape #228 fixed in `structuredRow` for
  `search-messages`/`list-messages` but never applied here. Now uses the same
  `isoOrEmpty` helper: the date is omitted, never invented.
- **`search-messages`/`list-messages`/`get-thread`'s AppleScript-backed rows**
  had the identical defect from the other backend: `Message.dateReceived` can
  be a genuine `new Date(NaN)` (`parseAppleScriptDate` returns that, never
  `undefined`, per #230), and `instanceof Date` is true for an invalid Date
  too, so `messageSummary`'s unconditional `.toISOString()` threw for any row
  whose arrival date Mail.app couldn't parse.

  @j5pu's #226 follow-up report — `search-messages` throwing `Invalid time
value` against a mailbox migrated from Entourage/Outlook for Mac with
  Spanish-locale `Date:` headers (`jue ago 30 13:55:12 2007`) — turned out to
  already be fixed as a side effect of #228 landing 6 minutes after the
  report (confirmed with a byte-exact regression test). These two are
  separate, still-live bugs of the identical shape found while verifying
  that.

## [2.19.4] - 2026-09-13

### Fixed

- `Date:` headers written with a **non-English month abbreviation** were
  unparseable, so the header date was lost for every affected message (#229,
  reported by @j5pu with byte-exact `BODY.PEEK[HEADER]` output). Legacy
  Entourage / Outlook for Mac wrote the _system locale's_ abbreviation rather
  than RFC 5322's English one, so a mailbox migrated from them carries dates
  like `jue ago 30 13:55:12 2007`, which `Date.parse` rejects.

  ⚠️ The failure was **partial**, which is what made it easy to miss: Spanish
  `oct` is identical to English `Oct` and parsed fine, while `ago`, `ene`,
  `abr` and `dic` did not. A spot check on an October message reports the
  mailbox healthy.

  `parseDateHeader` now tries `Date.parse` first, then maps a recognised
  Spanish / French / German / Italian / Portuguese month abbreviation and
  retries. A value that is still unusable yields `undefined` — the date is
  omitted, never invented, matching the IMAP rows (2.19.2) and the AppleScript
  path (2.19.3).

  The same report also described `Date:` absorbing the following header line
  and `Subject` disappearing. That does **not** reproduce from the supplied
  bytes — `parseHeaderBlock` keeps the fields separate, and a regression test
  covering exactly that block has existed since #226. It remains open pending
  an artifact from the AppleScript (`all headers`) path.

## [2.19.3] - 2026-09-13

### Fixed

- An AppleScript date that could not be parsed was replaced with **the current
  time** rather than omitted (#229, reported by @j5pu). `parseAppleScriptDate`
  returned `new Date()` on failure, which is indistinguishable from a real
  timestamp — a message whose date the parser did not recognise silently
  claimed to have been sent or received _now_.

  It also made an existing guard dead code. `parseMessageDates` has always read
  `Number.isNaN(d.getTime()) ? undefined : d`, which could never fire, because a
  fabricated `new Date()` is perfectly valid — so `dateSent` was emitted as
  today's date instead of being left out. It now returns an **Invalid Date**:
  detectable by the caller, serialized as `null` rather than a plausible
  fiction, and the guard is live again. Same principle as the IMAP row fix in
  2.19.2 — a date is omitted, never invented.

  ⚠️ Note for anyone chasing the same report: `new Date("mié oct 10 14:25:15
2007")` **succeeds** in V8, which reads it as 2007-10-10. The Spanish-locale
  header shape in #229 therefore never reaches this failure path, and the
  header-fusion symptom described there is a separate, still-unreproduced
  issue.

## [2.19.2] - 2026-09-13

### Fixed

- IMAP list/search rows emitted the `Date:` header under the name
  `dateReceived`, so the same field meant "sent" on the IMAP backend and
  "arrived" on the AppleScript one, and no IMAP row carried `dateSent` at all
  (follow-up to #224). imapflow builds `ENVELOPE` from the header block, so
  `envelope.date` is the header date, never `INTERNALDATE`. The list/search
  fetch now requests `INTERNALDATE` — in the same round trip, alongside
  `BODYSTRUCTURE` — and `structuredRow` emits both fields under the name that
  is true of each: `dateSent` (the `Date:` header) and `dateReceived`
  (`INTERNALDATE`, falling back to the header date when a server withholds it,
  which preserves the previous value rather than emitting an empty one).
  A date that cannot be parsed now yields `""` instead of `Invalid Date`.

  This matters most on exactly the mailbox #224 was reported against: a
  migration or re-import rewrites `INTERNALDATE`, so arrival order and send
  order disagree — sometimes by years — and a caller doing chronology needs the
  header date to still be reachable. Verified against a live IMAP account: of
  24 rows, 14 carry `dateSent` != `dateReceived` and none is blank.

  ⚠️ The AppleScript list/search path still emits no `dateSent`; its rows are a
  positional delimiter format built by `buildMessageRowLoop` across six call
  sites with differing field counts, so adding a field there is a wire-format
  change and is deliberately not bundled here.

## [2.19.1] - 2026-09-13

### Fixed

- `get-message-headers`' header-block parser (`parseHeaderBlock`) had no
  handling for bare-CR (`\r`-only) line endings, a real quirk of Mail's
  `all headers of msg` AppleScript property that this codebase already
  normalizes on the write side (`escapeForAppleScriptBody`) but never on
  read-back (#226, reported by @j5pu — follow-up to #224/#225). Left
  unhandled, a bare-CR header block silently returned **zero** headers: JS's
  `.split("\n")` never splits it, and the per-line header regex's `.` does not
  match `\r` either, so every field was dropped rather than merged.
  `parseHeaderBlock` now normalizes CRLF, CR, and LF alike before splitting.
  Also added regression coverage pinning down that an unparseable, OS-locale
  `Date:` header (e.g. old Entourage/Outlook-for-Mac's Spanish
  `jue ago 30 13:55:12 2007`, from the `OUTLOOK2MACxxxxxxxx`-boundary era)
  never drops or merges an adjacent header, across LF, CRLF, and CR input —
  the mechanism the reporter suspected, now verified never to trigger.

## [2.19.0] - 2026-09-12

### Added

- `get-message-headers` tool (#224, requested by @j5pu): returns a message's raw
  RFC 5322 header block **without fetching the body or attachments**, plus the
  parsed fields chronological and threading work needs — `date` (ISO 8601, from
  the `Date:` header), `dateHeader` verbatim, `dateReceived` (the mailbox
  arrival time), `messageId`, `subject`/`from`/`to`/`cc`/`replyTo` with RFC 2047
  encoded-words decoded, `inReplyTo`, `references[]`, `received[]` (the hop
  trace, last hop first) and every header as ordered `{name, value}` pairs with
  folding undone. Over IMAP it is a `BODY.PEEK[HEADER]` fetch; over AppleScript
  it reads Mail's `all headers`, with the same mailbox-scoped fast path as
  `get-message`.
- `get-message` now returns `dateSent` and `dateReceived` in `structuredContent`
  on both backends (#224). `dateSent` is the message's `Date:` header — Mail's
  `date sent`, the IMAP ENVELOPE date — and is the author's send time.
  `dateReceived` is arrival in the mailbox — Mail's `date received`, IMAP
  `INTERNALDATE`. The distinction is the whole point: a migration or re-import
  rewrites the arrival timestamp (the reporter's iCloud mailbox has clusters of
  dozens of messages sharing one `INTERNALDATE` to the second while their real
  send dates differ by years), so a caller doing chronology on such a mailbox
  needs the header date, and `get-message` previously exposed neither. Either
  field is omitted, never invented, when the backend cannot supply it.

### Fixed

- `get-message` over IMAP returned an **empty `rfcMessageId` for every message**
  since the field was added in 2.2.0. The IMAP branch parsed the Message-ID out
  of the tool's own `info` text, which is subject + body and never carried a
  header block, so the extraction could not succeed. It now takes the Message-ID
  from the IMAP ENVELOPE. Found by the live probe for #224, where
  `get-message-headers` returned a `messageId` for a message whose `get-message`
  said `""`. The AppleScript branch was unaffected.

### Changed

- The three AppleScript by-id reads (`getMessageContent`, `getRawSource` and the
  new `getMessageHeaders`) now share one unscoped-scan script builder; the first
  two previously carried byte-identical copies of it. No behaviour change.

### Documentation

- README: `get-message-headers` Tool Reference entry, the two-dates note on
  `get-message`, and a "Read Headers" feature row. CLAUDE.md: when to trust
  `dateSent` over `dateReceived`. `docs/IMAP-SETUP.md` and the bundled skill list
  the new tool.

## [2.18.1] - 2026-09-10

### Fixed

- By-id batch and single mutations now verify that the message AppleScript
  resolved is actually the one requested, before deleting or moving it.
  `whose id is N` is **not an exact match** — Mail _rounds_. Measured against a
  real store on 2026-09-10: `whose id is 78364.6` resolves to id **78365**, a
  different, adjacent message. So an id that reaches AppleScript with any
  imprecision does not fail; it silently selects a neighbour, and the walk then
  mutates it. Both resolution sites — the mailbox-scoped path and the unscoped
  fallback walk — now compare the resolved message's own id against the
  requested one and report `notfound` on a mismatch instead of acting.
  Defence in depth for the still-unexplained #155 residual (messages whose ids
  were never passed being affected); it makes that class of mis-resolution a
  safe no-op rather than a wrong-message delete. **It is not a diagnosis of
  #155**, which remains open pending the reporter's data.

## [2.18.0] - 2026-09-10

### Added

- SMTP send now files a best-effort **Sent-folder copy** over IMAP (#220). After a
  successful submission the raw message is APPENDed, flagged `\Seen`, to the Sent
  mailbox of whichever configured IMAP account's login matches the SMTP identity —
  the existing `APPLE_MAIL_MCP_IMAP_*` / `APPLE_MAIL_MCP_SMTP_*` convention, so no
  new configuration. The mailbox is located with the same three-tier resolver used
  elsewhere (real mailbox, then IMAP SPECIAL-USE, then the Gmail map), so it works
  on non-Gmail providers. Reported as `sentCopy` / `sentCopyError` on `send-email`,
  `reply-to-message` and `forward-message`, and as a note on the `apple-mail-send`
  CLI. Both fields are **absent** when no IMAP account matches the SMTP identity:
  that is a skip, not a failure. A failed copy never fails the send.
  - The copy is filed under the **same `Message-ID` that was actually delivered**.
    It is composed independently of the wire message, so without pinning the id it
    would carry a second, freshly-minted one — an id no recipient ever saw, leaving
    a reply's `In-Reply-To` with nothing to match in Sent and breaking the very
    threading `inReplyTo`/`references` exist to preserve.
  - The copy retains the `Bcc` header that the delivered message does not. The
    sender's own archive is where that information belongs.
- `replyTo` option on the SMTP transport (#220), for when replies should go
  somewhere other than the From/login address — e.g. a domain-alias setup where
  `APPLE_MAIL_MCP_SMTP_FROM` differs from `APPLE_MAIL_MCP_SMTP_USER`. Exposed on
  `send-email` and as `--reply-to` on the CLI. Ignored on the AppleScript
  transport, which has no equivalent.

### Documentation

- README: the "No Sent-folder copy" limitation under the SMTP transport is
  replaced with the new best-effort behaviour, including when the copy is skipped.

## [2.17.10] - 2026-09-09

### Fixed

- Permission-denied detection is no longer tied to the American spelling
  (#218, reported by @jarrah31). macOS emits an Automation refusal in the
  **system language**, so an en_GB/en_AU/en_IE Mac says _"Not authorised to
  send Apple events to Mail. (-1743)"_ — which `PERMISSION_DENIED_PATTERN`
  never matched. Two things followed: `health-check`/`doctor` computed
  `passed: !isPermError` as **true**, skipped the early `healthy: false`
  return, and fell through to the accounts probe, so a genuine TCC denial
  reported `permissions: ok` and told users with fully configured Mail to
  _"Set up an account in Mail.app first."_; and because the same constant is
  the first entry in the error mapping, the refusal was never normalised, so
  **no tool anywhere in the server** offered an en-GB user any remediation.
  The pattern now accepts both spellings **and** the `(-1743)`
  (`errAEEventNotPermitted`) OSStatus, which AppleScript emits regardless of
  system language and is therefore the only token that can match a fully
  localised (fr/de/es) refusal.
- Error normalisation now tests the OSStatus against the **raw** `osascript`
  output. The execution-error parser strips a trailing `(-1743)` while
  extracting the human-readable half, so a fully localised refusal would
  otherwise still have reached the user as untranslated AppleScript text with
  no remediation.

### Documentation

- README troubleshooting: named the localised wording of the Automation
  refusal and the misleading "No Mail accounts found" symptom it produced
  before this release.

## [2.17.9] - 2026-09-09

### Fixed

- IMAP pipeline: upgraded `imapflow` to 1.7.8, which keeps the download
  pipeline's error forwarder attached across a backpressure wait — an error
  during a paused/backpressured IMAP stream now propagates correctly instead
  of being silently dropped.
- SMTP send: upgraded `nodemailer` to 9.1.1, which fixes several
  address-parser correctness/linear-time issues and tightens MIME-node
  access-policy checks.

### Changed

- SMTP send: `nodemailer` 9.1.1 adds a `maxRecipients` cap option (not yet
  wired up as a server-facing setting).
- Dev tooling: `@typescript-eslint/eslint-plugin`/`parser` and
  `typescript-eslint` to 8.69.0, `globals` to 17.12.0 (no runtime effect).

## [2.17.8] - 2026-09-04

### Fixed

- SMTP replies and forwards now read composite `imap:` IDs directly from their
  encoded account/mailbox/UID instead of passing them to a numeric AppleScript
  source lookup. This prevents the clean SMTP path from falling back merely
  because IMAP supplied the id. Reads are bounded to 25 MiB and release the
  mailbox lock on success and failure. Decoded IMAP subjects are preserved.
- Reply routing has executable regression coverage, including rendered MIME:
  the new body stays unquoted and the original thread headers reach SMTP.
- SMTP forwards reject originals without a readable plain-text body, including
  HTML-only IMAP messages and failed Mail.app body reads, instead of silently
  dropping the original content. Explicit AppleScript forwarding remains available.

### Changed

- Replies and forwards accept an explicit `smtp`/`applescript` transport and
  report the selected transport (plus the SMTP message id when available).
  **Breaking failure behavior:** once SMTP is selected, configuration/source
  failures, missing reply headers, and send failures are returned rather than
  silently falling back to AppleScript. Explicit AppleScript remains available;
  omitted transport still uses it when SMTP is unconfigured or saving a draft.
  SMTP with `send: false` is rejected before composing.
- The newly enabled IMAP-to-SMTP compose route rejects unrelated source-account
  identities. The IMAP login must match the SMTP login, From, or an explicitly
  configured allowed identity. Configured aliases are excluded from reply-all.

## [2.17.7] - 2026-09-03

### Documentation

- Documented the **coverage-diagnostics fields** that `search-messages` and
  `list-messages` already return (`partial`, `skippedLargeMailboxes`,
  `notSearchedMailboxes`, `timedOutAccounts`, `failedMailboxes`) in the README's
  "Large mailboxes & partial results" section, with each field's type, its
  `"Account / Mailbox (count)"` formatting, and the fact that all five are
  omitted when coverage was complete. The behaviour and the human-readable
  `⚠️ Partial results` warning were documented; the structured fields a
  programmatic caller actually reads were not, so the ability to tell "nothing
  matched" apart from "I did not look everywhere" was discoverable only by
  observing a live response. No code change. (#203, thanks @nh4p7qcxkj-cyber for
  reporting that `skippedLargeMailboxes` was undocumented after finding it
  empirically)

## [2.17.6] - 2026-09-03

### Security

- Floored the transitive `fast-uri` dependency (pulled in via `ajv`) from
  `^3.1.5` to `>=3.1.6 <4` in `pnpm-workspace.yaml`'s `overrides:`, closing two
  open high-severity Dependabot alerts: GHSA-5jgf-p345-68v8 (host confusion via
  skipped IDN canonicalization on scheme-relative references) and
  GHSA-fph4-wmhf-6fwf (SSRF via repeated hostname percent-decoding). `fast-uri`
  is not a direct dependency, so Dependabot could not open a normal bump PR;
  both advisories are fixed upstream in `fast-uri@3.1.6`. Rebuilt
  `build/index.js` to bundle the patched code (`ajv`'s schema validation is the
  only consumer; `build/cli.js` is unaffected). No behavior change.

## [2.17.5] - 2026-09-02

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.17.4] - 2026-09-01

### Fixed

- **`resolveMailboxPath` applied Gmail's `[Gmail]/…` folder paths to every IMAP
  account, regardless of provider.** On an iCloud (or any non-Gmail) account,
  requesting the genuinely-existing `Junk` or `Drafts` mailbox got silently
  rewritten to `[Gmail]/Spam` / `[Gmail]/Drafts` — paths that cannot exist
  there — and the search/list/unread-count call failed outright, naming the
  wrong path in the error. Resolution is now three-tiered: (1) a literal real
  mailbox — full path or a single leaf-name match from `client.list()` —
  always wins, so an account's own `Junk`/`Drafts` are never shadowed; (2) a
  well-known alias (`trash`, `drafts`, `sent`, …) resolves via the
  connection's own IMAP SPECIAL-USE flags (RFC 6154), so `trash` finds
  Exchange's `Deleted Items` or iCloud's `Deleted Messages` exactly as
  reliably as Gmail's; (3) the legacy Gmail-only static map remains the last
  resort, for when LIST itself fails or (for `[Gmail]/Important` and
  `[Gmail]/Starred`, which have no SPECIAL-USE equivalent) nothing else could
  match. (#207, thanks @ficklma1 for the root-cause trace and reproduction
  matrix)

## [2.17.3] - 2026-08-30

### Fixed

- `create-smart-mailbox` always failed on macOS 15: `plutil -insert <index> -json`
  crashes with an `NSRangeException` when the target plist has an array root and
  the keypath is a bare numeric index — exactly the shape of
  `SyncedSmartMailboxes.plist`. `delete-smart-mailbox` looked broken too, but only
  because its test created the entry first; its own PlistBuddy path was never at
  fault. The insert now goes through `/usr/libexec/PlistBuddy`'s `Merge` command
  instead, which appends to an array root and preserves the `date`/`data` values
  `plutil -convert json` can't represent, matching what `delete-smart-mailbox`
  already used. The failure was always safe — `commitSmartPlist` discarded the
  edited copy and the original plist was untouched — but the feature was
  unusable. (#205, thanks @Zome59)

### Documentation

- Added regression tests pinning that mailbox scoping resolves by
  iterate-and-match against a canonical path (never an AppleScript named
  specifier) and that unscoped `search-messages` tags each result with its
  real mailbox — confirming the two symptoms reported in #203 (filed against
  v2.3.0) no longer reproduce on current main; no behavior changed. (#203)

## [2.17.2] - 2026-08-26

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.17.1] - 2026-08-25

### Fixed

- Unscoped IMAP `search-messages` no longer assumes every provider exposes
  Gmail's `[Gmail]/All Mail` path. The server now uses an advertised RFC 6154
  `\\All` mailbox when one exists; otherwise it searches every selectable
  mailbox (including iCloud folders), de-duplicates by Message-ID, and applies
  offset/limit to the globally newest results. Mailboxes that cannot be
  searched are named in partial-result diagnostics instead of being hidden.
  (#199, #200 — thanks @fkoehler)

## [2.17.0] - 2026-08-23

### Changed

- **AppleScript mailbox lookup now uses account-relative paths, not leaf
  names.** A top-level `Inbox` and a nested `Archive/Inbox` no longer collapse
  into the same mailbox — exact paths win, unique leaf names keep working, and
  an ambiguous leaf name is refused rather than guessed. Applies everywhere a
  `mailbox` is addressed: `list-mailboxes`, `search-messages`, `list-messages`,
  `get-unread-count`, `move-message`, `batch-move-messages`, `delete-mailbox`,
  `rename-mailbox`, and `create-rule`'s `moveTo` (#197). Minor bump because
  this is a visible contract change for Gmail accounts: nested special
  mailboxes now report their real path (e.g. `[Gmail]/All Mail` instead of
  `All Mail`) in `list-mailboxes` output and every `Message.mailbox` field.

### Fixed

- The container-walk that builds a mailbox's path no longer raises `(-1728)`
  against a real account. Mail never reports the bare `account` class Apple's
  own docs use — only a concrete subclass (`imap account`, `exchange
account`, …) — so the walk's terminator condition was dead code and
  `container of <account>` errored on every account type; a local "On My Mac"
  mailbox hit an equivalent phantom-container error one hop earlier. The walk
  now whitelists `mailbox`/`container` classes and guards every accessor with
  its own `try`, degrading to the leaf name instead of failing outright if a
  future Mail version changes the container chain shape.
- A destructive-operation forensics comparison (the reconciliation check
  behind #155) could throw on an ambiguous mailbox leaf **after** a move had
  already succeeded, misreporting a completed move as a failed one. The
  comparison now uses a non-throwing resolver, and the underlying RECON
  records carry canonical paths instead of leaves.
- `rename-mailbox` could leave an orphaned destination mailbox with no
  rollback if `oldName` turned out to be an ambiguous leaf — the ambiguity
  was previously discovered only after the new mailbox had already been
  created. The old name is now resolved (and refused, if ambiguous) before
  anything is created.
- `search-messages`/`list-messages` scoped to a specific mailbox, plus
  `get-unread-count`, `delete-mailbox`, `rename-mailbox`, and `create-rule`'s
  account-scoped `moveTo`, now resolve a compound path (e.g. `Archive/Inbox`)
  via the same container-walk match `move-message` already used, instead of
  the flat `mailbox "X"` AppleScript form, which only matches a leaf name and
  silently found nothing (or the wrong mailbox) for a nested destination.
- Fixed a field-count desync in the all-mailboxes row parser: an explicit
  empty-string `mailbox` (schema-legal, since `mailbox` is merely optional)
  took neither the single-mailbox nor the all-mailboxes parsing branch, so
  every returned message reported the wrong mailbox and `hasAttachments:
false` regardless of the real value — and cached the wrong mailbox for
  later by-id reads, replies, and deletes.
- The no-`account` fan-out in `search-messages`/`list-messages` no longer
  aborts the whole call (discarding results already gathered from other
  accounts) when one account's mailbox resolution throws on an ambiguous
  leaf; that account is now reported via the same partial-results diagnostics
  used for a timeout or an oversized mailbox.

## [2.16.1] - 2026-08-19

### Changed

- `imapflow` 1.6.6 → 1.7.0: makes the auto-IDLE delay configurable, aligns the
  socket watchdog with the auto-IDLE busy guard, and validates `autoIdleDelay`
  to keep auto-IDLE off a busy connection.
- Dev-tooling bump (`@typescript-eslint/*` 8.66.0 → 8.67.0, `esbuild` 0.28.1 →
  0.28.2, `globals` 17.9.0 → 17.10.0); committed bundle rebuilt.

## [2.16.0] - 2026-08-16

**Closes #183** and **#193**. 2.14.0 made Mail's local "On My Mac" mailboxes
visible; this makes the mail inside them reachable.

### Added

- **The local store is addressable, not just listable.** `list-messages`,
  `search-messages` and by-id reads (`get-message`, and the raw-source path
  behind reply/forward) all reach local mailboxes now:

  - `list-messages account="On My Mac" mailbox="Import"` returns the messages.
  - `search-messages account="On My Mac"` searches them.
  - `get-message id=<n>` resolves a message that lives only in a local mailbox.
    The unscoped by-id walk gained a local pass, and the scoped fast path
    understands a recorded local location instead of asking for an account that
    cannot exist (`first account whose name is "On My Mac"` raises, which would
    have dropped every local read back to the slow full scan).

  Mailbox-name resolution is local-aware too, so aliases and casing work the
  same way there as on an account.

  Note the by-id walk collects local hits into the **same** candidate set as
  account hits. An id present both in an account mailbox and locally is now
  correctly reported as **ambiguous** rather than silently resolving to the
  account copy — the same refusal the server already makes across accounts.

### Fixed

- **The mailbox create/delete/rename failure message claimed local mailboxes
  were exempt, and they are not (#193).** It said _"only local 'On My Mac'
  mailboxes support this"_. Measured 2026-08-16: `delete` on a genuinely local
  mailbox raises `-10000` in every form — a bound reference, `delete mailbox
"X"`, and via the parent. So a user who had just failed to delete a local
  mailbox was told local mailboxes are the ones that work.

  `create` **does** succeed, which makes the asymmetry easy to trip over:
  anything that creates a local mailbox cannot remove it through this server.

  The remedy in the message was always right; only the exemption was wrong. It
  now names the local store as affected too, and points at the IMAP path for
  IMAP-configured accounts, which genuinely does work.

### Notes

- Application-level `mailboxes` is **flat** over nested local folders, with leaf
  names — the last open question on #183, settled by creating a nested local
  mailbox and observing both it and its parent appear as separate top-level
  entries. Same shape as `mailboxes of account`, so the design needed no change.

## [2.15.1] - 2026-08-16

### Fixed

- **A message Mail merely RENUMBERED was reported as collateral data loss.**
  The collateral diff keys each snapshot entry on `(numeric id, Message-ID)`.
  Mail renumbers ids — @scottstern0325 established on #155 that pre-image ids do
  not survive a move to Trash — so a message that only got a **new id** has a
  different key in each phase, and therefore appeared in **both** halves of the
  diff: once as `disappeared`, once as `appeared`.

  If the caller had not named it, it also landed in `unrequested`, which the
  audit log documents as _"IS the #155 symptom, with names attached"_. So the
  instrument could report a message that **demonstrably never left** as evidence
  of data loss — the fabricated finding this layer exists to avoid, produced by
  a mechanism the reporter had already documented.

  A message present in both snapshots under the same Message-ID did not leave
  and did not arrive. Those are now identified, removed from `disappeared` and
  `appeared`, and reported separately.

### Added

- **`renumbered` on the collateral diff** — `{ messageId, before, after }` per
  message whose numeric id changed across the operation.

  Two guards keep it from inventing pairings: an **empty** Message-ID matches
  nothing (the snapshot emits one when Mail would not give it up, and treating
  "unknown" as an identity would pair arbitrary messages), and a Message-ID seen
  **more than once on either side** is skipped as ambiguous (duplicates are real
  — a label store shows one message in several views, a resend reuses the
  header).

  ⚠️ This is a **correlation, not a mechanism**. It does not establish that
  renumbering explains #155's unexplained `over` symptom; that remains unproven,
  and `runBatchOperation` re-resolving ids after prior mutations argues against
  it. `renumbered` says only "these ids changed".

## [2.15.0] - 2026-08-16

The last piece of #181's suggested direction: both backends now report the same
reconciliation structure.

### Added

- **`countDelta` on the IMAP batch path.** `batch-delete-messages` and
  `batch-move-messages` previously returned no reconciliation at all for
  `imap:` ids, and that absence read as "no information" rather than
  "unverified" — the asymmetry #181 was filed about. They now report the same
  `countDelta` shape as the AppleScript path: `before`, `after`, `expected`,
  `observed`, `status`, and a reason when the status is `unknown`.

  The numbers come from the server's own `STATUS`, so unlike Mail's count they
  are **not** subject to the lag #155 is about — a `match` on this path means
  more than it does on the other.

  A mixed batch reports an entry per source mailbox from whichever backend
  handled it. Entries are **concatenated, never summed**: the two measure
  different stores with different instruments, and collapsing them would average
  a trustworthy reading with an untrustworthy one and hide which was which.

  Only operations that actually remove messages from their source reconcile.
  `batch-mark-as-read` and the flag tools change no count, so emitting
  `expected: N, observed: 0` for them would manufacture an alarm — they report
  no `countDelta`, and a guard pins that.

### Changed

- The four-way `unknown` classification (`count-unreadable`, `no-expectation`,
  `count-did-not-move`, `count-partial`) is now **one shared function** used by
  both backends. Giving IMAP its own copy would let the two drift, and these
  categories are load-bearing: `count-did-not-move` deliberately does not send
  the reader hunting a destination, while `count-partial` does. Getting that
  backwards is the retracted `under` warning all over again.

  No behaviour change on the AppleScript path — the branching is identical, just
  relocated.

## [2.14.1] - 2026-08-16

Closes #187 — the stale-**HIGH** counterpart to #179, and the direction #155
actually evidences.

### Fixed

- **A mailbox count that read high could silently switch the collateral
  snapshot off.** An out-of-range AppleScript range **raises as a whole** rather
  than clamping, so a count that over-reports makes its slices fail. On a
  mailbox smaller than one chunk (default 250) there is only **one** slice: it
  covered everything, it raised, `_sPairs` ended up empty, and the status
  collapsed to `unavailable` — with no holes recorded and no warning.

  Every reading in #155 is an undercount of what left, i.e. an after-count
  _higher_ than the mailbox truly holds. So the one mechanism that can name an
  unrequested departure was disabling itself precisely in the scenario it exists
  for, and saying nothing while it did. Regression from #177 (2.10.33);
  v2.10.32 read the mailbox unbounded and could not over-request.

  The snapshot now establishes a bound that actually **exists** before slicing.
  If the count's last position is readable the count is not high and this costs
  exactly **one** probe. Otherwise it binary-searches the true end — `O(log n)`,
  measured live at 7–9 probes for counts overstated by 3 to 253.

### Added

- **`countStale` on the collateral diff — the staleness is now measured, not
  just survived.** When the clamp fires, the mailbox's true length is reported
  alongside the count that disagreed with it:

  ```json
  { "countStale": [{ "phase": "after", "measuredLength": 4 }] }
  ```

  Compare it with the same mailbox's `countDelta` `before`/`after` to see how
  far the count lagged. This is direct evidence of the #155 staleness from the
  one place that can observe it for free. It is **absent** when the count's last
  position was readable — that means "no evidence it was high", never "the count
  was correct".

### Internal

- The forensics simulator models the clamp (gated on the generated script
  actually containing it, like every other capability there), so a script
  without the clamp still reproduces the old collapse and the guards cannot pass
  vacuously.
- The #179 overrun probe is now bounded by the **clamped** bound rather than the
  raw count — otherwise, after a high count was clamped down, it would probe
  into the void and could re-raise the very truncation flag the clamp had just
  disproved.

## [2.14.0] - 2026-08-16

Mail's local "On My Mac" mailboxes are visible for the first time. This is the
enumeration half of #183; 2.13.2 did the "don't lie about it" half.

### Added

- **`list-mailboxes` sees Mail's local store.** Local mailboxes are not children
  of any `account` — they hang off the application — so every enumeration here,
  which walked `accounts` → `mailboxes of acct`, was structurally blind to them.
  A user with mail filed On My Mac had it reported as not existing.

  They are now reported under the synthetic account label **`On My Mac`**. An
  unscoped `list-mailboxes` includes them (ordered **last**, so a slow local
  store never delays the account results); `account="On My Mac"` lists only them,
  with `on my computer` / `local` / `local folders` accepted as aliases.

  They are deliberately **absent from `list-accounts`**, which reports real
  accounts only — the local store is a store, not an account. And nothing selects
  it implicitly: `resolveAccount()` is untouched and still can only ever return a
  real account, so omitting `account` behaves exactly as before for every other
  tool.

### Notes on the implementation

The behaviour of application-level `mailboxes` was **measured against a live
Mail.app** rather than assumed (read-only probe, results on #183):

- `account of <an app-level mailbox>` returns `missing value` — it does not raise
  and does not return a bogus object.
- `account of <an account mailbox>` correctly names its account, which is what
  stops the ownership filter mistaking one for a local mailbox and double-listing
  every account mailbox.
- App-level `mailboxes` returned **only** the local mailboxes while the accounts
  separately held 26, i.e. no overlap on this backend. The ownership filter is
  therefore insurance for backends that might overlap (POP is untested), not the
  load-bearing mechanism.

The account-scoped code path is **byte-identical** to 2.13.2 — verified by
diffing the generated AppleScript — so this adds no Apple Events to any existing
call.

**Still open in #183:** whether application-level `mailboxes` is FLAT over
nested local folders. Untestable on the probe machine, which has no nested local
folders (every local mailbox reported `subs=0`). If it is not flat, nested local
folders remain invisible — the issue partially persists rather than anything
regressing.

## [2.13.2] - 2026-08-16

Partial progress on #183 — the half that needs no new AppleScript. **#183 stays
open**: local "On My Mac" mailboxes are still not enumerated. What changes is
that the server no longer _implies they do not exist_.

### Fixed

- **`list-mailboxes` reported a refused listing as an empty one.** `listMailboxes`
  returns `[]` both when an account genuinely holds no mailboxes and when Mail
  REFUSED the request — asking for something that is not an account raises
  `Can't get account "X"` — and the tool called the unchecked variant, so both
  came back as `{"mailboxes":[],"count":0}` and a successful "No mailboxes
  found".

  That told the caller the opposite of the truth, and it is the same
  absent-vs-empty distinction enforced everywhere else here (an absent
  collateral array means "not computable", never "empty"). A refused listing now
  returns an **error** naming the accounts that do exist.

  Asking for `account="On My Mac"` additionally explains that Mail's local store
  is not an account at all — its mailboxes are not children of any account, so
  no `account` argument can reach them — instead of implying the store is empty.

- **The unscoped fan-out silently dropped sources it could not read.** An IMAP
  account whose LIST threw, or an AppleScript account Mail refused, was logged to
  stderr and omitted, leaving a short list that looked complete. Those are now
  named: the result carries `partial: true` + `failedAccounts`, the text says the
  list is incomplete, and a fan-out where _every_ source failed is an error
  rather than "No mailboxes found". Matches the contract `get-mail-stats` and
  `get-unread-count` already follow.

## [2.13.1] - 2026-08-16

Closes #179 — a regression introduced by the snapshot chunking in #177 (2.10.33).
v2.10.32 read `id of messages of mb` unbounded; the chunking fix added
`repeat while _sLo <= _ca`, and that bound is the count.

### Fixed

- **A lagging mailbox count could make the collateral snapshot name messages
  that never moved.** `snapshotFragment` bounds its enumeration by the count
  Mail just reported. #155 established that the count can lag the mailbox, and
  the two are read as consecutive Apple Events in one script with nothing
  between them — they are co-stale, not independent instruments. When the count
  read **low**, every position past the bound was **never requested**, and only
  a _failed_ slice enters `_sMiss`, so an unrequested tail left no trace: the
  status stayed `ok` and the record claimed a complete observation.

  Those messages were then present in `before`, absent from `after`, and landed
  in `disappeared` — and, if the caller never named them, in `unrequested`,
  which the audit log documents as _"IS the #155 symptom, with names attached"_.
  That is precisely the fabricated finding the #176 contract promises is
  impossible: an innocent message put in front of someone mid-incident as
  evidence of data loss.

  The snapshot now probes exactly **one** position past the bound. One rather
  than a slice, because an out-of-range _range_ raises as a whole, so an
  over-requested slice cannot distinguish "nothing there" from "the count was
  low by more than a chunk". A message found there means the count was low; the
  unread tail is recorded as a hole, which makes the snapshot `partial` under
  the **existing** rules and withholds exactly the halves a truncation would
  poison. No new status and no new gating.

  The probe cannot fire spuriously: when the count is accurate the probed
  position does not exist, and a specifier that _clamps_ instead of raising
  hands back an id this enumeration already recorded, which is ignored. Whether
  Mail's `messages i thru j` clamps or raises is still not established across
  backends, so both are handled rather than assumed.

### Internal

- The forensics simulator now derives its slice range from the **count the
  generated script emitted** rather than from the fake mailbox's real length,
  and models an out-of-range slice raising (with a knob for the clamping
  semantics). Without this the bug above was not expressible in a test at all —
  a guard for it would have passed vacuously against broken code, the same trap
  the retracted `falseOkWarning` fell into.

## [2.13.0] - 2026-08-16

Second and final change for #181, and the one that closes it. 2.12.0 stopped a
**rejected** command being reported as a success; this makes an **accepted** one
say whether its effect was actually observed.

### Added

- **`verification` on `delete-message` and `move-message` for `imap:` ids.** The
  AppleScript destructive path has carried an effect-reconciliation layer
  (`countDelta`, the collateral snapshot) since #155, built precisely because
  "the command did not throw" is not evidence that anything happened. The IMAP
  path had none of it — and since reads route to IMAP whenever an account is
  IMAP-configured, the layer was off for essentially all real traffic.

  `structuredContent.verification` is three-valued in effect:

  | verdict      | meaning                                                                                                              |
  | ------------ | -------------------------------------------------------------------------------------------------------------------- |
  | `verified`   | the effect was observed — UIDPLUS `COPYUID` named the new UID in the destination, or the UID is gone from the source |
  | `unverified` | the server accepted the command and nothing could confirm the effect; `why` says what stopped it                     |
  | _(failure)_  | `success: false` — the server rejected the command outright (2.12.0)                                                 |

  `unverified` is **not a failure** and is not rendered as one. Reporting it is
  the point: an absent verification must never read as a successful one, which
  is the rule already adopted for the collateral diff in #176/#178.

  A message still present in the source after an accepted move is reported
  `unverified` rather than failed, deliberately — a Gmail label store can
  legitimately keep a message in an all-mail view after a move, and hard-failing
  a working move is the strictly worse error.

  The originally reported case — a Gmail draft whose `move-message` returned
  `ok: true` while the message stayed in `[Gmail]/Drafts` and the destination
  stayed empty — now returns `unverified` with the contradiction named.

### Changed

- `routeMessage` merges an operation's `verification` into `structuredContent`,
  so every IMAP-routed single-message tool reports it uniformly. Tools surfacing
  it declare `verification` in their `outputSchema`: a bare zod shape implies
  `additionalProperties: false`, and the client rejects undeclared keys.

## [2.12.0] - 2026-08-16

First of two changes for #181. This one closes the channel through which a
rejected IMAP command was reported as a success; the follow-up adds a
three-valued verdict that distinguishes _verified_ from merely _not rejected_.

### Fixed

- **IMAP mutations reported success for commands the server rejected.**
  imapflow 1.6.6 does not throw when the server answers `NO`/`BAD`: every
  mutation catches the error, logs a warning, and **resolves to `false`**
  (`move.js:55`, `copy.js:42`, `store.js:96`, `expunge.js:55`). Nine call sites
  `await`ed that result and discarded it, so the surrounding `try/catch` was
  unreachable for the entire class of server rejections and the tool returned
  `{success: true}` for a move, delete, or flag change that never happened.
  Affected `move-message`, `delete-message`, and every `batch-*` tool on the
  IMAP path. All nine now route through a single `assertMutated` gate; batch ops
  throw, which `imapBatch` already converts into a per-group failure count and
  error string.

  Reproducer needing no special mailbox state: move a message to a mailbox that
  does not exist. The server answers `NO [TRYCREATE]`; before this release the
  tool reported a successful move.

- **`delete-message` silently discarded the message on any server without a
  Trash mailbox.** Found by the change above: the IMAP integration suite went
  red the moment rejections stopped being swallowed. When `LIST` showed no
  `\Trash` special-use and no Trash-named mailbox, `resolveTrashPath` returned
  the **Gmail default** `[Gmail]/Trash` — a path that does not exist on a
  non-Gmail server. The MOVE drew `NO [TRYCREATE]`, and the tool reported a
  successful delete for a message that never moved.

  The Gmail default is now used **only when `LIST` itself fails**, where no
  better guess exists. When `LIST` succeeds and the account genuinely has no
  Trash, the mailbox is created and the message moved into it: "recoverable" is
  the contract these tools document, and a hard delete is never an option.

### Changed

- `ImapClientLike.messageMove` is typed `Promise<ImapMoveResult | false>`
  instead of `Promise<unknown>`. The old signature made the failure channel
  unreachable through the interface, which is why the type checker could not see
  this bug. `ImapMoveResult` is exported.

  Note that `uidMap`/`uidValidity` are UIDPLUS-only and their **absence is not a
  failure signal** — only the falsy channel is. A regression test pins this, so
  a future change cannot start hard-failing working moves on servers without the
  extension.

## [2.11.2] - 2026-08-16

Three defects in `reply-to-message` / `forward-message`, found by exercising the
full tool surface against real mail. The first is a safety fix.

### Fixed

- **`send: false` did not save a draft — it left a live compose window.** The
  generated AppleScript created the outgoing message and set its content, then
  stopped: there was no `save`. Mail.app was left holding an unsaved compose
  window — pre-addressed, pre-filled and one click from sending — while the tool
  reported `ok: true` and the docs promised "save as draft". During the
  regression run that window was addressed to a **third party**. `send: false`
  is the review-before-sending option, so a live compose window is the one
  outcome it must never produce. Both paths now `save`.

- **`imap:` ids silently never matched.** The id schema accepts them and every
  read tool returns them when IMAP is configured, but `findMessageScript`
  interpolates `Number(id)`, so an `imap:` id became `whose id is NaN` and
  matched nothing — surfacing as an unexplained "not found". Reply and forward
  now resolve an `imap:` id to its numeric Mail.app id first, via the same RFC
  Message-ID lookup `resolve-message-id` uses.

- **Failures reported a bare message that hid the reason.** Mail's own error was
  logged to stderr and replaced with `Failed to reply to message "<id>"`, so a
  caller could not tell an ambiguous id (which names its candidate mailboxes and
  says to re-list) from a missing one from a transport error. Both tools now
  return Mail's text. This mattered most for ids present in several mailboxes —
  the normal case on a Gmail store, where a message is in INBOX and All Mail at
  once.

### Changed

- `replyToMessage` / `forwardMessage` return `{ success, error? }` instead of a
  bare `boolean`, so the reason survives to the tool layer.

## [2.11.1] - 2026-08-16

Three defects found by an end-to-end regression sweep against real mail. All
three are long-standing (2.2.0 / the I1 optimization), not regressions from
2.11.0 — they had simply never been exercised against a message that could
expose them.

### Fixed

- **Attachments sent from Apple Mail were invisible over IMAP — and unfetchable.**
  `collectAttachments` treated `Content-Disposition: inline` as "not an
  attachment". But Mail.app sends genuine file attachments as `inline`, because
  it inlines them into the message flow rather than appending them. Since
  `fetch-attachment` and `save-attachment` resolve by filename against the same
  walk, those files were not merely unlisted — **they could not be retrieved at
  all**.

  Measured over 300 real messages: of 27 parts carrying a filename, 4 were being
  excluded — three invoice PDFs (inline, no Content-ID) and one signature logo
  (inline `image/png`, **with** a Content-ID). So the discriminator is the
  **Content-ID**, not the disposition: a part the HTML body references as `cid:`
  is embedded content; anything else with a filename is a file. An explicit
  `attachment` disposition still always wins, because real mail carries
  `attachment` parts that also have a Content-ID.

- **`hasAttachments` was hardcoded `false` on every IMAP-sourced message**
  (since 2.2.0). Indistinguishable to a caller from "no attachments", so an
  agent deciding whether to call `list-attachments` would always skip. It is now
  derived from BODYSTRUCTURE, which the list/search/thread fetch requests
  alongside the envelope — measured at ~390ms → ~465ms for 50 messages (~17%),
  the same single round trip with no extra request.

- **`doctor` and `health-check` reported `permissions: ok` on a real TCC denial.**
  `mapError` normalises an Automation refusal to _"Permission denied. Grant
  automation access…"_, replacing the raw text — and `healthCheck` then
  classified the failure by re-testing for `"not authorized"` / `"not
permitted"`, the very substrings the normalisation had just removed. So
  `isPermError` was unreachable, the check reported `passed: true` while its own
  detail line read "Permission denied", and the early `healthy: false` return
  never fired. The run then fell through to the accounts probe and surfaced _"No
  Mail accounts found. Set up an account in Mail.app first"_ — sending the user
  to configure accounts they already have, when the real problem was one
  Automation grant.

  Classification and normalisation now derive from one exported pattern
  (`isPermissionDenied`, `PERMISSION_DENIED_MESSAGE`) so they cannot drift apart
  again, and the classifier accepts both the raw and the normalised form.

## [2.11.0] - 2026-08-16

Retraction release. A warning shipped in 2.10.30 was firing on stores that had
done exactly what they were asked, and the `under` status it was built on
asserted something this server cannot know. Both are gone.

### Removed

- **The "reported success with no observed effect" warning** (`falseOkWarning`,
  added 2.10.30 for [#155](https://github.com/sweetrb/apple-mail-mcp/issues/155)).
  Its stated discriminator was that the collateral snapshot corroborated the flat
  count. It does not: the count and the snapshot are consecutive Apple Events in
  the same script, and the very record that motivated the warning had **both**
  instruments stale at once — @scottstern0325 has since located those messages in
  Trash, so they had already left a mailbox the snapshot reported as unchanged.
  Reproduced directly: a flag-only account with the audit log on, deleting two
  messages successfully, was told its operation had no observed effect.

  The guard that was supposed to prevent exactly this
  (`"does NOT cry wolf when fewer messages leave than expected"`) ran with
  `APPLE_MAIL_MCP_AUDIT_LOG` unset, so it produced no collateral, never reached
  the warning's gates, and passed for a reason unrelated to its title. It now
  runs with the audit log on.

- **`status: "under"`.** Removed rather than deprecated so the compiler
  enumerates every consumer — a dead status string gets re-implemented by the
  next author. Readings that used to be `under` are now `unknown` with an
  `unknownReason`.

### Changed

- **`observed` is documented as a LOWER BOUND on how many messages left** — the
  movement of Mail's _count_, which has been observed lagging a delete it had
  already performed. It is not "how many messages left", and a short reading is
  not evidence about your operation. **The per-id outcomes report success; this
  number does not.**

  The evidence, from @scottstern0325 on iCloud: for two batches reporting
  `observed: 0` the messages were found in Trash, matched by `date received` +
  sender against the audit-log pre-image. Four readings — 0 of 4, 0 of 1 (a
  _single-id_ delete), 15 of 16, 14 of 15 — with a shortfall unrelated to batch
  size.

- **`unknownReason` distinguishes four cases that are not interchangeable**:
  `count-unreadable`, `no-expectation`, `count-did-not-move`, `count-partial`.
  A flat count (`count-did-not-move`) keeps its reassurance that this is ordinary
  on a store which flags deletions instead of removing them, and deliberately
  does **not** tell the reader to go check a destination — on such a store the
  message was never moved, and its absence from Trash would read as failure.
  `count-partial` is the shape a flag-only store cannot produce, so that one can
  talk about a lag without being wrong on the commonest benign account.

- **Where to look when you do want to confirm a destination**: match by
  `date received` plus sender, **not** by the numeric ids you passed. Per
  @scottstern0325, ids are renumbered by the move and do not survive it — the
  pre-image ids are not a usable key at the destination.

### Documentation

- **The collateral diff's `"snapshot": "ok"` is documented as necessary but not
  sufficient.** The enumeration is bounded by Mail's message count, so a count
  reading _low_ truncates it silently: the unread tail is never requested, never
  registers as a failed slice, and the status still says `"ok"`, while messages
  past the bound look like they disappeared. This narrows the guarantee stated in
  2.10.33 and is tracked as its own defect.

## [2.10.33] - 2026-08-15

### Fixed

- **The collateral snapshot no longer gives up on a large mailbox**
  ([#176](https://github.com/sweetrb/apple-mail-mcp/issues/176)). It used to issue one
  whole-mailbox property read; when Mail declined it, the entire diff came back
  `"snapshot": "unavailable"` and an unrequested departure became un-attributable. The
  cost of that request grows with the mailbox, so the one mechanism that can attribute
  collateral damage was **least** reliable exactly when the batch and the blast radius
  were largest — that correlation was the defect, not any individual failure. Reported by
  [@scottstern0325](https://github.com/scottstern0325) on a 29-id batch, during which an
  Amazon shipment notice they had never named left INBOX and could not be attributed.

  The mailbox is now read in `APPLE_MAIL_MCP_AUDIT_SNAPSHOT_CHUNK`-sized slices (default
  250), each retried once on its own, so a refusal costs one slice instead of the whole
  snapshot.

### Added

- **`"snapshot": "partial"` — a diff that names its own gap.** When a slice still will not
  read, the record reports what it _could_ observe plus an `unobserved` list of the
  unreadable position ranges per phase, instead of the old all-or-nothing `unavailable`.
  "Nothing unrequested left the 400 messages I could see, and I could not see the other
  120" is strictly more useful than no diff, and honest about the hole.
- **`APPLE_MAIL_MCP_AUDIT_SNAPSHOT_CHUNK`** (default `250`) — messages read per request.

### Documentation

- **`fetch-attachment`'s description no longer claims it works "without touching disk".**
  On the AppleScript path Mail writes the attachment into a private temp directory, which
  is read back and deleted — no file is left behind, but the operation is not disk-free.
  The description now says that, and states that the tool needs **no Full Disk Access**
  (Mail performs the write under the Automation grant; this server never reads the mail
  store). Prompted by a review of the Hermes catalog entry that inferred an FDA
  requirement from the silence.

### Changed

- **Each half of the collateral diff is now gated on the snapshot that could refute it.**
  `disappeared` / `unrequested` are reported only when the **after** snapshot is complete;
  `appeared` only when the **before** snapshot is. A message absent from a partial `after`
  may merely be unread, so naming it would put an innocent message in front of someone
  mid-incident as evidence of data loss — a fabricated finding is worse than a stated gap.
  **An absent field now means "not computable", not "empty"**; check `"snapshot": "ok"`
  before reading `disappeared` as a clean result. The false-ok warning already required
  `"ok"`, so a `partial` snapshot cannot raise it.
- **Supply-chain soak raised from 1 day to 7 days** (`minimumReleaseAge: 10080` in
  `pnpm-workspace.yaml`), thanks to [@anupamme](https://github.com/anupamme) in
  [#174](https://github.com/sweetrb/apple-mail-mcp/pull/174). Development/CI-time policy
  only -- no shipped bytes change. It is not redundant with Dependabot's existing 7-day
  cooldown: the cooldown governs what Dependabot _proposes_ (direct dependencies), while
  `minimumReleaseAge` governs what a resolution _installs_, including transitives
  Dependabot never sees. This repo was the one carrying such an entry -- a 5-day-old
  transitive `ip-address@10.5.0`, admitted by the 1440 default with the cooldown fully in
  force. Applied across all four Apple MCP repos so the value cannot drift.

## [2.10.32] - 2026-08-15

### Security

- **`nodemailer` 9.0.4 → 9.0.5 — header-injection hardening on the outbound path.**
  Upstream keeps control characters out of header values and msg-id headers, encodes
  DEL in header parameters, escapes specials in `List-*` header comments, normalizes an
  address parsed out of a string so the header and the envelope agree, and stops a
  header-key callback and the DKIM tags from injecting. This is the library that builds
  every message `send-email` hands to SMTP, and it is inlined into the committed bundle.
- **`imapflow` 1.6.5 → 1.6.6 — hardened parsing of untrusted IMAP server response
  values.** Every direct-IMAP read path parses those values, and the library is likewise
  inlined into the committed bundle. Continues the hardening line whose 1.6.4
  command-injection fix shipped in 2.10.11.

### Changed

- Lockfile regenerated from a fresh resolution, which also drops a duplicate
  `ip-address@10.5.0` in favour of the `10.4.0` already present. No source change; the
  committed bundle is rebuilt against the new resolution.

## [2.10.31] - 2026-08-14

### Fixed

- **Batch operations scoped to a disabled account are now refused instead of half-applied.**
  `disabledAccountGuard` was consulted by the single-message paths but never by
  `runBatchOperation`, so a batch pinned to an account that is switched off in Mail went
  straight to AppleScript, failed server-side with AppleEvent -10000, and could leave a
  mailbox partially changed. The guard still fails **open** — an inconclusive probe never
  blocks a valid operation. Closes item 3 of #156.

### Changed

- **The two destructive batch tool handlers moved into `src/tools/batchMutations.ts`.**
  `sourceMailbox`/`sourceAccount` were forwarded into the manager by code inside
  `index.ts`, which opens a stdio transport at import and therefore cannot be loaded by a
  unit test — so transposing the two fields, or dropping one, passed the entire suite.
  The handlers now take an injected dependency bundle, and the forwarding (including that
  a move's destination `account` stays distinct from `sourceAccount`) is asserted directly.
  No behaviour change. Closes item 4 of #156.

## [2.10.30] - 2026-08-14

### Fixed

- **A destructive operation that reports success while observably doing nothing now
  warns.** The `under` reconciliation status is suppressed by design, because an
  account that flags `\Deleted` without removing the message never drops the source
  count — but that argument is about the _shape_ of the account, not about every
  reading, and it was hiding a real false-ok. Reported on iCloud against 2.10.17
  (#155): four ids, all `status: "ok"`, `expected: 4`, `observed: 0`, and a collateral
  snapshot that read the mailbox successfully and showed nothing had left it.
  `under` still does not warn in general; it warns only when `observed` is exactly 0,
  `expected` is positive, the collateral snapshot succeeded, and nothing disappeared —
  the one combination a working flag-only account cannot produce. A _partial_ under is
  still silent, since that is where flag-only and partial failure genuinely look alike.
  The warning names both live hypotheses (a silent no-op vs. stale counts) and says to
  check the destination to tell them apart. Thanks to @scottstern0325 for running the
  audit log and separating what was seen from what was not.

## [2.10.29] - 2026-08-14

### Security

- **Attachment path canonicalization now uses the platform call, closing a case-folding
  bypass.** `fs.realpathSync` resolves symlinks but preserves the caller's casing, and
  macOS APFS is case-insensitive by default — so a denied location was reachable simply
  by respelling a segment: `~/library/keychains/login.keychain-db` opened the same file
  as `~/Library/Keychains/...` while matching no deny root. Both the candidate path and
  the configured roots are now canonicalized with `fs.realpathSync.native`, which returns
  the true on-disk name, so exact comparison stays correct on case-sensitive volumes too.

- **Outbound attachment paths are constrained to a canonical, explicit filesystem boundary.**
  Ordinary home-directory, `/Volumes`, and temporary roots remain available, while
  hidden files and credential/configuration locations are denied. The
  `APPLE_MAIL_MCP_ATTACHMENT_READ_ROOTS` setting adds deliberate absolute roots
  without bypassing protected-path checks, and symlink escapes are rejected.

## [2.10.28] - 2026-08-14

### Security

- **Non-implicit-TLS mail connections now fail closed.** SMTP requires STARTTLS
  and IMAP requires a successful STARTTLS upgrade by default. The explicit
  `APPLE_MAIL_MCP_SMTP_ALLOW_PLAINTEXT=1` and
  `APPLE_MAIL_MCP_IMAP_ALLOW_PLAINTEXT=1` escape hatches are disabled by
  default, documented as unsafe, and named in transport failure messages.
  The IMAP escape hatch leaves the upgrade **opportunistic** rather than disabling
  it: ImapFlow treats `doSTARTTLS: false` as "never STARTTLS, even if the server
  advertises it", so opting out for one broken account would have sent every other
  plaintext-port account's credentials in the clear — strictly weaker than the
  behaviour before this option existed. The opt-out now falls back to ImapFlow's
  opportunistic default, so it only ever relaxes a _requirement_.

## [2.10.27] - 2026-08-14

### Changed

- **New Mail rules are disabled by default.** `create-rule` now creates a rule
  with `enabled: false`; callers must review it with `list-rules` and Mail.app,
  then explicitly enable it with `enable-rule` when the behavior is intended.

## [2.10.26] - 2026-08-14

### Security

- **Attachment saves now fail closed against destination races and expose files only to the owner.**
  Both the AppleScript and MIME fallback paths stage bytes in a private temporary
  directory, commit with exclusive creation, and enforce mode `0600` on the final
  file. An existing destination is never overwritten, and staging artifacts are
  cleaned up on success or failure.

## [2.10.25] - 2026-08-14

### Fixed

- **Numeric message reads now refuse ambiguous ids instead of choosing an arbitrary copy.**
  The manager uses the caller's account/mailbox hint or remembered location first,
  then scans all mailboxes only when needed. A full scan with zero matches returns
  not-found; multiple matches return the same actionable ambiguity error as the
  batch mutation path, and the tool layer surfaces that diagnostic to the caller.

- **A lookup failure is no longer signalled by a bare `error:` text prefix.** The success
  payload of the same read script leads with the message _subject_, which is whatever the
  sender wrote — so any message whose subject began with `error:` was reported as a failed
  lookup and became unreadable through `get-message`, with the remainder of its own payload
  surfaced as the error text. The failure channel is now the GS-wrapped `\x1dERR\x1d`
  marker, matching the existing `CONTENT`/`MSGID`/`HTML` delimiters, which sender-supplied
  text cannot forge.

## [2.10.24] - 2026-08-14

### Changed

- **Numeric batch source scopes now require both `sourceAccount` and `sourceMailbox`.**
  A lone `sourceMailbox` was resolved against the mutable default-send account, so ids
  listed from a non-default account were scoped to the _default_ account's same-named
  mailbox — and a numeric id that also exists there was mutated silently. That is the
  #152 failure mode moved from cross-mailbox to cross-account, and it was strictly
  worse than passing no scope at all, which refuses the case as ambiguous. Both fields
  are now required together, and a whitespace-only value is rejected outright instead
  of being silently discarded. `imap:` ids are unaffected — they already carry account,
  mailbox and UID. Closes items 1 and 2 of #156.

## [2.10.23] - 2026-08-14

### Changed

- **The Codex plugin now launches an exactly pinned server build.** `codex/.mcp.json`
  invoked `npx -y apple-mail-mcp`, which resolves `latest` at launch — so the plugin
  manifest's version and the runtime it actually started were two independent claims,
  and neither the install nor the running server was auditable from the manifest alone.
  The spec is now pinned to the plugin's own version, and `scripts/sync-plugin-version.mjs`
  rewrites that pin on every bump (CI's `--check` mode fails the PR on drift), so the two
  cannot separate again.

## [2.10.22] - 2026-08-14

### Internal

- **Shared validation schemas.** The message-id, batch-id, date-filter, and
  attachment schemas now live in one imported module used by both the MCP
  tool registrations and security tests, preventing test-only copies from
  drifting away from the public validation contract.

## [2.10.21] - 2026-08-14

### Fixed

- **IMAP attachment fetches are capped at 25 MiB, matching inline attachment limits.** Declared oversized parts are rejected before download, and streamed data is bounded even when the server's BODYSTRUCTURE size is missing or inaccurate.

## [2.10.17] - 2026-08-13

Instrumentation for [#155](https://github.com/sweetrb/apple-mail-mcp/issues/155) — the unexplained residual from #152, where a batch delete removed two messages whose ids were never passed. #153/#154 fixed a real mis-targeting defect, but that mechanism explains acting on the wrong _copy of a listed message_; it does not explain acting on a message nobody named. That symptom is unreproducible today for one reason: **a destructive operation reported success because the AppleScript did not throw, never because a message was observed to go away.** This release makes every delete and move check its own effect.

### Added

- **`countDelta` on `delete-message`, `move-message`, `batch-delete-messages` and `batch-move-messages` — always on, no configuration.** Each of those tools now counts the affected **source** mailbox immediately before and immediately after the mutation and returns the comparison (`before`, `after`, `expected`, `observed`, `status`) in `structuredContent`, declared in each tool's output schema. Both counts are taken **inside the AppleScript the operation was already running**, so this costs **zero additional `osascript` invocations** — the single-invocation property from #31 is unchanged.
- **A warning when more messages left the mailbox than were operated on.** `status: "over"` is the #155 signature — a strong signal rather than a proof, see Changed below — and the only status that adds a warning line to the tool's text response. It never fails the call: by the time the delta is known the mutation has happened, and the point is to report it truthfully rather than fail retroactively.
- **`APPLE_MAIL_MCP_AUDIT_LOG` — an opt-in NDJSON forensic log** (off by default, and generating no extra Apple Events when off). One record per destructive operation: timestamp, tool, server version, arguments, the **pre-image** of every message the operation resolved (account, mailbox, numeric id, RFC Message-ID, `date received`), the per-id outcome (`ok`/`notfound`/`error` + reason), and the reconciliation. The pre-image is what proves _which_ message was targeted — a Mail.app numeric id is unique only within a mailbox and is reused, so after the fact it proves nothing on its own.
- **Collateral identification** (also gated on `APPLE_MAIL_MCP_AUDIT_LOG`). The mailbox's `(numeric id, Message-ID)` pairs are captured before and after the mutation and diffed, so the log names every message that disappeared — including any the caller never listed, under `unrequested`. That is the evidence #155 is missing. It is O(mailbox size), so it is bounded by **`APPLE_MAIL_MCP_AUDIT_SNAPSHOT_MAX`** (default 2000 messages; `0` disables it), and **when the bound bites the skip is recorded with its reason** rather than omitted — a silently skipped snapshot reads as "nothing collateral happened", which is the same failure class as a vacuous test. Numeric ids in the diff are **normalised to decimal on the way in**: AppleScript renders a Mail id above its 2^29 integer range as a real in scientific notation (`999999999` → `9.99999999E+8`), so without that the `unrequested` test compares `"9.99999999E+8"` against the caller's `"999999999"`, decides they are different messages, and reports a message the caller **explicitly asked to delete** as collateral damage — a fabricated finding, handed to whoever is mid-incident trying to work out what was destroyed. The reported id is also the decimal one the caller passed, so it can be correlated at all.
- **`APPLE_MAIL_MCP_AUDIT_SUBJECTS`** — a **second, separate** opt-in that adds message subjects to the pre-image. See Security below.
- **`AppleMailManager.consumeLastForensics()`** — the report for the destructive operation just run (count deltas, pre-images, per-id outcomes, collateral diff), read once by the tool layer.

### Changed

- **The honest expectation, worked out rather than assumed.** A delete on a Gmail label mailbox removes the label; a delete on `[Gmail]/All Mail` trashes the message — different operations, but the mailbox the ids came from loses exactly one entry per successful id either way, so that is what is compared. Two cases refuse to guess rather than guessing: a count Mail will not report yields `status: "unknown"` with `before`/`after` null, and a move whose **destination is the source mailbox** yields `status: "unknown"` with **`expected: null`**. No message should leave in that case, but what Mail does to the count when a message is re-filed into the mailbox it already occupies is unspecified — so there is no expectation to compare against, and the mailbox is reported with a `note` and never warned about. `expected` is nullable in the `countDelta` output schema for that reason, exactly as `before`/`after`/`observed` already were, and a null `expected` can never produce a warning.
- **`under` is reported but never warned about.** Fewer messages leaving than expected is routine — an account that flags deletions instead of removing them leaves the count unmoved while the operation genuinely succeeded, and new mail arriving mid-operation biases every reading in that direction. Warning there would fire on ordinary deletes on ordinary accounts, and a warning that cries wolf is ignored exactly when it matters. Only `over` warns.
- **What an `over` reading establishes — stated at its real strength.** It establishes that more messages left the source mailbox across the window of the operation than the operation accounted for: the data-loss direction, and the #155 signature. It does **not** establish that this server removed them. The reading is a before/after pair around a window, so any concurrent **departure** reads identically — a Mail rule firing mid-batch, a server-side filter, another client (phone, webmail, a second Mail.app), or an IMAP expunge landing between the two counts — and the warning text now names concurrent departure as the benign cause to rule out first. The asymmetry argument survives, but only for what it actually covers: concurrent **arrivals** cannot produce `over`, because an arriving message raises the after-count and biases the reading toward `under`. So `over` is the interesting direction and a strong signal, not a proof. Turning on the audit log is what settles it, because the collateral diff names what left.
- `imap:` ids are deliberately not reconciled — an IMAP UID names exactly one message in exactly one mailbox, so the mis-targeting class this instrumentation exists for cannot occur there. A batch of only `imap:` ids returns no `countDelta` rather than an invented one.
- The non-destructive batch tools (`batch-mark-as-read`/`-unread`, `batch-flag-messages`/`batch-unflag-messages`) generate byte-identical AppleScript to before: the instrumentation is requested per operation, not per server.

### Fixed

- **A duplicated id no longer fabricates an `over` warning on a correct delete.** A batch is a set of messages: two occurrences of one id name the same message, and Mail can only delete it once. The ids are now deduplicated on the numeric value actually sent to AppleScript (so `"75811"` and `" 75811"` collapse too) and the batch returns one result per distinct id, making `success` a count of messages rather than of list positions. Previously the second occurrence was counted as another operand while the mailbox only ever lost one message, so `expected` disagreed with the count and the always-on warning fired — naming #155 — on an operation that did exactly the right thing. `expected` is also now derived from the record stream's own 1-based positions, which are unique by construction, instead of through an id-keyed map.
- **The forensic report can no longer outlive the operation it describes.** It is cleared at the start of **every** message mutation — instrumented or not, batch or single — so an unconsumed `batch-delete-messages` report could not be handed back by a following `batch-mark-as-read`. Previously only the instrumented paths cleared it.

### Security

- **The audit log's default records what identifies a message, not what it says**: RFC Message-ID, `date received`, mailbox, account and numeric id. Enough to say _which_ message; nothing about its contents.
- **Subjects require their own opt-in** (`APPLE_MAIL_MCP_AUDIT_SUBJECTS=1`). A subject line is frequently the entire sensitive payload, and it is not needed to diagnose #155 — the Message-ID already pins the message uniquely for whoever owns the mailbox.
- **Message bodies are never written, under any setting.** There is no default log location, so enabling the log is a deliberate act; the file grows without bound and is never rotated by this server, which the README states plainly.
- **The forensic stream is framed against its own contents.** The hole is in the values the stream carries that are **read inside the AppleScript**, after TypeScript-side escaping no longer applies: the RFC Message-ID (always), `date received`, the subject (under `APPLE_MAIL_MCP_AUDIT_SUBJECTS`), the account and mailbox names Mail returns at runtime, the error text Mail composes, and the candidate list built when an id is ambiguous. Anyone who can send mail controls the first of those, so a crafted Message-ID carrying a record separator plus a forged `RECON` tag could inject a reconciliation record and fabricate the exact `over` warning this feature exists to produce — reachable only with the audit log enabled, which is precisely when someone is chasing a real incident and can least afford invented evidence. Every one of those values is now stripped of the stream's structural bytes **at the source, in the same AppleScript that reads it**, and the replacement is `U+FFFD` rather than nothing, so an altered value shows that it was altered.
- **The TypeScript-side stripping of account and mailbox names is defence in depth, not a hole that was open.** `escapeForAppleScript` already removes every `[\x00-\x1f\x7f]` byte from an interpolated literal, so a name could not have carried a delimiter into the script in the first place. It is stripped explicitly anyway, at **every** emitter — including the ones whose values are ordinary, like the "source mailbox not found" record — because an invariant with exceptions is not an invariant: the next emitter gets written by copying whichever one its author happened to read. The visible difference is that an altered name now shows as altered (`U+FFFD`) instead of being silently shortened into something that reads as a real mailbox name.
- **Nothing is written to stdout.** stdout is the JSON-RPC transport; the audit record goes to the configured file and incidental diagnostics to stderr, and a failed write is reported and swallowed rather than failing a mutation that already happened. A test asserts the audit path never touches stdout.

### Documentation

- New README section **Auditing destructive operations** — the `countDelta` shape and its four-valued `status`, what an `over` warning does and does not establish (with concurrent departure named as the first thing to rule out), the three environment variables, an example collateral record, and what the log file contains, costs and where it goes.
- `countDelta` noted on all four destructive tools in the Tool Reference, plus an Effect-reconciliation row in the Diagnostics feature table.

### Internal

- `runBatchOperation`'s per-source-mailbox group key is now one shared `groupKey()` helper. It was two inline template literals with different separators, which made every reconciliation lookup miss and report `expected: 0` — i.e. the precise false alarm this feature must never emit.
- **`src/services/appleMailManager.ts` is text again.** Every key separator is written as the escape `\u0000` instead of a literal NUL byte (six sites, one of them pre-existing). A single raw `0x00` makes the file binary to `ripgrep`, which then refuses to search it at all, and to plain `grep` — on the largest source file in the repo.

## [2.10.16] - 2026-08-13

Follow-up to the 2.10.15 batch-scoping fix (#152). That release bound each numeric id to the mailbox it was listed from; this one closes the gaps that left it unreachable, unexplained, or unusable in practice.

### Fixed

- **The refusal message never reached the caller.** 2.10.15 added a real diagnostic — an ambiguous id fails naming every mailbox that holds it — but `hybridBatchCounts` discarded the AppleScript path's per-id `error` strings, keeping only a count. So a user whose batch was correctly refused saw `Deleted 22 message(s), 2 failed` and nothing else, with no way to learn which ids were ambiguous or what to do about it. The distinct reasons now appear in the tool's text response and in an `errors` array on the structured result. `errors` is **declared** in the batch output schema so the failure channel is part of the advertised contract — a client can rely on its shape and code against it. (Declaring is not what makes it deliverable: `registerTool` wraps every `outputSchema` in `z.object(shape).passthrough()`, so these tools advertise `additionalProperties: true` — verified against the built server — and an undeclared key would be carried through, not rejected.)
- **`errors` reached only two of the three outcomes.** When _every_ id failed — the outcome a caller most needs to act on — the response was text-only, so nothing appeared in `structuredContent` at all. All three outcomes now carry the same structured payload.
- **The structured `errors` array was unbounded** while the text tail was capped at 5 distinct reasons, so a 100-id all-ambiguous batch emitted 100 long strings, each naming every mailbox holding that id. It is now deduplicated and capped at 20 distinct reasons, with `errorsTruncated: true` set when the cap bites, so a short list is never mistaken for the whole story.

### Added

- **`sourceMailbox` / `sourceAccount` on all six batch tools** — the mailbox the numeric ids were listed from. The id→location binding introduced in 2.10.15 lives in per-process memory, so a client that reconnects, restarts the server, or replays a stored list of ids has an empty index: every id falls to the whole-tree path and, on a label store where one message answers to the same id in `INBOX`, `Important` and `All Mail`, is then refused as ambiguous. Naming the source mailbox keeps those ids on the scoped path. An explicit scope also overrides a stale remembered location. For `batch-move-messages` these name the **source**, distinct from `mailbox` (the destination). `imap:` ids already encode account + mailbox + UID and ignore both.
- **`sourceMailbox` works on its own.** It initially required `sourceAccount` as well, so a lone `sourceMailbox` was silently discarded and its ids fell back to the whole-tree path — where a label-store id is then refused as ambiguous, i.e. exactly the failure the parameter exists to prevent. An omitted `sourceAccount` now means the default account, as it does everywhere else in this server, rather than "ignore the argument you were given". The safety property is unchanged and absolute: if no account can be resolved, those ids **fail** with an error telling you to pass `sourceAccount` — there is no fallback to scanning and guessing.
- **`AppleMailManager.noteMessageLocation(id, account, mailbox)`** — registers a known id→mailbox binding directly, for callers that obtained ids outside this process.

### Documentation

- README Batch Operations gains a paragraph on why the remembered binding is per-server and when to pass the source mailbox explicitly, plus `sourceMailbox`/`sourceAccount` rows on every batch tool's parameter table.
- **Corrects the mechanism 2.10.15 gave for #152.** That entry, and the code comments it came from, said `mailboxes of account` "yields INBOX late", so ids listed from INBOX were applied to the `Important`/`All Mail` copies instead. Mailbox order is a property of the store, not a rule: on the reporting account `list-mailboxes` walks INBOX 1, `[Gmail]/All Mail` 5, `[Gmail]/Important` 9, `Sales Spam` 12. The actual mechanism is that first-match-wins hands the operation to whichever alias the walk reaches first, so **any** source mailbox reached late loses — which is the `Sales Spam` vs `All Mail` case that was reproduced. INBOX happened to be first there, not last. The comments now describe it that way, and mark the ordering as observed rather than guaranteed.

## [2.10.15] - 2026-08-13

### Fixed

- **Every by-id message mutation could land on a different message than the one you named, and report success for it** (#152). A Mail.app numeric message id is unique only _within a mailbox_, and a label store (Gmail, iCloud) exposes one message in several mailboxes under the **same** id — verified on a real account, id `75815` is reported simultaneously by `All Mail`, `Sent Mail` and `INBOX`. `move-message`, `delete-message`, `batch-move-messages`, `batch-delete-messages` and the batch read/flag ops all walked every account's every mailbox and applied the operation to the **first** match. `mailboxes of account` yields `INBOX` late, so an id listed from INBOX was reliably operated on in `All Mail`/`Important` instead: the call reported success, the INBOX message stayed where it was, and a different copy was moved or deleted. The reported `success` count was the number of ids passed, not the number of messages actually affected, so it could not be used to verify the outcome either.
- **Mutations are now scoped to the mailbox the id was listed from.** The fix reuses `idLocationIndex` — the id→(account, mailbox) map that every `list-messages`/`search-messages` already populates, and that the read paths already consult for exactly this reason — so the normal list-then-mutate flow now opens the one right mailbox instead of guessing. This also removes the full account→mailbox tree walk from the batch path, so batches touch far fewer mailboxes than before.
- **An id with no recorded source mailbox is refused when it is ambiguous, rather than resolved to an arbitrary copy.** Ids supplied out-of-band (or evicted from the index) are looked up across all mailboxes; if exactly one holds the id the operation proceeds as before, and if several do the call fails naming the candidate mailboxes and asking you to list or search that mailbox first. Silently mutating whichever copy sorted first is what made the original bug invisible.
- Note for callers that already use `imap:` ids: those were never affected. They encode account + mailbox path + UID, so they were always unambiguous — this bug was specific to the bare-numeric AppleScript ids returned when no IMAP account is configured.

## [2.10.14] - 2026-08-13

### Documentation

- **`resolve-message-id` has been advertised since 2.8.0 and was never in the README's Tool Reference** — 50 tools on the wire, 49 documented. Nothing surfaced it: the tool works, `tools/list` returns it, and every check in this repo compared the README only to itself. It now has a full entry (parameters, return shape, the account/INBOX-first scoping), including the point 2.10.1 corrected everywhere else: it is **not** needed to apply a flag color any more. An agent that believes otherwise resolves `imap:` ids purely to color a flag and reintroduces the AppleScript/TCC dependency 2.10.0 removed — the dependency that previously killed four consecutive scheduled jobs.
- **New guard: `src/docsTruth.test.ts`, which checks the docs against the CODE rather than against themselves.** `readmeEscaping.test.ts` and `claudeMdEscaping.test.ts` prove one section of one doc is internally consistent; they cannot see a doc that is coherent and wrong. This one asserts three things across `README.md`, `CLAUDE.md` and `docs/*.md`: every ` ```json ` fence parses as JSON (a malformed example in setup docs breaks whoever copies it); every `APPLE_*` environment variable the docs name exists somewhere under `src/`, with tests excluded, so a renamed or deleted knob cannot keep being advertised; and the README's `## Tool Reference` documents **exactly** the tool surface the built server advertises over stdio — both directions, so a tool shipped without docs and a renamed tool whose docs stayed behind each fail, with the offending names printed. The tool list is read off the wire, not regexed out of `src/index.ts`, because the wire is the contract users see. Every assertion also fails when it finds nothing to check, so deleting the inputs cannot make the suite pass on an empty set.
- **Two fence retags, both honest rather than allowlisted.** The `"args": ["${CLAUDE_PROJECT_DIR:-.}/build/index.js"]` example is a one-line fragment, not a JSON document, so it is now ` ```text ` — the tag the escaping section already uses for the identically shaped `"body": "…"` fragment. The IMAP `env` blocks in `README.md` and `docs/IMAP-SETUP.md` were tagged ` ```jsonc ` while containing no comment: plain valid JSON, where the tag bought nothing but exemption from the parse check. They are now ` ```json ` and are checked, and a companion assertion makes that permanent — a ` ```jsonc ` block with no comment in it fails, so the tag cannot become a way to opt out.

No runtime code changed; the committed `build/` bundle is byte-identical.

## [2.10.13] - 2026-08-13

### Documentation

- **The README's backslash-escaping instruction was wrong, and the README is the copy that ships.** It told agents to send four backslashes to produce one literal backslash — `Windows paths: C:\Users\ → C:\\\\Users\\\\ in JSON`, and the same four-backslash form in the worked `send-email` example and in the shell-path and regex bullets. A JSON string literal containing four backslashes decodes to **two** literal backslashes, so an agent that followed the instruction sent `C:\\Users\\` and the recipient got a doubled backslash in every path, regex, and escaped space in the message body. The correct form is two backslashes per literal backslash, which is what this repo's `CLAUDE.md` already said — so one repo carried two contradictory instructions, and the wrong one was the published one (`README.md` is in `package.json` `files[]`; `CLAUDE.md` is not). Every four-backslash instruction is now the two-backslash form.
- **The sentence explaining the rule was self-contradictory and is rewritten.** It read "The `\\\\` in JSON becomes `\\` in the actual string, which represents a single `\`" — but `\\` in the resulting string is two characters, not one. It now states the rule plainly: in a JSON string literal, `\\` (two characters) denotes one literal backslash, and four denote two.
- **Dropped the Windows examples from `README.md` and `CLAUDE.md`.** This package is `os: ["darwin"]` and drives Mail.app through AppleScript; a `C:\Users\` example is generic MCP boilerplate that was never localized to these servers — and it is precisely where the four-backslash error lived. Replaced with macOS-native examples of equal teaching value: a shell path with an escaped space (`~/Library/Mobile\ Documents/…`, whose unescaped form is not even valid JSON, so the failure mode is real rather than cosmetic) and a regex (`\d+`). Nothing is lost for Windows users: the table's generic rows (`\` → `\\`, `\\` → `\\\\`) are platform-neutral and still cover drive paths.
- **`README.md` is now covered by an executable doc guard** (`src/readmeEscaping.test.ts`), which is why this bug survived: the guard added a day earlier checked `CLAUDE.md` only — the file that does **not** ship — while the file that does ship went unchecked. It now asserts that every "common patterns" bullet is self-consistent (JSON-decoding the "send this" side yields the "you want" side — the exact assertion that would have caught this), that each worked example decodes to its `→ arrives as:` annotation (parsing the fenced JSON block as JSON and reading its `body` field, rather than eyeballing backslash counts), that every "Incorrect" example genuinely fails to parse, and that neither doc reintroduces a Windows drive path. Each assertion also fails when it finds nothing to check, so a doc rewrite cannot make the suite pass vacuously.

No runtime code changed; the committed `build/` bundle is byte-identical.

## [2.10.12] - 2026-08-12

### Fixed

- **Every tool was refused by JSON Schema 2020-12 clients, because the advertised schemas declared the draft-07 dialect** (#147). The symptom is total: the server connects, then each tool is rejected with `Tool '<name>' has an invalid outputSchema: JSON Schema declares an unsupported dialect ("$schema": "http://json-schema.org/draft-07/schema#"). The default validator supports JSON Schema 2020-12 only.` The MCP SDK's `server/mcp.js` calls its zod→JSON Schema converter with **no target**, so `mapMiniTarget(undefined)` resolves to `draft-7` and every emitted `inputSchema` **and** `outputSchema` gets stamped with the draft-07 `$schema`. MCP has since standardized on 2020-12, so a conforming client discards the whole tool list. Outgoing `tools/list` payloads are now normalized to 2020-12 at the transport boundary — the only public seam that does not reach into SDK internals.
- **Upgrading zod does not fix this**, so don't try it: verified empirically against SDK 1.30.0 + zod 4.4.3, whose v4 (`zod/v4-mini` `toJSONSchema`) branch still emits draft-07 because the SDK never passes a target. The normalizer is version-independent and keeps working if the SDK's default ever changes.
- The rewrite is a true dialect conversion, not a string swap on `$schema`: `definitions` → `$defs` (with `#/definitions/X` refs repointed at `#/$defs/X`), tuple-form `items` → `prefixItems` (with a sibling `additionalItems` → `items`), `dependencies` → `dependentRequired`/`dependentSchemas`, and boolean `exclusiveMinimum`/`exclusiveMaximum` folded into their numeric 2020-12 form. Nested subschemas are stripped of their own `$schema` so only the document root declares a dialect. Today's schemas contain none of those constructs — the conversion is a no-op on them — so the converter exists to keep the emitted schemas honest if a new zod construct introduces one.
- **The conversion is position-aware, so a tool parameter that happens to share a keyword's name is never rewritten.** A `properties` map's keys are caller-chosen parameter names, not schema keywords: without this, a parameter named `definitions` would be renamed to `$defs` on the wire and one named `$schema` would be **silently deleted** — while `required` still named the original, producing a schema no input could satisfy — and parameters named `dependencies` or `additionalItems` would be restructured or dropped. The same distinction applies to `enum`/`const`/`default`/`examples`, which hold instance **data**: recursing into them would rewrite a caller's literal values as if they were schema keywords. Keyword rewrites now apply only at schema positions; `properties`, `patternProperties`, `$defs` and `dependentSchemas` have only their **values** converted. No tool on the current surface hits a corrupting name, so this was latent rather than live — fixed before the release rather than after.
- No tool, parameter, or output shape changed: all 50 tools still advertise the same schema bodies, now under the 2020-12 dialect. `test/output-schema.test.ts` boots the real bundle over stdio and asserts, on the wire, that every advertised schema declares 2020-12, mentions no draft-07, uses no draft-07-only construct, and carries no nested dialect declaration.

## [2.10.11] - 2026-08-12

### Security

- **Bumped `imapflow` 1.6.3 → 1.6.5, which blocks IMAP command injection.** Upstream's 1.6.4 is described as "block IMAP command injection and harden rev2 protocol handling", and 1.6.5 resolves regressions from that hardening and hardens further. `imapflow` is not a development dependency here — it is the IMAP client behind every direct-IMAP path (search, move, archive, counts, the whole non-AppleScript surface) and it is **inlined into the committed `build/index.js`**, so every published artifact before this one carried the unhardened version. Recorded under Security rather than left as the automated "dependency bump" line, because the shipped bytes changed in a way that matters.

### Changed

- Bumped `nodemailer` 9.0.3 → 9.0.4 (also inlined into the bundle; SMTP send path) and the `typescript-eslint` toolchain 8.65.0 → 8.66.0 plus `globals` 17.8.0 → 17.9.0 (development scope only). Committed bundle rebuilt. (#145)

## [2.10.10] - 2026-08-10

### Fixed

- **An account switched OFF in Mail.app is no longer counted as an unreadable one, which could make an unscoped `get-unread-count` / `get-mail-stats` report a spurious `partial`** (#143). `planCountSources` assigned every Mail.app account a source — its matching IMAP config, else AppleScript — without consulting the account's `enabled` flag. A disabled account has no live connection, so an AppleScript count against it can fail server-side (AppleEvent -10000); that failure was folded into `failedAccounts` and the result marked `partial: true`, whose text tells the caller "the real total is higher". For a deliberately-disabled account that is simply untrue — nothing is missing and the total is exact. This is the same condition `guardAccountEnabled` already refuses for mailbox writes; the count planner just never applied it. A disabled account with no IMAP config is now **not a source at all** rather than a failing one.
- The symptom is **intermittent, not constant**: Mail only errors on a disabled account in some states, so the same call can return a clean count on one run and a spurious `partial` on the next. Don't expect it to reproduce on demand.
- Scope is deliberately narrow: a disabled Mail account that **does** have an IMAP config is still counted, over IMAP. IMAP talks to the server directly and does not care about Mail's toggle, and the config is an explicit "read this account" instruction — that is how a mailbox stays readable by this server while staying out of Mail.app's UI. An account whose `enabled` flag is absent is treated as enabled, so backends that don't report it are unaffected.

Found by a scheduled TCC watchdog whose canary read the resulting partial as a possible Apple Events reset. It was not one: a real grant loss fails _every_ AppleScript account, not a single named one while the others return counts.

## [2.10.9] - 2026-08-08

### Fixed

- **`get-mail-stats`' overall deadline could not see time the call spent queued, so it still failed to bound the call** (#135, second follow-up). 2.10.8 put every step of the tool under one wall-clock deadline; this puts the _wait to become the running call_ under it too. Every tool call is serialized through the AppleScript gate (#11), so concurrent calls run strictly one at a time — but the deadline clock started on the handler's first line, which only runs once the gate releases. A call therefore measured its own execution and none of its wait, while the caller had been waiting since it sent the request. Measured here on 3 IMAP accounts: three concurrent unscoped calls returned at **5.5s / 10.3s / 15.6s** — a 1×/2×/3× staircase of the ~5.2s solo cost — and with `APPLE_MAIL_MCP_STATS_DEADLINE_MS=6000` the third still returned **`partial: false` at 15.9s**, having spent ~10s queued that the 6s deadline never charged for. This is the same shape as the 2.10.8 bug one level up: bounding the handler does not bound the request. The deadline is now anchored at **arrival**, before the gate, so queue wait is spent from the same budget as the work.
- **A queued-out call now fails fast and names the queue, instead of doing work the caller will never see.** Arriving with the deadline already spent used to mean starting a full fan-out anyway — pushing the answer past the client request timeout that was about to fire, and reporting a cause (slow account, tight budget) that was not the real one. It now returns immediately, says how long it waited, and points at the actual remedy: issue the calls one at a time, or prefer `get-unread-count`. Raising `APPLE_MAIL_MCP_STATS_BUDGET_MS` cannot help here, because the remaining deadline caps the per-account budget.
- **Queue wait is now reported rather than invisible.** Both `get-mail-stats` paths add a `queueWaitMs` field (and a line of text) when a call waited ≥1s, and the `PARTIAL` warning attributes the shortfall to the queue when the queue is what consumed the deadline. This is the number that explains a measurement no budget accounts for: @ismyemailaddress reported unscoped calls succeeding in 28–29s against a 25s per-account budget, and batches of 3 and 5 concurrent calls taking ~74s and ~123s — both ≈ N × the single-call cost, which is the serialization staircase, not intermittency.

### Changed

- **`withErrorHandling` stamps each call's arrival time before the serial gate** and exposes it through `currentCallTiming()` (`AsyncLocalStorage`, so it survives awaits inside a handler and cannot leak between concurrent calls). Any tool working to a wall-clock deadline can now anchor it where the client does. No handler signatures changed.
- **New manual harness `test/stats-queue-harness.mjs`** fires N concurrent unscoped calls at a real IMAP setup and reports **per-call** send→response latency, which is what distinguishes server-side serialization from a client that serialized its own dispatch — batch-only timing cannot. It fails if any call outlives the deadline, or if calls clearly queued yet none reported it. Confirmed to be a real guard rather than a tautology: the shipped 2.10.8 bundle fails it (worst call 13.9s against a 6s deadline, all three claiming `partial: false`) and 2.10.9 passes. Unit coverage for the timing seam itself is in `src/tools/respond.timing.test.ts` (arrival stamped before the gate, per-call isolation, survives awaits, no leak after an erroring call).

### Security

- **Floored `js-yaml` to `^4.3.1`, clearing GHSA-5p4m-2wfm-xmqj (high).** Quadratic CPU consumption while resolving `!!omap` keys — a malicious YAML document can be made to burn CPU superlinearly in the number of map entries. The advisory notes the CVE-2026-59870 fix was never backported to the 3.x line, so 4.3.1 is the first complete release. `js-yaml` reaches the tree as `eslint` -> `js-yaml`, which is **development scope**, and it does not appear in the committed `build/index.js` — verified, 0 references — so no published artifact ever carried it and this owes no version bump. The override entry already existed here as `js-yaml: ^4.2.0`, a floor written for an earlier advisory: **an out-of-date floor is not something a caret range protects against**, because a caret only stops the tree moving backwards, never forwards onto a newer fix. The sibling repos carried no `js-yaml` entry at all and were floored for the first time.
- **Raised the `postcss` floor from `^8.5.15` to `^8.5.23`,** the patched release for GHSA-fxqj-rqcc-2cmp (moderate). Same defect as above in a second entry: the floor sat below the fix it was meant to enforce. The tree resolved a safe 8.5.25 anyway, because `vite`'s own range pulls it forward — so nothing was exposed, but the override was not doing the job it documented. Now matches apple-notes-mcp and apple-photos-mcp.

## [2.10.8] - 2026-08-07

### Fixed

- **`get-mail-stats` with no `account` could still die as a bare `-32001` with nothing returned** (#135, follow-up). 2.10.6 made the IMAP fan-out concurrent and gave each account a budget, which fixed the common case — @ismyemailaddress confirmed the scoped path and two of three unscoped calls on the same four-account setup — but one call in three still timed out with no `partial` and no `failedAccounts`, exactly the dead call the fix was meant to remove. The reason is that bounding each step separately does not bound the call: the per-account budget never covered the **Mail.app account enumeration that runs before the fan-out**, and that is its own blocking AppleScript read with a 30s cap. Worst case was therefore their **sum** — 30s enumerating + 25s counting — which is already past a typical 60s client request timeout, so no budget could fire in time. It was intermittent because the enumeration is cached for 60s: a warm cache made it free (the reporter's 28–29s runs, which are the fan-out alone), a cold one paid full price. Every step now draws from **one wall-clock deadline** for the whole call, `APPLE_MAIL_MCP_STATS_DEADLINE_MS` (default 50s, minimum 2s), so the tool is bounded rather than each of its parts, and whatever does not fit is reported instead of killing the call.
- **A failed Mail.app account enumeration no longer takes `get-mail-stats` down with it.** The enumeration now gets a bounded slice of the deadline (30%, capped at 10s) rather than the blanket 30s, and failing it degrades instead of aborting: every IMAP account is knowable from config alone, so the call falls back to counting those and names `Mail.app accounts (AppleScript enumeration)` in `failedAccounts`. Previously a wedged Mail.app produced no answer at all, even for accounts that never needed Mail.app.
- **The AppleScript half of the merged path was unbounded and could silently under-report.** Each non-IMAP account is counted with `listMailboxes`, whose own default timeout is **60s** — one such account could overrun any client request timeout on its own, and on failure it returned an empty list that was summed in as **0**, understating the totals while reading as a real answer (the #130 silent-zero class, still present here). Those reads are now charged against the remaining deadline and go through a new `listMailboxesChecked()`, so a failed or out-of-time account is named in `failedAccounts` rather than contributing a zero. `execSync` blocks the event loop, so these cannot be bounded by a `Promise` race from outside — the caller's remaining time is threaded down to `executeAppleScript`'s own SIGKILL-backed timeout, which is what the new tests assert.
- **`move-message` silently moved mail to the wrong mailbox when a leaf name matched more than one** (#137). Resolution matches a full path first, then falls back to the leaf name — which is what keeps names stored before `list-mailboxes` reported full paths (`Thornlands/Home Reno` rather than `Home Reno`) working. That fallback used `.find()`, so with `Archive` under both `Work` and `Thornlands`, passing `Archive` resolved to whichever the server happened to list first **and reported success**. A silent wrong move is worse than a refusal: the messages are in a plausible-looking wrong folder and nothing surfaces the mistake, so an agent moving a batch has no way to notice. All leaf matches are now collected, and more than one is refused with an error naming every candidate and asking for the full path. Exact-path matches still win outright and a single leaf match still resolves, so only the genuinely ambiguous case changes. Applies to `move-message`, `batch-move-messages`, `delete-mailbox` and `rename-mailbox`, which all shared the one resolver.

### Documentation

- **`APPLE_MAIL_MCP_STATS_DEADLINE_MS` documented** in the README env-var table, `docs/IMAP-SETUP.md`, and the `get-mail-stats` tool reference, including why per-step budgets were not sufficient and the advice to keep the deadline below the client's request timeout.
- **The mailbox-destination rule is now written down** rather than implied: the README's `move-message` entry documents full-path-then-unique-leaf matching and the ambiguity refusal, and `CLAUDE.md` tells agents to retry with the full path from `list-mailboxes` instead of guessing another name. `CLAUDE.md` also explains the `Mail.app accounts (AppleScript enumeration)` entry that can now appear in `failedAccounts`.

## [2.10.7] - 2026-08-06

### Fixed

- **One mailbox declared twice was counted twice by every merge-across-accounts tool.** IMAP accounts were deduplicated on the account **label**, so a config that declares the same mailbox through both the legacy singular keys (`APPLE_MAIL_MCP_IMAP_USER` + `_IMAP_ACCOUNT`) and an `APPLE_MAIL_MCP_IMAP_ACCOUNTS` entry carrying a different nickname produced **two** account specs — a different nickname walks straight past a label comparison. Nothing downstream re-checked, so every caller that fans out over the account list visited that mailbox twice and summed it twice. Measured live on a four-identity config where two identities are one Gmail mailbox: `get-unread-count` reported **23 against a true 15** (the duplicated mailbox's 8 counted twice), and `get-mail-stats` inflated both the message and unread totals the same way. Deduplication now keys on the **resolved `(host, port, user)` triple** — the mailbox's actual wire identity — through a new `imapIdentityKey()` that the connection pool's `poolKey()` also delegates to, so the pool's notion of "the same account" and the enumerator's are the same function and cannot drift apart. Host is folded case-insensitively (DNS is); the user local part is **not** folded, because RFC 5321 leaves it case-sensitive and silently dropping a real account would be worse than the double-count. The label check is kept as a secondary guard so two genuinely distinct mailboxes still cannot share one nickname.
- **Collapsing that duplicate does not break the nickname it collapsed.** The dropped entry's label is retained as an alias of the surviving account, so a caller already passing `account: "<nickname>"` keeps resolving to the same mailbox — it is simply no longer a second account. The three places that matched a selector against an account (the read-routing gate, the config resolver, and the composite-id ownership check) now share one `specMatchesSelector()` predicate instead of three copies of the same expression.
- **`doctor` reported `connection failed: undefined` for every account on an `APPLE_MAIL_MCP_IMAP_ACCOUNTS`-only setup** (#138). `imapHealthCheck`'s "is IMAP configured?" gate tested only the **legacy** `APPLE_MAIL_MCP_IMAP_USER`, so a config that declares its accounts solely through the documented multi-account JSON array — with no legacy singular keys at all — short-circuited to `{configured: false, ok: false}` carrying **no error field**, for every account, without ever attempting a connection. `doctor` interpolated that absent field straight into its message, producing the literal word `undefined` where the diagnosis should be. The gate now asks the same enumerator every other caller asks, so an ACCOUNTS-only config is correctly seen as configured and each account gets a real connection attempt and a real error. Setups that also set the legacy keys were unaffected, which is why this survived so long. Reported by **@jarrah31**.
- **`doctor` can no longer render the string `undefined` at all.** The failure branch interpolated an optional field bare; it now falls back to words, so any future health-check failure that carries no message still reads as a diagnosis rather than as a bug. Covered by a test that asserts the rendered report never contains `undefined`.
- **The "IMAP not configured" error now names `APPLE_MAIL_MCP_IMAP_ACCOUNTS` as well**, instead of pointing only at the legacy singular variable — the same asymmetry that produced #138, in user-facing text.

### Docs

- **`docs/IMAP-SETUP.md` now states that `APPLE_MAIL_MCP_IMAP_ACCOUNTS` is sufficient on its own** — the "Multiple accounts" section described the legacy vars as defining the first/default account and the array as adding "the rest", which reads as though an array-only config is unsupported. It is supported, it is what @jarrah31 was running in #138, and the first array entry becomes the default. The env-var reference no longer says only `APPLE_MAIL_MCP_IMAP_USER` enables IMAP. Also documents the rule the dedupe fix enforces: don't declare one mailbox twice, because an account's identity is its resolved `(host, port, user)`, not its label.

### Changed

- **`version-guard` now treats CHANGELOG release headings as append-only.** The existing rule proved only that the _new_ version has a heading, which a PR can satisfy by **renaming an existing one** — retitling `## [1.1.12]` to `## [1.1.13]` leaves 1.1.13 documented and erases 1.1.12. apple-numbers-mcp #54 did exactly that, and because nothing downstream reads CHANGELOG.md it stayed invisible until an audit found the missing heading. Every `## [X.Y.Z]` heading present at the base must now still be present; adding is free, renaming or deleting one fails with an error naming the lost version. Verified by replaying #54's real base and post-merge files (fails, naming 1.1.12) and against all four repos' current CHANGELOGs (74/63/21/24 headings, all pass). The check runs outside the bump branch, because a rename can land in a PR that bumps or one that does not, and compares against the **checked-out tree** — the merge result under `pull_request` — so a branch left open across a release is never blamed for headings it has not merged yet. Deleting CHANGELOG.md outright is an explicit hard failure. Accepted trade-off: deliberately archiving old entries out of the file now fails too, since the guard cannot distinguish that from the rename that erased 1.1.12.
- **`version-guard` now requires `## [Unreleased]` to be empty on a bump.** The heading rule proves the new version is documented _somewhere_; it says nothing about notes still parked under `## [Unreleased]`, which the release drains — everything on main ships in the next publish, so prose left under that marker describes released behaviour while claiming to be unreleased, and nothing renames the section later. Nothing guarded this before. The guard also asserts the marker still exists, since `dependabot-rebuild.yml` hard-exits without it. Bot PRs are unaffected: that workflow inserts its `## [X.Y.Z]` heading directly below the marker and leaves it empty — verified by running its exact auto-bump snippet against all four repos' real CHANGELOGs. The guard lives in `.github/`, which does not ship, so those two rules owe no version bump of their own. `version-guard.yml` is in `conformance-check.sh`'s byte-identical set, and apple-notes/numbers/photos already carry this change on `main`: the file here is now **byte-identical** to theirs, and the change is a pure insertion (70 lines added, 0 removed).

## [2.10.6] - 2026-08-06

### Fixed

- **`get-mail-stats` failed on every path; the schema half of it silently affected all 50 tools** (#135). Scoped to an account, the call died client-side with `-32602 … data must NOT have additional properties`, discarding a result the handler had computed correctly. The cause is that the **client** validates `structuredContent` against the JSON Schema the server _advertised_, and a bare zod raw shape renders as `additionalProperties: false` — so any field the schema does not enumerate is fatal. `get-mail-stats`'s IMAP branch spreads an `ImapStats`, which carries `perMailbox`; that key was never declared. The server never noticed, because zod's own parse _strips_ unknown keys instead of failing, which is exactly why the v2.3.0 migration's "all fields optional, no `.strict()`" was believed to be permissive: it covered optionality, not undeclared keys. Every tool is now registered through a wrapper that wraps its shape in `.passthrough()`, advertising `additionalProperties: true`. Measured against the shipped 2.10.5 bundle, **all 50 tools** advertised `additionalProperties: false`; `get-mail-stats` was simply the one whose payload tripped it. `perMailbox`, `partial` and `failedAccounts` are now declared as well, so the shape is documented rather than merely tolerated. Reported by **@ismyemailaddress**, whose diagnosis named the mechanism exactly, down to why the existing CI contract check could not catch it.
- **`get-mail-stats` with no `account` no longer times out on a multi-account IMAP setup** (#135). The all-accounts path counted each account **sequentially**, so wall clock was the _sum_ over every account, and each account is one IMAP `STATUS` per mailbox — on Gmail, every label. Four accounts overran the client's request timeout and the whole call died as `-32001` with nothing returned. The pool is per-account, so accounts do not contend: they are now counted **concurrently**, making wall clock the slowest account rather than the sum (measured on three real accounts: 16.9s → 9.3s). Each account is additionally bounded by `APPLE_MAIL_MCP_STATS_BUDGET_MS` (default 25s, minimum 1s), so one wedged account degrades to a partial result instead of taking the other three down with it.
- **A failed account no longer vanishes from `get-mail-stats` as a silent zero.** The IMAP fan-out's `catch` logged to stderr and continued, so an unreadable account contributed 0 to the totals with nothing in the result saying so — the same defect #130 fixed in `get-unread-count`, left behind in this tool. Unreadable accounts now set `partial: true` + `failedAccounts` and are called out in the rendered text. A **scoped** call gets an explicit error instead, since a partial result for the single account you asked about would be no result at all.

### Added

- **The outputSchema contract test now asserts that every tool tolerates undeclared keys.** The existing checks — every tool has an `outputSchema`, none requires a field — could not see this class: they inspect the advertised schema and round-trip only `health-check` and `doctor`, so a tool whose payload carries an undeclared key passes CI and fails in the user's client. The suite now fails any tool advertising `additionalProperties: false`. Verified as a real guard rather than a tautology: it reports 50 offenders against the 2.10.5 bundle and 0 against this one.

## [2.10.5] - 2026-08-05

### Added

- **`version-guard` now requires every version bump to be documented under a real `## [X.Y.Z]` CHANGELOG heading.** The guard already refused a bump to a version that was already on npm, but it never checked that the new version was described anywhere. Notes parked under `## [Unreleased]` are orphaned the moment the release ships: nothing in the release path renames that section — the `version` lifecycle script only syncs the plugin manifests — so the published version goes out undocumented while its release notes sit under a heading still claiming they are unreleased. apple-notes-mcp shipped 2.6.10 and 2.6.11 exactly that way before this check existed. A bump whose version has no matching heading now hard-fails the PR, with an error naming the heading to add. Keep an empty `## [Unreleased]` at the top regardless — `dependabot-rebuild.yml` hard-exits without that marker, and since it already inserts a real heading, bot PRs pass unchanged. The guard file lives in `.github/`, which does not ship, so this owes no version bump. (#124)

### Changed

- **Dependency bumps** (Dependabot): `@modelcontextprotocol/sdk` 1.29.0 → 1.30.0, `imapflow` 1.4.8 → 1.6.3, `globals` 17.7.0 → 17.8.0. `imapflow` is the runtime IMAP client, so this one ships: verified against the GreenMail `imap-integration` suite in CI and, locally, against all four real accounts (`doctor` connects to `imap.gmail.com` ×3 and `imap.mail.me.com`; `list-messages` fetches and parses live INBOX envelopes). Committed bundle rebuilt.

### Removed

- **`.hermes-plugin/` packaging docs** (`README.md`, `config.yaml`). Hermes Agent has no plugin/marketplace drop-in, so a directory of manifest-looking files was easy to misread as an installable package. The setup it documented is not lost — the `hermes mcp add` command, the `~/.hermes/config.yaml` `mcp_servers:` snippet, and the restart note now live inline in the README's "Other Hosts" section, which is where users actually look. Thanks to @maf4711 (#115). No effect on the published package: `.hermes-plugin/` was never in `package.json` `files[]`.

### Fixed

- **`version-guard` no longer demands a version bump for byte-neutral `src/` changes.** The shipped-bytes detector treated every non-test file under `src/` as shipped, but TypeScript there reaches users only after esbuild inlines it into `build/index.js` — so a comment-, formatting- or type-only edit that leaves the committed bundle byte-identical was hard-blocked, leaving only two bad options: publish a release of literally nothing, or do not write the comment. `src/**/*.ts` is now a first-cause detector that implies a bump only when `build/**` changed too. The exemption is sound rather than merely convenient: ci.yml's "Verify committed build/ matches source" step rebuilds and requires `git diff --quiet build/`, and it runs in the `test` job whose `test (22)`/`test (24)` contexts are required by branch protection — so at merge time an unchanged `build/` provably matches `src/`. Everything else under `src/` (the verbatim-shipped `*_reader.py` sidecars), `requirements.txt` and `build/**` stay unconditional detectors, and the rule is written fail-safe: only `.ts` counts as bundle-only, so any new file type under `src/` still requires a bump.
- **Dependabot auto-bump silently stopped staging its own changes.** `dependabot-rebuild.yml`'s bump step writes the patch version, syncs the plugin manifests and prepends a CHANGELOG entry, then staged them with `git add package.json CHANGELOG.md build .claude-plugin .agents codex .hermes-plugin .antigravity-plugin`. Once `.hermes-plugin/` was removed that pathspec matched nothing, and `git add` is all-or-nothing — it exited 128 and staged **none** of the others, with `2>/dev/null || true` hiding the failure. The following step re-adds only `build/`, so a Dependabot PR would have committed a rebuilt bundle with no version bump and no changelog entry, failing `require-version-bump` and blocking the automation that is meant to run without a human. Dropped the stale path, and dropped the error suppression so a future missing path fails loudly instead of silently skipping the bump.
- **`pnpm version` no longer fails after the `.hermes-plugin/` removal.** The `version` lifecycle script still ran `git add … .hermes-plugin …`; `git add` exits 128 on a pathspec that matches nothing, which would have broken the documented release step (`pnpm version <patch|minor|major> --no-git-tag-version`) for every subsequent release. The stale path is dropped from the `git add` list (#115).

### Security

- **Floored `hono` to `^4.12.34`, clearing GHSA-8j4g-w8fx-2239 (moderate) — the last open advisory on this repo.** 2.10.2 deliberately left this one out: the fix release was still inside the 24-hour `minimumReleaseAge` supply-chain soak, missing the cutoff by 41 minutes, and `pnpm install` refused it with `ERR_PNPM_NO_MATURE_MATCHING_VERSION`. No `minimumReleaseAgeExclude` carve-out was added then and none was added now — the soak is the point, and `hono` has **0 references in `build/index.js`**, so nothing vulnerable shipped while it waited. It matured at 2026-08-04T02:36:40Z. `pnpm audit` now reports **no known vulnerabilities**. The committed bundle is byte-identical, so no version bump is owed.
- **Moved both dev-only `brace-expansion` paths onto their complete fixes for GHSA-mh99-v99m-4gvg / CVE-2026-14257 (high)** — `1.1.18` on the v1 line and `5.0.9` on the v5 line. The two majors are floored independently because they are not API-compatible: ESLint reaches `brace-expansion` through `minimatch@3.1.5`, which requires the v1 CommonJS API, so forcing the v5 line the advisory names as patched into that path fails with `expand is not a function`; the upstream v1 backport is the only fix that applies without crossing that boundary. `minimatch@10.2.6` reaches the v5 line independently. Both floors are written as two-sided ranges (`>=1.0.0 <1.1.18`, `>=5.0.0 <5.0.9`) — a bare `<5.0.9` also matches `1.1.18` under semver and would drag the CommonJS path onto v5. The advisory's own first-patched versions (`1.1.17` / `5.0.8`) are **not sufficient**: they bound the accumulator in `combine` but never thread `maxLength` into `expandSequence`, leaving the sequence path (`{1..N}`, `{a..z..k}`) capped only by item count, so a padded sequence still materialises ~100,000 intermediate strings before the outer bound truncates (measured 4,606 ms / 176 MB RSS on `1.1.17` vs 9 ms / 61 MB on `1.1.18`, identical final output). `1.1.18` and `5.0.9` add the missing bound. Both were adopted only after clearing this repo's 24-hour `minimumReleaseAge` supply-chain gate, with no `minimumReleaseAgeExclude` carve-out and no audit suppression — `pnpm audit` will keep reporting the advisory until GitHub's metadata (which still lists `5.0.8` as first-patched, and so marks the entire v1 line vulnerable under semver) catches up. Dev toolchain only: `brace-expansion` is not in the shipped bundle, so the published package is unaffected, the committed bundle is byte-identical, and no version bump is owed. Thanks to @jjoanna2-debug (#119, #121, #123).

## [2.10.4] - 2026-08-03

### Fixed

- **A failed AppleScript transport is no longer reported as a legitimate zero or empty answer** (#130). `getUnreadCount` returned `0` and `fetchAccounts` returned `[]` whenever the underlying call failed — timeout, wedged Mail, missing Automation grant — and the error went only to the server's stderr, so the MCP payload was a clean success. An agent or unattended triage run saw `0 unread` / `No Mail accounts found` while Mail actually held thousands of unread messages. `list-messages`/`search-messages` already surfaced `partial` + `timedOutAccounts`; the count and account tools never got the same treatment. `fetchAccounts` now returns `null` on transport failure, which is deliberately distinct from `[]` ("Mail answered, and there are genuinely no accounts"). `list-accounts` returns an **error** naming the cause instead of "No Mail accounts found"; `get-unread-count` returns an **error** instead of `0`, and in the multi-account fan-out marks any unreadable source with `partial: true` + `failedAccounts` rather than folding in a silent zero. Reported by **@jacobjove** with a transport-wedge repro and exact code citations.
- **A failed account fetch is no longer cached.** Not in the original report, and it compounded the bug: `getCachedAccounts` stored the empty list on failure, so one timeout poisoned every subsequent call for the full 60-second TTL and Mail kept looking account-less long after it had recovered. Failures are no longer cached, and the last known-good list is served while the error stays reportable.
- **The IMAP branch of `get-unread-count` no longer silently undercounts.** Its `catch` logged a failed account and continued, so that account contributed 0 to the total with nothing in the result saying so. It now joins `failedAccounts`.

## [2.10.3] - 2026-08-03

### Fixed

- **`search-contacts` now returns the phone numbers it has always claimed to return.** The tool description promised phones twice ("find their email address(es)/phone(s)" and "Returns: … and phone numbers"), as did the README and `CLAUDE.md` — four claims, zero code paths. `contactsDb` was already reading phones in the same query that reads emails, and the handler discarded them one line before serialization, from both the rendered text and `structuredContent`. An agent asked to look up someone's number got a result with no phone and could only conclude the contact had none on file. Phones now appear in both projections; the query is unchanged, so this costs nothing.
- **Two setup-failure errors gained the mandated docs URL + `doctor` pointer** — the IMAP Keychain-password failure and the server-side mailbox refusal both explained the problem without telling the user where to go next.

### Documentation

- **Reconciled 22 verified claims against the live 50-tool surface.** The valuable class is docs the code disproves: the README documented a `search-contacts` `limit` (default 10) that does not exist and never truncated anything, so a complete result set reads as clipped; it said `get-unread-count` with no `mailbox` returns a cross-mailbox total, which 2.8.15 deliberately changed to INBOX-only because summing double-counted on Gmail; it listed `fetch-attachment` as numeric-id only when the schema accepts `imap:` ids; and **Known Limitations still said "No smart mailboxes" while the same README documents the four smart-mailbox tools shipped in 2.9.0**.
- **`skills/apple-mail/SKILL.md` still told agents `resolve-message-id` is "needed for flag colors"** — the eighth surviving copy of the text 2.10.1 corrected everywhere else, and the most consequential one, since an agent planning from the skill's tool table would resolve `imap:` ids purely to color a flag and reintroduce the AppleScript/TCC dependency 2.10.0 removed. The skill also had no smart-mailbox section at all; one was added (noting `create-newsletter-smart-mailboxes` defaults to `dryRun: true`). Edited at the canonical root `skills/` only, then `pnpm run sync:skills`.
- **Documented what was only true in the code:** `get-message`'s `mailbox`/`account` parameters (the documented cure for large-folder timeouts, previously undiscoverable), `get-mail-stats`'s `account` scope, `flagColorIndex` as the way to _read_ a flag color, and the fact that `search-contacts` needs **Node 22.5+** (`node:sqlite`) and Full Disk Access — returning an **empty list rather than an error** without them, so "no contacts found" could mean "cannot read Contacts". Smart-mailbox tools likewise need Full Disk Access and reported every read failure as "no smart mailboxes".
- **Removed obsolete guidance:** `docs/IMAP-SETUP.md` still taught the pre-2.6.0 rule that reads require a matching `account` argument to route to IMAP (since 2.6.0 they prefer IMAP automatically and fan out across configured accounts); the Development block told contributors to run `npm install`, which `package.json`'s own `preinstall` guard hard-fails; `SECURITY.md` described a numeric-only message-id regex superseded by `imap:` ids; and the Antigravity marketplace still advertised the removed Hermes packaging.
- **Corrected the privacy claim in `SECURITY.md` and the README.** Both said no data is sent to external servers. That is false once the opt-in IMAP/SMTP backends are configured — they connect to your provider, which is their purpose. Reframed as no **third** parties: nothing goes to this project or anyone else, everything stays on-device with the default AppleScript backend.

## [2.10.2] - 2026-08-03

### Security

- **Floored `fast-uri` to `^3.1.5` and `ip-address` to `^10.3.1`, clearing four advisories in the shipped bundle.** Both packages are inlined into `build/index.js` (18 and 6 references), so these shipped to every install. `fast-uri` is the instructive one: this file already carried `fast-uri: 3.1.4` as a _security floor_, written as an exact pin — and when GHSA-7p8r-x3mc-p8w7 (high) landed with a 3.1.5 fix, that pin became a **ceiling** holding the tree on the vulnerable release, so the advisory could never clear. Security floors are now written as caret ranges, which let patch fixes flow in while staying inside the major the parent's API expects. `ip-address` had a different failure: `express-rate-limit` → `@modelcontextprotocol/sdk` resolved 10.2.0 while `imapflow` → `socks` already resolved a clean 10.3.1, so the tree carried two copies and bundled the vulnerable one — the floor dedupes them and clears GHSA-mwp4-54f8-5fhr (high), GHSA-4xrf-jv44-h6hh and GHSA-22jq-vg5j-6vgg. `pnpm audit` now reports no high or critical advisories.
- **Deferred:** GHSA-8j4g-w8fx-2239 (`hono`, moderate) is not floored yet. `hono@4.12.34` published 2026-08-03T02:36Z and is still inside this repo's 24-hour `minimumReleaseAge` supply-chain gate, so `^4.12.34` fails the install outright with `ERR_PNPM_NO_MATURE_MATCHING_VERSION`. No `minimumReleaseAgeExclude` carve-out was added — the gate is the point. `hono` is reached via `@hono/node-server` and does **not** appear in the esbuild bundle (0 references in `build/index.js`), so nothing vulnerable ships in the meantime; the floor goes in once the release matures.

## [2.10.1] - 2026-08-03

### Fixed

- **Corrected the flag-color documentation and response that still said colors don't work over IMAP.** 2.10.0 made `flag-message` and `batch-flag-messages` write the color over IMAP as Mail.app's `$MailFlagBit0/1/2` keywords, but several places kept describing the old behavior, and one of them was not merely stale text: on the IMAP route `flag-message` returned `colorApplied: false` and the message `the "<color>" color was not applied — this is an IMAP-routed message and IMAP flags are colorless`, while in fact applying it. A caller checking `colorApplied` was told the opposite of what happened. Also corrected: the `color` parameter description, the `batch-flag-messages` tool description, the README's "Flag colors" note and its `batch-flag-messages` parameter row, and two source comments implying `resolve-message-id` is still required for color. This matters beyond tidiness — an agent reading those descriptions would resolve `imap:` ids to numeric ones purely to get a color, reintroducing the AppleScript/TCC dependency that 2.10.0 removed and that previously killed four consecutive scheduled jobs.

## [2.10.0] - 2026-08-03

### Added

- **Flag COLORS now work over IMAP — `resolve-message-id` is no longer needed for them.** Apple Mail stores a flag's color as the custom IMAP keywords `$MailFlagBit0/1/2`, a plain 3-bit field holding the 0–6 palette index. It is not carried by `\Flagged` (which really is colorless), but the bits ride alongside it in an ordinary `UID STORE`, so color is fully readable **and writable** over IMAP. `flag-message` and `batch-flag-messages` now apply the requested color on the IMAP route instead of reporting `colorApplied: false`, and reads expose `flagColorIndex`. Encoding verified against live Mail.app state: green (3) = bit0+bit1, blue (4) = bit2, purple (5) = bit0+bit2.

  This removes the last Mail.app dependency from color-keyed workflows. Previously a smart mailbox keyed on flag color could never match an IMAP-flagged message, so applying a color meant resolving to a numeric id and going through AppleScript — which needs Mail.app running, responsive, and holding a TCC Automation grant, and fails as an opaque 10s timeout when it is not.

### Fixed

- **Unflagging over IMAP now clears the color bits too.** Removing only `\Flagged` left `$MailFlagBitN` set, so a message read as unflagged over IMAP while Mail.app kept rendering it color-flagged until it resynced. Re-flagging in a different color also clears the bits it does not want, so the new color replaces the old index rather than OR-ing into a wrong one.

## [2.9.1] - 2026-07-29

### Changed

- **imapflow 1.4.7 → 1.4.8** (runtime dependency — ships inlined in the committed bundle). Upstream fixes a non-secure connection defaulting to POP3 port 110 instead of IMAP 143, and corrects the connection described in the OAUTHBEARER auth payload. Neither path is reachable from this server's configuration (TLS on 993 with password auth), so IMAP behavior is unchanged; verified against live Gmail and iCloud accounts.
- Dev tooling: `@typescript-eslint/eslint-plugin`, `@typescript-eslint/parser`, and `typescript-eslint` 8.64.0 → 8.65.0. Committed bundle rebuilt.

## [2.9.0] - 2026-07-23

### Added

- **Smart mailbox tools** — `list-smart-mailboxes`, `create-smart-mailbox`, `delete-smart-mailbox`, and `create-newsletter-smart-mailboxes`. Smart mailboxes are Apple Mail's criteria-based virtual views; AppleScript's `smart mailbox` / `intelligentes Postfach` terms don't compile reliably on localized (e.g. German) macOS, so these read and edit `~/Library/Mail/V*/MailData/SyncedSmartMailboxes.plist` directly. `create-newsletter-smart-mailboxes` scans recent INBOX mail for likely newsletter senders (volume plus List-Unsubscribe / noreply / repetitive-subject signals) and, with `dryRun: false`, creates one "NL: …" smart view per sender (defaults to a dry run). Thanks to @maf4711 (#105) for the feature and the German-localization diagnosis.
- **Safe, non-destructive plist writes for the smart-mailbox tools.** Each create/delete backs the plist up to `SyncedSmartMailboxes.plist.bak`, mutates a temp copy with a lossless single-entry edit (`plutil -insert -json` to append, `PlistBuddy Delete` to remove), validates it with `plutil -lint`, then atomically renames it into place — so existing smart mailboxes, including any with `<date>`/`<data>` criteria that `plutil -convert json` cannot represent, are preserved byte-for-byte and the live file is only ever replaced by a validated copy. The tools no longer run `killall Mail`; changes appear the next time Mail is launched.

## [2.8.16] - 2026-07-23

### Fixed

- **IMAP connection leak.** The pool released a dropped connection with only a graceful `logout()`, which can't complete once the server (Gmail) has already half-closed the socket — the FD then lingered in `CLOSE_WAIT` and, over hours of idle-timeout/reconnect churn, accumulated against Gmail's ~15-connections-per-account cap (observed ~10 `ESTABLISHED` + 12 `CLOSE_WAIT` to Gmail per long-lived server instance, the real source of the intermittent "cannot connect" cap pressure). `dropPool` and the per-call connect path now force-close the socket via `ImapFlow.close()` after the logout attempt, so the connection is torn down unconditionally even when the graceful path throws.

## [2.8.15] - 2026-07-23

### Fixed

- `get-unread-count` with no `mailbox` now counts **INBOX** instead of summing UNSEEN across every mailbox. The old sweep was both slow — a STATUS per label on a cold IMAP connection, dozens of serial round-trips that could overrun the MCP client's tool-call timeout — and **wrong on Gmail**, where one unread message simultaneously lives in INBOX, `[Gmail]/All Mail`, and each of its labels and so was counted several times over. Both backends are fixed: IMAP (`imapUnreadCount`) and AppleScript (`getUnreadCount`, which also carried the audit-#8 30s-timeout risk). INBOX is the meaningful "unread messages" figure; pass an explicit `mailbox` for any other scope. Per-account totals (no `account` given) are unaffected in shape — each account still contributes exactly once, now via its INBOX.

## [2.8.14] - 2026-07-22

### Security

- Override the MCP SDK's transitive `@hono/node-server` and `fast-uri` dependencies to patched releases (`@hono/node-server` 2.0.10, `fast-uri` 3.1.4), clearing the Hono static-file path-traversal advisory and the two `fast-uri` host-confusion advisories that the SDK's own ranges still resolve to. Fleet-wide companion to sweetrb/apple-notes-mcp#104 (@oliverames).

## [2.8.13] - 2026-07-21

### Changed

- Dependency bump via Dependabot; committed bundle rebuilt. (automated)

## [2.8.12] - 2026-07-20

### Changed

- CI/release hardening: `version-guard` now treats the committed `build/` bundle as shipped bytes (closing the lockfile-only and devDep silent-never-publish vectors) with an npm version-collision check; `publish.yml` gained a daily self-healing watchdog, manual dispatch, exact-version skip, CI-validated-commit checkout, and GitHub-Release self-heal; Dependabot bundle rebuilds now auto-bump a patch version; CI boots the committed bundle standalone on Node 20 every run; the bundle is now built with `--target=node20`, making the `engines.node >= 20` claim enforced at build time.

## [2.8.11] - 2026-07-18

### Fixed

- **`list-messages` now gets the same Gmail virtual-INBOX redirect as `search-messages`.** A Gmail-style account's literal "INBOX" mailbox is an empty shell — real received mail lives under the "All Mail"/"Important" special mailboxes. `search-messages` already redirected an INBOX-scoped call to that receiving set (BUG A1, 2.8.x), but `list-messages`/`listMessagesWithDiagnostics` bound the empty shell directly, so it silently returned a small, shifting subset of the account's real inbox (backed by Mail.app's own internal `id of msg`, which is not a stable identifier and is reassigned when the local envelope cache resyncs). Callers doing `list-messages` then `batch-move-messages`/`batch-flag-messages` on those ids could act on stale/incorrect message references. `list-messages` now scans the same "All Mail"/"Important" receiving set as `search-messages` for an INBOX-scoped call on a Gmail-style account, so the two report consistent results.

## [2.8.10] - 2026-07-18

### Security

- **Attachment reads and saves now enforce filesystem and size boundaries.** Saved attachments are resolved beneath the requested destination directory, reject traversal and existing symlink targets, and route temporary Base64 extraction through a directory rather than a caller-influenced file path. Inline attachments are capped at 25 MiB decoded, partial temporary materialization is cleaned up on failure, and standards-wrapped Base64 is measured without counting decoder-ignored whitespace.
- **SMTP From overrides are restricted to configured sender identities.** `send-email` email-form `account` values and `apple-mail-send --from` must match the SMTP login user, `APPLE_MAIL_MCP_SMTP_FROM`, or an address in `APPLE_MAIL_MCP_SMTP_ALLOWED_FROM`; rejected identities fail before a transport connection is created.

### Fixed

- **IMAP composite ids cannot be silently routed through a different account.** Single-message, thread, and batch operations now reject a genuinely mismatched account selector while treating a configured account label and its login email as equivalent aliases.
- **Message-ID lookup uses the shared AppleScript string escaper.** RFC Message-ID values are escaped consistently before interpolation into Mail.app queries.

## [2.8.9] - 2026-07-18

### Fixed

- **`get-message` now returns the stable RFC Message-ID on the AppleScript path, not just over IMAP.** A prior change surfaced `rfcMessageId` only in the IMAP branch; the Mail.app/AppleScript path still returned `null`, leaving callers with no stable `<…@…>` identifier for dedup/threading. It now reads Mail.app's native `message id` property (normalized, angle brackets stripped) so both backends return the Message-ID. Thanks to @Goaleve1 (#93).
- **`get-message` now resolves messages in large folders like "Sent Items" instead of timing out.** By-id fetches (`getMessageContent`/`getRawSource`) linear-scanned every mailbox of every account (700+ on a real multi-account setup) probing `whose id is N`; a message in a late-iterated folder was never reached before the AppleScript timeout, returning a false "not found." An `id → {account, mailbox}` index (FIFO-capped at 5000; a stale entry simply falls through to the full scan) recorded from every search/list/by-id result — plus optional `mailbox`+`account` hints on the tool — now opens the one right mailbox directly. Thanks to @Goaleve1 (#93).

## [2.8.8] - 2026-07-17

### Fixed

- **Message bodies no longer lose their line breaks on the AppleScript paths.** The audit-finding-#10 hardening (`escapeForAppleScript`) strips **all** ASCII control characters — including `\n` — before interpolating values into AppleScript string literals. Right for single-line fields (a raw newline would terminate the literal and open an injection window), but it also flattened every multi-paragraph body into one wall of text in `create-draft`, the AppleScript `send-email` fallback, `reply-to-message`, `forward-message`, and the serial-email / `use-template` flows that funnel through them. Bodies now go through a new body-only escaper (`escapeForAppleScriptBody`) that escapes backslashes and quotes in the same order, then converts CRLF / CR / LF to the two-character AppleScript escape sequence `\n` (a linefeed to AppleScript 2.0+) and tab to `\t`, then strips any remaining control characters — so no raw control character ever enters the emitted literal (the injection defense is fully preserved) while paragraph breaks survive. Subjects, addresses, account/mailbox names, paths, search queries, and rule expressions stay on the strict single-line escaper; SMTP transports were never affected.

## [2.8.7] - 2026-07-10

### Changed

- **`search-contacts` now reads the macOS Contacts database directly (Full Disk Access) instead of driving Contacts.app over AppleScript.** The old `tell application "Contacts"` path required an **Automation / Apple-Events** TCC grant for `node` → Contacts; on headless/scheduled hosts missing that grant it raised an **unanswerable permission prompt that hung until timeout**. The new reader (`src/utils/contactsDb.ts`) scans the AddressBook SQLite files — the top-level `~/Library/Application Support/AddressBook/AddressBook-v22.abcddb` plus every `Sources/*/AddressBook-v22.abcddb` — read-only via the built-in **`node:sqlite`**, needs only **Full Disk Access** (a stable grant the Node runtime already holds), and **prompts for nothing**. It matches the query as a case-insensitive substring of full name, organization, nickname, or any email address, returns emails and phone numbers, and de-duplicates across sources. Locked/absent source DBs are skipped rather than failing the search. Requires **Node ≥ 22.5** for `node:sqlite`; on older runtimes it logs one line and returns an empty list (it does **not** fall back to AppleScript, which would reintroduce the prompt). The `search-contacts` tool contract (inputs/outputs) is unchanged.

## [2.8.6] - 2026-07-09

End-user docs/discoverability pass: make setup findable for no-clone installs (npm registry, plugin marketplace) and make "not configured" errors actionable.

### Changed

- **"Not configured" errors now end with the absolute setup-guide URL + a `doctor` hint.** `SMTP transport is not configured…` / `No SMTP password found…` (`smtpMailer`), `IMAP not configured…` (`imapClient`), and the `apple-mail-send` CLI's config-failure hint all now point at `https://github.com/sweetrb/apple-mail-mcp/blob/main/docs/IMAP-SETUP.md` and suggest running the **`doctor`** tool, instead of referencing README sections the user may not have on disk. The URL lives in a shared `src/utils/docsUrls.ts` module also used by `doctor`.
- **"System Preferences" → "System Settings > Privacy & Security > Automation"** in permission-denied messages (`applescript.ts`, `appleMailManager.ts` health check) and in the README/SECURITY/skill docs — matching macOS 13+ naming.

### Fixed

- **README install commands now use the npm registry** (`npm install -g apple-mail-mcp`) instead of `github:sweetrb/apple-mail-mcp`; the GitHub form is kept only as a From-Source note (it builds from source and requires pnpm).
- **npm tarball is self-contained for docs:** `docs/` now ships in the package (`files` in `package.json`), and every README cross-file link (setup guide, CONTRIBUTING, LICENSE, plugin configs, TCC notes, header screenshot) is an absolute `github.com`/`raw.githubusercontent.com` URL, so links work from npmjs.com and a tarball install.
- **Stale Known Limitations rows corrected:** templates _are_ persisted (`templates.json` via `APPLE_MAIL_MCP_TEMPLATES_FILE` — row removed); message IDs accept `imap:…` tokens as well as numeric ids; HTML sending exists via the `apple-mail-send` CLI `--html-body-file` (the MCP `send-email` tool itself is plain-text).
- **`docs/IMAP-SETUP.md` corrections:** `APPLE_MAIL_MCP_IMAP_IDLE_MS` default is `30000` (not `60000`); `APPLE_MAIL_MCP_IMAP_ACCOUNTS` is a JSON **array of objects passed as a single string value**; env-var reference gained the missing `APPLE_MAIL_MCP_TEMPLATES_FILE`, `APPLE_MAIL_MCP_MAX_BUFFER`, and `APPLE_MAIL_MAX_SEARCH_MAILBOX` rows.

### Added

- **Deterministic Claude Code install one-liner** in Quick Start: `claude mcp add apple-mail -s user -- npx -y apple-mail-mcp`.
- **Plugin-marketplace config note** (README Quick Start + setup guide Step 3): plugin installs have no editable `env` block — configure IMAP/SMTP via `~/Library/Application Support/apple-mail-mcp/config.json` (Method B).

## [2.8.5] - 2026-07-08

### Fixed

- **IMAP delete now actually trashes Gmail mail — it was a silent no-op before.** `delete-message` and `batch-delete-messages` (over IMAP) flagged `\Deleted` + EXPUNGE on the message's own mailbox. On Gmail, expunging from `[Gmail]/All Mail` (where the read path addresses messages) **does not trash the message** — the tool reported success, but the mail stayed put. Delete now **moves the message to the account's Trash** — the server's `\Trash` special-use mailbox when advertised, else a `Trash`/`Deleted Messages`-style folder, else the `[Gmail]/Trash` default — which is both what Gmail treats as "trash" and what these tools' `Returns: … moves it to Trash` contract already promised. Messages already in Trash are expunged (the "empty from Trash" case). Non-Gmail servers that trash via a real Trash folder now behave correctly too, and `delete` is recoverable everywhere instead of being an immediate expunge. **This also fixes the autonomous mail-hygiene flows** (spam sweep / obsolete-prune) that trash Gmail mail through this path.

## [2.8.4] - 2026-07-08

### Changed

- **`doctor` now points a stuck user (or their AI) at the setup guide.** The two "not configured" messages (IMAP and SMTP) previously listed only the `APPLE_MAIL_MCP_*` env vars to set — which doesn't help the most common failure mode: a **Claude Desktop** user whose `env` block is silently stripped, so the env advice does nothing. Both messages now also name the **`config.json`** file method (`~/Library/Application Support/apple-mail-mcp/config.json`) and link the **[IMAP / SMTP Setup Guide](docs/IMAP-SETUP.md)**, so the fix is discoverable from inside the running server — not only from the repo README.

## [2.8.3] - 2026-07-06

### Fixed

- **A bare git clone now runs the server with nothing but Node present (fixes #78).** The committed `build/` gave a fresh clone the entrypoints, but the compiled output still imported its runtime dependencies from `node_modules/`, which a git clone never has. Claude Code's marketplace auto-update re-clones the plugin from scratch, so every refresh left the server dying at session start on `ERR_MODULE_NOT_FOUND: Cannot find package '@modelcontextprotocol/sdk'`, with no install step anywhere between "marketplace refresh" and "server process starts". `npm run build` now typechecks (`tsc --noEmit`) and bundles `src/index.ts` and `src/cli.ts` with esbuild into self-contained `build/index.js` and `build/cli.js` (shebangs preserved, `@/` path aliases resolved from tsconfig, plus a `createRequire` banner so the CJS dependencies' dynamic `require` calls of Node builtins work under ESM). The only runtime file the bundles read is `../package.json` (for the version string), which every distribution layout ships. `tsc-alias` is no longer needed and was dropped; the per-module compiled files and `.d.ts` output under `build/` are gone (the unused `types` field went with them), and only the two bundled entrypoints are tracked in git. (Thanks @oliverames — #79.)

## [2.8.2] - 2026-07-03

Gmail virtual-INBOX scoping/stats and symmetric server-side mailbox create/delete/rename.

### Fixed

- **Gmail virtual-INBOX handling (AppleScript path).** On Gmail / Google-Workspace accounts the literal `INBOX` mailbox Mail.app exposes is an empty virtual shell — the real received mail lives under the `All Mail` / `Important` special mailboxes (nested in Mail.app's `[Gmail]` container, so they don't resolve via a flat `mailbox "All Mail"` lookup). Two symptoms are fixed:
  - `search-messages` and `get-thread` scoped with `mailbox="INBOX"` returned `{count:0}` on such accounts even when an unscoped call found the message. INBOX-scoped searches on a Gmail-style account now scan the real receiving set (`All Mail` + `Important`, matched by `name of mb` and de-duped) instead of the empty `INBOX`, so scoped and unscoped calls agree. Non-Gmail accounts and non-INBOX scopes are unchanged.
  - `get-mail-stats` → `recentlyReceived` (last 24h/7d/30d) only scanned the literal `INBOX`, reporting near-zero on Gmail. It now detects the `All Mail` superset and counts that. The `whose date received` filter is O(n) with no AppleScript index, so a per-mailbox count guard (`APPLE_MAIL_MAX_SEARCH_MAILBOX`, default 5000) skips an oversized `All Mail` rather than hang, and a huge account's fast, correct recent counts come from the IMAP path (IMAP `SEARCH SINCE`) when configured. A single 30-day pass is bucketed in-AppleScript into the three windows rather than three separate scans.
- **Symmetric mailbox create/delete/rename on server-side accounts (BUG B).** `create-mailbox` used to succeed on a server-side (IMAP / iCloud / Exchange) account via AppleScript while `delete-mailbox`/`rename-mailbox` failed there, orphaning mailboxes; a failed rename could also leave a half-created destination behind. IMAP-configured accounts already route all three through the server (imapflow `mailboxCreate`/`mailboxDelete`/`mailboxRename`, an atomic server-side RENAME). For a server-side account **without** IMAP configured, the AppleScript path now refuses `create` and `rename` up front (before any destination is created) with an actionable message, so it never creates a folder it cannot later remove. POP / local "On My Mac" mailboxes are unaffected; an inconclusive account-type probe fails open.

## [2.8.1] - 2026-07-03

Dependency maintenance.

### Changed

- Bumped the npm group (6 updates): `imapflow` 1.4.2→1.4.3, `nodemailer` 9.0.1→9.0.3, `@typescript-eslint/*` 8.62.0→8.62.1, `prettier` 3.8.4→3.9.4, `vite` 8.1.0→8.1.2, `@oxc-project/types` 0.137.0→0.138.0. Reformatted `src/types.ts` to satisfy prettier 3.9.4's `format:check` (collapsed a short union type onto one line — no behavior change).

## [2.8.0] - 2026-07-01

Resolve `imap:` ids to numeric Mail.app ids (so flag colors can stick over IMAP).

### Added

- **`resolve-message-id` tool.** Maps `imap:` message id(s) to their numeric Mail.app id(s) via the message's RFC822 Message-ID (the backend-independent join key). This unblocks applying a flag **color** to an IMAP-routed message: colors only apply on the AppleScript numeric-id path — IMAP `\Flagged` is colorless, so a smart mailbox keyed on flag color never matches an IMAP-flagged message. Resolve the id first, then `flag-message` / `batch-flag-messages` the numeric id with `color`. Numeric ids pass through unchanged; unresolvable ids return `numericId: null`. The lookup scopes to the message's account and checks its INBOX first to avoid scanning large All Mail/Archive mailboxes.

## [2.7.0] - 2026-06-30

Flag colors.

### Added

- **`flag-message` and `batch-flag-messages` accept an optional `color`.** One of `red`, `orange`, `yellow`, `green`, `blue`, `purple`, `gray` (`grey` accepted as an alias). The color is applied via Mail.app as the message's AppleScript `flag index` (0 red … 6 gray) — the same property a Mail smart mailbox can match on. Omitting `color` keeps the previous behavior (Mail's default flag). The response includes `colorApplied` so a caller can confirm.

### Notes

- Flag colors are a Mail.app feature. For an **IMAP-routed** message id (`imap:…`) the flag is still set, but the color is **not** applied (IMAP's `\Flagged` is colorless); the response says so. Use a message's AppleScript (numeric) id to color its flag.
- **Removing flags** is unchanged and confirmed: `unflag-message` / `batch-unflag-messages` clear the flag entirely (which also clears any color) on both the AppleScript and IMAP paths.

## [2.6.2] - 2026-06-30

Low-severity hardening and documentation refinements from a code review — no behavior change for normal use.

### Changed

- **`limit`/`offset` inputs are now bounded.** `search-messages`/`list-messages` `limit` is constrained to an integer `1–500` (default `50`) and `list-messages` `offset` to an integer `≥ 0`. Previously these were unbounded `z.number()`, so on the IMAP read path a huge `limit` flowed straight into a comma-joined FETCH UID range with no cap. Defaults and existing callers are unaffected.

### Fixed

- **MIME multipart parsing is now depth-bounded.** `walkLeafParts` (attachment/HTML-body extraction) threads a depth counter and stops descending past 20 nested `multipart/*` levels, returning what it has parsed so far instead of recursing without bound on a pathologically nested message. Defense-in-depth; the input is the user's own mail. Real messages nest only a few levels.

### Docs

- Documented two previously read-but-undocumented environment variables in the README:
  - **`APPLE_MAIL_MCP_DEFAULT_ACCOUNT`** — pins the account used when a tool call omits `account` (matched by account name or email; a disabled account is otherwise never selected implicitly). Documented in "Working with Accounts".
  - **`APPLE_MAIL_MCP_MAX_BUFFER`** — overrides the `osascript` output-buffer size in bytes (default 64 MB); the knob for reading messages whose raw MIME (e.g. a large attachment) exceeds the default. Documented under `get-message`.
- `search-messages`/`list-messages` parameter tables now state the `limit` (1–500) and `offset` (≥ 0) bounds.

## [2.6.1] - 2026-06-29

Connection-footprint hardening — keep this server's IMAP usage small so multiple coexisting instances (the Claude desktop app spawns a separate set of MCP servers per open conversation) are less likely to exhaust **Gmail's 15-simultaneous-IMAP-connections-per-account cap** and starve Apple Mail of slots.

### Fixed

- **Self-exit when orphaned.** A host (claude-code) that is force-quit or crashes delivers neither a signal nor stdin-EOF, so the server could linger as an orphan holding its pooled IMAP sockets against the per-account cap. The server now runs a lightweight watchdog: on macOS an orphan is reparented to launchd (`process.ppid === 1`), so it polls every 30s and, when detected, runs the same clean shutdown (drops all pooled IMAP connections, then exits). The watchdog is `unref`'d (never keeps the process alive on its own), can't misfire at startup (ppid is the real parent then), and is cleared when shutdown begins. Decision extracted into a pure, unit-tested helper `isOrphaned(ppid)`.

### Changed

- **Pooled IMAP connections now close after ~30s idle instead of ~60s** (`APPLE_MAIL_MCP_IMAP_IDLE_MS` default `60000` → `30000`; still overridable, `0` = never close), so an instance that isn't actively serving IMAP calls gives its connection slot back sooner.

### Docs

- README and CLAUDE.md gained a **"Connection footprint (playing nice with Gmail)"** note: one pooled connection per account closed after ~30s idle, IMAP IDLE opt-in adds one persistent connection per account, Gmail's 15-per-account cap, how many concurrent instances multiply the footprint, the shutdown + orphan self-exit behavior, and how to mitigate (close idle conversations, keep IDLE off, lower the idle timeout).

## [2.6.0] - 2026-06-26

### Changed

- **Reads now PREFER direct IMAP whenever IMAP is configured** (previously IMAP was used only when a call passed an `account` exactly matching a configured IMAP account; an omitted account fell to AppleScript). This affects the six read tools — `search-messages`, `get-thread`, `list-messages`, `list-mailboxes`, `get-unread-count`, `get-mail-stats` — and is why this is a minor release. Three cases:
  - **Explicit IMAP account** → single-account IMAP (fast server-side path, unchanged).
  - **Explicit non-IMAP account** → AppleScript (unchanged).
  - **No `account` given** → **merge across all accounts**, with the Mail-account list partitioned so each account is served by exactly one backend (never both):
    - **Message lists** (`search-messages`/`get-thread`/`list-messages`): IMAP fans out over _every_ configured account; AppleScript runs **only for the accounts no IMAP config covers** (an all-IMAP setup runs zero AppleScript and never depends on cross-backend dedup). Results are merged, sorted newest-first, and de-duplicated as a safety net — keyed by normalized `Message-ID` when available, else a `normalizedSubject|sender|dateReceivedEpoch` composite — preferring the IMAP copy (which carries the round-trippable `imap:` id). The default mailbox is resolved **per account** on a no-mailbox fan-out: Gmail/Workspace hosts use `[Gmail]/All Mail`, every other host uses `INBOX` (selecting Gmail's All-Mail folder on a non-Gmail account, e.g. iCloud, would otherwise fail and silently drop it); pin a `mailbox` for a wider non-Gmail scope.
    - **Counts** (`get-unread-count`, `get-mail-stats`): account-centric — each Mail account is counted via its matching IMAP config, or via AppleScript if no config matches; any IMAP config matching no Mail account is counted once via IMAP. A config is consumed by at most one account, so even a coverage-heuristic mismatch can never double-count.
    - **`list-mailboxes`**: concatenates each IMAP account's mailboxes (prefixed with the account label) plus the AppleScript mailboxes of any non-IMAP accounts.
  - When IMAP is **not** configured at all, every read behaves exactly as before (pure AppleScript) — this change is inert without IMAP config.
- The three mailbox-**write** ops (`create-mailbox`, `delete-mailbox`, `rename-mailbox`) are intentionally **unchanged**: they still route to IMAP only for an explicitly-named IMAP account, never on an omitted account.

### Docs

- README and CLAUDE.md now document the prefer-IMAP read behavior and the no-account multi-account merge, and clarify that `reply-to-message`/`forward-message` send via clean direct SMTP with RFC 5322 threading when SMTP is configured (AppleScript `without opening window` fallback otherwise) — mirroring the `send-email` prefer-direct model shipped in v2.5.0.

## [2.5.0] - 2026-06-26

### Added

- **Reply and forward now send via direct SMTP with proper RFC 5322 threading** (`In-Reply-To` / `References`) whenever the SMTP transport is configured — a clean, correctly-threaded MIME message instead of driving Mail.app's `reply`/`forward` AppleScript (which threads, but wraps the injected body in a `blockquote` on macOS 15+). `reply-to-message` addresses the original sender (or `Reply-To`), adds the other recipients as `Cc` on `replyAll`, prefixes `Re:`, and quotes the original; `forward-message` builds a clean `Fwd:` with a forwarded-header block. The Mail.app path is used automatically as a fallback when SMTP is not configured, the original can't be fetched, or it has no `Message-ID` to thread on. Drafts (`send=false`) still go through Mail.app.
- `send-serial-email` (mail-merge) now sends via direct SMTP when configured — one individual, personalized message per recipient, with the same `{{Key}}` substitution and per-recipient delay as the AppleScript path. Mail.app fallback when SMTP is not configured.
- **Disabled-account guard + rename rollback** for structural mailbox operations. Creating, deleting, or renaming a mailbox on an account that is _disabled_ in Mail fails inside Mail with an opaque AppleEvent `-10000` and can leave a half-built (orphaned) destination mailbox behind. These ops now detect a disabled target account up front and refuse with an actionable message ("Enable the account … and retry"), and a failed `rename-mailbox` rolls back an _empty_ orphaned destination so no ghost mailbox is left behind (mailboxes that actually received messages are never deleted). The account-state probe fails open — an inconclusive check never blocks an otherwise-valid operation.

### Changed

- `AppleMailManager.createMailbox` / `renameMailbox` now return `{ success, error }` (internal API) so the guard can surface a precise reason. The MCP tool responses are unchanged.

### Fixed

- Removed a stray NUL byte in `imapClient.ts` — an internal pool-group-key separator was a raw `\0` byte; it is now the `\0` string escape. No behavior change (the runtime key is identical), but the source is clean ASCII again so tooling (grep, etc.) no longer treats the file as binary.

## [2.4.2] - 2026-06-25

### Fixed

- IMAP connections no longer leak past the per-account limit. The request-pool connections are torn down on EVERY exit path — SIGINT/SIGTERM and stdin-EOF (when the MCP client/parent goes away) — so a killed, restarted, or orphaned instance never leaves IMAP sockets occupying slots against Gmail's ~15-per-account cap. Added a single-flight connect guard so concurrent reads for one account share one connection instead of orphaning duplicate sockets.
- list-mailboxes (and any AppleScript op) no longer leaks the raw "Command failed: osascript -e <script>" when osascript exits abnormally (killed under load, Mail.app relaunching, or Automation denied) — returns a clean, actionable message instead; a SIGKILL-killed osascript is now classified as a timeout.

## [2.4.1] - 2026-06-25

### Fixed

- IMAP idle watcher and connection pool now attach an error listener before connecting, so an unhandled ImapFlow socket error/timeout (idle Gmail/iCloud drop, server BYE, network blip) can no longer crash the server. Added a process-level uncaughtException/unhandledRejection safety net (clean exit on stdout EPIPE).

## [2.4.0] - 2026-06-24

### Added

- **`apple-mail-send` CLI — clean SMTP sending without a running MCP server.** A new `bin` (`src/cli.ts` → `build/cli.js`) wraps the existing `sendViaSmtp()` so cron jobs, scheduled tasks, and scripts can send clean MIME from the command line. Flags mirror a standard mail sender (`--from`, repeatable `--to`/`--cc`/`--bcc`, `--subject`, `--body-file`, `--html-body-file`, repeatable `--attach`) and it reuses the same `APPLE_MAIL_MCP_SMTP_*` env + Keychain config as the MCP `send-email` tool. Exit codes follow `sysexits.h` (`0`/`64`/`66`/`78`).
- **HTML-alternative bodies over SMTP.** `sendViaSmtp()` now accepts an optional `htmlBody`; when present the message is sent as `multipart/alternative` (the plain-text `body` as the fallback part). The MIME-cleanliness harness asserts the HTML part is free of the AppleScript blockquote artifacts too.

### Changed

- **`send-email` auto-prefers SMTP when configured.** With no explicit `transport`, the tool now uses the clean SMTP path automatically whenever `APPLE_MAIL_MCP_SMTP_HOST` + `APPLE_MAIL_MCP_SMTP_USER` are set, instead of always defaulting to AppleScript. Pass `transport: "applescript"` to force the Mail.app path, or `transport: "smtp"` to require SMTP (a configuration error is surfaced rather than silently falling back). The `doctor` SMTP check reflects the new behavior. Resolves the long-standing footgun where clean sending required remembering the per-call flag.
  - **Migration notes:** (1) SMTP submission does not write to Mail.app's Sent mailbox — pass `transport: "applescript"` if you rely on the local Sent copy. (2) A call that passes a non-email `account` _label_ (a Mail.app account name, e.g. `"Work"`) is left on the AppleScript path automatically, so existing account-selection calls keep working unchanged; an `account` that is an email address is treated as the SMTP From override.

## [2.3.0] - 2026-06-23

### Added

- **All tools now declare an MCP `outputSchema`.** Every tool migrated from `server.tool(...)` to `server.registerTool(...)` so its structured-output shape is advertised in the tool metadata and validated by the SDK. Schemas are intentionally permissive (all fields optional, no `.strict()`, loose element types for arrays) so they describe the output contract without ever rejecting a valid result. No tool names, inputs, descriptions, or handler behavior changed.

## [2.2.0] - 2026-06-23

### Added

- **Full `structuredContent` coverage across all tools.** Every tool now returns a machine-readable `structuredContent` payload alongside the unchanged human text. Data tools emit their data — `list-rules` (`{ rules:[{name,enabled}], count }`), `search-contacts` (`{ contacts:[{name,emails}], count }`), `list-templates` (`{ templates:[{id,name,subject}], count }`), and `get-template` (`{ id,name,subject,to,cc,body }`). Mutations return a small ack — single-message ops (`mark-as-read`/`mark-as-unread`/`flag-message`/`unflag-message`/`delete-message`/`move-message`) return `{ ok, id, … }`; the six batch ops return `{ ok, success, failed, … }`; `send-email`/`send-serial-email`/`create-draft`/`reply-to-message`/`forward-message`, the mailbox ops (`create`/`delete`/`rename`), the rule toggles (`enable`/`disable`), and the template ops (`save`/`delete`/`use`) each return their relevant `{ ok, … }` fields. `health-check` now returns `{ healthy, checks[] }`. The IMAP backend was made consistent with the AppleScript path: `imapSearchMessages`/`imapListMessages` now return the same structured shape (`{ messages[], count, partial }`) instead of text-only, so `search-messages`, `list-messages`, `get-thread`, and `get-message` populate `structuredContent` regardless of backend. No tool names, input schemas, or human-readable text changed.

### Changed

- **Rewrote the Hermes Agent packaging to match NousResearch's real spec.** `.hermes-plugin/` previously shipped Claude-format JSON (`plugin.json` / `marketplace.json` / `mcp.json`) that Hermes never reads; it now provides a `config.yaml` (a `~/.hermes/config.yaml` `mcp_servers:` snippet) plus a README with the `hermes mcp add` command. The README "Other Hosts" section is corrected to match (Hermes has no plugin/marketplace drop-in; Antigravity uses its native `mcp_config.json`). Claude Code, Codex, and Antigravity packaging are unchanged.

## [2.1.5] - 2026-06-23

### Fixed

- **Codex packaging: launch the published npm package, not a `github:` ref.** `codex/.mcp.json` now runs `npx -y apple-mail-mcp` (was `npx -y github:sweetrb/apple-mail-mcp`), matching the other Apple MCP servers — Codex installs the prebuilt published package instead of cloning + building the repo on every launch.
- **Codex skill is now discoverable.** Added the required YAML frontmatter (`name` / `description`) to `skills/apple-mail/SKILL.md` (and the Codex copy), which was missing it — Codex can now register the bundled skill's name and description.

### Changed

- `npm audit fix` cleared the remaining transitive advisories — `npm audit --omit=dev` is now clean.
- `publish.yml`'s `npm install -g npm@latest` step now retries, so a transient registry `ECONNRESET` no longer aborts a release.

## [2.1.4] - 2026-06-23

### Fixed

- **Codex marketplace shipped the Apple Notes icon for Apple Mail (#56).** Replaced `codex/assets/icon.png` (and added an `icon.svg` source) with a Mail-specific icon — a blue card with an envelope glyph, part of a consistent Apple MCP icon family. Thanks @oliverames for the hash-level diagnosis.

### Documentation

- README: added npm-downloads, supported-Node, platform-macOS, and MCP badges next to the existing version/CI/License badges.

## [2.1.3] - 2026-06-22

### Added

- **Hermes and Antigravity plugin packaging.** Adds `.hermes-plugin/` and `.antigravity-plugin/` marketplace and plugin manifests plus the Apple Mail skill, so the server installs as a plugin on the Hermes and Antigravity hosts alongside the existing Claude Code and Codex packaging; each registers the same `apple-mail` MCP server (launched via `npx -y github:sweetrb/apple-mail-mcp`). Wired into `scripts/sync-plugin-version.mjs` so their versions track `package.json`, and documented in the README. Brings multi-host packaging parity with the other Apple MCP servers.
- **Codex plugin marketplace packaging** ([#54](https://github.com/sweetrb/apple-mail-mcp/pull/54)). Adds a `codex/` plugin package and `.agents/plugins/marketplace.json` so the server installs from Codex's marketplace alongside the Claude Code plugin (launched via `npx -y github:sweetrb/apple-mail-mcp`), plus the Apple Mail skill. Introduces `scripts/sync-plugin-version.mjs` to keep every plugin/marketplace manifest version in lockstep with `package.json`, and normalizes the Claude marketplace manifest to the current version. Thanks @oliverames.
- **MCP-visible tool descriptions on all 45 tools** ([#51](https://github.com/sweetrb/apple-mail-mcp/pull/51)). Every tool now registers a structured description exposed via `tools/list`, in a consistent **Use when: / Returns: / Do not use when:** shape (single↔batch and read↔send variants cross-reference each other, and read/list tools are named as the way to obtain message ids). Write/destructive/external-effect tools additionally carry an explicit **Safety:** line requiring user confirmation: `send-email`, `send-serial-email`, `reply-to-message`, `forward-message` (send real mail immediately, cannot be unsent — confirm recipients/subject/body); `delete-message`, `batch-delete-messages` (confirm and list/search first); `move-message`, `batch-move-messages` (confirm destination and ids); `create-mailbox`, `rename-mailbox`, `delete-mailbox`, `create-rule`, `delete-rule` (external effect on the account); `save-attachment` (writes a file to disk); `save-template`, `delete-template` (mutate the on-disk template store). Metadata only — no handler logic, schemas, or behavior changed.

### Documentation

- Standardized the `package.json` `description` and GitHub one-liner to the shared house style ("… via Claude and other AI assistants") for consistency across the Apple MCP servers.
- Added `docs/NODE-RUNTIME-AND-TCC-PERMISSIONS.md`: why macOS re-prompts for Full Disk Access / Automation when the server runs under an ad-hoc-signed (e.g. Homebrew) Node, and the fix — run it under the official Developer-ID-signed Node so the grant survives Node updates. README and CLAUDE.md now point at it.

## [2.1.2] - 2026-06-20

### Fixed

- **`prepare` now builds the server on install.** The `prepare` script was `husky` only, so a fresh `git`/clone or Claude Code marketplace install ran the git hooks but never compiled `build/` — leaving the server unbuilt. It is now `husky; npm run build` (the `;` ensures the build runs even if husky can't initialize, e.g. in a non-git context), matching the other Apple MCP servers. Registry installs were unaffected (the published tarball already ships `build/`).

## [2.1.1] - 2026-06-19

### Added

- **File-based configuration** — the server now reads `APPLE_MAIL_MCP_*` settings from a JSON file (`APPLE_MAIL_MCP_CONFIG_FILE`, default `~/Library/Application Support/apple-mail-mcp/config.json`) at startup, merging them into the environment **without overriding** anything already set. This is for host apps (e.g. Claude Desktop) that spawn the server with a scrubbed environment and ignore the `env` block in their MCP config, leaving no other way to pass configuration. The file holds only non-secret config (account/host/Keychain-service names, flags); **passwords stay in the macOS Keychain**. Verified: with the env scrubbed, the server self-configures from the file and all accounts authenticate.

## [2.1.0] - 2026-06-19

IMAP acceleration release. Six more tools now use IMAP when the account is
IMAP-configured and fall back to AppleScript otherwise — faster and more reliable
on large mailboxes, with no behavior change for non-IMAP accounts.

### Changed

- **Attachments via IMAP `BODYSTRUCTURE` (I1)** — `list-attachments`, `save-attachment`, and `fetch-attachment` route to IMAP for `imap:` ids: parts are enumerated from `BODYSTRUCTURE` (without downloading the message) and a single part is pulled with `FETCH BODY[part]`. This also surfaces **MIME-embedded attachments that AppleScript's `mail attachments` can't see** (previously only found via a slow full-source scan). `fetch-attachment` now accepts `imap:` ids.
- **Batch ops via IMAP `UID STORE`/`UID MOVE` (I2)** — `batch-mark-as-read`/`unread`, `batch-flag`/`unflag`-messages, `batch-move-messages`, and `batch-delete-messages` accept `imap:` ids, group them by mailbox, and apply the whole UID set in one command instead of per-message. Numeric ids still run via AppleScript; mixed batches are split and merged.
- **`get-mail-stats` via IMAP `STATUS` + `SEARCH` (I3)** — a new optional `account` argument; when it names an IMAP account, totals come from `STATUS` and recent activity from `SEARCH SINCE` (authoritative and fast on huge mailboxes).
- **`get-unread-count` via IMAP `STATUS (UNSEEN)` (I4)** — authoritative server count for IMAP accounts; no more enumerating messages.
- **`get-thread` true threading via References/Message-ID (I5)** — for an `imap:` seed, the conversation is assembled from RFC 5322 `References`/`In-Reply-To` via IMAP `HEADER SEARCH` (more accurate than subject grouping); falls back to subject grouping when the server lacks `HEADER` search or nothing References-linked is found.
- **`list-mailboxes` via IMAP `LIST` + `STATUS` (I6)** — the true server folder hierarchy with per-mailbox counts for IMAP accounts.

### Added

- `status()` and `download()` on the IMAP client; 4 new GreenMail integration cases covering the IMAP counts, attachments, batch, and threading paths. (45 tools unchanged; +18 unit tests, 225 total.)

## [2.0.0] - 2026-06-19

Major feature release. Thirteen enhancements landed on a single `v2` branch, each
tested and validated before merge. Fully backward compatible — every new
capability is additive or opt-in — but the major bump reflects the breadth of new
surface (5 new tools, MCP resources & prompts, multi-account IMAP, IDLE push).

### Added

- **`get-thread` tool (B1)** — group a conversation by normalized subject. Resolves the seed message's subject (numeric or `imap:` id), strips reply/forward prefixes (stacked, numbered, and localized — `Re:`, `Fwd:`, `RE[2]:`, `AW:`, `WG:`, …) and gathers the conversation across the AppleScript or IMAP backend, oldest-first.
- **`create-rule` / `delete-rule` tools (B2)** — create Mail rules with conditions (from/to/cc/subject/content × contains/equals/begins/ends) and actions (mark read, mark flagged, delete, move to mailbox), and delete rules by name. Built on Mail.app's AppleScript rule model.
- **Persistent email templates (B3)** — templates now survive server restarts, stored as JSON at `APPLE_MAIL_MCP_TEMPLATES_FILE` (default `~/Library/Application Support/apple-mail-mcp/templates.json`). Previously in-memory only, and template ids reset/collided on restart.
- **Attachment byte parity (B4)** — `send-email` and `create-draft` now accept inline `{filename, contentBase64}` attachments in addition to absolute file paths (over both SMTP and AppleScript). New **`fetch-attachment`** tool returns an attachment's bytes as base64 — the read counterpart to inline send.
- **IMAP IDLE push notifications (B5, opt-in)** — set `APPLE_MAIL_MCP_IMAP_IDLE=1` to watch every configured IMAP account's INBOX and receive an MCP logging message + resource-updated notification on new mail. Real-time via IDLE where the server pushes it, with a polling fallback for servers that don't; reconnect-with-backoff and clean shutdown on SIGINT/SIGTERM.
- **Structured tool output (A1)** — read/list/get tools now return `structuredContent` (typed JSON) alongside the human-readable text, so agents can consume results without parsing prose.
- **Multi-account IMAP (C2)** — configure additional IMAP accounts via the `APPLE_MAIL_MCP_IMAP_ACCOUNTS` JSON array (alongside the legacy single-account env). Account is routed through search/list, folder ops, and message ops; the connection pool keeps one connection per account.
- **`doctor` tool (C3)** — one diagnostic that checks Mail.app automation permission, account state (flagging disabled accounts), and each configured IMAP/SMTP backend, with actionable messages.
- **MCP resources & prompts (D2)** — resources `mail://accounts`, `mail://templates`, and a `mail://mailboxes/{account}` template; prompts `triage-inbox`, `compose-reply`, `weekly-summary`.
- **IMAP integration tests in CI (A2)** — the IMAP backend is now exercised end-to-end against a real IMAP server (GreenMail) in a Linux CI job (`imap-integration`), with a local `npm run test:imap`.

### Changed

- **IMAP connection pooling (A3, #50)** — instead of connecting and logging out on every IMAP call, one connection is kept alive per account and reused (NOOP liveness check, idle timeout via `APPLE_MAIL_MCP_IMAP_IDLE_MS` default 60s, reconnect-once for idempotent reads). Cut the IMAP integration suite from ~6.2s to ~2.3s.
- **Bulk AppleScript property reads (C1, #11)** — `search-messages`/`list-messages` read message properties for the whole matched set in a few Apple Events instead of ~6 per message, with an automatic per-message fallback that preserves malformed-message isolation (#13).
- **Internal: `index.ts` split + central message router (D1)** — shared response helpers extracted to `src/tools/respond.ts`; backend routing (AppleScript vs IMAP) centralized in `src/services/messageRouter.ts`.

## [1.9.0] - 2026-06-18

### Added

- **IMAP backend Phase 3: message-level operations** — `get-message`, `mark-as-read`/`unread`, `flag-message`/`unflag-message`, `move-message`, and `delete-message` now route to IMAP when given an IMAP message id, completing the IMAP backend. The IMAP read path (`search-messages`/`list-messages`) now emits **self-describing `imap:<token>` ids** that encode the account, mailbox path, and UID; passing such an id to `get-message` or any message mutation routes it to IMAP automatically, while bare numeric ids continue to use AppleScript — so callers never need to know which backend a message came from. `MESSAGE_ID_SCHEMA` accepts the `imap:` form (base64url, injection-safe, never passed to AppleScript); batch operations stay AppleScript/numeric-only. Verified live against iCloud end-to-end (create mailbox → append → get-message → mark/flag → move → delete → cleanup). Only optional IMAP connection pooling remains open on #43. ([#43](https://github.com/sweetrb/apple-mail-mcp/issues/43))

## [1.8.1] - 2026-06-18

### Fixed

- **Default-account resolution could fall back to a _disabled_ account** — when a tool call omitted `account`, `resolveAccount()` fell back to `accounts[0]` (and a hardcoded `return "iCloud"`) without checking whether that account is enabled. On a setup where the first-listed account is a disabled, unused iCloud account, operations could silently target it (this is how the `_amcp_rename_test_*` orphans landed in an invisible account). Resolution now goes through a pure, tested `chooseDefaultAccount()` helper: explicit `APPLE_MAIL_MCP_DEFAULT_ACCOUNT` override (by name or email) → Mail's default-send account _if enabled_ → first **enabled** account. A disabled account is never chosen implicitly. ([#47](https://github.com/sweetrb/apple-mail-mcp/issues/47))

### Added

- **`APPLE_MAIL_MCP_DEFAULT_ACCOUNT` env** to pin the default account (matched by account name or email) regardless of Mail's compose setting. ([#47](https://github.com/sweetrb/apple-mail-mcp/issues/47))

## [1.8.0] - 2026-06-18

### Added

- **IMAP backend Phase 2: folder operations** — when an account is IMAP-configured, `create-mailbox`, `rename-mailbox`, and `delete-mailbox` now run via IMAP (`imapflow` `mailboxCreate`/`mailboxRename`/`mailboxDelete`) instead of AppleScript. IMAP's `CREATE`/`RENAME`/`DELETE` operate on the real server folder hierarchy, so they succeed on exactly the iCloud/Gmail/Workspace/Exchange mailboxes where Mail.app's AppleScript bridge throws `AppleEvent handler failed` — closing the IMAP slice of #42. Delete/rename resolve the target by listing mailboxes and matching on full path then leaf name, and fail clearly ("not found") without acting if the mailbox is absent. Still opt-in/additive: accounts without IMAP configured use AppleScript (and get the #42 actionable error). Message-level mutations (mark/flag/move/delete-message) remain on AppleScript pending a UID-aware design (the IMAP read path reports per-mailbox UIDs, a different namespace from Mail ids). ([#43](https://github.com/sweetrb/apple-mail-mcp/issues/43))

## [1.7.0] - 2026-06-18

### Added

- **Opt-in IMAP backend for `search-messages` / `list-messages` (Phase 1)** — when an account is configured for IMAP, these two read paths run a **server-side IMAP search** (via `imapflow`) instead of AppleScript's client-side `whose` enumeration. On large Gmail/IMAP mailboxes where AppleScript times out with a false-empty (#24), IMAP returns correct results in well under a second. Strictly additive and opt-in (mirrors the `transport:"smtp"` pattern from #12): any account _without_ IMAP configured behaves exactly as before, and routing only sends a call to IMAP when its explicit `account` matches the configured one. Read-only for now — `get-message` and all mutations stay on AppleScript (IMAP rows report message UIDs, noted in the output). Config via `APPLE_MAIL_MCP_IMAP_*` env with the password read from the macOS Keychain (same pattern as SMTP); Gmail label names map to their `[Gmail]/…` paths automatically. New runtime dependency `imapflow`. See the README "IMAP backend" section. Phase 2 (IMAP-backed mutations + folder ops, addressing the IMAP slice of #42) is future work. ([#43](https://github.com/sweetrb/apple-mail-mcp/issues/43))

## [1.6.10] - 2026-06-18

### Changed

- **Clear, non-retryable errors for operations Mail.app can't script** — `delete-mailbox`, `rename-mailbox`, `delete-message`, and `move-message` returned a generic `Failed to …` when the target was a server-side mailbox (IMAP / Gmail / Workspace / iCloud / Exchange) or a draft, where Mail.app's AppleScript bridge throws `AppleEvent handler failed` even though the GUI can do it. They now return an actionable message naming the limitation and the workaround — e.g. _"Mail.app cannot delete server-side … mailboxes via AppleScript — only local 'On My Mac' mailboxes support this. Delete it in Mail.app directly."_, and for drafts _"Mail.app cannot delete drafts via AppleScript; delete it in Mail.app directly."_ Local "On My Mac" mailboxes are unaffected; genuine errors (not found, ambiguous destination) pass through unchanged. The four methods now return `{ success, error }` instead of a bare boolean. ([#42](https://github.com/sweetrb/apple-mail-mcp/issues/42))

## [1.6.9] - 2026-06-17

### Fixed

- **Hardening: assorted low-severity stability fixes from the 2026-06-17 audit.**
  - `escapeForAppleScript` now strips ASCII control characters in addition to escaping `\` and `"`. A value containing a raw newline could otherwise terminate the AppleScript string literal early and inject a statement (audit #10).
  - `save-attachment`'s allowed-directory check now uses a path-segment boundary test instead of a bare `startsWith`, so a sibling directory that merely shares the prefix (`/Volumes-evil` vs `/Volumes`, `/Users/robother` vs `/Users/rob`) is no longer accepted (audit #12).
  - `search-contacts` wraps each contact read in its own `try`, so one malformed contact (e.g. no email) no longer aborts the whole search and returns an empty list (audit #13).
  - `use-template` honors an intentional empty-string subject/body override (`??` instead of `||`) instead of falling back to the template value (audit #14).
  - `list-mailboxes`, `get-unread-count`, and `get-sync-status` — which scan/count across every mailbox/account — now use a 60s timeout instead of the 30s default, so a slow account is less likely to silently degrade to an empty list / `0` unread / "not syncing" (audit #8).

## [1.6.8] - 2026-06-17

### Fixed

- **`rename-mailbox` could lose messages on a partial move** — rename is emulated as create-new + move-all + delete-old. The old code iterated `messages of srcMailbox` _while moving_ (mutating the collection it was iterating, which can skip messages) and then deleted the source unconditionally, so a move that errored or timed out part-way deleted the source along with its un-moved remainder. It now snapshots the message references up front, moves each in its own `try`, and deletes the source **only after verifying it is empty** (every message moved); on a partial move both mailboxes are left intact and the tool reports how many messages still remain in the source so the rename can be retried. The move timeout was also raised (60s → 120s) for large mailboxes, and because deletion is now gated on a verified-empty source, even a SIGKILLed move is recoverable rather than lossy. ([#33](https://github.com/sweetrb/apple-mail-mcp/issues/33))

## [1.6.7] - 2026-06-17

### Fixed

- **`get-message preferHtml` returned the raw MIME source, not the HTML body; and `get-message` always fetched that source even for plain-text reads** — `getMessageContent` unconditionally read `source of msg` and returned the entire raw MIME (headers + base64 attachments) as `htmlContent`, so `preferHtml:true` dumped a (potentially multi-MB) blob into the response instead of the HTML body, and every plain-text read paid the cost of fetching the source too. Now `get-message` fetches the source only when `preferHtml` is set, and extracts the actual `text/html` part from it via a new `extractHtmlBody()` MIME parser (decoding base64 / quoted-printable, descending into nested multipart containers); plain-text-only messages return no HTML rather than a mislabeled blob. Separately, `getMessageById`'s full-source scan for MIME-embedded attachments — the slowest part of that path — is now opt-in via a `deepAttachmentCheck` parameter (default off) instead of running on every attachmentless message. ([#32](https://github.com/sweetrb/apple-mail-mcp/issues/32))

## [1.6.6] - 2026-06-17

### Changed

- **Batch operations now run in a single AppleScript pass instead of N process spawns** — `batch-delete`, `batch-move`, `batch-mark-as-read`/`unread`, and `batch-flag`/`unflag` previously looped and invoked the per-message method once per ID, so a 100-ID batch spawned 100 osascript processes, each re-resolving accounts and walking the entire account→mailbox tree, all serialized through the gate (minutes of pure overhead at scale). They now walk the mailbox tree exactly once, probing the still-pending IDs in each mailbox with the indexed `whose id is` (effectively free) and stopping early once every ID is accounted for. Per-ID results are unchanged (`{ id, success, error }`, in input order); `batch-move` still resolves the destination once and refuses an ambiguous destination rather than guessing. ([#31](https://github.com/sweetrb/apple-mail-mcp/issues/31))

## [1.6.5] - 2026-06-17

### Fixed

- **Result parsing corrupted when a field value contained the `|||` delimiter** — AppleScript emitted structured results as `|||`-delimited (records `|||ITEM|||`) strings that TS split back apart, but field values were never sanitized first. Any subject, sender, attachment filename, or mailbox name that itself contained `|||` shifted every subsequent field and silently produced wrong structured output (e.g. an attachment named `report|||v2.pdf` parsed `v2.pdf` as the MIME type). All serialization separators are now ASCII control characters — Unit Separator (`\x1f`) for fields, Record Separator (`\x1e`) for records, Group Separator (`\x1d`) for the diagnostics/content markers — which cannot occur in mail field values, so the collision is structurally impossible. The same constants drive both the AppleScript emitter and the TS parser, so they can't drift. Verified across every parser (search, list, get-message, get-message-content, list-mailboxes, list-accounts, get-sync-status, get-mail-stats) on live Mail plus the full 44-test integration suite. ([#30](https://github.com/sweetrb/apple-mail-mcp/issues/30))

## [1.6.4] - 2026-06-17

### Fixed

- **`list-messages` returned a false empty on large multi-account setups (the #24 pathology, untreated)** — the unscoped (all-mailboxes) `listMessages` path iterated `messages of mb` over every mailbox with a swallowing per-mailbox `try`, so a large IMAP/Gmail mailbox timed out and the tool returned a clean — but wrong — "No messages found." `listMessages` now gets the same treatment as `searchMessages`: a cheap count-guard that skips mailboxes above `APPLE_MAIL_MAX_SEARCH_MAILBOX` (default 5000), a per-account wall-clock budget, per-mailbox timeout capture, and a partial-result warning naming the skipped/timed-out scopes instead of a silent empty. New `listMessagesWithDiagnostics()` returns `{ messages, diagnostics }`; `listMessages()` is unchanged for back-compat. The coverage-warning rendering is now shared between `search-messages` and `list-messages`. By-id lookups (`get-message`) were left unchanged: profiling shows `whose id is` is indexed and returns instantly even on a 44k-message mailbox, so they don't suffer the timeout/false-empty problem. ([#29](https://github.com/sweetrb/apple-mail-mcp/issues/29))

## [1.6.3] - 2026-06-17

### Fixed

- **`get-mail-stats` / recently-received counts were silently `0/0/0` on non-English system locales** — `getRecentlyReceivedStats` built its 24h/7d/30d thresholds as `date "January 5, 2026"` English-month literals. On a non-English locale Mail.app's `date "…"` coercion throws _"Invalid date and time (-30720)"_; the throw was swallowed by the per-inbox `try`, so the method returned `{last24h:0, last7d:0, last30d:0}` as a clean success and fed those zeros into `get-mail-stats`. This is the same locale regression fixed for `search-messages` in #15. The thresholds are now built from numeric components via the locale-independent `buildAppleScriptDate` helper. ([#28](https://github.com/sweetrb/apple-mail-mcp/issues/28))

## [1.6.2] - 2026-06-17

### Fixed

- **`osascript` output was capped at Node's 1 MB default `maxBuffer`, silently failing large messages** — `executeAppleScript` ran `execSync` without a `maxBuffer`, so any operation whose output exceeded 1 MB threw `ENOBUFS`, which surfaced as a failure and callers turned into `null`. This broke exactly the large / attachment-bearing operations where it mattered: `getRawSource` (which explicitly anticipates 20 MB raw sources for attachment extraction), `getMessageContent` (returns the full `source of msg`), and large `search-messages`/`list-messages` result sets — all appearing as "message not found" / "attachment not found" / missing body. The buffer is now 64 MB by default and overridable via the `APPLE_MAIL_MCP_MAX_BUFFER` environment variable (bytes). ([#27](https://github.com/sweetrb/apple-mail-mcp/issues/27))

## [1.6.1] - 2026-06-17

### Fixed

- **`search-messages` was pathologically slow and returned a false empty result on large multi-account setups** — an unscoped (all-accounts) search ran an unbounded `messages of mb whose <predicate>` over _every_ mailbox in _every_ account. On large IMAP/Gmail mailboxes (tens of thousands of messages) that single Apple Event blew past the timeout; the error was swallowed by the per-mailbox `try`, and the tool returned a clean — but wrong — `No messages found matching criteria`. Callers/agents then confidently concluded "no such mail." Measured on a 4-account setup: a single all-accounts search for a common word took minutes per account and returned empty even though matches existed. Profiling against a real 44k-message Gmail mailbox showed it isn't just `whose` — even reading the newest 20 messages by index took ~47s, so a "bounded newest-N scan" can't rescue these mailboxes. The fix is a cheap count-guard (skip mailboxes whose cached message count exceeds a threshold — `count of messages` is effectively free), a per-account wall-clock budget enforced inside the AppleScript, and per-mailbox error capture; all skipped/timed-out scopes are now surfaced as a **partial-result warning** (`⚠️ Partial results — this is NOT a confirmed "no such mail"`) naming the affected accounts/mailboxes, instead of a silent empty. The same query now returns in ~8s with real matches and an explicit note that the two giant Gmail mailboxes (`Important`, `All Mail`) were skipped. The scan threshold is tunable via `APPLE_MAIL_MAX_SEARCH_MAILBOX` (default 5000; set to 0 to disable the guard). Internals: new `searchMessagesWithDiagnostics()` returns `{ messages, diagnostics }`; `searchMessages()` is unchanged for back-compat. ([#24](https://github.com/sweetrb/apple-mail-mcp/issues/24))

## [1.6.0] - 2026-06-17

### Added

- **`send-email` SMTP transport — bypasses the macOS 15+ `<blockquote>` wrapping** — outgoing messages built through Mail.app's AppleScript path get wrapped in `<blockquote type="cite">` (Apple-Mail-URLShareWrapperClass) on macOS 15+, mangling their formatting ([#12](https://github.com/sweetrb/apple-mail-mcp/issues/12)). `send-email` now accepts `transport: "smtp"`, which submits clean MIME directly via SMTP (using `nodemailer`, a new runtime dependency), skipping Mail.app entirely. Connection settings come from `APPLE_MAIL_MCP_SMTP_*` environment variables and the password is read from the macOS Keychain via the `security` CLI (`find-internet-password`, then `find-generic-password`), so no secret is placed in config; `secure=true` uses implicit TLS (port 465), otherwise STARTTLS (port 587). The default transport remains `applescript` for back-compat — SMTP is strictly opt-in per call. Verified end-to-end with a real authenticated send through `smtp.gmail.com` whose delivered copy is clean `text/plain`. See the README "SMTP transport" section. ([#12](https://github.com/sweetrb/apple-mail-mcp/issues/12))

## [1.5.7] - 2026-06-17

### Fixed

- **Concurrent tool calls cascaded into 30s timeouts and left Mail.app wedged** — parallel `tell application "Mail"` dispatches pile up inside Mail.app's single-threaded AppleScript handler; once enough stack up the later calls blow past their timeouts while earlier ones are still draining, so the client sees a cascade of "Request timed out" (`-32001`) errors and Mail.app is left half-recovered for the next batch. Mail-touching tool calls now run through a serial execution gate (`src/utils/serialize.ts`) that chains every task through a single promise with a 50ms settle delay, so only one AppleScript runs at a time and Mail.app's dispatch queue never piles up; awaiting the gate yields the event loop between calls, so the server stays responsive (a health-check issued mid-batch still returns). Each script is additionally wrapped in `with timeout of N seconds` (a few seconds below the osascript process timeout) so a stuck operation aborts cleanly from _inside_ Mail.app's own dispatch before the process is killed, and osascript is reaped with `SIGKILL` so a wedged process can't leak and worsen the contention. ([#11](https://github.com/sweetrb/apple-mail-mcp/issues/11))

## [1.5.6] - 2026-06-16

### Security

- **`@modelcontextprotocol/sdk` was pinned to the vulnerable `1.4.1`** — that exact pin falls in the `<=1.25.1` range flagged by two high-severity advisories ([GHSA-8r9q-7v3j-jr4g](https://github.com/advisories/GHSA-8r9q-7v3j-jr4g) ReDoS, [GHSA-w48q-cv73-mx4w](https://github.com/advisories/GHSA-w48q-cv73-mx4w) DNS-rebinding protection off by default), and because the pin was exact, `npm audit` reported "No fix available" for anyone installing `apple-mail-mcp`. Bumped to `^1.29.0`, out of the vulnerable range. No source changes were needed — the `McpServer` / `StdioServerTransport` APIs in use are unchanged across the bump, and the server still registers all 40 tools over stdio. ([#19](https://github.com/sweetrb/apple-mail-mcp/issues/19) / [#20](https://github.com/sweetrb/apple-mail-mcp/pull/20) by @chrischall)
- **Dev/test toolchain audit advisories cleared** — `npm audit` flagged 8 vulnerabilities (2 critical, 2 high, 4 moderate) in the test/lint toolchain only (no runtime impact for consumers): `esbuild <=0.28.0` (via `vite` → `vitest@2`), `postcss <8.5.10` (via `vite`), and `js-yaml <=4.1.1` (via `eslint` → `@eslint/eslintrc`). Bumped `vitest` + `@vitest/coverage-v8` `^2` → `^4.1.9` (pulls safe `vite` 8 / `esbuild` 0.28.1) and added `overrides` for `js-yaml ^4.2.0` and `postcss ^8.5.15`. All 93 unit tests pass on vitest 4; combined `npm audit` is clean (0 vulnerabilities). ([#21](https://github.com/sweetrb/apple-mail-mcp/issues/21) / [#22](https://github.com/sweetrb/apple-mail-mcp/pull/22) by @chrischall)

## [1.5.5] - 2026-06-01

### Fixed

- **`.mcp.json` parsed but never _connected_ as a project-scope config (incomplete 1.5.4 fix)** — 1.5.4 switched the entrypoint to `${CLAUDE_PLUGIN_ROOT:-.}/build/index.js`, which fixed the _parse_ error but not the actual failure: in a project-scope clone `CLAUDE_PLUGIN_ROOT` is unset, so the path fell back to `.`, which Claude Code resolves against the launching process's working directory — **not** the repo root — so the server still failed to connect. A single entrypoint string cannot serve both contexts: plugin installs require `${CLAUDE_PLUGIN_ROOT}` (in a plugin, `CLAUDE_PROJECT_DIR` points at the _user's_ project, not the plugin dir), clones require `${CLAUDE_PROJECT_DIR:-.}`, and Claude Code does not support nested defaults (`${CLAUDE_PLUGIN_ROOT:-${CLAUDE_PROJECT_DIR:-.}}` does not expand). The two distribution paths are now **decoupled**: the root `.mcp.json` uses `${CLAUDE_PROJECT_DIR:-.}/build/index.js` for the clone/contributor workflow, and the plugin carries its own MCP config in `.claude-plugin/plugin.json` using `${CLAUDE_PLUGIN_ROOT}/build/index.js`. Because `plugin.json` now declares `mcpServers`, the plugin no longer auto-loads the root `.mcp.json`, so there is no double-registration. See the README's [Running from a clone](README.md#running-from-a-clone-in-claude-code-project-scope-mcpjson) section. ([#15](https://github.com/sweetrb/apple-mail-mcp/issues/15))

## [1.5.4] - 2026-06-01

### Fixed

- **`.mcp.json` failed to load as a project-scope config** — the entrypoint was `${CLAUDE_PLUGIN_ROOT}/build/index.js`, but `CLAUDE_PLUGIN_ROOT` is only set when the server is launched from a marketplace **plugin** install. Loaded as a project-scope `.mcp.json` (Claude Code run from inside a clone — the local-dev and contributor workflow), the variable is unset and, with no default, Claude Code fails to parse the config and the server never loads. Now uses the documented dual-context form `${CLAUDE_PLUGIN_ROOT:-.}/build/index.js`: plugin installs still resolve against the plugin root, while project-scope use falls back to `./build/index.js` relative to the repo. ([#15](https://github.com/sweetrb/apple-mail-mcp/issues/15))
- **`search-messages` returned zero results whenever `dateFrom`/`dateTo` was set on non-English system locales** — the date bounds were compiled into AppleScript as `date "May 30, 2026"` string coercion, which Mail.app parses using the system locale. On a non-English locale (e.g. pt_PT) the English month name throws `Invalid date and time (-30720)`; because the comparison runs inside the per-message `try` block, the error was silently swallowed and every message was skipped, so date-filtered searches returned nothing even when matching messages existed. The comparison date is now built from numeric components (`set year/month/day/…`) in a new locale-independent `buildAppleScriptDate()` helper, so date filters work regardless of system locale. A date-only `dateTo` is now treated as end-of-day so the upper bound includes messages received later that same day. ([#15](https://github.com/sweetrb/apple-mail-mcp/issues/15))

## [1.5.3] - 2026-05-27

### Fixed

- **`move-message` / `batch-move-messages` failed for nested destinations** — moving to a nested mailbox (e.g. an Exchange `Moore` subfolder) was silently failing because the destination was resolved via `mailbox "X" of account "Y"`, which only finds certain top-level mailboxes. Destination resolution now walks the flat `mailboxes of account` list (which already enumerates nested mailboxes by path, e.g. `Processed/Vendors`) and matches by exact name, using the matched reference directly. Source-message lookup also benefits — it now reaches messages in nested mailboxes. `batch-move-messages` now propagates distinct per-message errors (`not found` vs `ambiguous` vs `message not found`) instead of a generic "Failed to move message." Move timeout bumped 60s → 90s. ([#14](https://github.com/sweetrb/apple-mail-mcp/pull/14) by @kevinmay-scoutsolutions)

### Changed

- **`move-message` refuses to guess when the destination name is ambiguous within an account** — if the destination name matches more than one mailbox (e.g. two `Drafts` mailboxes in the same Gmail account), the move now fails with a clear `ambiguous (N matches)` error instead of silently moving the message into an arbitrary match. This is a behavior change: previously some such moves succeeded, but you couldn't tell _which_ mailbox received the message. Pass a full path (e.g. `Parent/Drafts`) to disambiguate.

## [1.5.2] - 2026-05-27

### Fixed

- **`search-messages` silently ignored `from`, `subject`, `isRead`, `isFlagged` filters** — these four parameters were declared in the tool's input schema but the handler never forwarded them to `searchMessages()`, so callers (and LLM agents) reasonably assumed they worked while results came back unfiltered. The handler now passes all four through, and `searchMessages()` builds them into the AppleScript `whose` clause as AND filters. The existing `query` (subject-OR-sender) is parenthesized so precedence holds when combined. Clause-building logic is extracted to a pure `buildSearchCondition()` with 9 unit tests covering the `isRead:false` / `isFlagged:false` not-dropped regression, OR-grouping, and quote/backslash escaping. ([#13](https://github.com/sweetrb/apple-mail-mcp/pull/13) by @kevinmay-scoutsolutions)

### Changed

- **`search-messages` schema descriptions for `from` and `subject` clarify substring-match semantics** — `from` is a substring match against the full `Display Name <addr>` string (not an exact-address match), and `subject` is a substring match.

## [1.5.1] - 2026-04-28

### Fixed

- **Plugin install: `build/` not produced on marketplace install** — Claude Code installs path-source plugins by `git clone` only; it does not run `npm install`, so the `prepare` hook never fired and the cached plugin directory was missing `build/index.js`. The MCP server failed to start until the user manually ran `npm run build` inside the cached plugin dir. Build artifacts in `build/` are now committed to the repository so they are present immediately after marketplace clone. A pre-commit hook keeps `build/` in sync with `src/`, and CI fails if the committed `build/` is stale. ([#10](https://github.com/sweetrb/apple-mail-mcp/pull/10))
- **`.mcp.json` plugin entrypoint resolved against user cwd** — `args` referenced `build/index.js` as a relative path, so the MCP server only started when Claude Code was launched from inside a clone of this repo. Now uses `${CLAUDE_PLUGIN_ROOT}/build/index.js` so the path resolves against the plugin's install location. ([#10](https://github.com/sweetrb/apple-mail-mcp/pull/10) by @natekettles)

### Changed

- **`prepare` script no longer rebuilds.** It now runs `husky` only. Build artifacts are committed and kept current by the pre-commit hook; rebuilding on every `npm install` was producing churn in `git status` for daily development.

## [1.5.0] - 2026-04-20

### Fixed

- **Attachments invisible to AppleScript** — `list-attachments` and `save-attachment` returned empty across all account types (iCloud, Google, Exchange) when attachments were embedded as MIME parts in the message source (a known limitation of Mail.app's AppleScript bridge). Both tools now use a two-attempt pattern: AppleScript first, then fall back to parsing the raw MIME source of the message. Path-traversal protection is preserved on the fallback save path. ([#8](https://github.com/sweetrb/apple-mail-mcp/pull/8) by @kevinmay-scoutsolutions)
- **`hasAttachments` accuracy** — `get-message` now detects MIME-embedded attachments via raw source scan when AppleScript reports zero. `list-messages` uses the fast AppleScript count path only (may false-negative on MIME-embedded; use `get-message` or `list-attachments` for authoritative info).

### Added

- **Nested multipart support in MIME parser** — attachments nested inside `multipart/alternative` (text+html) or `multipart/related` (inline images) containers are now discovered by recursive descent.
- **Non-base64 transfer encoding decoding** — MIME fallback now supports `quoted-printable` and `7bit`/`8bit`/`binary` attachments in addition to base64.
- **New module `src/utils/mimeParse.ts`** — standalone MIME parser (zero dependencies) with 18 unit tests covering single/multi attachments, nested multipart, inline dispositions, and all supported transfer encodings.

## [1.4.0] - 2026-04-03

### Fixed

- **reply-to-message empty body from background processes** — Replies (and forwards) sent via the MCP server had empty body text because `reply msg with opening window` creates a GUI compose window that doesn't fully initialize from non-interactive processes. Switched to `without opening window`, which makes `set content` work immediately and reliably. `In-Reply-To` and `References` headers are still set correctly by Mail.app. ([#7](https://github.com/sweetrb/apple-mail-mcp/issues/7))
- **forward-message empty body from background processes** — Same root cause and fix as reply-to-message. `forward msg with opening window` → `without opening window`.
- **Removed no-op quoted content concatenation** — The old `& content of theReply` / `& content of theForward` appended to the body was always empty (the quoted content lives in Mail.app's HTML layer, not the plaintext `content` property). Removed the dead concatenation.

## [1.3.0] - 2026-04-01

### Changed

- **Search all mailboxes by default** - `search-messages` and `list-messages` now search across all mailboxes in an account when no mailbox is specified, instead of defaulting to INBOX. This dramatically improves results for Gmail accounts where messages live in labels rather than INBOX. Deduplication ensures each message appears only once.
- **Multi-account listing** - `list-messages` now iterates all accounts when no account is specified, matching the existing behavior of `search-messages`.

### Fixed

- **Date filter validation** - `dateFrom` and `dateTo` now reject non-parseable date strings (e.g., "31", "abc") with a clear error message instead of crashing AppleScript. The existing regex security filter is preserved; a semantic `.refine()` check is added on top.

## [1.2.1] - 2026-03-27

### Security

- **Message ID validation** - Message IDs are now validated as numeric-only (`/^\d+$/`) to prevent injection attacks
- **Batch size cap** - Batch operations are limited to a maximum of 100 messages per request
- **Date filter validation** - Date filters are validated to allow only alphanumeric characters and safe punctuation; an additional belt-and-suspenders `escapeForAppleScript()` call is applied before interpolation
- **Attachment save path traversal prevention** - `save-attachment` uses `path.resolve` and restricts save paths to the user's home directory, `/tmp`, `/private/tmp`, and `/Volumes`; attachment names containing `/`, `\`, null bytes, or `..` are rejected
- **Defense-in-depth ID coercion** - All AppleScript message ID interpolations now use `Number(id)` as an extra safeguard
- **Attachment count limit** - `send-email` and `create-draft` enforce a maximum of 20 file attachments

### Added

- **Security test suite** - `src/security.test.ts` with unit tests for all input validation schemas and path traversal prevention
- **Integration test suite** - `test/integration.test.ts` for live Mail.app testing
- **New npm scripts** - `test:integration` and `test:all` for running integration and combined test suites

## [1.2.0] - 2026-03-14

### Added

- **send-serial-email** - Mail merge tool: send personalized emails to multiple recipients with `{{placeholder}}` token support (max 100 recipients per batch) (PR #3 by @michaelhenze)
- **File attachments** - `send-email` and `create-draft` now accept an optional `attachments` parameter (array of absolute file paths) (PR #2 by @michaelhenze)

### Fixed

- **Locale-independent date parsing** - Dates now display correctly on non-English macOS systems (e.g., German). Previously, locale-dependent date strings could cause all emails to show the current date instead of actual received date (PR #4 by @michaelhenze)
- **Send/draft timeout resilience** - Increased timeout from 30s to 60s and enabled automatic retry with exponential backoff for `send-email` and `create-draft`, preventing failures when Mail.app is slow to establish SMTP connections

### Improved

- Attachment paths are validated (must be absolute, must exist) before sending — provides clear error messages instead of cryptic AppleScript failures
- `send-serial-email` uses `spawnSync("sleep")` instead of CPU-burning busy-wait between sends
- `send-serial-email` enforces safety limits: max 100 recipients, max 10s delay between sends

## [1.1.1] - 2026-03-10

### Fixed

- TTL cache for account and mailbox name resolution to reduce redundant AppleScript calls

## [1.1.0] - 2026-03-09

### Added

- **Batch operations** - `batch-mark-as-unread`, `batch-flag-messages`, `batch-unflag-messages`
- **Mailbox management** - `create-mailbox`, `delete-mailbox`, `rename-mailbox`
- **Mail rules** - `list-rules`, `enable-rule`, `disable-rule`
- **Contacts** - `search-contacts` (Contacts.app integration)
- **Email templates** - `save-template`, `list-template`, `get-template`, `delete-template`, `use-template`
- **save-attachment** - Download attachments to disk
- **HTML content** - `preferHtml` option in `get-message`
- Date received in search/list output
- Sender filter and pagination (`from`, `offset`) for `list-messages`
- Date range filtering (`dateFrom`, `dateTo`) for `search-messages`
- Cross-account search when no account specified
- Exposed `unflag-message` tool (was implemented but not wired up)

### Fixed

- Use Mail.app's configured default send account instead of hardcoded fallback (PR #1 by @Leewonchan14)
- Add message ID to search and list results (PR #1 by @Leewonchan14)

## [1.0.0] - 2026-01-06

First stable release with full Apple Mail integration.

### Features

#### Message Operations

- **search-messages** - Search messages by query, sender, subject with filtering options
- **list-messages** - List messages in any mailbox with pagination
- **get-message** - Retrieve full message content (subject, body, metadata)
- **send-email** - Send emails with To, CC, BCC recipients from any account
- **create-draft** - Save emails to Drafts folder without sending
- **reply-to-message** - Reply to messages with reply-all support, send or save as draft
- **forward-message** - Forward messages to new recipients with optional body
- **mark-as-read** / **mark-as-unread** - Toggle message read status
- **flag-message** / **unflag-message** - Toggle message flagged status
- **delete-message** - Move messages to Trash
- **move-message** - Organize messages into mailboxes

#### Mailbox Operations

- **list-mailboxes** - List all mailboxes/folders with unread counts
- **get-unread-count** - Get unread count for specific mailbox or all accounts

#### Account Operations

- **list-accounts** - List all configured Mail accounts

#### Diagnostics

- **health-check** - Verify Mail.app connectivity and permissions
- **get-mail-stats** - Get message and unread counts per account

### Technical

- Full AppleScript integration with proper escaping and error handling
- Retry logic with exponential backoff for transient failures
- User-friendly error messages with actionable suggestions
- Debug logging support (set DEBUG=1 or VERBOSE=1)
- 60-second timeout for message search operations
- Message ID lookup across all mailboxes for reliable operations

## [0.1.0] - 2026-01-06

Initial release - project skeleton.

### Added

- Initial project structure forked from apple-notes-mcp
- MCP server skeleton with tool definitions
- TypeScript types for Mail data models
- AppleScript utilities with error handling
