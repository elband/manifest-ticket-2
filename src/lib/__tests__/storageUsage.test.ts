import { describe, it, expect } from "vitest";
import {
  formatBytes,
  getLocalStorageUsage,
  LOCAL_STORAGE_LIMIT_BYTES,
  LOCAL_STORAGE_LIMIT_BYTES_OTHER,
  localStorageLimitBytes,
} from "../storageUsage";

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

  it("tingkat penuh: ≥70% hampir penuh, ≥90% penuh (terhadap batas browser)", () => {
    const L = LOCAL_STORAGE_LIMIT_BYTES;
    const chars = (ratio: number) => "x".repeat(Math.floor((L * ratio) / 2));
    expect(getLocalStorageUsage(fakeStorage({ a: chars(0.75) }), L).level).toBe("high");
    expect(getLocalStorageUsage(fakeStorage({ a: chars(0.95) }), L).level).toBe("full");
  });

  it("Chromium (kiosk/desktop/Android) 10 MB; Firefox & Safari 5 MB", () => {
    expect(localStorageLimitBytes("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")).toBe(10 * 1024 * 1024);
    expect(localStorageLimitBytes("Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 Electron/33.0 SIPANDAI-Desktop/0.1.4")).toBe(LOCAL_STORAGE_LIMIT_BYTES);
    expect(localStorageLimitBytes("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0")).toBe(LOCAL_STORAGE_LIMIT_BYTES_OTHER);
    expect(localStorageLimitBytes("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")).toBe(LOCAL_STORAGE_LIMIT_BYTES_OTHER);
  });

  it("kiosk SCP2 dengan 4,1 MB di Chromium → Normal (dulu terhitung Hampir penuh)", () => {
    const chars = "x".repeat(Math.floor((4.1 * 1024 * 1024) / 2));
    expect(getLocalStorageUsage(fakeStorage({ a: chars }), LOCAL_STORAGE_LIMIT_BYTES).level).toBe("ok");
  });

  it("format ukuran", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1,5 KB");
    expect(formatBytes(3.2 * 1024 * 1024)).toBe("3,2 MB");
  });
});
