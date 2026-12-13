import { Body, Controller, Get, Module, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UrgentBroadcastRoles, UrgentBroadcastScope } from '@prisma/client';
import { IsEnum, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { UrgentBroadcastsService } from './urgent-broadcasts.service';

export class CreateUrgentBroadcastDto {
  @IsString() @IsNotEmpty() @MaxLength(500) message!: string;
  @IsEnum(UrgentBroadcastScope) scope!: UrgentBroadcastScope;
  @IsOptional() @IsEnum(UrgentBroadcastRoles) roles?: UrgentBroadcastRoles;
  @IsOptional() @IsString() @MaxLength(64) tripId?: string;
  @IsOptional() @IsString() @MaxLength(64) branchId?: string;
  @IsOptional() @IsIn(['HIGH', 'NORMAL']) priority?: 'HIGH' | 'NORMAL';
}

/**
 * «بث عاجل». Sending and following need alerts.send; the recipient's two routes ask for none, because each reads and
 * answers only the caller's own receipts.
 */
@ApiTags('Urgent broadcasts')
@ApiBearerAuth()
@Controller('urgent-broadcasts')
export class UrgentBroadcastsController {
  constructor(private readonly broadcasts: UrgentBroadcastsService) {}

  @Get('mine')
  @ApiOperation({ summary: "The urgent broadcasts still waiting for the caller's confirmation (marks them delivered)" })
  mine(@Req() req) {
    return this.broadcasts.mine(req.user.userId);
  }

  @Post(':id/ack')
  @ApiOperation({ summary: 'The recipient confirms receiving an urgent broadcast' })
  acknowledge(@Req() req, @Param('id') id: string) {
    return this.broadcasts.acknowledge(req.user.userId, id);
  }

  @Get('options')
  @RequirePermission('alerts.send')
  @ApiOperation({ summary: "Today's trips and the branches an urgent broadcast can go to" })
  options(@Req() req) {
    return this.broadcasts.options(req.user);
  }

  @Get()
  @RequirePermission('alerts.send')
  @ApiOperation({ summary: 'Recent urgent broadcasts with their delivery and confirmation counts' })
  list(@Req() req) {
    return this.broadcasts.list(req.user);
  }

  @Get(':id')
  @RequirePermission('alerts.send')
  @ApiOperation({ summary: 'One urgent broadcast with who received and who confirmed it' })
  detail(@Req() req, @Param('id') id: string) {
    return this.broadcasts.detail(id, req.user);
  }

  @Post()
  @RequirePermission('alerts.send')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: "Send an urgent broadcast to today's crews, one trip's crew or a branch's crews" })
  create(@Req() req, @Body() dto: CreateUrgentBroadcastDto) {
    return this.broadcasts.create(req.user, dto);
  }

  @Post(':id/resend')
  @RequirePermission('alerts.send')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Call everyone who has not confirmed again' })
  resend(@Req() req, @Param('id') id: string) {
    return this.broadcasts.resend(req.user, id);
  }

  @Post(':id/close')
  @RequirePermission('alerts.send')
  @ApiOperation({ summary: 'Stop calling: the broadcast leaves the phones of those who did not confirm' })
  close(@Req() req, @Param('id') id: string) {
    return this.broadcasts.close(req.user, id);
  }
}

@Module({
  controllers: [UrgentBroadcastsController],
  providers: [UrgentBroadcastsService],
})
export class UrgentBroadcastsModule {}
