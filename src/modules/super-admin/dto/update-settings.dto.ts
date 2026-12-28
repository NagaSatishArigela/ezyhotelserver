import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsIn, IsInt, IsNumber, IsOptional, Max, Min } from 'class-validator';

export const GST_HOURLY_BASIS_VALUES = ['room_day_price', 'charged_amount'] as const;

export class UpdateSettingsDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(30)
  commissionPct?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(6)
  payoutDayOfWeek?: number;

  /** Platform floor for the hotel minimum stay (hotels pick 1, 2 or 3). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(4)
  minBookingHours?: number;

  /** Legacy (pre-M11). Kept for old clients; stay length is limited by maxStayDays. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(8)
  @Max(48)
  maxBookingHours?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(72)
  cancellationWindowHours?: number;

  // ─── M11: per-hour pricing with a full-day cap ───────────────────────────

  /** Longest stay, in days (7 at launch). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(30)
  maxStayDays?: number;

  /** Lowest hourly rate an owner may set, paise (₹100 at launch). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(100)
  @Max(10_000_000)
  hourlyRateMinPaise?: number;

  /** Highest hourly rate an owner may set, paise (₹5,000 at launch). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(100)
  @Max(10_000_000)
  hourlyRateMaxPaise?: number;

  /** Full-day price must be at least this many times the hourly rate (4 at launch). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(24)
  dayToHourlyMinRatio?: number;

  /** Minutes an unpaid booking under 24 h holds the room (10 at launch). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(30)
  shortStayHoldMinutes?: number;

  /** GST slab threshold per day, paise (₹7,500 at launch). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  gstThresholdPaise?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(28)
  gstLowPct?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(28)
  gstHighPct?: number;

  /** What the threshold is tested against for stays under 24 h (CA to confirm). */
  @IsOptional()
  @IsIn(GST_HOURLY_BASIS_VALUES)
  gstHourlyBasis?: (typeof GST_HOURLY_BASIS_VALUES)[number];

  /** TCS under section 52 on app bookings at registered hotels (percent of the price before GST). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(5)
  tcsPct?: number;

  /** GST on EzyHotels' commission to the hotel (percent). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(28)
  commissionGstPct?: number;

  /** Commission on desk walk-ins (0 at launch). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  // Capped at 0 until payouts net the walk-in commission receivable from the
  // owner's next payout (CTO review): a rate above 0 would be owed but never
  // collected. Raise this cap together with the payout netting.
  @Max(0, { message: 'walkInCommissionPct must stay 0 until payouts can net walk-in commission.' })
  walkInCommissionPct?: number;

  /** Festival prices: the most a festival price may be above normal (percent). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  festivalMaxRaisePct?: number;

  /** Festival prices: the ready-made increases owners pick from (0 to 6, each 1 to the limit). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(100, { each: true })
  festivalPresetPercents?: number[];
}
