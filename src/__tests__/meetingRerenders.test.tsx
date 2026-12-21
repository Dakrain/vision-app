/* eslint-disable react/jsx-props-no-spreading */
import '@testing-library/jest-dom';
import '../renderer/i18n';
import { render } from '@testing-library/react';
import {
  keepIfSameUids,
  mergeServerSnapshot,
  reuseUnchanged,
} from '../renderer/shared/utils/meetingRoster';
import { meetingSlice } from '../renderer/features/Meeting/store/slice';
import { fetchMeetingUsers } from '../renderer/features/Meeting/store/action';
import { VideoView } from '../renderer/features/Meeting/components/VideoView';

jest.mock('@/assets/svg/icons', () => () => null, { virtual: true });
jest.mock('assets/svg/icons', () => () => null, { virtual: true });
jest.mock('@/shared/services/Agora/AgoraEngineService', () => ({}), {
  virtual: true,
});
jest.mock('agora-electron-sdk', () => ({
  RenderModeType: {},
  VideoMirrorModeType: {},
  VideoSourceType: {},
  VideoViewSetupMode: {},
}));
const mockAvatarRenders = jest.fn();
jest.mock('@/renderer/shared/components', () => ({
  Avatar: () => {
    mockAvatarRenders();
    return null;
  },
}));

// Polls (RTM snapshot 30 s, server roster 15 s, member list 5 s) answer the
// same thing almost every time. A new array with the same content still
// re-renders the whole meeting screen, so unchanged answers keep the old one.
describe('unchanged poll answers keep the previous reference', () => {
  it('keepIfSameUids: same set (any order) → previous array', () => {
    const prev = [1, 2, 3];
    expect(keepIfSameUids(prev, [3, 1, 2])).toBe(prev);
    expect(keepIfSameUids(prev, [1, 2])).toEqual([1, 2]);
    expect(keepIfSameUids(prev, [1, 2, 4])).toEqual([1, 2, 4]);
  });

  it('mergeServerSnapshot: fresh snapshot with the same uids → previous array', () => {
    const prev = [5, 6];
    const now = 1_000_000;
    expect(
      mergeServerSnapshot(
        prev,
        { available: true, uids: [6, 5], fetchedAt: now },
        now,
      ),
    ).toBe(prev);
  });

  it('reuseUnchanged: equal rows → previous array; changed row → only it is new', () => {
    const a = { agUid: 1, fullName: 'A', enableAudio: 1 };
    const b = { agUid: 2, fullName: 'B', enableAudio: 0 };
    const prev = [a, b];
    expect(reuseUnchanged(prev, [{ ...a }, { ...b }])).toBe(prev);

    const next = reuseUnchanged(prev, [{ ...a }, { ...b, enableAudio: 1 }]);
    expect(next).not.toBe(prev);
    expect(next[0]).toBe(a);
    expect(next[1]).toEqual({ ...b, enableAudio: 1 });
    expect(reuseUnchanged(prev, [{ ...a }])).toEqual([a]);
  });

  it('the member list reducer keeps the same array for an identical refetch', () => {
    const rows = [
      { agUid: 1, fullName: 'A' },
      { agUid: 2, fullName: 'B' },
    ];
    const { reducer } = meetingSlice;
    const s1 = reducer(
      undefined,
      fetchMeetingUsers.fulfilled({ rows } as any, 'r1', 1),
    );
    const s2 = reducer(
      s1,
      fetchMeetingUsers.fulfilled(
        { rows: rows.map((r) => ({ ...r })) } as any,
        'r2',
        1,
      ),
    );
    expect(s2.meetingUsers).toBe(s1.meetingUsers);
  });
});

describe('VideoView', () => {
  it('does not re-render when its props are unchanged', () => {
    const props = {
      uid: 7,
      isLocal: false,
      debug: false,
      enableAudio: true,
      enableVideo: false,
      avatar: '',
      label: 'U7',
      className: 'video-item',
    };
    const { rerender } = render(<VideoView {...props} />);
    const before = mockAvatarRenders.mock.calls.length;
    rerender(<VideoView {...props} />);
    expect(mockAvatarRenders.mock.calls.length).toBe(before);
    rerender(<VideoView {...props} label="U7 renamed" />);
    expect(mockAvatarRenders.mock.calls.length).toBe(before + 1);
  });
});
