// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Undo2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { Popover } from '@/components/Common/Popover';

interface Props {
  questions: ReadonlyMap<string, string>;
  current?: string;
  canReturn: boolean;
  onNavigate: (id: string) => void;
  onBack: () => void;
}

export function ReadingNavigation({
  questions,
  current,
  canReturn,
  onNavigate,
  onBack,
}: Props) {
  const { t } = useTranslation();
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const label = t('chat.browsedQuestions');
  const question = current && questions.get(current);
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        shape="pill"
        className="h-8 max-w-[min(28vw,16rem)] min-w-0"
        aria-haspopup="dialog"
        aria-label={question ? `${label}: ${question}` : label}
        aria-expanded={!!trigger}
        onClick={(event) => setTrigger(trigger ? null : event.currentTarget)}
      >
        <span className="truncate">{question || label}</span>
      </Button>
      {trigger ? (
        <Popover
          reference={trigger}
          placement="top"
          onDismiss={() => setTrigger(null)}
          role="dialog"
          aria-label={label}
        >
          <div className="text-fg-muted px-2 py-1 text-xs">{label}</div>
          <div className="max-h-[45dvh] w-64 max-w-[75vw] overflow-auto overscroll-contain">
            {[...questions].map(([id, text]) => (
              <Button
                key={id}
                variant="ghost"
                size="sm"
                className="aria-current:bg-hover w-full justify-start text-left"
                aria-current={id === current ? 'true' : undefined}
                onClick={() => {
                  setTrigger(null);
                  onNavigate(id);
                }}
              >
                <span className="truncate">
                  {text || t('chat.previousQuestion')}
                </span>
              </Button>
            ))}
          </div>
        </Popover>
      ) : null}
      {canReturn ? (
        <Button
          variant="outline"
          size="field"
          shape="pill"
          iconOnly
          title={t('chat.backToReading')}
          className="h-8"
          onClick={onBack}
        >
          <Undo2 aria-hidden />
        </Button>
      ) : null}
    </>
  );
}
