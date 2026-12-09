import { NotFoundException } from "@nestjs/common";
import { ScanEventsService } from "./scan-events.service";

function makePrisma() {
  return {
    scanEvent: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
    flightPassenger: {
      deleteMany: jest.fn(),
      updateMany: jest.fn(),
    },
  };
}

const operator = { sub: "op1", role: "operator", station: "AAP" } as never;
const decidedAt = "2026-11-03T04:30:10.000Z";

function validEvent(over: Record<string, unknown> = {}) {
  return {
    eventId: "ev1",
    station: "AAP",
    resultStatus: "VALID_FLIGHT",
    flightId: "f1",
    ticketNumber: "990023",
    pnr: "LM78NO",
    ...over,
  };
}

describe("ScanEventsService.decideIdentity", () => {
  let prisma: ReturnType<typeof makePrisma>;
  let svc: ScanEventsService;

  beforeEach(() => {
    prisma = makePrisma();
    svc = new ScanEventsService(prisma as never);
  });

  it("sesuai → hanya catat ktpStatus manual_pass, manifest tak disentuh", async () => {
    prisma.scanEvent.findUnique.mockResolvedValue(validEvent());
    await svc.decideIdentity("ev1", { match: true, decidedAt }, operator);
    expect(prisma.scanEvent.update).toHaveBeenCalledWith({
      where: { eventId: "ev1" },
      data: { ktpStatus: "manual_pass", ktpCapturedAt: new Date(decidedAt) },
    });
    expect(prisma.flightPassenger.deleteMany).not.toHaveBeenCalled();
    expect(prisma.flightPassenger.updateMany).not.toHaveBeenCalled();
  });

  it("sesuai otomatis (card tertimpa) → catat ktpStatus auto_pass", async () => {
    prisma.scanEvent.findUnique.mockResolvedValue(validEvent());
    await svc.decideIdentity("ev1", { match: true, decidedAt, auto: true }, operator);
    expect(prisma.scanEvent.update).toHaveBeenCalledWith({
      where: { eventId: "ev1" },
      data: { ktpStatus: "auto_pass", ktpCapturedAt: new Date(decidedAt) },
    });
  });

  it("sesuai otomatis tak menimpa status KTP yang sudah ada", async () => {
    prisma.scanEvent.findUnique.mockResolvedValue({ ...validEvent(), ktpStatus: "manual_reject" });
    await svc.decideIdentity("ev1", { match: true, decidedAt, auto: true }, operator);
    expect(prisma.scanEvent.update).not.toHaveBeenCalled();
  });

  it("tidak sesuai → turunkan jadi KTP_MISMATCH & hapus penumpang dari manifest", async () => {
    prisma.scanEvent.findUnique.mockResolvedValue(validEvent());
    prisma.scanEvent.findMany.mockResolvedValue([]); // tak ada scan valid lain
    await svc.decideIdentity("ev1", { match: false, decidedAt }, operator);
    const data = prisma.scanEvent.update.mock.calls[0][0].data;
    expect(data.resultStatus).toBe("KTP_MISMATCH");
    expect(data.ktpStatus).toBe("manual_reject");
    expect(prisma.flightPassenger.deleteMany).toHaveBeenCalledWith({
      where: { flightId: "f1", dedupKey: "990023" },
    });
  });

  it("tidak sesuai tapi masih ada scan valid lain → hitung ulang, bukan hapus", async () => {
    prisma.scanEvent.findUnique.mockResolvedValue(validEvent());
    const t1 = new Date("2026-11-03T03:00:00Z");
    prisma.scanEvent.findMany.mockResolvedValue([
      { ticketNumber: "990023", pnr: "LM78NO", scannedAt: t1 },
      { ticketNumber: "111111", pnr: "ZZZZZZ", scannedAt: t1 }, // penumpang lain
    ]);
    await svc.decideIdentity("ev1", { match: false, decidedAt }, operator);
    expect(prisma.flightPassenger.deleteMany).not.toHaveBeenCalled();
    expect(prisma.flightPassenger.updateMany).toHaveBeenCalledWith({
      where: { flightId: "f1", dedupKey: "990023" },
      data: { scanCount: 1, firstScannedAt: t1, lastScannedAt: t1 },
    });
  });

  it("tidak sesuai pada scan yang bukan VALID → status tetap, manifest tak disentuh", async () => {
    prisma.scanEvent.findUnique.mockResolvedValue(
      validEvent({ resultStatus: "DUPLICATE_SCAN" }),
    );
    await svc.decideIdentity("ev1", { match: false, decidedAt }, operator);
    const data = prisma.scanEvent.update.mock.calls[0][0].data;
    expect(data.resultStatus).toBeUndefined();
    expect(prisma.flightPassenger.deleteMany).not.toHaveBeenCalled();
  });

  it("operator station lain → 404", async () => {
    prisma.scanEvent.findUnique.mockResolvedValue(validEvent({ station: "CGK", operatorId: "op9" }));
    await expect(
      svc.decideIdentity("ev1", { match: false, decidedAt }, operator),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.scanEvent.update).not.toHaveBeenCalled();
  });

  it("petugas yang melakukan scan boleh walau station akunnya beda (scan kiosk ber-station perangkat)", async () => {
    // Scan kiosk BLUESKY tercatat station perangkat; akun petugas ber-station AAP.
    prisma.scanEvent.findUnique.mockResolvedValue(validEvent({ station: "BLUESKY", operatorId: "op1" }));
    await svc.decideIdentity("ev1", { match: true, decidedAt }, operator);
    expect(prisma.scanEvent.update).toHaveBeenCalled();
  });

  it("perangkat yang mengirim scan boleh mencatat keputusannya", async () => {
    const device = { sub: "dev1", kind: "device", role: "operator", station: "SCP2" } as never;
    prisma.scanEvent.findUnique.mockResolvedValue(validEvent({ station: "BLUESKY", deviceId: "dev1" }));
    await svc.decideIdentity("ev1", { match: true, decidedAt }, device);
    expect(prisma.scanEvent.update).toHaveBeenCalled();
  });
});

