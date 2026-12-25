import { PropertyAccessService } from '../property-access.service';
import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthService } from '../services/auth.service';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { JwtPayload } from '../interfaces/jwt-payload.interface';
import { PrismaService } from '../../database/prisma.service';

type MeRequest = Request & { user?: JwtPayload };

@ApiTags('Me')
@UseGuards(JwtAuthGuard)
@Controller()
export class MeController {
  constructor(
    private readonly access: PropertyAccessService,
    private readonly authService: AuthService,
    private readonly prisma: PrismaService,
  ) {}

  @ApiOperation({ summary: 'Get current authenticated user profile' })
  @ApiOkResponse({ description: 'Authenticated user profile returned' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  @Get('auth/me')
  me(@Req() request: MeRequest) {
    return this.authService.getProfile(request.user as JwtPayload);
  }

  @ApiOperation({ summary: 'Get current user capabilities for onboarding and admin flows' })
  @ApiOkResponse({ description: 'User capabilities returned' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  @Get('me/capabilities')
  capabilities(@Req() request: MeRequest) {
    return this.authService.getCapabilities(request.user as JwtPayload);
  }

  @ApiOperation({ summary: 'Get current user onboarding state' })
  @ApiOkResponse({ description: 'User onboarding state returned' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  @Get('me/onboarding')
  onboarding(@Req() request: MeRequest) {
    return this.authService.getOnboarding(request.user as JwtPayload);
  }

  /**
   * Every property the user can work on. One list serves both portal
   * versions: the M11 fields (id, city, role, submissionRef) and develop's
   * hotel-access fields (propertyId, isApplicant, roleName, permissions).
   * `role` is OWNER for the applicant even before approval (the wizard needs
   * it); what they may do is always `permissions`, empty until approved.
   */
  @ApiOperation({ summary: 'Every property the user can work on, with their role and permissions there' })
  @ApiOkResponse({ description: '[{ id, propertyId, name, city, status, role, roleName, submissionRef, isActive, isApplicant, permissions }]' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  @SkipThrottle({ upload: true })
  @Get('me/properties')
  async properties(@Req() request: MeRequest) {
    const user = request.user as JwtPayload;
    const [rows, memberships] = await Promise.all([
      this.authService.listMyProperties(user),
      this.access.memberships(user.id),
    ]);
    const byId = new Map(memberships.map((m) => [m.propertyId, m]));
    return rows.map((row) => {
      const m = byId.get(row.id);
      return {
        ...row,
        propertyId: row.id,
        isApplicant: m?.isApplicant ?? false,
        roleName: m?.roleName ?? row.role,
        permissions: m?.permissions ?? [],
      };
    });
  }

  @ApiOperation({ summary: "Get the owner's most recent property status (for portal routing)" })
  @ApiOkResponse({ description: 'Property status or nulls if owner has no property yet' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  @Get('me/property-status')
  async propertyStatus(@Req() request: MeRequest) {
    const { id } = request.user as JwtPayload;
    const property = await this.prisma.property.findFirst({
      where: { ownerId: id },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, submissionRef: true, draftStep: true },
    });
    return property ?? { id: null, status: null, submissionRef: null, draftStep: null };
  }
}
