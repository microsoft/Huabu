// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { RefreshCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { classifyAgentFailure } from './agentFailure';
import { Button } from '../Common/Button';

type StatusType = 'interrupted' | 'error';

interface StatusMessageProps {
  status: StatusType;
  detail?: string;
  onRetry?: () => void;
  onRemove?: () => void;
  removeDisabled?: boolean;
}

/**
 * Tone only: the tinted strip and coloured text carry the state, so there is
 * no leading status icon.
 */
const STATUS_CONFIG = {
  interrupted: {
    labelKey: 'messages.generationInterrupted',
    tone: 'info',
    container: 'bg-info-bg text-info-fg',
  },
  error: {
    labelKey: 'messages.somethingWentWrong',
    tone: 'danger',
    container: 'bg-danger-bg text-danger-fg',
  },
} as const;

export const StatusMessage = ({
  status,
  detail,
  onRetry,
  onRemove,
  removeDisabled,
}: StatusMessageProps) => {
  const { t } = useTranslation();
  const config = STATUS_CONFIG[status];
  const failure = status === 'error' ? classifyAgentFailure(detail) : null;

  return (
    <div className="flex justify-start">
      <div
        className={`my-2 flex w-full items-start gap-2 rounded-md py-[5px] pr-1 pl-3 text-xs leading-5 ${config.container}`}
      >
        <span className="min-w-0 flex-1 py-0.5 wrap-anywhere">
          {failure
            ? t(`messages.agentFailure.${failure.kind}`, {
                agent: failure.agent ?? 'Agent',
                reason: failure.reason ? ` ${failure.reason}` : '',
              })
            : detail || t(config.labelKey)}
        </span>
        {onRetry && (
          <Button
            variant="ghost"
            tone={config.tone}
            iconOnly
            size="sm"
            onClick={onRetry}
            className="shrink-0"
            title={t('messages.retry')}
          >
            <RefreshCw />
          </Button>
        )}
        {onRemove && (
          <Button
            variant="ghost"
            tone={config.tone}
            iconOnly
            size="sm"
            onClick={onRemove}
            disabled={removeDisabled}
            className="shrink-0"
            title={t('chat.removeFromQueue')}
          >
            <X />
          </Button>
        )}
      </div>
    </div>
  );
};
