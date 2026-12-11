import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";

const h = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("node:child_process", () => ({ spawnSync: h.run }));

import {
  NATIVE_BODY_NODE_BUDGET,
  NATIVE_EDITOR_TIMEOUT_MAX_MS,
  NATIVE_EDITOR_TIMEOUT_MS,
  NATIVE_EDITOR_TIMEOUT_PER_FILE_MS,
  NATIVE_EDITOR_TIMEOUT_PER_LINE_MS,
  attachNativeFiles,
  insertNativeAuthoredBody,
  nativeAttachTimeoutMs,
  nativeEditorPreflight,
  nativeEditorTimeoutMs,
  renderNativeAuthoredBody,
} from "./nativeMailComposer.js";
import {
  MAX_NATIVE_CLIPBOARD_SNAPSHOT_BYTES,
  MAX_NATIVE_EDITOR_OUTPUT_BYTES,
  recoverNativeClipboard,
} from "./nativeClipboardRecovery.js";

const input = {
  messageId: 42,
  markerSubject: "native-compose-unique-marker",
  expectedSender: "owner@example.com",
  body: "Private prose — ã, ç, œ, 中文\n\nNext paragraph.",
};

beforeEach(() => {
  h.run.mockReset();
  h.run.mockReturnValue({ status: 0, stdout: '{"success":true}', stderr: "" });
});

describe("native authored HTML", () => {
  it("escapes markup, normalizes NFC and line endings, and preserves blank paragraphs", () => {
    expect(renderNativeAuthoredBody("a\u0303 & <b>\"'\r\n\r\n中文 œ $&")).toBe(
      '<div style="font-size: inherit;">ã &amp; &lt;b&gt;&quot;&#39;</div>' +
        '<div style="font-size: inherit;"><br></div>' +
        '<div style="font-size: inherit;">中文 œ $&amp;</div>'
    );
  });

  it("does not inject a fixed size, font, quotation, or signature", () => {
    const html = renderNativeAuthoredBody("One\n");
    expect(html).not.toMatch(/px|pt|blockquote|font-family|AppleMailSignature/);
    expect(html).toBe(
      '<div style="font-size: inherit;">One</div><div style="font-size: inherit;"><br></div>'
    );
  });
});

