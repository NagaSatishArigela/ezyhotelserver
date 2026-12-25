import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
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
  DeskCheckInDto,
  DeskCheckOutDto,
  DeskExtendDto,
  DeskExtendQuoteDto,
  DeskFormCDto,
  DeskNoteDto,
  DeskOptionalReasonDto,
  DeskPaymentDto,
  DeskReasonDto,
  OwnerBookingsQueryDto,
} from './dto/desk.dto';

/**
 * Owner/manager/staff view of a property's bookings and every desk action on
 * one booking. The booking must belong to the route's property (404 otherwise).
 * The list and dashboard moved here from OwnerBookingsController (M11).
 */
@ApiTags('Desk')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PropertyRoleGuard)
@PropertyRoles(PropertyRole.OWNER, PropertyRole.MANAGER, PropertyRole.STAFF)
@Controller('owner/properties/:propertyId')
export class DeskBookingsController {
  constructor(
    private readonly board: DeskBoardService,
    private readonly actions: DeskActionsService,
  ) {}

  @ApiOperation({ summary: "List a property's bookings (status, source, q, IST date filters)" })
  @Get('bookings')
  list(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Query() query: OwnerBookingsQueryDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.board.listBookings(propertyId, query, user);
  }

  @ApiOperation({ summary: 'Booking detail with notes, history, extensions and desk payments' })
  @Get('bookings/:bookingId')
  detail(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.board.bookingDetail(propertyId, bookingId, user);
  }

  @ApiOperation({ summary: 'Dashboard headline stats (revenue null for managers unless the owner allows it)' })
  @Get('dashboard')
  dashboard(@Param('propertyId', ParseUUIDPipe) propertyId: string, @CurrentUser() user: JwtPayload) {
    return this.board.dashboard(propertyId, user);
  }

  @ApiOperation({ summary: 'Check in an app booking at the desk' })
  @HttpCode(HttpStatus.OK)
  @Post('bookings/:bookingId/check-in')
  checkIn(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: DeskCheckInDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.checkIn(propertyId, bookingId, dto, user);
  }

  @ApiOperation({ summary: 'Check out (409 early_checkout unless early=true when > 15 min remain)' })
  @HttpCode(HttpStatus.OK)
  @Post('bookings/:bookingId/check-out')
  checkOut(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: DeskCheckOutDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.checkOut(propertyId, bookingId, dto, user);
  }

  @ApiOperation({ summary: 'Mark a no-show (no refund)' })
  @HttpCode(HttpStatus.OK)
  @Post('bookings/:bookingId/no-show')
  noShow(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: DeskOptionalReasonDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.noShow(propertyId, bookingId, dto, user);
  }

  @ApiOperation({ summary: 'Reinstate a no-show (capacity re-checked)' })
  @HttpCode(HttpStatus.OK)
  @Post('bookings/:bookingId/reinstate')
  reinstate(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: DeskReasonDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.reinstate(propertyId, bookingId, dto.reason, user);
  }

  @ApiOperation({ summary: 'Cancel and refund (staff: never; manager: app booking before check-in, walk-in within 15 min; owner: anytime)' })
  @HttpCode(HttpStatus.OK)
  @Post('bookings/:bookingId/cancel')
  cancel(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: DeskReasonDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.cancel(propertyId, bookingId, dto.reason, user);
  }

  @ApiOperation({ summary: 'Collect the amount due (admin extensions) at the desk: desk payment + ledger' })
  @HttpCode(HttpStatus.OK)
  @Post('bookings/:bookingId/collect')
  collect(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: DeskPaymentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.collect(propertyId, bookingId, dto, user);
  }

  @ApiOperation({ summary: 'Add a desk note (request, complaint, damage, lost item, police, other)' })
  @Post('bookings/:bookingId/notes')
  addNote(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: DeskNoteDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.addNote(propertyId, bookingId, dto, user);
  }

  @ApiOperation({ summary: 'Record the Form C acknowledgement number (Form C filed)' })
  @Patch('bookings/:bookingId/form-c')
  formC(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: DeskFormCDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.recordFormC(propertyId, bookingId, dto.formCRef, user);
  }

  @ApiOperation({ summary: 'Price and availability of extra hours at the desk' })
  @HttpCode(HttpStatus.OK)
  @Post('bookings/:bookingId/extend/quote')
  extendQuote(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: DeskExtendQuoteDto,
  ) {
    return this.actions.extendQuote(propertyId, bookingId, dto.hours);
  }

  @ApiOperation({ summary: 'Extend a stay at the desk (desk payment + ledger)' })
  @HttpCode(HttpStatus.OK)
  @Post('bookings/:bookingId/extend')
  extend(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: DeskExtendDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.actions.extend(propertyId, bookingId, dto, user);
  }
}
