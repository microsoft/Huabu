// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  Bold,
  Check,
  Italic,
  Type,
  Underline,
  Strikethrough,
} from 'lucide-react';
import { memo, useCallback, useEffect, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenuItem,
  DropdownMenuSubmenu,
} from '@/components/Common/DropdownMenu';
import { FloatingToolbar } from '@/components/Common/FloatingToolbar.tsx';
import { useTextNodeSurface } from '@/hooks/useTextNodeSurface';
import { canStartEditing } from '@/store/canvasPresence/editLock';
import useCanvasStore, { endNodeEditing } from '@/store/canvasStore.ts';
import {
  FONT_FAMILY_CSS,
  getTextNodeFontOpts,
  TEXT_NODE_DEFAULT_FONT_SIZE,
  TEXT_NODE_PADDING_X as NODE_PADDING_X,
  TEXT_NODE_PADDING_Y as NODE_PADDING_Y,
  TEXT_NODE_PLACEHOLDER,
} from '@/utils/node/nodeFontConfig';

import { getAccentTokens } from '../design/accentTokens';
import { MissingFileBanner } from '../MissingFileBanner';
import { NodeWrapper } from '../NodeWrapper';
import { resolveTextBodyBox, TextNodeBody } from '../shared/TextNodeBody';

import type { CanvasTextNodeData, NodeStyle } from '../types';
import type { NodeFontFamily } from '@huabu/shared';
import type { Node, NodeProps } from '@xyflow/react';

const FONT_FAMILY_OPTIONS: { name: string; value: NodeFontFamily }[] = [
  { name: 'Default', value: 'default' },
  { name: 'Serif', value: 'serif' },
  { name: 'Mono', value: 'mono' },
  { name: 'Hand', value: 'hand' },
];

export type TextNodeType = Node<CanvasTextNodeData, 'text'>;

