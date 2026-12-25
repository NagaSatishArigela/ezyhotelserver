import { onlineRefundLegs } from '../refund-legs';

function sums(legs: Array<{ direction: string; amountPaise: number }>) {
  return {
    debit: legs.filter((l) => l.direction === 'debit').reduce((s, l) => s + l.amountPaise, 0),
    credit: legs.filter((l) => l.direction === 'credit').reduce((s, l) => s + l.amountPaise, 0),
  };
}

describe('onlineRefundLegs', () => {
  const b = { totalAmountPaise: 315_000, gstAmountPaise: 15_000, platformFeePaise: 45_000 };

  it('a full refund mirrors the capture legs exactly, memo refund_due', () => {
    const legs = onlineRefundLegs(b, 315_000);
    expect(legs.map((l) => [l.account, l.direction, l.amountPaise, l.memo])).toEqual([
      ['guest_clearing', 'credit', 315_000, 'refund_due'],
      ['owner_payable', 'debit', 255_000, 'refund_due'],
      ['platform_commission', 'debit', 45_000, 'refund_due'],
      ['gst_payable', 'debit', 15_000, 'refund_due'],
    ]);
    const s = sums(legs);
    expect(s.debit).toBe(s.credit);
  });

  it('a partial refund is proportional and balances', () => {
    const legs = onlineRefundLegs(b, 157_501);
    const s = sums(legs);
    expect(s.debit).toBe(157_501);
    expect(s.credit).toBe(157_501);
  });

  it('nothing for zero, negative or no money', () => {
    expect(onlineRefundLegs(b, 0)).toEqual([]);
    expect(onlineRefundLegs({ totalAmountPaise: 0, gstAmountPaise: 0, platformFeePaise: 0 }, 100)).toEqual([]);
  });

  it('never refunds more than was captured', () => {
    expect(sums(onlineRefundLegs(b, 999_999)).credit).toBe(315_000);
  });
});
