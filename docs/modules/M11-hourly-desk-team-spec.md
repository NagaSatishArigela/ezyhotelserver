# M11 — Per-hour pricing, desk flows, team and multi-property (contract)

Source of truth for the server teams and the portal team. Decisions: Naga, Dec 24–25, 2026
(see /mnt/project-files/ezyhotels/hourly-slot-plan.md). Money in integer paise. Times stored UTC,
shown and validated in IST (+05:30). `{O}` = property OWNER, `{M}` = property MANAGER, `{S}` = STAFF
(STAFF = MANAGER for everything except money: see "Money actions" — M11b, Dec 25).
ADMIN / SUPER_ADMIN pass every property-role check (existing guard).
All responses keep the existing envelope from the global interceptor/filter.
**M11b (Dec 25, CTO + security review fixes)** changes are folded in below and listed in
"M11b changes for the portal" at the end.

## Rules (locked)
- Price for H hours (hotel min ≤ H < 24): `min(H × hourly, day)`. H ≥ 24: `days × day + min(extra × hourly, day)`.
- Hotel minimum stay 1, 2 or 3 h (`Property.minBookingHours`, empty = 3). Longest stay 7 days (`PlatformSettings.maxStayDays`).
- Hourly ₹100–₹5,000; day price ≥ 4 × hourly (`PlatformSettings`). Room types fixed: ac, nonac, suite, dorm.
- App check-in only on :00 / :30, inside `checkinFrom`–`checkinTo` IST (default 06:00–22:00) unless `nightDesk`.
- Desk (walk-in) check-in is "now", rounded to the minute, any time (staff are there).
- Cleaning buffer per property (15/30/45/60, default 30): `blockedUntil = checkOutAt + buffer`; every capacity check uses `[checkInAt, blockedUntil)` and the PEAK concurrent count (`capacity.ts`), under a per-room-type advisory lock.
- Sellable rooms = count − outOfOrderCount, 0 when paused.
- Grace 15 min after check-out, then the desk OFFERS extra hours. Never auto-charge.
- Extensions (app, desk and admin) cost `price(new total hours) − alreadyChargedBase`, where alreadyChargedBase = `baseAmountPaise` (original stay + app extensions, which fold in) + every desk extension + every admin extension (collected or not). Priced at the hourly/day rates saved on the booking's `pricingSnapshot` (an owner changing prices mid-stay doesn't change extra hours); the room's current rates only when there is no snapshot. GST at the booking's saved rate.
- Walk-ins: no commission at launch (`walkInCommissionPct` = 0, and the super-admin setting is capped at 0 until payouts net it); flag a walk-in when the same phone booked that property in the app in the past 24 h. Misuse flags are shown to owners/admins only.
- Without `nightDesk`, the app check-in window must sit inside 06:00–22:00 IST (`checkinFrom` ≥ 06:00, `checkinTo` ≤ 22:00, from before to); settings refuse anything else (400), also when turning nightDesk off.
- Nationality "Indian", "India", "IN", "IND", "Bharat", "Bharatiya" (any case) = Indian; stored as "Indian".
- Day close only for today's or yesterday's business day (6 AM → 6 AM IST); 400 otherwise.
- A room type that is full (or lost a race for its last room): 409 "No rooms of this type are free at that time. Please pick another time."
- Capacity sections take the room-type advisory lock FIRST and read after it, in READ COMMITTED transactions (maxWait 5 s, timeout 10 s). A transaction that can't start or finish in time → 409 "The system is busy right now. Please try again in a moment." A room number can be held by one in-house guest per property (partial unique index, migration `20261225010000_m11b_review_fixes`) → 409 "Room X is occupied …".
- Desk payments: cash, hotel_upi, hotel_card. Money stays with the hotel → ledger `hotel_collected` Dr / `owner_payable` Cr, immediately settled by `owner_payable` Dr / `hotel_collected` Cr (memo `settled_at_desk`), so the platform's owner_payable is never inflated by money the hotel holds; only a walk-in commission receivable (memo `walk_in_commission`) would remain if the rate were above 0. Payouts exclude desk money.
- Refunds of online payments (guest cancel, desk cancel, admin cancel / void / refund) post legs mirroring the capture, scaled to the refunded share, memo `refund_due`: guest_clearing Cr, owner_payable / platform_commission / gst_payable Dr. The gateway refund itself is still a TODO (sandbox). Walk-in cancels reverse what is left of the walk-in's desk legs (after settling, only a commission).
- GST: configurable slab (≤ ₹7,500/day → 5 %, above → 18 %, basis `room_day_price` default). Rate saved per booking (`gstRatePct`, `pricingSnapshot`).
- Refunds unchanged (under 24 h: full if ≥ 2 h before check-in else none; 24 h+: full if ≥ 24 h before else 50 %). Owner/manager "Cancel and refund" refunds in full. Every refund creates an owner notification "Refund issued … by <name> (<role>)".
- Unpaid app bookings hold the room 10 min for stays under 24 h (`shortStayHoldMinutes`), 30 min otherwise. No-show after 15 min for stays under 3 h, 30 min otherwise.
- Guest ID: only type + LAST 4 digits (encrypted with EncryptionService) + nationality. History rows never carry the digits ("ID recorded: Aadhaar"); only the decrypting views (check-in response, scan, booking detail, guest register) show `guestIdMasked` "••1234". Foreign nationals must show a passport; `formCStatus = pending` until the desk enters the acknowledgement number. Ezyhotels never files Form C.
- Room numbers are typed at check-in; a room number can't be given to two in-house guests at one property.

