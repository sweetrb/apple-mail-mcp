/**
 * #400: Mail keeps enable/disable/delete of a rule only in memory and writes
 * its rules to disk when a rule's name changes, so every such change must be
 * followed by a rename-and-restore flush inside the same script.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ scripts: [] as string[] }));

vi.mock("@/utils/applescript.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/applescript.js")>();
  return {
    ...actual,
    executeAppleScript: (script: string) => {
      h.scripts.push(script);
      return { success: true, output: "ok" };
    },
  };
});

import { AppleMailManager, ruleFlushFragment } from "@/services/appleMailManager.js";

afterEach(() => {
  h.scripts.length = 0;
});

function expectFlushAfter(script: string, change: string): void {
  const changeAt = script.indexOf(change);
  const renameAt = script.indexOf("set name of rule 1 to _flushTmp");
  const restoreAt = script.indexOf("whose name is _flushTmp) to _flushName");
  const okAt = script.lastIndexOf('return "ok"');
  expect(changeAt).toBeGreaterThan(-1);
  expect(renameAt).toBeGreaterThan(changeAt);
  expect(restoreAt).toBeGreaterThan(renameAt);
  expect(okAt).toBeGreaterThan(restoreAt);
}

describe("rule persistence flush (#400)", () => {
  it("setRuleEnabled flushes after enabling and disabling", () => {
    const m = new AppleMailManager();
    expect(m.setRuleEnabled("R", true)).toBe(true);
    expectFlushAfter(h.scripts[0], "set enabled of r to true");
    expect(m.setRuleEnabled("R", false)).toBe(true);
    expectFlushAfter(h.scripts[1], "set enabled of r to false");
  });

  it("deleteRule flushes after the delete", () => {
    new AppleMailManager().deleteRule("R");
    expectFlushAfter(h.scripts[0], 'delete (every rule whose name is "R")');
  });

  it("the flush restores the original name even when the second rename fails", () => {
    const f = ruleFlushFragment();
    expect(f).toContain("on error");
    expect(f.match(/whose name is _flushTmp\) to _flushName/g)?.length).toBe(2);
    expect([...f].every((c) => c.charCodeAt(0) < 128)).toBe(true);
  });
});
