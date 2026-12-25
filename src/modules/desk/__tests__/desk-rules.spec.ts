import {
  businessDateOf,
  businessDayBounds,
  checkInHistory,
  dayCloseDateError,
  checkInTimingError,
  deskSaleLegs,
  deskTotals,
  earlyCheckoutMessage,
  hourBuckets,
  inr,
  legsBalance,
  maskGuestId,
  maxGuestsAtCheckIn,
  normaliseFormCRef,
  normalisePhone,
  noteError,
  outOfOrderError,
  parseSearch,
  pauseBlockedMessage,
  registerRange,
  reversalLegs,
  stayHoursError,
  stayLabel,
  validateGuestDetails,
  validateWalkInGuest,
} from '../desk-rules';

const ist = (s: string) => new Date(`${s}+05:30`);

describe('desk-rules: labels and masks', () => {
  it('stayLabel', () => {
    expect(stayLabel(5)).toBe('5 h');
    expect(stayLabel(24)).toBe('1 day');
    expect(stayLabel(26)).toBe('1 day + 2 h');
    expect(stayLabel(73)).toBe('3 days + 1 h');
  });

  it('maskGuestId shows only the last 4 behind dots', () => {
    expect(maskGuestId('1234')).toBe('••1234');
  });

  it('nationality: Indian / India / IN / Bharat all mean Indian (stored as "Indian")', () => {
    for (const n of ['Indian', 'india', 'IN', ' Bharat ', 'IND', 'Bharatiya', 'I.N.']) {
      const v = validateGuestDetails(
        { roomNumber: '1', guestIdType: 'aadhaar', guestIdLast4: '1234', nationality: n, guestCount: 1, idSeen: true },
        { requireGuestId: true, maxGuests: 2, roomTakenBy: null },
      );
      expect(v).toEqual({ value: expect.objectContaining({ nationality: 'Indian', formCStatus: 'not_needed' }) });
    }
    const foreign = validateGuestDetails(
      { roomNumber: '1', guestIdType: 'passport', guestIdLast4: '1234', nationality: 'Indonesia', guestCount: 1, idSeen: true },
      { requireGuestId: true, maxGuests: 2, roomTakenBy: null },
    );
    expect(foreign).toEqual({ value: expect.objectContaining({ nationality: 'Indonesia', formCStatus: 'pending' }) });
  });

  it('day close only for today or yesterday (IST business day)', () => {
    const now = new Date('2026-12-25T10:00:00.000Z'); // 15:30 IST → business day 2026-12-25
    expect(dayCloseDateError('2026-12-25', now)).toBeNull();
    expect(dayCloseDateError('2026-12-24', now)).toBeNull();
    expect(dayCloseDateError('2026-12-23', now)).toBe('You can close only today or yesterday.');
    expect(dayCloseDateError('2026-12-26', now)).toMatch(/hasn’t started yet/);
    // 05:00 IST on the 26th still belongs to the 25th's business day.
    expect(dayCloseDateError('2026-12-24', new Date('2026-12-25T23:30:00.000Z'))).toBeNull();
  });

  it('history lines never carry ID digits (M1)', () => {
    const line = checkInHistory({ roomNumber: '104', guestIdType: 'aadhaar', guestIdLast4: '3310', nationality: 'Indian', guestCount: 1, formCStatus: 'not_needed' });
    expect(line).toBe('Checked in · room 104 · ID recorded: Aadhaar');
    expect(line).not.toMatch(/\d{4}/);
    expect(checkInHistory({ roomNumber: '9', guestIdType: null, guestIdLast4: null, nationality: 'Indian', guestCount: 1, formCStatus: 'not_needed' })).toBe('Checked in · room 9');
    expect(maskGuestId(null)).toBeNull();
  });

  it('normalisePhone keeps the last 10 digits', () => {
    expect(normalisePhone('+91 98480 12345')).toBe('9848012345');
    expect(normalisePhone('098480-12345')).toBe('9848012345');
  });

  it('inr formats paise', () => {
    expect(inr(118000)).toBe('₹1,180');
    expect(inr(9950)).toBe('₹99.50');
  });
});

