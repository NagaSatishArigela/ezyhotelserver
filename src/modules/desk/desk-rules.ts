/**
 * Front-desk rules (M11). Pure functions only: no Nest, no Prisma imports, so
 * every rule can be unit-tested and run with `node --experimental-strip-types`.
 * Error texts are the plain-English messages from the UX prototype; the desk
 * shows them as they are.
 */
import type { Interval } from '../bookings/capacity';
import { peakConcurrent } from '../bookings/capacity';
import { istDateString, istDayBounds, istTimeLabel } from '../../common/time/ist';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** Check-in opens this many minutes before the booked time. */
export const EARLY_CHECKIN_MINUTES = 15;
/** Minutes after check-out before a guest counts as overdue (desk then offers hours). */
export const CHECKOUT_GRACE_MINUTES = 15;
/** Check-out more than this many minutes early needs the desk to confirm. */
export const EARLY_CHECKOUT_CONFIRM_MINUTES = 15;
/** The desk business day runs 6 AM → 6 AM IST (night shift belongs to the evening). */
export const BUSINESS_DAY_START_HOUR_IST = 6;
/** Longest guest-register export, in days. */
export const MAX_REGISTER_DAYS = 31;
/**
 * Out-of-order changes check every future booking (CTO review): the peak in
 * use from now on, over this horizon (the app books at most 90 days ahead for
 * at most 7 days, so a year covers everything).
 */
export const OUT_OF_ORDER_HORIZON_DAYS = 366;

export type GuestIdTypeValue = 'aadhaar' | 'passport' | 'driving_licence' | 'voter_id' | 'other';
export type DeskPaymentMethodValue = 'cash' | 'hotel_upi' | 'hotel_card';
export type NoteCategoryValue = 'request' | 'complaint' | 'damage' | 'lost_item' | 'police' | 'other';
export type FormCStatusValue = 'not_needed' | 'pending' | 'filed';

export const GUEST_ID_TYPES: GuestIdTypeValue[] = ['aadhaar', 'passport', 'driving_licence', 'voter_id', 'other'];
export const DESK_PAYMENT_METHODS: DeskPaymentMethodValue[] = ['cash', 'hotel_upi', 'hotel_card'];
export const NOTE_CATEGORIES: NoteCategoryValue[] = ['request', 'complaint', 'damage', 'lost_item', 'police', 'other'];

const NOTE_LABELS: Record<NoteCategoryValue, string> = {
  request: 'request',
  complaint: 'complaint',
  damage: 'damage',
  lost_item: 'lost item',
  police: 'police visit',
  other: 'other',
};

const ID_LABELS: Record<GuestIdTypeValue, string> = {
  aadhaar: 'Aadhaar',
  passport: 'Passport',
  driving_licence: 'Driving licence',
  voter_id: 'Voter ID',
  other: 'Other ID',
};

const ROOM_TYPE_NAMES: Record<string, string> = {
  ac: 'AC Room',
  nonac: 'Non-AC Room',
  suite: 'Suite',
  dorm: 'Dorm bed',
};

export function roomTypeName(type: string): string {
  return ROOM_TYPE_NAMES[type] ?? type;
}

export function noteLabel(category: NoteCategoryValue): string {
  return NOTE_LABELS[category];
}

export function idLabel(type: GuestIdTypeValue | null | undefined): string {
  return type ? ID_LABELS[type] : 'ID';
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Minutes the desk waits before a no-show: 15 for stays under 3 h, 30 otherwise. */
export function noShowGraceMinutes(durationHours: number): number {
  return durationHours < 3 ? 15 : 30;
}

/** Last 10 digits of a phone number ("+91 98480 12345" → "9848012345"). */
export function normalisePhone(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\D/g, '').slice(-10);
}

export function isIndianMobile(phone10: string): boolean {
  return /^[6-9]\d{9}$/.test(phone10);
}

const INDIAN_NATIONALITY = new Set(['indian', 'india', 'in', 'ind', 'bharat', 'bharatiya']);

