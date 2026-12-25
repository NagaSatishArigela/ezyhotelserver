import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PropertyRole } from '@prisma/client';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { PropertyRoles } from '../../auth/decorators/property-roles.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PropertyRoleGuard } from '../../auth/guards/property-role.guard';
import { JwtPayload } from '../../auth/interfaces/jwt-payload.interface';
import { CreatePriceRuleDto, EnablePresetDto, UpdatePriceRuleDto } from './price-rules.dto';
import { PriceRulesService } from './price-rules.service';

/** Festival prices: owner-set dated price rules for one hotel. */
@ApiTags('Festival prices')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PropertyRoleGuard)
@Controller('owner/properties/:propertyId/price-rules')
export class PriceRulesController {
  constructor(private readonly rules: PriceRulesService) {}

  @ApiOperation({ summary: 'Festival prices and ready-made festivals. Owner and manager can view.' })
  @PropertyRoles(PropertyRole.OWNER, PropertyRole.MANAGER)
  @Get()
  list(@Param('propertyId', ParseUUIDPipe) propertyId: string) {
    return this.rules.list(propertyId);
  }

  @ApiOperation({ summary: 'Add a festival price. Owner only.' })
  @PropertyRoles(PropertyRole.OWNER)
  @Post()
  create(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Body() dto: CreatePriceRuleDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.rules.create(propertyId, dto, user.id);
  }

  @ApiOperation({ summary: 'Change a festival price. Owner only. Bookings already made keep their price.' })
  @PropertyRoles(PropertyRole.OWNER)
  @Patch(':ruleId')
  update(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
    @Body() dto: UpdatePriceRuleDto,
  ) {
    return this.rules.update(propertyId, ruleId, dto);
  }

  @ApiOperation({ summary: 'Remove a festival price. Owner only.' })
  @PropertyRoles(PropertyRole.OWNER)
  @Delete(':ruleId')
  remove(@Param('propertyId', ParseUUIDPipe) propertyId: string, @Param('ruleId', ParseUUIDPipe) ruleId: string) {
    return this.rules.remove(propertyId, ruleId);
  }

  @ApiOperation({ summary: 'Switch a ready-made festival on (every room type). Owner only.' })
  @PropertyRoles(PropertyRole.OWNER)
  @Put('presets/:key')
  enablePreset(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('key') key: string,
    @Body() dto: EnablePresetDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.rules.enablePreset(propertyId, key, dto.percent, user.id);
  }

  @ApiOperation({ summary: 'Switch a ready-made festival off. Owner only.' })
  @PropertyRoles(PropertyRole.OWNER)
  @Delete('presets/:key')
  disablePreset(@Param('propertyId', ParseUUIDPipe) propertyId: string, @Param('key') key: string) {
    return this.rules.disablePreset(propertyId, key);
  }
}
