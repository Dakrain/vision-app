import '@testing-library/jest-dom';
import '../renderer/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MeetingBranding } from '../renderer/features/Meeting/components/MeetingBranding/MeetingBranding';
import { TickerDialog } from '../renderer/features/Meeting/components/MeetingBranding/TickerDialog';
import { apiErrorCode } from '../renderer/shared/network/apiError';
import {
  normalizeRoomKey,
  tickerDurationSeconds,
  TICKER_MAX,
} from '../renderer/shared/utils/meetingBranding';

jest.mock('@/assets/svg/icons', () => () => null, { virtual: true });

// A typed room ID is the Agora channel too: same rule as the server
// (letters/digits, 4..20, uppercase).
describe('normalizeRoomKey', () => {
  it('uppercases and trims', () => {
    expect(normalizeRoomKey(' vision2020 ')).toEqual({ key: 'VISION2020' });
  });
  it('empty means "make one up"', () => {
    expect(normalizeRoomKey('  ')).toEqual({ key: '' });
  });
  it.each(['abc', 'a'.repeat(21), 'ab 12', 'ab-12', 'phòng1'])(
    'refuses %p',
    (bad) => {
      expect(normalizeRoomKey(bad)).toEqual({ error: 'invalid' });
    },
  );
});

describe('tickerDurationSeconds', () => {
  it('reads at the same speed whatever the length', () => {
    const short = tickerDurationSeconds('Hi');
    const long = tickerDurationSeconds('x'.repeat(200));
    expect(short).toBeGreaterThanOrEqual(8);
    expect(long).toBeGreaterThan(short);
  });
});

describe('apiErrorCode', () => {
  it('reads the code out of a BaseService rejection', () => {
    const error = JSON.stringify({
      response: { status: 400, data: { code: 'e_meeting_key_taken' } },
    });
    expect(apiErrorCode(error)).toBe('e_meeting_key_taken');
    expect(apiErrorCode(new Error('x'))).toBe('');
  });
});

describe('MeetingBranding', () => {
  it('always shows the Vision20 logo; the ticker only with text', () => {
    const { rerender } = render(<MeetingBranding ticker="" />);
    expect(screen.getByRole('img', { name: 'Vision20' })).toBeInTheDocument();
    expect(screen.queryByRole('marquee')).not.toBeInTheDocument();

    rerender(<MeetingBranding ticker="Chào mừng quý vị" />);
    expect(screen.getByRole('marquee')).toHaveTextContent('Chào mừng quý vị');
  });

  it('never takes clicks from the videos under it', () => {
    const { container } = render(<MeetingBranding ticker="Hi" />);
    expect(container.firstChild).toHaveClass('meeting-branding');
  });
});

describe('TickerDialog', () => {
  it('saves the trimmed text, one line, at most TICKER_MAX', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined);
    const onClose = jest.fn();
    render(<TickerDialog open value="" onSave={onSave} onClose={onClose} />);
    const box = screen.getByRole('textbox');
    expect(box).toHaveAttribute('maxLength', String(TICKER_MAX));
    fireEvent.change(box, { target: { value: '  Tin\nmới  ' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Hiển thị' }));
    });
    expect(onSave).toHaveBeenCalledWith('Tin mới');
    expect(onClose).toHaveBeenCalled();
  });

  it('turns the ticker off with an empty text', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined);
    render(
      <TickerDialog open value="Old" onSave={onSave} onClose={jest.fn()} />,
    );
    expect(screen.getByRole('textbox')).toHaveValue('Old');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Tắt chữ chạy' }));
    });
    expect(onSave).toHaveBeenCalledWith('');
  });
});
