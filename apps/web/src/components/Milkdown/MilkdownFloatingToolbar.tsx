// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  autoUpdate,
  flip,
  offset,
  shift,
  size,
  useFloating,
} from '@floating-ui/react';
import {
  Bold,
  Check,
  ChevronDown,
  Code,
  Code2,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  Italic,
  Link,
  ListChecks,
  List,
  ListOrdered,
  Minus,
  Quote,
  Sigma,
  Strikethrough,
  Table2,
  Type,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import {
  ACCENT_NONE_TOKEN,
  ACCENT_PICKER_OPTIONS_WITH_TRANSPARENT,
  isAccentToken,
  type AccentToken,
} from '@huabu/shared';

import { Button } from '@/components/Common/Button';
import { cn } from '@/components/Common/cn';
import {
  DropdownMenu,
  DropdownMenuItem,
} from '@/components/Common/DropdownMenu';
import { FLOATING_CHROME_PROPS } from '@/components/Common/floatingChrome';
import { FloatingToolbar } from '@/components/Common/FloatingToolbar';
import { Input } from '@/components/Common/Input';
import {
  MENU_GROUP_CLASS,
  MENU_SECTION_LABEL_CLASS,
} from '@/components/Common/menuStyles';
import { Popover } from '@/components/Common/Popover';
import { getAccentTokens } from '@/components/Nodes/design/accentTokens';
import { usePressSettledIsNotMouse } from '@/hooks/useInputMode';
import { useTrackAttention } from '@/hooks/useTrackAttention';
import { useAnyGlobalModalOpen } from '@/store/globalModalUi';
import { releaseAnchor } from '@/utils/pointerAnchor';
import {
  computeDockedPosition,
  readVisualViewportBounds,
  resolveDockBoundary,
  subscribeVisualViewport,
  type DockedPosition,
} from '@/utils/selectionDock';
import { trackTextSelectionGesture } from '@/utils/textSelectionGesture';

import type { MilkdownInstance, MilkdownTextRange } from './createMilkdown';
import type {
  MilkdownBlockType,
  MilkdownFormattingState,
  MilkdownInlineMark,
} from './types';
import type { ColorPreset } from '@/components/Common/ColorPicker';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';

type MilkdownToolbarPopover =
  | 'block-list'
  | 'text-color'
  | 'background-color'
  | 'inline-math';

const BLOCK_GROUPS: ReadonlyArray<{
  labelKey: 'text' | 'list' | 'advanced';
  types: readonly MilkdownBlockType[];
}> = [
  {
    labelKey: 'text',
    types: [
      'paragraph',
      'heading-1',
      'heading-2',
      'heading-3',
      'heading-4',
      'heading-5',
      'heading-6',
      'blockquote',
      'divider',
    ],
  },
  { labelKey: 'list', types: ['bullet-list', 'ordered-list', 'task-list'] },
  { labelKey: 'advanced', types: ['code-block', 'table', 'math'] },
];

const BLOCK_ICONS: Record<MilkdownBlockType, LucideIcon> = {
  paragraph: Type,
  'heading-1': Heading1,
  'heading-2': Heading2,
  'heading-3': Heading3,
  'heading-4': Heading4,
  'heading-5': Heading5,
  'heading-6': Heading6,
  blockquote: Quote,
  divider: Minus,
  'bullet-list': List,
  'ordered-list': ListOrdered,
  'task-list': ListChecks,
  'code-block': Code2,
  table: Table2,
  math: Sigma,
};

const INLINE_MARK_ICONS: Record<MilkdownInlineMark, LucideIcon> = {
  bold: Bold,
  italic: Italic,
  strike: Strikethrough,
  inlineCode: Code,
};

const BACKGROUND_COLOR_PICKER_OPTIONS: readonly ColorPreset[] =
  ACCENT_PICKER_OPTIONS_WITH_TRANSPARENT.map((option) => {
    if (!isAccentToken(option.token)) return option;
    return {
      ...option,
      value: getAccentTokens(option.token).highlightBg,
    };
  });

const TEXT_STYLE_MARKS: readonly MilkdownInlineMark[] = [
  'bold',
  'italic',
  'strike',
];

function readFormattingState(
  instance: MilkdownInstance | null,
): MilkdownFormattingState {
  return (
    instance?.getFormattingState() ?? {
      blockType: 'paragraph',
      activeMarks: new Set(),
      textColor: null,
      backgroundColor: null,
    }
  );
}

function readSelectionRect(instance: MilkdownInstance | null): DOMRect | null {
  return instance?.getSelectionClientRect() ?? null;
}

function colorCssForAccentToken(
  token: AccentToken | null,
  kind: 'text' | 'background',
): string | null {
  if (!token) return null;
  const tokens = getAccentTokens(token);
  return kind === 'text' ? tokens.fg : tokens.highlightBg;
}

function TextColorTrigger({ color }: { color: string | null }) {
  return (
    <span
      className="flex h-4 w-4 items-center justify-center rounded-sm text-sm leading-none font-semibold"
      style={{ color: color ?? 'var(--fg-muted)' }}
      aria-hidden="true"
    >
      A
    </span>
  );
}

function BackgroundColorTrigger({ color }: { color: string | null }) {
  return (
    <span
      className="border-edge-default h-4 w-4 rounded-sm border"
      style={{ backgroundColor: color ?? 'transparent' }}
      aria-hidden="true"
    />
  );
}

export interface MilkdownFloatingToolbarProps {
  instance: MilkdownInstance | null;
  /**
   * The surface this toolbar belongs to — normally the host that wraps
   * the editor *and* its sibling overlays, not the editor mount alone.
   * A press or focus landing outside it (and outside floating chrome)
   * means the user moved on, and the toolbar stands down.
   */
  surfaceRef: RefObject<HTMLElement | null>;
  disabled?: boolean;
  className?: string;
  mode?: 'edit' | 'selection';
  children?: ReactNode;
  conversationActions?: ReactNode;
  suspended?: boolean;
}

export function MilkdownFloatingToolbar({
  instance,
  surfaceRef,
  disabled = false,
  className,
  mode = 'edit',
  children,
  conversationActions,
  suspended = false,
}: MilkdownFloatingToolbarProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const [formatting, setFormatting] = useState(() =>
    readFormattingState(instance),
  );
  const [selectionRect, setSelectionRect] = useState(() =>
    readSelectionRect(instance),
  );
  const [linkAvailable, setLinkAvailable] = useState(false);
  const [openPopover, setOpenPopover] = useState<MilkdownToolbarPopover | null>(
    null,
  );
  const [mathValue, setMathValue] = useState('x');
  // A ProseMirror selection survives blur, so "there is a selection" is
  // not enough to keep the toolbar on screen: after clicking into the
  // chat panel or an adjacent node the highlight is still there and the
  // toolbar would keep floating over unrelated UI. Track whether this
  // editor is still the surface being worked in and stand down when it
  // isn't. The selection is deliberately left intact — coming back
  // should resume where the user left off.
  const [engaged, setEngaged] = useState(true);
  useTrackAttention((target, interaction) => {
    const surface = surfaceRef.current;
    if (!surface) return false;
    if (surface.contains(target)) return true;
    // Tapping read-only content focuses the nearest focusable container, which
    // holds this surface. That is neither leaving it nor returning to it, so
    // the press that came first decides.
    if (interaction === 'focusin' && target.contains(surface)) return undefined;
    return false;
  }, setEngaged);
  // A modal owns the whole window while it is open; a toolbar portalled
  // to `document.body` would otherwise paint on top of its backdrop.
  const hiddenByGlobalModal = useAnyGlobalModalOpen();
  const mathInputRef = useRef<HTMLInputElement>(null);
  const mathAnchorRef = useRef<HTMLDivElement>(null);
  const mathSelectionRef = useRef<MilkdownTextRange | null>(null);
  const blockListOpen = openPopover === 'block-list';
  const mathOpen = openPopover === 'inline-math';
  // A picked image counts: it can be commented on like selected text.
  const hasTextSelection =
    !!instance?.getSelectionText()?.trim() || !!instance?.getTextSelection?.();
  const toolbarOpen =
    selectionRect !== null &&
    engaged &&
    !disabled &&
    !hiddenByGlobalModal &&
    (mode === 'edit' || hasTextSelection);
  const docked = usePressSettledIsNotMouse(toolbarOpen || suspended);
  const floatingElRef = useRef<HTMLDivElement | null>(null);
  const [dockedPosition, setDockedPosition] = useState<DockedPosition | null>(
    null,
  );
  // Opened where the mouse was released when that is on the selection, else
  // centred under the selection itself.
  const anchorRect = useMemo(
    () => releaseAnchor(selectionRect ?? undefined) ?? null,
    [selectionRect],
  );
  const anchoredToPointer = anchorRect !== selectionRect;
  const virtualSelectionReference = useMemo(() => {
    if (!anchorRect || docked) return null;
    return {
      getBoundingClientRect: () => anchorRect,
    };
  }, [anchorRect, docked]);
  const {
    refs: toolbarRefs,
    floatingStyles: toolbarStyles,
    isPositioned: toolbarPositioned,
  } = useFloating({
    open: toolbarOpen && !docked,
    placement: anchoredToPointer ? 'bottom-start' : 'bottom',
    middleware: [
      offset(8),
      flip({ padding: 8, boundary: surfaceRef.current ?? undefined }),
      shift({ padding: 8, boundary: surfaceRef.current ?? undefined }),
      size({
        padding: 8,
        boundary: surfaceRef.current ?? undefined,
        apply({ availableWidth, elements }) {
          elements.floating.style.setProperty(
            '--popover-available-width',
            `${Math.max(0, availableWidth)}px`,
          );
        },
      }),
    ],
    whileElementsMounted: autoUpdate,
  });

  useLayoutEffect(() => {
    toolbarRefs.setPositionReference(virtualSelectionReference);
  }, [toolbarRefs, virtualSelectionReference]);

  const updateDockedPosition = useCallback(() => {
    if (!docked || (!toolbarOpen && !suspended)) {
      setDockedPosition(null);
      return;
    }
    const el = floatingElRef.current;
    if (!el) return;
    const dockBoundary = resolveDockBoundary(surfaceRef.current);
    const bounds = readVisualViewportBounds(dockBoundary, {
      includeSafeAreaBottom: true,
    });
    const margin = 12;
    el.style.setProperty(
      '--popover-available-width',
      `${Math.max(0, bounds.right - bounds.left - margin * 2)}px`,
    );
    const panelRect = el.getBoundingClientRect();
    setDockedPosition(
      computeDockedPosition({
        bounds,
        panelWidth: panelRect.width,
        panelHeight: panelRect.height,
        margin,
        dock: { avoidRect: selectionRect },
      }),
    );
  }, [docked, selectionRect, surfaceRef, suspended, toolbarOpen]);

  useLayoutEffect(() => {
    updateDockedPosition();
  }, [updateDockedPosition]);

  useEffect(() => {
    if (!docked || (!toolbarOpen && !suspended)) return;
    const el = floatingElRef.current;
    const dockBoundary = resolveDockBoundary(surfaceRef.current);
    const ro = new ResizeObserver(() => updateDockedPosition());
    if (el) ro.observe(el);
    if (dockBoundary) ro.observe(dockBoundary);
    const stopVisualViewport = subscribeVisualViewport(updateDockedPosition);
    window.addEventListener('resize', updateDockedPosition);
    window.addEventListener('scroll', updateDockedPosition, true);
    return () => {
      ro.disconnect();
      stopVisualViewport();
      window.removeEventListener('resize', updateDockedPosition);
      window.removeEventListener('scroll', updateDockedPosition, true);
    };
  }, [docked, surfaceRef, suspended, toolbarOpen, updateDockedPosition]);

  useEffect(() => {
    setFormatting(readFormattingState(instance));
    setSelectionRect(readSelectionRect(instance));
    setLinkAvailable(Boolean(instance?.getLinkSnapshot()));
    if (!instance) return;

    let selecting = false;
    let releaseFrame: number | undefined;
    const update = () => {
      if (selecting) return;
      setFormatting(readFormattingState(instance));
      setSelectionRect(readSelectionRect(instance));
      setLinkAvailable(Boolean(instance.getLinkSnapshot()));
    };
    const unsubscribeFormatting = instance.onFormattingUpdated((state) => {
      if (selecting) return;
      setFormatting(state);
      setSelectionRect(readSelectionRect(instance));
      setLinkAvailable(Boolean(instance.getLinkSnapshot()));
    });
    const surface = surfaceRef.current;
    const stopGesture = surface
      ? trackTextSelectionGesture(
          surface,
          () => {
            selecting = true;
            setSelectionRect(null);
          },
          () => {
            selecting = false;
            releaseFrame = requestAnimationFrame(update);
          },
        )
      : undefined;
    document.addEventListener('selectionchange', update);
    document.addEventListener('keyup', update, true);
    document.addEventListener('mouseup', update, true);
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      stopGesture?.();
      if (releaseFrame !== undefined) cancelAnimationFrame(releaseFrame);
      document.removeEventListener('selectionchange', update);
      document.removeEventListener('keyup', update, true);
      document.removeEventListener('mouseup', update, true);
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
      unsubscribeFormatting();
    };
  }, [instance, surfaceRef]);

  useEffect(() => {
    if (toolbarOpen) return;
    setOpenPopover(null);
  }, [toolbarOpen]);

  if (!instance) return null;

  const activeBlock = formatting.blockType;
  const blockGroupLabels = {
    text: t('editor.blockGroups.text'),
    list: t('editor.blockGroups.list'),
    advanced: t('editor.blockGroups.advanced'),
  };
  const blockLabels: Record<MilkdownBlockType, string> = {
    paragraph: t('editor.blocks.paragraph'),
    'heading-1': t('editor.blocks.heading1'),
    'heading-2': t('editor.blocks.heading2'),
    'heading-3': t('editor.blocks.heading3'),
    'heading-4': t('editor.blocks.heading4'),
    'heading-5': t('editor.blocks.heading5'),
    'heading-6': t('editor.blocks.heading6'),
    blockquote: t('editor.blocks.blockquote'),
    divider: t('editor.blocks.divider'),
    'bullet-list': t('editor.blocks.bulletList'),
    'ordered-list': t('editor.blocks.orderedList'),
    'task-list': t('editor.blocks.taskList'),
    'code-block': t('editor.blocks.codeBlock'),
    table: t('editor.blocks.table'),
    math: t('editor.blocks.math'),
  };
  const inlineMarkTitles: Record<MilkdownInlineMark, string> = {
    bold: t('editor.inlineMarks.bold'),
    italic: t('editor.inlineMarks.italic'),
    strike: t('editor.inlineMarks.strikethrough'),
    inlineCode: t('editor.inlineMarks.inlineCode'),
  };
  const ActiveBlockIcon = BLOCK_ICONS[activeBlock];
  const textColorCss = colorCssForAccentToken(formatting.textColor, 'text');
  const backgroundColorCss = colorCssForAccentToken(
    formatting.backgroundColor,
    'background',
  );

  const run = (command: () => void) => {
    if (disabled) return;
    command();
    setFormatting(readFormattingState(instance));
  };

  const selectColor = (
    token: string,
    apply: (token: Parameters<MilkdownInstance['setTextColor']>[0]) => void,
  ) => {
    run(() => {
      if (token === ACCENT_NONE_TOKEN) {
        apply(null);
      } else if (isAccentToken(token)) {
        apply(token);
      }
    });
  };

  const applyInlineMath = () => {
    run(() => instance.setInlineMath(mathValue, mathSelectionRef.current));
    mathSelectionRef.current = null;
    setMathValue('x');
    setOpenPopover(null);
  };

  const formattingToolbar = (
    <FloatingToolbar
      className={cn(
        'w-fit max-w-full',
        docked
          ? 'min-w-0 shrink [scrollbar-width:none] flex-nowrap overflow-x-auto [&::-webkit-scrollbar]:hidden'
          : 'flex-wrap',
        conversationActions &&
          'canvas-context-toolbar selection-formatting-toolbar',
        className,
      )}
      onMouseDown={(event) => event.preventDefault()}
    >
      {mode === 'edit' ? (
        <>
          <FloatingToolbar.Group>
            <DropdownMenu
              floating
              placement="bottom-start"
              open={blockListOpen}
              onOpenChange={(open) =>
                setOpenPopover(open ? 'block-list' : null)
              }
              className="max-h-[min(16rem,calc(100dvh-24px))] min-w-48 overflow-y-auto overscroll-contain"
              trigger={
                <Button
                  variant="ghost"
                  size="sm"
                  title={t('editor.blockType')}
                  disabled={disabled}
                  onClick={(event) => event.stopPropagation()}
                  className="selection-block-trigger text-fg-muted hover:bg-bg-default gap-1"
                >
                  <ActiveBlockIcon className="size-3.5" />
                  <span className="text-xs">{blockLabels[activeBlock]}</span>
                  <ChevronDown className="size-3" />
                </Button>
              }
            >
              {BLOCK_GROUPS.map((group) => (
                <div key={group.labelKey} className={MENU_GROUP_CLASS}>
                  <div className={MENU_SECTION_LABEL_CLASS}>
                    {blockGroupLabels[group.labelKey]}
                  </div>
                  {group.types.map((type) => {
                    const Icon = BLOCK_ICONS[type];
                    return (
                      <DropdownMenuItem
                        key={type}
                        icon={<Icon />}
                        aria-current={type === activeBlock ? 'true' : undefined}
                        onClick={() => {
                          run(() => instance.setBlockType(type));
                          setOpenPopover(null);
                        }}
                        className={cn(
                          type === activeBlock
                            ? 'text-info bg-info-bg enabled:hover:bg-info-bg'
                            : undefined,
                        )}
                      >
                        {blockLabels[type]}
                      </DropdownMenuItem>
                    );
                  })}
                </div>
              ))}
            </DropdownMenu>
          </FloatingToolbar.Group>

          <FloatingToolbar.Divider />

          <FloatingToolbar.Group>
            {TEXT_STYLE_MARKS.map((mark) => {
              const Icon = INLINE_MARK_ICONS[mark];
              return (
                <FloatingToolbar.ToggleButton
                  key={mark}
                  active={formatting.activeMarks.has(mark)}
                  title={inlineMarkTitles[mark]}
                  disabled={disabled}
                  onClick={() => run(() => instance.toggleMark(mark))}
                >
                  <Icon />
                </FloatingToolbar.ToggleButton>
              );
            })}
          </FloatingToolbar.Group>

          <FloatingToolbar.Divider />

          <FloatingToolbar.Group>
            <FloatingToolbar.ColorPicker
              floating
              colors={ACCENT_PICKER_OPTIONS_WITH_TRANSPARENT}
              value={formatting.textColor ?? ACCENT_NONE_TOKEN}
              onSelect={(token) => selectColor(token, instance.setTextColor)}
              title={t('editor.textColor')}
              open={openPopover === 'text-color'}
              onOpenChange={(open) =>
                setOpenPopover(open ? 'text-color' : null)
              }
            >
              <TextColorTrigger color={textColorCss} />
            </FloatingToolbar.ColorPicker>
            <FloatingToolbar.ColorPicker
              floating
              colors={BACKGROUND_COLOR_PICKER_OPTIONS}
              value={formatting.backgroundColor ?? ACCENT_NONE_TOKEN}
              onSelect={(token) =>
                selectColor(token, instance.setBackgroundColor)
              }
              title={t('editor.highlightColor')}
              open={openPopover === 'background-color'}
              onOpenChange={(open) =>
                setOpenPopover(open ? 'background-color' : null)
              }
            >
              <BackgroundColorTrigger color={backgroundColorCss} />
            </FloatingToolbar.ColorPicker>
          </FloatingToolbar.Group>

          <FloatingToolbar.Divider />

          <FloatingToolbar.Group>
            <div className="flex items-center">
              <FloatingToolbar.ActionButton
                title={t('editor.link')}
                disabled={disabled || !linkAvailable}
                onClick={(event) => {
                  event.stopPropagation();
                  setOpenPopover(null);
                  instance.requestLinkEdit();
                }}
              >
                <Link />
              </FloatingToolbar.ActionButton>
            </div>
            <FloatingToolbar.ToggleButton
              active={formatting.activeMarks.has('inlineCode')}
              title={inlineMarkTitles.inlineCode}
              disabled={disabled}
              onClick={() => run(() => instance.toggleMark('inlineCode'))}
            >
              <Code />
            </FloatingToolbar.ToggleButton>
            <div ref={mathAnchorRef} className="flex items-center">
              <FloatingToolbar.ActionButton
                title={t('editor.inlineMath')}
                disabled={disabled}
                onClick={(event) => {
                  event.stopPropagation();
                  setOpenPopover((open) => {
                    const nextOpen =
                      open === 'inline-math' ? null : 'inline-math';
                    if (nextOpen) {
                      const activeMath = instance.getActiveInlineMath();
                      const selectionRange = instance.getSelectionRange(true);
                      mathSelectionRef.current =
                        activeMath?.range ?? selectionRange;
                      setMathValue(
                        activeMath?.value ?? instance.getSelectionText() ?? 'x',
                      );
                    } else {
                      mathSelectionRef.current = null;
                    }
                    return nextOpen;
                  });
                }}
              >
                <Sigma />
              </FloatingToolbar.ActionButton>
            </div>
          </FloatingToolbar.Group>
        </>
      ) : null}
      {hasTextSelection ? children : null}
      {mathOpen ? (
        <Popover
          reference={mathAnchorRef.current}
          placement="bottom"
          onDismiss={() => setOpenPopover(null)}
          onOpenAutoFocus={() => {
            mathInputRef.current?.focus();
            mathInputRef.current?.select();
          }}
          className="p-1"
        >
          {/* Handlers below only isolate the popover from the editor. */}
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events */}
          <form
            {...FLOATING_CHROME_PROPS}
            className="flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              applyInlineMath();
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            <Input
              ref={mathInputRef}
              value={mathValue}
              onChange={(event) => setMathValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setOpenPopover(null);
                }
              }}
              placeholder="x + y"
              aria-label={t('editor.inlineMath')}
              className="border-edge-default bg-bg-default text-fg-default placeholder:text-fg-subtle focus:border-info h-7 w-56 rounded-sm border px-2 font-mono text-xs outline-none [@media(pointer:coarse)]:text-base"
            />
            <Button
              type="submit"
              variant="solid"
              size="sm"
              iconOnly
              title={t('editor.applyInlineMath')}
            >
              <Check className="size-3.5" />
            </Button>
          </form>
        </Popover>
      ) : null}
    </FloatingToolbar>
  );

  if (!toolbarOpen && !suspended) return null;

  return createPortal(
    <div
      ref={(node) => {
        floatingElRef.current = node;
        toolbarRefs.setFloating(node);
      }}
      {...FLOATING_CHROME_PROPS}
      data-popover-dock={docked ? dockedPosition?.edge : undefined}
      role="presentation"
      onKeyDown={(event) => {
        if (
          !suspended &&
          event.target instanceof Node &&
          event.currentTarget.contains(event.target) &&
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === 'k' &&
          !disabled &&
          instance.requestLinkEdit()
        ) {
          event.preventDefault();
          event.stopPropagation();
          setOpenPopover(null);
        }
      }}
      style={
        docked
          ? {
              position: 'fixed',
              left: dockedPosition?.x ?? 0,
              top: dockedPosition?.y ?? 0,
              zIndex: 1000,
              visibility:
                dockedPosition !== null && !suspended ? 'visible' : 'hidden',
            }
          : {
              ...toolbarStyles,
              zIndex: 1000,
              visibility:
                toolbarPositioned && !suspended ? 'visible' : 'hidden',
            }
      }
    >
      <div className="selection-context-toolbar">
        {' '}
        {mode === 'edit' || children ? formattingToolbar : null}
        {(hasTextSelection || suspended) && conversationActions ? (
          <FloatingToolbar className="canvas-context-toolbar">
            {conversationActions}
          </FloatingToolbar>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
