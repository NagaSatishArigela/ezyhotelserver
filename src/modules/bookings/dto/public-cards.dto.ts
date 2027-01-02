import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsISO8601, IsInt, IsUUID, Max, Min } from 'class-validator';

/** POST /public/properties/cards — card data for up to 24 hotels in one call. */
export class PublicCardsDto {
  @ApiProperty({ type: [String], description: 'Approved hotels to describe (1 to 24)' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(24)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  propertyIds: string[];

  @ApiProperty({ description: "The guest's planned check-in (ISO time, on the hour or half hour)" })
  @IsISO8601()
  checkInAt: string;

  @ApiProperty({ description: 'Stay length in whole hours', minimum: 1, maximum: 720 })
  @IsInt()
  @Min(1)
  @Max(720)
  hours: number;
}
