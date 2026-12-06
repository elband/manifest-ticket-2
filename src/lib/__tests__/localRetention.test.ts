import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ScanEvent } from "../types";

// Foto wajah (IndexedDB) diganti peta di memori.
const photos = new Map<string, string>();
vi.mock("../facePhotoStore", () => ({
  facePhotoStore: {
    keys: async () => [...photos.keys()],
    delete: async (id: string) => void photos.delete(id),
    get: async () => null,
  },
}));

// Push ke backend dikendalikan tes.
const pushMock = vi.fn();
vi.mock("../api/client", () => ({
  apiPushScan: (...args: unknown[]) => pushMock(...args),
  apiDecideIdentity: vi.fn(),
  getToken: () => "tok",
  isAuthed: () => true,
  getApiUser: () => null,
  getDeviceState: () => ({ status: "unregistered" }),
}));

function installWindow() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
  vi.stubGlobal("window", {
    localStorage,
    sessionStorage: localStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  });
  vi.stubGlobal("navigator", { onLine: true });
  localStorage.setItem("afvs.settings", JSON.stringify({ apiSyncEnabled: true }));
  return store;
}

const DAY = 86_400_000;
const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();

function ev(id: string, daysAgo: number, extra: Partial<ScanEvent> = {}): ScanEvent {
  return {
    id,
    rawBarcode: "GA123|AB12CD|990001|12A",
    parsedFlightNumber: "GA123",
    parsedPnr: "AB12CD",
    parsedTicketNumber: "990001",
    parsedSeatNumber: "12A",
    parsedPassengerName: null,
    resultStatus: "VALID_FLIGHT",
    message: "OK",
    flightId: null,
    scannedBy: "petugas@bandara",
    scannedAt: iso(daysAgo),
    faceCaptureId: id,
    ...extra,
  };
}

describe("pembersihan data lokal yang sudah terkirim", () => {
  let store: Map<string, string>;
  beforeEach(() => {
    vi.resetModules();
    photos.clear();
    pushMock.mockReset();
    store = installWindow();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hanya scan terkirim & > 7 hari yang dibuang, beserta fotonya", async () => {
    store.set(
      "afvs.scanEvents",
      JSON.stringify([
        ev("baru-terkirim", 1, { syncedAt: iso(1) }),
        ev("lama-belum-terkirim", 10), // dibuat saat sinkron mati → JANGAN dibuang
      ]),
    );
    store.set(
      "afvs.scanEventsArchive",
      JSON.stringify([
        ev("lama-terkirim", 10, { syncedAt: iso(9) }),
        ev("lama-uji", 10, { isTest: true }),
      ]),
    );
    for (const id of ["baru-terkirim", "lama-belum-terkirim", "lama-terkirim", "lama-uji", "yatim"]) {
      photos.set(id, "jpg");
    }
    const { pruneSyncedLocalData } = await import("../localRetention");
    const { getScanEvents, getScanEventsArchive } = await import("../storage");

    const r = await pruneSyncedLocalData();

    expect(r).toMatchObject({ ran: true, scans: 2, photos: 3 });
    expect(getScanEvents().map((e) => e.id)).toEqual(["baru-terkirim", "lama-belum-terkirim"]);
    expect(getScanEventsArchive()).toEqual([]);
    expect([...photos.keys()].sort()).toEqual(["baru-terkirim", "lama-belum-terkirim"]);
  });

  it("scan yang masih di antrean kirim tidak pernah dibuang (termasuk fotonya)", async () => {
    const { enqueueScanPush } = await import("../api/outbox");
    const old = ev("antre", 10, { syncedAt: iso(9) });
    store.set("afvs.scanEventsArchive", JSON.stringify([old]));
    enqueueScanPush(old);
    photos.set("antre", "jpg");
    const { pruneSyncedLocalData } = await import("../localRetention");

    const r = await pruneSyncedLocalData();

    expect(r.scans).toBe(0);
    expect(photos.has("antre")).toBe(true);
  });

  it("flight lama beserta manifestnya & audit lama ikut dibersihkan", async () => {
    const { dateDaysAgo } = await import("../storage");
    const flight = (id: string, daysAgo: number) => ({
      id,
      flightNumber: id.toUpperCase(),
      departureDate: dateDaysAgo(daysAgo),
      status: "CLOSED",
    });
    store.set(
      "afvs.flights",
      JSON.stringify([
        flight("fids-kb-hariini", 0),
        flight("fids-kb-minggulalu", 6),
        flight("fids-kb-bulanlalu", 30),
        flight("flt_manual", 30), // dibuat manual → hanya di perangkat, jangan dibuang
      ]),
    );
    store.set(
      "afvs.manifests",
      JSON.stringify({
        "fids-kb-hariini": [{ dedupKey: "a" }],
        "fids-kb-bulanlalu": [{ dedupKey: "b" }],
        flt_manual: [{ dedupKey: "m" }],
        yatim: [{ dedupKey: "c" }],
      }),
    );
    store.set(
      "afvs.flightAuditEvents",
      JSON.stringify([
        { id: "baru", flightId: "fids-kb-hariini", at: iso(1) },
        { id: "lama", flightId: "fids-kb-bulanlalu", at: iso(40) },
      ]),
    );
    const { pruneSyncedLocalData } = await import("../localRetention");
    const { getFlights, getFlightManifest } = await import("../storage");

    const r = await pruneSyncedLocalData();

    expect(r).toMatchObject({ flights: 1, manifests: 2, audit: 1 });
    expect(getFlights().map((f) => f.id)).toEqual(["fids-kb-hariini", "fids-kb-minggulalu", "flt_manual"]);
    expect(getFlightManifest("fids-kb-hariini")).toHaveLength(1);
    expect(getFlightManifest("fids-kb-bulanlalu")).toHaveLength(0);
    expect(getFlightManifest("flt_manual")).toHaveLength(1);
    expect(JSON.parse(store.get("afvs.flightAuditEvents")!).map((a: { id: string }) => a.id)).toEqual([
      "baru",
    ]);
  });

  it("hanya sekali sehari kecuali dipaksa", async () => {
    const { pruneSyncedLocalData } = await import("../localRetention");
    expect((await pruneSyncedLocalData()).ran).toBe(true);
    expect((await pruneSyncedLocalData()).ran).toBe(false);
    expect((await pruneSyncedLocalData({ force: true })).ran).toBe(true);
  });

  it("antrean menandai syncedAt saat server menerima scan — juga yang sudah diarsipkan", async () => {
    const { enqueueScanPush, flushApiOutbox } = await import("../api/outbox");
    const { getScanEvents, getScanEventsArchive, setSession } = await import("../storage");
    setSession({ id: "op1", email: "a@b", name: "Andi", role: "security" });
    const today = ev("hari-ini", 0);
    const archived = ev("diarsip", 3);
    store.set("afvs.scanEvents", JSON.stringify([today]));
    store.set("afvs.scanEventsArchive", JSON.stringify([archived]));
    enqueueScanPush(today);
    enqueueScanPush(archived);
    pushMock.mockImplementation(async (fields: { eventId: string }) =>
      fields.eventId === "hari-ini"
        ? { ok: true, status: 201, data: {} }
        : { ok: false, status: 503, error: "down" },
    );

    await flushApiOutbox();

    expect(getScanEvents()[0].syncedAt).toBeTruthy();
    expect(getScanEventsArchive()[0].syncedAt).toBeFalsy(); // belum diterima server

    pushMock.mockResolvedValue({ ok: true, status: 201, data: {} });
    await flushApiOutbox();
    expect(getScanEventsArchive()[0].syncedAt).toBeTruthy();
  });
});

