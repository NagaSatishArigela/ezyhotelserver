import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { OwnerTeamController } from './owner-team.controller';
import { TeamInvitesController } from './team-invites.controller';
import { TeamService } from './team.service';

/**
 * Property team (M11): owner invites, invite acceptance and invite-based
 * registration. Depends on AuthModule (one way) for AuthService and the
 * property-role guard; AuthModule never imports this module.
 */
@Module({
  imports: [AuthModule],
  controllers: [OwnerTeamController, TeamInvitesController],
  providers: [TeamService],
})
export class TeamModule {}
