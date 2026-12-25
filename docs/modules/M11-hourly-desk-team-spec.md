# M11 — Per-hour pricing, desk flows, team and multi-property (contract)

Source of truth for the server teams and the portal team. Decisions: Naga, Dec 24–25, 2026
(see /mnt/project-files/ezyhotels/hourly-slot-plan.md). Money in integer paise. Times stored UTC,
shown and validated in IST (+05:30). `{O}` = property OWNER, `{M}` = property MANAGER
(STAFF = same as MANAGER for now). ADMIN / SUPER_ADMIN pass every property-role check (existing guard).
All responses keep the existing envelope from the global interceptor/filter.

## Rules (locked)
- Price for H hours (hotel min ≤ H < 24): `min(H × hourly, day)`. H ≥ 24: `days × day + min(extra × hourly, day)`.
- Hotel minimum stay 1, 2 or 3 h (`Property.minBookingHours`, empty = 3). Longest stay 7 days (`PlatformSettings.maxStayDays`).
- Hourly ₹100–₹5,000; day price ≥ 4 × hourly (`PlatformSettings`). Room types fixed: ac, nonac, suite, dorm.
- App check-in only on :00 / :30, inside `checkinFrom`–`checkinTo` IST (default 06:00–22:00) unless `nightDesk`.
- Desk (walk-in) check-in is "now", rounded to the minute, any time (staff are there).
- Cleaning buffer per property (15/30/45/60, default 30): `blockedUntil = checkOutAt + buffer`; every capacity check uses `[checkInAt, blockedUntil)` and the PEAK concurrent count (`capacity.ts`), under a per-room-type advisory lock.
- Sellable rooms = count − outOfOrderCount, 0 when paused.
- Grace 15 min after check-out, then the desk OFFERS extra hours. Never auto-charge.
- Walk-ins: no commission at launch (`walkInCommissionPct` = 0); flag a walk-in when the same phone booked that property in the app in the past 24 h.
- Desk payments: cash, hotel_upi, hotel_card. Money stays with the hotel → ledger `hotel_collected`; payouts exclude it.
- GST: configurable slab (≤ ₹7,500/day → 5 %, above → 18 %, basis `room_day_price` default). Rate saved per booking (`gstRatePct`, `pricingSnapshot`).
- Refunds unchanged (under 24 h: full if ≥ 2 h before check-in else none; 24 h+: full if ≥ 24 h before else 50 %). Owner/manager "Cancel and refund" refunds in full.
- Unpaid app bookings hold the room 10 min for stays under 24 h (`shortStayHoldMinutes`), 30 min otherwise. No-show after 15 min for stays under 3 h, 30 min otherwise.
- Guest ID: only type + LAST 4 digits (encrypted with EncryptionService) + nationality. Foreign nationals must show a passport; `formCStatus = pending` until the desk enters the acknowledgement number. Ezyhotels never files Form C.
- Room numbers are typed at check-in; a room number can't be given to two in-house guests at one property.

## Pricing
- `POST /pricing/preview` (JWT, any role) `{ hourlyRatePaise?, fulldayRatePaise?, hours: number[] (≤ 10) , minBookingHours? }` → `{ errors: string[], capFromHours, quotes: Quote[] }` (owner editor preview before saving).
- `POST /public/properties/:propertyId/quote` (public) `{ roomTypeId, hours }` → `Quote` (+ `minHours`, `maxHours`).
- `GET /public/properties/:propertyId/availability?roomTypeId&date=YYYY-MM-DD` (public) → `{ date, roomTypeId, minHours, maxHours, slots: [{ startAt, label, maxHours, fromPricePaise }] }` (30-min steps inside the check-in window, longest stay that fits).
- `Quote` = `{ hours, fullDays, extraHours, basePaise, capApplied, label, gstRatePct, gstPaise, totalPaise, commissionPct, commissionPaise, ownerEarningsPaise, capFromHours }`.

