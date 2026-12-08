import { describe, it, expect } from "vitest";
import { mapRemarkStatus, nextStatus } from "../jadwal/flightSync";
import { getEffectiveFlightStatus } from "../flightStatus";
import type { Flight } from "../types";

describe("nextStatus — merge status lokal dengan FIDS", () => {
  it("CLOSED hasil FIDS dibuka lagi saat FIDS aktif", () => {
    expect(nextStatus("CLOSED", "OPEN", false)).toBe("OPEN");
  });
  it("CLOSED manual tetap tertutup", () => {
    expect(nextStatus("CLOSED", "OPEN", true)).toBe("CLOSED");
  });
  it("FIDS berangkat/batal selalu menutup", () => {
    expect(nextStatus("OPEN", "CLOSED", true)).toBe("CLOSED");
    expect(nextStatus("OPEN", "CANCELLED")).toBe("CANCELLED");
  });
  it("CANCELLED & ACTIVE lokal dipertahankan", () => {
    expect(nextStatus("CANCELLED", "OPEN")).toBe("CANCELLED");
    expect(nextStatus("ACTIVE", "OPEN")).toBe("ACTIVE");
  });
});

describe("mapRemarkStatus — remark FIDS → status flight", () => {
  it("Check-in Closed TIDAK menutup flight (penumpang masih lewat SCP)", () => {
    expect(mapRemarkStatus("Check-in Closed")).toBe("OPEN");
    expect(mapRemarkStatus("Check In Closed")).toBe("OPEN");
    expect(mapRemarkStatus("CHECKIN TUTUP")).toBe("OPEN");
    expect(mapRemarkStatus("Check-in Open")).toBe("OPEN");
  });

  it("hanya 'sudah berangkat' yang menutup", () => {
    expect(mapRemarkStatus("Departed")).toBe("CLOSED");
    expect(mapRemarkStatus("Departured")).toBe("CLOSED");
    expect(mapRemarkStatus("Sudah Berangkat")).toBe("CLOSED");
  });

  it("gate/counter/boarding ditutup TIDAK menutup flight (kasus QG423)", () => {
    // Penumpang masih lewat SCP; pengamannya jadwal + batas tutup.
    expect(mapRemarkStatus("Gate Closed")).toBe("OPEN");
    expect(mapRemarkStatus("Counter Closed")).toBe("OPEN");
    expect(mapRemarkStatus("C/I Closed")).toBe("OPEN");
    expect(mapRemarkStatus("Boarding Closed")).toBe("OPEN");
    expect(mapRemarkStatus("Gate Tutup")).toBe("OPEN");
    expect(mapRemarkStatus("Final Call")).toBe("OPEN");
    expect(mapRemarkStatus("Boarding")).toBe("OPEN");
  });

  it("batal → CANCELLED, lainnya → OPEN", () => {
    expect(mapRemarkStatus("Cancelled")).toBe("CANCELLED");
    expect(mapRemarkStatus("Scheduled")).toBe("OPEN");
    expect(mapRemarkStatus(null)).toBe("OPEN");
  });
});

describe("pesan penolakan flight tertutup menyebut penutup sebenarnya", () => {
  const settings = {
    boardingActiveEnabled: true,
    boardingActiveMinutesBefore: 30,
    boardingCloseEnabled: true,
    boardingCloseMinutesAfter: 30,
  };
  const now = new Date(2026, 11, 8, 14, 20);
  const flight = (p: Partial<Flight>): Flight => ({
    id: "fids-kb-1",
    flightNumber: "QG423",
    airlineCode: "QG",
    originAirport: "AAP",
    destinationAirport: "CGK",
    departureDate: "2026-12-08",
    departureTime: "15:00",
    gateOrCheckpoint: "G1",
    status: "CLOSED",
    createdAt: "",
    updatedAt: "",
    ...p,
  });

  it("ditutup FIDS → sebut remark-nya", () => {
    const r = getEffectiveFlightStatus(flight({ fidsRemark: "Departed" }), now, settings);
    expect(r.status).toBe("CLOSED");
    expect(r.description).toBe("Ditutup oleh FIDS (remark: Departed).");
  });

  it("ditutup supervisor → manual", () => {
    const r = getEffectiveFlightStatus(flight({ manualStatus: true, fidsRemark: "Boarding" }), now, settings);
    expect(r.description).toBe("Ditutup manual oleh supervisor.");
  });
});

