/* eslint-disable @typescript-eslint/no-unused-vars */
import i18n from '@/renderer/i18n';
import { useAppDispatch, useAppSelector } from '@/renderer/store/hooks';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import {
  addChat,
  remoteUserMutedAudio,
  remoteUserMutedVideo,
  removeMeetingUser,
  resetMeetingState,
  setReaction,
  userReaction,
} from '@/renderer/features/Meeting/store/slice';

import {
  debouncedFetchMeetingUsers,
  debouncedUpdateUserConfig,
  fetchAllMeetingData,
  fetchChats,
  startShareScreen,
  stopShareScreen,
} from '@/renderer/features/Meeting/store/action';
import {
  selectMeetingDetail,
  selectMeetingUsers,
} from '@/renderer/features/Meeting/store/selector';
import useLoading from '@/renderer/shared/hooks/useLoading';
import MeetingService from '@/shared/services/Meeting/MeetingService';
import {
  createClient,
  RtmChannel,
  RtmMessage,
  RtmTextMessage,
} from 'agora-rtm-react';
import { notification } from 'antd';
import { camelizeKeys, decamelizeKeys } from 'humps';
import {
  ChannelProfileType,
  ClientRoleType,
  ConnectionChangedReasonType,
  ConnectionStateType,
  IRtcEngineEventHandler,
  RemoteVideoState,
  RemoteVideoStateReason,
  ScreenCaptureSourceInfo,
  SimulcastStreamMode,
} from 'agora-electron-sdk';
import AgoraEngineService from '../services/Agora/AgoraEngineService';
import { restoreVirtualBackground } from '../utils/virtualBackground';
import { ensureMediaAccess } from '../utils/mediaAccess';
import { ownerOfAgUid, parseAgUid } from '../utils/agoraUid';
import {
  RtcRecoveryTracker,
  mergeServerSnapshot,
  sourcesOf,
  trustedMismatch,
  unionPresence,
} from '../utils/meetingRoster';
import { WhiteboardSync } from '../utils/whiteboardSync';
import {
  ReactionBubble,
  ReactionRestore,
  addBubble,
  bubbleKind,
  makeBubble,
} from '../utils/reactionBubbles';
import {
  AgoraRtmMessage,
  MeetingChat,
  MeetingRole,
  MeetingUser,
  MemberStatus,
  RoomPermissions,
  RoomSettings,
  RosterMember,
} from '../types/meeting';
import { AGORA_APP_ID } from '../config';

const useClient = createClient(AGORA_APP_ID);

const MEETING_STATUS_ENDED = 3;

/** Volume (0-255) from which a remote user counts as speaking. */
const SPEAKING_VOLUME = 30;
/**
 * Reports in a row (300ms each) someone must be the loudest before the
 * speaker view switches to them: about a second, like Zoom.
 */
const SPEAKER_SWITCH_REPORTS = 3;

