import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PropertyRole } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PropertyRoles } from '../auth/decorators/property-roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PropertyRoleGuard } from '../auth/guards/property-role.guard';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { DeskActionsService } from './desk-actions.service';
import { DeskBoardService } from './desk-board.service';
import {
  DeskDateQueryDto,
  DeskDayCloseDto,
  DeskFreeRoomsQueryDto,
  DeskHandoverDto,
  DeskRegisterQueryDto,
  DeskScanDto,
  DeskSearchQueryDto,
  DeskWalkInDto,
} from './dto/desk.dto';

/** Front desk board, walk-ins, shift handover, day close and guest register. Owner, manager and staff. */
@ApiTags('Desk')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PropertyRoleGuard)
@PropertyRoles(PropertyRole.OWNER, PropertyRole.MANAGER, PropertyRole.STAFF)
@Controller('owner/properties/:propertyId/desk')
export class DeskController {
  constructor(
    private readonly board: DeskBoardService,
    private readonly actions: DeskActionsService,
  ) {}

  @ApiOperation({ summary: 'Today board: arrivals, in house, departures, overdue, no-shows, attention, free rooms' })
  @Get('today')
  today(@Param('propertyId', ParseUUIDPipe) propertyId: string, @CurrentUser() user: JwtPayload) {
    return this.board.today(propertyId, user);
  }

  @ApiOperation({ summary: 'Find up to 10 bookings by booking number, guest name or phone digits' })
  @Get('search')
  search(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Query() query: DeskSearchQueryDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.board.search(propertyId, query.q, user);
  }

  @ApiOperation({ summary: 'Look up a guest QR (409 with a plain message when it cannot be used)' })
  @HttpCode(HttpStatus.OK)
  @Post('scan')
  scan(@Param('propertyId', ParseUUIDPipe) propertyId: string, @Body() dto: DeskScanDto, @CurrentUser() user: JwtPayload) {
    return this.board.scan(propertyId, dto.qrCode, user);
  }

  @ApiOperation({ summary: 'Room types free for a stay of N hours from now (or from)' })
  @Get('free-rooms')
  freeRooms(@Param('propertyId', ParseUUIDPipe) propertyId: string, @Query() query: DeskFreeRoomsQueryDto) {
    return this.board.freeRooms(propertyId, query.hours, query.from);
  }

  @ApiOperation({ summary: 'Book and check in a walk-in guest (price from the server; desk payment)' })
  @Post('walk-ins')
  walkIn(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Body() dto: DeskWalkInDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.createWalkIn(propertyId, dto, user);
  }

  @ApiOperation({ summary: 'Rooms timeline for a business day (6 AM → 6 AM IST)' })
  @Get('timeline')
  timeline(@Param('propertyId', ParseUUIDPipe) propertyId: string, @Query() query: DeskDateQueryDto) {
    return this.board.timeline(propertyId, query.date);
  }

  @ApiOperation({ summary: 'Latest handover, your actions and desk money this shift' })
  @Get('handover')
  handover(@Param('propertyId', ParseUUIDPipe) propertyId: string, @CurrentUser() user: JwtPayload) {
    return this.board.handover(propertyId, user);
  }

  @ApiOperation({ summary: 'Hand over to the next shift (cash/UPI/card totals computed by the server)' })
  @Post('handover')
  createHandover(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Body() dto: DeskHandoverDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.board.createHandover(propertyId, dto.text, user);
  }

  @ApiOperation({ summary: 'Acknowledge the previous shift’s handover' })
  @HttpCode(HttpStatus.OK)
  @Post('handover/:handoverId/ack')
  ackHandover(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('handoverId', ParseUUIDPipe) handoverId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.board.acknowledgeHandover(propertyId, handoverId, user);
  }

  @ApiOperation({ summary: 'Day close preview' })
  @Get('day-close')
  dayClosePreview(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Query() query: DeskDateQueryDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.board.dayClosePreview(propertyId, query.date, user);
  }

  @ApiOperation({ summary: 'Close the day (409 if already closed)' })
  @Post('day-close')
  closeDay(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Body() dto: DeskDayCloseDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.board.closeDay(propertyId, dto.date, user);
  }

  @ApiOperation({ summary: 'Guest register (check-ins between two IST dates, max 31 days)' })
  @Get('guest-register')
  guestRegister(@Param('propertyId', ParseUUIDPipe) propertyId: string, @Query() query: DeskRegisterQueryDto) {
    return this.board.guestRegister(propertyId, query.from, query.to);
  }
}