export const TextNode = memo(
  ({ id, data, selected, width }: NodeProps<TextNodeType>) => {
    const { t } = useTranslation();
    const updateNodeData = useCanvasStore((state) => state.updateNodeData);
    const patchNodeSilent = useCanvasStore((state) => state.patchNodeSilent);
    const inlineEditRequested = useCanvasStore(
      (state) => state.pendingInlineEditNodeId === id,
    );
    const consumeInlineEditRequest = useCanvasStore(
      (state) => state.consumeInlineEditRequest,
    );
    const [isEditing, setIsEditing] = useState(false);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    const content = data.content ?? '';
    const isContentMissing = data.contentMissing === true;

    // ------------------------------------------------------------------
    // Style derivation
    // ------------------------------------------------------------------
    const updateStyle = useCallback(
      (newStyle: Partial<NodeStyle>) => {
        updateNodeData(id, {
          style: {
            ...data.style,
            ...newStyle,
          },
        });
      },
      [id, data.style, updateNodeData],
    );

    const style = data.style || {};
    const fontFamily = FONT_FAMILY_CSS[style.fontFamily ?? 'default'];
    const isBold = style.fontWeight === 'bold';
    const isItalic = style.fontStyle === 'italic';
    const textDecoration = style.textDecoration || '';

    // NodeWrapper shares Note's subdued accent fill without a painted border;
    // unaccented Text stays transparent. Locally we retain the foreground tint
    // for the editable body independently of hover and selection outlines.
    const accent = style.accent;
    const accentTokens = accent ? getAccentTokens(accent) : null;
    const textColor = accentTokens?.textFg;

    const fontOpts = getTextNodeFontOpts(style);

    // ------------------------------------------------------------------
    // Shared surface (auto-size + draft state + wrapper/body prop bundles)
    // ------------------------------------------------------------------
    const surface = useTextNodeSurface({
      nodeId: id,
      width,
      content,
      baseFontSize: TEXT_NODE_DEFAULT_FONT_SIZE,
      fontSizing: 'proportional',
      // Preserve the existing padding-to-font ratio for authored font sizes.
      paddingX: (NODE_PADDING_X * TEXT_NODE_DEFAULT_FONT_SIZE) / 16,
      paddingY: (NODE_PADDING_Y * TEXT_NODE_DEFAULT_FONT_SIZE) / 16,
      fontOpts,
      placeholder: TEXT_NODE_PLACEHOLDER,
    });
    const missingBodyBox = resolveTextBodyBox({
      width: surface.bodyProps.effectiveWidth,
      height: surface.bodyProps.effectiveHeight,
      paddingX: surface.bodyProps.paddingX,
      paddingY: surface.bodyProps.paddingY,
    });

    // ------------------------------------------------------------------
    // Editing handlers
    // ------------------------------------------------------------------
    // Single focus path: whenever inline editing begins — no matter the
    // trigger (double-click or a post-create request) — focus the
    // textarea. Running in a committed effect guarantees the textarea is
    // mounted, so this is deterministic where a fixed `setTimeout` focus
    // delay was merely a race that usually won.
    useEffect(() => {
      if (isEditing) textareaRef.current?.focus();
    }, [isEditing]);

    // Post-create: a freshly created text node requests direct inline
    // editing. Enter editing (the focus effect above does the focus) and
    // consume the one-shot request.
    useEffect(() => {
      if (!inlineEditRequested) return;
      if (!isContentMissing) setIsEditing(true);
      consumeInlineEditRequest(id);
    }, [consumeInlineEditRequest, id, inlineEditRequested, isContentMissing]);

    const toggleDecoration = (value: string) => {
      let current = textDecoration.split(' ').filter(Boolean);
      if (current.includes(value)) {
        current = current.filter((v) => v !== value);
      } else {
        current.push(value);
      }
      updateStyle({ textDecoration: current.join(' ') });
    };

    const handleDoubleClick = useCallback(
      (e: React.MouseEvent) => {
        e.stopPropagation();
        // One editor at a time: not while another page is editing this text.
        if (!canStartEditing(id)) return;
        setIsEditing(true);
      },
      [id],
    );

    // What is typed is the node's content from the first keystroke, as in a
    // note: it reaches the store, so the content queue saves it and holds it
    // against a change that arrives meanwhile.
    const editedInSession = useRef(false);
    const { setDraft } = surface;
    const handleChange = useCallback(
      (next: string) => {
        setDraft(next);
        // One undo entry per editing session: its first change records the
        // text before the session, the rest of the session adds none.
        if (editedInSession.current) patchNodeSilent(id, { content: next });
        else updateNodeData(id, { content: next });
        editedInSession.current = true;
      },
      [id, patchNodeSilent, setDraft, updateNodeData],
    );

    const handleBlur = useCallback(() => {
      setIsEditing(false);
      if (!editedInSession.current) return;
      editedInSession.current = false;
      // Exit-edit "settle": commit the auto-derived label (the `.md`
      // filename) now that the user left the inline editor, instead of on
      // every keystroke pause. See
      // `docs/architecture/node-preprocessing.md` §4 (Triggers & state).
      endNodeEditing(id);
    }, [id]);

    const TextToolbar = (
      <>
        <FloatingToolbar.ToggleButton
          active={style.fontWeight === 'bold'}
          className="node-toolbar-text-format"
          title={t('editor.inlineMarks.bold')}
          onClick={() =>
            updateStyle({
              fontWeight: style.fontWeight === 'bold' ? 'normal' : 'bold',
            })
          }
        >
          <Bold />
        </FloatingToolbar.ToggleButton>

        <FloatingToolbar.ToggleButton
          active={style.fontStyle === 'italic'}
          className="node-toolbar-text-format"
          title={t('editor.inlineMarks.italic')}
          onClick={() =>
            updateStyle({
              fontStyle: style.fontStyle === 'italic' ? 'normal' : 'italic',
            })
          }
        >
          <Italic />
        </FloatingToolbar.ToggleButton>
      </>
    );
    const TextOverflow = (
      <>
        <DropdownMenuItem
          icon={<Underline />}
          trailing={
            textDecoration.includes('underline') ? (
              <Check size={14} />
            ) : undefined
          }
          onClick={() => toggleDecoration('underline')}
        >
          {t('node.underline')}
        </DropdownMenuItem>

        <DropdownMenuItem
          icon={<Strikethrough />}
          trailing={
            textDecoration.includes('line-through') ? (
              <Check size={14} />
            ) : undefined
          }
          onClick={() => toggleDecoration('line-through')}
        >
          {t('editor.inlineMarks.strikethrough')}
        </DropdownMenuItem>

        <DropdownMenuSubmenu
          className="node-toolbar-overflow node-toolbar-font-submenu"
          label={
            <span className="flex items-center gap-2">
              <Type />
              {t('toolbar.fontFamily')}
            </span>
          }
        >
          {FONT_FAMILY_OPTIONS.map((font) => (
            <DropdownMenuItem
              key={font.value}
              aria-current={
                (style.fontFamily ?? 'default') === font.value
                  ? 'true'
                  : undefined
              }
              trailing={
                (style.fontFamily ?? 'default') === font.value ? (
                  <Check size={14} />
                ) : undefined
              }
              onClick={() => updateStyle({ fontFamily: font.value })}
            >
              {font.value === 'default'
                ? t('node.fontDefault')
                : font.value === 'serif'
                  ? t('node.fontSerif')
                  : font.value === 'mono'
                    ? t('node.fontMono')
                    : t('node.fontHand')}
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubmenu>
      </>
    );

    return (
      <NodeWrapper
        id={id}
        data={data}
        type={'text'}
        selected={selected}
        toolbar={isContentMissing ? undefined : TextToolbar}
        overflow={isContentMissing ? undefined : TextOverflow}
        keepAspectRatio={false}
        {...surface.nodeWrapperProps}
      >
        {isContentMissing ? (
          <div
            className="flex items-center overflow-hidden"
            style={{
              width: missingBodyBox.width,
              height: missingBodyBox.height,
            }}
          >
            <MissingFileBanner nodeId={id} name={data?.label} />
          </div>
        ) : (
          <TextNodeBody
            ref={textareaRef}
            {...surface.bodyProps}
            draft={surface.draft}
            onChange={handleChange}
            onBlur={handleBlur}
            isEditing={isEditing}
            onRequestEdit={handleDoubleClick}
            placeholder={TEXT_NODE_PLACEHOLDER}
            fontFamily={fontFamily}
            fontWeight={isBold ? 'bold' : 'normal'}
            fontStyle={isItalic ? 'italic' : 'normal'}
            textDecoration={textDecoration}
            color={textColor}
            textareaClassName="placeholder:text-fg-muted"
            containerClassName="overflow-hidden"
          />
        )}
      </NodeWrapper>
    );
  },
);
