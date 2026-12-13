import type { RoomSettings } from '@/shared/types/meeting';

/**
 * Meeting branding: the scrolling ticker everyone sees and the typed ID of
 * a permanent room. Same rules as the server (MeetingModel).
 */

export const TICKER_MAX = 300;

/** Ticker text as shown: one trimmed line, at most TICKER_MAX chars. */
export const tickerText = (value: string) =>
  value.replace(/\s+/g, ' ').trim().slice(0, TICKER_MAX);

/** One loop of the ticker: a steady reading speed, never too fast. */
export const tickerDurationSeconds = (text: string) =>
  Math.max(8, Math.round(text.length * 0.25 + 6));

/**
 * A room ID typed by the host. It is also the Agora channel name and the
 * server looks it up uppercase: letters/digits, 4..20. Empty = generated.
 */
export const normalizeRoomKey = (
  value: string,
): { key: string } | { error: 'invalid' } => {
  const key = value.trim().toUpperCase();
  if (!key) return { key: '' };
  if (!/^[A-Z0-9]{4,20}$/.test(key)) return { error: 'invalid' };
  return { key };
};

/**
 * The room settings a SETTINGS_CHANGED refetch takes from GET /meeting/:id:
 * the member permissions, the ticker ('' when an older API has none) and
 * the room kind.
 */
export const pickRoomSettings = (room?: RoomSettings): RoomSettings => ({
  muteAllAudio: room?.muteAllAudio,
  muteAllVideo: room?.muteAllVideo,
  muteAllChat: room?.muteAllChat,
  isRecording: room?.isRecording,
  multipleShareScreen: room?.multipleShareScreen,
  allowLivestream: room?.allowLivestream,
  ticker: room?.ticker ?? '',
  isPermanent: room?.isPermanent,
});

/** The meeting's Settings menu: the ticker is for a host/co-host only. */
export const meetingSettingsMenuKeys = (canManage: boolean) => [
  'devices',
  'virtualBackground',
  ...(canManage ? ['ticker'] : []),
];
