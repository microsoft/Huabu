// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useStore, useStoreApi } from '@xyflow/react';
import { cjkFriendlyExtension } from 'micromark-extension-cjk-friendly';
import { gfmStrikethroughCjkFriendly } from 'micromark-extension-cjk-friendly-gfm-strikethrough';
import {
  createElement,
  Fragment,
  lazy,
  memo,
  Suspense,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

import { resolveNoteImageArtifact, type NoteImageSizes } from '@huabu/shared';
import {
  normalizeMathDelimiters,
  parseNoteMarkdown,
  nodeRevisionOf,
} from '@huabu/shared/canvas-engine';

import { resolveArtifactUrl } from '@/api/artifact';
import {
  colorCssForAccent,
  mapColorSpans,
} from '@/components/Milkdown/colorSpans';
import {
  readMermaidPalette,
  renderMermaid,
  type MermaidImage,
} from '@/components/Milkdown/mermaidRenderer';
import { canvasReadability } from '@/config/canvasReadability';
import { parseNodeReferenceHref } from '@/utils/nodeDeepLink';
import { isMac } from '@/utils/platform';
import { normalizeSafeLinkHref } from '@/utils/safeLink';

import { NOTE_SURFACE_DESIGN_CONFIG } from './noteDesign';
import { notePassage, registerPassageAnchor } from './notePassage';
import { NODE_TYPOGRAPHY } from '../design/nodeTypography';

import './noteReader.css';

const Comment = lazy(async () => ({
  default: (await import('@/components/Messages/SelectionCommentAction'))
    .SelectionCommentAction,
}));

function MathText({
  source,
  displayMode,
}: {
  source: string;
  displayMode: boolean;
}) {
  const el = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const target = el.current;
    let active = true;
    void import('katex').then(({ default: katex }) => {
      if (target && active)
        katex.render(source, target, { throwOnError: false, displayMode });
    });
    return () => {
      active = false;
    };
  }, [source, displayMode]);
  return <span data-note-math="" ref={el} />;
}

function Diagram({ source }: { source: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [image, setImage] = useState<MermaidImage>();
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    let generation = 0;
    let paletteKey = '';
    const refresh = () => {
      const palette = readMermaidPalette(el);
      const key = JSON.stringify(palette);
      if (key === paletteKey) return;
      paletteKey = key;
      const current = ++generation;
      void renderMermaid(source, palette).then(
        (result) => {
          if (current === generation) setImage(result);
        },
        (error) => {
          if (current !== generation) return;
          setImage(undefined);
          console.warn('Note diagram could not render; showing source', error);
        },
      );
    };
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    refresh();
    return () => {
      generation++;
      observer.disconnect();
    };
  }, [source]);
  return (
    <div ref={host}>
      {image ? (
        <img {...image} alt={source} />
      ) : (
        <pre>
          <code>{source}</code>
        </pre>
      )}
    </div>
  );
}

type Block = ReturnType<typeof parseNoteMarkdown>['children'][number];
type Child<T> = T extends { children: (infer C)[] } ? C : never;
type Part =
  | Block
  | Child<Block>
  | Child<Child<Block>>
  | Child<Child<Child<Block>>>;
function imageSize(src: string, canvasId?: string, sizes?: NoteImageSizes) {
  const ref = canvasId && resolveNoteImageArtifact(src, canvasId);
  return ref ? sizes?.[ref.canvasId]?.[ref.key] : undefined;
}
interface ReaderProps {
  id: string;
  source: ReturnType<typeof createNoteSource>;
  scrolling: boolean;
  viewport: RefObject<HTMLDivElement | null>;
  scrollTop: number;
  selectable: boolean;
  canvasId?: string;
  noteImageSizes?: NoteImageSizes;
  onLinkClick: (href: string) => void;
}