/**
 * "Indian", "India", "IN", "IND", "Bharat", "Bharatiya" (any case, spaces and
 * dots ignored) all mean an Indian national; the server stores "Indian".
 */
export function isIndianNational(nationality: string | null | undefined): boolean {
  const n = (nationality ?? '').trim().toLowerCase().replace(/[\s.]/g, '');
  return n === '' || INDIAN_NATIONALITY.has(n);
}

/** "••1234", or null when no ID was recorded. */
export function maskGuestId(last4: string | null | undefined): string | null {
  return last4 ? `••${last4}` : null;
}

/** "5 h", "1 day", "1 day + 2 h", "3 days + 1 h". */
export function stayLabel(hours: number): string {
  const days = Math.floor(hours / 24);
  const extra = hours % 24;
  if (days === 0) return `${extra} h`;
  const d = `${days} day${days === 1 ? '' : 's'}`;
  return extra ? `${d} + ${extra} h` : d;
}

/** "₹1,180" / "₹99.50" from paise. */
export function inr(paise: number): string {
  const rupees = paise / 100;
  return `₹${rupees.toLocaleString('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: Number.isInteger(rupees) ? 0 : 2 })}`;
}

/** "45 min", "1 h 20 min", "3 h". */
export function durationText(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h === 0) return `${r} min`;
  return r ? `${h} h ${r} min` : `${h} h`;
}

export function floorToMinute(at: Date): Date {
  return new Date(Math.floor(at.getTime() / MINUTE_MS) * MINUTE_MS);
}

/** Business date (YYYY-MM-DD) an instant belongs to: the IST day that started at 6 AM before it. */
export function businessDateOf(at: Date): string {
  return istDateString(new Date(at.getTime() - BUSINESS_DAY_START_HOUR_IST * HOUR_MS));
}

/** [6 AM IST on `date`, 6 AM IST the next day). Throws RangeError on a bad date. */
export function businessDayBounds(date: string): { start: Date; end: Date } {
  const { start } = istDayBounds(date);
  const s = new Date(start.getTime() + BUSINESS_DAY_START_HOUR_IST * HOUR_MS);
  return { start: s, end: new Date(s.getTime() + 24 * HOUR_MS) };
}

/**
 * Day close is only for today's or yesterday's business day (IST, 6 AM → 6 AM)
 * (security review L12): a closed report can't be backdated or made ahead.
 */
export function dayCloseDateError(day: string, now: Date): string | null {
  const today = businessDateOf(now);
  const yesterday = businessDateOf(new Date(now.getTime() - 24 * HOUR_MS));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return 'Dates must be in YYYY-MM-DD format.';
  if (day > today) return 'You can’t close a day that hasn’t started yet.';
  if (day !== today && day !== yesterday) return 'You can close only today or yesterday.';
  return null;
}

/** Dates from..to inclusive as UTC bounds of IST calendar days. Returns an error text or bounds. */
export function registerRange(
  from: string | undefined,
  to: string | undefined,
  now: Date,
): { error: string } | { start: Date; end: Date; from: string; to: string } {
  const f = from || istDateString(now);
  const t = to || f;
  let start: Date;
  let end: Date;
  try {
    start = istDayBounds(f).start;
    end = istDayBounds(t).end;
  } catch {
    return { error: 'Dates must be in YYYY-MM-DD format.' };
  }
  if (end <= start) return { error: 'The end date must be on or after the start date.' };
  if (end.getTime() - start.getTime() > MAX_REGISTER_DAYS * 24 * HOUR_MS) {
    return { error: `Pick at most ${MAX_REGISTER_DAYS} days at a time.` };
  }
  return { start, end, from: f, to: t };
}

export function reasonError(reason: string | null | undefined, min = 5): string | null {
  return (reason ?? '').trim().length < min ? `Add a short reason (at least ${min} characters).` : null;
}

// ---------------------------------------------------------------------------
// Check-in
// ---------------------------------------------------------------------------

export interface BookingTiming {
  guestName: string | null;
  checkInAt: Date;
  checkOutAt: Date;
  durationHours: number;
}

