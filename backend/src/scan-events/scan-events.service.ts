import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { JwtPayload } from "../auth/auth.service";
import { CheckDuplicateDto, IdentityDecisionDto, ListScansQuery, PushScanDto } from "./dto";
import { manifestDedupKey } from "../common/manifest";
import { OPS_TZ, naiveDayRange, witaDateKey, witaDayRange } from "../common/wita";

// F-05: supervisor/admin boleh lintas-station; operator hanya station-nya.
function isPrivileged(role: string): boolean {
  return role === "admin" || role === "supervisor";
}

/**
 * Potong teks agar muat di kolomnya (lihat schema.prisma). Nilai kepanjangan
 * membuat MySQL menolak INSERT (P2000) → 500 → item outbox kiosk tak pernah
 * terkirim. Scan tetap dicatat walau teks pelengkapnya terpotong.
 */
function fit<T extends string | null | undefined>(value: T, max: number): T | string {
  return typeof value === "string" && value.length > max ? value.slice(0, max) : value;
}

/** Panjang kolom ScanEvent di schema.prisma (String polos = VARCHAR(191)). */
const COL = { short: 191, name: 255, raw: 512, message: 4000 } as const;

function witaTime(at: Date): string {
  return new Intl.DateTimeFormat("id-ID", {
    timeZone: OPS_TZ,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(at);
}

/** Scan VALID sebelumnya untuk boarding pass yang sama (hasil cek duplikat). */
export interface PriorValidScan {
  eventId: string;
  scannedAt: Date;
  station: string;
  deviceName: string | null;
  operatorName: string | null;
}

@Injectable()
export class ScanEventsService {
  constructor(private prisma: PrismaService) {}

  /**
   * Idempotent push. Kalau eventId sudah ada, return existing (HTTP 200) supaya
   * outbox client bisa hapus item dari queue tanpa duplikasi.
   */
  /**
   * Scan yang dikirim dengan token PERANGKAT: pelakunya petugas yang login PIN
   * di perangkat itu (`dto.operatorId`), station mengikuti penetapan admin.
   */
  async pushFromDevice(device: JwtPayload, dto: PushScanDto, facePhotoPath: string | null) {
    if (!dto.operatorId) {
      throw new BadRequestException("Scan dari perangkat wajib menyertakan petugas (operatorId).");
    }
    const op = await this.prisma.operator.findUnique({
      where: { id: dto.operatorId },
      select: { id: true },
    });
    if (!op) throw new BadRequestException("Petugas pada scan ini tidak dikenal server.");
    const station = device.station ?? dto.station;
    return this.push(op.id, { ...dto, station }, facePhotoPath, device.sub);
  }

  /**
   * Scan VALID pertama untuk barcode yang sama, di station yang sama, pada hari
   * (WITA) yang sama — dari perangkat/petugas mana pun. Station dibedakan:
   * scan di pemeriksaan keamanan lalu di lounge adalah alur sah, bukan duplikat.
   */
  async findPriorValid(
    rawBarcode: string,
    station: string | null,
    at: Date,
    excludeEventId?: string,
  ): Promise<PriorValidScan | null> {
    const raw = fit(rawBarcode.trim(), COL.raw);
    const prior = await this.prisma.scanEvent.findFirst({
      where: {
        rawBarcode: raw,
        resultStatus: "VALID_FLIGHT",
        // Hari kalender WITA (bandara APT Pranoto), sama dengan kiosk.
        scannedAt: witaDayRange(witaDateKey(at)),
        ...(station ? { station } : {}),
        ...(excludeEventId ? { NOT: { eventId: excludeEventId } } : {}),
      },
      orderBy: { scannedAt: "asc" },
      select: {
        eventId: true,
        scannedAt: true,
        station: true,
        device: { select: { name: true } },
        operator: { select: { name: true } },
      },
    });
    if (!prior) return null;
    return {
      eventId: prior.eventId,
      scannedAt: prior.scannedAt,
      station: prior.station,
      deviceName: prior.device?.name ?? null,
      operatorName: prior.operator?.name ?? null,
    };
  }

  /** POST /scan-events/check — jawaban untuk kiosk sebelum menyatakan valid. */
  async checkDuplicate(user: JwtPayload, dto: CheckDuplicateDto) {
    const station = user.station ?? dto.station ?? null;
    const prior = await this.findPriorValid(dto.rawBarcode, station, new Date());
    if (!prior) return { duplicate: false as const };
    return {
      duplicate: true as const,
      scannedAt: prior.scannedAt.toISOString(),
      station: prior.station,
      deviceName: prior.deviceName,
      operatorName: prior.operatorName,
    };
  }

  async push(
    operatorId: string,
    dto: PushScanDto,
    facePhotoPath: string | null,
    deviceId: string | null = null,
  ) {
    const existing = await this.prisma.scanEvent.findUnique({
      where: { eventId: dto.eventId },
    });
    if (existing) return existing;

    // Boarding pass yang sudah divalidasi di perangkat LAIN (station sama, hari
    // sama) tapi tiba sebagai VALID — mis. perangkat ini sedang offline saat
    // scan sehingga tak bisa bertanya ke server. Dicatat sebagai duplikat
    // supaya laporan & manifest tidak menghitungnya dua kali.
    if (dto.resultStatus === "VALID_FLIGHT") {
      const prior = await this.findPriorValid(
        dto.rawBarcode,
        dto.station,
        new Date(dto.scannedAt),
        dto.eventId,
      );
      if (prior) {
        const where = prior.deviceName ?? prior.operatorName ?? "perangkat lain";
        dto = {
          ...dto,
          resultStatus: "DUPLICATE_SCAN",
          message:
            `Duplikat: boarding pass ini sudah divalidasi pukul ${witaTime(prior.scannedAt)} WITA di ${where}. ` +
            `Perangkat ini sempat menampilkan "valid" karena belum terhubung ke server saat scan.`,
        };
      }
    }

    // Resolve flight relation by flightNumber + tanggal (best-effort).
    // Prioritaskan station yang cocok; kalau tak ada, fallback tanpa station —
    // karena flight disimpan level bandara (mis. AAP) sedangkan scan bisa
    // ber-station pos (SCP2/BLUESKY) atau UNKNOWN (scan admin). Di bandara
    // tunggal, flightNumber+tanggal sudah unik.
    let flightId: string | null = null;
    if (dto.flightNumber) {
      // Hari kalender WITA dari scan, dicocokkan ke std (jam lokal naif).
      const std = naiveDayRange(witaDateKey(dto.scannedAt));
      const byStation = await this.prisma.flight.findFirst({
        where: { station: dto.station, flightNumber: dto.flightNumber, std },
        select: { id: true },
      });
      const flight =
        byStation ??
        (await this.prisma.flight.findFirst({
          where: { flightNumber: dto.flightNumber, std },
          select: { id: true },
        }));
      flightId = flight?.id ?? null;
    }

    const scannedAt = new Date(dto.scannedAt);
    let created;
    try {
      created = await this.prisma.scanEvent.create({
        data: {
          eventId: dto.eventId,
          rawBarcode: fit(dto.rawBarcode, COL.raw),
          flightNumber: fit(dto.flightNumber ?? null, COL.short),
          pnr: fit(dto.pnr ?? null, COL.short),
          ticketNumber: fit(dto.ticketNumber ?? null, COL.short),
          seat: fit(dto.seat ?? null, COL.short),
          passengerName: fit(dto.passengerName ?? null, COL.name),
          resultStatus: dto.resultStatus,
          message: fit(dto.message ?? null, COL.message),
          scannedAt,
          station: dto.station,
          facePhotoPath: fit(facePhotoPath, COL.raw),
          ktpStatus: fit(dto.ktpStatus ?? null, COL.short),
          ktpName: fit(dto.ktpName ?? null, COL.name),
          ktpSimilarity: dto.ktpSimilarity ?? null,
          ktpCapturedAt: dto.ktpCapturedAt ? new Date(dto.ktpCapturedAt) : null,
          flightId,
          operatorId,
          deviceId,
        },
      });
    } catch (e) {
      // Dua kiriman eventId yang sama berbarengan (mis. outbox dikirim ulang
      // setelah koneksi pulih): yang kalah balapan → kembalikan baris pemenang,
      // bukan 500.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        const winner = await this.prisma.scanEvent.findUnique({
          where: { eventId: dto.eventId },
        });
        if (winner) return winner;
      }
      throw e;
    }

    // Manifest penumpang: hanya scan VALID_FLIGHT & flight yang ter-resolve.
    // Idempoten — eventId duplikat sudah di-skip di atas, jadi tak double-count.
    // Gagal di sini tak boleh membatalkan pencatatan scan (best-effort).
    if (dto.resultStatus === "VALID_FLIGHT" && flightId) {
      try {
        await this.upsertManifestPassenger(flightId, {
          pnr: created.pnr,
          ticketNumber: created.ticketNumber,
          seat: created.seat,
          // Kolom manifest masih VARCHAR(191).
          passengerName: fit(created.passengerName, COL.short),
          scannedAt,
        });
      } catch {
        /* manifest tidak boleh mengganggu push scan */
      }
    }

    return created;
  }

  /**
   * Upsert satu penumpang ke manifest flight. Kunci dedup = tiket→PNR
   * (lihat common/manifest.ts). Scan berikutnya untuk penumpang yang sama →
   * increment scanCount + majukan lastScannedAt, dan isi nama/seat bila
   * sebelumnya kosong.
   */
  private async upsertManifestPassenger(
    flightId: string,
    p: {
      pnr: string | null;
      ticketNumber: string | null;
      seat: string | null;
      passengerName: string | null;
      scannedAt: Date;
    },
  ) {
    const dedupKey = manifestDedupKey(p.ticketNumber, p.pnr);
    if (!dedupKey) return; // tak ada tiket/PNR → tak bisa didedup

    const existing = await this.prisma.flightPassenger.findUnique({
      where: { flightId_dedupKey: { flightId, dedupKey } },
      select: { id: true, lastScannedAt: true, passengerName: true, seat: true },
    });

    if (!existing) {
      await this.prisma.flightPassenger.create({
        data: {
          flightId,
          dedupKey,
          pnr: p.pnr,
          ticketNumber: p.ticketNumber,
          seat: p.seat,
          passengerName: p.passengerName,
          firstScannedAt: p.scannedAt,
          lastScannedAt: p.scannedAt,
          scanCount: 1,
          boarded: true,
        },
      });
      return;
    }

    await this.prisma.flightPassenger.update({
      where: { flightId_dedupKey: { flightId, dedupKey } },
      data: {
        scanCount: { increment: 1 },
        boarded: true,
        // Majukan lastScannedAt hanya bila scan ini lebih baru (aman utk push out-of-order).
        ...(p.scannedAt > existing.lastScannedAt
          ? { lastScannedAt: p.scannedAt }
          : {}),
        // Perkaya field yang sebelumnya kosong tanpa menimpa data yang sudah ada.
        ...(existing.passengerName ? {} : { passengerName: p.passengerName }),
        ...(existing.seat ? {} : { seat: p.seat }),
      },
    });
  }

  /**
   * Catat keputusan petugas setelah mencocokkan nama dengan KTP/SIM.
   * "Tidak sesuai" menurunkan scan VALID jadi KTP_MISMATCH dan menarik
   * penumpang dari manifest. Idempoten — aman dikirim ulang oleh outbox.
   */
  async decideIdentity(
    eventId: string,
    dto: IdentityDecisionDto,
    user: JwtPayload,
  ) {
    const ev = await this.findByEventId(eventId, user);
    const decidedAt = new Date(dto.decidedAt);

    if (dto.match) {
      // Sesuai otomatis tak boleh menimpa keputusan/hasil cek KTP yang sudah ada.
      if (dto.auto && ev.ktpStatus) return ev;
      return this.prisma.scanEvent.update({
        where: { eventId },
        data: {
          ktpStatus: dto.auto ? "auto_pass" : "manual_pass",
          ktpCapturedAt: decidedAt,
        },
      });
    }

    const wasValid = ev.resultStatus === "VALID_FLIGHT";
    const updated = await this.prisma.scanEvent.update({
      where: { eventId },
      data: {
        ktpStatus: "manual_reject",
        ktpCapturedAt: decidedAt,
        ...(wasValid
          ? {
              resultStatus: "KTP_MISMATCH",
              message:
                "Ditolak petugas: identitas penumpang tidak sesuai dengan boarding pass.",
            }
          : {}),
      },
    });
    if (wasValid && ev.flightId) {
      await this.recomputeManifestPassenger(ev.flightId, ev.ticketNumber, ev.pnr);
    }
    return updated;
  }

  /**
   * Hitung ulang satu baris manifest dari scan VALID_FLIGHT yang tersisa
   * (sama dengan aturan rebuildManifests). Tak ada lagi → baris dihapus.
   */
  private async recomputeManifestPassenger(
    flightId: string,
    ticketNumber: string | null,
    pnr: string | null,
  ) {
    const dedupKey = manifestDedupKey(ticketNumber, pnr);
    if (!dedupKey) return;

    const valid = (
      await this.prisma.scanEvent.findMany({
        where: { flightId, resultStatus: "VALID_FLIGHT" },
        select: { ticketNumber: true, pnr: true, scannedAt: true },
        orderBy: { scannedAt: "asc" },
      })
    ).filter((e) => manifestDedupKey(e.ticketNumber, e.pnr) === dedupKey);

    if (valid.length === 0) {
      await this.prisma.flightPassenger.deleteMany({ where: { flightId, dedupKey } });
      return;
    }
    await this.prisma.flightPassenger.updateMany({
      where: { flightId, dedupKey },
      data: {
        scanCount: valid.length,
        firstScannedAt: valid[0].scannedAt,
        lastScannedAt: valid[valid.length - 1].scannedAt,
      },
    });
  }

  async findByEventId(eventId: string, user: JwtPayload) {
    const ev = await this.prisma.scanEvent.findUnique({ where: { eventId } });
    // F-05: operator tak boleh mengakses scan station lain. Balas 404 (bukan 403)
    // agar keberadaan record tidak bisa dienumerasi lintas-station.
    if (!ev) throw new NotFoundException();
    // Pemilik scan selalu boleh: petugas yang melakukannya, atau perangkat yang
    // mengirimnya. Scan dari kiosk tercatat dengan station PERANGKAT (mis.
    // BLUESKY), sedangkan keputusan cek KTP-nya dikirim dengan token petugas
    // yang station akunnya bisa lain/kosong → dulu ditolak 404 permanen.
    const isOwner =
      ev.operatorId === user.sub || (user.kind === "device" && ev.deviceId === user.sub);
    if (!isOwner && !isPrivileged(user.role) && ev.station !== user.station) {
      throw new NotFoundException();
    }
    return ev;
  }

  async list(q: ListScansQuery, user: JwtPayload) {
    const where: Record<string, unknown> = {};
    // F-05: operator dikunci ke station-nya sendiri; filter station dari klien
    // diabaikan untuk operator. Supervisor/admin bebas memilih station.
    if (isPrivileged(user.role)) {
      if (q.station) where.station = q.station;
    } else {
      where.station = user.station ?? "__no_station__";
    }
    if (q.flightNumber) where.flightNumber = q.flightNumber;
    if (q.resultStatus) where.resultStatus = q.resultStatus;
    if (q.date) {
      where.scannedAt = witaDayRange(q.date);
    }
    const page = Math.max(1, q.page ?? 1);
    const perPage = Math.min(200, Math.max(1, q.perPage ?? 50));
    const [items, total] = await Promise.all([
      this.prisma.scanEvent.findMany({
        where,
        orderBy: { scannedAt: "desc" },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      this.prisma.scanEvent.count({ where }),
    ]);
    return { items, page, perPage, total };
  }
}