function renderPart(
  node: Part,
  definitions: Map<string, string>,
  props: ReaderProps,
): ReactNode {
  const children = () =>
    'children' in node &&
    mapColorSpans<Part, ReactNode>(
      node.children,
      (child, i) => (
        <Fragment key={i}>{renderPart(child, definitions, props)}</Fragment>
      ),
      ({ dataAttr, token }, content, i) => (
        <span
          key={i}
          {...{ [dataAttr]: token }}
          style={
            dataAttr === 'data-huabu-text-color'
              ? { color: colorCssForAccent(token, 'text') }
              : { backgroundColor: colorCssForAccent(token, 'background') }
          }
        >
          {content}
        </span>
      ),
    );
  switch (node.type) {
    case 'math':
    case 'inlineMath':
      return (
        <MathText source={node.value} displayMode={node.type === 'math'} />
      );
    case 'heading':
      return createElement(`h${node.depth}`, null, children());
    case 'paragraph':
      return <p>{children()}</p>;
    case 'strong':
      return <strong>{children()}</strong>;
    case 'emphasis':
      return <em>{children()}</em>;
    case 'delete':
      return <del>{children()}</del>;
    case 'inlineCode':
      return <code>{node.value}</code>;
    case 'code':
      return node.lang?.toLowerCase() === 'mermaid' ? (
        <Diagram key={node.value} source={node.value} />
      ) : (
        <pre>
          <code>{node.value}</code>
        </pre>
      );
    case 'blockquote':
      return <blockquote>{children()}</blockquote>;
    case 'break':
      return <br />;
    case 'html':
      return /^<br\s*\/?>$/i.test(node.value) ? <br /> : node.value;
    case 'thematicBreak':
      return <hr />;
    case 'list':
      return node.ordered ? (
        <ol start={node.start ?? 1}>{children()}</ol>
      ) : (
        <ul>{children()}</ul>
      );
    case 'listItem':
      return (
        <li>
          {typeof node.checked === 'boolean' && (
            <input type="checkbox" disabled checked={node.checked} />
          )}
          {children()}
        </li>
      );
    case 'table':
      return (
        <table>
          {node.children.map((row, i) => {
            const Section = i ? 'tbody' : 'thead';
            const Cell = i ? 'td' : 'th';
            return (
              <Section key={i}>
                <tr>
                  {row.children.map((cell, j) => (
                    <Cell
                      key={j}
                      style={{ textAlign: node.align?.[j] ?? undefined }}
                    >
                      {renderPart(cell, definitions, props)}
                    </Cell>
                  ))}
                </tr>
              </Section>
            );
          })}
        </table>
      );
    case 'link':
    case 'linkReference': {
      const url =
        node.type === 'link' ? node.url : definitions.get(node.identifier);
      const href =
        url &&
        (parseNodeReferenceHref(url, window.location.origin)
          ? url
          : normalizeSafeLinkHref(url));
      return href ? (
        <a
          className="nodrag"
          href={href}
          onClick={(event) => {
            event.preventDefault();
            if (isMac ? event.metaKey : event.ctrlKey) props.onLinkClick(href);
          }}
        >
          {children()}
        </a>
      ) : (
        children()
      );
    }
    case 'image':
    case 'imageReference': {
      const src =
        node.type === 'image' ? node.url : definitions.get(node.identifier);
      if (
        !src ||
        !/^(?:https?:\/\/|blob:|data:image\/|\/api\/canvas\/|[\w.-]+\.[\w]+$)/i.test(
          src,
        )
      )
        return node.alt;
      const size = imageSize(src, props.canvasId, props.noteImageSizes);
      return (
        <img
          key={src}
          loading="lazy"
          draggable={false}
          data-note-src={src}
          alt={node.alt ?? ''}
          width={size?.width}
          height={size?.height}
          data-note-image-loading=""
          onLoad={(e) =>
            e.currentTarget.removeAttribute('data-note-image-loading')
          }
          onError={(e) =>
            e.currentTarget.removeAttribute('data-note-image-loading')
          }
          src={resolveArtifactUrl(src, props.canvasId)}
        />
      );
    }
    case 'footnoteReference':
      return <sup>{node.label ?? node.identifier}</sup>;
    default:
      return 'value' in node ? node.value : children();
  }
}

function indexAt(offsets: number[], y: number) {
  let lo = 0,
    hi = offsets.length - 1;
  while (hi - lo > 1) {
    const mid = (hi + lo) >>> 1;
    if (offsets[mid] <= y) lo = mid;
    else hi = mid;
  }
  return lo;
}

function blockGap(blocks: Block[], i: number) {
  const previous = blocks[i - 1];
  const blanks =
    (blocks[i].position?.start.line ?? 1) -
    (previous?.position?.end.line ?? 0) -
    1;
  return (Math.max(0, blanks - (previous?.type === 'heading' ? 1 : 0)) * 2) / 9;
}

