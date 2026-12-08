import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/services/prisma.service';

/**
 * The walkie-talkie cues every app plays (press, release, someone keys up / lets go, refused). Each app carries its own
 * default sounds; an admin may upload a replacement per cue, which the panel, the team app and the cashier program then
 * download and use instead. Removing it brings every app back to its default.
 */
export const RADIO_CUES = ['start', 'end', 'incoming', 'rxEnd', 'busy'] as const;
export type RadioCue = (typeof RADIO_CUES)[number];

export const RADIO_CUE_LABELS: Record<RadioCue, string> = {
  start: 'عند الضغط للتحدث',
  end: 'عند رفع الإصبع',
  incoming: 'عند بدء زميل بالكلام',
  rxEnd: 'عند انتهاء كلام الزميل',
  busy: 'القناة مشغولة أو ممنوع الكلام',
};

/** Short cues only: a long file would delay the talk button and every phone downloads it. */
export const MAX_RADIO_SOUND_BYTES = 1024 * 1024;

export interface UploadedSound {
  buffer: Buffer;
  size: number;
  originalname?: string;
}

/** Formats every app can play (Android, iOS and the desktop): WAV, MP3 and M4A/AAC. Judged by the bytes, not the name. */
function soundType(data: Buffer): string | null {
  if (data.length < 12) return null;
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (data.toString('ascii', 0, 3) === 'ID3' || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (data.toString('ascii', 4, 8) === 'ftyp') return 'audio/mp4';
  return null;
}

export const isRadioCue = (value: string): value is RadioCue => (RADIO_CUES as readonly string[]).includes(value);

@Injectable()
export class RadioSoundsService {
  constructor(private prisma: PrismaService) {}

  /** Which cues have an uploaded sound; version changes with every upload, so apps know to download it again. */
  async list() {
    const rows = await this.prisma.radioSound.findMany({ select: { cue: true, fileName: true, size: true, mimeType: true, updatedAt: true } });
    return {
      cues: RADIO_CUES.map((cue) => {
        const row = rows.find((item) => item.cue === cue);
        return {
          cue,
          label: RADIO_CUE_LABELS[cue],
          custom: !!row,
          version: row ? String(row.updatedAt.getTime()) : null,
          fileName: row?.fileName ?? null,
          size: row?.size ?? null,
          mimeType: row?.mimeType ?? null,
        };
      }),
      maxBytes: MAX_RADIO_SOUND_BYTES,
    };
  }

  async file(cue: string) {
    if (!isRadioCue(cue)) throw new NotFoundException('صوت غير معروف');
    const row = await this.prisma.radioSound.findUnique({ where: { cue } });
    if (!row) throw new NotFoundException('لا يوجد صوت مرفوع، يُستخدم الصوت الافتراضي');
    return row;
  }

  async upload(cue: string, file: UploadedSound | undefined, userId: string) {
    if (!isRadioCue(cue)) throw new BadRequestException('صوت غير معروف');
    if (!file?.buffer?.length) throw new BadRequestException('اختر ملف الصوت');
    if (file.size > MAX_RADIO_SOUND_BYTES) throw new BadRequestException('الملف أكبر من 1 ميجابايت؛ استخدم صوتًا قصيرًا');
    const mimeType = soundType(file.buffer);
    if (!mimeType) throw new BadRequestException('الصيغ المقبولة: WAV أو MP3 أو M4A');
    const fileName = (file.originalname ?? '').slice(0, 120) || null;
    const data = { mimeType, size: file.size, fileName, data: file.buffer, updatedById: userId };
    await this.prisma.radioSound.upsert({ where: { cue }, create: { cue, ...data }, update: data });
    return this.list();
  }

  async reset(cue: string) {
    if (!isRadioCue(cue)) throw new BadRequestException('صوت غير معروف');
    await this.prisma.radioSound.deleteMany({ where: { cue } });
    return this.list();
  }
}