/**
 * Is `now` inside the check-in window [checkInAt − 15 min, checkInAt + grace]?
 * A reinstated booking skips the late limit (the guest has arrived) but never
 * past its check-out. Returns the desk message or null.
 */
export function checkInTimingError(b: BookingTiming, now: Date, reinstated: boolean): string | null {
  const name = b.guestName || 'The guest';
  const opensAt = new Date(b.checkInAt.getTime() - EARLY_CHECKIN_MINUTES * MINUTE_MS);
  if (now < opensAt) {
    return `${name} arrives at ${istTimeLabel(b.checkInAt)}. Check-in opens at ${istTimeLabel(opensAt)}.`;
  }
  if (now >= b.checkOutAt) {
    return 'This stay has already ended. Make a new booking instead.';
  }
  if (reinstated) return null;
  const closesAt = new Date(b.checkInAt.getTime() + noShowGraceMinutes(b.durationHours) * MINUTE_MS);
  if (now > closesAt) {
    return `Check-in for this booking closed at ${istTimeLabel(closesAt)}. Mark it as a no-show, or reinstate it if the guest has arrived.`;
  }
  return null;
}

export interface GuestDetailsInput {
  roomNumber?: string | null;
  guestIdType?: GuestIdTypeValue | null;
  guestIdLast4?: string | null;
  nationality?: string | null;
  guestCount?: number | null;
  idSeen?: boolean | null;
}

export interface GuestDetailsContext {
  requireGuestId: boolean;
  /** Most guests allowed in the room (booked guests + 1 for app bookings, capped by the room type). */
  maxGuests: number;
  /** Name of the in-house guest already given this room number, if any. */
  roomTakenBy: string | null;
}

export interface GuestDetails {
  roomNumber: string;
  guestIdType: GuestIdTypeValue | null;
  guestIdLast4: string | null;
  nationality: string;
  guestCount: number;
  formCStatus: FormCStatusValue;
}

export function trimRoomNumber(room: string | null | undefined): string {
  return (room ?? '').trim();
}

/** Most guests at check-in: booked + 1, never more than the room type's max occupancy. */
export function maxGuestsAtCheckIn(booked: number, maxOccupancy: number | null | undefined): number {
  const cap = booked + 1;
  return maxOccupancy && maxOccupancy > 0 ? Math.min(cap, Math.max(maxOccupancy, 1)) : cap;
}

/**
 * Validate the details the desk enters when a guest arrives (prototype
 * confirmCheckIn order). Foreign nationals always need a passport and get
 * Form C pending (legal duty, even if the hotel does not require an ID).
 */
export function validateGuestDetails(
  input: GuestDetailsInput,
  ctx: GuestDetailsContext,
): { error: string; conflict?: boolean } | { value: GuestDetails } {
  const room = trimRoomNumber(input.roomNumber);
  const last4 = (input.guestIdLast4 ?? '').trim();
  const nationality = (input.nationality ?? '').trim() || 'Indian';
  const foreign = !isIndianNational(nationality);
  const idType = input.guestIdType ?? null;
  const guests = Number(input.guestCount);

  if (!room) return { error: 'Enter the room number you are giving the guest.' };
  if (room.length > 20) return { error: 'Room numbers can be at most 20 characters.' };
  if (ctx.roomTakenBy) {
    return { error: `Room ${room} is occupied by ${ctx.roomTakenBy}. Pick another room.`, conflict: true };
  }
  if ((ctx.requireGuestId || last4) && !/^\d{4}$/.test(last4)) {
    return { error: 'Enter the last 4 digits of the ID (numbers only).' };
  }
  if (ctx.requireGuestId && !idType) return { error: 'Pick the type of ID the guest showed.' };
  if (foreign && idType !== 'passport') return { error: 'Foreign guests must show a passport.' };
  if (ctx.requireGuestId && input.idSeen !== true) return { error: 'Confirm you have seen the original ID.' };
  if (nationality.length > 60) return { error: 'Nationality can be at most 60 characters.' };
  if (!Number.isInteger(guests) || guests < 1 || guests > ctx.maxGuests) {
    return { error: `Adults must be between 1 and ${ctx.maxGuests}.` };
  }
  return {
    value: {
      roomNumber: room,
      guestIdType: idType,
      guestIdLast4: last4 || null,
      nationality: foreign ? nationality : 'Indian',
      guestCount: guests,
      formCStatus: foreign ? 'pending' : 'not_needed',
    },
  };
}