describe("penjadwal pembersihan harian (kiosk yang menyala terus)", () => {
  let store: Map<string, string>;
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 6, 21, 0)); // 6 Des 21.00
    photos.clear();
    store = installWindow();
    // window palsu installWindow tak punya setTimeout dkk. → pakai timer palsu global.
    Object.assign(window, {
      setTimeout: globalThis.setTimeout,
      setInterval: globalThis.setInterval,
      clearTimeout: globalThis.clearTimeout,
      clearInterval: globalThis.clearInterval,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it("jalan sendiri tanpa memuat ulang halaman, sekali per tanggal", async () => {
    store.set(
      "afvs.scanEventsArchive",
      JSON.stringify([ev("lama-terkirim", 10, { syncedAt: iso(9) })]),
    );
    const { startDailyHousekeeping } = await import("../localRetention");
    const stop = startDailyHousekeeping();

    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(store.get("afvs.lastRetentionAt")).toBe("2026-12-06");
    expect(JSON.parse(store.get("afvs.scanEventsArchive")!)).toEqual([]);

    // Foto yatim baru = penanda apakah pembersihan berjalan lagi.
    photos.set("yatim-baru", "jpg");

    // Cek tiap jam di tanggal yang sama → tidak menjalankan ulang.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await flush();
    expect(photos.has("yatim-baru")).toBe(true);

    // Lewat tengah malam → cek jam berikutnya menjalankan pembersihan lagi.
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    await flush();
    expect(store.get("afvs.lastRetentionAt")).toBe("2026-12-07");
    expect(photos.has("yatim-baru")).toBe(false);
    stop();
  });

  it("dua pemanggilan bersamaan hanya menjalankan pembersihan sekali", async () => {
    photos.set("yatim", "jpg");
    const { pruneSyncedLocalData } = await import("../localRetention");
    const [a, b] = await Promise.all([pruneSyncedLocalData(), pruneSyncedLocalData()]);
    expect(a).toBe(b);
    expect(a.photos).toBe(1);
  });
});

