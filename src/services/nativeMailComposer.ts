import { spawnSync } from "node:child_process";
import {
  MAX_NATIVE_CLIPBOARD_SNAPSHOT_BYTES,
  MAX_NATIVE_EDITOR_OUTPUT_BYTES,
  recoverNativeClipboard,
} from "./nativeClipboardRecovery.js";
import { randomUUID } from "node:crypto";

/**
 * How many accessibility nodes of the editor are read before the paste. A body
 * within this budget is read whole and verified exactly after the paste. A
 * larger one (a reply or forward quoting a long message) is verified by its
 * head only, so the work no longer grows with the size of the quoted history.
 */
export const NATIVE_BODY_NODE_BUDGET = 40;
/** Base time limit of one native editor subprocess. */
export const NATIVE_EDITOR_TIMEOUT_MS = 15000;
/** Extra time per authored line, since every line pasted is read back. */
export const NATIVE_EDITOR_TIMEOUT_PER_LINE_MS = 200;
/** Ceiling of the time limit, whatever the length of the authored prose. */
export const NATIVE_EDITOR_TIMEOUT_MAX_MS = 60000;

/** Time limit for a composition whose authored prose has this many lines. */
export function nativeEditorTimeoutMs(lines: number): number {
  const extra = Number.isSafeInteger(lines) && lines > 0 ? lines : 0;
  return Math.min(
    NATIVE_EDITOR_TIMEOUT_MAX_MS,
    NATIVE_EDITOR_TIMEOUT_MS + NATIVE_EDITOR_TIMEOUT_PER_LINE_MS * extra
  );
}

/** Extra time per attached file: each one is pasted and then found again. */
export const NATIVE_EDITOR_TIMEOUT_PER_FILE_MS = 2000;

/** Time limit for attaching this many files through the editor. */
export function nativeAttachTimeoutMs(files: number): number {
  const extra = Number.isSafeInteger(files) && files > 0 ? files : 0;
  return Math.min(
    NATIVE_EDITOR_TIMEOUT_MAX_MS,
    NATIVE_EDITOR_TIMEOUT_MS + NATIVE_EDITOR_TIMEOUT_PER_FILE_MS * extra
  );
}

export interface NativeEditorResult {
  success: boolean;
  error?: string;
}

export interface NativeAuthoredBody {
  messageId: number;
  markerSubject: string;
  body: string;
  expectedSender: string;
}

export interface NativeAttachments {
  messageId: number;
  markerSubject: string;
  expectedSender: string;
  /** Absolute paths of regular files, already checked against the read policy. */
  paths: string[];
}

/** New prose only: Mail owns the signature, quotation, and reply headers. */
export function renderNativeAuthoredBody(body: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return body
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(
      (line) =>
        `<div style="font-size: inherit;">${line.replace(/[&<>"']/g, (c) => entities[c]) || "<br>"}</div>`
    )
    .join("");
}

