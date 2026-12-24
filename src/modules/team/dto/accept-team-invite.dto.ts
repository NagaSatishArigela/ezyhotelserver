import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { Matches } from 'class-validator';
import { INVITE_CODE_PATTERN, cleanInviteCodeInput } from '../team-codes';

export class AcceptTeamInviteDto {
  @ApiProperty({ example: 'K7MP3QXZ', description: '8-character invite code from the owner' })
  @Transform(({ value }) => cleanInviteCodeInput(value))
  @Matches(INVITE_CODE_PATTERN, { message: 'code must be the 8-character invite code' })
  code: string;
}