## App booking changes (`POST /bookings`)
- `durationHours` 1–168, `bookingType` optional and derived (< 24 h hourly, else fullday). Old clients sending `fullday` with no hours get 24.
- Guest self check-in/out is removed (QA, Dec 25): `POST /bookings/:id/check-in` and `/check-out` accept only the property's OWNER/MANAGER/STAFF or an admin; the booking's guest gets 403 "Check-in happens at the hotel desk. Show your booking QR code at the front desk." **Guest app:** drop the self check-in/out buttons and show the QR for the desk to scan. The portal uses the desk routes below (they also record the room number and guest ID).
- New guest extension: `POST /bookings/:id/extend/quote {hours}` → ExtensionQuote + `available`; `POST /bookings/:id/extend/order {hours}` → gateway order; `POST /bookings/:id/extend/verify {orderId, paymentId, signature}` → applies the extension, posts ledger.

## Me and team
- `GET /me/properties` (JWT) → `[{ id, name, city, status, role, submissionRef, isActive }]` — every property the user has a role on (owner's own properties too).
- `GET /owner/properties/:pid/team` {O} → `{ members: [{ userId, name, phone, email, role, joinedAt }], invites: [{ id, name, phone, email, role, status, expiresAt, createdAt }] }`.
- `POST /owner/properties/:pid/team/invites` {O} `{ name, phone (10 digits), email?, role: MANAGER|STAFF }` → `{ invite, code }`. The 8-char code is shown once; stored hashed; expires in 7 days.
- `DELETE /owner/properties/:pid/team/invites/:inviteId` {O} → revoke.
- `DELETE /owner/properties/:pid/team/members/:userId` {O} → remove a manager/staff (never an OWNER, never yourself).
- `POST /team/invites/accept` (JWT) `{ code }` → attaches the role when the logged-in user's phone matches the invite.
- `POST /auth/team-invite/register` (public, throttled) `{ code, verificationToken, name, email, password }` → new manager account (phone from the OTP verification token must match the invite) + role + tokens, same shape as `/auth/register`.

## Manager access (server-enforced)
| Area | Owner | Manager |
|---|---|---|
| Desk (today, search, scan, check-in/out, walk-in, no-show, reinstate, notes, Form C, extend, handover, day close, register, timeline, free rooms) | ✓ | ✓ |
| Bookings list/detail, cancel and refund | ✓ | ✓ |
| Availability, room out-of-order | ✓ | ✓ |
| Room prices, counts, pause | ✓ | — |
| Reviews reply, disputes respond | ✓ | ✓ |
| Dashboard | ✓ | ✓ (revenue fields null unless `managersSeeRevenue`) |
| Analytics, payouts (`GET /owner/payouts` is 403 for an account that owns no property), team, settings, onboarding | ✓ | — |

## Owner / desk endpoints (prefix `/owner/properties/:propertyId`)
- `GET settings` / `PATCH settings` {O}: existing fields + `cleaningBufferMinutes (15|30|45|60)`, `checkinFrom`, `checkinTo` (HH:MM), `nightDesk`, `requireGuestId`, `managersSeeRevenue`, `couplesWelcome`, `localIdAccepted`, `minGuestAge (18–25)`, `dailyReportEmail`, `whatsappAlerts`, `minBookingHours (1|2|3)`.
- `PATCH rooms/:roomId` {O}: rate rules via `validateRates`; lowering `count` below the peak of future active bookings → 409 `{ message, clashes: [{ bookingRef, checkInAt, checkOutAt }] }`.
- `PATCH rooms/:roomId/out-of-order` {O,M} `{ count, reason? }` (count ≤ room count; reason required when count > 0).
- `PATCH rooms/:roomId/pause` {O} `{ paused }`.
- `GET bookings?status&source&q&date&page&limit` {O,M}; `GET bookings/:bookingId` {O,M} → booking + `roomTypeName`, `guestIdMasked` ("••1234"), `notes[]`, `activity[]`, `extensions[]`, `deskPayments[]`, `stayLabel` ("5 h", "1 day + 2 h"), flags.
- `POST desk/scan` {O,M} `{ qrCode }` → `{ booking }` or 409 with a plain message (other property, already used, too early, unpaid).
- `POST bookings/:id/check-in` {O,M} `{ qrCode?, roomNumber, guestIdType, guestIdLast4?, nationality, guestCount, idSeen }`.
- `POST bookings/:id/check-out` {O,M} `{ early?: boolean }` (409 `early_checkout` unless `early` when more than 15 min remain; no refund for unused hours).
- `POST bookings/:id/no-show` {O,M} `{ reason? }`; `POST bookings/:id/reinstate` {O,M} `{ reason (≥ 5 chars) }` (capacity re-checked).
- `POST bookings/:id/cancel` {O,M} `{ reason (≥ 5 chars) }` → full refund for app bookings (gateway refund stays a TODO in sandbox), ledger reversal for walk-ins.
- `POST bookings/:id/notes` {O,M} `{ category: request|complaint|damage|lost_item|police|other, text }`.
- `PATCH bookings/:id/form-c` {O,M} `{ formCRef }` → `formCStatus = filed`.
- `POST bookings/:id/extend/quote` {O,M} `{ hours }`; `POST bookings/:id/extend` {O,M} `{ hours, payment: { method, reference? } }` → BookingExtension + DeskPayment + ledger.
- `GET desk/today` {O,M} → `{ now, businessDate, arrivals[], inHouse[], departures[], overdue[], noShows[], attention[], formCDue, freeNow: [{ roomTypeId, type, sellable, inUse, free }], latestHandover, counts, revenueTodayPaise|null }`.
- `GET desk/search?q=` {O,M} → up to 10 bookings by ref, name, or phone digits (last 4 OK).
- `GET desk/free-rooms?hours=&from=` {O,M} → `[{ roomTypeId, type, sellable, free, available: boolean, quote }]` (from defaults to now).
- `POST desk/walk-ins` {O,M} `{ roomTypeId, hours, guestName, guestPhone, guestCount, guestIdType, guestIdLast4?, nationality, idSeen, roomNumber, payment: { method, reference? } }` → booking `checked_in`, `source = walk_in`. The desk can't type a price.
- `GET desk/timeline?date=` {O,M} → `{ date, window: { from, to } (6 AM → 6 AM IST), roomTypes: [{ roomTypeId, type, count, outOfOrder, paused, hours: [{ at, free }], bookings: [{ id, ref, guestName, start, end, blockedUntil, status, roomNumber }] }] }`.
- `GET desk/handover` {O,M} → `{ latest, myActions[] }`; `POST desk/handover` {O,M} `{ text }` (cash/UPI/card totals for the shift computed by the server); `POST desk/handover/:id/ack` {O,M}.
- `GET desk/day-close?date=` {O,M} → preview `{ date, closed, closedBy, closedAt, totals: { checkIns, checkOuts, noShows, walkIns, cancellations, deskCashPaise, deskUpiPaise, deskCardPaise, appRevenuePaise|null }, openItems: { inHouse, overdue, formCPending } }`; `POST desk/day-close` {O,M} `{ date }` (409 if already closed).
- `GET desk/guest-register?from=&to=` {O,M} → rows `{ bookingRef, guestName, guestPhone, roomNumber, checkedInAt, checkedOutAt, guestIdType, guestIdMasked, nationality, formCStatus, formCRef, source }`.

## Uploads (security fix)
- `POST /uploads/presign` (JWT, property OWNER or the draft's owner) `{ propertyId, kind: photo|document, fileName, contentType, size }` → `{ uploadUrl, url, key }`. Photos: jpeg/png/webp ≤ 5 MB. Documents: pdf/jpeg/png ≤ 10 MB.
- `PUT /uploads/put/:token` (signed, 10-min HMAC token binding key + content type + max size) raw body.
- Photos are public at `/uploads/photos/...`. Documents are NEVER served statically: `GET /uploads/documents/:propertyId/:file` needs JWT + property OWNER/MANAGER of that property or ADMIN/SUPER_ADMIN. The portal fetches them with the bearer token.

## Rate limits
- `default` (200/min per IP per route) applies everywhere. `strict` (10/min) and `upload` (20/h) apply ONLY on routes that declare them with `@Throttle` (TestAwareThrottlerGuard), so desk staff sharing one hotel IP are not limited to 10 writes a minute.

## Payments
- Production refuses to boot when `PAYMENT_PROVIDER` is unset or `sandbox`; `/payment/simulate` is 404 in production.
