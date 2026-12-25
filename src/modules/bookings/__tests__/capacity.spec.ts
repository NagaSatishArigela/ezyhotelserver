import { type Interval, longestStayFrom, occupiedUntil, peakConcurrent, sellableRooms } from '../capacity';

const day = '2027-01-01';
const at = (hhmm: string) => new Date(`${day}T${hhmm}:00.000Z`);
const iv = (from: string, to: string): Interval => ({ start: at(from), end: at(to) });

describe('peakConcurrent', () => {
  // Plan §3.1: 2 rooms, bookings 8–10, 12–14, 16–18; a new 9–17 stay sees
  // three overlapping rows but at most one room is ever in use alongside it.
  const existing = [iv('08:00', '10:00'), iv('12:00', '14:00'), iv('16:00', '18:00')];

  it('counts rooms in use at once, not overlapping rows (8–10 / 12–14 / 16–18 vs 9–17)', () => {
    expect(peakConcurrent(existing, at('09:00'), at('17:00'))).toBe(1);
    // With 2 sellable rooms the 9–17 stay fits (peak 1 < 2).
    expect(peakConcurrent(existing, at('09:00'), at('17:00')) < 2).toBe(true);
  });

  it('refuses the next stay once 9–17 is booked too', () => {
    const withLong = [...existing, iv('09:00', '17:00')];
    expect(peakConcurrent(withLong, at('09:30'), at('10:00'))).toBe(2);
    expect(peakConcurrent(withLong, at('10:00'), at('12:00'))).toBe(1);
  });

  it('treats touching intervals as not overlapping ([a,b) then [b,c))', () => {
    expect(peakConcurrent([iv('08:00', '10:00'), iv('10:00', '12:00')], at('08:00'), at('12:00'))).toBe(1);
    expect(peakConcurrent([iv('08:00', '10:00')], at('10:00'), at('11:00'))).toBe(0);
  });

  it('clips intervals to the window', () => {
    expect(peakConcurrent([iv('06:00', '08:00')], at('08:00'), at('09:00'))).toBe(0);
    expect(peakConcurrent([iv('06:00', '08:30'), iv('08:15', '09:00')], at('08:00'), at('09:00'))).toBe(2);
  });

  it('is 0 with no intervals', () => {
    expect(peakConcurrent([], at('08:00'), at('09:00'))).toBe(0);
  });
});

describe('sellableRooms', () => {
  it('subtracts out-of-order rooms and is 0 when paused', () => {
    expect(sellableRooms({ count: 5 })).toBe(5);
    expect(sellableRooms({ count: 5, outOfOrderCount: 2 })).toBe(3);
    expect(sellableRooms({ count: 2, outOfOrderCount: 3 })).toBe(0);
    expect(sellableRooms({ count: 5, isPaused: true })).toBe(0);
  });
});

describe('longestStayFrom', () => {
  const blockedAtNoon = [iv('12:00', '14:00')];

  it('is the longest whole-hour stay that ends before the room is needed', () => {
    expect(longestStayFrom(blockedAtNoon, 1, at('08:00'), 0, 10)).toBe(4);
  });

  it('accounts for the cleaning buffer after the new stay', () => {
    expect(longestStayFrom(blockedAtNoon, 1, at('08:00'), 30, 10)).toBe(3);
  });

  it('binary search matches the linear scan on random layouts', () => {
    const linear = (ivs: Interval[], rooms: number, start: Date, buf: number, max: number) => {
      let best = 0;
      for (let h = 1; h <= max; h += 1) {
        if (peakConcurrent(ivs, start, new Date(start.getTime() + h * 3_600_000 + buf * 60_000)) >= rooms) break;
        best = h;
      }
      return best;
    };
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const base = at('00:00').getTime();
    for (let run = 0; run < 200; run += 1) {
      const ivs: Interval[] = Array.from({ length: Math.floor(rnd() * 6) }, () => {
        const s = base + Math.floor(rnd() * 200) * 1_800_000;
        return { start: new Date(s), end: new Date(s + (1 + Math.floor(rnd() * 20)) * 1_800_000) };
      });
      const rooms = 1 + Math.floor(rnd() * 3);
      const start = new Date(base + Math.floor(rnd() * 100) * 1_800_000);
      const max = 1 + Math.floor(rnd() * 168);
      expect(longestStayFrom(ivs, rooms, start, 30, max)).toBe(linear(ivs, rooms, start, 30, max));
    }
  });

  it('is capped at maxHours and 0 when nothing fits', () => {
    expect(longestStayFrom([], 1, at('08:00'), 30, 12)).toBe(12);
    expect(longestStayFrom(blockedAtNoon, 1, at('12:30'), 0, 10)).toBe(0);
    expect(longestStayFrom([], 0, at('08:00'), 0, 10)).toBe(0);
  });

  it('uses spare rooms', () => {
    expect(longestStayFrom(blockedAtNoon, 2, at('08:00'), 30, 10)).toBe(10);
  });
});

describe('occupiedUntil', () => {
  const stay = { checkOutAt: at('12:00'), blockedUntil: at('12:30') };

  it('is blockedUntil for stays that are not in house', () => {
    for (const status of ['confirmed', 'pending_payment', 'completed']) {
      expect(occupiedUntil({ ...stay, status }, at('15:00'))).toEqual(at('12:30'));
    }
  });

  it('is blockedUntil for an in-house guest before check-out', () => {
    expect(occupiedUntil({ ...stay, status: 'checked_in' }, at('11:00'))).toEqual(at('12:30'));
  });

  it('keeps an overdue in-house guest occupying the room until now + their cleaning buffer', () => {
    expect(occupiedUntil({ ...stay, status: 'checked_in' }, at('13:10'))).toEqual(at('13:40'));
  });
});