describe("ScanEventsService.pushFromDevice (token perangkat)", () => {
  const device = { sub: "dev1", kind: "device", role: "operator", station: "SCP1" } as never;
  const dto = (over: Record<string, unknown> = {}) =>
    ({
      eventId: "ev9",
      rawBarcode: "M1X",
      resultStatus: "INVALID_BARCODE",
      scannedAt: "2026-11-03T04:30:00.000Z",
      station: "UNKNOWN",
      operatorId: "op1",
      ...over,
    }) as never;

  function setup() {
    const prisma = {
      operator: { findUnique: jest.fn().mockResolvedValue({ id: "op1" }) },
      scanEvent: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) => data),
      },
    };
    return { prisma, svc: new ScanEventsService(prisma as never) };
  }

  it("petugas dari body, station & deviceId dari perangkat", async () => {
    const { prisma, svc } = setup();
    await svc.pushFromDevice(device, dto(), null);
    expect(prisma.scanEvent.create.mock.calls[0][0].data).toMatchObject({
      operatorId: "op1",
      station: "SCP1",
      deviceId: "dev1",
    });
  });

  it("tanpa operatorId → 400", async () => {
    const { svc } = setup();
    await expect(svc.pushFromDevice(device, dto({ operatorId: undefined }), null)).rejects.toThrow(
      "wajib menyertakan petugas",
    );
  });

  it("operatorId tak dikenal → 400, tidak disimpan", async () => {
    const { prisma, svc } = setup();
    prisma.operator.findUnique.mockResolvedValueOnce(null);
    await expect(svc.pushFromDevice(device, dto(), null)).rejects.toThrow("tidak dikenal");
    expect(prisma.scanEvent.create).not.toHaveBeenCalled();
  });

  it("teks kepanjangan dipotong agar muat kolom (bukan 500), pendek dibiarkan", async () => {
    const { prisma, svc } = setup();
    const longMsg =
      "Ditolak: flight ID6255 belum bisa divalidasi. Scan dibuka 4 jam sebelum jadwal berangkat." +
      " Barcode ini juga pernah di-scan (ditolak karena flight tidak dikenal) pada 05 Nov 2026 pukul 10.23.45.".repeat(60);
    await svc.pushFromDevice(
      device,
      dto({ message: longMsg, pnr: "P".repeat(300), passengerName: "N".repeat(300), seat: "12A" }),
      null,
    );
    const data = prisma.scanEvent.create.mock.calls[0][0].data;
    expect(data.message).toHaveLength(4000);
    expect(data.pnr).toHaveLength(191);
    expect(data.passengerName).toHaveLength(255);
    expect(data.seat).toBe("12A");
    expect(data.rawBarcode).toBe("M1X");
  });
});

