/**
 * Pure helpers for team invite codes. No Nest/Prisma imports (unit-testable
 * with `node --experimental-strip-types`).
 */
import { createHmac, randomInt } from 'crypto';

/** No I, L, O, 0 or 1, so codes read out over the phone are unambiguous. */
export const INVITE_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const INVITE_CODE_LENGTH = 8;
export const INVITE_CODE_PATTERN = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function generateInviteCode(
  pick: (maxExclusive: number) => number = (max) => randomInt(max),
): string {
  let code = '';
  for (let i = 0; i < INVITE_CODE_LENGTH; i += 1) {
    code += INVITE_CODE_ALPHABET[pick(INVITE_CODE_ALPHABET.length)];
  }
  return code;
}

/** Strip spaces/dashes and upper-case user input (leaves non-strings alone). */
export function cleanInviteCodeInput(value: unknown): unknown {
  return typeof value === 'string' ? value.replace(/[\s-]/g, '').toUpperCase() : value;
}

/** Accepts "abcd-efgh", "ABCD EFGH" etc. Returns '' for anything not code-shaped. */
export function normaliseInviteCode(input: unknown): string {
  if (typeof input !== 'string') return '';
  const code = input.replace(/[\s-]/g, '').toUpperCase();
  return INVITE_CODE_PATTERN.test(code) ? code : '';
}

/** Only this hash is stored; the plain code is shown to the owner once. */
export function hashInviteCode(code: string, pepper: string): string {
  if (!pepper) throw new Error('Invite code pepper is required');
  return createHmac('sha256', pepper).update(`team-invite:v1:${code}`).digest('hex');
}

export function maskPhone(phone: string): string {
  return phone.length >= 4 ? `${phone.slice(0, 2)}******${phone.slice(-2)}` : '****';
}
