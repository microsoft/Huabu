// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createRoot } from 'react-dom/client';

import { Button } from '@/components/Common/Button';
import { toast } from '@/components/Common/Toast';
import { i18n } from '@/i18n';
import { copyToClipboard } from '@/utils/io/clipboard';

import { readMermaidPalette, renderMermaid } from './mermaidRenderer';

import type { NodeView, NodeViewConstructor } from '@milkdown/prose/view';

export type MermaidPresentationMode = 'interactive' | 'render-only';

export function createMermaidCodeBlocks(
  initiallyEnabled: boolean,
  mode: MermaidPresentationMode = 'interactive',
) {
  let enabled = initiallyEnabled;
  const refreshers = new Set<() => void>();
  const themeObserver = new MutationObserver(() => {
    for (const refresh of refreshers) refresh();
  });

  return {
    setEnabled(value: boolean) {
      if (enabled === value) return;
      enabled = value;
      for (const refresh of refreshers) refresh();
    },
    destroy() {
      themeObserver.disconnect();
    },
    wrap(
      original: NodeViewConstructor,
      ...args: Parameters<NodeViewConstructor>
    ): NodeView {
      let [node] = args;
      const source = original(...args);
      const dom = document.createElement('div');
      dom.className = 'milkdown-code-block huabu-mermaid-block';
      const controls = document.createElement('div');
      controls.className = 'huabu-mermaid-controls';
      controls.contentEditable = 'false';
      controls.dataset.mermaidControls = '';
      controls.dataset.searchExclude = '';
      const controlsRoot = createRoot(controls);
      const sourceHost = document.createElement('div');
      sourceHost.className = 'huabu-mermaid-source';
      sourceHost.append(source.dom);
      const diagram = document.createElement('div');
      diagram.className = 'huabu-mermaid-diagram';
      diagram.contentEditable = 'false';
      const status = document.createElement('div');
      status.className = 'huabu-mermaid-status';
      status.contentEditable = 'false';
      status.dataset.searchExclude = '';
      status.setAttribute('role', 'status');
      dom.append(controls, sourceHost, diagram, status);
      let sourceMode = false;
      let generation = 0;
      let destroyed = false;
      let renderedKey = '';

      const drawControls = () => {
        controlsRoot.render(
          <>
            <span className="text-fg-muted text-xs">Mermaid</span>
            <Button
              variant="ghost"
              size="sm"
              disabled={!enabled}
              aria-pressed={sourceMode}
              onClick={() => {
                sourceMode = !sourceMode;
                renderedKey = '';
                refresh();
              }}
            >
              {i18n.t(
                sourceMode ? 'editor.mermaidPreview' : 'editor.mermaidSource',
              )}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                void copyToClipboard(node.textContent).catch((error: unknown) =>
                  toast(
                    error instanceof Error ? error.message : String(error),
                    { tone: 'danger' },
                  ),
                );
              }}
            >
              {i18n.t('menu.copy')}
            </Button>
          </>,
        );
      };

      const refresh = () => {
        if (destroyed) return;
        const palette = readMermaidPalette(dom);
        const key = JSON.stringify([node.textContent, palette]);
        drawControls();
        if (!enabled || sourceMode) {
          generation++;
          renderedKey = '';
          delete dom.dataset.mermaidPending;
          sourceHost.hidden = false;
          diagram.hidden = true;
          status.textContent = '';
          return;
        }
        if (key === renderedKey) return;
        renderedKey = key;
        const current = ++generation;
        const fail = (error: unknown) => {
          if (destroyed || current !== generation) return;
          sourceMode = true;
          sourceHost.hidden = false;
          diagram.hidden = true;
          status.textContent = i18n.t('editor.mermaidError');
          status.title = error instanceof Error ? error.message : String(error);
          drawControls();
        };
        dom.dataset.mermaidPending = 'true';
        sourceHost.hidden = false;
        diagram.hidden = true;
        status.textContent = i18n.t('status.loadingProgress');
        void renderMermaid(node.textContent, palette)
          .then(({ src, width, height }) => {
            if (destroyed || current !== generation) return;
            const image = document.createElement('img');
            image.alt = i18n.t('editor.mermaidDiagram');
            image.width = width;
            image.height = height;
            image.draggable = false;
            image.onerror = () =>
              fail(new Error('Cannot display Mermaid image'));
            image.src = src;
            diagram.replaceChildren(image);
            diagram.hidden = false;
            sourceHost.hidden = true;
            status.textContent = '';
          })
          .catch(fail)
          .finally(() => {
            if (!destroyed && current === generation) {
              delete dom.dataset.mermaidPending;
            }
          });
      };

      sourceHost.addEventListener('focusin', () => {
        if (sourceMode) return;
        sourceMode = true;
        refresh();
      });
      if (refreshers.size === 0) {
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class'],
        });
      }
      refreshers.add(refresh);
      if (enabled) dom.dataset.mermaidPending = 'true';
      // The factory constructs NodeViews before their DOM is connected.
      queueMicrotask(refresh);

      return {
        dom,
        update(next, decorations, innerDecorations) {
          if (
            next.type !== node.type ||
            String(next.attrs.language).toLowerCase() !== 'mermaid'
          )
            return false;
          if (
            source.update &&
            !source.update(next, decorations, innerDecorations)
          )
            return false;
          const changed = next.textContent !== node.textContent;
          node = next;
          if (changed) {
            if (mode === 'render-only') sourceMode = false;
            renderedKey = '';
            generation++;
            diagram.replaceChildren();
            refresh();
          }
          return true;
        },
        setSelection(anchor, head, root) {
          sourceMode = true;
          refresh();
          source.setSelection?.(anchor, head, root);
        },
        selectNode() {
          dom.classList.add('ProseMirror-selectednode');
          if (sourceMode) source.selectNode?.();
        },
        deselectNode() {
          dom.classList.remove('ProseMirror-selectednode');
          source.deselectNode?.();
        },
        stopEvent: () => true,
        ignoreMutation: () => true,
        destroy() {
          destroyed = true;
          generation++;
          refreshers.delete(refresh);
          if (refreshers.size === 0) themeObserver.disconnect();
          source.destroy?.();
          // A Milkdown host may itself be unmounting in a React commit.
          queueMicrotask(() => controlsRoot.unmount());
        },
      };
    },
  };
}

export type MermaidCodeBlocks = ReturnType<typeof createMermaidCodeBlocks>;
