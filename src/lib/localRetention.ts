"use client";

/**
 * Pembersihan harian salinan lokal yang sudah aman di server.
 *
 * Perangkat (kiosk/HP) menyimpan setiap scan + foto wajahnya di browser. Setelah
 * server menerimanya (ScanEvent.syncedAt), salinan lokal hanya berguna untuk
 * tampilan riwayat — laci riwayat kiosk cuma menampilkan HARI INI, riwayat lama
 * ada di Monitor Scan (server). Tanpa pembersihan, kiosk yang berjalan berbulan-
 * bulan terus menumpuk data (dulu sampai penyimpanan penuh & scan gagal).
 *
 * Yang dibuang: scan bertanda terkirim (atau scan uji) > RETENTION_DAYS hari,
 * plus foto wajahnya; flight yang berangkat > RETENTION_DAYS hari lalu beserta
 * manifest penumpangnya; catatan audit flight > 30 hari (maks. 1000).
 * Yang TIDAK PERNAH dibuang: scan yang masih di antrean kirim, scan tanpa
 * tanda terkirim (mis. dibuat saat sinkron server mati), dan flight yang
 * dibuat manual (hanya ada di perangkat).
 */

import { flushApiOutbox, getApiOutboxEventIds, retryFailedOncePerDay } from "./api/outbox";
import { requestDeviceStatusReport } from "./api/deviceStatusReport";
import { pruneAudit } from "./audit";
import { facePhotoStore } from "./facePhotoStore";
import {
  archiveOldScanEvents,
  dateDaysAgo,
  getLocalScanEventIds,
  pruneFlightsBefore,
  removeSyncedScanEventsBefore,
} from "./storage";

export const RETENTION_DAYS = 7;
const LAST_RUN_KEY = "afvs.lastRetentionAt";

function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export interface RetentionResult {
  ran: boolean;
  scans: number;
  photos: number;
  /** Flight (beserta manifest penumpangnya) yang berangkat > RETENTION_DAYS lalu. */
  flights: number;
  manifests: number;
  audit: number;
}

const NOTHING: RetentionResult = { ran: false, scans: 0, photos: 0, flights: 0, manifests: 0, audit: 0 };

let inFlight: Promise<RetentionResult> | null = null;

/**
 * Jalankan pembersihan (maks. 1x/hari kecuali `force`). Aman dipanggil dari
 * mana saja & kapan saja: pemanggilan yang datang saat pembersihan masih
 * berjalan menunggu hasil yang sama (tidak jalan dua kali bersamaan).
 * Kegagalan apa pun ditelan — ini hanya housekeeping.
 */
export function pruneSyncedLocalData(opts?: {
  force?: boolean;
  days?: number;
  now?: number;
}): Promise<RetentionResult> {
  if (inFlight) return inFlight;
  inFlight = runPrune(opts).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Jeda cek penjadwal; pembersihannya sendiri tetap maks. 1x per tanggal. */
export const HOUSEKEEPING_CHECK_MS = 60 * 60_000;

/**
 * Pembersihan harian untuk perangkat yang MENYALA TERUS (kiosk berhari-hari
 * tanpa dimuat ulang): dulu arsip harian & pembersihan hanya jalan saat
 * halaman dibuka, sehingga kiosk yang tak pernah di-reload tidak pernah
 * dibersihkan. Cek tiap jam; yang benar-benar jalan hanya sekali per tanggal
 * (penanda afvs.lastArchiveAt & afvs.lastRetentionAt), mis. jam pertama
 * setelah tengah malam.
 */
export function startDailyHousekeeping(): () => void {
  if (typeof window === "undefined") return () => {};
  const run = () => {
    try {
      archiveOldScanEvents(1);
    } catch (e) {
      console.warn("[retensi] arsip harian gagal", e);
    }
    void pruneSyncedLocalData();
    // Data "ditolak server" dicoba ulang sekali per tanggal (lihat outbox).
    try {
      if (retryFailedOncePerDay() > 0) void flushApiOutbox({ maxItems: 100 }).catch(() => {});
    } catch (e) {
      console.warn("[retensi] kirim ulang data gagal", e);
    }
  };
  // Jeda awal singkat: biarkan halaman selesai dimuat dulu.
  const first = window.setTimeout(run, 5_000);
  const interval = window.setInterval(run, HOUSEKEEPING_CHECK_MS);
  return () => {
    window.clearTimeout(first);
    window.clearInterval(interval);
  };
}

async function runPrune(opts?: {
  force?: boolean;
  days?: number;
  now?: number;
}): Promise<RetentionResult> {
  if (typeof window === "undefined") return NOTHING;
  const today = todayKey();
  try {
    if (!opts?.force && window.localStorage.getItem(LAST_RUN_KEY) === today) return NOTHING;
  } catch {
    return NOTHING;
  }

  const days = opts?.days ?? RETENTION_DAYS;
  const cutoff = (opts?.now ?? Date.now()) - days * 86_400_000;
  const r: RetentionResult = { ...NOTHING, ran: true };

  // Tiap bagian berdiri sendiri: gagal di satu bagian tak menahan yang lain.
  try {
    // Flight yang berangkat > `days` hari lalu + manifest penumpangnya. Kiosk
    // hanya memvalidasi flight hari ini; jadwal & manifest ada di server.
    const f = pruneFlightsBefore(dateDaysAgo(days));
    r.flights = f.flights;
    r.manifests = f.manifests;
  } catch (e) {
    console.warn("[retensi] pembersihan flight gagal", e);
  }
  try {
    r.audit = pruneAudit(opts?.now);
  } catch (e) {
    console.warn("[retensi] pembersihan audit gagal", e);
  }

  try {
    const queued = getApiOutboxEventIds();
    const removed = removeSyncedScanEventsBefore(cutoff, queued);
    r.scans = removed.length;

    // Foto: milik scan yang barusan dibuang, ATAU yatim (scannya sudah tidak
    // ada di perangkat — mis. arsip dibuang saat penyimpanan penuh) selama
    // tidak sedang menunggu dikirim bersama scannya.
    const local = getLocalScanEventIds();
    const removedIds = new Set(removed.map((e) => e.faceCaptureId ?? e.id));
    for (const id of await facePhotoStore.keys()) {
      if (queued.has(id)) continue;
      if (removedIds.has(id) || !local.has(id)) {
        try {
          await facePhotoStore.delete(id);
          r.photos += 1;
        } catch {
          /* lanjut ke foto berikutnya */
        }
      }
    }
    window.localStorage.setItem(LAST_RUN_KEY, today);
  } catch (e) {
    console.warn("[retensi] pembersihan data lokal gagal", e);
  }
  // Admin memantau penyimpanan tiap perangkat → laporkan kondisi terbaru.
  if (r.scans + r.photos + r.flights + r.manifests + r.audit > 0) requestDeviceStatusReport();
  return r;
}
