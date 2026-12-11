// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { FileWarning, type LucideIcon } from 'lucide-react';
import { useId } from 'react';

import { Button } from '@/components/Common/Button';
import { cn } from '@/components/Common/cn';
import { Tooltip } from '@/components/Common/Tooltip';
import { handleCanvasNavigationKey } from '@/hooks/shortcuts/handleCanvasNavigationKey';

import { NODE_TYPOGRAPHY } from './design/nodeTypography';

import './NodeNotice.css';

/** The name is set like a card title and the status like body text. */
const NAME_TEXT = {
  fontSize: NODE_TYPOGRAPHY.cardTitle.size,
  lineHeight: NODE_TYPOGRAPHY.cardTitle.lineHeight,
  fontWeight: NODE_TYPOGRAPHY.cardTitle.weight,
} as const;
const STATUS_TEXT = {
  fontSize: NODE_TYPOGRAPHY.body.size,
  lineHeight: NODE_TYPOGRAPHY.body.lineHeight,
} as const;

/**
 * A mark is drawn larger than the icons around it. Left alone its lines
 * would thicken with its size; this keeps them at the 2px every other icon
 * on the canvas has.
 */
const MARK_STROKE = { strokeWidth: 2, absoluteStrokeWidth: true } as const;

export interface NodeNoticeAction {
  label: string;
  icon: LucideIcon;
  onClick: (event: React.MouseEvent) => void;
}

export interface NodeNoticeProps {
  /** What the notice is about: the file or the node. */
  name?: string;
  /** What is happening or what went wrong, in a word or two. */
  status: string;
  /** The longer explanation, offered as the notice's tooltip. */
  detail?: string;
  /**
   * Set while work is in progress: this icon is shown inside a turning ring
   * instead of the problem mark.
   */
  busyIcon?: LucideIcon;
  actions?: NodeNoticeAction[];
  className?: string;
}

/**
 * The one layout for a state shown in a node's place — uploading, upload
 * failed, file missing, duplicate files, load failed. It reads top to bottom
 * as a small mark, the name, and a quiet line saying what the state is. The
 * actions that resolve it take that line's place while the pointer is over
 * the notice, so nothing else moves.
 *
 * It fills its parent and owns both sizes: a centred column, or a single row
 * when the parent is too short for one (an audio node). Its only colour is
 * the mark; the surface and border belong to whatever holds it.
 */
export function NodeNotice({
  name,
  status,
  detail,
  busyIcon: BusyIcon,
  actions = [],
  className,
}: NodeNoticeProps) {
  const detailId = useId();
  // Without a name the status is the only thing to say, so it is the title.
  const title = name || status;
  const line = name ? status : undefined;
  const mark = (size: string) =>
    BusyIcon ? (
      <span className={cn('node-notice__busy', size)} role="presentation">
        <BusyIcon className="text-fg-subtle h-1/2 w-1/2" />
      </span>
    ) : (
      <FileWarning
        className={cn('text-danger shrink-0', size)}
        {...MARK_STROKE}
      />
    );
  const buttons = actions.map((action) => (
    <Button
      key={action.label}
      size="lg"
      variant="ghost"
      tone="neutral"
      iconOnly
      // Inside a canvas node a press must not start a drag, a click or
      // double click must not reach the node under the notice, and the keys
      // that move around the canvas must stay with the focused button.
      className="nodrag nopan"
      title={action.label}
      // The notice's own description is not inherited by its buttons.
      aria-describedby={detail ? detailId : undefined}
      onKeyDown={handleCanvasNavigationKey}
      onDoubleClick={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        action.onClick(event);
      }}
    >
      <action.icon />
    </Button>
  ));

  return (
    <div
      className={cn(
        'node-notice bg-surface h-full w-full min-w-0 rounded-[inherit]',
        actions.length > 0 && 'node-notice--actionable',
        BusyIcon && 'node-notice--busy',
        className,
      )}
      style={{ containerType: 'size' }}
      aria-describedby={detail ? detailId : undefined}
    >
      {detail && (
        // The tooltip is only there while it is open; this gives the same
        // explanation to assistive technology at all times.
        <span id={detailId} className="sr-only">
          {detail}
        </span>
      )}
      {/* The detail opens for a pointer anywhere over the notice, for the
          keyboard when focus reaches an action, and for a tap. */}
      <Tooltip
        content={detail}
        openOnTap
        contentClassName="max-w-80"
        wrapperClassName="block h-full w-full min-w-0"
      >
        <div className="contents">
          <div className="node-notice__compact h-full w-full min-w-0 items-center gap-2.5 overflow-hidden px-4">
            {mark(BusyIcon ? 'h-9 w-9' : 'h-6 w-6')}
            <span
              className="text-fg-default min-w-0 shrink-[2] truncate"
              style={NAME_TEXT}
            >
              {title}
            </span>
            {line && (
              // The status gives way before the actions do: on a narrow node
              // it truncates, and the buttons at the end stay reachable.
              <span
                className="text-fg-subtle min-w-0 truncate"
                style={STATUS_TEXT}
              >
                · {line}
              </span>
            )}
            <span className="node-notice__actions ml-auto flex shrink-0 items-center">
              {buttons}
            </span>
          </div>
          <div className="node-notice__full h-full w-full flex-col items-center justify-center gap-2.5 overflow-hidden p-4 text-center">
            {mark(BusyIcon ? 'h-14 w-14' : 'h-10 w-10')}
            <div className="flex max-w-full flex-col items-center">
              <span
                className="text-fg-default max-w-full truncate"
                style={NAME_TEXT}
              >
                {title}
              </span>
              <div className="node-notice__swap">
                <span
                  className="node-notice__status text-fg-subtle max-w-full truncate"
                  style={STATUS_TEXT}
                >
                  {line}
                </span>
                <span className="node-notice__actions flex items-center justify-center">
                  {buttons}
                </span>
              </div>
            </div>
          </div>
        </div>
      </Tooltip>
    </div>
  );
}
