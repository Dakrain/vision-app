import Icon from '@/assets/svg/icons';
import { apiErrorCode } from '@/shared/network/apiError';
import { MeetingRole } from '@/shared/types/meeting';
import type { User } from '@/shared/types/user';
import { normalizeRoomKey } from '@/shared/utils/meetingBranding';
import {
  formatFreeSpace,
  getRecordingFolder,
  markAutoRecord,
  setRecordingFolder,
} from '@/shared/utils/recordingPrefs';
import {
  DatePicker,
  InputNumber,
  Modal,
  notification,
  Switch,
  TimePicker,
} from 'antd';
import type { Dayjs } from 'dayjs';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import useLoading from '../../hooks/useLoading';
import { MeetingService } from '../../services/Meeting';
import { MEETING_DEFAULTS } from './meetingDefaults';
import { UserPicker } from './UserPicker';
import './CreateMeetingDialog.scss';

const { ipcRenderer } = window.require('electron');

interface Props {
  open: boolean;
  onClose: () => void;
  /** Opened from "Schedule": a start time is required. */
  schedule?: boolean;
  /** A meeting was scheduled for later (it is not joined now). */
  onScheduled?: () => void;
}

type SetupTab = 'info' | 'settings';

/** Picked date + time as unix seconds, or undefined for "now". */
const pickedStartTime = (date: Dayjs | null, time: Dayjs | null) => {
  if (!date && !time) return undefined;
  const day = date ?? time!;
  const at = time ?? date!;
  return Math.floor(
    day.hour(at.hour()).minute(at.minute()).second(0).valueOf() / 1000,
  );
};

/** e.g. "(GMT+07:00) Asia/Saigon" for this computer. */
const timeZoneLabel = () => {
  const offset = -new Date().getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const minutes = String(Math.abs(offset) % 60).padStart(2, '0');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `(GMT${sign}${hours}:${minutes}) ${zone}`;
};

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section className="setup-section">
      <div className="setup-section-head">
        <h3>{title}</h3>
        <p>{description}</p>
      </div>
      {children}
    </section>
  );
}

function SwitchRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="setup-row">
      <span>{label}</span>
      <Switch checked={checked} onChange={onChange} aria-label={label} />
    </div>
  );
}