function readableSize(native: number, floor: number) {
  return `max(${native}px, calc(${floor} * var(--note-screen-px)))`;
}

const typography = {
  '--node-title-size': readableSize(
    NODE_TYPOGRAPHY.title.size,
    canvasReadability.title,
  ),
  '--node-h2-size': readableSize(
    NODE_TYPOGRAPHY.h2.size,
    canvasReadability.heading,
  ),
  '--node-h3-size': `max(${NODE_TYPOGRAPHY.h3.size}px, var(--node-body-size))`,
  '--node-h4-size': 'var(--node-body-size)',
  '--node-h5-size': 'var(--node-body-size)',
  '--node-h6-size': 'var(--node-body-size)',
  '--node-body-size': readableSize(
    NODE_TYPOGRAPHY.noteBody.size,
    canvasReadability.body,
  ),
};

// Unscrolled cards only need a prefix. Let normal document flow position it;
// growing or shrinking the tail never moves the blocks already on screen.
function useNotePrefix(
  root: RefObject<HTMLDivElement | null>,
  viewport: ReaderProps['viewport'],
  total: number,
) {
  const [count, setCount] = useState(2);
  const [pending, setPending] = useState(false);
  useLayoutEffect(() => {
    const el = root.current;
    const host = viewport.current;
    if (!el || !host || !total) return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      const limit = host.clientHeight;
      if (!limit) return;
      const height = el.offsetHeight;
      const more = count < total && height < limit;
      setPending(more);
      if (more) {
        frame = requestAnimationFrame(() =>
          setCount(Math.min(total, count + 4)),
        );
      } else if (count > 2 && height > limit) {
        let keep = el.childElementCount;
        while (keep > 2) {
          const tail = el.children[keep - 1];
          if (!(tail instanceof HTMLElement) || tail.offsetTop <= limit) break;
          keep--;
        }
        if (keep < count) frame = requestAnimationFrame(() => setCount(keep));
      }
    });
    observer.observe(el);
    observer.observe(host);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [root, viewport, count, total]);
  return { count: Math.min(total, count), pending: total > 0 && pending };
}

// A card can cross the viewport edge repeatedly during a single gesture.
// Reuse its parse if available without pinning offscreen documents in memory.
export function createNoteSource(markdown: string) {
  let cached:
    | WeakRef<{ blocks: Block[]; definitions: Map<string, string> }>
    | undefined;
  function read() {
    const existing = cached?.deref();
    if (existing) return existing;
    const definitions = new Map<string, string>();
    const collect = (node: Part) => {
      if (node.type === 'definition' && !definitions.has(node.identifier))
        definitions.set(node.identifier, node.url);
      if ('children' in node) node.children.forEach(collect);
    };
    const tree = parseNoteMarkdown(normalizeMathDelimiters(markdown), [
      cjkFriendlyExtension(),
      gfmStrikethroughCjkFriendly({ singleTilde: false }),
    ]);
    tree.children.forEach(collect);
    const blocks = tree.children.flatMap((node): Block[] => {
      if (node.type === 'definition') return [];
      if (node.type === 'list' && node.children.length > 8) {
        return node.children.map((item, i) => ({
          ...node,
          start: node.ordered ? (node.start ?? 1) + i : null,
          position: item.position,
          children: [item],
        }));
      }
      return [node];
    });
    const document = { blocks, definitions };
    cached = new WeakRef(document);
    return document;
  }
  return { markdown, read };
}