describe('desk-rules: check-in validation (prototype messages, in order)', () => {
  const ctx = { requireGuestId: true, maxGuests: 3, roomTakenBy: null };
  const ok = { roomNumber: ' 104 ', guestIdType: 'aadhaar' as const, guestIdLast4: '3310', nationality: 'Indian', guestCount: 2, idSeen: true };
  const err = (input: object, c: object = ctx) => {
    const r = validateGuestDetails({ ...ok, ...input }, { ...ctx, ...c });
    return 'error' in r ? r.error : null;
  };

  it('accepts a valid Indian guest and trims the room', () => {
    const r = validateGuestDetails(ok, ctx);
    expect('value' in r && r.value).toEqual({
      roomNumber: '104',
      guestIdType: 'aadhaar',
      guestIdLast4: '3310',
      nationality: 'Indian',
      guestCount: 2,
      formCStatus: 'not_needed',
    });
  });

  it('room number required', () => {
    expect(err({ roomNumber: '   ' })).toBe('Enter the room number you are giving the guest.');
  });

  it('room number clash is a conflict', () => {
    const r = validateGuestDetails(ok, { ...ctx, roomTakenBy: 'Lakshmi N' });
    expect(r).toEqual({ error: 'Room 104 is occupied by Lakshmi N. Pick another room.', conflict: true });
  });

  it('last 4 digits must be 4 numbers', () => {
    expect(err({ guestIdLast4: '12a4' })).toBe('Enter the last 4 digits of the ID (numbers only).');
    expect(err({ guestIdLast4: '' })).toBe('Enter the last 4 digits of the ID (numbers only).');
  });

  it('foreign guests must show a passport and get Form C pending', () => {
    expect(err({ nationality: 'Germany', guestIdType: 'aadhaar' })).toBe('Foreign guests must show a passport.');
    const r = validateGuestDetails({ ...ok, nationality: 'Germany', guestIdType: 'passport' }, ctx);
    expect('value' in r && r.value.formCStatus).toBe('pending');
    expect('value' in r && r.value.nationality).toBe('Germany');
  });

  it('passport rule applies even when the hotel does not require an ID', () => {
    expect(err({ nationality: 'Germany', guestIdType: undefined, guestIdLast4: '' }, { requireGuestId: false })).toBe(
      'Foreign guests must show a passport.',
    );
  });

  it('original ID must be seen', () => {
    expect(err({ idSeen: false })).toBe('Confirm you have seen the original ID.');
  });

  it('guest count 1..booked+1 capped by max occupancy', () => {
    expect(maxGuestsAtCheckIn(2, null)).toBe(3);
    expect(maxGuestsAtCheckIn(2, 2)).toBe(2);
    expect(err({ guestCount: 4 })).toBe('Adults must be between 1 and 3.');
    expect(err({ guestCount: 0 })).toBe('Adults must be between 1 and 3.');
  });

  it('ID optional when the hotel does not require it', () => {
    const r = validateGuestDetails({ ...ok, guestIdType: undefined, guestIdLast4: '', idSeen: false }, { ...ctx, requireGuestId: false });
    expect('value' in r && r.value.guestIdLast4).toBeNull();
  });
});

describe('desk-rules: timing', () => {
  const b = { guestName: 'Ravi K', checkInAt: ist('2026-12-25T19:00:00'), checkOutAt: ist('2026-12-25T22:00:00'), durationHours: 3 };

  it('too early → arrives / opens message', () => {
    expect(checkInTimingError(b, ist('2026-12-25T18:30:00'), false)).toBe('Ravi K arrives at 7:00 PM. Check-in opens at 6:45 PM.');
  });
  it('inside the window → ok', () => {
    expect(checkInTimingError(b, ist('2026-12-25T18:45:00'), false)).toBeNull();
    expect(checkInTimingError(b, ist('2026-12-25T19:30:00'), false)).toBeNull();
  });
  it('after the 30-min grace (stay ≥ 3 h) → closed, unless reinstated', () => {
    expect(checkInTimingError(b, ist('2026-12-25T19:31:00'), false)).toMatch(/^Check-in for this booking closed at 7:30 PM/);
    expect(checkInTimingError(b, ist('2026-12-25T19:31:00'), true)).toBeNull();
  });
  it('grace is 15 min for stays under 3 h', () => {
    expect(checkInTimingError({ ...b, durationHours: 2 }, ist('2026-12-25T19:16:00'), false)).toMatch(/closed at 7:15 PM/);
  });
  it('never after check-out, even reinstated', () => {
    expect(checkInTimingError(b, ist('2026-12-25T22:00:00'), true)).toBe('This stay has already ended. Make a new booking instead.');
  });
  it('early check-out needs confirmation when > 15 min remain', () => {
    expect(earlyCheckoutMessage('Meera J', ist('2026-12-25T20:00:00'), ist('2026-12-25T19:00:00'))).toBe(
      'Meera J is booked until 8:00 PM (1 h left). No refund is given for unused hours.',
    );
    expect(earlyCheckoutMessage('Meera J', ist('2026-12-25T20:00:00'), ist('2026-12-25T19:50:00'))).toBeNull();
  });
});

