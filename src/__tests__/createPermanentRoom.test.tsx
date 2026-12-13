import '@testing-library/jest-dom';
import '../renderer/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CreateMeetingDialog } from '../renderer/shared/components/CreateMeetingDialog/CreateMeetingDialog';
import { MeetingService } from '../renderer/shared/services/Meeting';

jest.mock('@/assets/svg/icons', () => () => null, { virtual: true });
const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));
jest.mock('../renderer/shared/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 1, fullName: 'Host' } }),
}));
jest.mock('../renderer/shared/hooks/useLoading', () => ({
  __esModule: true,
  default: () => ({ withLoading: <T,>(p: Promise<T>) => p }),
}));
jest.mock('../renderer/shared/services/Meeting', () => ({
  MeetingService: { createMeeting: jest.fn() },
}));

beforeAll(() => {
  // jsdom has no scrolling.
  Element.prototype.scrollTo = () => {};
  (window as any).require = () => ({
    ipcRenderer: {
      invoke: jest.fn().mockResolvedValue({ folder: '/tmp', freeBytes: null }),
    },
  });
});

const createMeeting = MeetingService.createMeeting as jest.Mock;

const open = async () => {
  await act(async () => {
    render(<CreateMeetingDialog open onClose={jest.fn()} />);
  });
};
const typeRoomId = (value: string) =>
  fireEvent.change(screen.getByLabelText('ID phòng (tuỳ chọn)'), {
    target: { value },
  });
const submit = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu cuộc họp' }));
  });
};

describe('CreateMeetingDialog: typed room ID + permanent room', () => {
  beforeEach(() => {
    createMeeting.mockReset();
    mockNavigate.mockReset();
  });

  it('sends the typed ID (uppercase) and the permanent flag', async () => {
    createMeeting.mockResolvedValue({ room: { id: 9 } });
    await open();
    typeRoomId(' vision2020 ');
    fireEvent.click(screen.getByRole('tab', { name: /Cài đặt/ }));
    fireEvent.click(screen.getByRole('switch', { name: 'Giữ phòng luôn mở' }));
    await submit();
    expect(createMeeting).toHaveBeenCalledWith(
      expect.objectContaining({ meetingKey: 'VISION2020', isPermanent: 1 }),
    );
    expect(mockNavigate).toHaveBeenCalled();
  });

  it('no ID typed: nothing extra is sent (the server makes one up)', async () => {
    createMeeting.mockResolvedValue({ room: { id: 9 } });
    await open();
    await submit();
    const sent = createMeeting.mock.calls[0][0];
    expect(sent.meetingKey).toBeUndefined();
    expect(sent.isPermanent).toBe(0);
  });

  it('a bad ID is refused before asking the server', async () => {
    await open();
    typeRoomId('ab-1');
    await submit();
    expect(createMeeting).not.toHaveBeenCalled();
    expect(
      await screen.findByText(
        'ID phòng chỉ gồm 4–20 chữ cái (không dấu) hoặc số',
      ),
    ).toBeInTheDocument();
  });

  it('an ID someone already uses: says so', async () => {
    createMeeting.mockRejectedValue(
      JSON.stringify({
        response: { status: 400, data: { code: 'e_meeting_key_taken' } },
      }),
    );
    await open();
    typeRoomId('VISION2020');
    await submit();
    expect(
      await screen.findByText(
        'ID phòng này đã có người dùng. Hãy chọn ID khác',
      ),
    ).toBeInTheDocument();
  });

  it('scheduling: no "keep the room open" (a permanent room starts now)', async () => {
    await act(async () => {
      render(<CreateMeetingDialog open schedule onClose={jest.fn()} />);
    });
    fireEvent.click(screen.getByRole('tab', { name: /Cài đặt/ }));
    expect(
      screen.queryByRole('switch', { name: 'Giữ phòng luôn mở' }),
    ).not.toBeInTheDocument();
  });

  it('the typed ID is shown uppercase and capped at 20', async () => {
    await open();
    typeRoomId('abc');
    const box = screen.getByLabelText('ID phòng (tuỳ chọn)');
    expect(box).toHaveValue('ABC');
    expect(box).toHaveAttribute('maxLength', '20');
  });

  it('fixing a refused ID clears the message', async () => {
    await open();
    typeRoomId('ab-1');
    await submit();
    expect(
      screen.getByLabelText('ID phòng (tuỳ chọn)'),
    ).toHaveAccessibleDescription(
      'ID phòng chỉ gồm 4–20 chữ cái (không dấu) hoặc số',
    );
    typeRoomId('ab12');
    expect(
      screen.queryByText('ID phòng chỉ gồm 4–20 chữ cái (không dấu) hoặc số'),
    ).not.toBeInTheDocument();
  });

  it('another server error: the usual "could not create", field untouched', async () => {
    createMeeting.mockRejectedValue(
      JSON.stringify({ response: { status: 500, data: { code: 'x' } } }),
    );
    await open();
    await submit();
    expect(
      await screen.findByText(/Không thể tạo|không tạo được/i),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('ID phòng (tuỳ chọn)')).not.toHaveAttribute(
      'aria-invalid',
      'true',
    );
  });
});
