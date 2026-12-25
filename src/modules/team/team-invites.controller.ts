import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { AcceptTeamInviteDto } from './dto/accept-team-invite.dto';
import { TeamInviteRegisterDto } from './dto/team-invite-register.dto';
import { TeamService } from './team.service';

@ApiTags('Team')
@Controller()
export class TeamInvitesController {
  constructor(private readonly team: TeamService) {}

  @ApiOperation({ summary: "Accept a team invite with the logged-in account (phone must match the invite)" })
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('team/invites/accept')
  accept(@CurrentUser() user: JwtPayload, @Body() dto: AcceptTeamInviteDto) {
    return this.team.acceptInvite(user, dto.code);
  }

  @ApiOperation({ summary: 'Create a manager/staff account from an invite code (phone verified by OTP)' })
  @Throttle({ default: { limit: 5, ttl: 60_000 }, strict: { limit: 5, ttl: 60_000 } })
  @Post('auth/team-invite/register')
  register(@Body() dto: TeamInviteRegisterDto, @Req() request: Request) {
    return this.team.registerWithInvite(dto, {
      device: request.get('user-agent'),
      ip: request.ip,
    });
  }
}
