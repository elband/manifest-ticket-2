"use client";

/**
 * Laporan kondisi perangkat ke server (POST /devices/status) supaya admin bisa
 * memantau penyimpanan browser & antrean kirim tiap kiosk dari halaman
 * Perangkat — tanpa harus membuka Pengaturan di kiosk itu.
 *
 * Dikirim dengan TOKEN PERANGKAT (bukan token petugas): yang melapor adalah
 * perangkatnya. Perangkat yang belum diizinkan admin tidak melapor.
 */

import { facePhotoStore } from "../facePhotoStore";
import { getLocalStorageUsage } from "../storageUsage";
import { getApiBase, getDeviceToken } from "./client";
import { describeFailureReason, getApiOutboxFailureReasons, getApiOutboxSummary } from "./outbox";

/** Jeda laporan berkala. */
export const REPORT_INTERVAL_MS = 15 * 60_000;
/** Event untuk minta laporan segera (mis. setelah pembersihan penyimpanan). */
export const REPORT_NOW_EVENT = "afvs:device-status-report";

export interface DeviceStatusPayload {
  storageBytes: number;
  storageLevel: "ok" | "high" | "full";
  outboxPending: number;
  /** Bagian dari outboxPending yang ditolak server & berhenti dicoba. */
  outboxFailed: number;
  /** Ringkasan alasan gagal kirim (terbanyak dulu); kosong bila tak ada. */
  outboxFailReason?: string;
  facePhotoCount: number;
  facePhotoBytes: number;
}

/** Batas kolom Device.outboxFailReason di server. */
const FAIL_REASON_MAX = 600;

export async function collectDeviceStatus(): Promise<DeviceStatusPayload> {
  const usage = getLocalStorageUsage();
  const outbox = getApiOutboxSummary();
  const photos = await facePhotoStore.estimateUsage().catch(() => ({ count: 0, bytes: 0 }));
  const reasons = getApiOutboxFailureReasons(3).map(describeFailureReason).join("; ");
  return {
    storageBytes: Math.round(usage.totalBytes),
    storageLevel: usage.level,
    outboxPending: outbox.pending + outbox.failed,
    outboxFailed: outbox.failed,
    ...(reasons ? { outboxFailReason: reasons.slice(0, FAIL_REASON_MAX) } : {}),
    facePhotoCount: photos.count,
    facePhotoBytes: Math.round(photos.bytes),
  };
}

/** Kirim satu laporan. true bila server menerimanya. */
export async function reportDeviceStatus(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  const token = getDeviceToken();
  if (!token) return false; // belum diizinkan / token habis — device.ts memperbarui
  try {
    const body = await collectDeviceStatus();
    const res = await fetch(`${getApiBase()}/devices/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    return res.ok;
  } catch {
    return false; // offline — dicoba lagi di jadwal berikutnya
  }
}

let started = false;

/** Mulai laporan berkala; mengembalikan fungsi penghenti. */
export function startDeviceStatusReporting(): () => void {
  if (typeof window === "undefined" || started) return () => {};
  started = true;
  let busy = false;
  let lastOkAt = 0;
  const run = (force = false) => {
    if (busy) return;
    // Pemicu "online"/fokus tak perlu melapor bila laporan terakhir masih baru.
    if (!force && Date.now() - lastOkAt < REPORT_INTERVAL_MS - 30_000) return;
    busy = true;
    void reportDeviceStatus()
      .then((ok) => {
        if (ok) lastOkAt = Date.now();
      })
      .finally(() => {
        busy = false;
      });
  };
  const onNow = () => run(true);
  const onOnline = () => run();

  // Jeda awal: biarkan device.ts mengambil/memperbarui token dulu.
  const first = window.setTimeout(() => run(true), 20_000);
  const interval = window.setInterval(() => run(true), REPORT_INTERVAL_MS);
  window.addEventListener(REPORT_NOW_EVENT, onNow);
  window.addEventListener("online", onOnline);

  return () => {
    window.clearTimeout(first);
    window.clearInterval(interval);
    window.removeEventListener(REPORT_NOW_EVENT, onNow);
    window.removeEventListener("online", onOnline);
    started = false;
  };
}

/** Minta laporan dikirim sekarang (dipanggil setelah pembersihan penyimpanan). */
export function requestDeviceStatusReport() {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(REPORT_NOW_EVENT));
}