## Pricing
- `POST /pricing/preview` (JWT, any role) `{ hourlyRatePaise?, fulldayRatePaise?, hours: number[] (≤ 10) , minBookingHours? }` → `{ errors: string[], capFromHours, quotes: Quote[] }` (owner editor preview before saving).
- `POST /public/properties/:propertyId/quote` (public) `{ roomTypeId, hours }` → `Quote` (+ `minHours`, `maxHours`).
- `GET /public/properties/:propertyId/availability?roomTypeId&date=YYYY-MM-DD` (public) → `{ date, roomTypeId, minHours, maxHours, slots: [{ startAt, label, maxHours, fromPricePaise }] }` (30-min steps inside the check-in window, longest stay that fits — binary search).
- Legacy `GET /properties/:propertyId/availability?roomTypeId&date` (public, M11b): approved + active properties only (404 otherwise) → `{ roomTypeId, date, totalRooms, sellableRooms, hours: [{ at, free }] }` (24 IST hours; `free` = rooms free for the whole hour). `bookedIntervals` is gone (it exposed other guests' times).
- `Quote` = `{ hours, fullDays, extraHours, basePaise, capApplied, label, gstRatePct, gstPaise, totalPaise, commissionPct, commissionPaise, ownerEarningsPaise, capFromHours }`.

## App booking changes (`POST /bookings`)
- `durationHours` 1–168, `bookingType` optional and derived (< 24 h hourly, else fullday). Old clients sending `fullday` with no hours get 24.
- Guest self check-in/out is removed (QA, Dec 25): `POST /bookings/:id/check-in` and `/check-out` accept only the property's OWNER/MANAGER/STAFF or an admin; the booking's guest gets 403 "Check-in happens at the hotel desk. Show your booking QR code at the front desk." **Guest app:** drop the self check-in/out buttons and show the QR for the desk to scan. The portal uses the desk routes below (they also record the room number and guest ID).
- New guest extension: `POST /bookings/:id/extend/quote {hours}` → ExtensionQuote + `available`; `POST /bookings/:id/extend/order {hours}` → gateway order; `POST /bookings/:id/extend/verify {orderId, paymentId, signature}` → applies the extension, posts ledger.
- Guest booking shape (M11b) for every `/bookings` route and `GET /me/bookings` items — explicit fields: `id, bookingRef, propertyId, roomTypeId, guestId, source, bookingType, status, paymentStatus, checkInAt, checkOutAt, blockedUntil, durationHours, fullDays, extraHours, guestCount, guestName, guestPhone, guestEmail, specialRequests, roomNumber, gstRatePct (number), baseAmountPaise, gstAmountPaise, totalAmountPaise, refundAmountPaise, extensionAmountPaise, checkedInAt, checkedOutAt, cancelledAt, cancelReason, noShowAt, voidedAt, voidReason, createdAt, updatedAt` + `qrCode` ONLY for the booking's own guest. Never: ID ciphertext/type, nationality, flags, staff ids, ownerId, platformFeePaise, pricingSnapshot, paymentRef, cancelledBy. `GET /bookings/:id` by the property owner or an admin has no `qrCode`.
- Sandbox payments (M5): the sandbox gateway and `POST /bookings/:id/payment/simulate`, `/extend/simulate` work only with NODE_ENV development/test, or `ALLOW_SANDBOX_PAYMENTS=true` outside production (404 otherwise; never in production). Outside development/test `SANDBOX_PAYMENT_SECRET` must be set and not the built-in default (boot refuses).

## Me and team
- `GET /me/properties` (JWT) → `[{ id, name, city, status, role, submissionRef, isActive }]` — every property the user has a role on (owner's own properties too).
- `GET /owner/properties/:pid/team` {O} → `{ members: [{ userId, name, phone, email, role, joinedAt }], invites: [{ id, name, phone, email, role, status, expiresAt, createdAt }] }`.
- `POST /owner/properties/:pid/team/invites` {O} `{ name, phone (10 digits), email?, role: MANAGER|STAFF }` → `{ invite, code }`. The 8-char code is shown once; stored hashed; expires in 7 days.
- `DELETE /owner/properties/:pid/team/invites/:inviteId` {O} → revoke.
- `DELETE /owner/properties/:pid/team/members/:userId` {O} → remove a manager/staff (never an OWNER, never yourself).
- `POST /team/invites/accept` (JWT) `{ code }` → attaches the role when the logged-in user's phone matches the invite. Response: `{ property: MyPropertyView }` = `{ property: { id, name, city, status, role, submissionRef, isActive } }` (the same row `GET /me/properties` returns).
- `POST /auth/team-invite/register` (public, throttled) `{ code, verificationToken, name, email, password }` → new manager account (phone from the OTP verification token must match the invite) + role + tokens, same shape as `/auth/register`.

## Manager access (server-enforced)
| Area | Owner | Manager | Staff |
|---|---|---|---|
| Desk (today, search, scan, check-in/out, walk-in, no-show, reinstate, notes, Form C, extend, collect, handover, day close, register, timeline, free rooms) | ✓ | ✓ | ✓ |
| Bookings list/detail | ✓ | ✓ | ✓ |
| Cancel and refund (M11b, security H2) | ✓ anytime | app booking only before its check-in time; walk-in only within 15 min of creating it | — (403) |
| KYC documents (`GET /uploads/documents/...`) | ✓ | — | — |
| Availability, room out-of-order | ✓ | ✓ | ✓ |
| Room prices, counts, pause | ✓ | — | — |
| Reviews reply, disputes respond | ✓ | ✓ | ✓ |
| Dashboard and every desk booking view | ✓ | money fields null unless `managersSeeRevenue` | same as manager |
| Misuse flags (flagType, flagNotes, attention "flagged") | ✓ | — | — |
| Analytics, payouts (`GET /owner/payouts` is 403 for an account that owns no property), team, settings, onboarding | ✓ | — | — |

## Owner / desk endpoints (prefix `/owner/properties/:propertyId`)
- `GET settings` / `PATCH settings` {O}: existing fields + `cleaningBufferMinutes (15|30|45|60)`, `checkinFrom`, `checkinTo` (HH:MM), `nightDesk`, `requireGuestId`, `managersSeeRevenue`, `couplesWelcome`, `localIdAccepted`, `minGuestAge (18–25)`, `dailyReportEmail`, `whatsappAlerts`, `minBookingHours (1|2|3)`.
- `PATCH rooms/:roomId` {O}: rate rules via `validateRates`; lowering `count` so that `count − outOfOrderCount` is below the peak of stays still holding a room (pending, confirmed, in house, and completed stays inside their cleaning buffer) → 409 `{ message, peak, clashes: [{ bookingRef, checkInAt, checkOutAt }] }`.
- `PATCH rooms/:roomId/out-of-order` {O,M,S} `{ count, reason? }` (count ≤ room count; reason required when count > 0); refused (409) when `count − newOutOfOrder` is below the peak of ALL future bookings (not just the next 3 hours).
- `PATCH rooms/:roomId/pause` {O} `{ paused }`.
- **Desk booking view** (every desk response that returns a booking: today rows, search, scan, list, detail, dashboard `recent`, check-in/out, no-show, reinstate, cancel, Form C, extend `.booking`, walk-in, collect `.booking`) — built by one mapper, explicit fields only:
  `id, bookingRef, propertyId, roomTypeId, roomTypeName, source, bookingType, status, paymentStatus, paymentMethod ('cash'|'hotel_upi'|'hotel_card'|'online'|null), checkInAt, checkOutAt, blockedUntil, durationHours, fullDays, extraHours, stayLabel, guestCount, guestName, guestPhone, guestEmail, specialRequests, roomNumber, guestIdType, guestIdMasked? (decrypting views only), nationality, formCStatus, formCRef, checkedInAt, checkedOutAt, noShowAt, cancelledAt, cancelledBy ('guest'|'hotel'|'admin'|'system'|null), cancelReason, voidedAt, voidReason, gstRatePct (number), baseAmountPaise, gstAmountPaise, platformFeePaise, totalAmountPaise, refundAmountPaise, extensionAmountPaise, pricingSnapshot?, amountDuePaise, isFlagged, flagType, flagNotes, canCheckIn, lateMinutes, overdueMinutes, allowedActions[], canCancel, createdAt, updatedAt`.
  - Caller not owner/admin and `managersSeeRevenue` off → the six money fields are `null` and `pricingSnapshot` is absent. `amountDuePaise` and the walk-in `quote` are always shown.
  - `isFlagged/flagType/flagNotes` only for owners/admins (others get false/null).
  - `allowedActions` ⊆ `check_in, check_out, extend, no_show, reinstate, cancel, collect, note, form_c` for this caller now (hide the other buttons); `canCancel` = includes `cancel`.
  - Never: `qrCode`, `guestIdLast4Encrypted`, `guestId`, `ownerId`, `createdByUserId`, `checkedInByUserId`, `checkedOutByUserId`, `paymentRef`.
- `GET bookings?status&source&q&date&page&limit` {O,M,S} → `{ items: DeskBookingView[], total, page, limit }`; `GET bookings/:bookingId` {O,M,S} → DeskBookingView (with `guestIdMasked`) + `notes[]`, `activity[]`, `extensions[] ({ id, oldCheckOutAt, newCheckOutAt, hoursAdded, amountPaise, gstPaise, actor, reason, createdAt })`, `deskPayments[]`, `flags` (owner/admin only, else all false/null).
- `POST desk/scan` {O,M} `{ qrCode }` → `{ booking }` or 409 with a plain message (other property, already used, too early, unpaid).
- `POST bookings/:id/check-in` {O,M} `{ qrCode?, roomNumber, guestIdType, guestIdLast4?, nationality, guestCount, idSeen }`.
- `POST bookings/:id/check-out` {O,M} `{ early?: boolean }` (409 `early_checkout` unless `early` when more than 15 min remain; no refund for unused hours).
- `POST bookings/:id/no-show` {O,M} `{ reason? }`; `POST bookings/:id/reinstate` {O,M} `{ reason (≥ 5 chars) }` (capacity re-checked).
- `POST bookings/:id/cancel` {O,M} `{ reason (≥ 5 chars) }` → full refund for app bookings (paymentStatus `refunded`, refund legs; gateway refund stays a TODO in sandbox), ledger reversal + negative desk payments for walk-ins. STAFF → 403 "Only the owner or a manager can cancel or refund a booking."; MANAGER after an app booking's check-in time → 403 "… only before its check-in time. Ask the owner."; MANAGER on a walk-in older than 15 min → 403 "… only within 15 minutes of booking it. Ask the owner.". Owner notified of every refund.
- `POST bookings/:id/collect` {O,M,S} `{ method: cash|hotel_upi|hotel_card, reference? }` (M11b) → `{ booking: DeskBookingView, collectedPaise, deskPayments: DeskPayment[] }`: takes the amount due for admin extensions (one DeskPayment per due extension, `extensionId` set; settled desk ledger). 409 "Nothing is due on this booking." / "Nothing can be collected for this booking." (only checked_in or completed).
- `POST bookings/:id/notes` {O,M} `{ category: request|complaint|damage|lost_item|police|other, text }`.
- `PATCH bookings/:id/form-c` {O,M} `{ formCRef }` → `formCStatus = filed`.
- `POST bookings/:id/extend/quote` {O,M,S} `{ hours }`; `POST bookings/:id/extend` {O,M,S} `{ hours, payment: { method, reference? } }` → `{ booking: DeskBookingView, extension, deskPayment, quote }` (priced against alreadyChargedBase at the snapshot rates).
- `GET desk/today` {O,M,S} → `{ now, businessDate, window, requireGuestId, minBookingHours, maxStayHours, arrivals[], inHouse[], departures[], overdue[], noShows[], attention[], formCDue, freeNow: [{ roomTypeId, type, name, sellable, inUse, free, outOfOrder, paused }], latestHandover, counts, revenueTodayPaise|null }` (rows are DeskBookingViews; `attention` kind `flagged` only for owners/admins).
- `GET desk/search?q=` {O,M} → up to 10 bookings by ref, name, or phone digits (last 4 OK).
- `GET desk/free-rooms?hours=&from=` {O,M,S} → `[{ roomTypeId, type, name, sellable, free, available: boolean, quote, reason, maxOccupancy, from, hours, minHours, maxHours }]` (from defaults to now).
- `POST desk/walk-ins` {O,M} `{ roomTypeId, hours, guestName, guestPhone, guestCount, guestIdType, guestIdLast4?, nationality, idSeen, roomNumber, payment: { method, reference? } }` → booking `checked_in`, `source = walk_in`. The desk can't type a price.
- `GET desk/timeline?date=` {O,M} → `{ date, window: { from, to } (6 AM → 6 AM IST), roomTypes: [{ roomTypeId, type, name, count, outOfOrder, outOfOrderReason, paused, hours: [{ at, free }], bookings: [{ id, ref, guestName, start, end, blockedUntil, status, roomNumber, source }] }] }`.
- `GET desk/handover` {O,M,S} → `{ latest, since, shiftTotals: { cashPaise, upiPaise, cardPaise, totalPaise }, myActions[] }`; `POST desk/handover` {O,M} `{ text }` (cash/UPI/card totals for the shift computed by the server); `POST desk/handover/:id/ack` {O,M}.
- `GET desk/day-close?date=` {O,M} → preview `{ date, closed, closedBy, closedAt, totals: { checkIns, checkOuts, noShows, walkIns, cancellations, deskCashPaise, deskUpiPaise, deskCardPaise, appRevenuePaise|null }, openItems: { inHouse, overdue, formCPending } }`; `POST desk/day-close` {O,M,S} `{ date }` (409 if already closed; 400 "You can close only today or yesterday." for any other day).
- `GET desk/guest-register?from=&to=` {O,M} → rows `{ bookingRef, guestName, guestPhone, roomNumber, checkedInAt, checkedOutAt, guestIdType, guestIdMasked, nationality, formCStatus, formCRef, source }`.

## Uploads (security fix)
- `POST /uploads/presign` (JWT, property OWNER or the draft's owner) `{ propertyId, kind: photo|document, fileName, contentType, size }` → `{ uploadUrl, url, key }`. Photos: jpeg/png/webp ≤ 5 MB. Documents: pdf/jpeg/png ≤ 10 MB.
- `PUT /uploads/put/:token` (signed, 10-min HMAC token binding key + content type + max size) raw body.
- Photos are public at `/uploads/photos/...`. Documents are NEVER served statically: `GET /uploads/documents/:propertyId/:file` needs JWT + the property's OWNER role, or ADMIN/SUPER_ADMIN (M11b, security H3: managers and staff get 403). The portal fetches them with the bearer token.
- Request logs never contain the signed upload token: `/uploads/put/[redacted]`.

## Rate limits
- `default` (200/min per IP per route) applies everywhere. `strict` (10/min) and `upload` (20/h) apply ONLY on routes that declare them with `@Throttle` (TestAwareThrottlerGuard), so desk staff sharing one hotel IP are not limited to 10 writes a minute.

## Payments
- Production refuses to boot when `PAYMENT_PROVIDER` is unset or `sandbox`. Sandbox gateway and `/payment/simulate`, `/extend/simulate`: NODE_ENV development/test, or `ALLOW_SANDBOX_PAYMENTS=true` outside production, with a private `SANDBOX_PAYMENT_SECRET` outside development/test (else boot refuses / 404).

## Admin (M11b)
- `POST /admin/bookings/:id/extend/quote` {ADMIN} `{ hours (1–168) }` → `{ hoursAdded, newTotalHours, amountPaise, gstRatePct, gstPaise, totalPaise, commissionPaise, capApplied, bookingId, currentCheckOutAt, newCheckOutAt, available, amountDuePaise }` (200).
- `POST /admin/bookings/:id/extend` {ADMIN} `{ hours (1–168), reasonText (5–200) }` (`newCheckOutAt` and `extensionAmountPaise` are no longer accepted → 400). Checked-in bookings only. No money is taken: the amount (base + GST) shows as `amountDuePaise` on desk views until the desk collects it. Admin extensions use the walk-in commission rate (the money is always taken at the desk).
- Admin cancel / void / refund post refund legs (memo `refund_due`) and notify the owner.
- Admin timeline labels use IST ("Extended to 25 Dec 2026, 7:30 pm IST").

## Owner analytics (M11b)
- `GET /owner/properties/:pid/analytics?days=` {O} → `{ days, totals: { bookings, revenuePaise, avgBookingValuePaise, avgHoursPerStay, avgHours (deprecated alias), roomHoursSold, roomHoursSellable }, byType, byStatus, bySource, lengthMix: [{ bucket: '<3h'|'3–6h'|'6–12h'|'12–24h'|'multi-day', count }] (always all five, in this order), revenueByDay: [{ date, revenuePaise }] }`. roomHoursSold = hours of earning stays (confirmed / in house / completed) created in the window; roomHoursSellable = rooms on sale now (count − out of order, 0 when paused) × days × 24.

## Seeds (M11b, security H4)
- `prisma/seed.ts` needs `SEED_ADMIN_PASSWORD`, `SEED_OWNER_PASSWORD`, `SEED_SUPPORT_PASSWORD`; `seed-demo-guest.ts` needs `SEED_GUEST_PASSWORD`; `seed-demo-property.ts` needs `SEED_DEMO_OWNER_PASSWORD` (10+ chars, letters and digits; no defaults). Every seed refuses `NODE_ENV=production` (no override). Old demo passwords are in git history: rotate those accounts.

## M11b changes for the portal (summary)
1. Desk booking views: money fields may be `null` (managers/staff without `managersSeeRevenue`); `pricingSnapshot` may be absent; `qrCode`, `guestId`, `ownerId`, `createdByUserId`, `checkedInByUserId`, `checkedOutByUserId`, `paymentRef` are gone; `cancelledBy` is a kind; flags only for owners. Use `allowedActions` / `canCancel` to show buttons; show `amountDuePaise` with a Collect button (`POST bookings/:id/collect`); show `paymentMethod`.
2. Cancel can now be 403 for staff and for managers outside their window (show the message).
3. `desk/today` adds `requireGuestId`, `minBookingHours`, `maxStayHours`; timeline room types add `outOfOrderReason`.
4. Analytics `lengthMix` is an array; new `avgHoursPerStay`, `roomHoursSold`, `roomHoursSellable`.
5. Admin extend body `{ hours, reasonText }` + new `extend/quote`.
6. KYC documents: owner/admin only — hide document links for managers/staff.
7. Settings: without night desk, check-in window 06:00–22:00 (400 otherwise). Day close: today or yesterday only. Super-admin `walkInCommissionPct` must be 0.
8. Guest app: guest booking shape is explicit (no `platformFeePaise`/`pricingSnapshot`); legacy `/properties/:id/availability` returns `hours[]`, not `bookedIntervals`.
