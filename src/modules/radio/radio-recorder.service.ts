import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AccessToken } from 'livekit-server-sdk';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { parseRoom, radioConfig, RECORDER_IDENTITY } from './radio.config';

type Rtc = typeof import('@livekit/rtc-node');

/** 16 kHz mono is plenty for speech: 32 KB a second. */
const SAMPLE_RATE = 16_000;
/** One press longer than this is cut, so a stuck button cannot fill the database. */
const MAX_TALK_MS = 90_000;
/** Shorter than this is a slip of the finger, not a transmission. */
const MIN_TALK_MS = 400;
/** The listener leaves a room this long after the last person left it. */
const IDLE_LEAVE_MS = 2 * 60_000;
const SWEEP_MS = 6 * 60 * 60_000;

interface Talk {
  name: string;
  startedAt: Date;
  chunks: Int16Array[];
  samples: number;
}

interface Listener {
  room: InstanceType<Rtc['Room']>;
  talks: Map<string, Talk>;
  idle: ReturnType<typeof setTimeout> | null;
}

/** A WAV file around 16-bit mono PCM. */
function wav(chunks: Int16Array[], samples: number): Buffer {
  const data = Buffer.alloc(samples * 2);
  let offset = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length && offset < data.length; i++, offset += 2) data.writeInt16LE(chunk[i], offset);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/**
 * The server's own hidden listener in each radio room on the air. It logs every transmission (who, when, how long) and,
 * unless RADIO_RECORDING=false, keeps its audio so the log can be played back. It runs inside the API (one instance,
 * see DEPLOY.md); without the LiveKit settings or the native module it stays off and the radio still works live.
 */