// A fixed program, never caller-interpolated code. Payloads travel on stdin,
// not argv, shell commands, temporary files, or debug logs. No send command is
// present: the manager alone owns save/send after this bridge succeeds.
const NATIVE_EDITOR_SCRIPT = String.raw`
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
ObjC.import('CoreServices');
ObjC.bindFunction('AEDeterminePermissionToAutomateTarget', ['int', ['void *', 'unsigned int', 'unsigned int', 'bool']]);
var currentStage = 'startup', focusFailure = null, targetFailure = null, startedAt = Date.now();
// The offset is milliseconds since startup: fixed stage names and integers only.
function stage(value) { currentStage = value; console.log('NATIVE_STAGE:' + value + '@' + (Date.now() - startedAt)); }
function emit(record) {
  var data = $(JSON.stringify(record) + '\n').dataUsingEncoding($.NSUTF8StringEncoding);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
}
function fail(code) { throw new Error(code); }
function preflight() {
  if (!$.AXIsProcessTrusted()) fail('accessibility');
  ['com.apple.mail', 'com.apple.systemevents'].forEach(function (id) {
    if (id === 'com.apple.systemevents' &&
        Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier(id).count) === 0) {
      // LaunchServices launch is not an Apple Event and does not request TCC
      // permission. A stopped System Events otherwise reports procNotFound,
      // which must not be misreported as denied Automation permission.
      try {
        var workspace = $.NSWorkspace.sharedWorkspace;
        workspace.launchApplicationAtURLOptionsConfigurationError(
          workspace.URLForApplicationWithBundleIdentifier(id),
          $.NSWorkspaceLaunchWithoutActivation, $.NSDictionary.dictionary, Ref());
      } catch (_) { fail('automation-unavailable'); }
    }
    var target = $.NSAppleEventDescriptor.descriptorWithBundleIdentifier(id);
    // core/getd, askUserIfNeeded=false: never display an authorization prompt.
    var status;
    for (var attempt = 0; attempt < 12; attempt++) {
      status = $.AEDeterminePermissionToAutomateTarget(target.aeDesc, 0x636f7265, 0x67657464, false);
      if (status !== -600 || id !== 'com.apple.systemevents') break;
      if (attempt < 11) delay(0.15);
    }
    if (status === -1743 || status === -1744) fail('automation');
    if (status !== 0) fail('automation-unavailable');
  });
}
function attr(element, name) {
  try { return element.attributes.byName(name).value(); } catch (_) { return null; }
}
// Every accessibility read is an Apple Event, and a reply's quoted history can
// hold hundreds of nodes. Walking it made the cost of one composition grow with
// the size of the original message until the bridge timed out. A web area is
// therefore returned as a leaf: its contents are never walked to find it.
function composerElements(root) {
  var result = [], pending = [root];
  while (pending.length) {
    var element = pending.shift(), role = attr(element, 'AXRole');
    result.push({element: element, role: role});
    if (result.length > 2000) fail('target');
    if (role === 'AXWebArea') continue;
    try { pending = pending.concat(element.uiElements()); } catch (_) {}
  }
  return result;
}
function findMarkedComposer(process, input, checkMessage) {
  // Mail can publish the marked outgoing message before its accessibility
  // window, subject, and editor have all caught up. Retry only observations;
  // never create, click, paste, or select an unmarked or ambiguous composer.
  for (var attempt = 0; attempt < 20; attempt++) {
    checkMessage();
    stage('target-window');
    var windows = process.windows().filter(function (window) {
      // Never walk the main mailbox tree: it may contain thousands of rows.
      return window.name() === input.markerSubject;
    });
    if (windows.length !== 1) {
      targetFailure = windows.length === 0 ? 'window-missing' : 'window-ambiguous';
    } else {
      var window = windows[0], entries = composerElements(window);
      var subjects = entries.filter(function (entry) {
        return attr(entry.element, 'AXIdentifier') === 'Mail.subjectField' &&
          attr(entry.element, 'AXValue') === input.markerSubject;
      });
      if (subjects.length !== 1) {
        targetFailure = subjects.length === 0 ? 'subject-missing' : 'subject-ambiguous';
      } else {
        stage('target-body');
        var bodies = entries.filter(function (entry) {
          return entry.role === 'AXWebArea' &&
            attr(entry.element, 'AXDescription') === 'message body';
        });
        if (bodies.length === 1) {
          targetFailure = null;
          return {window: window, subject: subjects[0].element, body: bodies[0].element};
        }
        targetFailure = bodies.length === 0 ? 'body-missing' : 'body-ambiguous';
      }
    }
    if (attempt < 19) delay(0.1);
  }
  fail('target');
}
function normalized(value) { return String(value).normalize('NFC').replace(/\s+/g, ' ').trim(); }
function verifiedInsertion(before, after, authored) {
  var oldText = normalized(before), newText = normalized(after), added = normalized(authored);
  return added.length > 0 && newText.length > oldText.length &&
    newText === normalized(added + '\n' + oldText);
}
// For a body too large to read whole: the editor must now start with exactly
// the authored prose, followed at a node boundary by the unchanged head of what
// was there before. Cmd+Up collapses the selection to the start of the body, so
// a paste cannot replace content beyond that head.
function verifiedHead(beforeHead, afterHead, authored) {
  var added = normalized(authored), newText = normalized(afterHead);
  var expected = normalized(added + '\n' + normalized(beforeHead));
  return added.length > 0 && (newText === expected || newText.indexOf(expected + ' ') === 0);
}
// Editor text in document order, reading at most nodeBudget nodes. complete
// says the whole body was read. With wantChars the read also stops once that
// much normalized text is in hand. A static text is a leaf and is not expanded.
function readBody(body, nodeBudget, wantChars) {
  var direct = attr(body, 'AXValue');
  if (typeof direct === 'string' && direct.length) return {text: direct, complete: true, visited: 1};
  var parts = [], visited = 0, stack = [body];
  while (stack.length) {
    if (visited >= nodeBudget) return {text: parts.join('\n'), complete: false, visited: visited};
    var element = stack.pop(), role = attr(element, 'AXRole');
    visited++;
    if (role === 'AXStaticText' || role === 'AXTextArea') {
      var value = attr(element, 'AXValue');
      if (typeof value !== 'string') fail('readback');
      parts.push(value);
      if (wantChars !== null && normalized(parts.join('\n')).length >= wantChars) {
        return {text: parts.join('\n'), complete: false, visited: visited};
      }
      if (role === 'AXStaticText') continue;
    }
    var children = [];
    try { children = element.uiElements(); } catch (_) {}
    for (var i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return {text: parts.join('\n'), complete: true, visited: visited};
}
// Read the body after the paste and compare it with what was read before.
// A body read whole before the paste is read whole again and must match
// exactly. Otherwise only its head was read, and the head must match.
function verifyReadback(body, before, authored) {
  var lines = String(authored).split('\n').length, allowance = 8 * lines + 40;
  if (before.complete) {
    var whole = readBody(body, before.visited + allowance, null);
    return whole.complete && verifiedInsertion(before.text, whole.text, authored);
  }
  var want = normalized(normalized(authored) + '\n' + normalized(before.text)).length + 1;
  var head = readBody(body, before.visited + allowance, want);
  return verifiedHead(before.text, head.text, authored);
}
function baseName(path) {
  var parts = String(path).split('/');
  return parts[parts.length - 1].normalize('NFC');
}
// Files are pasted at the top of the body, before the prose goes in above
// them, so they end up between the authored text and a quoted original. Each
// becomes a button, or an image, described by the file name ("name, size" for
// a button). Every file must be matched by a description of its own that was
// not in the editor before, and nothing that was there may have gone. Mail's
// scripting interface cannot be used instead: adding an attachment through it
// rebuilds the body from the scripting model, which does not hold what the
// editor shows, and so discards the pasted prose and the quoted original.
function describedElements(elements) {
  var described = [];
  for (var i = 0; i < elements.length; i++) {
    var text = attr(elements[i], 'AXDescription');
    if (typeof text === 'string' && text.length) described.push(text.normalize('NFC'));
  }
  return described;
}
function attachmentsLanded(before, beforeCount, elements, paths) {
  var added = elements.length - beforeCount;
  if (added < paths.length || added > 8 * paths.length + 16) return false;
  var described = describedElements(elements);
  for (var i = 0; i < before.length; i++) {
    var kept = described.indexOf(before[i]);
    if (kept < 0) return false;
    described.splice(kept, 1);
  }
  return paths.every(function (path) {
    var name = baseName(path);
    for (var j = 0; j < described.length; j++) {
      if (described[j] === name || described[j].indexOf(name + ', ') === 0) {
        described.splice(j, 1);
        return true;
      }
    }
    return false;
  });
}
function address(value) {
  var text = String(value).trim(), match = text.match(/<([^<>]+)>$/);
  return (match ? match[1] : text).toLowerCase();
}
function writeItems(clipboard, items) {
  var array = $.NSMutableArray.alloc.init;
  items.forEach(function (item) { array.addObject(item); });
  return clipboard.writeObjects(array);
}
function snapshotClipboard(clipboard, token) {
  var limit = ${MAX_NATIVE_CLIPBOARD_SNAPSHOT_BYTES};
  function bytes(value) { return Number($(JSON.stringify(value)).lengthOfBytesUsingEncoding($.NSUTF8StringEncoding)); }
  var originalCount = Number(clipboard.changeCount);
  var recovery = {kind: 'clipboard-recovery', items: [], originalCount: originalCount, token: token};
  var size = bytes(recovery), items = clipboard.pasteboardItems;
  for (var i = 0; i < Number(items.count); i++) {
    var item = items.objectAtIndex(i), types = item.types, recoveryTypes = [];
    var saved = $.NSPasteboardItem.alloc.init;
    size += 2 + (i ? 1 : 0); // Item brackets and comma, inside the existing [].
    if (size > limit) fail('clipboard');
    for (var j = 0; j < Number(types.count); j++) {
      var type = types.objectAtIndex(j), data = item.dataForType(type);
      // Preserve every flavor, including binary data; never silently drop a
      // lazy/unrepresentable flavor. Account for base64 before allocating it.
      if (!data) fail('clipboard');
      var entry = {type: ObjC.unwrap(type), data: ''};
      size += bytes(entry) + 4 * Math.ceil(Number(data.length) / 3) + (j ? 1 : 0);
      if (size > limit) fail('clipboard');
      if (!saved.setDataForType(data, type)) fail('clipboard');
      entry.data = ObjC.unwrap(data.base64EncodedStringWithOptions(0));
      recoveryTypes.push(entry);
    }
    recovery.items.push(recoveryTypes);
  }
  if (Number(clipboard.changeCount) !== originalCount || bytes(recovery) > limit) fail('clipboard');
  return recovery;
}
function main(input) {
  stage('preflight');
  preflight();
  if (input.operation === 'preflight') return;
  var mail = Application('com.apple.mail');
  var events = Application('com.apple.systemevents');
  var process = events.processes.byName('Mail');
  function checkMessage() {
    var messages = mail.outgoingMessages().filter(function (m) {
      return m.id() === input.messageId;
    });
    if (messages.length !== 1 || messages[0].subject() !== input.markerSubject ||
        address(messages[0].sender()) !== address(input.expectedSender)) fail('identity');
  }
  stage('identity');
  checkMessage();
  var target = findMarkedComposer(process, input, checkMessage);
  var window = target.window, subject = target.subject, body = target.body;
  stage('focus');
  process.frontmost = true;
  window.attributes.byName('AXMain').value = true;
  for (var ready = 0; ready < 20; ready++) {
    if (process.frontmost() && attr(window, 'AXMain') === true) break;
    delay(0.1);
  }
  // Mail reports AXFocused=false on the editor even when it owns focus.
  // Click the exact AX element, then inspect the application's focused element.
  // AXPress on Mail's WebArea is a no-op on some macOS versions. Click inside
  // the verified editor's live bounds, then verify actual keyboard focus.
  // Empty composers can place a floating Siri writing control at the body's
  // top-left corner. Focus at the center; Cmd+Up below sets insertion to start.
  var position = attr(body, 'AXPosition'), size = attr(body, 'AXSize');
  if (!position || !size || size[0] < 20 || size[1] < 20 ||
      !process.frontmost() || attr(window, 'AXMain') !== true) fail('focus');
  var point = {x: position[0] + size[0] / 2, y: position[1] + size[1] / 2};
  var down = $.CGEventCreateMouseEvent(null, 1, point, 0);
  var up = $.CGEventCreateMouseEvent(null, 2, point, 0);
  $.CGEventPost(0, down);
  $.CGEventPost(0, up);
  function checkFocus() {
    checkMessage();
    // AX updates are asynchronous. Retry the read-only coherent snapshot, not
    // clicks, key events, clipboard writes, or insertion.
    for (var focusAttempt = 0; focusAttempt < 3; focusAttempt++) {
      var focused = attr(process, 'AXFocusedUIElement');
      var focusedWindow = focused ? attr(focused, 'AXWindow') : null;
      focusFailure = !process.frontmost() ? 'foreground'
        : attr(window, 'AXMain') !== true ? 'main-window'
        : !focused ? 'missing-element'
        : attr(focused, 'AXRole') !== 'AXWebArea' ? 'role'
        : attr(focused, 'AXDescription') !== 'message body' ? 'description'
        : !focusedWindow || attr(focusedWindow, 'AXTitle') !== input.markerSubject ? 'focused-window'
        : JSON.stringify(attr(focused, 'AXPosition')) !== JSON.stringify(attr(body, 'AXPosition')) ? 'position'
        : JSON.stringify(attr(focused, 'AXSize')) !== JSON.stringify(attr(body, 'AXSize')) ? 'size'
        : window.name() !== input.markerSubject ? 'window-title'
        : attr(subject, 'AXValue') !== input.markerSubject ? 'subject' : null;
      if (!focusFailure) return;
      if (focusAttempt < 2) delay(0.1);
    }
    console.log('NATIVE_FOCUS:' + focusFailure);
    fail('focus');
  }
  checkFocus();
  if (input.operation === 'attach') { attachFiles(); return; }
  if (!normalized(input.body)) return;
  stage('body-snapshot');
  var before = readBody(body, ${NATIVE_BODY_NODE_BUDGET}, null);
  stage('clipboard-snapshot');
  var clipboard = $.NSPasteboard.generalPasteboard;
  var recovery = snapshotClipboard(clipboard, input.recoveryToken);
  var originalCount = recovery.originalCount;
  emit(recovery);
  var ownedCount = null;
  {
    stage('clipboard-write');
    var authored = $.NSPasteboardItem.alloc.init;
    if (!authored.setStringForType(input.html, $.NSPasteboardTypeHTML) ||
        !authored.setStringForType(input.body, $.NSPasteboardTypeString) ||
        !authored.setStringForType('', 'org.nspasteboard.TransientType') ||
        !authored.setStringForType('', 'org.nspasteboard.AutoGeneratedType') ||
        !authored.setStringForType(input.recoveryToken, 'org.apple-mail-mcp.native-composition')) fail('clipboard');
    if (Number(clipboard.changeCount) !== originalCount) fail('clipboard');
    clipboard.clearContents;
    ownedCount = Number(clipboard.changeCount);
    emit({kind: 'clipboard-cleared', count: ownedCount});
    var wrote = writeItems(clipboard, [authored]);
    ownedCount = Number(clipboard.changeCount);
    emit({kind: 'clipboard-owned', count: ownedCount});
    if (!wrote) fail('clipboard');
    if (ObjC.unwrap(clipboard.stringForType($.NSPasteboardTypeHTML)) !== input.html ||
        ObjC.unwrap(clipboard.stringForType($.NSPasteboardTypeString)) !== input.body) fail('clipboard');
    stage('pre-cmd-up');
    checkFocus();
    events.keyCode(126, {using: ['command down']});
    stage('post-cmd-up');
    checkFocus();
    if (Number(clipboard.changeCount) !== ownedCount) fail('clipboard');
    stage('paste');
    events.keyCode(9, {using: ['command down']});
    // UI dispatch may finish before AX updates. Wait once, never paste twice.
    delay(0.3);
    stage('readback');
    checkFocus();
    if (Number(clipboard.changeCount) !== ownedCount) fail('clipboard');
    if (!verifyReadback(body, before, input.body)) fail('readback');
  }
  // Declared after the prose path; a function declaration is hoisted.
  function attachFiles() {
    stage('attachment-snapshot');
    var present = body.entireContents();
    var existing = present.length, known = describedElements(present);
    var pasteboard = $.NSPasteboard.generalPasteboard;
    var saved = snapshotClipboard(pasteboard, input.recoveryToken);
    emit(saved);
    stage('attachment-write');
    var files = $.NSMutableArray.alloc.init;
    input.paths.forEach(function (path) { files.addObject($.NSURL.fileURLWithPath(path)); });
    // An item of its own carries the ownership token and the transient markers,
    // so recovery and clipboard utilities treat this write like the prose one.
    var owner = $.NSPasteboardItem.alloc.init;
    if (!owner.setStringForType('', 'org.nspasteboard.TransientType') ||
        !owner.setStringForType('', 'org.nspasteboard.AutoGeneratedType') ||
        !owner.setStringForType(input.recoveryToken, 'org.apple-mail-mcp.native-composition')) fail('clipboard');
    files.addObject(owner);
    if (Number(pasteboard.changeCount) !== saved.originalCount) fail('clipboard');
    pasteboard.clearContents;
    var held = Number(pasteboard.changeCount);
    emit({kind: 'clipboard-cleared', count: held});
    var written = pasteboard.writeObjects(files);
    held = Number(pasteboard.changeCount);
    emit({kind: 'clipboard-owned', count: held});
    if (!written || Number(pasteboard.pasteboardItems.count) !== input.paths.length + 1) fail('clipboard');
    stage('attachment-cmd-up');
    checkFocus();
    events.keyCode(126, {using: ['command down']});
    checkFocus();
    if (Number(pasteboard.changeCount) !== held) fail('clipboard');
    stage('attachment-paste');
    events.keyCode(9, {using: ['command down']});
    stage('attachment-readback');
    // Mail reads the files after the paste returns. Wait for them, never paste twice.
    var landed = false;
    for (var wait = 0; wait < 20 && !landed; wait++) {
      delay(0.25);
      landed = attachmentsLanded(known, existing, body.entireContents(), input.paths);
    }
    checkFocus();
    if (Number(pasteboard.changeCount) !== held) fail('clipboard');
    if (!landed) fail('attachment');
  }
  // The parent owns restoration, including after a timeout. A child cannot
  // safely recover from being killed halfway through its own restoration.
}
try {
  var data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  var text = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
  main(JSON.parse(text));
  JSON.stringify({success: true});
} catch (error) {
  var allowed = ['accessibility', 'automation', 'automation-unavailable', 'identity', 'target', 'focus', 'clipboard', 'restore', 'readback', 'paste-unavailable', 'attachment'];
  JSON.stringify({success: false, code: allowed.indexOf(error.message) >= 0 ? error.message : 'bridge',
    stage: currentStage, focus: focusFailure || undefined, target: targetFailure || undefined,
    runtime: typeof error.errorNumber === 'number' ? error.errorNumber : undefined});
}
`;