/**
 * " · ID recorded: Aadhaar" when an ID was recorded, else "". History rows
 * never carry the digits (security review M1): only the decrypting booking
 * views show "••1234".
 */
export function idRecordedLabel(d: Pick<GuestDetails, 'guestIdType' | 'guestIdLast4'>): string {
  return d.guestIdLast4 || d.guestIdType ? ` · ID recorded: ${idLabel(d.guestIdType)}` : '';
}

/** History line for a check-in: "Checked in · room 104 · ID recorded: Aadhaar". */
export function checkInHistory(d: GuestDetails): string {
  return `Checked in · room ${d.roomNumber}${idRecordedLabel(d)}`;
}

// ---------------------------------------------------------------------------
// Check-out, no-show
// ---------------------------------------------------------------------------

/** Message asking the desk to confirm an early check-out, or null when none is needed. */
export function earlyCheckoutMessage(guestName: string | null, checkOutAt: Date, now: Date): string | null {
  const leftMin = (checkOutAt.getTime() - now.getTime()) / MINUTE_MS;
  if (leftMin <= EARLY_CHECKOUT_CONFIRM_MINUTES) return null;
  return `${guestName || 'The guest'} is booked until ${istTimeLabel(checkOutAt)} (${durationText(leftMin)} left). No refund is given for unused hours.`;
}

export function isOverdue(checkOutAt: Date, now: Date): boolean {
  return now.getTime() > checkOutAt.getTime() + CHECKOUT_GRACE_MINUTES * MINUTE_MS;
}

export function checkoutHistory(checkOutAt: Date, now: Date): string {
  if (isOverdue(checkOutAt, now)) {
    return `Checked out (overdue ${durationText((now.getTime() - checkOutAt.getTime()) / MINUTE_MS)})`;
  }
  if (now.getTime() < checkOutAt.getTime() - EARLY_CHECKOUT_CONFIRM_MINUTES * MINUTE_MS) {
    return `Checked out early (${durationText((checkOutAt.getTime() - now.getTime()) / MINUTE_MS)} unused)`;
  }
  return 'Checked out';
}

export function noShowTooEarlyMessage(checkInAt: Date, now: Date): string | null {
  return now < checkInAt
    ? `You can mark a no-show only after the check-in time (${istTimeLabel(checkInAt)}).`
    : null;
}

// ---------------------------------------------------------------------------
// Walk-ins, notes, Form C, rooms
// ---------------------------------------------------------------------------

export function stayHoursError(hours: number, minHours: number, maxHours: number): string | null {
  if (!Number.isInteger(hours) || hours < minHours || hours > maxHours) {
    return `Pick a stay of ${minHours} to ${maxHours} hours.`;
  }
  return null;
}

export interface WalkInGuestInput {
  guestName?: string | null;
  guestPhone?: string | null;
  payment?: { method?: string | null; reference?: string | null } | null;
}

export function validateWalkInGuest(
  input: WalkInGuestInput,
): { error: string } | { value: { guestName: string; guestPhone: string; method: DeskPaymentMethodValue; reference: string | null } } {
  const name = (input.guestName ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2) return { error: 'Enter the guest’s name.' };
  if (name.length > 120) return { error: 'The guest’s name can be at most 120 characters.' };
  const phone = normalisePhone(input.guestPhone);
  if (!isIndianMobile(phone)) return { error: 'Enter a 10-digit Indian mobile number.' };
  const method = input.payment?.method as DeskPaymentMethodValue | undefined;
  if (!method || !DESK_PAYMENT_METHODS.includes(method)) {
    return { error: 'Pick how the guest paid: cash, the hotel’s UPI or the hotel’s card machine.' };
  }
  const reference = (input.payment?.reference ?? '').trim();
  if (reference.length > 80) return { error: 'The payment reference can be at most 80 characters.' };
  return { value: { guestName: name, guestPhone: phone, method, reference: reference || null } };
}

