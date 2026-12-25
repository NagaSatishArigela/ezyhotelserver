import { guestBookingView } from '../booking-views';

describe('guestBookingView', () => {
  const row: any = {
    id: 'b1',
    bookingRef: 'PPH-B-1',
    propertyId: 'p1',
    roomTypeId: 'r1',
    ownerId: 'owner-1',
    guestId: 'g1',
    source: 'app',
    bookingType: 'hourly',
    status: 'confirmed',
    paymentStatus: 'success',
    checkInAt: new Date(),
    checkOutAt: new Date(),
    blockedUntil: new Date(),
    durationHours: 3,
    fullDays: 0,
    extraHours: 3,
    guestCount: 1,
    gstRatePct: '5.00',
    baseAmountPaise: 60000,
    gstAmountPaise: 3000,
    platformFeePaise: 9000,
    totalAmountPaise: 63000,
    qrCode: 'qr-secret',
    guestIdLast4Encrypted: 'cipher',
    guestIdType: 'aadhaar',
    isFlagged: true,
    flagType: 'walk_in_after_app_booking',
    flagNotes: 'note',
    createdByUserId: 'staff-1',
    checkedInByUserId: 'staff-2',
    checkedOutByUserId: 'staff-3',
    pricingSnapshot: { commissionPct: 15 },
    paymentRef: 'pay_1',
    cancelledBy: 'staff:abc',
  };

  it('never carries ID ciphertext, flags, staff ids, ownerId or commission', () => {
    const v = guestBookingView(row, { includeQr: true }) as unknown as Record<string, unknown>;
    for (const k of [
      'guestIdLast4Encrypted',
      'guestIdType',
      'isFlagged',
      'flagType',
      'flagNotes',
      'createdByUserId',
      'checkedInByUserId',
      'checkedOutByUserId',
      'ownerId',
      'platformFeePaise',
      'pricingSnapshot',
      'paymentRef',
      'cancelledBy',
    ]) {
      expect(v).not.toHaveProperty(k);
    }
    expect(v).toMatchObject({ id: 'b1', qrCode: 'qr-secret', totalAmountPaise: 63000, gstRatePct: 5 });
  });

  it('drops the QR for anyone but the guest', () => {
    expect(guestBookingView(row, { includeQr: false })).not.toHaveProperty('qrCode');
  });
});
