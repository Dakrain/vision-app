import appLogo from 'assets/images/app_logo.png';
import type { CSSProperties } from 'react';
import { tickerDurationSeconds } from '@/shared/utils/meetingBranding';
import './MeetingBranding.scss';

/**
 * Broadcast-style overlay on the meeting stage: the Vision20 logo in the
 * corner and, when the host set one, a ticker scrolling along the bottom.
 * Clicks go through to the videos.
 */
export function MeetingBranding({ ticker }: { ticker?: string }) {
  const text = ticker?.trim() ?? '';
  return (
    <div className="meeting-branding">
      <img className="meeting-branding-logo" src={appLogo} alt="Vision20" />
      {text && (
        <div className="meeting-branding-ticker" role="marquee">
          <span
            // Remount on a new text so the loop starts from the right edge.
            key={text}
            className="meeting-branding-ticker-text"
            style={
              {
                '--ticker-duration': `${tickerDurationSeconds(text)}s`,
              } as CSSProperties
            }
          >
            {text}
          </span>
        </div>
      )}
    </div>
  );
}