const ERRORS: Record<string, string> = {
  accessibility:
    "Native Mail composition requires existing Accessibility permission for this runtime; no permission was requested.",
  automation:
    "Native Mail composition requires existing Automation permission for Mail and System Events; no permission was requested.",
  "automation-unavailable":
    "Native Mail composition could not contact Mail or start System Events; this does not establish a permission denial. Nothing was sent.",
  identity: "Native Mail composition refused an unexpected message, subject, or sender.",
  target:
    "Native Mail composition could not identify exactly one marked composer and message body.",
  focus: "Native Mail composition lost the verified composer or body focus; nothing was sent.",
  clipboard:
    "Native Mail composition stopped because the clipboard could not be preserved or changed unexpectedly.",
  restore: "Native Mail composition could not restore the previous clipboard; nothing was sent.",
  "paste-unavailable":
    "Mail's Paste command is unavailable for the verified editor; nothing was sent.",
  readback: "Native Mail composition could not verify the inserted prose; nothing was sent.",
  attachment:
    "Native Mail composition could not verify the attachments in the editor; nothing was sent. Inspect the marked draft before retrying.",
  bridge:
    "Native Mail composition failed; nothing was sent. Inspect the marked draft and clipboard before retrying.",
};

const NATIVE_STAGES = [
  "startup",
  "preflight",
  "identity",
  "target-window",
  "target-body",
  "focus",
  "body-snapshot",
  "clipboard-snapshot",
  "clipboard-write",
  "pre-cmd-up",
  "post-cmd-up",
  "paste",
  "readback",
  "clipboard-restore",
  "attachment-snapshot",
  "attachment-write",
  "attachment-cmd-up",
  "attachment-paste",
  "attachment-readback",
];

