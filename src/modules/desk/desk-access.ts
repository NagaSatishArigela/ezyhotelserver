/**
 * Who may do what at the desk (security review H2, Dec 25). Pure: no Nest,
 * no Prisma, so the rules are unit-tested on their own.
 *
 *  - STAFF = MANAGER for everything EXCEPT money: staff can't cancel or refund.
 *  - MANAGER may cancel an app booking only before its check-in time, and a
 *    walk-in only within 15 minutes of creating it (a typo at the desk).
 *  - OWNER (and platform admins) anytime.
 */

export type DeskRole = 'admin' | 'owner' | 'manager' | 'staff';

/** Minutes after creating a walk-in during which a manager can still cancel it. */
export const MANAGER_WALK_IN_CANCEL_MINUTES = 15;

const MINUTE_MS = 60_000;

export type DeskAction =
  | 'check_in'
  | 'check_out'
  | 'extend'
  | 'no_show'
  | 'reinstate'
  | 'cancel'
  | 'collect'
  | 'note'
  | 'form_c';

export interface AccessBooking {
  source: string; // 'app' | 'walk_in'
  status: string;
  paymentStatus: string;
  checkInAt: Date;
  checkOutAt: Date;
  createdAt: Date;
  formCStatus: string;
}

const APP_CANCELLABLE = ['confirmed', 'pending_payment'];
const WALK_IN_CANCELLABLE = ['checked_in', 'confirmed'];

export function isOwnerLike(role: DeskRole): boolean {
  return role === 'owner' || role === 'admin';
}

/** Can this status be cancelled at all (by anyone at the desk)? */
export function isCancellableStatus(b: Pick<AccessBooking, 'source' | 'status'>): boolean {
  return (b.source === 'walk_in' ? WALK_IN_CANCELLABLE : APP_CANCELLABLE).includes(b.status);
}

/**
 * null when `role` may cancel (and refund) this booking now; otherwise the
 * plain message the desk shows. Status rules are checked separately.
 */
export function cancelDeniedReason(role: DeskRole, b: Pick<AccessBooking, 'source' | 'checkInAt' | 'createdAt'>, now: Date): string | null {
  if (isOwnerLike(role)) return null;
  if (role === 'staff') return 'Only the owner or a manager can cancel or refund a booking.';
  if (b.source === 'walk_in') {
    const age = now.getTime() - b.createdAt.getTime();
    return age <= MANAGER_WALK_IN_CANCEL_MINUTES * MINUTE_MS
      ? null
      : `A manager can cancel a walk-in only within ${MANAGER_WALK_IN_CANCEL_MINUTES} minutes of booking it. Ask the owner.`;
  }
  return now < b.checkInAt
    ? null
    : 'A manager can cancel an app booking only before its check-in time. Ask the owner.';
}

export interface ActionContext {
  now: Date;
  /** Check-in is open now (paid, inside the window). */
  canCheckIn: boolean;
  amountDuePaise: number;
}

/** What the caller can do with this booking right now (the portal hides the other buttons). */
export function allowedActions(role: DeskRole, b: AccessBooking, ctx: ActionContext): DeskAction[] {
  const out: DeskAction[] = [];
  if (ctx.canCheckIn) out.push('check_in');
  if (b.status === 'checked_in') out.push('check_out', 'extend');
  if (b.status === 'confirmed' && ctx.now >= b.checkInAt) out.push('no_show');
  if (b.status === 'no_show' && ctx.now < b.checkOutAt) out.push('reinstate');
  if (isCancellableStatus(b) && cancelDeniedReason(role, b, ctx.now) === null) out.push('cancel');
  if (ctx.amountDuePaise > 0 && (b.status === 'checked_in' || b.status === 'completed')) out.push('collect');
  out.push('note');
  if (b.formCStatus !== 'not_needed') out.push('form_c');
  return out;
}