export function noteError(text: string | null | undefined, category: string | null | undefined): string | null {
  if (!category || !NOTE_CATEGORIES.includes(category as NoteCategoryValue)) return 'Pick a note type.';
  const t = (text ?? '').trim();
  if (t.length < 5) return 'Write a short note (at least 5 characters).';
  if (t.length > 1000) return 'Notes can be at most 1,000 characters.';
  return null;
}

/** Normalised Form C acknowledgement number, or an error. */
export function normaliseFormCRef(raw: string | null | undefined): { error: string } | { value: string } {
  const r = (raw ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{6,60}$/.test(r)) {
    return { error: 'Enter the reference number from the FRRO portal (6+ letters or digits).' };
  }
  return { value: r };
}

export function outOfOrderError(
  count: number,
  reason: string | null | undefined,
  totalRooms: number,
  bookedPeakFromNow: number,
): { error: string; conflict?: boolean } | null {
  if (!Number.isInteger(count) || count < 0 || count > totalRooms) return { error: `Enter 0 to ${totalRooms}.` };
  if (totalRooms - count < bookedPeakFromNow) {
    return {
      error: `Only ${Math.max(0, totalRooms - bookedPeakFromNow)} can be taken out now — up to ${bookedPeakFromNow} are booked at the same time from now on.`,
      conflict: true,
    };
  }
  if (count > 0 && (reason ?? '').trim().length < 3) return { error: 'Add a reason, e.g. "AC repair".' };
  if ((reason ?? '').trim().length > 200) return { error: 'The reason can be at most 200 characters.' };
  return null;
}

export function pauseBlockedMessage(typeName: string, activeCount: number): string | null {
  return activeCount > 0
    ? `Can’t stop selling ${typeName}: ${activeCount} guest${activeCount === 1 ? '' : 's'} booked or in house. Wait until they check out.`
    : null;
}

