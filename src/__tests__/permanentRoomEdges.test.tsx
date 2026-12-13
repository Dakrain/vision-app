import '@testing-library/jest-dom';
import '../renderer/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MeetingCard } from '../renderer/features/Home/pages/Meeting/components/MeetingCard';
import { TickerDialog } from '../renderer/features/Meeting/components/MeetingBranding/TickerDialog';
import { MeetingBranding } from '../renderer/features/Meeting/components/MeetingBranding/MeetingBranding';
import {
  meetingSettingsMenuKeys,
  pickRoomSettings,
  tickerText,
} from '../renderer/shared/utils/meetingBranding';
import { MeetingStatus } from '../renderer/shared/types/meeting';

jest.mock('@/assets/svg/icons', () => () => null, { virtual: true });

// Edge cases around permanent rooms and the ticker that the main flow tests
// (meetingBranding / createPermanentRoom) don't reach.

describe('MeetingCard: a permanent room is always "going on"', () => {
  const noop = () => {};
  const card = (meeting: object) =>
    render(
      <MeetingCard
        meeting={{
          id: 1,
          title: 'Phòng',
          visionMeetingKey: 'NHATHO',
          ...meeting,
        }}
        onStart={noop}
        onJoin={noop}
        onEdit={noop}
        onCopyLink={noop}
        onDelete={noop}
      />,
    );
  const openMenu = () => fireEvent.click(screen.getByLabelText('Tuỳ chọn'));

  it('the host can still delete it (it never ends)', async () => {
    card({ isHost: 1, status: MeetingStatus.GOING_ON, isPermanent: 1 });
    openMenu();
    expect(await screen.findByText('Xóa cuộc họp')).toBeInTheDocument();
  });

  it('says it is permanent', () => {
    card({ isHost: 1, status: MeetingStatus.GOING_ON, isPermanent: 1 });
    expect(screen.getByText('Phòng cố định')).toBeInTheDocument();
  });

  it('a normal running meeting: no delete, no tag', async () => {
    card({ isHost: 1, status: MeetingStatus.GOING_ON, isPermanent: 0 });
    openMenu();
    await screen.findByText('Chỉnh sửa cuộc họp');
    expect(screen.queryByText('Xóa cuộc họp')).not.toBeInTheDocument();
    expect(screen.queryByText('Phòng cố định')).not.toBeInTheDocument();
  });

  it('a member of a permanent room cannot delete it', async () => {
    card({
      isHost: 0,
      role: 3,
      status: MeetingStatus.GOING_ON,
      isPermanent: 1,
    });
    expect(screen.queryByLabelText('Tuỳ chọn')).toBeInTheDocument();
    openMenu();
    expect(screen.queryByText('Xóa cuộc họp')).not.toBeInTheDocument();
  });
});

describe('pickRoomSettings: what SETTINGS_CHANGED refetches', () => {
  it('keeps the ticker and the room kind with the permissions', () => {
    expect(
      pickRoomSettings({
        muteAllChat: 0,
        ticker: 'Tin',
        isPermanent: 1,
        title: 'not a setting',
      } as any),
    ).toEqual(
      expect.objectContaining({
        muteAllChat: 0,
        ticker: 'Tin',
        isPermanent: 1,
      }),
    );
  });

  it('an older API without a ticker: none (not undefined)', () => {
    expect(pickRoomSettings({ muteAllChat: 1 }).ticker).toBe('');
    expect(pickRoomSettings(undefined).ticker).toBe('');
  });
});

describe('settings menu', () => {
  it('only a host/co-host gets "Chữ chạy"', () => {
    expect(meetingSettingsMenuKeys(true)).toContain('ticker');
    expect(meetingSettingsMenuKeys(false)).not.toContain('ticker');
    expect(meetingSettingsMenuKeys(false)).toEqual([
      'devices',
      'virtualBackground',
    ]);
  });
});

describe('tickerText', () => {
  it('tabs, newlines and runs of spaces become one space', () => {
    expect(tickerText(' a\t\tb\r\n c ')).toBe('a b c');
  });
  it('cuts at 300', () => {
    expect(tickerText('y'.repeat(400))).toHaveLength(300);
  });
});

/* eslint-disable react/jsx-props-no-spreading */
describe('TickerDialog edge cases', () => {
  it('"Hiển thị" stays off for blank text; "Tắt" only when one is shown', () => {
    render(
      <TickerDialog open value="" onSave={jest.fn()} onClose={jest.fn()} />,
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'Hiển thị' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Tắt chữ chạy' })).toBeDisabled();
  });

  it('a failed save keeps the dialog and the text, and says so', async () => {
    const onClose = jest.fn();
    const onSave = jest.fn().mockRejectedValue(new Error('offline'));
    render(<TickerDialog open value="" onSave={onSave} onClose={onClose} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Tin' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Hiển thị' }));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toHaveValue('Tin');
    expect(
      await screen.findByText('Không lưu được chữ chạy. Hãy thử lại.'),
    ).toBeInTheDocument();
  });

  it('reopening shows the current ticker, not the unsaved draft', () => {
    const props = { onSave: jest.fn(), onClose: jest.fn() };
    const { rerender } = render(<TickerDialog open value="A" {...props} />);
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'draft' },
    });
    rerender(<TickerDialog open={false} value="A" {...props} />);
    rerender(<TickerDialog open value="B" {...props} />);
    expect(screen.getByRole('textbox')).toHaveValue('B');
  });
});

describe('MeetingBranding', () => {
  it('a new text restarts the loop, its speed set by its length', () => {
    const { rerender } = render(<MeetingBranding ticker="Ngắn" />);
    const first = screen.getByText('Ngắn');
    rerender(<MeetingBranding ticker={'Dài '.repeat(40)} />);
    const second = screen.getByRole('marquee').firstElementChild as HTMLElement;
    expect(second).not.toBe(first);
    expect(
      parseInt(second.style.getPropertyValue('--ticker-duration'), 10),
    ).toBeGreaterThan(8);
  });

  it('whitespace only: no ticker', () => {
    render(<MeetingBranding ticker="   " />);
    expect(screen.queryByRole('marquee')).not.toBeInTheDocument();
  });
});
