import { linkRowsJson } from '../payouts.repository';

describe('linkRowsJson', () => {
  it('uses the snake_case keys that jsonb_to_recordset maps to the AS b(...) columns', () => {
    const json = linkRowsJson([{ bookingId: 'b-1', ownerGrossPaise: 51000, tdsPaise: 510 }]);
    expect(JSON.parse(json)).toEqual([{ booking_id: 'b-1', owner_gross_paise: 51000, tds_paise: 510 }]);
  });
});