/**
 * One stderr line per run saying where the time went: fixed stage names and
 * millisecond offsets only, never prose, subjects or addresses. A timeout is
 * otherwise reported by its last stage alone, which says where the budget ran
 * out but not which stage spent it.
 */
function logStageTimeline(stderr: string, outcome: string, elapsedMs: number): void {
  const timeline = [...stderr.matchAll(/NATIVE_STAGE:([a-z-]+)@(\d{1,7})(?!\d)/g)]
    .filter((match) => NATIVE_STAGES.includes(match[1]))
    .map((match) => `${match[1]}@${match[2]}`)
    .join(" ");
  if (timeline) console.error(`[nativeEditor] ${outcome} in ${elapsedMs}ms: ${timeline}`);
}

function runNativeEditor(
  payload: Record<string, unknown>,
  timeoutMs = NATIVE_EDITOR_TIMEOUT_MS
): NativeEditorResult {
  try {
    const started = Date.now();
    const result = spawnSync(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", NATIVE_EDITOR_SCRIPT],
      {
        input: JSON.stringify(payload),
        encoding: "utf8",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_NATIVE_EDITOR_OUTPUT_BYTES,
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    const timedOut = !!result.error && "code" in result.error && result.error.code === "ETIMEDOUT";
    if (payload.operation === "insert" || payload.operation === "attach") {
      logStageTimeline(
        result.stderr ?? "",
        timedOut ? "timed out" : result.error || result.status !== 0 ? "failed" : "finished",
        Date.now() - started
      );
    }
    if (!recoverNativeClipboard(result.stdout ?? "", payload.recoveryToken)) {
      return { success: false, error: ERRORS.restore };
    }
    if (result.error || result.status !== 0) {
      const stages = [...(result.stderr ?? "").matchAll(/NATIVE_STAGE:([a-z-]+)/g)];
      const stage = stages.at(-1)?.[1];
      return {
        success: false,
        error: ERRORS.bridge + diagnostic(stage, timedOut ? "timeout" : undefined),
      };
    }
    const response = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
    return response.success === true
      ? { success: true }
      : {
          success: false,
          error:
            (ERRORS[response.code] ?? ERRORS.bridge) +
            diagnostic(response.stage, response.runtime, response.focus, response.target),
        };
  } catch {
    return { success: false, error: ERRORS.bridge };
  }
}

function diagnostic(stage: unknown, runtime: unknown, focus?: unknown, target?: unknown): string {
  if (typeof stage !== "string" || !NATIVE_STAGES.includes(stage)) return "";
  const detail =
    runtime === "timeout" || (typeof runtime === "number" && Number.isInteger(runtime))
      ? `; runtime=${runtime}`
      : "";
  const focusDetail =
    typeof focus === "string" &&
    [
      "foreground",
      "main-window",
      "missing-element",
      "role",
      "description",
      "focused-window",
      "position",
      "size",
      "window-title",
      "subject",
    ].includes(focus)
      ? `; focus=${focus}`
      : "";
  const targetDetail =
    typeof target === "string" &&
    [
      "window-missing",
      "window-ambiguous",
      "subject-missing",
      "subject-ambiguous",
      "body-missing",
      "body-ambiguous",
    ].includes(target)
      ? `; target=${target}`
      : "";
  return ` [stage=${stage}${detail}${focusDetail}${targetDetail}]`;
}

export function nativeEditorPreflight(): NativeEditorResult {
  return runNativeEditor({ operation: "preflight" });
}

export function insertNativeAuthoredBody(input: NativeAuthoredBody): NativeEditorResult {
  if (
    !Number.isSafeInteger(input.messageId) ||
    input.messageId < 0 ||
    typeof input.markerSubject !== "string" ||
    !input.markerSubject ||
    typeof input.expectedSender !== "string" ||
    !input.expectedSender ||
    typeof input.body !== "string"
  ) {
    return { success: false, error: ERRORS.identity };
  }
  const body = input.body.normalize("NFC").replace(/\r\n?/g, "\n");
  return runNativeEditor(
    {
      ...input,
      body,
      recoveryToken: randomUUID(),
      operation: "insert",
      html: renderNativeAuthoredBody(body),
    },
    nativeEditorTimeoutMs(body.split("\n").length)
  );
}

/**
 * Attach files by pasting them at the top of the verified editor. This runs
 * before the prose goes in above them and replaces the scripting
 * `make new attachment`, which discards what the editor holds.
 */
export function attachNativeFiles(input: NativeAttachments): NativeEditorResult {
  if (
    !Number.isSafeInteger(input.messageId) ||
    input.messageId < 0 ||
    typeof input.markerSubject !== "string" ||
    !input.markerSubject ||
    typeof input.expectedSender !== "string" ||
    !input.expectedSender ||
    !Array.isArray(input.paths) ||
    input.paths.length === 0 ||
    input.paths.some(
      (path) =>
        typeof path !== "string" ||
        !path.startsWith("/") ||
        path.endsWith("/") ||
        path.includes("\0") ||
        /[\n\r]/.test(path)
    )
  ) {
    return { success: false, error: ERRORS.identity };
  }
  return runNativeEditor(
    {
      messageId: input.messageId,
      markerSubject: input.markerSubject,
      expectedSender: input.expectedSender,
      paths: input.paths,
      recoveryToken: randomUUID(),
      operation: "attach",
    },
    nativeAttachTimeoutMs(input.paths.length)
  );
}
