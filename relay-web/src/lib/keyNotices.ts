import { serverScopedKey } from "./server";

/** Key-change notices closed on this device. Local only: nobody else learns that a notice was seen. */
const KEY = "relay.keyNoticesSeen";

/** One id per enrollment, so the next key change shows its own notice. */
export function keyNoticeId(keyHash: string, enrolledAt: number): string {
  return `${keyHash}:${enrolledAt}`;
}

function read(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(serverScopedKey(KEY)) ?? "[]");
    return Array.isArray(saved) ? saved.filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
}

export function keyNoticeSeen(id: string): boolean {
  return read().includes(id);
}

export function markKeyNoticeSeen(id: string): void {
  const seen = read();
  if (seen.includes(id)) return;
  try {
    localStorage.setItem(serverScopedKey(KEY), JSON.stringify([...seen, id]));
  } catch {
    // Storage unavailable: the notice comes back next time.
  }
}
