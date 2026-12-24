import { Body, Controller, Param, ParseUUIDPipe, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PropertyRole } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PropertyRoles } from '../auth/decorators/property-roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PropertyRoleGuard } from '../auth/guards/property-role.guard';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { DeskActionsService } from './desk-actions.service';
import { OutOfOrderDto, PauseRoomDto } from './dto/desk.dto';

/** Room-type availability switches. `:roomId` is a RoomType id of the route's property. */
@ApiTags('Desk')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PropertyRoleGuard)
@Controller('owner/properties/:propertyId/rooms')
export class DeskRoomsController {
  constructor(private readonly actions: DeskActionsService) {}

  @ApiOperation({ summary: 'Take rooms out of sale (repairs). Owner, manager, staff.' })
  @PropertyRoles(PropertyRole.OWNER, PropertyRole.MANAGER, PropertyRole.STAFF)
  @Patch(':roomId/out-of-order')
  outOfOrder(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('roomId', ParseUUIDPipe) roomId: string,
    @Body() dto: OutOfOrderDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.setOutOfOrder(propertyId, roomId, dto, user);
  }

  @ApiOperation({ summary: 'Pause or resume app sales of a room type. Owner only.' })
  @PropertyRoles(PropertyRole.OWNER)
  @Patch(':roomId/pause')
  pause(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('roomId', ParseUUIDPipe) roomId: string,
    @Body() dto: PauseRoomDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.setPaused(propertyId, roomId, dto.paused, user);
  }
}
