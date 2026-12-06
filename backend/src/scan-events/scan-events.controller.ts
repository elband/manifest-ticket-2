import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiConsumes, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { diskStorage } from "multer";
import { existsSync, mkdirSync } from "node:fs";
import { extname, join } from "node:path";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { JwtPayload } from "../auth/auth.service";
import { CheckDuplicateDto, IdentityDecisionDto, ListScansQuery, PushScanDto } from "./dto";
import { ScanEventsService } from "./scan-events.service";
import { witaDateKey } from "../common/wita";

@ApiTags("scan-events")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller("scan-events")
export class ScanEventsController {
  constructor(
    private svc: ScanEventsService,
    private cfg: ConfigService,
  ) {}

  @Post()
  @ApiConsumes("multipart/form-data")
  @UseInterceptors(
    FileInterceptor("facePhoto", {
      storage: diskStorage({
        destination: (_req, _file, cb) => {
          const root = process.env.UPLOAD_DIR ?? "./uploads";
          const today = witaDateKey();
          const dir = join(root, today);
          if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
          cb(null, dir);
        },
        filename: (req, file, cb) => {
          const eventId =
            (req.body as Record<string, string>).eventId ??
            `unknown-${Date.now()}`;
          cb(null, `${eventId}${extname(file.originalname) || ".jpg"}`);
        },
      }),
      limits: {
        fileSize: Number(process.env.UPLOAD_MAX_SIZE ?? 1_048_576),
      },
      // Format foto tak dikenal → foto dilewati, scan tetap dicatat. Dulu
      // dilempar Error biasa → 500 → item outbox menahan antrean kiosk.
      fileFilter: (_req, file, cb) => {
        cb(null, /^image\/(jpeg|png|webp)$/.test(file.mimetype));
      },
    }),
  )
  push(
    @Req() req: { user: JwtPayload },
    @Body() dto: PushScanDto,
    @UploadedFile() facePhoto?: Express.Multer.File,
  ) {
    const path = facePhoto ? facePhoto.path : null;
    if (req.user.kind === "device") return this.svc.pushFromDevice(req.user, dto, path);
    return this.svc.push(req.user.sub, dto, path);
  }

  /**
   * Cek duplikat lintas perangkat sebelum kiosk menyatakan valid. Kiosk
   * memanggil ini di setiap scan VALID (batas tunggu ±1,5 dtk di sisi kiosk).
   */
  @Post("check")
  @HttpCode(200)
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  check(@Req() req: { user: JwtPayload }, @Body() dto: CheckDuplicateDto) {
    return this.svc.checkDuplicate(req.user, dto);
  }

  @Get()
  list(@Req() req: { user: JwtPayload }, @Query() q: ListScansQuery) {
    return this.svc.list(q, req.user); // F-05: scoping per-station/role
  }

  /** Keputusan petugas "Sesuai"/"Tidak sesuai" (cek KTP/SIM) setelah scan. */
  @Patch(":eventId/identity")
  decideIdentity(
    @Req() req: { user: JwtPayload },
    @Param("eventId") eventId: string,
    @Body() dto: IdentityDecisionDto,
  ) {
    return this.svc.decideIdentity(eventId, dto, req.user); // F-05
  }

  @Get(":eventId")
  findOne(
    @Req() req: { user: JwtPayload },
    @Param("eventId") eventId: string,
  ) {
    return this.svc.findByEventId(eventId, req.user); // F-05
  }
}
