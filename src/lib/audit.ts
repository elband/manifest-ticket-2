"use client";

import { AuditAction, FlightAuditEvent, FlightStatus, SessionUser } from "./types";
import { uid } from "./utils";

const KEY = "afvs.flightAuditEvents";

function isBrowser() {
  return typeof window !== "undefined";
}

export function getAuditEvents(): FlightAuditEvent[] {
  if (!isBrowser()) return [];
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return [];
    return JSON.parse(raw) as FlightAuditEvent[];
  } catch {
    return [];
  }
}

/** Batas catatan audit di perangkat — dulu tanpa batas & ikut memenuhi kuota. */
export const AUDIT_MAX = 1000;
export const AUDIT_KEEP_DAYS = 30;

function saveAll(list: FlightAuditEvent[]) {
  if (!isBrowser()) return;
  const capped = list.length > AUDIT_MAX ? list.slice(0, AUDIT_MAX) : list;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(capped));
  } catch {
    // Penyimpanan penuh: audit hanya catatan informasi — simpan yang terbaru
    // saja, dan jangan pernah menggagalkan halaman/aksi pemanggil.
    try {
      window.localStorage.setItem(KEY, JSON.stringify(capped.slice(0, 50)));
    } catch {
      /* abaikan */
    }
  }
}

/** Buang catatan audit > AUDIT_KEEP_DAYS hari / di luar AUDIT_MAX. */
export function pruneAudit(now = Date.now()): number {
  const list = getAuditEvents();
  const cutoff = now - AUDIT_KEEP_DAYS * 86_400_000;
  const keep = list
    .filter((a) => {
      const t = Date.parse(a.at);
      return !Number.isFinite(t) || t >= cutoff;
    })
    .slice(0, AUDIT_MAX);
  if (keep.length < list.length) saveAll(keep);
  return list.length - keep.length;
}

export function recordAudit(input: {
  flightId: string;
  flightNumber: string;
  action: AuditAction;
  fromStatus: FlightStatus | null;
  toStatus: FlightStatus | null;
  session: SessionUser | null;
  note?: string;
}) {
  const ev: FlightAuditEvent = {
    id: uid("aud"),
    flightId: input.flightId,
    flightNumber: input.flightNumber,
    action: input.action,
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    userId: input.session?.id ?? "—",
    userName: input.session?.name ?? input.session?.email ?? "—",
    at: new Date().toISOString(),
    note: input.note,
  };
  const list = getAuditEvents();
  list.unshift(ev);
  saveAll(list);
  return ev;
}

export function getAuditForFlight(flightId: string): FlightAuditEvent[] {
  return getAuditEvents().filter((a) => a.flightId === flightId);
}