describe('desk-rules: business day', () => {
  it('6 AM → 6 AM IST', () => {
    expect(businessDateOf(ist('2026-12-25T05:59:00'))).toBe('2026-12-24');
    expect(businessDateOf(ist('2026-12-25T06:00:00'))).toBe('2026-12-25');
    const { start, end } = businessDayBounds('2026-12-25');
    expect(start.toISOString()).toBe('2026-12-25T00:30:00.000Z');
    expect(end.toISOString()).toBe('2026-12-26T00:30:00.000Z');
  });
  it('register range limits', () => {
    expect(registerRange('2026-12-01', '2026-12-31', new Date())).toHaveProperty('start');
    expect(registerRange('2026-11-01', '2026-12-31', new Date())).toEqual({ error: 'Pick at most 31 days at a time.' });
    expect(registerRange('2026-12-05', '2026-12-01', new Date())).toEqual({ error: 'The end date must be on or after the start date.' });
  });
});

describe('desk-rules: walk-ins, notes, Form C, rooms', () => {
  it('stay hours from the hotel minimum to max days', () => {
    expect(stayHoursError(2, 3, 168)).toBe('Pick a stay of 3 to 168 hours.');
    expect(stayHoursError(169, 3, 168)).toBe('Pick a stay of 3 to 168 hours.');
    expect(stayHoursError(5, 3, 168)).toBeNull();
  });
  it('walk-in guest', () => {
    expect(validateWalkInGuest({ guestName: 'A', guestPhone: '9848012345', payment: { method: 'cash' } })).toEqual({ error: 'Enter the guest’s name.' });
    expect(validateWalkInGuest({ guestName: 'Ravi', guestPhone: '12345', payment: { method: 'cash' } })).toEqual({ error: 'Enter a 10-digit Indian mobile number.' });
    expect(validateWalkInGuest({ guestName: 'Ravi', guestPhone: '+91 98480 12345', payment: { method: 'bitcoin' } })).toHaveProperty('error');
    expect(validateWalkInGuest({ guestName: ' Ravi  K ', guestPhone: '+91 98480 12345', payment: { method: 'hotel_upi', reference: ' UPI123 ' } })).toEqual({
      value: { guestName: 'Ravi K', guestPhone: '9848012345', method: 'hotel_upi', reference: 'UPI123' },
    });
  });
  it('notes', () => {
    expect(noteError('ok', 'complaint')).toBe('Write a short note (at least 5 characters).');
    expect(noteError('AC not cooling', 'gossip')).toBe('Pick a note type.');
    expect(noteError('AC not cooling', 'complaint')).toBeNull();
  });
  it('Form C reference', () => {
    expect(normaliseFormCRef(' hyd2612060153 ')).toEqual({ value: 'HYD2612060153' });
    expect(normaliseFormCRef('abc')).toEqual({ error: 'Enter the reference number from the FRRO portal (6+ letters or digits).' });
  });
  it('out of order', () => {
    expect(outOfOrderError(7, 'AC', 6, 0)).toEqual({ error: 'Enter 0 to 6.' });
    expect(outOfOrderError(3, 'AC repair', 6, 4)).toEqual({ error: 'Only 2 can be taken out now — up to 4 are booked at the same time from now on.', conflict: true });
    expect(outOfOrderError(1, '', 6, 0)).toEqual({ error: 'Add a reason, e.g. "AC repair".' });
    expect(outOfOrderError(0, '', 6, 6)).toBeNull();
  });
  it('pause blocked while guests are booked', () => {
    expect(pauseBlockedMessage('AC Room', 3)).toBe('Can’t stop selling AC Room: 3 guests booked or in house. Wait until they check out.');
    expect(pauseBlockedMessage('AC Room', 0)).toBeNull();
  });
  it('search needs 2+ characters', () => {
    expect(parseSearch(' r ')).toBeNull();
    expect(parseSearch('98480 1')).toEqual({ text: '98480 1', digits: '984801' });
  });
});

