"use client";

/**
 * Pemakaian penyimpanan browser (localStorage) perangkat ini, dikelompokkan per
 * jenis data — untuk Pengaturan → Status perangkat, supaya petugas/IT bisa
 * melihat apa yang memenuhi penyimpanan tanpa membuka DevTools.
 */

/**
 * Batas localStorage per situs, dihitung seperti di bawah (2 byte per karakter,
 * UTF-16). Chromium (kiosk Lubuntu, aplikasi desktop Electron, Chrome Android)
 * membolehkan 10 MiB; Firefox & Safari ±5 MiB. Dulu 5 MiB dipakai untuk semua
 * → kiosk Chromium sudah "Hampir penuh" di 3,5 MB padahal baru ±35%.
 */
export const LOCAL_STORAGE_LIMIT_BYTES = 10 * 1024 * 1024;
export const LOCAL_STORAGE_LIMIT_BYTES_OTHER = 5 * 1024 * 1024;

export function localStorageLimitBytes(
  ua: string = typeof navigator !== "undefined" ? navigator.userAgent : "",
): number {
  // Chromium & turunannya (Chrome, Edge, Electron) menyebut "Chrome/" di UA;
  // Safari & Firefox tidak.
  return /Chrome\/|Chromium\/|Electron\//.test(ua)
    ? LOCAL_STORAGE_LIMIT_BYTES
    : LOCAL_STORAGE_LIMIT_BYTES_OTHER;
}

export type UsageGroupKey = "outbox" | "scans" | "schedule" | "other";

export interface UsageGroup {
  key: UsageGroupKey;
  label: string;
  bytes: number;
}

export interface LocalStorageUsage {
  totalBytes: number;
  /** Urutan tetap (bukan diurutkan ukuran) supaya warna & posisi stabil. */
  groups: UsageGroup[];
  /** Batas yang dipakai (tergantung browser, lihat localStorageLimitBytes). */
  limitBytes: number;
  /** Perkiraan tingkat penuh terhadap limitBytes. */
  level: "ok" | "high" | "full";
}

const GROUP_LABEL: Record<UsageGroupKey, string> = {
  outbox: "Antrean kirim ke server",
  scans: "Riwayat scan",
  schedule: "Jadwal & manifest",
  other: "Lainnya",
};

function groupOf(key: string): UsageGroupKey {
  if (key === "afvs.api.outbox" || key === "afvs.api.outboxMeta" || key.startsWith("afvs.sikeren.")) {
    return "outbox";
  }
  if (key === "afvs.scanEvents" || key === "afvs.scanEventsArchive") return "scans";
  if (key === "afvs.flights" || key === "afvs.manifests" || key === "afvs.flightAuditEvents") {
    return "schedule";
  }
  return "other";
}

export function getLocalStorageUsage(
  storage: Storage = window.localStorage,
  limitBytes: number = localStorageLimitBytes(),
): LocalStorageUsage {
  const bytes: Record<UsageGroupKey, number> = { outbox: 0, scans: 0, schedule: 0, other: 0 };
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key === null) continue;
    const value = storage.getItem(key) ?? "";
    bytes[groupOf(key)] += (key.length + value.length) * 2;
  }
  const totalBytes = bytes.outbox + bytes.scans + bytes.schedule + bytes.other;
  const ratio = totalBytes / limitBytes;
  return {
    totalBytes,
    limitBytes,
    groups: (Object.keys(GROUP_LABEL) as UsageGroupKey[]).map((key) => ({
      key,
      label: GROUP_LABEL[key],
      bytes: bytes[key],
    })),
    level: ratio >= 0.9 ? "full" : ratio >= 0.7 ? "high" : "ok",
  };
}

/** 1536 → "1,5 KB"; 3_400_000 → "3,2 MB". */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${kb.toLocaleString("id-ID", { maximumFractionDigits: kb < 10 ? 1 : 0 })} KB`;
  return `${(kb / 1024).toLocaleString("id-ID", { maximumFractionDigits: 1 })} MB`;
}
