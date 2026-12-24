import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { StripTags } from '../../../common/decorators/strip-tags.decorator';
import { RegisterDto } from '../../auth/dto/register.dto';
import { INVITE_CODE_PATTERN, cleanInviteCodeInput } from '../team-codes';

/**
 * New manager/staff account from an invite. Same verificationToken, email and
 * password rules as POST /auth/register (inherited), plus the invite code and
 * the person's name.
 */
export class TeamInviteRegisterDto extends RegisterDto {
  @ApiProperty({ example: 'K7MP3QXZ' })
  @Transform(({ value }) => cleanInviteCodeInput(value))
  @Matches(INVITE_CODE_PATTERN, { message: 'code must be the 8-character invite code' })
  code: string;

  @ApiProperty({ example: 'Ravi Kumar' })
  @StripTags()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name: string;
}