@Injectable()
export class RadioRecorderService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RadioRecorderService.name);
  private rtc: Rtc | null | undefined;
  private listeners = new Map<string, Listener>();
  private joining = new Map<string, Promise<void>>();
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
  ) {}

  /** One alert a minute per channel is enough: a conversation on the emergency channel must not ring a hundred times. */
  private lastEmergencyAlert = 0;

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    const timer = setInterval(() => this.sweep().catch(() => undefined), SWEEP_MS);
    timer.unref();
    this.timers.push(timer);
  }

  async onModuleDestroy() {
    this.timers.forEach((timer) => clearInterval(timer));
    await Promise.all([...this.listeners.values()].map((listener) => this.leave(listener)));
  }

  private async loadRtc(): Promise<Rtc | null> {
    if (this.rtc !== undefined) return this.rtc;
    try {
      this.rtc = await import('@livekit/rtc-node');
    } catch (err: any) {
      this.logger.error(`@livekit/rtc-node could not load, the radio log is off: ${err?.message ?? err}`);
      this.rtc = null;
    }
    return this.rtc;
  }

  /** Joins a room if not already in it. Safe to call on every token handed out. */
  async ensure(roomName: string) {
    if (process.env.NODE_ENV === 'test' || this.listeners.has(roomName)) return;
    const pending = this.joining.get(roomName);
    if (pending) return pending;
    const join = this.join(roomName).finally(() => this.joining.delete(roomName));
    this.joining.set(roomName, join);
    return join;
  }

  private async join(roomName: string) {
    const config = radioConfig();
    const rtc = config ? await this.loadRtc() : null;
    if (!config || !rtc) return;

    const token = new AccessToken(config.apiKey, config.apiSecret, { identity: RECORDER_IDENTITY, name: 'Recorder', ttl: '24h' });
    token.addGrant({ roomJoin: true, room: roomName, canSubscribe: true, canPublish: false, canPublishData: false, hidden: true });

    const room = new rtc.Room();
    const listener: Listener = { room, talks: new Map(), idle: null };
    const { RoomEvent, TrackKind, AudioStream } = rtc;

    const start = (identity: string, name: string | undefined) => {
      if (!listener.talks.has(identity)) listener.talks.set(identity, { name: name || identity, startedAt: new Date(), chunks: [], samples: 0 });
    };
    const finish = (identity: string) => {
      const talk = listener.talks.get(identity);
      listener.talks.delete(identity);
      if (talk) this.save(roomName, identity, talk).catch((err) => this.logger.warn(`could not save a transmission: ${err?.message ?? err}`));
    };

    room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      if (track.kind !== TrackKind.KIND_AUDIO) return;
      this.stillHere(listener);
      if (!publication.muted) start(participant.identity, participant.name);
      const reader = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 }).getReader();
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const talk = listener.talks.get(participant.identity);
          if (!talk) continue;
          if ((talk.samples / SAMPLE_RATE) * 1000 >= MAX_TALK_MS) {
            finish(participant.identity);
            continue;
          }
          talk.chunks.push(new Int16Array(value.data));
          talk.samples += value.samplesPerChannel;
        }
      })().catch(() => undefined);
    });
    room.on(RoomEvent.TrackUnmuted, (publication, participant) => {
      if (publication.kind === TrackKind.KIND_AUDIO && participant.identity !== RECORDER_IDENTITY) start(participant.identity, participant.name);
    });
    room.on(RoomEvent.TrackMuted, (publication, participant) => {
      if (publication.kind === TrackKind.KIND_AUDIO) finish(participant.identity);
    });
    room.on(RoomEvent.TrackUnsubscribed, (_track, _publication, participant) => finish(participant.identity));
    room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      finish(participant.identity);
      if (room.remoteParticipants.size === 0) this.leaveLater(roomName, listener);
    });
    room.on(RoomEvent.Disconnected, () => {
      [...listener.talks.keys()].forEach(finish);
      if (listener.idle) clearTimeout(listener.idle);
      if (this.listeners.get(roomName) === listener) this.listeners.delete(roomName);
    });

    this.listeners.set(roomName, listener);
    try {
      // Over the local address: the listener runs on the same server as LiveKit.
      await room.connect(config.host.replace(/^http/, 'ws'), await token.toJwt(), { autoSubscribe: true, dynacast: false });
    } catch (err) {
      this.listeners.delete(roomName);
      throw err;
    }
    // The token was just handed to someone who is about to join; leave if they never do.
    this.leaveLater(roomName, listener);
  }

  private stillHere(listener: Listener) {
    if (listener.idle) clearTimeout(listener.idle);
    listener.idle = null;
  }

  private leaveLater(roomName: string, listener: Listener) {
    if (listener.idle) clearTimeout(listener.idle);
    listener.idle = setTimeout(() => {
      if (listener.room.remoteParticipants.size === 0) this.leave(listener).catch(() => undefined);
      else this.stillHere(listener);
    }, IDLE_LEAVE_MS);
    listener.idle.unref?.();
    void roomName;
  }

  private async leave(listener: Listener) {
    if (listener.idle) clearTimeout(listener.idle);
    await listener.room.disconnect().catch(() => undefined);
  }

  private async save(roomName: string, speakerId: string, talk: Talk) {
    const durationMs = Math.round((talk.samples / SAMPLE_RATE) * 1000);
    if (durationMs < MIN_TALK_MS) return;
    const parsed = parseRoom(roomName);
    const config = radioConfig();
    await this.prisma.radioTransmission.create({
      data: {
        room: roomName,
        channelId: parsed && 'channelId' in parsed ? parsed.channelId : null,
        tripId: parsed && 'tripId' in parsed ? parsed.tripId : null,
        speakerId,
        speakerName: talk.name.slice(0, 120),
        startedAt: talk.startedAt,
        durationMs,
        ...(config?.recording
          ? (() => {
              const data = wav(talk.chunks, talk.samples);
              return { audio: { create: { mimeType: 'audio/wav', size: data.length, data } } };
            })()
          : {}),
      },
    });
    await this.alertEmergency(parsed && 'channelId' in parsed ? parsed.channelId : null, speakerId, talk.name).catch((err) =>
      this.logger.warn(`emergency alert failed: ${err?.message ?? err}`),
    );
  }

  /** A transmission on the emergency channel reaches everyone on the radio as a notification, even with the app closed. */
  private async alertEmergency(channelId: string | null, speakerId: string, speakerName: string) {
    if (!channelId || Date.now() - this.lastEmergencyAlert < 60_000) return;
    const channel = await this.prisma.radioChannel.findUnique({ where: { id: channelId }, select: { kind: true } });
    if (channel?.kind !== 'EMERGENCY') return;
    this.lastEmergencyAlert = Date.now();
    await this.notifications.toStaff(this.prisma, 'STAFF_RADIO_EMERGENCY', ['radio.use', 'radio.manage'], { senderName: speakerName }, { exceptUserId: speakerId });
  }

  /** Deletes transmissions older than the retention period. */
  private async sweep() {
    const config = radioConfig();
    const days = config?.retentionDays ?? 14;
    await this.prisma.radioTransmission.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - days * 24 * 60 * 60_000) } } });
  }
}
