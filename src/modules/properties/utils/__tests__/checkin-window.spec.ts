import { checkinWindowProblem } from '../checkin-window';

describe('checkinWindowProblem (CTO P1 #9)', () => {
  it('without a night desk the window must sit inside 06:00–22:00 IST', () => {
    expect(checkinWindowProblem('06:00', '22:00', false)).toBeNull();
    expect(checkinWindowProblem('09:00', '18:30', false)).toBeNull();
    expect(checkinWindowProblem('05:30', '22:00', false)).toMatch(/between 06:00 and 22:00/);
    expect(checkinWindowProblem('06:00', '23:00', false)).toMatch(/night desk/);
    expect(checkinWindowProblem('20:00', '07:00', false)).toMatch(/between 06:00 and 22:00/); // across midnight
  });

  it('a night desk allows any window', () => {
    expect(checkinWindowProblem('00:00', '23:59', true)).toBeNull();
    expect(checkinWindowProblem('20:00', '07:00', true)).toBeNull();
  });
});
