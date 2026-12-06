import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { AttendanceBoardQuery, AttendanceCorrectionDto, AttendanceMonthQuery, AttendancePunchDto, AttendanceSummaryQuery, ShiftAssignDto, ShiftDto } from './attendance.dto';
import { AttendanceService } from './attendance.service';

// ================================================================ the employee's own

/** Any staff member records their own day, from anywhere: the phone's position is kept for review only. */
@ApiTags('HR · attendance')
@Controller('hr/me/attendance')
@ApiBearerAuth()
export class AttendanceSelfController {
  constructor(private attendance: AttendanceService) {}

  @Get()
  @ApiOperation({ summary: 'My working day now: shift, check-in and out, status' })
  today(@Req() req) {
    return this.attendance.myToday(req.user.userId);
  }

  @Post('check-in')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Check in, with the phone’s position when it gave one' })
  checkIn(@Req() req, @Body() dto: AttendancePunchDto) {
    return this.attendance.checkIn(req.user.userId, dto);
  }

  @Post('check-out')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Check out of the open working day' })
  checkOut(@Req() req, @Body() dto: AttendancePunchDto) {
    return this.attendance.checkOut(req.user.userId, dto);
  }

  @Get('month')
  @ApiOperation({ summary: 'My attendance for a month, day by day, with totals' })
  month(@Req() req, @Query() query: AttendanceMonthQuery) {
    return this.attendance.myMonth(req.user.userId, query.month);
  }
}

// ================================================================ HR

@ApiTags('HR · attendance')
@Controller('hr/attendance')
@ApiBearerAuth()
export class AttendanceController {
  constructor(private attendance: AttendanceService) {}

  @Get('board')
  @RequirePermission('attendance.view', 'attendance.manage', 'hr.view')
  @ApiOperation({ summary: 'Who checked in, is late, absent, on leave or on a trip on a day' })
  board(@Req() req, @Query() query: AttendanceBoardQuery) {
    return this.attendance.board(req.user, query);
  }

  @Get('summary')
  @RequirePermission('attendance.view', 'attendance.manage', 'hr.view')
  @ApiOperation({ summary: 'Each employee’s month in totals: late and early minutes, absences, leave, trips' })
  summary(@Req() req, @Query() query: AttendanceSummaryQuery) {
    return this.attendance.summary(req.user, query);
  }

  @Get('shifts')
  @RequirePermission('attendance.view', 'attendance.manage', 'hr.view')
  @ApiOperation({ summary: 'The shifts, with how many work each today' })
  shifts(@Query('all') all?: string) {
    return this.attendance.shifts(all === 'true');
  }

  @Post('shifts')
  @RequirePermission('attendance.manage')
  @ApiOperation({ summary: 'Add a shift' })
  createShift(@Body() dto: ShiftDto) {
    return this.attendance.saveShift(null, dto);
  }

  @Put('shifts/:id')
  @RequirePermission('attendance.manage')
  @ApiOperation({ summary: 'Change a shift; days already recorded keep the times they had' })
  updateShift(@Param('id') id: string, @Body() dto: ShiftDto) {
    return this.attendance.saveShift(id, dto);
  }

  @Get('staff')
  @RequirePermission('attendance.view', 'attendance.manage', 'hr.view')
  @ApiOperation({ summary: 'Staff in reach with their shift today and changes scheduled' })
  staff(@Req() req, @Query() query: AttendanceBoardQuery) {
    return this.attendance.staffShifts(req.user, query);
  }

  @Post('assignments')
  @RequirePermission('attendance.manage')
  @ApiOperation({ summary: 'Put employees on a shift from a date (or off shift work)' })
  assign(@Req() req, @Body() dto: ShiftAssignDto) {
    return this.attendance.assign(req.user, dto);
  }

  @Delete('assignments/:id')
  @RequirePermission('attendance.manage')
  @ApiOperation({ summary: 'Remove one shift assignment' })
  removeAssignment(@Req() req, @Param('id') id: string) {
    return this.attendance.removeAssignment(req.user, id);
  }

  @Get('employees/:userId')
  @RequirePermission('attendance.view', 'attendance.manage', 'hr.view')
  @ApiOperation({ summary: 'One employee’s month, day by day, with corrections and locations' })
  employee(@Req() req, @Param('userId') userId: string, @Query() query: AttendanceMonthQuery) {
    return this.attendance.employeeMonth(req.user, userId, query.month);
  }

  @Put('employees/:userId/days/:day')
  @RequirePermission('attendance.manage')
  @ApiOperation({ summary: 'Correct one day by hand, with the reason; the change is kept with what it was before' })
  correct(@Req() req, @Param('userId') userId: string, @Param('day') day: string, @Body() dto: AttendanceCorrectionDto) {
    return this.attendance.correct(req.user, userId, day, dto);
  }
}