describe('desk-rules: money', () => {
  it('walk-in legs: hotel_collected debit total, owner_payable credit base+GST, balanced', () => {
    const legs = deskSaleLegs(100000, 5000, 0, 'Walk-in X');
    expect(legs.map((l) => [l.account, l.direction, l.amountPaise])).toEqual([
      ['hotel_collected', 'debit', 105000],
      ['owner_payable', 'credit', 105000],
      ['owner_payable', 'debit', 105000],
      ['hotel_collected', 'credit', 105000],
    ]);
    expect(legsBalance(legs)).toBe(true);
    // Settled at once: the hotel holds the money, the platform owes nothing.
    const net = (acc: string) => legs.filter((l) => l.account === acc).reduce((s, l) => s + (l.direction === 'credit' ? l.amountPaise : -l.amountPaise), 0);
    expect(net('owner_payable')).toBe(0);
    expect(net('hotel_collected')).toBe(0);
  });
  it('walk-in commission is netted from the owner and still balances', () => {
    const legs = deskSaleLegs(100000, 5000, 10000, 'Walk-in X');
    expect(legs).toHaveLength(6);
    // Only the commission receivable is left on owner_payable.
    expect(legs.filter((l) => l.account === 'owner_payable').reduce((s, l) => s + (l.direction === 'credit' ? l.amountPaise : -l.amountPaise), 0)).toBe(-10000);
    expect(legs.filter((l) => l.memo === 'walk_in_commission').map((l) => [l.account, l.direction])).toEqual([
      ['owner_payable', 'debit'],
      ['platform_commission', 'credit'],
    ]);
    expect(legsBalance(legs)).toBe(true);
  });
  it('reversal undoes posted legs per account', () => {
    const posted = [...deskSaleLegs(100000, 5000, 10000, 'W'), ...deskSaleLegs(20000, 1000, 2000, 'E')];
    const rev = reversalLegs(posted, 'undo');
    expect(legsBalance(rev)).toBe(true);
    expect(reversalLegs([...posted, ...rev], 'again')).toEqual([]);
    // After settling, only the commission is left to undo.
    expect(rev.find((l) => l.account === 'hotel_collected')).toBeUndefined();
    expect(rev).toEqual(
      expect.arrayContaining([
        { account: 'owner_payable', direction: 'credit', amountPaise: 12000, memo: 'undo' },
        { account: 'platform_commission', direction: 'debit', amountPaise: 12000, memo: 'undo' },
      ]),
    );
  });
  it('shift totals by method, refunds net out', () => {
    expect(
      deskTotals([
        { method: 'cash', amountPaise: 50000 },
        { method: 'hotel_upi', amountPaise: 30000 },
        { method: 'cash', amountPaise: -20000 },
        { method: 'hotel_card', amountPaise: 10000 },
      ]),
    ).toEqual({ cashPaise: 30000, upiPaise: 30000, cardPaise: 10000, totalPaise: 70000 });
  });
});

describe('desk-rules: timeline buckets', () => {
  it('free rooms per hour use the peak inside each hour', () => {
    const from = new Date('2026-12-25T00:30:00.000Z');
    const at = (h: number) => new Date(from.getTime() + h * 3_600_000);
    const intervals = [
      { start: at(1), end: at(3) },
      { start: at(2.5), end: at(4) },
    ];
    const hours = hourBuckets(intervals, 2, from, 5).map((b) => b.free);
    expect(hours).toEqual([2, 1, 0, 1, 2]);
  });
});
