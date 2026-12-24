import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsInt, IsString, IsUUID, MaxLength, Min, MinLength } from 'class-validator';
import { UPLOAD_KINDS, UploadKind } from '../upload-security';

export class PresignUploadDto {
  @ApiProperty({ format: 'uuid', description: 'Property (or onboarding draft) the file belongs to' })
  @IsUUID()
  propertyId: string;

  @ApiProperty({ enum: UPLOAD_KINDS })
  @IsIn(UPLOAD_KINDS as unknown as string[])
  kind: UploadKind;

  @ApiProperty({ example: 'front.jpg', description: 'Shown for reference only; never used for the storage path' })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  fileName: string;

  @ApiProperty({ example: 'image/jpeg' })
  @IsString()
  @MaxLength(100)
  contentType: string;

  @ApiProperty({ example: 204800, description: 'File size in bytes' })
  @IsInt()
  @Min(1)
  size: number;
}
