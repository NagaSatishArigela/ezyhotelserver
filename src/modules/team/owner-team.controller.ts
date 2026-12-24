import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PropertyRole } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PropertyRoles } from '../auth/decorators/property-roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PropertyRoleGuard } from '../auth/guards/property-role.guard';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { CreateTeamInviteDto } from './dto/create-team-invite.dto';
import { TeamService } from './team.service';

/** Owner-only team management for one property. */
@ApiTags('Owner / Team')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PropertyRoleGuard)
@PropertyRoles(PropertyRole.OWNER)
@Controller('owner/properties/:propertyId/team')
export class OwnerTeamController {
  constructor(private readonly team: TeamService) {}

  @ApiOperation({ summary: 'Team members and invites for a property' })
  @Get()
  list(@Param('propertyId', ParseUUIDPipe) propertyId: string) {
    return this.team.listTeam(propertyId);
  }

  @ApiOperation({ summary: 'Invite a manager or staff member (returns the 8-character code once)' })
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post('invites')
  createInvite(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateTeamInviteDto,
  ) {
    return this.team.createInvite(propertyId, user, dto);
  }

  @ApiOperation({ summary: 'Revoke a pending invite' })
  @Delete('invites/:inviteId')
  revokeInvite(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('inviteId', ParseUUIDPipe) inviteId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.team.revokeInvite(propertyId, inviteId, user);
  }

  @ApiOperation({ summary: 'Remove a manager or staff member (never an owner, never yourself)' })
  @Delete('members/:userId')
  removeMember(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.team.removeMember(propertyId, userId, user);
  }
}
