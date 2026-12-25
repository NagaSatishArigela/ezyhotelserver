import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateSettingsDto } from '../update-settings.dto';

describe('UpdateSettingsDto.walkInCommissionPct', () => {
  it('is capped at 0 until payouts net walk-in commission', async () => {
    const errs = await validate(plainToInstance(UpdateSettingsDto, { walkInCommissionPct: 5 }));
    expect(errs.map((e) => e.property)).toContain('walkInCommissionPct');
    expect(JSON.stringify(errs)).toMatch(/must stay 0/);
    expect(await validate(plainToInstance(UpdateSettingsDto, { walkInCommissionPct: 0 }))).toEqual([]);
  });
});
