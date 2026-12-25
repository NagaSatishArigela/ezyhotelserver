import { festivalKey } from '../../price-rules/festival-dates.service';
import { PricingService } from '../pricing.service';

describe("a hotel's own commission rate", () => {
  const pricing = new PricingService({} as never);
  const cfg = { commissionPct: 12, walkInCommissionPct: 0 } as never;

  it('uses the platform default when the hotel has none', () => {
    expect(pricing.forProperty(cfg, { commissionPctOverride: null })).toBe(cfg);
    expect(pricing.forProperty(cfg, null)).toBe(cfg);
  });

  it("uses the hotel's rate for app bookings and leaves walk-ins alone", () => {
    const own = pricing.forProperty(cfg, { commissionPctOverride: '8.50' });
    expect(own).toMatchObject({ commissionPct: 8.5, walkInCommissionPct: 0, hotelCommission: true });
    expect(pricing.forProperty(cfg, { commissionPctOverride: 0 })).toMatchObject({ commissionPct: 0, hotelCommission: true });
  });
});

describe('festival keys', () => {
  it('makes a readable key from the name', () => {
    expect(festivalKey('Diwali 2027')).toBe('diwali-2027');
    expect(festivalKey("New Year's Eve 2028")).toBe('new-year-s-eve-2028');
    expect(festivalKey('  !!  ')).toBe('festival');
    expect(festivalKey('x'.repeat(60)).length).toBeLessThanOrEqual(34);
  });
});