export const NoteReader = memo(function NoteReader(props: ReaderProps) {
  const {
    id,
    source,
    scrolling,
    scrollTop,
    viewport,
    selectable,
    canvasId,
    noteImageSizes,
  } = props;
  const root = useRef<HTMLDivElement>(null);
  const { markdown } = source;
  const { blocks, definitions } = useMemo(() => source.read(), [source]);
  const flow = useStoreApi();
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const update = (zoom: number) =>
      el.style.setProperty('--note-screen-px', `${1 / zoom}px`);
    update(flow.getState().transform[2]);
    return flow.subscribe((state, previous) => {
      if (state.transform[2] !== previous.transform[2])
        update(state.transform[2]);
    });
  }, [flow]);
  const [size, setSize] = useState({ width: 0, height: 0 });
  // A tall auto Note can be much larger than the canvas viewport.
  const clip = useStore(
    (s) => {
      const y = s.nodeLookup.get(id)?.internals.positionAbsolute.y ?? 0;
      const top = -s.transform[1] / s.transform[2] - y;
      if (!scrolling && !scrollTop && size.height <= s.height / s.transform[2])
        return null;
      return [
        Math.max(0, top),
        Math.min(size.height, top + s.height / s.transform[2]),
      ] as const;
    },
    (a, b) => a === b || (!!a && !!b && a[0] === b[0] && a[1] === b[1]),
  );
  const windowed = clip !== null;
  const prefix = useNotePrefix(root, viewport, windowed ? 0 : blocks.length);
  const zoom = useStore((s) => (clip ? s.transform[2] : 1));
  const body = Math.max(
    NODE_TYPOGRAPHY.noteBody.size,
    canvasReadability.body / zoom,
  );
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const read = () =>
      setSize((old) =>
        old.width === el.clientWidth && old.height === el.clientHeight
          ? old
          : { width: el.clientWidth, height: el.clientHeight },
      );
    const observer = new ResizeObserver(read);
    observer.observe(el);
    read();
    return () => observer.disconnect();
  }, [viewport]);
  const estimates = useMemo(
    () =>
      (windowed ? blocks : []).map((block, i) => {
        const lines =
          (block.position?.end.line ?? 1) -
          (block.position?.start.line ?? 1) +
          1;
        // Headings already have a trailing margin in the shared Note typography.
        const gap = blockGap(blocks, i) * body;
        const first = block.type === 'paragraph' && block.children[0];
        const picture =
          first && (first.type === 'link' ? first.children[0] : first);
        const src =
          picture &&
          (picture.type === 'image'
            ? picture.url
            : picture.type === 'imageReference'
              ? definitions.get(picture.identifier)
              : undefined);
        const hint = src && imageSize(src, canvasId, noteImageSizes);
        const innerWidth =
          size.width - 2 * NOTE_SURFACE_DESIGN_CONFIG.contentPaddingInline;
        const imageHeight = hint
          ? hint.height * Math.min(1, Math.max(0, innerWidth) / hint.width)
          : 0;
        return { gap, height: gap + Math.max(imageHeight, lines * body * 1.4) };
      }),
    [blocks, body, definitions, canvasId, noteImageSizes, size.width, windowed],
  );
  const [heights, setHeights] = useState<{
    layout: typeof estimates;
    values: Map<number, number>;
  }>();
  const offsets = useMemo(() => {
    const measured = heights?.layout === estimates ? heights.values : undefined;
    const sums = [0];
    estimates.forEach(({ height }, i) =>
      sums.push(sums[i] + (measured?.get(i) ?? height)),
    );
    return sums;
  }, [estimates, heights]);
  // Keep the same reading position when zoom or measured heights change the prefix.
  const previousLayout = useRef({ blocks, offsets });
  useLayoutEffect(() => {
    const previous = previousLayout.current;
    previousLayout.current = { blocks, offsets };
    const el = viewport.current;
    if (
      !el ||
      !scrollTop ||
      previous.offsets.length < 2 ||
      offsets.length < 2 ||
      blocks !== previous.blocks ||
      offsets === previous.offsets ||
      !blocks.length
    )
      return;
    const i = indexAt(previous.offsets, scrollTop);
    const fraction =
      (scrollTop - previous.offsets[i]) /
      (previous.offsets[i + 1] - previous.offsets[i]);
    el.scrollTop = offsets[i] + fraction * (offsets[i + 1] - offsets[i]);
  }, [blocks, offsets, scrollTop, viewport]);
  const buffer = body * 4;
  const [selection, setSelection] = useState<{
    first: number;
    last: number;
    rect: DOMRect;
  } | null>(null);
  const [commenting, setCommenting] = useState(false);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || !selectable || commenting) return;
    const sync = () => {
      const sel = document.getSelection();
      const range =
        sel?.rangeCount === 1 && !sel.isCollapsed ? sel.getRangeAt(0) : null;
      if (!range || !el.contains(range.commonAncestorContainer))
        return setSelection(null);
      const index = (n: Node) =>
        Number(
          (n instanceof Element ? n : n.parentElement)?.closest<HTMLElement>(
            '[data-note-block]',
          )?.dataset.noteBlock,
        );
      const first = index(range.startContainer),
        last = index(range.endContainer);
      if (!Number.isFinite(first + last)) return setSelection(null);
      setSelection({ first, last, rect: range.getBoundingClientRect() });
    };
    document.addEventListener('selectionchange', sync);
    document.addEventListener('scroll', sync, true);
    sync();
    return () => {
      document.removeEventListener('selectionchange', sync);
      document.removeEventListener('scroll', sync, true);
    };
  }, [selectable, commenting, zoom, markdown]);
  const [anchor, setAnchor] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = root.current;
    if (el) return registerPassageAnchor(el, setAnchor);
  }, []);
  const visibleStart = clip
    ? indexAt(offsets, scrollTop + clip[0] - buffer)
    : 0;
  const visibleEnd = clip
    ? Math.min(
        blocks.length,
        indexAt(offsets, scrollTop + clip[1] + buffer) + 1,
      )
    : prefix.count;
  // Annotate suppresses native selection. Keep the contiguous drag range alive.
  const start = anchor === null ? visibleStart : Math.min(visibleStart, anchor);
  const end =
    anchor === null
      ? visibleEnd
      : Math.min(blocks.length, Math.max(visibleEnd, anchor + 1));
  // Keep selected DOM nodes alive without mounting intervening pages.
  const indices = useMemo(() => {
    const items = new Set<number>();
    for (let i = start; i < end; i++) items.add(i);
    if (selectable && selection) {
      for (
        let i = selection.first;
        i <= selection.last && i < blocks.length;
        i++
      )
        items.add(i);
    }
    return [...items].sort((a, b) => a - b);
  }, [start, end, selection, selectable, blocks.length]);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || !estimates.length) {
      setHeights(undefined);
      return;
    }
    const observer = new ResizeObserver((entries) => {
      setHeights((previous) => {
        const old =
          previous?.layout === estimates ? previous.values : undefined;
        const values = new Map(old);
        let changed = false;
        for (const entry of entries) {
          const i = Number(entry.target.getAttribute('data-note-block'));
          const height = entry.borderBoxSize[0]?.blockSize;
          if (height > 0 && values.get(i) !== height) {
            values.set(i, height);
            changed = true;
          }
        }
        return changed ? { layout: estimates, values } : previous;
      });
    });
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  }, [indices, estimates]);
  const last = indices.at(-1) ?? -1;
  return (
    <>
      <div
        ref={root}
        data-note-reader=""
        className={`ProseMirror ${selectable ? 'nodrag select-text' : 'select-none'}`}
        style={{
          ...typography,
          fontSize: 'var(--node-body-size)',
          paddingTop: clip ? offsets[indices[0] ?? 0] : 0,
          paddingBottom: clip ? offsets[blocks.length] - offsets[last + 1] : 0,
        }}
      >
        {indices.map((i, k) => {
          const marginTop =
            clip && k ? offsets[i] - offsets[indices[k - 1] + 1] : 0;
          return (
            <div
              key={i}
              data-note-block={i}
              style={{ marginTop, paddingTop: `${blockGap(blocks, i)}em` }}
            >
              {renderPart(blocks[i], definitions, props)}
            </div>
          );
        })}
      </div>
      {prefix.pending && <div aria-hidden className="note-tail-loading" />}
      {selectable &&
        selection &&
        props.canvasId &&
        createPortal(
          <div
            className="nodrag bg-surface shadow-bottom fixed z-50 rounded-md"
            style={{
              left: selection.rect.left,
              top: Math.max(0, selection.rect.top - 36),
            }}
          >
            <Suspense fallback={null}>
              <Comment
                canvasId={props.canvasId}
                boundary={viewport.current}
                selectionRect={selection.rect}
                capture={() => {
                  const sel = document.getSelection();
                  const passage =
                    root.current &&
                    sel?.rangeCount &&
                    notePassage(root.current, sel.getRangeAt(0));
                  if (!passage || !props.canvasId) return null;
                  return {
                    quote: passage.text,
                    contextBefore: passage.contextBefore,
                    contextAfter: passage.contextAfter,
                    source: {
                      kind: 'note',
                      canvasId: props.canvasId,
                      nodeId: id,
                      snapshotRevision: nodeRevisionOf({ content: markdown }),
                    },
                  };
                }}
                onEditingChange={setCommenting}
                onDismiss={() => {
                  document.getSelection()?.removeAllRanges();
                  setSelection(null);
                }}
              />
            </Suspense>
          </div>,
          document.body,
        )}
    </>
  );
});
