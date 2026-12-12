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
