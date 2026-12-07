// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { MessageSquare } from 'lucide-react';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import { AgentAvatarMark } from '@/components/Common/AgentAvatarMark';
import { Button } from '@/components/Common/Button';
import {
  DropdownMenu,
  DropdownMenuItem,
} from '@/components/Common/DropdownMenu';
import { FloatingToolbar } from '@/components/Common/FloatingToolbar';
import {
  useNodeAgentSources,
  type NodeAgentSourceView,
} from '@/hooks/useNodeAgentSources';
import { useAcpProfilesStore } from '@/store/acpProfilesStore';
import useCanvasStore from '@/store/canvasStore';
import {
  resolveQuestionAgentPresentation,
  type QuestionAgentProfile,
} from '@/utils/questionAgentPresentation';

import { openSourceConversation } from './openSourceConversation';

/** Diameter of the avatar on the toolbar, and in a row of the list. */
const AVATAR = 18;
const ROW_AVATAR = 16;

function SourceAvatar({
  source,
  profiles,
  size,
}: {
  source: NodeAgentSourceView;
  profiles: readonly QuestionAgentProfile[];
  size: number;
}) {
  const agentNode = source.agentNode;
  // A standalone chat has no Agent Node to take an identity from.
  if (!agentNode) return <MessageSquare size={size} aria-hidden />;
  return (
    <AgentAvatarMark
      agent={resolveQuestionAgentPresentation({
        binding: agentNode.agentBinding ?? { kind: 'internal' },
        fallbackIcon: agentNode.agentIcon,
        agentMode: agentNode.agentMode,
        profiles,
      })}
      size={size}
      detail="full"
    />
  );
}

interface NodeAgentSourcesProps {
  /** The selected node. */
  nodeId: string;
  /** The selected node's `data.agentSources`. */
  sources: unknown;
}

/**
 * The way from a node back to the conversations whose Agents made or
 * changed it, on the selected node's toolbar. Nothing is drawn for a node no
 * Agent touched.
 *
 * - One conversation: its Agent's avatar; a click opens the conversation.
 * - Several: the avatar of the one that touched the node last, which a click
 *   opens, and on its corner a badge with their number, which lists them all.
 *
 * Unlike the unseen dot it does not go away once the node was seen or its
 * change kept or reverted: the dot says something is new, this says who
 * made it. See `docs/architecture/desktop-tabs.md`, "Attention and notices".
 */
export const NodeAgentSources = memo(function NodeAgentSources({
  nodeId,
  sources: stored,
}: NodeAgentSourcesProps) {
  const { t } = useTranslation();
  const canvasId = useCanvasStore((state) => state.canvasId);
  const profiles = useAcpProfilesStore((state) => state.profiles);
  const sources = useNodeAgentSources(nodeId, stored);
  const [latest] = sources;
  if (!canvasId || !latest) return null;

  const nameOf = (source: NodeAgentSourceView) =>
    source.conversation.title || t('chat.newConversation');

  return (
    <>
      <FloatingToolbar.Divider />
      {/* The number sits on the avatar's corner as a badge of its own. */}
      <span className="relative inline-flex">
        <Button
          variant="ghost"
          iconOnly
          data-agent-source={latest.threadId}
          title={nameOf(latest)}
          // The tooltip is the name alone; what the button does is for
          // assistive technology, which has no other way to learn it.
          aria-label={t('agentSources.open', { title: nameOf(latest) })}
          onClick={() =>
            openSourceConversation(canvasId, latest.threadId, latest.turn)
          }
        >
          <SourceAvatar source={latest} profiles={profiles} size={AVATAR} />
        </Button>
        {sources.length > 1 && (
          <DropdownMenu
            floating
            align="bottom-left"
            aria-label={t('agentSources.all', { count: sources.length })}
            triggerWrapperClassName="absolute right-0 bottom-0 flex"
            trigger={
              <Button
                variant="ghost"
                size="sm"
                data-agent-source-count
                title={t('agentSources.all', { count: sources.length })}
                // Sized and coloured in NodeToolbar.css, which sizes every
                // toolbar button and has to leave this one out.
                className="node-agent-source-count tabular-nums"
              >
                {sources.length}
              </Button>
            }
          >
            {sources.map((source) => (
              <DropdownMenuItem
                key={source.threadId}
                icon={
                  <SourceAvatar
                    source={source}
                    profiles={profiles}
                    size={ROW_AVATAR}
                  />
                }
                shortcut={t(`unseenChanges.kind.${source.kind}`)}
                onClick={() =>
                  openSourceConversation(canvasId, source.threadId, source.turn)
                }
              >
                {nameOf(source)}
              </DropdownMenuItem>
            ))}
          </DropdownMenu>
        )}
      </span>
    </>
  );
});
