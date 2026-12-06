import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Flight } from "../types";

let flights: Flight[] = [];
vi.mock("../storage", () => ({
  getFlights: () => flights,
  getScanEvents: () => [],
  addScanEvent: vi.fn(),
  updateScanEvent: vi.fn(),
  upsertManifestPax: vi.fn(),
}));

const pushes = vi.hoisted(() => ({ enqueueScanPush: vi.fn(), enqueueValidScan: vi.fn() }));
vi.mock("../sikerenOutbox", () => ({
  enqueueValidScan: pushes.enqueueValidScan,
  flushOutbox: vi.fn(() => Promise.resolve()),
}));
vi.mock("../api/outbox", () => ({
  enqueueScanPush: pushes.enqueueScanPush,
  attachFaceToQueued: vi.fn(),
  flushApiOutbox: vi.fn(() => Promise.resolve()),
  resolveStation: () => "SCP2",
}));

const api = vi.hoisted(() => ({ check: vi.fn(), authed: { value: true } }));
vi.mock("../api/client", () => ({
  apiCheckDuplicateScan: (...a: unknown[]) => api.check(...a),
  isAuthed: () => api.authed.value,
}));

import { checkRemoteDuplicate, processScan } from "../scanService";

const BP = "GA123|AB12CD|990001|12A";

function flightToday(p: Partial<Flight> = {}): Flight {
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const dep = new Date(now.getTime() + 60 * 60_000);
  return {
    id: "f1",
    flightNumber: "GA123",
    airlineCode: "GA",
    originAirport: "BPN",
    destinationAirport: "CGK",
    departureDate: date,
    departureTime: `${String(dep.getHours()).padStart(2, "0")}:${String(dep.getMinutes()).padStart(2, "0")}`,
    gateOrCheckpoint: "G1",
    status: "OPEN",
    createdAt: "",
    updatedAt: "",
    ...p,
  };
}

function installWindow(apiSyncEnabled = true) {
  const store = new Map<string, string>([["afvs.settings", JSON.stringify({ apiSyncEnabled })]]);
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  });
}

describe("duplikat lintas perangkat", () => {
  beforeEach(() => {
    flights = [flightToday()];
    api.check.mockReset();
    api.authed.value = true;
    pushes.enqueueScanPush.mockReset();
    installWindow();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sudah divalidasi di kiosk lain → hasil DUPLICATE dengan nama perangkatnya", async () => {
    api.check.mockResolvedValue({
      ok: true,
      data: { duplicate: true, scannedAt: new Date().toISOString(), station: "SCP2", deviceName: "Kiosk 1", operatorName: "Andi" },
    });

    const remoteDuplicate = await checkRemoteDuplicate(BP);
    expect(api.check).toHaveBeenCalledWith(BP, "SCP2");
    expect(remoteDuplicate?.deviceName).toBe("Kiosk 1");

    const { outcome, event } = processScan(BP, "petugas@bandara", { remoteDuplicate });
    expect(outcome.status).toBe("DUPLICATE_SCAN");
    expect(outcome.message).toContain("di Kiosk 1");
    expect(event.resultStatus).toBe("DUPLICATE_SCAN");
    // Duplikat tidak ditagihkan ke Sikeren.
    expect(pushes.enqueueValidScan).not.toHaveBeenCalled();
  });

  it("belum pernah di-scan di perangkat lain → tetap VALID", async () => {
    api.check.mockResolvedValue({ ok: true, data: { duplicate: false } });
    const remoteDuplicate = await checkRemoteDuplicate(BP);
    expect(remoteDuplicate).toBeNull();
    expect(processScan(BP, "p", { remoteDuplicate }).outcome.status).toBe("VALID_FLIGHT");
  });

  it("server tak terjangkau / lambat → null (kiosk memakai hasil lokal)", async () => {
    api.check.mockResolvedValue({ ok: false, error: "timeout" });
    await expect(checkRemoteDuplicate(BP)).resolves.toBeNull();
  });

  it("tidak bertanya ke server bila hasil lokal bukan VALID, belum login, atau sinkron mati", async () => {
    flights = []; // UNKNOWN_FLIGHT
    await checkRemoteDuplicate(BP);
    flights = [flightToday()];
    api.authed.value = false;
    await checkRemoteDuplicate(BP);
    api.authed.value = true;
    installWindow(false);
    await checkRemoteDuplicate(BP);
    expect(api.check).not.toHaveBeenCalled();
  });
});
