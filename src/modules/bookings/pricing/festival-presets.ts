/**
 * Ready-made festival dates the owner can switch on per hotel. Each one
 * becomes an ordinary price rule (every room type, +20% by default) that the
 * owner can then edit or remove. Dates are the main national dates, widened
 * by a day or two around the festival; some festivals fall a day apart in
 * different states, so the owner can adjust the dates.
 *
 * Source: officeholidays.com India 2027 calendar, read Dec 25, 2026.
 */
export interface FestivalPreset {
  key: string;
  name: string;
  startsOn: string;
  endsOn: string;
}

export const DEFAULT_PRESET_PERCENT = 20;

export const FESTIVAL_PRESETS: FestivalPreset[] = [
  { key: 'new-year-2027', name: "New Year's Eve 2027", startsOn: '2026-12-31', endsOn: '2027-01-01' },
  { key: 'sankranti-2027', name: 'Sankranti and Pongal 2027', startsOn: '2027-01-13', endsOn: '2027-01-16' },
  { key: 'republic-day-2027', name: 'Republic Day weekend 2027', startsOn: '2027-01-23', endsOn: '2027-01-26' },
  { key: 'eid-ul-fitr-2027', name: 'Eid ul-Fitr 2027', startsOn: '2027-03-09', endsOn: '2027-03-11' },
  { key: 'holi-2027', name: 'Holi 2027', startsOn: '2027-03-21', endsOn: '2027-03-23' },
  { key: 'independence-day-2027', name: 'Independence Day weekend 2027', startsOn: '2027-08-13', endsOn: '2027-08-15' },
  { key: 'ganesh-chaturthi-2027', name: 'Ganesh Chaturthi 2027', startsOn: '2027-09-03', endsOn: '2027-09-05' },
  { key: 'onam-2027', name: 'Onam 2027', startsOn: '2027-09-11', endsOn: '2027-09-14' },
  { key: 'dussehra-2027', name: 'Dussehra 2027', startsOn: '2027-10-08', endsOn: '2027-10-10' },
  { key: 'diwali-2027', name: 'Diwali 2027', startsOn: '2027-10-27', endsOn: '2027-10-31' },
  { key: 'christmas-2027', name: 'Christmas 2027', startsOn: '2027-12-24', endsOn: '2027-12-26' },
  { key: 'new-year-2028', name: "New Year's Eve 2028", startsOn: '2027-12-31', endsOn: '2028-01-01' },
];

/** Presets whose dates haven't fully passed on IST date `today`. */
export function upcomingPresets(today: string): FestivalPreset[] {
  return FESTIVAL_PRESETS.filter((p) => p.endsOn >= today);
}
