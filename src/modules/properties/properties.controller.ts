import { ApplicationAccess, PropertyPermission } from '../auth/property-permissions';
import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PropertyRoleGuard } from '../auth/guards/property-role.guard';
import { PropertyAccessService } from '../auth/property-access.service';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import {
  CreateDraftResult,
  DraftView,
  OwnerSettingsView,
  PropertiesService,
  SaveStepResult,
  StatusView,
  SubmitResult,
} from './properties.service';
import { UpdateOwnerSettingsDto } from './dto/owner-settings.dto';
import { UpdateRoomDto } from './dto/update-room.dto';

@ApiTags('Properties')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('properties')
export class PropertiesController {
  constructor(
    private readonly propertiesService: PropertiesService,
    private readonly access: PropertyAccessService,
  ) {}

  @ApiOperation({ summary: 'Create a new property onboarding draft' })
  @Post('draft')
  createDraft(@CurrentUser() user: JwtPayload): Promise<CreateDraftResult> {
    return this.propertiesService.createDraft(user.id);
  }

  @ApiOperation({ summary: 'Auto-save a wizard step (1-5) for a draft property' })
  // Onboarding autosave fires frequently as the owner fills the wizard; exempt
  // it from the strict write and hourly file-upload tiers (the 200/min default
  // still caps abuse).
  @SkipThrottle({ strict: true, upload: true })
  @UseGuards(PropertyRoleGuard)
  @ApplicationAccess()
  @Patch(':propertyId/step/:stepNum')
  saveStep(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('stepNum', ParseIntPipe) stepNum: number,
    @Body() body: Record<string, unknown>,
  ): Promise<SaveStepResult> {
    return this.propertiesService.saveStep(propertyId, stepNum, body);
  }

  @ApiOperation({ summary: 'Get the current onboarding draft state' })
  @UseGuards(PropertyRoleGuard)
  @ApplicationAccess()
  @Get(':propertyId/draft')
  getDraft(@Param('propertyId', ParseUUIDPipe) propertyId: string): Promise<DraftView> {
    return this.propertiesService.getDraft(propertyId);
  }

  @ApiOperation({ summary: 'Submit a draft property for review' })
  @UseGuards(PropertyRoleGuard)
  @ApplicationAccess()
  @Post(':propertyId/submit')
  submit(@Param('propertyId', ParseUUIDPipe) propertyId: string): Promise<SubmitResult> {
    return this.propertiesService.submit(propertyId);
  }

  @ApiOperation({ summary: 'Get the submission status and review timeline' })
  @UseGuards(PropertyRoleGuard)
  @ApplicationAccess()
  @Get(':propertyId/status')
  getStatus(@Param('propertyId', ParseUUIDPipe) propertyId: string): Promise<StatusView> {
    return this.propertiesService.getStatus(propertyId);
  }

  @ApiOperation({ summary: 'Resubmit a property after a requested revision' })
  @UseGuards(PropertyRoleGuard)
  @ApplicationAccess()
  @Patch(':propertyId/revise')
  revise(@Param('propertyId', ParseUUIDPipe) propertyId: string): Promise<SubmitResult> {
    return this.propertiesService.revise(propertyId);
  }

  @ApiOperation({ summary: 'Get owner-editable operational settings' })
  @UseGuards(PropertyRoleGuard)
  @PropertyPermission('manage_settings')
  @Get(':propertyId/settings')
  getSettings(@Param('propertyId', ParseUUIDPipe) propertyId: string): Promise<OwnerSettingsView> {
    return this.propertiesService.getSettings(propertyId);
  }

  @ApiOperation({ summary: 'Update owner-editable operational settings' })
  @UseGuards(PropertyRoleGuard)
  @PropertyPermission('manage_settings')
  @Patch(':propertyId/settings')
  updateSettings(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Body() dto: UpdateOwnerSettingsDto,
  ): Promise<OwnerSettingsView> {
    return this.propertiesService.updateSettings(propertyId, dto);
  }

  @ApiOperation({ summary: "List the property's room types (owner or manager)" })
  @UseGuards(PropertyRoleGuard)
  @PropertyPermission(['manage_rooms', 'view_availability'])
  @Get(':propertyId/rooms')
  getRooms(@Param('propertyId', ParseUUIDPipe) propertyId: string) {
    return this.propertiesService.getRooms(propertyId);
  }

  @ApiOperation({ summary: 'Edit a room type (count, rates, occupancy)' })
  @UseGuards(PropertyRoleGuard)
  @PropertyPermission('manage_rooms')
  @Patch(':propertyId/rooms/:roomId')
  async updateRoom(
    @CurrentUser() user: JwtPayload,
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('roomId', ParseUUIDPipe) roomId: string,
    @Body() dto: UpdateRoomDto,
  ) {
    // Prices are money: managers may change counts and occupancy, but a rate
    // change also needs manage_settings (owner and hotel admin by default).
    if (dto.hourlyRate !== undefined || dto.fulldayRate !== undefined) {
      await this.access.authorize(user, propertyId, 'manage_settings');
    }
    return this.propertiesService.updateRoom(propertyId, roomId, dto);
  }
}
