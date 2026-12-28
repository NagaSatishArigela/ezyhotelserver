import { linkRowsJson } from '../payouts.repository';

describe('linkRowsJson', () => {
  it('uses the snake_case keys that jsonb_to_recordset maps to the AS b(...) columns', () => {
    const json = linkRowsJson([{ bookingId: 'b-1', ownerGrossPaise: 51000, tdsPaise: 510, gstToHotelPaise: 3000, commissionGstPaise: 1620, tcsPaise: 300 }]);
    expect(JSON.parse(json)).toEqual([
      { booking_id: 'b-1', owner_gross_paise: 51000, tds_paise: 510, gst_to_hotel_paise: 3000, commission_gst_paise: 1620, tcs_paise: 300 },
    ]);
  });
});