export function CreateMeetingDialog({
  open,
  onClose,
  schedule = false,
  onScheduled,
}: Props) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const navigate = useNavigate();
  const { withLoading } = useLoading();

  const [tab, setTab] = useState<SetupTab>('info');
  // Each tab, and each opening, starts at the top (the old scroll position
  // hid the first field).
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [tab, open]);
  const [title, setTitle] = useState('');
  const [password, setPassword] = useState('');
  // Typed room ID ('' = the server makes one up) and "never ends".
  const [roomKey, setRoomKey] = useState('');
  const [roomKeyError, setRoomKeyError] = useState('');
  const [permanent, setPermanent] = useState(false);
  const [startDate, setStartDate] = useState<Dayjs | null>(null);
  const [startClock, setStartClock] = useState<Dayjs | null>(null);
  const [invitees, setInvitees] = useState<User[]>([]);
  const [cohosts, setCohosts] = useState<User[]>([]);
  const [limitUser, setLimitUser] = useState<number>(
    MEETING_DEFAULTS.limitUser,
  );
  const [waitingRoom, setWaitingRoom] = useState(false);
  const [enableMic, setEnableMic] = useState(true);
  const [enableCamera, setEnableCamera] = useState(true);
  const [enableRecord, setEnableRecord] = useState(true);
  const [enableChat, setEnableChat] = useState(true);
  const [allowRejoin, setAllowRejoin] = useState(true);
  const [allowShare, setAllowShare] = useState<boolean>(
    MEETING_DEFAULTS.allowShare,
  );
  const [allowLivestream, setAllowLivestream] = useState(false);
  const [autoRecord, setAutoRecord] = useState(false);
  const [folder, setFolder] = useState<string>();
  const [freeSpace, setFreeSpace] = useState<number | null>(null);

  // Where recordings go: the saved choice, else the app's default folder.
  useEffect(() => {
    if (!open) return;
    (async () => {
      try {
        const info: { folder: string; freeBytes: number | null } =
          await ipcRenderer.invoke(
            'recording:folder-info',
            getRecordingFolder(),
          );
        setFolder(info.folder);
        setFreeSpace(info.freeBytes);
      } catch (_) {
        // No folder info: the field stays empty.
      }
    })();
  }, [open]);

  const reset = () => {
    setTab('info');
    setTitle('');
    setPassword('');
    setRoomKey('');
    setRoomKeyError('');
    setPermanent(false);
    setStartDate(null);
    setStartClock(null);
    setInvitees([]);
    setCohosts([]);
    setAutoRecord(false);
  };

  const pickFolder = async () => {
    const picked: string | null = await ipcRenderer.invoke(
      'recording:pick-folder',
      folder,
    );
    if (!picked) return;
    setRecordingFolder(picked);
    setFolder(picked);
    const info = await ipcRenderer.invoke('recording:folder-info', picked);
    setFreeSpace(info.freeBytes);
  };

  const startTime = pickedStartTime(startDate, startClock);
  // A permanent room starts now (the server ignores a start time for it).
  const isScheduled =
    !permanent && startTime !== undefined && startTime * 1000 > Date.now();

  const handleSubmit = async () => {
    const typedKey = normalizeRoomKey(roomKey);
    if ('error' in typedKey) {
      setTab('info');
      setRoomKeyError(t('meeting.create.room_id_invalid'));
      return;
    }
    if (schedule && !isScheduled) {
      setTab('info');
      notification.warning({
        message: t('meeting.create.pick_future_time'),
        placement: 'top',
      });
      return;
    }
    try {
      const result = await withLoading(
        MeetingService.createMeeting({
          // Left empty, the server names it "Vision 20 Persional`s Meeting…".
          title:
            title.trim() ||
            (user?.fullName
              ? t('meeting.setup.default_title_of', { name: user.fullName })
              : t('meeting.setup.default_title')),
          password: password.trim(),
          meetingKey: typedKey.key || undefined,
          isPermanent: permanent ? 1 : 0,
          // 0/absent = start right away.
          startTime: isScheduled ? startTime : undefined,
          limitUser,
          description: '',
          waitingRoom: waitingRoom ? 1 : 0,
          // Despite the names, the backend reads these as "allowed" flags
          // (1 = members may turn it on) — same as the mobile app sends.
          muteAllVideo: enableCamera ? 1 : 0,
          muteAllAudio: enableMic ? 1 : 0,
          muteAllChat: enableChat ? 1 : 0,
          isRecording: enableRecord ? 1 : 0,
          multipleShareScreen: allowShare ? 1 : 0,
          // Stream keys are chosen in the meeting (saved per user), not here.
          allowLivestream: allowLivestream ? 1 : 0,
          invite: [
            ...cohosts.map((u) => ({
              userId: u.id,
              role: MeetingRole.CO_HOST,
            })),
            ...invitees.map((u) => ({
              userId: u.id,
              role: MeetingRole.MEMBER,
            })),
          ],
        }),
      );
      const meetingId = result?.room?.id;
      if (!meetingId) throw new Error('no meeting');
      if (autoRecord) markAutoRecord(meetingId);

      if (isScheduled) {
        notification.success({
          message: t('meeting.create.scheduled'),
          placement: 'top',
        });
        onScheduled?.();
        onClose();
      } else {
        // justCreated: cancelling in the lobby removes it again.
        navigate(`/meeting/lobby`, { state: { meetingId, justCreated: true } });
      }
    } catch (error) {
      const code = apiErrorCode(error);
      if (code === 'e_meeting_key_taken' || code === 'e_meeting_key_invalid') {
        setTab('info');
        setRoomKeyError(
          code === 'e_meeting_key_taken'
            ? t('meeting.create.room_id_taken')
            : t('meeting.create.room_id_invalid'),
        );
        return;
      }
      notification.error({
        message: isScheduled
          ? t('meeting.create.schedule_failed')
          : t('meeting.create.create_failed'),
        placement: 'top',
      });
    }
  };

  const hostIds = user?.id ? [user.id] : [];

  const infoTab = (
    <div className="setup-form">
      <label className="setup-field" htmlFor="setup-title">
        <span>{t('meeting.create.topic')}</span>
        <input
          id="setup-title"
          className="setup-input"
          placeholder={t('meeting.create.topic_placeholder')}
          value={title}
          maxLength={255}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <label className="setup-field" htmlFor="setup-password">
        <span>{t('meeting.create.password')}</span>
        <input
          id="setup-password"
          className="setup-input"
          placeholder={t('meeting.create.password_placeholder')}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      {/* The message sits outside the label: inside, it became part of the
          field's accessible name. */}
      <div className="setup-field">
        <label htmlFor="setup-room-id">{t('meeting.create.room_id')}</label>
        <input
          id="setup-room-id"
          className="setup-input"
          placeholder={t('meeting.create.room_id_placeholder')}
          value={roomKey}
          maxLength={20}
          aria-invalid={!!roomKeyError}
          aria-describedby={roomKeyError ? 'setup-room-id-error' : undefined}
          onChange={(e) => {
            setRoomKey(e.target.value.toUpperCase());
            setRoomKeyError('');
          }}
        />
        {roomKeyError && (
          <small id="setup-room-id-error" className="setup-error" role="alert">
            {roomKeyError}
          </small>
        )}
      </div>
      <div className="setup-field">
        <span>{t('meeting.create.start_time')}</span>
        <div className="setup-datetime">
          <DatePicker
            variant="borderless"
            placeholder={
              schedule ? t('meeting.create.pick_date') : t('meeting.create.now')
            }
            format="DD/MM/YYYY"
            value={startDate}
            onChange={setStartDate}
            disabledDate={(d) => d.isBefore(new Date(), 'day')}
          />
          <TimePicker
            variant="borderless"
            placeholder={
              schedule ? t('meeting.create.pick_time') : t('meeting.create.now')
            }
            format="HH:mm"
            value={startClock}
            onChange={setStartClock}
          />
        </div>
      </div>
      <div className="setup-field">
        <span>{t('meeting.create.time_zone')}</span>
        <input className="setup-input" value={timeZoneLabel()} disabled />
      </div>
      <div className="setup-field">
        <span>{t('meeting.create.host')}</span>
        <input className="setup-input" value={user?.fullName ?? ''} disabled />
      </div>
      <div className="setup-field">
        <span>{t('meeting.create.invite')}</span>
        <UserPicker
          placeholder={t('meeting.create.invite_placeholder')}
          value={invitees}
          onChange={setInvitees}
          excludeIds={[...hostIds, ...cohosts.map((u) => u.id!)]}
        />
      </div>
    </div>
  );

  const settingsTab = (
    <div className="setup-form">
      <Section
        title={t('meeting.create.participant_settings')}
        description={t('meeting.create.participant_settings_desc')}
      >
        <div className="setup-rows">
          <div className="setup-row">
            <span>{t('meeting.create.max_participants')}</span>
            <span className="setup-value">
              <InputNumber
                variant="borderless"
                min={2}
                max={100}
                value={limitUser}
                onChange={(v) => setLimitUser(v ?? MEETING_DEFAULTS.limitUser)}
                controls={false}
              />
              <Icon name="meetingCaretRight" />
            </span>
          </div>
          <SwitchRow
            label={t('meeting.create.waiting_room')}
            checked={waitingRoom}
            onChange={setWaitingRoom}
          />
          <SwitchRow
            label={t('meeting.create.allow_mic')}
            checked={enableMic}
            onChange={setEnableMic}
          />
          <SwitchRow
            label={t('meeting.create.allow_camera')}
            checked={enableCamera}
            onChange={setEnableCamera}
          />
          <SwitchRow
            label={t('meeting.create.allow_record')}
            checked={enableRecord}
            onChange={setEnableRecord}
          />
          <SwitchRow
            label={t('meeting.create.allow_chat')}
            checked={enableChat}
            onChange={setEnableChat}
          />
          <SwitchRow
            label={t('meeting.create.allow_rejoin')}
            checked={allowRejoin}
            onChange={setAllowRejoin}
          />
        </div>
      </Section>
      {/* A permanent room starts now: not when scheduling. */}
      {!schedule && (
        <Section
          title={t('meeting.create.permanent')}
          description={t('meeting.create.permanent_desc')}
        >
          <SwitchRow
            label={t('meeting.create.permanent_switch')}
            checked={permanent}
            onChange={setPermanent}
          />
        </Section>
      )}
      <Section
        title={t('meeting.create.co_host')}
        description={t('meeting.create.co_host_desc')}
      >
        <UserPicker
          placeholder={t('meeting.create.co_host_placeholder')}
          value={cohosts}
          onChange={setCohosts}
          excludeIds={[...hostIds, ...invitees.map((u) => u.id!)]}
        />
      </Section>
      <Section
        title={t('meeting.create.recording')}
        description={t('meeting.create.recording_desc')}
      >
        <div className="setup-folder">
          <div className="setup-folder-label">
            <span>{t('meeting.create.save_recordings_in')}</span>
            {freeSpace !== null && <small>{formatFreeSpace(freeSpace)}</small>}
          </div>
          <div className="setup-folder-path" title={folder}>
            <Icon name="meetingFolder" />
            <span>{folder}</span>
          </div>
          <button
            type="button"
            className="setup-button small"
            onClick={pickFolder}
          >
            {t('meeting.create.open')}
          </button>
        </div>
        <SwitchRow
          label={t('meeting.create.auto_record')}
          checked={autoRecord}
          onChange={setAutoRecord}
        />
      </Section>
      <Section
        title={t('meeting.create.share_screen')}
        description={t('meeting.create.share_screen_desc')}
      >
        <SwitchRow
          label={t('meeting.create.allow_share')}
          checked={allowShare}
          onChange={setAllowShare}
        />
      </Section>
      <Section
        title={t('meeting.create.livestream')}
        description={t('meeting.create.livestream_desc')}
      >
        <SwitchRow
          label={t('meeting.create.allow_livestream')}
          checked={allowLivestream}
          onChange={setAllowLivestream}
        />
      </Section>
    </div>
  );

  let submitLabel = t('meeting.create.start_meeting');
  if (schedule || isScheduled)
    submitLabel = t('meeting.create.schedule_meeting');

  return (
    <Modal
      open={open}
      onCancel={onClose}
      afterClose={reset}
      centered
      width={640}
      footer={null}
      title={null}
      closable={false}
      className="meeting-setup"
      // antd's own `.ant-modal .ant-modal-content` padding outranks the
      // stylesheet override, which left the footer's shadow strip inset.
      styles={{ content: { padding: 0 } }}
    >
      <div className="meeting-setup-header">
        <h2>
          {schedule
            ? t('meeting.create.schedule_meeting')
            : t('meeting.create.new_meeting')}
        </h2>
        <button
          type="button"
          className="setup-close"
          aria-label={t('common.close')}
          onClick={onClose}
        >
          <Icon name="meetingClose" />
        </button>
      </div>
      <div className="meeting-setup-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'info'}
          onClick={() => setTab('info')}
        >
          {t('meeting.create.info_tab')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'settings'}
          onClick={() => setTab('settings')}
        >
          {t('meeting.create.settings_tab')}
        </button>
      </div>
      <div className="meeting-setup-body" ref={bodyRef}>
        {tab === 'info' ? infoTab : settingsTab}
      </div>
      <div className="meeting-setup-footer">
        <button
          type="button"
          className="setup-button primary"
          onClick={handleSubmit}
        >
          {submitLabel}
        </button>
      </div>
    </Modal>
  );
}
