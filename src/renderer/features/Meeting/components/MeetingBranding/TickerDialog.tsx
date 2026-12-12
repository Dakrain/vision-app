import { Button, Input, Modal, notification } from 'antd';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TICKER_MAX, tickerText } from '@/shared/utils/meetingBranding';

interface Props {
  open: boolean;
  /** The ticker shown now ('' = none). */
  value: string;
  /** Saves for everyone ('' turns it off). */
  onSave: (text: string) => Promise<void>;
  onClose: () => void;
}

/** Host/co-host: set the text scrolling along the bottom for everyone. */
export function TickerDialog({ open, value, onSave, onClose }: Props) {
  const { t } = useTranslation();
  const [text, setText] = useState(value);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) setText(value);
  }, [open, value]);

  const save = async (next: string) => {
    setBusy(true);
    try {
      await onSave(tickerText(next));
      onClose();
    } catch (_) {
      notification.error({
        message: t('meeting.ticker.save_failed'),
        placement: 'top',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title={t('meeting.ticker.title')}
      centered
      footer={[
        <Button key="off" disabled={busy || !value} onClick={() => save('')}>
          {t('meeting.ticker.turn_off')}
        </Button>,
        <Button
          key="show"
          type="primary"
          loading={busy}
          disabled={!tickerText(text)}
          onClick={() => save(text)}
        >
          {t('meeting.ticker.show')}
        </Button>,
      ]}
    >
      <p style={{ marginBottom: 8, color: '#8C8C8C' }}>
        {t('meeting.ticker.hint')}
      </p>
      <Input.TextArea
        value={text}
        maxLength={TICKER_MAX}
        showCount
        autoSize={{ minRows: 2, maxRows: 5 }}
        placeholder={t('meeting.ticker.placeholder')}
        onChange={(e) => setText(e.target.value)}
      />
    </Modal>
  );
}
