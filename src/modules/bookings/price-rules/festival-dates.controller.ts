import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { GlobalRole } from '@prisma/client';
import { Roles } from '../../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { CreateFestivalDateDto, UpdateFestivalDateDto } from './price-rules.dto';
import { FestivalDatesService } from './festival-dates.service';

/** Super admin: the festival dates every hotel can switch on. */
@ApiTags('Super Admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(GlobalRole.SUPER_ADMIN)
@Controller('super-admin/festival-dates')
export class FestivalDatesController {
  constructor(private readonly festivals: FestivalDatesService) {}

  @ApiOperation({ summary: 'Every festival date, past ones included' })
  @Get()
  list() {
    return this.festivals.all();
  }

  @ApiOperation({ summary: 'Add a festival for every hotel' })
  @Post()
  create(@Body() dto: CreateFestivalDateDto) {
    return this.festivals.create(dto);
  }

  @ApiOperation({ summary: 'Change a festival; hotels that switched it on keep their own dates' })
  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateFestivalDateDto) {
    return this.festivals.update(id, dto);
  }

  @ApiOperation({ summary: 'Remove a festival; hotels keep their own festival prices' })
  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.festivals.remove(id);
  }
}
