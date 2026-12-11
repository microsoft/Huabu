// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset as offsetMiddleware,
  safePolygon,
  shift,
  useDelayGroup,
  useDismiss,
  useFloating,
  useFocus,
  useHover,
  useInteractions,
} from '@floating-ui/react';
import { cloneElement, useEffect, useId, useRef, useState } from 'react';

import { cn } from './cn';

import type { PointerEvent, ReactElement, ReactNode } from 'react';

/** How far a touch may travel and still be a tap, in px. */
const TAP_SLOP = 10;

/** How long after a tap the emulated mouse events it causes are ignored. */
const TAP_SETTLE_MS = 500;

export type TooltipPlacement = 'auto' | 'top' | 'bottom';

export type TooltipProps = {
  content: ReactNode;
  children: ReactElement;
  wrapperClassName?: string;
  /** Extra classes applied to the floating tooltip bubble. */
  contentClassName?: string;
  /** Keeps scrollable content open while the pointer crosses into the bubble. */
  interactive?: boolean;
  /**
   * Also open on a tap. A touch screen has no hover, so content that says
   * something its trigger does not needs this to be reachable there.
   */
  openOnTap?: boolean;
  /** Distance in px between the trigger and the tooltip. Defaults to 8. */
  offset?: number;
  /**
   * Preferred placement relative to the trigger. Defaults to `'auto'`,
   * which is treated the same as `'top'` — both start above and flip
   * to the opposite side if there isn't enough room.
   */
  placement?: TooltipPlacement;
};

/**
 * Hover/focus tooltip implemented on top of `@floating-ui/react`.
 *
 * Why Floating UI instead of a hand-rolled portal:
 *   - `useHover` + `useFocus` + `useDismiss` deliver one consistent
 *     dismissal model (pointer leave, focus blur, Escape key, ancestor
 *     scroll, click on the trigger) so a tooltip can never be left
 *     stranded on screen after the user has moved on.
 *   - `useDelayGroup` opts every Tooltip into the surrounding
 *     `<FloatingDelayGroup>` (mounted at the app root). When one
 *     tooltip becomes visible, every peer in the same group is closed
 *     instantly — this is the singleton behaviour that the previous
 *     manual implementation lacked, which is why two tooltips could
 *     occasionally be visible at the same time (e.g. when a button's
 *     click handler opened a popover overlay before its own
 *     `mouseleave` fired).
 *   - `autoUpdate` + `flip` + `shift` keep the popover anchored as the
 *     trigger moves, scrolls, or reaches a viewport edge, so we no
 *     longer have to clamp coordinates manually.
 *
 * Existing callers retain non-interactive behavior. Scrollable content can
 * opt into safe pointer travel between the trigger and bubble.
 */