describe("ScanEventsService — duplikat lintas perangkat", () => {
  const RAW = "M1DOE/JOHN EABC123 BPNCGKGA 0123 340Y012A0001 100";
  const prior = {
    eventId: "ev-kiosk1",
    scannedAt: new Date("2026-12-06T02:00:00.000Z"), // 10.00 WITA
    station: "SCP2",
    device: { name: "Kiosk 1" },
    operator: { name: "Andi" },
  };

  function setup(found: typeof prior | null) {
    const prisma = {
      operator: { findUnique: jest.fn().mockResolvedValue({ id: "op1" }) },
      flight: { findFirst: jest.fn().mockResolvedValue(null) },
      flightPassenger: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
      scanEvent: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(found),
        create: jest.fn().mockImplementation(({ data }) => data),
      },
    };
    return { prisma, svc: new ScanEventsService(prisma as never) };
  }

  const device2 = { sub: "dev2", kind: "device", role: "operator", station: "SCP2" } as never;

  it("check: sudah divalidasi di kiosk lain → duplicate + jam & nama perangkat", async () => {
    const { prisma, svc } = setup(prior);
    const r = await svc.checkDuplicate(device2, { rawBarcode: RAW });
    expect(r).toEqual({
      duplicate: true,
      scannedAt: "2026-12-06T02:00:00.000Z",
      station: "SCP2",
      deviceName: "Kiosk 1",
      operatorName: "Andi",
    });
    const where = prisma.scanEvent.findFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({ rawBarcode: RAW, resultStatus: "VALID_FLIGHT", station: "SCP2" });
    // rentang = satu hari kalender WITA
    expect(where.scannedAt.gte.toISOString().endsWith("T16:00:00.000Z")).toBe(true);
  });

  it("check: belum pernah → duplicate false", async () => {
    const { svc } = setup(null);
    await expect(svc.checkDuplicate(device2, { rawBarcode: RAW })).resolves.toEqual({ duplicate: false });
  });

  it("push VALID yang sudah divalidasi perangkat lain → disimpan DUPLICATE_SCAN, manifest tak dihitung", async () => {
    const { prisma, svc } = setup(prior);
    await svc.pushFromDevice(
      device2,
      {
        eventId: "ev-kiosk2",
        rawBarcode: RAW,
        resultStatus: "VALID_FLIGHT",
        scannedAt: "2026-12-06T02:00:30.000Z",
        station: "SCP2",
        operatorId: "op1",
        flightNumber: "GA123",
      } as never,
      null,
    );
    const data = prisma.scanEvent.create.mock.calls[0][0].data;
    expect(data.resultStatus).toBe("DUPLICATE_SCAN");
    expect(data.message).toContain("10.00.00 WITA di Kiosk 1");
    expect(prisma.scanEvent.findFirst.mock.calls[0][0].where.NOT).toEqual({ eventId: "ev-kiosk2" });
    expect(prisma.flightPassenger.create).not.toHaveBeenCalled();
  });

  it("push VALID pertama → tetap VALID", async () => {
    const { prisma, svc } = setup(null);
    await svc.pushFromDevice(
      device2,
      { eventId: "ev1", rawBarcode: RAW, resultStatus: "VALID_FLIGHT", scannedAt: "2026-12-06T02:00:30.000Z", station: "SCP2", operatorId: "op1" } as never,
      null,
    );
    expect(prisma.scanEvent.create.mock.calls[0][0].data.resultStatus).toBe("VALID_FLIGHT");
  });
});
