import {
  INVITE_CODE_ALPHABET,
  INVITE_CODE_PATTERN,
  cleanInviteCodeInput,
  generateInviteCode,
  hashInviteCode,
  maskPhone,
  normaliseInviteCode,
} from '../team-codes';

describe('team invite codes', () => {
  it('generates 8 characters from the unambiguous alphabet', () => {
    expect(INVITE_CODE_ALPHABET).not.toMatch(/[IL O01]/);
    for (let i = 0; i < 200; i += 1) {
      expect(generateInviteCode()).toMatch(INVITE_CODE_PATTERN);
    }
  });

  it('uses the supplied random source', () => {
    expect(generateInviteCode(() => 0)).toBe('AAAAAAAA');
    expect(generateInviteCode((max) => max - 1)).toBe('99999999');
  });

  it('normalises user input', () => {
    expect(normaliseInviteCode('k7mp-3qxz')).toBe('K7MP3QXZ');
    expect(normaliseInviteCode(' K7MP 3QXZ ')).toBe('K7MP3QXZ');
    expect(normaliseInviteCode('K7MP3QX0')).toBe('');
    expect(normaliseInviteCode('K7MP3QX')).toBe('');
    expect(normaliseInviteCode(42)).toBe('');
    expect(cleanInviteCodeInput('ab-cd')).toBe('ABCD');
    expect(cleanInviteCodeInput(5)).toBe(5);
  });

  it('hashes with a pepper and never returns the code', () => {
    const hash = hashInviteCode('K7MP3QXZ', 'pepper-1');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain('K7MP3QXZ');
    expect(hashInviteCode('K7MP3QXZ', 'pepper-1')).toBe(hash);
    expect(hashInviteCode('K7MP3QXZ', 'pepper-2')).not.toBe(hash);
    expect(() => hashInviteCode('K7MP3QXZ', '')).toThrow();
  });

  it('masks phone numbers for logs', () => {
    expect(maskPhone('9876543210')).toBe('98******10');
  });
});
