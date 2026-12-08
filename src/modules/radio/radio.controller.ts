import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Put, Query, Req, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, MaxLength } from 'class-validator';
import { Public, RequirePermission } from '../../common/decorators/auth.decorators';
import { radioFxWav } from './radio-fx';
import { RadioService } from './radio.service';
import { MAX_RADIO_SOUND_BYTES, RadioSoundsService, UploadedSound } from './radio-sounds.service';

export class RadioChannelDto {
  @IsOptional() @IsString() @MaxLength(60) name?: string;
  @IsOptional() @IsString() @MaxLength(200) description?: string | null;
  @IsOptional() @IsBoolean() adminOnly?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) permissions?: string[];
  @IsOptional() @IsString() branchId?: string | null;
  @IsOptional() @IsBoolean() listenOnly?: boolean;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsInt() sortOrder?: number;
}

export class RadioMemberDto {
  @IsString() @MaxLength(64) userId!: string;
  /** true: the employee accepts from the app; false: added at once. */
  @IsOptional() @IsBoolean() invite?: boolean;
  @IsOptional() @IsBoolean() canTalk?: boolean;
}

export class RadioMemberUpdateDto {
  @IsBoolean() canTalk!: boolean;
}

/**
 * The walkie-talkie. Every route checks the caller's right to the very room it names: the permission below only opens
 * the door. Employees invited or added to a channel reach it without radio.use, hence the routes the app uses ask for none.
 */
@ApiTags('Radio')
@Controller('radio')
@ApiBearerAuth()
export class RadioController {
  constructor(private radio: RadioService, private sounds: RadioSoundsService) {}

  @Get('sounds')
  @ApiOperation({ summary: 'The walkie-talkie cues an admin replaced; each app keeps its own sound for the rest' })
  listSounds() {
    return this.sounds.list();
  }

  // Public so an <audio> element or a phone player can fetch it without a sign-in header; a cue is not sensitive.
  // The app adds ?v=<version>, so a new upload is never served from an old cache.
  @Public()
  @Get('sounds/:cue/file')
  @Header('Cache-Control', 'public, max-age=31536000, immutable')
  @ApiOperation({ summary: 'The uploaded sound of one cue (404 when the app should use its default)' })
  async soundFile(@Param('cue') cue: string) {
    const row = await this.sounds.file(cue);
    const data = Buffer.from(row.data);
    return new StreamableFile(data, { type: row.mimeType, length: data.length });
  }

  @Put('admin/sounds/:cue')
  @RequirePermission('radio.manage')
  @UseInterceptors(FileInterceptor('sound', { limits: { fileSize: MAX_RADIO_SOUND_BYTES } }))
  @ApiOperation({ summary: 'Replace one walkie-talkie cue for every app (multipart field "sound": WAV, MP3 or M4A, up to 1 MB)' })
  uploadSound(@Req() req, @Param('cue') cue: string, @UploadedFile() file?: UploadedSound) {
    return this.sounds.upload(cue, file, req.user.userId);
  }

  @Delete('admin/sounds/:cue')
  @RequirePermission('radio.manage')
  @ApiOperation({ summary: "Back to each app's default sound for this cue" })
  resetSound(@Param('cue') cue: string) {
    return this.sounds.reset(cue);
  }

  @Get('channels')
  @ApiOperation({ summary: 'The radio channels the employee hears now, and invitations waiting' })
  channels(@Req() req, @Query('trip') trip?: string) {
    return this.radio.channels(req.user, typeof trip === 'string' && trip ? trip.slice(0, 60) : undefined);
  }

  @Post('rooms/:room/token')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'A LiveKit token for one channel' })
  token(@Req() req, @Param('room') room: string) {
    return this.radio.token(req.user, room);
  }

  @Get('rooms/:room/log')
  @ApiOperation({ summary: 'Recent transmissions of a channel, newest first' })
  log(@Req() req, @Param('room') room: string, @Query('before') before?: string) {
    return this.radio.log(req.user, room, before);
  }

  @Get('transmissions/:id/audio')
  @ApiOperation({ summary: 'The recording of one transmission (WAV); ?fx=radio plays it through the walkie-talkie voice filter' })
  async audio(@Req() req, @Param('id') id: string, @Query('fx') fx?: string) {
    const audio = await this.radio.audio(req.user, id);
    const raw = Buffer.from(audio.data);
    // Stored raw; the radio voice is put on only for playback, so the original stays clear for any later need.
    const data = fx === 'radio' ? radioFxWav(raw) : raw;
    return new StreamableFile(data, { type: audio.mimeType, length: data.length, disposition: `attachment; filename="radio-${id}.wav"` });
  }

  @Post('invites/:id/accept')
  @ApiOperation({ summary: 'Accept an invitation to a channel' })
  accept(@Req() req, @Param('id') id: string) {
    return this.radio.answerInvite(req.user, id, true);
  }

  @Post('invites/:id/decline')
  @ApiOperation({ summary: 'Decline an invitation to a channel' })
  decline(@Req() req, @Param('id') id: string) {
    return this.radio.answerInvite(req.user, id, false);
  }

  // ───────────── the panel ─────────────

  @Get('admin/channels')
  @RequirePermission('radio.manage')
  @ApiOperation({ summary: 'Every channel with its members' })
  adminChannels() {
    return this.radio.adminChannels();
  }

  @Post('admin/channels')
  @RequirePermission('radio.manage')
  @ApiOperation({ summary: 'Create a channel' })
  create(@Req() req, @Body() dto: RadioChannelDto) {
    return this.radio.createChannel(req.user, dto);
  }

  @Patch('admin/channels/:id')
  @RequirePermission('radio.manage')
  @ApiOperation({ summary: 'Edit a channel (those who lose it are put out of the room at once)' })
  update(@Param('id') id: string, @Body() dto: RadioChannelDto) {
    return this.radio.updateChannel(id, dto);
  }

  @Delete('admin/channels/:id')
  @RequirePermission('radio.manage')
  @ApiOperation({ summary: 'Delete a channel' })
  remove(@Param('id') id: string) {
    return this.radio.deleteChannel(id);
  }

  @Get('admin/options')
  @RequirePermission('radio.manage')
  @ApiOperation({ summary: 'Permission groups and branches for the channel form' })
  options() {
    return this.radio.formOptions();
  }

  @Get('admin/staff')
  @RequirePermission('radio.manage')
  @ApiOperation({ summary: 'Search employees to add or invite' })
  staff(@Query('search') search = '') {
    return this.radio.searchStaff(String(search).slice(0, 60));
  }

  @Post('admin/channels/:id/members')
  @RequirePermission('radio.manage')
  @ApiOperation({ summary: 'Add an employee to a channel, or invite them' })
  addMember(@Req() req, @Param('id') id: string, @Body() dto: RadioMemberDto) {
    return this.radio.addMember(req.user, id, dto);
  }

  @Patch('admin/channels/:id/members/:memberId')
  @RequirePermission('radio.manage')
  @ApiOperation({ summary: 'Allow or stop a member talking' })
  updateMember(@Param('id') id: string, @Param('memberId') memberId: string, @Body() dto: RadioMemberUpdateDto) {
    return this.radio.updateMember(id, memberId, dto);
  }

  @Delete('admin/channels/:id/members/:memberId')
  @RequirePermission('radio.manage')
  @ApiOperation({ summary: 'Remove a member (or withdraw an invitation)' })
  removeMember(@Param('id') id: string, @Param('memberId') memberId: string) {
    return this.radio.removeMember(id, memberId);
  }
}