export const useMeeting = () => {
  const location = useLocation();
  // `enableMic`/`enableCamera` come from the pre-join lobby.
  const {
    meetingId,
    enableMic: lobbyMic,
    enableCamera: lobbyCamera,
    companion: companionState,
  } = (location.state || {}) as {
    meetingId?: number;
    enableMic?: boolean;
    enableCamera?: boolean;
    /** Joined as this account's second device ("Tham gia trên thiết bị này"). */
    companion?: boolean;
  };
  const companion = !!companionState;
  // Before any detail fetch below: a second device needs its own uid/tokens.
  if (meetingId) MeetingService.setCompanion(Number(meetingId), companion);
  const navigate = useNavigate();
  const dispatch = useAppDispatch();
  const meetingDetail = useAppSelector(selectMeetingDetail);
  const meetingUsers = useAppSelector(selectMeetingUsers);
  const [isConnected, setIsConnected] = useState(false);
  // True while Agora is retrying after the network dropped; the meeting
  // stays on screen and the SDK restores media by itself.
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [isError, setIsError] = useState(false);
  // The RTC/RTM handlers below are registered once, so they call through
  // this ref to always reach the latest state.
  const connectionHandler = useRef<
    (
      source: 'rtc' | 'rtm',
      state: number | string,
      reason: number | string,
    ) => void
  >(() => {});
  const [enableCamera, setEnableCamera] = useState(true);
  const [enableMic, setEnableMic] = useState(true);
  const [shareScreen, setShareScreen] = useState(false);
  const [sources, setSources] = useState<ScreenCaptureSourceInfo[]>([]);
  const [isSharing, setIsSharing] = useState(false);
  // A second device starts with the room's audio off (it sits next to the
  // first one: hearing the meeting twice would echo).
  const [deviceAudio, setDeviceAudio] = useState(!companion);
  // While sharing, the camera stays on through a second connection (its
  // own uid; the screen takes the main one so older apps still see it).
  const auxConnection = useRef<{ channelId: string; localUid: number }>();
  // My own extra uids, never shown or received as someone else.
  const ownAuxUid = useRef<number>();
  // Video muted per uid, for connections that are not a member row (a
  // second device, a presenter's camera).
  const [uidVideoOff, setUidVideoOff] = useState<Record<number, boolean>>({});
  // Meeting chat runs over RTM: whether it is up right now. Messages are
  // saved on the server first, so whatever RTM missed is fetched again
  // once it is back.
  const [chatOnline, setChatOnline] = useState(false);
  const chatDropped = useRef(false);
  const { withLoading } = useLoading();
  const client = useClient();
  const channel = useRef<RtmChannel | null>(null);

  // Filled in below, once the role and room settings are known.
  const permissionsRef = useRef<RoomPermissions>();
  const warnNotAllowed = (what: 'mic' | 'camera') =>
    notification.warning({
      message:
        what === 'mic'
          ? i18n.t('meeting.lobby.mic_not_allowed')
          : i18n.t('meeting.lobby.camera_not_allowed'),
      placement: 'top',
    });

  const toggleMic = async () => {
    if (!enableMic && permissionsRef.current?.mic === false) {
      warnNotAllowed('mic');
      return;
    }
    // Turning it on with macOS blocking the device would publish silence.
    if (!enableMic && !(await ensureMediaAccess({ microphone: true }))) return;
    setEnableMic(!enableMic);
    if (enableMic) {
      AgoraEngineService.muteLocalAudioStream(true);
    } else {
      AgoraEngineService.muteLocalAudioStream(false);
    }
    // The member row (mute icons others see) belongs to the main device.
    if (companion) return;
    dispatch(
      debouncedUpdateUserConfig({
        meetingId: Number(meetingId),
        request: {
          enable_audio: enableMic ? 0 : 1,
        },
      }),
    );
  };
  const toggleCamera = async () => {
    if (!enableCamera && permissionsRef.current?.camera === false) {
      warnNotAllowed('camera');
      return;
    }
    if (!enableCamera && !(await ensureMediaAccess({ camera: true }))) return;
    setEnableCamera(!enableCamera);
    if (auxConnection.current) {
      // Sharing: the main connection carries the screen, the camera rides
      // on the second one.
      AgoraEngineService.updateChannelMediaOptionsEx(
        { publishCameraTrack: !enableCamera },
        auxConnection.current,
      );
    } else if (enableCamera) {
      AgoraEngineService.muteLocalVideoStream(true);
    } else {
      AgoraEngineService.muteLocalVideoStream(false);
    }
    if (companion) return;
    dispatch(
      debouncedUpdateUserConfig({
        meetingId: Number(meetingId),
        request: {
          enable_video: enableCamera ? 0 : 1,
        },
      }),
    );
  };

  const stopAuxCamera = useCallback(() => {
    if (!auxConnection.current) return;
    AgoraEngineService.leaveChannelEx(auxConnection.current);
    auxConnection.current = undefined;
  }, []);

  const startSharingScreen = useCallback(() => {
    // The screen track rides on the main connection, so video must be
    // unmuted for it to go out; the camera itself is unpublished instead.
    AgoraEngineService.muteLocalVideoStream(false);
    setShareScreen(true);
    dispatch(startShareScreen(Number(meetingId)));
    // ...and keeps going out on a second connection (API with
    // ag_aux_uid only; older servers: the screen replaces the camera).
    const user = meetingDetail?.user;
    const channelId = meetingDetail?.room?.channelName;
    if (user?.agAuxUid && user.agScreenToken && channelId) {
      const connection = { channelId, localUid: user.agAuxUid };
      AgoraEngineService.joinChannelEx(user.agScreenToken, connection, {
        channelProfile: ChannelProfileType.ChannelProfileCommunication,
        clientRoleType: ClientRoleType.ClientRoleBroadcaster,
        publishCameraTrack: enableCamera,
        publishMicrophoneTrack: false,
        publishScreenTrack: false,
        autoSubscribeAudio: false,
        autoSubscribeVideo: false,
      });
      auxConnection.current = connection;
    }
  }, [dispatch, meetingId, meetingDetail, enableCamera]);

  const stopSharingScreen = useCallback(() => {
    stopAuxCamera();
    // Back to camera, keeping whatever mic/camera state the user had.
    AgoraEngineService.updateChannelMediaOptions({
      publishScreenTrack: false,
      publishCameraTrack: true,
      publishMicrophoneTrack: true,
    });
    AgoraEngineService.muteLocalVideoStream(!enableCamera);
    AgoraEngineService.muteLocalAudioStream(!enableMic);
    setShareScreen(false);
    dispatch(stopShareScreen(Number(meetingId)));
  }, [dispatch, meetingId, enableCamera, enableMic, stopAuxCamera]);

  const sendMessage = (message: MeetingChat) => {
    // Only send the message through the channel
    const rtmMessage: AgoraRtmMessage = {
      message_type: 'NEW_CHAT',
      message_sub_type: null,
      message_content: decamelizeKeys(message),
    };

    const rtm = client.createMessage({
      text: JSON.stringify(rtmMessage),
      messageType: 'TEXT',
    });

    channel.current?.sendMessage(rtm);
  };

  // Heart/Like/Clap float up on every client, me included, and never touch
  // a tile; Hand stays sticky on the tile badge until lowered (see
  // handleReaction below for the receiving side).
  const [bubbles, setBubbles] = useState<ReactionBubble[]>([]);
  const removeBubble = useCallback(
    (id: string) => setBubbles((prev) => prev.filter((b) => b.id !== id)),
    [],
  );
  // What I last raised my hand to, so a bubble's restore (below) and the
  // picker's highlight both know the state without reading it off a tile
  // (which, on a second device, is keyed by a different uid than mine).
  const [handRaised, setHandRaised] = useState(false);
  const handRaisedRef = useRef(false);
  // Old, already-installed apps show ROOM_REACTION as sticky tile state;
  // this resends my hand state a moment after a bubble so their tile
  // clears itself. One timer, reset on every reaction (see ReactionRestore).
  const reactionRestore = useRef(new ReactionRestore());
  useEffect(() => () => reactionRestore.current.cancel(), []);

  const sendReaction = (reaction: string) => {
    const rtmMessage: AgoraRtmMessage = {
      message_type: 'ACTION',
      message_sub_type: 'ROOM_REACTION',
      message_content: reaction,
    };

    const rtm = client.createMessage({
      text: JSON.stringify(rtmMessage),
      messageType: 'TEXT',
    });

    channel.current?.sendMessage(rtm);

    const kind = bubbleKind(reaction);
    if (kind) {
      setBubbles((prev) =>
        addBubble(prev, makeBubble(kind, i18n.t('meeting.room.you'))),
      );
      reactionRestore.current.schedule(() =>
        sendReaction(handRaisedRef.current ? 'HAND' : 'NONE'),
      );
      return;
    }

    handRaisedRef.current = reaction === 'HAND';
    setHandRaised(handRaisedRef.current);
    dispatch(userReaction(reaction));
  };

  const [remoteUsers, setRemoteUsers] = useState<number[]>([]);
  // Who's talking (remote users only, like mobile): `activeSpeakerUid` while
  // they speak, `lastSpeakerUid` sticks to whoever spoke last so the speaker
  // view doesn't jump back when the room goes quiet. Both only change when
  // the speaker does: volume reports arrive several times a second.
  const [activeSpeakerUid, setActiveSpeakerUid] = useState<number>();
  const [lastSpeakerUid, setLastSpeakerUid] = useState<number>();
  // Who is loudest right now, and for how many reports in a row.
  const speakerStreak = useRef<{ uid?: number; count: number }>({ count: 0 });
  // My own mic level (Agora reports it as uid 0). Still measured while I am
  // muted, so callers combine it with the mic state.
  const [localSpeaking, setLocalSpeaking] = useState(false);
  // onUserOffline below (part of the RTC event handler) checks these to
  // decide whether a dropped RTC uid is a real departure or just a transient
  // disconnect that RTM/the server still vouch for — declared here, ahead of
  // that handler, so it doesn't read them before they're defined. They're
  // populated from the rtmUids/serverUids state further down (see the
  // "Presence beyond RTC" section) via the same always-read-latest-ref
  // convention used throughout this hook.
  const rtmUidsRef = useRef<number[]>([]);
  const serverUidsRef = useRef<number[]>([]);
  // The camera-while-sharing connection reports to the same handler; its
  // join/leave/connection events are not the meeting's (leaving it showed
  // "Đang kết nối…" as if the meeting had dropped).
  const fromAux = (connection: any) =>
    connection?.localUid !== undefined &&
    connection.localUid === ownAuxUid.current;
  const eventHandler = useMemo<IRtcEngineEventHandler>(
    () => ({
      onJoinChannelSuccess(connection: any) {
        if (fromAux(connection)) return;
        console.log('🚀 ~ onJoinChannelSuccess ~ connection:', connection);
        setIsConnected(true);
        // Report volumes every 300ms (smoothed) for speaker detection.
        AgoraEngineService.enableAudioVolumeIndication(300, 3, true);
      },

      onAudioVolumeIndication(connection: any, speakers: any[]) {
        if (fromAux(connection)) return;
        const local = (speakers ?? []).find((s) => s.uid === 0);
        if (local) {
          const on = local.volume >= SPEAKING_VOLUME && local.vad !== 0;
          setLocalSpeaking((prev) => (prev === on ? prev : on));
        }
        const remote = (speakers ?? []).filter((s) => s.uid);
        // The local report comes separately (only uid 0): not a verdict on
        // remote speakers.
        if (remote.length === 0 && (speakers ?? []).length > 0) return;
        const loudest = remote
          .filter((s) => s.volume >= SPEAKING_VOLUME)
          .sort((a, b) => b.volume - a.volume)[0];
        const next: number | undefined = loudest?.uid;
        setActiveSpeakerUid((prev) => (prev === next ? prev : next));
        // The speaker view only moves to someone who keeps talking: a cough,
        // a keyboard or an echo on another mic used to grab the stage for a
        // moment and leave it there.
        const streak = speakerStreak.current;
        streak.count =
          next !== undefined && next === streak.uid ? streak.count + 1 : 1;
        streak.uid = next;
        if (next !== undefined && streak.count >= SPEAKER_SWITCH_REPORTS) {
          setLastSpeakerUid((prev) => (prev === next ? prev : next));
        }
      },

      onUserJoined(connection: any, remoteUid: any) {
        if (fromAux(connection)) return;
        console.log('🚀 ~ onUserJoined ~ connection:', connection);
        if (remoteUid === ownAuxUid.current) {
          // My own camera-while-sharing connection: not someone else.
          AgoraEngineService.muteRemoteVideoStream(remoteUid, true);
          AgoraEngineService.muteRemoteAudioStream(remoteUid, true);
          return;
        }
        setRemoteUsers((prevUsers) => {
          // Chỉ thêm remoteUid nếu nó chưa tồn tại trong mảng
          return prevUsers.includes(remoteUid)
            ? prevUsers
            : [...prevUsers, remoteUid];
        });
        dispatch(debouncedFetchMeetingUsers(Number(meetingId)));
      },

      onUserOffline(connection: any, remoteUid: any, reason: any) {
        if (fromAux(connection)) return;
        console.log('🚀 ~ onUserOffline ~ connection:', connection);
        setRemoteUsers((prevUsers) =>
          prevUsers.filter((user) => user !== remoteUid),
        );
        setActiveSpeakerUid((prev) => (prev === remoteUid ? undefined : prev));
        setLastSpeakerUid((prev) => (prev === remoteUid ? undefined : prev));
        // RTM or the server still vouch for this uid: most likely a
        // transient RTC drop, not a real departure. Keep their member row —
        // the recovery timer will try to restore media — instead of erasing
        // them until the next refetch. (A presenter who really left is
        // cleared below once no source has them any more.)
        // They left on purpose (reason 0 = quit), or RTM saw them go too:
        // the last server snapshot (up to ~15 s old) must not keep them on
        // screen as "Đang kết nối…". A newer snapshot re-adds them if Agora
        // still has them.
        const gone = reason === 0 || !rtmUidsRef.current.includes(remoteUid);
        if (gone) {
          setServerUids((prev) => prev.filter((u) => u !== remoteUid));
        }
        if (gone || !serverUidsRef.current.includes(remoteUid)) {
          // A presenter who drops out (app killed, phone switched off,
          // network gone) never sends "stopped sharing": without this they
          // stayed "the presenter" — and came back as a shared screen.
          setRemoteSharingUid((prev) =>
            prev === remoteUid ? undefined : prev,
          );
          dispatch(removeMeetingUser(remoteUid));
        }
      },

      onUserMuteAudio(connection: any, remoteUid: any, muted: any) {
        if (fromAux(connection)) return;
        console.log('🚀 ~ onUserMuteAudio ~ connection:', connection);
        dispatch(remoteUserMutedAudio({ agUid: remoteUid, muted }));
      },
      onUserMuteVideo(connection: any, remoteUid: any, muted: any) {
        if (fromAux(connection)) return;
        console.log('🚀 ~ onUserMuteVideo ~ connection:', connection);
        setUidVideoOff((prev) =>
          prev[remoteUid] === !!muted
            ? prev
            : { ...prev, [remoteUid]: !!muted },
        );
        dispatch(remoteUserMutedVideo({ agUid: remoteUid, muted }));
      },

      onRemoteAudioStats(connection: any, stats: any) {
        console.log('🚀 ~ useMeeting ~ connection:', connection);
      },
      onConnectionStateChanged(connection: any, state: any, reason: any) {
        if (fromAux(connection)) return;
        connectionHandler.current('rtc', state, reason);
      },

      onError(err: any, msg: any) {
        console.log('🚀 ~ onError ~ err:', err, msg);
        setIsError(true);
      },

      onRemoteVideoStateChanged(
        connection: any,
        remoteUid: any,
        state: any,
        reason: any,
        _elapsed: any,
      ) {
        if (fromAux(connection)) return;
        // What actually arrives, not the server's flag: someone who joined
        // with the camera already on sends no mute event, and a mute event
        // that came before their member row was loaded was lost — their
        // tile stayed an avatar while the camera was on.
        let off: boolean | undefined;
        if (
          state === RemoteVideoState.RemoteVideoStateDecoding ||
          (state === RemoteVideoState.RemoteVideoStateStarting &&
            reason ===
              RemoteVideoStateReason.RemoteVideoStateReasonRemoteUnmuted)
        ) {
          off = false;
        } else if (
          state === RemoteVideoState.RemoteVideoStateStopped &&
          (reason ===
            RemoteVideoStateReason.RemoteVideoStateReasonRemoteMuted ||
            reason ===
              RemoteVideoStateReason.RemoteVideoStateReasonRemoteOffline)
        ) {
          off = true;
        }
        if (off === undefined) return;
        setUidVideoOff((prev) =>
          prev[remoteUid] === off ? prev : { ...prev, [remoteUid]: off! },
        );
      },
      onLocalVideoStateChanged(source: any, state: any, reason: any) {
        console.log(
          '🚀 ~ onLocalVideoStateChanged ~ source:',
          source,
          state,
          reason,
        );
      },
      onRemoteAudioStateChanged(
        connection: any,
        remoteUid: any,
        state: any,
        _reason: any,
        _elapsed: any,
      ) {
        console.log('🚀 ~ onRemoteAudioStateChanged ~ connection:', connection);
      },
    }),
    [dispatch, meetingId],
  );
  useEffect(() => {
    // Remove all listeners before joining a new channel
    AgoraEngineService.removeAllListeners();

    // Leave any pending channel
    AgoraEngineService.leaveChannel();

    if (meetingId) {
      withLoading(dispatch(fetchAllMeetingData(Number(meetingId))));
    }

    client.on('MessageFromPeer', (state, reason) => {});

    const onRtmConnection = (state: string, reason: string) =>
      connectionHandler.current('rtm', state, reason);
    client.on('ConnectionStateChanged', onRtmConnection);

    client.on('PeersOnlineStatusChanged', (status) => {});

    return () => {
      client.off('ConnectionStateChanged', onRtmConnection);
      AgoraEngineService.removeAllListeners();
      if (auxConnection.current) {
        AgoraEngineService.leaveChannelEx(auxConnection.current);
        auxConnection.current = undefined;
      }
      AgoraEngineService.leaveChannel();
      // The engine is shared (1:1 calls): undo a second device's silence.
      AgoraEngineService.muteAllRemoteAudioStreams(false);
      if (meetingId) MeetingService.setCompanion(Number(meetingId), false);
      client.logout();
      channel?.current?.leave();
      dispatch(resetMeetingState());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Exactly one RTC handler per meeting screen. It used to be registered in
  // the join effect, which runs again whenever meetingDetail changes: the
  // extra copies fired every event twice, and a copy left over from a
  // previous meeting resynced *that* (ended) meeting after a reconnect and
  // kicked the user out of the current one.
  useEffect(() => {
    AgoraEngineService.registerEventHandler(eventHandler);
    return () => {
      AgoraEngineService.unregisterEventHandler(eventHandler);
    };
  }, [eventHandler]);

  // ---- Presence beyond RTC (Teams/Zoom-style roster) ----
  // onUserJoined/onUserOffline can miss someone or lag behind a recovery
  // the SDK already made under the hood. Two more sources are unioned with
  // RTC so a participant only disappears from the roster when all three
  // agree they're gone — see shared/utils/meetingRoster.ts for the pure
  // merge/mismatch logic (unit-tested separately).
  const [rtmUids, setRtmUids] = useState<number[]>([]);
  const [serverUids, setServerUids] = useState<number[]>([]);
  const [rosterMembers, setRosterMembers] = useState<RosterMember[]>([]);
  // Set on a 404/network error from the roster endpoint: an old server
  // without it. Stops polling for this meeting instead of retrying forever.
  const rosterDead = useRef(false);

  // The handlers/timers below are registered once (or run from a plain
  // interval) and read the latest values through these refs instead of
  // closing over state, same convention as connectionHandler above.
  // (rtmUidsRef/serverUidsRef themselves are declared earlier, above
  // eventHandler, which already reads them.)
  rtmUidsRef.current = rtmUids;
  serverUidsRef.current = serverUids;
  const remoteUsersRef = useRef<number[]>([]);
  remoteUsersRef.current = remoteUsers;
  const isConnectedRef = useRef(false);
  isConnectedRef.current = isConnected;
  const chatOnlineRef = useRef(false);
  chatOnlineRef.current = chatOnline;
  const enableMicRef = useRef(enableMic);
  enableMicRef.current = enableMic;
  const enableCameraRef = useRef(enableCamera);
  enableCameraRef.current = enableCamera;

  // Who the union says is present, minus me and my own aux uid (never a
  // tile of its own). This — not remoteUsers alone — is what Meeting.tsx
  // renders tiles from.
  const selfAgUid = meetingDetail?.user?.agUid;
  const presentUids = useMemo(
    () =>
      unionPresence(remoteUsers, rtmUids, serverUids).filter(
        (uid) => uid !== selfAgUid && uid !== ownAuxUid.current,
      ),
    [remoteUsers, rtmUids, serverUids, selfAgUid],
  );

  // Every ~30s (and right after (re)joining RTM), a full member snapshot
  // corrects anything MemberJoined/MemberLeft missed and reseeds the set
  // after a reconnect. Only trusted while chatOnline — see trustedMismatch.
  useEffect(() => {
    if (!chatOnline) return undefined;
    const snapshot = () => {
      channel.current
        ?.getMembers()
        .then((members: string[]) => {
          const uids = (members ?? [])
            .map((m) => Number(m))
            .filter((uid) => uid && uid !== selfAgUid);
          setRtmUids(uids);
          return undefined;
        })
        .catch(() => {});
    };
    snapshot();
    const timer = setInterval(snapshot, 30_000);
    return () => clearInterval(timer);
  }, [chatOnline, selfAgUid]);

  // Server roster: a presence source independent of Agora entirely. See
  // mergeServerSnapshot for the staleness/availability rules.
  useEffect(() => {
    const id = Number(meetingId);
    if (!id || !selfAgUid) return undefined;
    rosterDead.current = false;
    const poll = () => {
      if (rosterDead.current) return;
      MeetingService.fetchRoster(id)
        .then((roster) => {
          setRosterMembers(roster?.members ?? []);
          const kindOf = new Map(
            (roster?.members ?? []).map((m) => [m.agUid, m.kind]),
          );
          // Aux (presenter camera) uids only ever come from RTC: a stale
          // server row for one would show a phantom "Đang kết nối…" tile.
          const uids = (roster?.uids ?? []).filter(
            (uid) => uid !== selfAgUid && kindOf.get(uid) !== 'aux',
          );
          setServerUids((prev) =>
            mergeServerSnapshot(
              prev,
              {
                available: roster?.available === true,
                uids,
                fetchedAt: roster?.fetchedAt ?? Date.now(),
              },
              Date.now(),
            ),
          );
          return undefined;
        })
        .catch((error) => {
          let status: number | undefined;
          try {
            status = JSON.parse(error)?.response?.status;
          } catch (_e) {
            status = undefined;
          }
          // 404 (no such endpoint) or a bare network error (no response at
          // all): an old server. Any other status is worth retrying.
          if (status === 404 || status === undefined) {
            rosterDead.current = true;
          }
        });
    };
    poll();
    const timer = setInterval(poll, 15_000);
    return () => clearInterval(timer);
  }, [meetingId, selfAgUid]);

  // Someone is present (RTM/server) but we have no member row for them yet
  // — e.g. the RTC-triggered fetch raced the RTM/server update. Companion
  // and aux uids never get a row of their own, so only ask about "main".
  useEffect(() => {
    if (presentUids.length === 0) return;
    const known = new Set(meetingUsers.map((u) => u.agUid));
    const unknown = presentUids.some(
      (uid) => parseAgUid(uid).kind === 'main' && !known.has(uid),
    );
    if (unknown) dispatch(debouncedFetchMeetingUsers(Number(meetingId)));
  }, [presentUids, meetingUsers, dispatch, meetingId]);

  // Recovery: a uid is present via RTM/server but missing from RTC for too
  // long while my own RTC connection is healthy. Leaving and rejoining the
  // main channel nudges Agora into resending onUserJoined for anyone still
  // actually there. The aux (presenter camera) connection is untouched.
  const recoveryTracker = useRef(new RtcRecoveryTracker());
  const rejoinRtc = useCallback(() => {
    if (!isConnectedRef.current || !meetingDetail) return;
    AgoraEngineService.leaveChannel();
    const joined = AgoraEngineService.joinChannel(
      meetingDetail?.user?.agRtcToken || '',
      meetingDetail?.room?.channelName || '',
      meetingDetail?.user?.agUid || 0,
      {
        channelProfile: ChannelProfileType.ChannelProfileCommunication,
        clientRoleType: ClientRoleType.ClientRoleBroadcaster,
        publishMicrophoneTrack: true,
        publishCameraTrack: true,
        autoSubscribeAudio: true,
        autoSubscribeVideo: true,
      },
    );
    if (joined !== 0) return;
    AgoraEngineService.enableVideo();
    AgoraEngineService.enableAudio();
    AgoraEngineService.updateChannelMediaOptions({ publishCameraTrack: true });
    AgoraEngineService.startPreview();
    restoreVirtualBackground();
    // Restore the current (not lobby) mic/camera state: the user may have
    // toggled either since joining.
    AgoraEngineService.muteLocalAudioStream(!enableMicRef.current);
    AgoraEngineService.muteLocalVideoStream(!enableCameraRef.current);
  }, [meetingDetail]);
  const rejoinRtcRef = useRef(rejoinRtc);
  rejoinRtcRef.current = rejoinRtc;

  useEffect(() => {
    if (!meetingId) return undefined;
    const timer = setInterval(() => {
      if (!isConnectedRef.current) return;
      const mismatched = trustedMismatch(
        remoteUsersRef.current,
        rtmUidsRef.current,
        serverUidsRef.current,
        chatOnlineRef.current,
      );
      const { recover, warnings } = recoveryTracker.current.evaluate(
        mismatched,
        Date.now(),
        (uid) =>
          sourcesOf(
            uid,
            remoteUsersRef.current,
            rtmUidsRef.current,
            serverUidsRef.current,
          ),
      );
      warnings.forEach((w) =>
        console.warn(
          '[meetingRoster] uid still missing from RTC after a recovery attempt',
          { uid: w.uid, sources: w.sources },
        ),
      );
      if (recover) rejoinRtcRef.current();
    }, 5_000);
    return () => clearInterval(timer);
  }, [meetingId]);

  // A second device hears the room only when asked to.
  useEffect(() => {
    if (!isConnected) return;
    AgoraEngineService.muteAllRemoteAudioStreams(!deviceAudio);
  }, [isConnected, deviceAudio]);
  const toggleDeviceAudio = useCallback(() => setDeviceAudio((on) => !on), []);

  const goHome = useCallback(() => {
    dispatch(resetMeetingState());
    navigate('/home', { replace: true });
  }, [dispatch, navigate]);

  // The role can change mid-meeting (ROLE_CHANGED). meetingDetail is kept as
  // fetched at join time: refetching it would re-run the join effect.
  const [roleOverride, setRoleOverride] = useState<number>();
  const myRole = roleOverride ?? meetingDetail?.user?.role;
  const isHost = myRole === MeetingRole.HOST;
  const canManageMembers =
    myRole === MeetingRole.HOST || myRole === MeetingRole.CO_HOST;
  // Room settings can change mid-meeting (SETTINGS_CHANGED); same reason as
  // the role for keeping them apart from meetingDetail.
  const [settingsOverride, setSettingsOverride] = useState<RoomSettings>();
  const roomSettings: RoomSettings | undefined =
    settingsOverride ?? meetingDetail?.room;
  // Host/co-host may always; members per room setting (1 = allowed). The
  // defaults match the server's for settings a room doesn't have.
  const memberMay = (value: number | undefined, fallback: number) =>
    canManageMembers || (value ?? fallback) === 1;
  const permissions: RoomPermissions = {
    mic: memberMay(roomSettings?.muteAllAudio, 1),
    camera: memberMay(roomSettings?.muteAllVideo, 0),
    chat: memberMay(roomSettings?.muteAllChat, 1),
    share: memberMay(roomSettings?.multipleShareScreen, 0),
    record: memberMay(roomSettings?.isRecording, 0),
    livestream: canManageMembers && (roomSettings?.allowLivestream ?? 1) === 1,
  };
  permissionsRef.current = permissions;
  const canManageLivestream = permissions.livestream;
  // Bumped whenever another participant announces a livestream change.
  const [livestreamSignal, setLivestreamSignal] = useState(0);

  const sendAction = useCallback(
    (subType: string, content: unknown = null) => {
      const rtmMessage: AgoraRtmMessage = {
        message_type: 'ACTION',
        message_sub_type: subType,
        message_content: content,
      };
      channel.current
        ?.sendMessage(
          client.createMessage({
            text: JSON.stringify(rtmMessage),
            messageType: 'TEXT',
          }),
        )
        .catch(() => {});
    },
    [client],
  );

  const sendLivestreamState = useCallback(
    () => sendAction('LIVESTREAM_STATE'),
    [sendAction],
  );

  // agUid of the participant currently sharing their screen (other than me).
  const [remoteSharingUid, setRemoteSharingUid] = useState<number>();
  // A presenter no source sees any more (left, or their device went off
  // and RTM/the server dropped them too) is not presenting.
  // (Only once they had been seen: the share announcement can arrive
  // before their join.)
  const presenterSeen = useRef(false);
  useEffect(() => {
    if (remoteSharingUid === undefined) {
      presenterSeen.current = false;
      return;
    }
    if (presentUids.includes(remoteSharingUid)) {
      presenterSeen.current = true;
    } else if (presenterSeen.current) {
      setRemoteSharingUid(undefined);
    }
  }, [remoteSharingUid, presentUids]);

  /** Tells everyone that I started/stopped sharing my screen. */
  const announceScreenShare = useCallback(
    (sharing: boolean) =>
      sendAction('SCREEN_SHARE', {
        ag_uid: meetingDetail?.user?.agUid,
        sharing: sharing ? 1 : 0,
      }),
    [sendAction, meetingDetail?.user?.agUid],
  );

  // "I am sharing" was said once, when the share started: someone who
  // joins later never heard it and showed my screen as an avatar. Repeat it
  // when someone enters the RTM channel (only then can they receive it),
  // and a few seconds after an RTC join as a fallback.
  // (`shareScreen`: set by start/stopSharingScreen. The page keeps its own
  // `isSharing`; this hook's one is not updated.)
  useEffect(() => {
    if (!shareScreen) return undefined;
    const timer = setTimeout(() => announceScreenShare(true), 800);
    return () => clearTimeout(timer);
  }, [rtmUids.length, shareScreen, announceScreenShare]);
  useEffect(() => {
    if (!shareScreen) return undefined;
    const timer = setTimeout(() => announceScreenShare(true), 5000);
    return () => clearTimeout(timer);
  }, [remoteUsers.length, shareScreen, announceScreenShare]);

  // Spotlight (Teams): a host/co-host puts one participant (main uid) on
  // everyone's stage. RTM only, nothing on the server: a manager repeats it
  // whenever someone joins so late joiners get it too.
  const [spotlightUid, setSpotlightUid] = useState<number>();
  const spotlight = useCallback(
    (agUid: number | undefined) => {
      setSpotlightUid(agUid);
      sendAction('SPOTLIGHT', { ag_uid: agUid ?? 0 });
    },
    [sendAction],
  );
  useEffect(() => {
    if (!canManageMembers || spotlightUid === undefined) return undefined;
    // After the newcomer's RTM login, which follows their RTC join.
    const timer = setTimeout(
      () => sendAction('SPOTLIGHT', { ag_uid: spotlightUid }),
      3000,
    );
    return () => clearTimeout(timer);
  }, [remoteUsers.length, canManageMembers, spotlightUid, sendAction]);

  // Recording (local, by anyone allowed): everyone is told who records —
  // RTM `RECORDING`, repeated while recording so late joiners hear it too.
  const [recordingUids, setRecordingUids] = useState<number[]>([]);
  const [recordingMine, setRecordingMine] = useState(false);
  const announceRecording = useCallback(
    (recording: boolean) => {
      setRecordingMine(recording);
      sendAction('RECORDING', {
        ag_uid: meetingDetail?.user?.agUid,
        recording: recording ? 1 : 0,
      });
    },
    [sendAction, meetingDetail?.user?.agUid],
  );
  useEffect(() => {
    if (!recordingMine) return undefined;
    const timer = setTimeout(
      () =>
        sendAction('RECORDING', {
          ag_uid: meetingDetail?.user?.agUid,
          recording: 1,
        }),
      3000,
    );
    return () => clearTimeout(timer);
  }, [
    remoteUsers.length,
    rtmUids.length,
    recordingMine,
    sendAction,
    meetingDetail?.user?.agUid,
  ]);
  // Someone who left stops counting as recording.
  useEffect(() => {
    setRecordingUids((uids) => {
      const kept = uids.filter((uid) => remoteUsers.includes(uid));
      return kept.length === uids.length ? uids : kept;
    });
  }, [remoteUsers]);

  // ---- Whiteboard (Excalidraw over RTM, no server; see whiteboardSync).
  // One board at a time, opened by anyone allowed to share; its owner (and
  // hosts/co-hosts) can lock it to view-only or close it.
  const [whiteboard, setWhiteboard] = useState<{
    id: string;
    owner: number;
    locked: boolean;
  }>();
  const sendActionRef = useRef(sendAction);
  sendActionRef.current = sendAction;
  const whiteboardSync = useMemo(
    () =>
      new WhiteboardSync((subType, content) =>
        sendActionRef.current(subType, content),
      ),
    [],
  );
  const announceWhiteboard = useCallback(
    (board?: { id: string; owner: number; locked: boolean }) =>
      sendAction(
        'WHITEBOARD',
        board
          ? {
              open: 1,
              id: board.id,
              owner: board.owner,
              locked: board.locked ? 1 : 0,
            }
          : { open: 0 },
      ),
    [sendAction],
  );
  const myAgUid = meetingDetail?.user?.agUid;
  const ownsWhiteboard = !!whiteboard && whiteboard.owner === myAgUid;
  const canControlWhiteboard = ownsWhiteboard || canManageMembers;
  const openWhiteboard = useCallback(() => {
    if (!myAgUid || whiteboard) return;
    const board = {
      id: `${myAgUid}-${Date.now().toString(36)}`,
      owner: myAgUid,
      locked: false,
    };
    whiteboardSync.open(board.id);
    setWhiteboard(board);
    announceWhiteboard(board);
  }, [myAgUid, whiteboard, whiteboardSync, announceWhiteboard]);
  const closeWhiteboard = useCallback(() => {
    if (!whiteboard || !canControlWhiteboard) return;
    whiteboardSync.close();
    setWhiteboard(undefined);
    announceWhiteboard(undefined);
  }, [whiteboard, canControlWhiteboard, whiteboardSync, announceWhiteboard]);
  const setWhiteboardLocked = useCallback(
    (locked: boolean) => {
      if (!whiteboard || !canControlWhiteboard) return;
      const board = { ...whiteboard, locked };
      setWhiteboard(board);
      announceWhiteboard(board);
    },
    [whiteboard, canControlWhiteboard, announceWhiteboard],
  );
  // RTM only: the owner repeats the board for late joiners (or, once the
  // owner has left, the hosts do).
  const ownerPresent = !!whiteboard && remoteUsers.includes(whiteboard.owner);
  const repeatsWhiteboard =
    ownsWhiteboard || (!!whiteboard && !ownerPresent && canManageMembers);
  useEffect(() => {
    if (!whiteboard || !repeatsWhiteboard) return undefined;
    const timer = setTimeout(() => announceWhiteboard(whiteboard), 3000);
    return () => clearTimeout(timer);
  }, [remoteUsers.length, whiteboard, repeatsWhiteboard, announceWhiteboard]);

  // Back from an RTM drop: catch up on what was drawn meanwhile.
  const whiteboardOpen = !!whiteboard;
  useEffect(() => {
    if (chatOnline && whiteboardOpen) whiteboardSync.requestAll();
  }, [chatOnline, whiteboardOpen, whiteboardSync]);

  // Whiteboard messages; reassigned every render (the RTM handler is not).
  const handleWhiteboardMessage = useRef<
    (subType: string, content: any, senderUid: number) => void
  >(() => {});
  handleWhiteboardMessage.current = (subType, content, senderUid) => {
    if (senderUid === myAgUid) return;
    if (subType === 'WB_ELEMENTS') {
      whiteboardSync.remote(String(content?.id), content?.els);
      return;
    }
    if (subType === 'WB_SYNC') {
      if (whiteboard && content?.id === whiteboard.id && repeatsWhiteboard) {
        whiteboardSync.sendAll();
      }
      return;
    }
    // WHITEBOARD: opened/updated by its owner, or by a host/co-host.
    const sender = meetingUsers.find(
      (u) => u.userId === ownerOfAgUid(senderUid),
    );
    const fromManager =
      sender?.role === MeetingRole.HOST || sender?.role === MeetingRole.CO_HOST;
    if (!content?.open) {
      if (!whiteboard) return;
      if (!fromManager && senderUid !== whiteboard.owner) return;
      whiteboardSync.close();
      setWhiteboard(undefined);
      return;
    }
    const board = {
      id: String(content.id),
      owner: Number(content.owner),
      locked: !!content.locked,
    };
    if (!fromManager && senderUid !== board.owner) return;
    if (whiteboard?.id !== board.id) {
      whiteboardSync.open(board.id);
      if (!whiteboard) {
        notification.info({
          message: i18n.t('meeting.room.opened_whiteboard', {
            name: sender?.fullName ?? i18n.t('meeting.room.someone'),
          }),
          placement: 'top',
          duration: 3,
        });
      }
      // Whatever was drawn before I arrived.
      setTimeout(() => whiteboardSync.requestAll(), 300);
    }
    setWhiteboard(board);
  };

  // Reactions from others; reassigned every render (the RTM handler is
  // not), so sender names resolve against the current member list.
  const handleReaction = useRef<(content: string, senderUid: number) => void>(
    () => {},
  );
  handleReaction.current = (content, senderUid) => {
    const kind = bubbleKind(content);
    if (kind) {
      // A sender may be someone's second device or presenter camera: the
      // bubble is still labelled with the account's own name.
      const sender = meetingUsers.find(
        (u) => u.userId === ownerOfAgUid(senderUid),
      );
      setBubbles((prev) =>
        addBubble(
          prev,
          makeBubble(kind, sender?.fullName ?? i18n.t('meeting.room.someone')),
        ),
      );
      return;
    }
    if (content === 'HAND' || content === 'NONE') {
      dispatch(setReaction({ agUid: senderUid, reaction: content }));
    }
  };

  const refreshUsers = useCallback(() => {
    dispatch(debouncedFetchMeetingUsers(Number(meetingId)));
  }, [dispatch, meetingId]);

  // ---- Host/co-host actions.
  // Muting is RTM only: the target checks that the sender is a host/co-host,
  // mutes itself and saves its own mic/camera state; Agora's mute event then
  // updates everyone's icons. Kick/ban/roles go through the server first.
  const muteMember = useCallback(
    async (user: MeetingUser, media: 'audio' | 'video') => {
      sendAction('MUTE_USER', {
        ag_uid: user.agUid,
        audio: media === 'audio' ? 1 : 0,
        video: media === 'video' ? 1 : 0,
      });
    },
    [sendAction],
  );

  const muteAllMembers = useCallback(async () => {
    sendAction('MUTE_ALL', { audio: 1, video: 0 });
  }, [sendAction]);

  const kickMember = useCallback(
    async (user: MeetingUser, ban: boolean) => {
      await MeetingService.kickUser(Number(meetingId), user.userId ?? 0, ban);
      sendAction('KICK_USER', { ag_uid: user.agUid, banned: ban ? 1 : 0 });
      refreshUsers();
    },
    [meetingId, sendAction, refreshUsers],
  );

  const changeMemberRole = useCallback(
    async (user: MeetingUser, role: number) => {
      await MeetingService.setMemberRole(
        Number(meetingId),
        user.userId ?? 0,
        role,
      );
      sendAction('ROLE_CHANGED', { ag_uid: user.agUid, role });
      refreshUsers();
    },
    [meetingId, sendAction, refreshUsers],
  );

  /** Waiting room decision; the waiting app polls and enters by itself. */
  const reviewWaitingMember = useCallback(
    async (user: MeetingUser, approve: boolean) => {
      await MeetingService.reviewWaitingMember(
        Number(meetingId),
        user.userId ?? 0,
        approve ? MemberStatus.APPROVED : MemberStatus.REJECTED,
      );
      sendAction('MEMBERS_CHANGED');
      refreshUsers();
    },
    [meetingId, sendAction, refreshUsers],
  );

  // Waiting room on: hosts/co-hosts poll the member list so new requests
  // show up (the waiting person isn't in the RTM channel to announce it).
  const waitingRoomOn = meetingDetail?.room?.waitingRoom === 1;
  useEffect(() => {
    if (!waitingRoomOn || !canManageMembers || !meetingId) return undefined;
    const timer = setInterval(refreshUsers, 5000);
    return () => clearInterval(timer);
  }, [waitingRoomOn, canManageMembers, meetingId, refreshUsers]);

  const addMember = useCallback(
    async (userId: number, role: number = MeetingRole.MEMBER) => {
      await MeetingService.setMemberRole(Number(meetingId), userId, role);
      sendAction('MEMBERS_CHANGED');
      refreshUsers();
    },
    [meetingId, sendAction, refreshUsers],
  );

  // ---- Room permissions (host/co-host).
  const pickSettings = (room?: RoomSettings): RoomSettings => ({
    muteAllAudio: room?.muteAllAudio,
    muteAllVideo: room?.muteAllVideo,
    muteAllChat: room?.muteAllChat,
    isRecording: room?.isRecording,
    multipleShareScreen: room?.multipleShareScreen,
    allowLivestream: room?.allowLivestream,
    ticker: room?.ticker ?? '',
    isPermanent: room?.isPermanent,
  });
  const updateRoomSettings = useCallback(
    async (change: RoomSettings) => {
      const result = await MeetingService.updateRoomSettings(
        Number(meetingId),
        change,
      );
      setSettingsOverride(pickSettings(result.setting));
      sendAction('SETTINGS_CHANGED');
    },
    [meetingId, sendAction],
  );
  // The ticker rides on the same update + SETTINGS_CHANGED refetch.
  const updateTicker = useCallback(
    (text: string) => updateRoomSettings({ ticker: text }),
    [updateRoomSettings],
  );
  const reloadRoomSettings = useCallback(() => {
    MeetingService.fetchMeetingDetail(Number(meetingId))
      .then((meeting) => setSettingsOverride(pickSettings(meeting?.room)))
      .catch(() => {});
  }, [meetingId]);

  // Lost a permission while in the meeting: turn it off (and say why).
  // Only a change from allowed to not allowed counts — at join time the
  // lobby choice is already filtered by the permissions.
  const previousPermissions = useRef(permissions);
  useEffect(() => {
    const before = previousPermissions.current;
    previousPermissions.current = permissions;
    // Not in a meeting (or it is being torn down: its data is cleared before
    // the screen goes) — nothing changed for real.
    if (!isConnected || myRole === undefined || !meetingDetail?.room) return;
    // Tell members what changed (host/co-host set it themselves).
    if (!canManageMembers) {
      const labels: [keyof RoomPermissions, string][] = [
        ['mic', i18n.t('meeting.permission.mic')],
        ['camera', i18n.t('meeting.permission.camera')],
        ['chat', i18n.t('meeting.permission.chat')],
        ['share', i18n.t('meeting.permission.share')],
        ['record', i18n.t('meeting.permission.record')],
      ];
      const gained = labels.filter(([k]) => !before[k] && permissions[k]);
      const lost = labels.filter(([k]) => before[k] && !permissions[k]);
      if (gained.length > 0) {
        notification.info({
          message: i18n.t('meeting.room.permissions_granted', {
            what: gained.map(([, l]) => l).join(', '),
          }),
          placement: 'top',
        });
      }
      if (lost.length > 0) {
        notification.warning({
          message: i18n.t('meeting.room.permissions_revoked', {
            what: lost.map(([, l]) => l).join(', '),
          }),
          placement: 'top',
        });
      }
    }
    const lostMic = before.mic && !permissions.mic && enableMic;
    const lostCamera = before.camera && !permissions.camera && enableCamera;
    if (!lostMic && !lostCamera) return;
    if (lostMic) {
      AgoraEngineService.muteLocalAudioStream(true);
      setEnableMic(false);
    }
    if (lostCamera) {
      AgoraEngineService.muteLocalVideoStream(true);
      setEnableCamera(false);
    }
    dispatch(
      debouncedUpdateUserConfig({
        meetingId: Number(meetingId),
        request: {
          ...(lostMic ? { enable_audio: 0 } : {}),
          ...(lostCamera ? { enable_video: 0 } : {}),
        },
      }),
    );
    // Only react to permission changes, not to my own toggles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    permissions.mic,
    permissions.camera,
    permissions.chat,
    permissions.share,
    permissions.record,
  ]);

  // ---- Incoming host commands. RTM is client-to-client, so only obey a
  // command whose sender is a host/co-host in the server's member list.
  const handleHostCommand = useRef<
    (subType: string, content: any, senderUid: number) => void
  >(() => {});
  handleHostCommand.current = (subType, content, senderUid) => {
    const myUid = meetingDetail?.user?.agUid;
    // A sender may be someone's second device: look them up by user.
    const sender = meetingUsers.find(
      (u) => u.userId === ownerOfAgUid(senderUid),
    );
    if (subType === 'END_MEETING') {
      const ended = () => {
        notification.info({
          message: i18n.t('meeting.room.meeting_ended'),
          placement: 'top',
        });
        goHome();
      };
      if (sender?.role === MeetingRole.HOST) {
        ended();
        return;
      }
      // Sender not known as the host (stale list or a forged message):
      // trust the server instead.
      MeetingService.fetchMeetingDetail(Number(meetingId))
        .then((meeting) => {
          if (meeting?.room?.status === MEETING_STATUS_ENDED) ended();
          return meeting;
        })
        .catch(() => {});
      return;
    }
    if (subType === 'SCREEN_SHARE') {
      // Anyone may announce their own share; ignore claims about others.
      if (Number(content?.ag_uid) !== senderUid || senderUid === myUid) return;
      const sharing = !!content?.sharing;
      setRemoteSharingUid((current) =>
        sharing ? senderUid : current === senderUid ? undefined : current,
      );
      notification.info({
        message: i18n.t(
          sharing
            ? 'meeting.room.started_sharing'
            : 'meeting.room.stopped_sharing',
          { name: sender?.fullName ?? i18n.t('meeting.room.someone') },
        ),
        placement: 'top',
        duration: 3,
      });
      return;
    }
    if (subType === 'RECORDING') {
      // Only about oneself, like SCREEN_SHARE.
      if (Number(content?.ag_uid) !== senderUid || senderUid === myUid) return;
      const recording = !!content?.recording;
      let changed = false;
      setRecordingUids((uids) => {
        const has = uids.includes(senderUid);
        if (has === recording) return uids;
        changed = true;
        return recording
          ? [...uids, senderUid]
          : uids.filter((uid) => uid !== senderUid);
      });
      if (changed || recording) {
        notification[recording ? 'warning' : 'info']({
          key: `recording-${senderUid}`,
          message: i18n.t(
            recording
              ? 'meeting.room.started_recording'
              : 'meeting.room.stopped_recording',
            { name: sender?.fullName ?? i18n.t('meeting.room.someone') },
          ),
          placement: 'top',
          duration: 3,
        });
      }
      return;
    }
    const fromManager =
      sender?.role === MeetingRole.HOST || sender?.role === MeetingRole.CO_HOST;
    if (subType === 'SPOTLIGHT') {
      if (!fromManager || senderUid === myUid) return;
      const uid = Number(content?.ag_uid) || undefined;
      if (uid === spotlightUid) return;
      setSpotlightUid(uid);
      const target = meetingUsers.find((u) => u.agUid === uid);
      let message = i18n.t('meeting.room.spotlight_off', {
        name: sender?.fullName ?? i18n.t('meeting.room.host'),
      });
      if (uid === myUid) message = i18n.t('meeting.room.spotlight_me');
      else if (uid)
        message = i18n.t('meeting.room.spotlight_on', {
          name: target?.fullName ?? i18n.t('meeting.room.someone_lower'),
        });
      notification.info({ message, placement: 'top', duration: 3 });
      return;
    }
    refreshUsers();
    if (!fromManager || senderUid === myUid) return;

    // Commands name the member's main uid; my second device obeys too.
    const targetsMe =
      !!content?.ag_uid &&
      ownerOfAgUid(Number(content.ag_uid)) === meetingDetail?.user?.userId;
    const muteMe = (audio: boolean, video: boolean) => {
      if (audio) {
        AgoraEngineService.muteLocalAudioStream(true);
        setEnableMic(false);
      }
      if (video) {
        AgoraEngineService.muteLocalVideoStream(true);
        setEnableCamera(false);
      }
      // Save my new state so late joiners see the right icons (the main
      // device owns the member row).
      if (!companion) {
        dispatch(
          debouncedUpdateUserConfig({
            meetingId: Number(meetingId),
            request: {
              ...(audio ? { enable_audio: 0 } : {}),
              ...(video ? { enable_video: 0 } : {}),
            },
          }),
        );
      }
      let key:
        | 'meeting.room.turned_off_mic_by'
        | 'meeting.room.turned_off_camera_by'
        | 'meeting.room.turned_off_mic_camera_by' =
        'meeting.room.turned_off_mic_camera_by';
      if (!video) key = 'meeting.room.turned_off_mic_by';
      else if (!audio) key = 'meeting.room.turned_off_camera_by';
      notification.warning({
        message: i18n.t(key, {
          name: sender?.fullName ?? i18n.t('meeting.room.host'),
        }),
        description: i18n.t('meeting.room.turn_back_on_hint'),
        placement: 'top',
      });
    };

    switch (subType) {
      case 'MUTE_USER':
        if (targetsMe) muteMe(!!content?.audio, !!content?.video);
        break;
      case 'MUTE_ALL':
        if (myRole === MeetingRole.MEMBER) {
          muteMe(!!content?.audio, !!content?.video);
        }
        break;
      case 'KICK_USER':
        if (targetsMe) {
          notification.error({
            message: content?.banned
              ? i18n.t('meeting.room.banned')
              : i18n.t('meeting.room.kicked'),
            placement: 'top',
          });
          goHome();
        }
        break;
      case 'SETTINGS_CHANGED':
        reloadRoomSettings();
        break;
      case 'ROLE_CHANGED':
        if (targetsMe) {
          setRoleOverride(Number(content?.role));
          notification.info({
            message:
              Number(content?.role) === MeetingRole.CO_HOST
                ? i18n.t('meeting.room.co_host_granted')
                : i18n.t('meeting.room.co_host_revoked'),
            placement: 'top',
          });
        }
        break;
      default:
        break;
    }
  };

  const leaveMeeting = useCallback(async () => {
    try {
      // `exit` deletes the member row server-side; for the host that would
      // drop the host role on rejoin, so the host only leaves locally.
      // A second device leaves alone: the member stays on the first.
      if (!isHost && !companion) {
        await MeetingService.leaveMeeting(Number(meetingId));
      }
    } finally {
      goHome();
    }
  }, [meetingId, isHost, companion, goHome]);

  const endMeeting = useCallback(async () => {
    try {
      await MeetingService.endMeeting(Number(meetingId));
    } catch (_) {
      // Already ended, or the request failed: still tell everyone below.
    }
    try {
      const rtmMessage: AgoraRtmMessage = {
        message_type: 'ACTION',
        message_sub_type: 'END_MEETING',
        message_content: null,
      };
      await channel.current?.sendMessage(
        client.createMessage({
          text: JSON.stringify(rtmMessage),
          messageType: 'TEXT',
        }),
      );
    } catch (_) {
      // The host must still be able to leave.
    } finally {
      goHome();
    }
  }, [meetingId, client, goHome]);

  // ---- Connection loss. Agora reconnects RTC and RTM on its own; the app
  // shows that it is retrying, resyncs once back, and only leaves the room
  // when reconnecting is impossible.
  const leaveWithMessage = useCallback(
    (message: string) => {
      notification.error({ message, placement: 'top' });
      goHome();
    },
    [goHome],
  );

  const resyncAfterReconnect = useCallback(() => {
    refreshUsers();
    // Things may have happened while we were offline: the host ended the
    // meeting (its END_MEETING message is lost) or removed us.
    MeetingService.fetchMeetingDetail(Number(meetingId))
      .then((meeting) => {
        if (meeting?.room?.status === MEETING_STATUS_ENDED) {
          leaveWithMessage(i18n.t('meeting.room.meeting_ended'));
        }
        return meeting;
      })
      .catch((error) => {
        const status = (() => {
          try {
            return JSON.parse(error)?.response?.status;
          } catch (_) {
            return undefined;
          }
        })();
        if (status === 400 || status === 403 || status === 404) {
          leaveWithMessage(i18n.t('meeting.room.no_longer_in_meeting'));
        }
      });
  }, [meetingId, refreshUsers, leaveWithMessage]);

  const wasReconnecting = useRef(false);
  function chatDown() {
    chatDropped.current = true;
    setChatOnline(false);
  }

  /** Chat is up (again): pick up what RTM missed meanwhile. */
  function chatBack() {
    setChatOnline(true);
    if (chatDropped.current && meetingId) {
      chatDropped.current = false;
      dispatch(fetchChats(Number(meetingId)));
    }
  }

  // Log in and join the chat channel again, retrying until it works.
  const chatRetry = useRef<ReturnType<typeof setTimeout>>();
  function rejoinChat() {
    clearTimeout(chatRetry.current);
    client
      .login({
        uid: meetingDetail?.user?.agUid?.toString() || '',
        token: meetingDetail?.user?.agRtmToken || '',
      })
      .catch(() => {
        // Already logged in: just (re)join the channel.
      })
      .then(() => channel.current?.join())
      .then(() => chatBack())
      .catch(() => {
        chatDown();
        chatRetry.current = setTimeout(() => rejoinChat(), 5000);
      });
  }
  useEffect(() => () => clearTimeout(chatRetry.current), []);

  connectionHandler.current = (source, state, reason) => {
    if (source === 'rtc') {
      switch (state) {
        case ConnectionStateType.ConnectionStateConnected:
          setIsConnected(true);
          setIsReconnecting(false);
          if (wasReconnecting.current) {
            wasReconnecting.current = false;
            resyncAfterReconnect();
          }
          break;
        case ConnectionStateType.ConnectionStateReconnecting:
          wasReconnecting.current = true;
          setIsReconnecting(true);
          break;
        case ConnectionStateType.ConnectionStateFailed:
          setIsReconnecting(false);
          switch (reason) {
            case ConnectionChangedReasonType.ConnectionChangedSameUidLogin:
              // Same uid in this very channel: the meeting moved there.
              leaveWithMessage(i18n.t('meeting.room.moved_to_other_device'));
              break;
            case ConnectionChangedReasonType.ConnectionChangedBannedByServer:
            case ConnectionChangedReasonType.ConnectionChangedRejectedByServer:
              leaveWithMessage(i18n.t('meeting.room.kicked'));
              break;
            case ConnectionChangedReasonType.ConnectionChangedInvalidToken:
            case ConnectionChangedReasonType.ConnectionChangedTokenExpired:
              leaveWithMessage(i18n.t('meeting.room.session_expired'));
              break;
            default:
              leaveWithMessage(i18n.t('meeting.room.reconnect_failed'));
          }
          break;
        case ConnectionStateType.ConnectionStateDisconnected:
          setIsConnected(false);
          break;
        default:
          break;
      }
      return;
    }
    // RTM (chat, reactions, host commands, END_MEETING).
    if (state === 'CONNECTED') {
      // The SDK reconnected (and rejoins its channels) by itself.
      if (channel.current) chatBack();
      return;
    }
    if (state === 'RECONNECTING') {
      // The SDK retries by itself.
      chatDown();
      return;
    }
    if (state !== 'ABORTED' && state !== 'DISCONNECTED') return;
    if (reason === 'REMOTE_LOGIN') {
      // RTM logins are per account, not per meeting: this account joined a
      // meeting on another device — this one (a transfer) or another.
      leaveWithMessage(i18n.t('meeting.room.joined_elsewhere'));
      return;
    }
    // Anything else leaves chat silently dead: log in and join again (the
    // handler is detached before our own logout when leaving).
    chatDown();
    rejoinChat();
  };

  // Safety net: RTM can also drop single messages while "connected".
  useEffect(() => {
    if (!isConnected || !meetingId) return undefined;
    const timer = setInterval(
      () => dispatch(fetchChats(Number(meetingId))),
      20000,
    );
    return () => clearInterval(timer);
  }, [isConnected, meetingId, dispatch]);

  useEffect(() => {
    if (!meetingDetail) {
      return;
    }
    client
      .login({
        uid: meetingDetail?.user?.agUid?.toString() || '',
        token: meetingDetail?.user?.agRtmToken || '',
      })
      .then(() => {
        const newChannel = client.createChannel(
          meetingDetail?.room?.channelName || '',
        );
        channel.current = newChannel;
        newChannel.on(
          'ChannelMessage',
          (message: RtmMessage, memberId: string) => {
            const data = message as RtmTextMessage;
            if (data) {
              let rtmMessage: AgoraRtmMessage;
              try {
                rtmMessage = JSON.parse(data.text);
              } catch (_) {
                return;
              }
              if (rtmMessage.message_type === 'NEW_CHAT') {
                const chat: MeetingChat = camelizeKeys(
                  rtmMessage.message_content ?? {},
                );
                // Only real chat rows, posted by the sender itself (uids are
                // 700000 + user id): no blank bubbles, no speaking for others.
                if (
                  chat.id &&
                  Number(memberId) === 700000 + Number(chat.userId)
                ) {
                  dispatch(addChat(chat));
                }
              } else if (rtmMessage.message_type === 'ACTION') {
                switch (rtmMessage.message_sub_type) {
                  case 'LIVESTREAM_STATE':
                    // Host started/stopped a livestream: refresh the LIVE badge.
                    setLivestreamSignal((value) => value + 1);
                    break;

                  case 'END_MEETING':
                  case 'SCREEN_SHARE':
                  case 'MUTE_USER':
                  case 'MUTE_ALL':
                  case 'KICK_USER':
                  case 'ROLE_CHANGED':
                  case 'MEMBERS_CHANGED':
                  case 'SETTINGS_CHANGED':
                  case 'SPOTLIGHT':
                  case 'RECORDING':
                    handleHostCommand.current(
                      rtmMessage.message_sub_type,
                      rtmMessage.message_content,
                      Number(memberId),
                    );
                    break;

                  case 'WHITEBOARD':
                  case 'WB_ELEMENTS':
                  case 'WB_SYNC':
                    handleWhiteboardMessage.current(
                      rtmMessage.message_sub_type,
                      rtmMessage.message_content,
                      Number(memberId),
                    );
                    break;

                  case 'ROOM_REACTION':
                    handleReaction.current(
                      String(rtmMessage.message_content),
                      Number(memberId),
                    );
                    break;

                  default:
                    break;
                }
              }
            }
          },
        );
        // RTM's own presence set: incremental updates between the periodic
        // getMembers() snapshot above. Companion devices log in under their
        // own agUid; aux (presenter camera) connections never log into RTM.
        newChannel.on('MemberJoined', (memberId: string) => {
          const uid = Number(memberId);
          if (!uid || uid === meetingDetail?.user?.agUid) return;
          setRtmUids((prev) => (prev.includes(uid) ? prev : [...prev, uid]));
        });
        newChannel.on('MemberLeft', (memberId: string) => {
          const uid = Number(memberId);
          setRtmUids((prev) => prev.filter((u) => u !== uid));
          // RTC already lost them as well: don't wait for the next server
          // snapshot to take the tile down.
          if (!remoteUsersRef.current.includes(uid)) {
            setServerUids((prev) => prev.filter((u) => u !== uid));
          }
        });
        return channel.current?.join();
      })
      .then(() => setChatOnline(true))
      .catch(() => {
        // Used to fail silently: chat stayed dead for the whole meeting.
        chatDown();
        rejoinChat();
      });

    // Camera: 960x540@15 is plenty for a meeting tile and keeps uploads
    // modest. The low simulcast stream (320x180) is only produced while
    // someone asks for it (small gallery tiles), see
    // useRemoteVideoSubscriptions.
    AgoraEngineService.setVideoEncoderConfiguration({
      dimensions: { width: 960, height: 540 },
      frameRate: 15,
      bitrate: 0,
    });
    AgoraEngineService.setDualStreamMode(
      SimulcastStreamMode.AutoSimulcastStream,
      { dimensions: { width: 320, height: 180 }, kBitrate: 200, framerate: 15 },
    );
    const result = AgoraEngineService.joinChannel(
      meetingDetail?.user?.agRtcToken || '',
      meetingDetail?.room?.channelName || '',
      meetingDetail?.user?.agUid || 0,
      {
        // Set the channel scene to live broadcast scene
        channelProfile: ChannelProfileType.ChannelProfileCommunication,
        // Set the user role to anchor; if you want to set the user role to audience, keep the default value
        clientRoleType: ClientRoleType.ClientRoleBroadcaster,
        // Publish the audio collected by the microphone
        publishMicrophoneTrack: true,
        // Publish the video captured by the camera
        publishCameraTrack: true,
        // Automatically subscribe to all audio streams
        autoSubscribeAudio: true,
        // Automatically subscribe to all video streams
        autoSubscribeVideo: true,
      },
    );

    AgoraEngineService.enableVideo();
    AgoraEngineService.enableAudio();
    AgoraEngineService.updateChannelMediaOptions({
      publishCameraTrack: true,
    });

    // Enable local video preview
    AgoraEngineService.startPreview();
    // The background chosen earlier on this device (lobby or a past meeting).
    restoreVirtualBackground();

    if (result === 0) {
      ownAuxUid.current = meetingDetail?.user?.agAuxUid;
      // The lobby choice, unless the room doesn't let me turn it on.
      const enableAudio =
        (lobbyMic ?? meetingDetail?.user?.enableAudio === 1) &&
        permissionsRef.current?.mic !== false;
      const enableVideo =
        (lobbyCamera ?? meetingDetail?.user?.enableVideo === 1) &&
        permissionsRef.current?.camera !== false;
      setEnableMic(enableAudio);
      setEnableCamera(enableVideo);

      if (enableAudio) {
        AgoraEngineService.muteLocalAudioStream(false);
      } else {
        AgoraEngineService.muteLocalAudioStream(true);
      }

      if (enableVideo) {
        AgoraEngineService.muteLocalVideoStream(false);
      } else {
        AgoraEngineService.muteLocalVideoStream(true);
      }
    } else {
      setIsError(true);
    }
  }, [meetingDetail, client, eventHandler, dispatch, goHome]);

  // Test hook for driving/inspecting the roster over the DevTools protocol
  // (dev builds only) — e.g. simulating a lost RTC event without touching
  // RTM/server, to verify the recovery path in useMeeting/meetingRoster.
  useEffect(() => {
    if (process.env.NODE_ENV !== 'development') return undefined;
    // eslint-disable-next-line no-underscore-dangle
    (window as any).__visionRoster = {
      remoteUsers: () => remoteUsersRef.current,
      rtmUids: () => rtmUidsRef.current,
      serverUids: () => serverUidsRef.current,
      presentUids: () => presentUids,
      // Pretends RTC lost this uid (onUserOffline fired, or its
      // onUserJoined never arrived) while RTM/server still see them.
      simulateRtcDrop: (uid: number) =>
        setRemoteUsers((prev) => prev.filter((u) => u !== uid)),
    };
    return undefined;
  }, [presentUids]);

  return {
    // states
    isConnected,
    isReconnecting,
    isError,
    enableCamera,
    enableMic,
    sources,
    isSharing,
    // setters
    setIsConnected,
    setIsError,
    setEnableCamera,
    setEnableMic,
    setSources,
    setIsSharing,
    toggleMic,
    toggleCamera,
    leaveMeeting,
    endMeeting,
    isHost,
    canManageLivestream,
    canManageMembers,
    myRole,
    announceScreenShare,
    remoteSharingUid,
    spotlightUid,
    spotlight,
    recordingUids,
    announceRecording,
    whiteboard,
    whiteboardSync,
    canControlWhiteboard,
    openWhiteboard,
    closeWhiteboard,
    setWhiteboardLocked,
    activeSpeakerUid,
    lastSpeakerUid,
    localSpeaking,
    chatOnline,
    companion,
    deviceAudio,
    toggleDeviceAudio,
    uidVideoOff,
    muteMember,
    muteAllMembers,
    kickMember,
    changeMemberRole,
    addMember,
    reviewWaitingMember,
    permissions,
    roomSettings,
    updateRoomSettings,
    updateTicker,
    livestreamSignal,
    sendLivestreamState,
    startSharingScreen,
    stopSharingScreen,
    sendMessage,
    sendReaction,
    bubbles,
    removeBubble,
    handRaised,
    meetingUsers,
    meetingDetail,
    meetingId,
    remoteUsers,
    // Presence beyond RTC: union of RTC/RTM/server, for tiles that must
    // stay up through a transient RTC drop. See meetingRoster.ts.
    presentUids,
    rosterMembers,
  };
};
