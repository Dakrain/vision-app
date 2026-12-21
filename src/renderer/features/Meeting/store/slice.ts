/* eslint-disable @typescript-eslint/no-shadow */
import { MeetingChat } from '@/renderer/shared/types/meeting';
import { createSlice, original } from '@reduxjs/toolkit';
import { reuseUnchanged } from '@/renderer/shared/utils/meetingRoster';
import {
  fetchAllMeetingData,
  fetchChats,
  fetchMeetingDetail,
  fetchMeetingUsers,
  sendChat,
  updateUserConfig,
} from './action';
import INITIAL_STATE from './constants';

/** Id of my message until the server returns the saved one. */
const localChatId = (requestId: string) => `local-${requestId}`;

/** Union by id (later wins), oldest first. */
const mergeById = (current: MeetingChat[], incoming: MeetingChat[]) => {
  const byId = new Map<string, MeetingChat>();
  [...current, ...incoming].forEach((chat) => {
    byId.set(String(chat.id ?? `${chat.userId}-${chat.createdAt}`), chat);
  });
  return [...byId.values()].sort(
    (a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0),
  );
};

export const NS_MEETING = 'meeting';

export const meetingSlice = createSlice({
  name: NS_MEETING,
  initialState: INITIAL_STATE,
  reducers: {
    userReaction: (state, action) => {
      const userAguid = state.meetingDetail?.user?.agUid;

      // find user index
      const userIndex = state.meetingUsers.findIndex(
        (user) => user.agUid === userAguid,
      );

      if (userIndex >= 0) {
        state.meetingUsers[userIndex].reaction = action.payload;
      }
    },
    setReaction: (state, action) => {
      const { agUid, reaction } = action.payload;

      const userIndex = state.meetingUsers.findIndex(
        (user) => user.agUid === agUid,
      );

      if (userIndex >= 0) {
        state.meetingUsers[userIndex].reaction = reaction;
      }
    },
    setMeetingDetail: (state, action) => {
      state.meetingDetail = action.payload;
    },
    addAgoraMember: (state, action) => {
      state.agoraMembers = [...state.agoraMembers, action.payload];
    },
    removeAgoraMember: (state, action) => {
      state.agoraMembers = state.agoraMembers.filter(
        (member) => member !== action.payload,
      );
    },
    removeMeetingUser: (state, action) => {
      state.meetingUsers = state.meetingUsers.filter(
        (user) => user.agUid !== action.payload,
      );
    },
    remoteUserMutedAudio: (state, action) => {
      const { agUid, muted } = action.payload;
      const userIndex = state.meetingUsers.findIndex(
        (user) => user.agUid === agUid,
      );

      if (userIndex >= 0) {
        state.meetingUsers = state.meetingUsers.map((user, index) =>
          index === userIndex ? { ...user, enableAudio: muted ? 0 : 1 } : user,
        );
      }
    },
    remoteUserMutedVideo: (state, action) => {
      const { agUid, muted } = action.payload;
      const userIndex = state.meetingUsers.findIndex(
        (user) => user.agUid === agUid,
      );

      if (userIndex >= 0) {
        state.meetingUsers = state.meetingUsers.map((user, index) =>
          index === userIndex ? { ...user, enableVideo: muted ? 0 : 1 } : user,
        );
      }
    },
    resetMeetingState: () => {
      return INITIAL_STATE;
    },
    addChat: (state, action) => {
      // The same message can come from both the history fetch and RTM.
      const { id } = action.payload ?? {};
      if (id && state.chats.some((chat) => chat.id === id)) return;
      state.chats = [...state.chats, action.payload];
    },
  },
  extraReducers: (builder) => {
    builder.addCase(fetchMeetingDetail.fulfilled, (state, action) => {
      state.meetingDetail = action.payload;
    });
    builder.addCase(fetchMeetingUsers.fulfilled, (state, action) => {
      // Polled every 5 s with a waiting room: an identical answer must not
      // hand the meeting screen a new array.
      state.meetingUsers = reuseUnchanged(
        original(state.meetingUsers) ?? [],
        action.payload.rows ?? [],
      );
    });
    builder.addCase(updateUserConfig.pending, (state, action) => {
      const stateUser = state.meetingDetail?.user;

      if (stateUser) {
        const userIndex = state.meetingUsers.findIndex(
          (user) => user.agUid === stateUser.agUid,
        );

        if (userIndex >= 0) {
          state.meetingUsers = state.meetingUsers.map((user, index) =>
            index === userIndex
              ? {
                  ...user,
                  enableVideo:
                    action.meta.arg.request?.enable_video ?? user.enableVideo,
                  enableAudio:
                    action.meta.arg.request?.enable_audio ?? user.enableAudio,
                }
              : user,
          );
        }
      }
    });
    builder.addCase(sendChat.pending, (state, action) => {
      const message: MeetingChat = {
        avatar: action.meta?.arg?.user?.avatarUrl,
        createdAt: Math.floor(Date.now() / 1000),
        // Swapped for the saved message once the server answers, so a
        // later history merge does not show it twice.
        id: localChatId(action.meta.requestId),
        messageType: action.meta?.arg?.request?.type,
        message: action.meta?.arg?.request?.message,
        userName: action.meta?.arg?.user?.fullName,
        userId: action.meta?.arg?.user?.id,
      };
      state.chats = [...state.chats, message];
    });

    builder.addCase(sendChat.fulfilled, (state, action) => {
      const { callback } = action.meta.arg;
      const localId = localChatId(action.meta.requestId);
      if (action.payload?.id) {
        state.chats = mergeById(
          state.chats.filter((chat) => chat.id !== localId),
          [action.payload],
        );
      }
      callback(action.payload);
    });

    builder.addCase(fetchChats.fulfilled, (state, action) => {
      state.chats = mergeById(state.chats, action.payload ?? []);
    });

    builder
      .addCase(fetchAllMeetingData.fulfilled, (state, action) => {
        state.meetingDetail = action.payload.meetingDetail;
        state.meetingUsers = action.payload.meetingUsers.rows ?? [];
        // The API answers newest first; the panel reads top to bottom.
        state.chats = mergeById([], action.payload.chats ?? []);
      })
     ;
  },
});
export const {
  setMeetingDetail,
  removeMeetingUser,
  addAgoraMember,
  removeAgoraMember,
  remoteUserMutedAudio,
  remoteUserMutedVideo,
  resetMeetingState,
  addChat,
  userReaction,
  setReaction,
} = meetingSlice.actions;
export default meetingSlice.reducer;
