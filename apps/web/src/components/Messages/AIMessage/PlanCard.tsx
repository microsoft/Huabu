// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Display an ACP plan (`AcpPlanEntry[]`) as a checklist card.
 *
 * Plans use REPLACE-semantics per ACP §session/update — each `plan`
 * event carries the full current entry list, so this component just
 * renders the latest array it receives. A "Copy plan" button in the
 * header serializes the entries as a markdown checklist for easy
 * paste-into-docs.
 *
 * Semantic-token discipline (matches design-system §2.1):
 *   pending     → text-fg-muted   (no special color)
 *   in_progress → text-info-fg       (active)
 *   completed   → text-success-fg    (done)
 *   priority badge uses tonal pills, no raw hex.
 */

import { Check, ChevronRight, Circle, Copy } from 'lucide-react';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../../../utils/io/clipboard';
import { Button } from '../../Common/Button';
import { Loading } from '../../Common/Loading';

import type { AcpPlanEntry } from '@huabu/shared';

/**
 * Minimum number of completed entries before an active plan with remaining
 * work folds its completed items behind a secondary disclosure row.
 */
export const COMPLETED_PLAN_FOLD_THRESHOLD = 3;

interface PlanCardProps {
  entries: AcpPlanEntry[];
  /** Whether the owning assistant turn is still actively streaming. */
  isActive?: boolean;
}

/** Serialize plan entries as a GitHub-flavoured markdown checklist. */
function toMarkdownChecklist(entries: AcpPlanEntry[]): string {
  return entries
    .map((e) => {
      const box =
        e.status === 'completed'
          ? '[x]'
          : e.status === 'in_progress'
            ? '[~]'
            : '[ ]';
      return `- ${box} ${e.content}`;
    })
    .join('\n');
}

function PlanEntryRow({
  entry,
  isActive,
}: {
  entry: AcpPlanEntry;
  isActive: boolean;
}) {
  return (
    <li className="flex items-start gap-2 py-1 text-xs leading-relaxed">
      <span className="mt-0.5 shrink-0">
        {entry.status === 'completed' ? (
          <Check size={12} className="text-success-fg" />
        ) : entry.status === 'in_progress' ? (
          isActive ? (
            <Loading layout="inline" size="xs" className="text-info-fg" />
          ) : (
            <Circle size={12} className="text-info-fg" />
          )
        ) : (
          <Circle size={12} className="text-fg-muted" />
        )}
      </span>
      <span
        className={
          entry.status === 'completed'
            ? 'text-fg-muted line-through'
            : 'text-fg-default'
        }
      >
        {entry.content}
      </span>
      {entry.priority && entry.priority !== 'medium' && (
        <span
          className={`bg-bg-default ml-auto rounded-full px-1.5 py-0.5 text-[10px] ${
            entry.priority === 'high' ? 'text-warning-fg' : 'text-fg-subtle'
          }`}
        >
          {entry.priority}
        </span>
      )}
    </li>
  );
}

export function PlanCard({ entries, isActive = false }: PlanCardProps) {
  const { t } = useTranslation();
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const [completedExpanded, setCompletedExpanded] = useState(false);
  const bodyId = useId();
  const completedListId = useId();

  if (entries.length === 0) return null;

  const completedEntries: Array<{ entry: AcpPlanEntry; index: number }> = [];
  const remainingEntries: Array<{ entry: AcpPlanEntry; index: number }> = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.status === 'completed') {
      completedEntries.push({ entry, index });
    } else {
      remainingEntries.push({ entry, index });
    }
  }

  const completed = completedEntries.length;
  const total = entries.length;
  const allCompleted = remainingEntries.length === 0;
  const inProgress =
    isActive && entries.some((e) => e.status === 'in_progress');
  const defaultCollapsed = !isActive || allCompleted;
  const isCollapsed = userCollapsed ?? defaultCollapsed;
  const foldCompleted =
    !allCompleted && completed >= COMPLETED_PLAN_FOLD_THRESHOLD;

  return (
    <div className="flex justify-start" data-assistant-plan>
      <div className="border-edge-default bg-surface ml-1 w-full rounded-md border">
        {/* Header */}
        <div className="flex items-center gap-1.5 px-3 py-2">
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={!isCollapsed}
            aria-controls={bodyId}
            onClick={() => setUserCollapsed(!isCollapsed)}
            className="text-fg-default enabled:hover:text-fg-default min-w-0 flex-1 justify-start rounded-sm p-0 text-left text-xs font-normal enabled:hover:bg-transparent pointer-coarse:min-h-6"
          >
            <ChevronRight
              size={12}
              className={`text-fg-muted shrink-0 transition-transform ${
                !isCollapsed ? 'rotate-90' : ''
              }`}
            />
            <span className="font-medium">{t('messages.plan')}</span>
            <span className="text-fg-muted">
              · {completed}/{total}
            </span>
          </Button>
          <Button
            variant="ghost"
            iconOnly
            size="sm"
            className="text-fg-subtle"
            aria-label={t('messages.copyPlan')}
            title={t('messages.copyPlanMarkdown')}
            onClick={() => copyToClipboard(toMarkdownChecklist(entries))}
          >
            <Copy />
          </Button>
        </div>

        {/* Entries */}
        {!isCollapsed && (
          <div
            id={bodyId}
            className="border-edge-default/40 border-t px-3 py-2"
          >
            {foldCompleted ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-expanded={completedExpanded}
                  aria-controls={completedListId}
                  onClick={() => setCompletedExpanded((v) => !v)}
                  className="text-fg-muted enabled:hover:text-fg-default w-full justify-start rounded-sm px-0 py-1 text-left text-xs font-normal enabled:hover:bg-transparent pointer-coarse:min-h-6"
                >
                  <ChevronRight
                    size={12}
                    className={`text-fg-muted shrink-0 transition-transform ${
                      completedExpanded ? 'rotate-90' : ''
                    }`}
                  />
                  <span>
                    {t('messages.planCompletedItems', { count: completed })}
                  </span>
                </Button>
                {completedExpanded && (
                  <ul
                    id={completedListId}
                    className="border-edge-default/40 mb-1 ml-1.5 border-l pl-2.5"
                  >
                    {completedEntries.map(({ entry, index }) => (
                      <PlanEntryRow
                        key={index}
                        entry={entry}
                        isActive={isActive}
                      />
                    ))}
                  </ul>
                )}
                <ul>
                  {remainingEntries.map(({ entry, index }) => (
                    <PlanEntryRow
                      key={index}
                      entry={entry}
                      isActive={isActive}
                    />
                  ))}
                </ul>
              </>
            ) : (
              <ul>
                {entries.map((entry, idx) => (
                  <PlanEntryRow key={idx} entry={entry} isActive={isActive} />
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Subtle hint that the plan is mid-execution */}
        {!isCollapsed && inProgress && (
          <div className="border-edge-default/40 text-fg-subtle border-t px-3 py-1 text-[10px]">
            {t('messages.planInProgress')}
          </div>
        )}
      </div>
    </div>
  );
}
