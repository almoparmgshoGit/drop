import { Body, Controller, Get, Param, Patch, Post, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CreateCityDto, SetCityStaffDto, UpdateCityDto } from './cities.dto';
import { CitiesService } from './cities.service';

/** /cities: list, detail, create, edit, staff. The BranchAccessGuard already refuses a city outside the caller's. */
@ApiTags('Cities')
@Controller('cities')
@ApiBearerAuth()
export class CitiesController {
  constructor(private cities: CitiesService) {}

  @Get()
  @RequirePermission('cities.view', 'cities.manage', 'cash.view', 'remittances.view')
  @ApiOperation({ summary: 'The cities in reach, with their branches, staff and (when allowed) box balance' })
  list(@Req() req) {
    return this.cities.list(req.user);
  }

  @Get(':id')
  @RequirePermission('cities.view', 'cities.manage', 'cash.view', 'remittances.view')
  @ApiOperation({ summary: "A city's details: staff, franchise terms, inter-city commission, branches and box" })
  detail(@Req() req, @Param('id') id: string) {
    return this.cities.detail(req.user, id);
  }

  @Post()
  @RequirePermission('cities.manage')
  @ApiOperation({ summary: 'Add a city (every-city access only); its box «صندوق <name>» is created with it' })
  create(@Req() req, @Body() dto: CreateCityDto) {
    return this.cities.create(req.user, dto);
  }

  @Patch(':id')
  @RequirePermission('cities.manage')
  @ApiOperation({ summary: 'Edit a city, or suspend it once its box is empty and no transfer is pending' })
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateCityDto) {
    return this.cities.update(req.user, id, dto);
  }

  @Put(':id/staff')
  @RequirePermission('cities.manage')
  @ApiOperation({ summary: "Replace the city's managers and box treasurers" })
  setStaff(@Req() req, @Param('id') id: string, @Body() dto: SetCityStaffDto) {
    return this.cities.setStaff(req.user, id, dto);
  }
}