export function reinstateOverbookMessage(typeName: string, checkOutAt: Date): string {
  return `No ${typeName} is free until ${istTimeLabel(checkOutAt)}. Reinstating would overbook.`;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/** Desk search terms; null when the query is too short (prototype findIn). */
export function parseSearch(q: string | null | undefined): { text: string; digits: string } | null {
  const text = (q ?? '').trim();
  if (text.replace(/[\s+]/g, '').length < 2) return null;
  return { text: text.slice(0, 60), digits: text.replace(/\D/g, '') };
}

// ---------------------------------------------------------------------------
// Money: ledger legs and shift totals
// ---------------------------------------------------------------------------

export type DeskLedgerAccount = 'hotel_collected' | 'owner_payable' | 'platform_commission';
export type LedgerDirectionValue = 'debit' | 'credit';

export interface DeskLeg {
  account: DeskLedgerAccount;
  direction: LedgerDirectionValue;
  amountPaise: number;
  memo: string;
}

export const WALK_IN_COMMISSION_MEMO = 'walk_in_commission';

export const DESK_SETTLED_MEMO = 'settled_at_desk';

/**
 * Ledger legs for money taken at the desk (plan §6, CTO review): the hotel
 * takes the money (debit hotel_collected), the sale is the hotel's own
 * including GST (credit owner_payable) — and because the hotel ALREADY HOLDS
 * that money, a settling pair (debit owner_payable, credit hotel_collected,
 * memo settled_at_desk) closes it at once, so owner_payable is never inflated
 * by money the platform will not pay out. What remains is only the walk-in
 * commission the owner owes (debit owner_payable, credit platform_commission,
 * memo walk_in_commission) — a receivable netted from a later payout (TODO in
 * payouts while walkInCommissionPct is 0). Zero legs are dropped; the set
 * always balances.
 */
export function deskSaleLegs(basePaise: number, gstPaise: number, commissionPaise: number, what: string): DeskLeg[] {
  const total = basePaise + gstPaise;
  const legs: DeskLeg[] = [
    { account: 'hotel_collected', direction: 'debit', amountPaise: total, memo: `${what}: paid at the desk, held by the hotel` },
    { account: 'owner_payable', direction: 'credit', amountPaise: total, memo: `${what}: hotel’s own sale incl. GST` },
    { account: 'owner_payable', direction: 'debit', amountPaise: total, memo: DESK_SETTLED_MEMO },
    { account: 'hotel_collected', direction: 'credit', amountPaise: total, memo: DESK_SETTLED_MEMO },
  ];
  if (commissionPaise > 0) {
    legs.push(
      { account: 'owner_payable', direction: 'debit', amountPaise: commissionPaise, memo: WALK_IN_COMMISSION_MEMO },
      { account: 'platform_commission', direction: 'credit', amountPaise: commissionPaise, memo: WALK_IN_COMMISSION_MEMO },
    );
  }
  return legs.filter((l) => l.amountPaise > 0);
}

export interface PostedLeg {
  account: string;
  direction: string;
  amountPaise: number;
}

/** Legs that undo every posted leg (netted per account). Empty when nothing is left to undo. */
export function reversalLegs(entries: PostedLeg[], memo: string): DeskLeg[] {
  const net = new Map<string, number>(); // debit − credit
  for (const e of entries) {
    const signed = e.direction === 'debit' ? e.amountPaise : -e.amountPaise;
    net.set(e.account, (net.get(e.account) ?? 0) + signed);
  }
  const legs: DeskLeg[] = [];
  for (const [account, amount] of net) {
    if (amount === 0) continue;
    legs.push({
      account: account as DeskLedgerAccount,
      direction: amount > 0 ? 'credit' : 'debit',
      amountPaise: Math.abs(amount),
      memo,
    });
  }
  return legs;
}

export function legsBalance(legs: Array<{ direction: string; amountPaise: number }>): boolean {
  let d = 0;
  let c = 0;
  for (const l of legs) {
    if (l.direction === 'debit') d += l.amountPaise;
    else c += l.amountPaise;
  }
  return d === c;
}

export interface DeskTotals {
  cashPaise: number;
  upiPaise: number;
  cardPaise: number;
  totalPaise: number;
}

/** Cash / hotel UPI / hotel card totals (refund rows are negative and net out). */
export function deskTotals(payments: Array<{ method: string; amountPaise: number }>): DeskTotals {
  const t: DeskTotals = { cashPaise: 0, upiPaise: 0, cardPaise: 0, totalPaise: 0 };
  for (const p of payments) {
    if (p.method === 'cash') t.cashPaise += p.amountPaise;
    else if (p.method === 'hotel_upi') t.upiPaise += p.amountPaise;
    else if (p.method === 'hotel_card') t.cardPaise += p.amountPaise;
    t.totalPaise += p.amountPaise;
  }
  return t;
}

// ---------------------------------------------------------------------------
// Capacity views
// ---------------------------------------------------------------------------

/** Rooms in use at one instant. */
export function inUseAt(intervals: Interval[], at: Date): number {
  return peakConcurrent(intervals, at, new Date(at.getTime() + 1));
}

/** Free rooms per hour (the PEAK in use during each hour) for a timeline. */
export function hourBuckets(intervals: Interval[], sellable: number, from: Date, hours = 24): Array<{ at: string; free: number }> {
  const out: Array<{ at: string; free: number }> = [];
  for (let i = 0; i < hours; i += 1) {
    const s = new Date(from.getTime() + i * HOUR_MS);
    const e = new Date(s.getTime() + HOUR_MS);
    out.push({ at: s.toISOString(), free: Math.max(0, sellable - peakConcurrent(intervals, s, e)) });
  }
  return out;
}
