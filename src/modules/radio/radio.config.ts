/**
 * The LiveKit server the walkie-talkie talks through (see DEPLOY.md, «اللاسلكي»). Without LIVEKIT_URL, LIVEKIT_API_KEY and
 * LIVEKIT_API_SECRET the channels can still be managed, but no one can connect to them.
 */
export interface RadioConfig {
  /** What the apps connect to, e.g. wss://radio.durobalhijrah.tech */
  url: string;
  /** What this server calls for room administration (kicking someone out), e.g. http://127.0.0.1:7880 */
  host: string;
  apiKey: string;
  apiSecret: string;
  /** Record each transmission for the log (false keeps only who talked and when). */
  recording: boolean;
  /** How many days transmissions are kept. */
  retentionDays: number;
}

export function radioConfig(): RadioConfig | null {
  const url = process.env.LIVEKIT_URL?.trim();
  const apiKey = process.env.LIVEKIT_API_KEY?.trim();
  const apiSecret = process.env.LIVEKIT_API_SECRET?.trim();
  if (!url || !apiKey || !apiSecret) return null;
  const host = process.env.LIVEKIT_HOST?.trim() || url.replace(/^ws/, 'http');
  const days = Number(process.env.RADIO_RETENTION_DAYS);
  return {
    url,
    host,
    apiKey,
    apiSecret,
    recording: process.env.RADIO_RECORDING?.trim() !== 'false',
    retentionDays: Number.isFinite(days) && days >= 1 ? Math.floor(days) : 14,
  };
}

/** The identity of this server's own listener in every room; the apps never show it. */
export const RECORDER_IDENTITY = 'durob-recorder';

export const channelRoom = (channelId: string) => `ch-${channelId}`;
export const tripRoom = (tripId: string) => `trip-${tripId}`;

export function parseRoom(room: string): { channelId: string } | { tripId: string } | null {
  const match = /^(ch|trip)-([A-Za-z0-9-]{1,64})$/.exec(room);
  if (!match) return null;
  return match[1] === 'ch' ? { channelId: match[2] } : { tripId: match[2] };
}
