import { roomCountClashes } from '../room-count-guard';

const now = new Date('2027-01-01T00:00:00.000Z');
const row = (ref: string, from: string, to: string) => ({
  bookingRef: ref,
  checkInAt: new Date(`2027-01-01T${from}:00.000Z`),
  checkOutAt: new Date(`2027-01-01T${to}:00.000Z`),
  blockedUntil: new Date(`2027-01-01T${to}:00.000Z`),
});

describe('roomCountClashes', () => {
  const rows = [row('A', '08:00', '10:00'), row('B', '09:00', '17:00'), row('C', '12:00', '14:00'), row('D', '16:00', '18:00')];

  it('allows a count that still fits the peak of future stays', () => {
    expect(roomCountClashes(rows, 2, now)).toBeNull();
    expect(roomCountClashes([], 0, now)).toBeNull();
  });

  it('refuses a count below the peak and lists the stays that clash', () => {
    const r = roomCountClashes(rows, 1, now);
    expect(r?.peak).toBe(2);
    expect(r?.clashes.map((c) => c.bookingRef)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('lists only the stays inside the overloaded moments', () => {
    const r = roomCountClashes([row('A', '08:00', '10:00'), row('B', '09:00', '11:00'), row('E', '20:00', '22:00')], 1, now);
    expect(r?.clashes.map((c) => c.bookingRef)).toEqual(['A', 'B']);
  });

  it('ignores the past part of a stay', () => {
    const later = new Date('2027-01-01T09:30:00.000Z');
    const r = roomCountClashes([row('A', '08:00', '09:30'), row('B', '09:00', '11:00')], 1, later);
    expect(r).toBeNull();
  });
});
