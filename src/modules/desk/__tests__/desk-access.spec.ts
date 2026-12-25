import { allowedActions, cancelDeniedReason, isCancellableStatus } from '../desk-access';

const MIN = 60_000;
const HOUR = 3_600_000;

describe('desk money permissions (H2)', () => {
  const now = new Date('2026-12-25T10:00:00.000Z');
  const app = (checkInInMin: number) => ({
    source: 'app',
    checkInAt: new Date(now.getTime() + checkInInMin * MIN),
    createdAt: new Date(now.getTime() - 2 * HOUR),
  });
  const walkIn = (ageMin: number) => ({ source: 'walk_in', checkInAt: new Date(now.getTime() - ageMin * MIN), createdAt: new Date(now.getTime() - ageMin * MIN) });

  it('staff can never cancel or refund', () => {
    expect(cancelDeniedReason('staff', app(120), now)).toMatch(/Only the owner or a manager/);
    expect(cancelDeniedReason('staff', walkIn(1), now)).toMatch(/Only the owner or a manager/);
  });

  it('a manager cancels an app booking only before its check-in time', () => {
    expect(cancelDeniedReason('manager', app(1), now)).toBeNull();
    expect(cancelDeniedReason('manager', app(0), now)).toMatch(/before its check-in time/);
    expect(cancelDeniedReason('manager', app(-5), now)).toMatch(/Ask the owner/);
  });

  it('a manager cancels a walk-in only within 15 minutes of creating it', () => {
    expect(cancelDeniedReason('manager', walkIn(15), now)).toBeNull();
    expect(cancelDeniedReason('manager', walkIn(16), now)).toMatch(/within 15 minutes/);
  });

  it('owners and admins anytime', () => {
    expect(cancelDeniedReason('owner', app(-600), now)).toBeNull();
    expect(cancelDeniedReason('admin', walkIn(600), now)).toBeNull();
  });

  it('cancellable statuses differ for app bookings and walk-ins', () => {
    expect(isCancellableStatus({ source: 'app', status: 'confirmed' })).toBe(true);
    expect(isCancellableStatus({ source: 'app', status: 'checked_in' })).toBe(false);
    expect(isCancellableStatus({ source: 'walk_in', status: 'checked_in' })).toBe(true);
  });
});

describe('allowedActions', () => {
  const now = new Date('2026-12-25T10:00:00.000Z');
  const base = {
    source: 'app',
    status: 'checked_in',
    paymentStatus: 'success',
    checkInAt: new Date(now.getTime() - HOUR),
    checkOutAt: new Date(now.getTime() + HOUR),
    createdAt: new Date(now.getTime() - 2 * HOUR),
    formCStatus: 'pending',
  };

  it('in-house guest: check out, extend, collect when money is due, note, Form C; no cancel', () => {
    expect(allowedActions('manager', base, { now, canCheckIn: false, amountDuePaise: 5000 })).toEqual([
      'check_out',
      'extend',
      'collect',
      'note',
      'form_c',
    ]);
  });

  it('arrival: check-in and cancel for an owner; staff never get cancel', () => {
    const arrival = { ...base, status: 'confirmed', checkInAt: new Date(now.getTime() + 10 * MIN), formCStatus: 'not_needed' };
    expect(allowedActions('owner', arrival, { now, canCheckIn: true, amountDuePaise: 0 })).toEqual(['check_in', 'cancel', 'note']);
    expect(allowedActions('staff', arrival, { now, canCheckIn: true, amountDuePaise: 0 })).toEqual(['check_in', 'note']);
  });

  it('late arrival: no-show available, manager cancel gone after check-in time', () => {
    const late = { ...base, status: 'confirmed', checkInAt: new Date(now.getTime() - 20 * MIN), formCStatus: 'not_needed' };
    expect(allowedActions('manager', late, { now, canCheckIn: false, amountDuePaise: 0 })).toEqual(['no_show', 'note']);
  });
});
