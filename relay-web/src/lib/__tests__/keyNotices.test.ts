import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keyNoticeId, keyNoticeSeen, markKeyNoticeSeen } from "../keyNotices";
import { saveServerConfig } from "../server";

let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  saveServerConfig({ url: "https://one.example", admins: ["AAAA"] });
});
afterEach(() => vi.unstubAllGlobals());

it("hides only the notice that was closed", () => {
  const first = keyNoticeId("aa", 1);
  expect(keyNoticeSeen(first)).toBe(false);
  markKeyNoticeSeen(first);
  expect(keyNoticeSeen(first)).toBe(true);
  // Re-enrolled again, and another member: each shows its own notice.
  expect(keyNoticeSeen(keyNoticeId("aa", 2))).toBe(false);
  expect(keyNoticeSeen(keyNoticeId("bb", 1))).toBe(false);
});

it("shows the notice when the saved value is broken", () => {
  markKeyNoticeSeen("aa:1");
  expect(keyNoticeSeen("aa:1")).toBe(true);
  for (const k of store.keys()) if (k.startsWith("relay.keyNoticesSeen")) store.set(k, "{oops");
  expect(keyNoticeSeen("aa:1")).toBe(false);
});

it("keeps each server's closed notices apart", () => {
  markKeyNoticeSeen("aa:1");
  saveServerConfig({ url: "https://two.example", admins: ["AAAA"] });
  expect(keyNoticeSeen("aa:1")).toBe(false);
});