export const Tooltip = ({
  content,
  children,
  wrapperClassName,
  contentClassName,
  interactive = false,
  openOnTap = false,
  offset: offsetProp = 8,
  placement = 'auto',
}: TooltipProps) => {
  const tooltipId = useId();
  const [isOpen, setIsOpen] = useState(false);
  // The touch that may turn out to be a tap: one finger, not yet released.
  const touchStart = useRef<{ id: number; x: number; y: number } | null>(null);
  // When a tap last opened the tooltip.
  const tappedAt = useRef(-Infinity);

  const isDisabled =
    content === null || content === undefined || content === '';

  // 'auto' historically picked 'top' whenever it fit; we therefore
  // start on 'top' and let `flip` swap to 'bottom' when there isn't
  // enough room. 'bottom' is the only case that starts on the
  // opposite side.
  const initialPlacement: 'top' | 'bottom' =
    placement === 'bottom' ? 'bottom' : 'top';

  const { refs, floatingStyles, context } = useFloating({
    open: isOpen,
    onOpenChange: (open, _event, reason) => {
      // Just after a tap, the pointer a touch screen emulates leaves again
      // and the click that follows would close what the tap opened. Neither
      // is the user moving on, so both are ignored; a press elsewhere closes
      // it (below), as does Escape.
      if (
        !open &&
        (reason === 'hover' || reason === 'reference-press') &&
        performance.now() - tappedAt.current < TAP_SETTLE_MS
      )
        return;
      setIsOpen(open);
    },
    placement: initialPlacement,
    middleware: [
      offsetMiddleware(offsetProp),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
    ],
    whileElementsMounted: autoUpdate,
  });

  // Opt into the surrounding <FloatingDelayGroup>. No-op when one
  // isn't mounted, but in this app the root <App> wraps the tree so
  // every Tooltip participates in the same singleton group.
  useDelayGroup(context, { id: tooltipId });

  const hover = useHover(context, {
    move: false,
    delay: { open: 150 },
    handleClose: interactive ? safePolygon() : undefined,
  });
  const focus = useFocus(context);
  const dismiss = useDismiss(context, {
    escapeKey: true,
    // Tooltips dismiss without consuming the containing surface's Escape.
    bubbles: { escapeKey: true },
    // Close as soon as the trigger is pressed. This is the key fix
    // for the "tooltip lingers after clicking a button that opens a
    // popover" bug, since the popover's overlay used to intercept the
    // mouseleave that would otherwise have dismissed the tooltip.
    referencePress: true,
    ancestorScroll: true,
  });

  const { getReferenceProps, getFloatingProps } = useInteractions([
    hover,
    focus,
    dismiss,
    // After `dismiss`, whose reference press closes it again: a tap has the
    // last word and leaves open the tooltip its touch just opened. Touching
    // anywhere else closes it, as leaving does for a mouse.
    //
    // Captured, and on the release rather than the click: the canvas stops
    // some pointer events and the click that follows on its way down, but
    // never before React's root sees them.
    openOnTap
      ? {
          reference: {
            onPointerDownCapture: (event: PointerEvent) => {
              // A second finger makes it a pinch, which is never a tap.
              touchStart.current =
                event.pointerType === 'touch' && event.isPrimary
                  ? {
                      id: event.pointerId,
                      x: event.clientX,
                      y: event.clientY,
                    }
                  : null;
            },
            onPointerCancelCapture: () => {
              touchStart.current = null;
            },
            onPointerUpCapture: (event: PointerEvent) => {
              const start = touchStart.current;
              if (start?.id !== event.pointerId) return;
              touchStart.current = null;
              if (
                Math.hypot(event.clientX - start.x, event.clientY - start.y) <
                TAP_SLOP
              ) {
                tappedAt.current = performance.now();
                setIsOpen(true);
              }
            },
          },
        }
      : {},
  ]);

  // A tap-opened tooltip has no pointer to leave it, so a press anywhere else
  // closes it. Heard on the document in the capture phase, as `Popover` does:
  // the canvas stops some presses before they reach their target.
  const { domReference, floating } = refs;
  useEffect(() => {
    if (!openOnTap || !isOpen) return;
    const closeOnOutsidePress = (event: globalThis.PointerEvent) => {
      const target = event.target as Node | null;
      if (
        domReference.current?.contains(target) ||
        floating.current?.contains(target)
      )
        return;
      setIsOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePress, true);
    return () =>
      document.removeEventListener('pointerdown', closeOnOutsidePress, true);
  }, [openOnTap, isOpen, domReference, floating]);

  if (isDisabled) {
    return children;
  }

  // Mirror the previous a11y wiring: attach `aria-describedby` to the
  // actual interactive child rather than the wrapper span, so screen
  // readers announce the tooltip text alongside the button label.
  const childWithAriaProps = children as ReactElement<{
    'aria-describedby'?: string;
  }>;
  const existingDescribedBy = childWithAriaProps.props['aria-describedby'];
  const childDescribedBy = isOpen
    ? typeof existingDescribedBy === 'string'
      ? `${existingDescribedBy} ${tooltipId}`
      : tooltipId
    : existingDescribedBy;

  const wrappedChild = cloneElement(childWithAriaProps, {
    'aria-describedby': childDescribedBy,
  });

  return (
    <>
      <span
        {...getReferenceProps({
          ref: refs.setReference,
          className: wrapperClassName || 'inline-flex',
        })}
      >
        {wrappedChild}
      </span>

      {isOpen && (
        <FloatingPortal>
          <div
            ref={refs.setFloating}
            id={tooltipId}
            role="tooltip"
            {...getFloatingProps({
              className: cn(
                'shadow-bottom bg-inverse text-fg-inverse pointer-events-none z-10001 max-w-[90vw] rounded-md px-2 py-1 text-xs whitespace-pre-line',
                interactive && 'pointer-events-auto',
                contentClassName,
              ),
              style: floatingStyles,
            })}
          >
            {content}
          </div>
        </FloatingPortal>
      )}
    </>
  );
};
