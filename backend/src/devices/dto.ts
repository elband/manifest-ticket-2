import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";

/** Secret 256-bit (base64url) buatan perangkat; disimpan server hanya sebagai hash. */
const SECRET_RULE = /^[A-Za-z0-9_-]{43,128}$/;

export class DeviceSecretDto {
  @ApiProperty({ description: "Secret acak perangkat (base64url, ≥ 256 bit)" })
  @IsString()
  @Matches(SECRET_RULE, { message: "Secret perangkat tidak valid" })
  secret!: string;
}

export class RegisterDeviceDto extends DeviceSecretDto {
  @ApiPropertyOptional({ example: "Kiosk SCP 1" })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  name?: string;
}

export class ApproveDeviceDto {
  @ApiPropertyOptional({ example: "Kiosk SCP 1" })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  name?: string;

  @ApiProperty({ example: "SCP1", description: "Station/pos tempat perangkat bertugas" })
  @IsString()
  @MinLength(1)
  @MaxLength(32)
  station!: string;
}

/** Batas atas wajar — Int MySQL (±2,1 GB) & mencegah nilai sampah. */
const MAX_BYTES = 2_000_000_000;

/** Laporan kondisi perangkat (dikirim berkala oleh perangkat itu sendiri). */
export class DeviceStatusDto {
  @ApiProperty({ example: 1_234_567, description: "localStorage terpakai (byte)" })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_BYTES)
  storageBytes!: number;

  @ApiProperty({ enum: ["ok", "high", "full"] })
  @IsIn(["ok", "high", "full"])
  storageLevel!: "ok" | "high" | "full";

  @ApiProperty({ example: 0, description: "Scan yang belum terkirim ke server" })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  outboxPending!: number;

  @ApiPropertyOptional({ example: 3, description: "Bagian antrean yang ditolak server" })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  outboxFailed?: number;

  @ApiPropertyOptional({ example: "3× ditolak [400] Petugas pada scan ini tidak dikenal server." })
  @IsOptional()
  @IsString()
  @MaxLength(600)
  outboxFailReason?: string;

  @ApiPropertyOptional({ example: 12 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  facePhotoCount?: number;

  @ApiPropertyOptional({ example: 480_000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_BYTES)
  facePhotoBytes?: number;
}

export class UpdateDeviceDto {
  @ApiPropertyOptional({ example: "Kiosk SCP 1" })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  name?: string;

  @ApiPropertyOptional({ example: "SCP1" })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(32)
  station?: string;
}
