import { describe, it, expect } from "vitest";
import { formatBytes, getLocalStorageUsage, LOCAL_STORAGE_LIMIT_BYTES } from "../storageUsage";

function fakeStorage(entries: Record<string, string>): Storage {
  const keys = Object.keys(entries);
  return {
    get length() {
      return keys.length;
    },
    key: (i: number) => keys[i] ?? null,
    getItem: (k: string) => entries[k] ?? null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
  } as Storage;
}

describe("pemakaian penyimpanan perangkat", () => {
  it("dikelompokkan per jenis data, 2 byte per karakter", () => {
    const u = getLocalStorageUsage(
      fakeStorage({
        "afvs.api.outbox": "x".repeat(100),
        "afvs.scanEvents": "y".repeat(50),
        "afvs.scanEventsArchive": "y".repeat(50),
        "afvs.manifests": "z".repeat(10),
        "afvs.settings": "s",
      }),
    );
    const by = Object.fromEntries(u.groups.map((g) => [g.key, g.bytes]));
    expect(by.outbox).toBe(("afvs.api.outbox".length + 100) * 2);
    expect(by.scans).toBe(("afvs.scanEvents".length + 50 + "afvs.scanEventsArchive".length + 50) * 2);
    expect(by.schedule).toBe(("afvs.manifests".length + 10) * 2);
    expect(by.other).toBe(("afvs.settings".length + 1) * 2);
    expect(u.totalBytes).toBe(by.outbox + by.scans + by.schedule + by.other);
    expect(u.level).toBe("ok");
  });

  it("tingkat penuh: ≥70% hampir penuh, ≥90% penuh", () => {
    const chars = (ratio: number) => "x".repeat(Math.floor((LOCAL_STORAGE_LIMIT_BYTES * ratio) / 2));
    expect(getLocalStorageUsage(fakeStorage({ a: chars(0.75) })).level).toBe("high");
    expect(getLocalStorageUsage(fakeStorage({ a: chars(0.95) })).level).toBe("full");
  });

  it("format ukuran", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1,5 KB");
    expect(formatBytes(3.2 * 1024 * 1024)).toBe("3,2 MB");
  });
});