describe("native editor process contract (no live UI)", () => {
  it.each([false, true])(
    "starts stopped System Events without prompting and bounds startup (unavailable=%s)",
    (unavailable) => {
      nativeEditorPreflight();
      const script = h.run.mock.calls[0][1][3];
      const launch = vi.fn();
      const wait = vi.fn();
      let checks = 0;
      const output = runInNewContext(script, {
        ObjC: { import: () => undefined, bindFunction: () => undefined },
        Ref: () => "error-reference",
        delay: wait,
        $: {
          AXIsProcessTrusted: () => true,
          AEDeterminePermissionToAutomateTarget: (id: string) => {
            if (id === "com.apple.mail") return 0;
            checks++;
            return unavailable || checks < 3 ? -600 : 0;
          },
          NSRunningApplication: { runningApplicationsWithBundleIdentifier: () => ({ count: 0 }) },
          NSWorkspace: {
            sharedWorkspace: {
              URLForApplicationWithBundleIdentifier: (id: string) => id,
              launchApplicationAtURLOptionsConfigurationError: launch,
            },
          },
          NSWorkspaceLaunchWithoutActivation: 512,
          NSDictionary: { dictionary: {} },
          NSAppleEventDescriptor: {
            descriptorWithBundleIdentifier: (id: string) => ({ aeDesc: id }),
          },
          NSFileHandle: { fileHandleWithStandardInput: { readDataToEndOfFile: "stdin" } },
          NSString: {
            alloc: { initWithDataEncoding: () => ({ js: '{"operation":"preflight"}' }) },
          },
          NSUTF8StringEncoding: 4,
        },
      });
      expect(JSON.parse(output)).toEqual(
        unavailable
          ? { success: false, code: "automation-unavailable", stage: "preflight" }
          : { success: true }
      );
      expect(launch).toHaveBeenCalledOnce();
      expect(launch).toHaveBeenCalledWith("com.apple.systemevents", 512, {}, "error-reference");
      expect(checks).toBe(unavailable ? 12 : 3);
      expect(wait).toHaveBeenCalledTimes(unavailable ? 11 : 2);
    }
  );

  it.each([
    { trusted: false, permission: 0, code: "accessibility" },
    { trusted: true, permission: -1743, code: "automation" },
    { trusted: true, permission: -1744, code: "automation" },
    { trusted: true, permission: -600, code: "automation-unavailable" },
    { trusted: true, permission: 0, code: undefined },
  ])(
    "executes permission gates before any application/UI access: $code",
    ({ trusted, permission, code }) => {
      nativeEditorPreflight();
      const script = h.run.mock.calls[0][1][3];
      const application = vi.fn(() => {
        throw new Error("Unexpected UI access");
      });
      const permissionCheck = vi.fn(() => permission);
      const output = runInNewContext(script, {
        ObjC: { import: () => undefined, bindFunction: () => undefined },
        $: {
          AXIsProcessTrusted: () => trusted,
          AEDeterminePermissionToAutomateTarget: permissionCheck,
          NSRunningApplication: { runningApplicationsWithBundleIdentifier: () => ({ count: 1 }) },
          NSAppleEventDescriptor: {
            descriptorWithBundleIdentifier: (id: string) => ({ aeDesc: id }),
          },
          NSFileHandle: { fileHandleWithStandardInput: { readDataToEndOfFile: "stdin" } },
          NSString: {
            alloc: { initWithDataEncoding: () => ({ js: '{"operation":"preflight"}' }) },
          },
          NSUTF8StringEncoding: 4,
        },
        Application: application,
      });
      expect(JSON.parse(output)).toEqual(
        code ? { success: false, code, stage: "preflight" } : { success: true }
      );
      expect(application).not.toHaveBeenCalled();
      if (trusted) {
        expect(permissionCheck).toHaveBeenCalledWith(
          "com.apple.mail",
          0x636f7265,
          0x67657464,
          false
        );
      }
    }
  );

  it("preflights without an insertion payload and without requesting permissions", () => {
    expect(nativeEditorPreflight()).toEqual({ success: true });
    const [command, argv, options] = h.run.mock.calls[0];
    expect(command).toBe("/usr/bin/osascript");
    expect(argv.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
    expect(JSON.parse(options.input)).toEqual({ operation: "preflight" });
    expect(argv[3]).toContain("$.AXIsProcessTrusted()");
    expect(argv[3]).toContain("0x636f7265, 0x67657464, false");
    expect(argv[3]).toContain("if (input.operation === 'preflight') return;");
    expect(argv[3]).not.toContain("AXIsProcessTrustedWithOptions");
  });

  it("passes caller prose only on stdin and bounds the single subprocess attempt", () => {
    expect(insertNativeAuthoredBody(input)).toEqual({ success: true });
    expect(h.run).toHaveBeenCalledTimes(1);
    const [, argv, options] = h.run.mock.calls[0];
    expect(JSON.stringify(argv)).not.toContain(input.body);
    expect(JSON.stringify(argv)).not.toContain(input.expectedSender);
    expect(options).toMatchObject({
      // Three authored lines: the base limit plus the per-line allowance.
      timeout: NATIVE_EDITOR_TIMEOUT_MS + 3 * NATIVE_EDITOR_TIMEOUT_PER_LINE_MS,
      killSignal: "SIGKILL",
      maxBuffer: MAX_NATIVE_EDITOR_OUTPUT_BYTES,
    });
    expect(MAX_NATIVE_EDITOR_OUTPUT_BYTES).toBeGreaterThan(MAX_NATIVE_CLIPBOARD_SNAPSHOT_BYTES);
    expect(JSON.parse(options.input)).toEqual({
      ...input,
      operation: "insert",
      recoveryToken: expect.any(String),
      html: renderNativeAuthoredBody(input.body),
    });
  });

  it("pins identity, unique body targeting, focus, clipboard ownership, and readback gates", () => {
    insertNativeAuthoredBody(input);
    const script = h.run.mock.calls[0][1][3];
    expect(script).toContain("m.id() === input.messageId");
    expect(script).toContain("messages[0].subject() !== input.markerSubject");
    expect(script).toContain("address(messages[0].sender()) !== address(input.expectedSender)");
    expect(script).toContain("windows.length !== 1");
    expect(script).toContain("return window.name() === input.markerSubject");
    expect(script).toContain("bodies.length === 1");
    expect(script).toContain("=== 'AXWebArea'");
    expect(script).toContain("=== 'message body'");
    expect(script).toContain("$.CGEventCreateMouseEvent(null, 1, point, 0)");
    expect(script).toContain("position[0] + size[0] / 2");
    expect(script).toContain("org.nspasteboard.TransientType");
    expect(script).toContain("org.nspasteboard.AutoGeneratedType");
    expect(script).toContain("attr(process, 'AXFocusedUIElement')");
    expect(script).toContain("attr(focusedWindow, 'AXTitle') !== input.markerSubject");
    expect(script).toContain("focusAttempt < 3");
    expect(script).toContain("delay(0.1)");
    expect(script).toContain("stage('pre-cmd-up')");
    expect(script).toContain("stage('post-cmd-up')");
    expect(script).toContain("if (Number(clipboard.changeCount) !== ownedCount) fail('clipboard')");
    expect(script).toContain("item.dataForType(type)");
    expect(script).toContain(`readBody(body, ${NATIVE_BODY_NODE_BUDGET}, null)`);
    expect(script).toContain("verifyReadback(body, before, input.body)");
    // One paste per operation: the prose, and the attachments.
    expect(script.match(/events\.keyCode\(9,/g)).toHaveLength(2);
    expect(script).not.toMatch(/\.send\(|set content|keyCode\(48|click\(\{/);
  });

  it("waits for the uniquely marked window, subject, and body to appear before returning", () => {
    insertNativeAuthoredBody(input);
    const script = h.run.mock.calls[0][1][3];
    const helper = script.slice(
      script.indexOf("function findMarkedComposer"),
      script.indexOf("function normalized")
    );
    const subject = { AXIdentifier: "Mail.subjectField", AXValue: input.markerSubject };
    const body = { AXRole: "AXWebArea", AXDescription: "message body" };
    const win = (elements: Record<string, unknown>[]) => ({
      name: () => input.markerSubject,
      elements,
    });
    const finalWindow = win([subject, body]);
    const observations = [[], [win([])], [win([subject])], [finalWindow]];
    let current = 0;
    const checkMessage = vi.fn();
    const delay = vi.fn();
    const result = runInNewContext(`${helper}\nfindMarkedComposer(process, input, checkMessage);`, {
      process: { windows: () => observations[current++] },
      input,
      checkMessage,
      delay,
      stage: vi.fn(),
      composerElements: (window: { elements: Record<string, unknown>[] }) =>
        window.elements.map((element) => ({ element, role: element.AXRole ?? null })),
      attr: (element: Record<string, unknown>, key: string) => element[key] ?? null,
      fail: (code: string) => {
        throw new Error(code);
      },
      targetFailure: null,
    });
    expect(result.window).toBe(finalWindow);
    expect(result.subject).toBe(subject);
    expect(result.body).toBe(body);
    expect(checkMessage).toHaveBeenCalledTimes(4);
    expect(delay).toHaveBeenCalledTimes(3);
  });

  it.each([
    "window-missing",
    "window-ambiguous",
    "subject-missing",
    "subject-ambiguous",
    "body-missing",
    "body-ambiguous",
  ])("fails closed after bounded observations when the target is %s", (reason) => {
    insertNativeAuthoredBody(input);
    const script = h.run.mock.calls[0][1][3];
    const helper = script.slice(
      script.indexOf("function findMarkedComposer"),
      script.indexOf("function normalized")
    );
    const subject = { AXIdentifier: "Mail.subjectField", AXValue: input.markerSubject };
    const body = { AXRole: "AXWebArea", AXDescription: "message body" };
    const elements =
      reason === "subject-missing"
        ? []
        : reason === "subject-ambiguous"
          ? [subject, subject]
          : reason === "body-missing"
            ? [subject]
            : reason === "body-ambiguous"
              ? [subject, body, body]
              : [subject, body];
    const window = { name: () => input.markerSubject, elements };
    const windows =
      reason === "window-missing"
        ? []
        : reason === "window-ambiguous"
          ? [window, window]
          : [window];
    const checkMessage = vi.fn();
    const delay = vi.fn();
    const context = {
      process: { windows: () => windows },
      input,
      checkMessage,
      delay,
      stage: vi.fn(),
      composerElements: (item: { elements: Record<string, unknown>[] }) =>
        item.elements.map((element) => ({ element, role: element.AXRole ?? null })),
      attr: (element: Record<string, unknown>, key: string) => element[key] ?? null,
      fail: (code: string) => {
        throw new Error(code);
      },
      targetFailure: null as string | null,
    };
    expect(() =>
      runInNewContext(`${helper}\nfindMarkedComposer(process, input, checkMessage);`, context)
    ).toThrow("target");
    expect(context.targetFailure).toBe(reason);
    expect(checkMessage).toHaveBeenCalledTimes(20);
    expect(delay).toHaveBeenCalledTimes(19);
  });

  it("stops waiting if the outgoing message identity changes", () => {
    insertNativeAuthoredBody(input);
    const script = h.run.mock.calls[0][1][3];
    const helper = script.slice(
      script.indexOf("function findMarkedComposer"),
      script.indexOf("function normalized")
    );
    const checkMessage = vi
      .fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error("identity");
      });
    expect(() =>
      runInNewContext(`${helper}\nfindMarkedComposer(process, input, checkMessage);`, {
        process: { windows: () => [] },
        input,
        checkMessage,
        delay: vi.fn(),
        stage: vi.fn(),
        targetFailure: null,
      })
    ).toThrow("identity");
    expect(checkMessage).toHaveBeenCalledTimes(2);
  });

  it.each([
    { position: [100, 200], size: [600, 400], expected: { x: 400, y: 400 } },
    { position: [-1200, 50], size: [800, 600], expected: { x: -800, y: 350 } },
    { position: [0, 0], size: [20, 20], expected: { x: 10, y: 10 } },
  ])(
    "focuses the verified body interior instead of its top-left affordance: $position",
    (fixture) => {
      nativeEditorPreflight();
      const script = h.run.mock.calls[0][1][3];
      const geometry = script.slice(
        script.indexOf("  var position = attr(body, 'AXPosition')"),
        script.indexOf("  var down = $.CGEventCreateMouseEvent")
      );
      const point = runInNewContext(geometry + "\npoint;", {
        body: {},
        window: {},
        process: { frontmost: () => true },
        attr: (_element: unknown, name: string) =>
          name === "AXPosition" ? fixture.position : name === "AXSize" ? fixture.size : true,
        fail: (code: string) => {
          throw new Error(code);
        },
      });
      expect(point).toEqual(fixture.expected);
      expect(point.x).toBeGreaterThan(fixture.position[0]);
      expect(point.x).toBeLessThan(fixture.position[0] + fixture.size[0]);
      expect(point.y).toBeGreaterThan(fixture.position[1]);
      expect(point.y).toBeLessThan(fixture.position[1] + fixture.size[1]);
      // Centering must not change the insertion destination or paste ordering.
      expect(script.indexOf("events.keyCode(126, {using: ['command down']})")).toBeLessThan(
        script.indexOf("events.keyCode(9, {using: ['command down']})")
      );
    }
  );

  it.skipIf(process.platform !== "darwin")(
    "round-trips real pasteboard items through the production ObjC array helper",
    async () => {
      // Named, disposable pasteboard only. Never reads/writes generalPasteboard,
      // launches Mail, or requires computer-control permissions.
      nativeEditorPreflight();
      const script = h.run.mock.calls[0][1][3];
      const helper = script.slice(
        script.indexOf("function writeItems"),
        script.indexOf("function main")
      );
      const program = `ObjC.import('AppKit');
${helper}
var board = $.NSPasteboard.pasteboardWithName('org.apple-mail-mcp.tests.' + ObjC.unwrap($.NSUUID.UUID.UUIDString));
var result;
try {
  var first = $.NSPasteboardItem.alloc.init;
  first.setStringForType('ã ç œ 中文 $&', $.NSPasteboardTypeString);
  first.setStringForType('<div>ã ç œ 中文 $&amp;</div>', $.NSPasteboardTypeHTML);
  var second = $.NSPasteboardItem.alloc.init;
  second.setDataForType($.NSData.alloc.initWithBase64EncodedStringOptions('AAECA/8=', 0), 'org.apple-mail-mcp.tests.binary');
  board.clearContents;
  var accepted = writeItems(board, [first, second]);
  var items = board.pasteboardItems;
  result = {
    accepted: Boolean(accepted), count: Number(items.count),
    textMatches: ObjC.unwrap(board.stringForType($.NSPasteboardTypeString)) === 'ã ç œ 中文 $&',
    htmlMatches: ObjC.unwrap(board.stringForType($.NSPasteboardTypeHTML)) === '<div>ã ç œ 中文 $&amp;</div>',
    binaryMatches: Number(items.count) === 2 && ObjC.unwrap(items.objectAtIndex(1).dataForType('org.apple-mail-mcp.tests.binary').base64EncodedStringWithOptions(0)) === 'AAECA/8='
  };
} finally { board.releaseGlobally; }
JSON.stringify(result);`;
      const { execFileSync } =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const output = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", program], {
        encoding: "utf8",
        timeout: 10000,
      });
      expect(JSON.parse(output)).toEqual({
        accepted: true,
        count: 2,
        textMatches: true,
        htmlMatches: true,
        binaryMatches: true,
      });
    }
  );

  it.each([
    ["expected HTML", "expected text", false],
    [null, null, true],
    ["wrong HTML", "expected text", true],
    ["expected HTML", "wrong text", true],
  ])("executes production immediate clipboard readback guard", (html, text, shouldFail) => {
    nativeEditorPreflight();
    const script = h.run.mock.calls[0][1][3];
    const guard = script.slice(
      script.indexOf("    if (ObjC.unwrap(clipboard.stringForType"),
      script.indexOf("    stage('pre-cmd-up')")
    );
    expect(guard).toContain("fail('clipboard')");
    const run = () =>
      runInNewContext(guard, {
        ObjC: { unwrap: (value: unknown) => value },
        $: { NSPasteboardTypeHTML: "html", NSPasteboardTypeString: "text" },
        clipboard: { stringForType: (type: string) => (type === "html" ? html : text) },
        input: { html: "expected HTML", body: "expected text" },
        fail: (code: string) => {
          throw new Error(code);
        },
      });
    if (shouldFail) expect(run).toThrow("clipboard");
    else expect(run).not.toThrow();
  });

  it.skipIf(process.platform !== "darwin")(
    "recovers a screenshot-sized, multi-flavor snapshot on a disposable named pasteboard",
    async () => {
      nativeEditorPreflight();
      const script = h.run.mock.calls[0][1][3];
      const helper = script.slice(
        script.indexOf("function writeItems"),
        script.indexOf("function main")
      );
      const { execFileSync, spawnSync } =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const name = `org.apple-mail-mcp.tests.large.${crypto.randomUUID()}`;
      const board = `$.NSPasteboard.pasteboardWithName(${JSON.stringify(name)})`;
      const execute = (program: string) =>
        execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", program], {
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: MAX_NATIVE_EDITOR_OUTPUT_BYTES,
        });
      try {
        const output = execute(`ObjC.import('AppKit');
${helper}
function fail(code) { throw new Error(code); }
var board = ${board};
var item = $.NSPasteboardItem.alloc.init;
item.setDataForType($.NSMutableData.dataWithLength(888084), 'public.png');
item.setStringForType('file:///synthetic-fixture.png', 'public.file-url');
board.clearContents;
if (!writeItems(board, [item])) fail('fixture');
var recovery = snapshotClipboard(board, 'test-token');
var records = [recovery];
board.clearContents;
records.push({kind: 'clipboard-cleared', count: Number(board.changeCount)});
var authored = $.NSPasteboardItem.alloc.init;
authored.setStringForType('test-token', 'org.apple-mail-mcp.native-composition');
if (!writeItems(board, [authored])) fail('fixture');
records.push({kind: 'clipboard-owned', count: Number(board.changeCount)});
records.map(function (record) { return JSON.stringify(record); }).join('\\n');`);
        expect(Buffer.byteLength(output)).toBeGreaterThan(1048576);
        // Execute the unchanged production recovery against only our named
        // board. Fixture bytes stay in memory/stdin, never argv or temp files.
        h.run.mockImplementation((command, argv, options) =>
          spawnSync(
            command,
            argv.map((value: string) => value.replace("$.NSPasteboard.generalPasteboard", board)),
            options
          )
        );
        expect(recoverNativeClipboard(output, "test-token")).toBe(true);
        const verified = execute(`ObjC.import('AppKit');
var board = ${board}, items = board.pasteboardItems, item = items.objectAtIndex(0);
var bytes = item.dataForType('public.png');
JSON.stringify({count: Number(items.count), types: ObjC.deepUnwrap(item.types).sort(),
  binaryMatches: Boolean(bytes.isEqualToData($.NSMutableData.dataWithLength(888084))),
  urlMatches: ObjC.unwrap(item.stringForType('public.file-url')) === 'file:///synthetic-fixture.png'});`);
        expect(JSON.parse(verified)).toEqual({
          count: 1,
          types: ["public.file-url", "public.png"],
          binaryMatches: true,
          urlMatches: true,
        });
      } finally {
        execute(`ObjC.import('AppKit'); ${board}.releaseGlobally; 'released';`);
      }
    }
  );

  it.each([
    { bytes: 888084, encodedCalls: 2, fails: false, label: "ordinary screenshot" },
    {
      bytes: MAX_NATIVE_CLIPBOARD_SNAPSHOT_BYTES,
      encodedCalls: 0,
      fails: true,
      label: "oversized single flavor",
    },
    {
      bytes: 30 * 1024 * 1024,
      encodedCalls: 1,
      fails: true,
      label: "oversized aggregate across flavors",
    },
  ])(
    "bounds production snapshot encoding before allocating base64: $label",
    ({ bytes, encodedCalls, fails }) => {
      nativeEditorPreflight();
      const script = h.run.mock.calls[0][1][3];
      const helper = script.slice(
        script.indexOf("function snapshotClipboard"),
        script.indexOf("function main")
      );
      const encoded = Buffer.alloc(888084).toString("base64");
      const encode = vi.fn(() => encoded);
      const data = {
        length: bytes,
        base64EncodedStringWithOptions: encode,
      };
      const clipboard = {
        changeCount: 2,
        pasteboardItems: {
          count: 1,
          objectAtIndex: () => ({
            types: { count: 2, objectAtIndex: (i: number) => ["public.png", "test/ã"][i] },
            dataForType: () => data,
          }),
        },
      };
      const run = () =>
        runInNewContext(helper + "\nsnapshotClipboard(clipboard, 'test-token')", {
          clipboard,
          ObjC: { unwrap: (value: unknown) => value },
          $: Object.assign(
            (text: string) => ({
              lengthOfBytesUsingEncoding: () => Buffer.byteLength(text, "utf8"),
            }),
            {
              NSUTF8StringEncoding: 4,
              NSPasteboardItem: { alloc: { init: { setDataForType: () => true } } },
            }
          ),
          fail: (code: string) => {
            throw new Error(code);
          },
        });
      if (fails) {
        expect(run).toThrow("clipboard");
      } else {
        const recovery = run();
        expect(Buffer.byteLength(JSON.stringify(recovery))).toBeGreaterThan(1048576);
        expect(recovery.items[0]).toEqual([
          { type: "public.png", data: encoded },
          { type: "test/ã", data: encoded },
        ]);
      }
      expect(encode).toHaveBeenCalledTimes(encodedCalls);
    }
  );

  it.each([
    ["Old history", "New prose\nOld history", "New prose", true],
    ["New prose already quoted", "New prose already quoted", "New prose", false],
    ["Old history", "New prose", "New prose", false],
    ["Old history", "New prose\nNew prose\nOld history", "New prose", false],
    ["Old history", "New prose\nDifferent history", "New prose", false],
    ["Old history", "Old history\nNew prose", "New prose", false],
    ["", "New prose", "New prose", true],
  ])(
    "verifies exact authored prefix and unchanged native suffix",
    (before, after, authored, expected) => {
      insertNativeAuthoredBody(input);
      const script = h.run.mock.calls[0][1][3];
      const logic = script.slice(
        script.indexOf("function normalized"),
        script.indexOf("function address")
      );
      expect(
        runInNewContext(logic + ";verifiedInsertion(before, after, authored)", {
          before,
          after,
          authored,
        })
      ).toBe(expected);
    }
  );

  it.each(["", "   \n"])("leaves native history untouched when a forward has no prose", (body) => {
    insertNativeAuthoredBody(input);
    const script = h.run.mock.calls[0][1][3];
    const start = script.indexOf("if (!normalized(input.body)) return;");
    const guard = script.slice(start, script.indexOf("stage('body-snapshot')", start));
    expect(start).toBeGreaterThan(script.indexOf("checkFocus();"));
    expect(start).toBeLessThan(script.indexOf("stage('clipboard-snapshot')"));
    const result = runInNewContext(`(function(){${guard}; return 'would-insert';})()`, {
      input: { body },
      normalized: (s: string) => s.trim(),
    });
    expect(result).toBeUndefined();
  });

  it.each([
    "accessibility",
    "automation",
    "automation-unavailable",
    "identity",
    "target",
    "focus",
    "clipboard",
    "restore",
    "readback",
  ])("returns sanitized %s errors without fallback or retry", (code) => {
    h.run.mockReturnValue({ status: 0, stdout: JSON.stringify({ success: false, code }) });
    const result = insertNativeAuthoredBody(input);
    expect(result.success).toBe(false);
    expect(result.error).not.toContain(input.body);
    expect(result.error).not.toContain(input.expectedSender);
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  it("carries no paste-unavailable code: nothing raises it and Mail never disables Paste", () => {
    // Mail reports its Paste menu item as enabled in every state the bridge can
    // reach, so no check could raise this code. A paste that does nothing is
    // caught by the readback (prose) or the element count (attachments).
    h.run.mockReturnValue({
      status: 0,
      stdout: JSON.stringify({ success: false, code: "paste-unavailable" }),
    });
    const result = insertNativeAuthoredBody(input);
    expect(h.run.mock.calls[0][1][3]).not.toContain("paste-unavailable");
    expect(result.success).toBe(false);
    expect(result.error).toContain("Native Mail composition failed; nothing was sent.");
    expect(result.error).not.toContain("Paste command");
  });

  it.each([
    { status: null, error: new Error("private body"), stdout: "" },
    { status: 1, stdout: "", stderr: "private body" },
    { status: 0, stdout: "not JSON private body" },
    { status: 0, stdout: '{"success":false,"code":"private body"}' },
  ])("fails closed for process and protocol failures", (result) => {
    h.run.mockReturnValue(result);
    expect(insertNativeAuthoredBody(input)).toEqual({
      success: false,
      error:
        "Native Mail composition failed; nothing was sent. Inspect the marked draft and clipboard before retrying.",
    });
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  it("reports sanitized runtime stage and number without arbitrary exception details", () => {
    h.run.mockReturnValue({
      status: 0,
      stdout: JSON.stringify({
        success: false,
        code: "bridge",
        stage: "focus",
        runtime: -1728,
        privateDetail: input.body,
      }),
    });
    const result = insertNativeAuthoredBody(input);
    expect(result.error).toContain("[stage=focus; runtime=-1728]");
    expect(result.error).not.toContain(input.body);
  });

  it("reports only enumerated focus failures without echoing arbitrary content", () => {
    h.run.mockReturnValue({
      status: 0,
      stdout: JSON.stringify({
        success: false,
        code: "focus",
        stage: "post-cmd-up",
        focus: "role",
      }),
    });
    expect(insertNativeAuthoredBody(input).error).toContain("[stage=post-cmd-up; focus=role]");
    h.run.mockReturnValue({
      status: 0,
      stdout: JSON.stringify({
        success: false,
        code: "focus",
        stage: "post-cmd-up",
        focus: input.body,
      }),
    });
    expect(insertNativeAuthoredBody(input).error).not.toContain(input.body);
  });

  it("reports only enumerated target failures without echoing arbitrary content", () => {
    h.run.mockReturnValue({
      status: 0,
      stdout: JSON.stringify({
        success: false,
        code: "target",
        stage: "target-window",
        target: "subject-missing",
      }),
    });
    expect(insertNativeAuthoredBody(input).error).toContain(
      "[stage=target-window; target=subject-missing]"
    );
    h.run.mockReturnValue({
      status: 0,
      stdout: JSON.stringify({
        success: false,
        code: "target",
        stage: "target-window",
        target: input.body,
      }),
    });
    expect(insertNativeAuthoredBody(input).error).not.toContain(input.body);
  });

  it("distinguishes a timeout using only validated fixed-stage telemetry", () => {
    h.run.mockReturnValue({
      status: null,
      error: Object.assign(new Error(input.body), { code: "ETIMEDOUT" }),
      stdout: "",
      stderr: "NATIVE_STAGE:identity\nNATIVE_STAGE:target-window\nprivate contents",
    });
    const result = insertNativeAuthoredBody(input);
    expect(result.error).toContain("[stage=target-window; runtime=timeout]");
    expect(result.error).not.toContain("private contents");
    expect(h.run).toHaveBeenCalledOnce();
  });

  it("rejects invalid message targeting before starting a subprocess", () => {
    expect(insertNativeAuthoredBody({ ...input, messageId: Number.NaN }).success).toBe(false);
    expect(insertNativeAuthoredBody({ ...input, markerSubject: "" }).success).toBe(false);
    expect(insertNativeAuthoredBody({ ...input, expectedSender: "" }).success).toBe(false);
    expect(h.run).not.toHaveBeenCalled();
  });
});

// A reply or forward quotes the original message into the editor, and every
// accessibility read is an Apple Event. These tests run the production helpers
// against a fake accessibility tree and count the reads, so the cost of one
// composition can no longer grow with the size of the quoted history.
describe("native editor work is bounded by the authored prose, not the quoted history", () => {
  interface Fake {
    AXRole: string;
    AXValue?: unknown;
    AXDescription?: string;
    AXIdentifier?: string;
    kids: Fake[];
    expanded: number;
    uiElements: () => Fake[];
  }
  const node = (role: string, kids: Fake[] = [], extra: Partial<Fake> = {}): Fake => {
    const fake: Fake = {
      AXRole: role,
      kids,
      expanded: 0,
      uiElements: () => {
        fake.expanded++;
        return fake.kids;
      },
      ...extra,
    };
    return fake;
  };
  const text = (value: unknown) => node("AXStaticText", [], { AXValue: value });
  const line = (value: string) => node("AXGroup", value ? [text(value)] : []);
  /** The editor of a reply: an attribution line, then `count` quoted lines. */
  const replyBody = (count: number) =>
    node("AXWebArea", [
      line("On Dec 8, 2026, Someone wrote:"),
      node(
        "AXGroup",
        Array.from({ length: count }, (_, i) => line(`Quoted line ${i}`))
      ),
    ]);
  /** What Cmd+Up then Paste does: one block per authored line, at the top. */
  const paste = (body: Fake, authored: string) => {
    body.kids = [...authored.split("\n").map(line), ...body.kids];
  };
  const script = () => {
    nativeEditorPreflight();
    return h.run.mock.calls[0][1][3] as string;
  };
  const readbackLogic = () => {
    const source = script();
    return source.slice(source.indexOf("function normalized"), source.indexOf("function address"));
  };
  const harness = () => {
    const counter = { reads: 0 };
    return {
      counter,
      context: {
        attr: (element: Record<string, unknown>, name: string) => {
          counter.reads++;
          return element[name] ?? null;
        },
        fail: (code: string) => {
          throw new Error(code);
        },
      },
    };
  };
  /** Snapshot, paste (or tamper), then run the production readback check. */
  const compose = (body: Fake, authored: string, change: (body: Fake) => void) => {
    const { counter, context } = harness();
    const before = runInNewContext(
      `${readbackLogic()};readBody(body, ${NATIVE_BODY_NODE_BUDGET}, null)`,
      { ...context, body }
    );
    change(body);
    const verified = runInNewContext(`${readbackLogic()};verifyReadback(body, before, authored)`, {
      ...context,
      body,
      before,
      authored,
    });
    return { verified, before, reads: counter.reads };
  };
  const authored = "Hello,\n\nThank you for sending these over.\n\nBest regards,\nA. Sender";

  it("finds the editor without walking into it", () => {
    const source = script();
    const helper = source.slice(
      source.indexOf("function composerElements"),
      source.indexOf("function findMarkedComposer")
    );
    const body = replyBody(500);
    const subject = node("AXTextField", [], { AXIdentifier: "Mail.subjectField" });
    const window = node("AXWindow", [node("AXGroup", [subject]), node("AXScrollArea", [body])]);
    const { counter, context } = harness();
    const entries = runInNewContext(`${helper};composerElements(window)`, { ...context, window });
    expect(entries.map((entry: { role: string }) => entry.role)).toEqual([
      "AXWindow",
      "AXGroup",
      "AXScrollArea",
      "AXTextField",
      "AXWebArea",
    ]);
    expect(entries[4].element).toBe(body);
    expect(body.expanded).toBe(0);
    expect(counter.reads).toBe(5);
  });

  it("still refuses a window with more elements than the fixed bound", () => {
    const source = script();
    const helper = source.slice(
      source.indexOf("function composerElements"),
      source.indexOf("function findMarkedComposer")
    );
    const window = node(
      "AXWindow",
      Array.from({ length: 2001 }, () => node("AXGroup"))
    );
    const { context } = harness();
    expect(() =>
      runInNewContext(`${helper};composerElements(window)`, { ...context, window })
    ).toThrow("target");
  });

  it("reads the editor in document order and treats a static text as a leaf", () => {
    const leaf = text("deep");
    const body = node("AXWebArea", [
      node("AXGroup", [node("AXGroup", [leaf]), text("second")]),
      node("AXTextArea", [text("inside area")], { AXValue: "area" }),
      text("last"),
    ]);
    const { context } = harness();
    const read = runInNewContext(`${readbackLogic()};readBody(body, 100, null)`, {
      ...context,
      body,
    });
    expect(read).toEqual({
      text: "deep\nsecond\narea\ninside area\nlast",
      complete: true,
      visited: 8,
    });
    expect(leaf.expanded).toBe(0);
  });

  it("stops at the node budget and at the wanted text, and says the read is partial", () => {
    const { context } = harness();
    const budgeted = runInNewContext(`${readbackLogic()};readBody(body, 10, null)`, {
      ...context,
      body: replyBody(500),
    });
    expect(budgeted).toMatchObject({ complete: false, visited: 10 });
    expect(budgeted.text.startsWith("On Dec 8, 2026, Someone wrote:\nQuoted line 0")).toBe(true);
    const wanted = runInNewContext(`${readbackLogic()};readBody(body, 1000, 31)`, {
      ...context,
      body: replyBody(500),
    });
    expect(wanted).toEqual({
      text: "On Dec 8, 2026, Someone wrote:\nQuoted line 0",
      complete: false,
      visited: 6,
    });
  });

  it("prefers the editor's own value and fails closed on a text node without one", () => {
    const { context } = harness();
    const direct = node("AXWebArea", [line("ignored")], { AXValue: "whole body" });
    expect(
      runInNewContext(`${readbackLogic()};readBody(body, 5, null)`, { ...context, body: direct })
    ).toEqual({ text: "whole body", complete: true, visited: 1 });
    const broken = node("AXWebArea", [text(undefined)]);
    expect(() =>
      runInNewContext(`${readbackLogic()};readBody(body, 5, null)`, { ...context, body: broken })
    ).toThrow("readback");
  });

  it("verifies a small body exactly, as before", () => {
    const signature = () => node("AXWebArea", [line(""), line("Sent from my Mac")]);
    const ok = compose(signature(), authored, (body) => paste(body, authored));
    expect(ok.before.complete).toBe(true);
    expect(ok.verified).toBe(true);
    // Exact: a change anywhere in the old body is caught, not only at its head.
    const tampered = compose(signature(), authored, (body) => {
      paste(body, authored);
      body.kids[body.kids.length - 1] = line("Sent from my iPhone");
    });
    expect(tampered.verified).toBe(false);
    const empty = compose(node("AXWebArea"), authored, (body) => paste(body, authored));
    expect(empty.verified).toBe(true);
  });

  it("verifies a long quoted reply by its head, at a cost independent of the quote", () => {
    const small = compose(replyBody(500), authored, (body) => paste(body, authored));
    const large = compose(replyBody(5000), authored, (body) => paste(body, authored));
    expect(small.before.complete).toBe(false);
    expect(small.verified).toBe(true);
    expect(large.verified).toBe(true);
    expect(large.reads).toBe(small.reads);
    // Two reads of a body-sized budget, not of the body.
    expect(small.reads).toBeLessThan(6 * NATIVE_BODY_NODE_BUDGET);
  });

  it.each([
    ["nothing was pasted", (_body: Fake) => undefined],
    ["other prose was pasted", (body: Fake) => paste(body, "Something else entirely")],
    ["the prose was pasted twice", (body: Fake) => paste(body, `${authored}\n${authored}`)],
    [
      "the prose landed after the attribution line",
      (body: Fake) => {
        body.kids = [body.kids[0], ...authored.split("\n").map(line), ...body.kids.slice(1)];
      },
    ],
    [
      "the paste replaced the head of the quoted history",
      (body: Fake) => {
        body.kids = [...authored.split("\n").map(line), ...body.kids.slice(1)];
      },
    ],
    [
      "the head of the quoted history changed",
      (body: Fake) => {
        paste(body, authored);
        body.kids[authored.split("\n").length] = line("On Dec 9, 2026, Someone wrote:");
      },
    ],
    [
      "the prose was cut short",
      (body: Fake) => paste(body, authored.split("\n").slice(0, -1).join("\n")),
    ],
  ])("rejects a long quoted reply when %s", (_label, change) => {
    expect(compose(replyBody(500), authored, change).verified).toBe(false);
  });

  it("reads back long authored prose in full before reaching the quoted history", () => {
    const long = Array.from({ length: 120 }, (_, i) => `Authored line ${i}`).join("\n");
    expect(compose(replyBody(500), long, (body) => paste(body, long)).verified).toBe(true);
    const wrong = long.replace("Authored line 119", "Authored line 119, edited");
    expect(compose(replyBody(500), long, (body) => paste(body, wrong)).verified).toBe(false);
  });

  it("scales the single subprocess time limit with the authored lines, up to a ceiling", () => {
    expect(nativeEditorTimeoutMs(0)).toBe(NATIVE_EDITOR_TIMEOUT_MS);
    expect(nativeEditorTimeoutMs(Number.NaN)).toBe(NATIVE_EDITOR_TIMEOUT_MS);
    expect(nativeEditorTimeoutMs(-5)).toBe(NATIVE_EDITOR_TIMEOUT_MS);
    expect(nativeEditorTimeoutMs(10)).toBe(
      NATIVE_EDITOR_TIMEOUT_MS + 10 * NATIVE_EDITOR_TIMEOUT_PER_LINE_MS
    );
    expect(nativeEditorTimeoutMs(1_000_000)).toBe(NATIVE_EDITOR_TIMEOUT_MAX_MS);
    nativeEditorPreflight();
    expect(h.run.mock.calls.at(-1)?.[2].timeout).toBe(NATIVE_EDITOR_TIMEOUT_MS);
    insertNativeAuthoredBody({ ...input, body: Array(400).fill("line").join("\n") });
    expect(h.run.mock.calls.at(-1)?.[2].timeout).toBe(NATIVE_EDITOR_TIMEOUT_MAX_MS);
  });

  it("logs one stage timeline per insertion from validated names and offsets only", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      nativeEditorPreflight();
      expect(log).not.toHaveBeenCalled();
      h.run.mockReturnValue({
        status: null,
        error: Object.assign(new Error(input.body), { code: "ETIMEDOUT" }),
        stdout: "",
        stderr:
          "NATIVE_STAGE:identity@12\nNATIVE_STAGE:target-window@80\nprivate contents\n" +
          "NATIVE_STAGE:private-stage@5\nNATIVE_STAGE:paste@99999999\nNATIVE_STAGE:readback@9041",
      });
      const result = insertNativeAuthoredBody(input);
      expect(result.error).toContain("[stage=readback; runtime=timeout]");
      expect(log).toHaveBeenCalledOnce();
      expect(log.mock.calls[0][0]).toMatch(
        /^\[nativeEditor\] timed out in \d+ms: identity@12 target-window@80 readback@9041$/
      );
    } finally {
      log.mockRestore();
    }
  });
});

// Mail's scripting interface discards the editor's content when it adds an
// attachment, so files are pasted into the verified editor instead. These tests
// cover the request the bridge accepts and the check that the files arrived.
describe("native editor attachments are pasted into the editor and verified there", () => {
  const request = {
    messageId: 42,
    markerSubject: "native-compose-unique-marker",
    expectedSender: "owner@example.com",
    paths: ["/Users/me/Documents/report.pdf", "/Users/me/Pictures/chart.png"],
  };
  const script = () => {
    nativeEditorPreflight();
    return h.run.mock.calls[0][1][3] as string;
  };
  type Element = { AXDescription?: unknown };
  const landed = (elements: Element[], before: Element[], paths: string[]) => {
    const source = script();
    const logic = source.slice(
      source.indexOf("function baseName"),
      source.indexOf("function address")
    );
    const call = "attachmentsLanded(describedElements(before), before.length, elements, paths)";
    return runInNewContext(`${logic};${call}`, {
      attr: (element: Record<string, unknown>, name: string) => element[name] ?? null,
      elements,
      before,
      paths,
    });
  };
  const old = Array.from({ length: 5 }, () => ({}));
  const button = (name: string) => ({ AXDescription: `${name}, 232 KB` });

  it("sends only identity, paths and a recovery token, on stdin", () => {
    expect(attachNativeFiles(request)).toEqual({ success: true });
    const [command, args, options] = h.run.mock.calls[0];
    expect(command).toBe("/usr/bin/osascript");
    expect(args.join(" ")).not.toContain("report.pdf");
    const payload = JSON.parse(options.input);
    expect(payload).toMatchObject({ ...request, operation: "attach" });
    expect(payload.recoveryToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(payload).not.toHaveProperty("body");
    expect(payload).not.toHaveProperty("html");
    expect(options.timeout).toBe(NATIVE_EDITOR_TIMEOUT_MS + 2 * NATIVE_EDITOR_TIMEOUT_PER_FILE_MS);
  });

  it("scales the time limit with the number of files, up to the ceiling", () => {
    expect(nativeAttachTimeoutMs(0)).toBe(NATIVE_EDITOR_TIMEOUT_MS);
    expect(nativeAttachTimeoutMs(Number.NaN)).toBe(NATIVE_EDITOR_TIMEOUT_MS);
    expect(nativeAttachTimeoutMs(3)).toBe(
      NATIVE_EDITOR_TIMEOUT_MS + 3 * NATIVE_EDITOR_TIMEOUT_PER_FILE_MS
    );
    expect(nativeAttachTimeoutMs(10_000)).toBe(NATIVE_EDITOR_TIMEOUT_MAX_MS);
  });

  it.each([
    ["no paths", { paths: [] }],
    ["a relative path", { paths: ["report.pdf"] }],
    ["a directory path", { paths: ["/Users/me/Documents/"] }],
    ["a path with a line break", { paths: ["/Users/me/a\nb.pdf"] }],
    ["a path with a NUL", { paths: ["/Users/me/a\0b.pdf"] }],
    ["a non-string path", { paths: [7 as unknown as string] }],
    ["a missing message id", { messageId: -1 }],
    ["an empty marker", { markerSubject: "" }],
    ["an empty sender", { expectedSender: "" }],
  ])("refuses %s without starting the bridge", (_label, change) => {
    expect(attachNativeFiles({ ...request, ...change }).success).toBe(false);
    expect(h.run).not.toHaveBeenCalled();
  });

  it("keeps the attach branch free of prose, scripting attachments and a second paste", () => {
    const source = script();
    const branch = source.slice(
      source.indexOf("function attachFiles() {"),
      source.indexOf("// The parent owns restoration")
    );
    expect(source).toContain("if (input.operation === 'attach') { attachFiles(); return; }");
    expect(source.indexOf("{ attachFiles(); return; }")).toBeLessThan(
      source.indexOf("if (!normalized(input.body)) return;")
    );
    expect(branch).toContain("snapshotClipboard(pasteboard, input.recoveryToken)");
    expect(branch).toContain("org.apple-mail-mcp.native-composition");
    expect(branch).toContain("org.nspasteboard.TransientType");
    // Cmd+Up, then exactly one Cmd+V, each behind a focus check.
    expect(branch.match(/events\.keyCode\(126, /g)).toHaveLength(1);
    expect(branch.match(/events\.keyCode\(9, /g)).toHaveLength(1);
    expect(branch.indexOf("checkFocus();")).toBeLessThan(branch.indexOf("events.keyCode(126"));
    expect(branch.indexOf("events.keyCode(9, ")).toBeLessThan(branch.indexOf("fail('attachment')"));
    expect(branch).not.toMatch(/input\.body|input\.html|keyCode\(125/);
    expect(source).not.toMatch(/make new attachment|mailAttachments|\.send\(/);
  });

  it("accepts files that arrived as buttons or images, wherever they sit", () => {
    const paths = request.paths;
    // Pasted at the top, the files come before what the editor already held.
    expect(landed([button("report.pdf"), button("chart.png"), ...old], old, paths)).toBe(true);
    // An image is described by its bare name and brings a control of its own.
    expect(
      landed([{ AXDescription: "chart.png" }, {}, button("report.pdf"), ...old], old, paths)
    ).toBe(true);
    // Order does not matter, and Unicode names compare in NFC.
    expect(
      landed([...old, button("re\u0301sume\u0301.pdf")], old, ["/tmp/r\u00e9sum\u00e9.pdf"])
    ).toBe(true);
  });

  it.each([
    ["nothing was added", [...old]],
    ["only one of two files arrived", [button("report.pdf"), ...old]],
    [
      "the editor lost content while the files arrived",
      [button("report.pdf"), button("chart.png"), {}],
    ],
    ["another file arrived instead", [button("report.pdf"), button("other.png"), ...old]],
    [
      "a longer name merely starts with the wanted one",
      [button("report.pdf"), button("chart.png.exe"), ...old],
    ],
    ["one element is offered for two files", [button("report.pdf"), {}, ...old]],
    [
      "far more elements appeared than attachments can explain",
      [
        button("report.pdf"),
        button("chart.png"),
        ...Array.from({ length: 40 }, () => ({})),
        ...old,
      ],
    ],
  ])("rejects the result when %s", (_label, elements) => {
    expect(landed(elements, old, request.paths)).toBe(false);
  });

  it("matches two files of the same name only with two elements", () => {
    const twice = ["/a/note.txt", "/b/note.txt"];
    expect(landed([button("note.txt"), ...old], old, twice)).toBe(false);
    expect(landed([button("note.txt"), button("note.txt"), ...old], old, twice)).toBe(true);
  });

  it("does not count an attachment that was already in the editor", () => {
    const held = [...old, button("report.pdf")];
    expect(landed([{}, ...held], held, ["/x/report.pdf"])).toBe(false);
    expect(landed([button("report.pdf"), ...held], held, ["/x/report.pdf"])).toBe(true);
  });

  it("rejects the result when a described element that was there has gone", () => {
    const held = [...old, { AXDescription: "logo.png" }];
    expect(
      landed([button("report.pdf"), button("chart.png"), ...old, {}], held, request.paths)
    ).toBe(false);
  });

  it("reports an unverified attachment with its stage and logs the timeline", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      h.run.mockReturnValue({
        status: 0,
        stdout: '{"success":false,"code":"attachment","stage":"attachment-readback"}',
        stderr: "NATIVE_STAGE:attachment-paste@4263\nNATIVE_STAGE:attachment-readback@4265",
      });
      const result = attachNativeFiles(request);
      expect(result.success).toBe(false);
      expect(result.error).toContain("could not verify the attachments");
      expect(result.error).toContain("[stage=attachment-readback]");
      expect(result.error).not.toContain("report.pdf");
      expect(log.mock.calls[0][0]).toMatch(
        /^\[nativeEditor\] finished in \d+ms: attachment-paste@4263 attachment-readback@4265$/
      );
    } finally {
      log.mockRestore();
    }
  });
});
