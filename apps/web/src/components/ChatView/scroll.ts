// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

export interface ScrollWrite {
  at: number;
  reason: string;
  requested: number;
  effective: number;
  mode: string;
}

export interface LayoutChange {
  at: number;
  block: string;
  before: number;
  after: number;
  reason: 'resize' | 'commit';
}

export class ReadingController {
  mode: 'reading' | 'following' | 'navigating' = 'reading';
  writes: ScrollWrite[] = [];
  layoutChanges = 0;
  layouts: LayoutChange[] = [];
  private heights = new Map<Element, number>();
  private observer: ResizeObserver;
  private mutations: MutationObserver;
  private anchor: HTMLElement | null = null;
  private disposed = false;

  constructor(
    readonly viewport: HTMLElement,
    readonly content: HTMLElement,
  ) {
    this.observer = new ResizeObserver((entries) => {
      let above = 0;
      const anchorBlock = this.anchor?.closest('[data-cv-block]');
      for (const entry of entries) {
        const height =
          entry.borderBoxSize[0]?.blockSize ??
          entry.target.getBoundingClientRect().height;
        const previous = this.heights.get(entry.target);
        this.heights.set(entry.target, height);
        if (previous === undefined || Math.abs(height - previous) < 0.01)
          continue;
        this.recordLayout(entry.target, previous, height, 'resize');
        if (
          anchorBlock &&
          entry.target !== anchorBlock &&
          entry.target.compareDocumentPosition(anchorBlock) &
            Node.DOCUMENT_POSITION_FOLLOWING
        ) {
          above += height - previous;
        }
      }
      if (this.mode === 'following')
        this.write(viewport.scrollHeight, 'follow-layout');
      else if (above)
        this.write(viewport.scrollTop + above, 'resize-above-source');
      this.capture();
    });
    this.mutations = new MutationObserver((records) =>
      this.track(records, false),
    );
    this.mutations.observe(content, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    viewport.addEventListener('scroll', this.capture, { passive: true });
    viewport.addEventListener('wheel', this.takeControl, { passive: true });
    viewport.addEventListener('pointerdown', this.takeControl, {
      passive: true,
    });
    viewport.addEventListener('keydown', this.onKeyDown);
    this.refresh();
  }

  private recordLayout(
    element: Element,
    before: number,
    after: number,
    reason: LayoutChange['reason'],
  ) {
    if (Math.abs(after - before) < 0.01) return;
    this.layoutChanges++;
    this.layouts.push({
      at: performance.now(),
      block: element.getAttribute('data-cv-block') ?? 'unknown',
      before,
      after,
      reason,
    });
    if (this.layouts.length > 120) this.layouts.shift();
  }

  private onKeyDown = (event: KeyboardEvent) => {
    if (
      [
        'ArrowUp',
        'ArrowDown',
        'PageUp',
        'PageDown',
        'Home',
        'End',
        ' ',
      ].includes(event.key)
    )
      this.takeControl();
  };
  private takeControl = () => {
    this.mode = 'reading';
  };
  private capture = () => {
    if (this.disposed) return;
    const rect = this.viewport.getBoundingClientRect();
    this.anchor = null;
    for (let dy = 28; dy < Math.min(rect.height, 180); dy += 22) {
      const hit = document.elementFromPoint(rect.left + 60, rect.top + dy);
      const line = hit?.closest<HTMLElement>('[data-cv-line]');
      if (line && this.content.contains(line)) {
        this.anchor = line;
        break;
      }
    }
  };

  private track(records: MutationRecord[], committed: boolean) {
    const changed = new Set<Element>();
    const collect = (node: Node) => {
      if (!(node instanceof Element)) return;
      if (node.matches('[data-cv-block]')) changed.add(node);
      node
        .querySelectorAll('[data-cv-block]')
        .forEach((element) => changed.add(element));
    };
    for (const record of records) {
      const parent =
        record.target instanceof Element
          ? record.target
          : record.target.parentElement;
      const block = parent?.closest('[data-cv-block]');
      if (block) changed.add(block);
      record.addedNodes.forEach(collect);
      record.removedNodes.forEach(collect);
    }
    for (const element of changed) {
      if (!this.content.contains(element)) {
        this.observer.unobserve(element);
        this.heights.delete(element);
      } else {
        if (committed || !this.heights.has(element)) {
          const height = element.getBoundingClientRect().height;
          const previous = this.heights.get(element);
          if (previous !== undefined)
            this.recordLayout(element, previous, height, 'commit');
          this.heights.set(element, height);
        }
        this.observer.observe(element);
      }
    }
  }

  private refresh() {
    for (const element of this.content.querySelectorAll('[data-cv-block]')) {
      const height = element.getBoundingClientRect().height;
      const previous = this.heights.get(element);
      if (previous !== undefined)
        this.recordLayout(element, previous, height, 'commit');
      this.heights.set(element, height);
      this.observer.observe(element);
    }
    this.capture();
  }

  transaction(update: () => void, reflow = false) {
    const finish = this.beforeChange(reflow);
    update();
    finish();
  }

  beforeChange(reflow = false) {
    this.capture();
    const anchor = this.anchor;
    const top = anchor?.getBoundingClientRect().top;
    const scrollTop = this.viewport.scrollTop;
    return () => {
      if (this.disposed) return;
      if (this.mode === 'following')
        this.write(this.viewport.scrollHeight, 'follow-commit');
      else if (anchor?.isConnected && top !== undefined) {
        // Remove actual user travel from the residual; never restore a stale scrollTop.
        const displacement =
          anchor.getBoundingClientRect().top -
          top +
          this.viewport.scrollTop -
          scrollTop;
        if (Math.abs(displacement) > 0.1)
          this.write(
            this.viewport.scrollTop + displacement,
            'commit-source-residual',
          );
      }
      this.track(this.mutations.takeRecords(), true);
      if (reflow) this.refresh();
      else this.capture();
    };
  }

  get anchorId() {
    return this.anchor?.dataset.cvLine;
  }

  bookmark() {
    this.capture();
    if (!this.anchor) return null;
    return {
      line: this.anchor.dataset.cvLine,
      offset:
        this.anchor.getBoundingClientRect().top -
        this.viewport.getBoundingClientRect().top,
    };
  }

  restore(bookmark: ReturnType<ReadingController['bookmark']>) {
    if (!bookmark?.line) return this.latest();
    const line = this.content.querySelector<HTMLElement>(
      `[data-cv-line="${CSS.escape(bookmark.line)}"]`,
    );
    if (!line) return this.latest();
    this.mode = 'reading';
    this.write(
      this.viewport.scrollTop +
        line.getBoundingClientRect().top -
        this.viewport.getBoundingClientRect().top -
        bookmark.offset,
      'restore-source',
    );
    this.capture();
  }

  private write(value: number, reason: string) {
    const before = this.viewport.scrollTop;
    this.viewport.scrollTop = value;
    this.writes.push({
      at: performance.now(),
      reason,
      requested: value - before,
      effective: this.viewport.scrollTop - before,
      mode: this.mode,
    });
    if (this.writes.length > 120) this.writes.shift();
  }

  latest(follow = false) {
    this.mode = follow ? 'following' : 'navigating';
    this.write(
      this.viewport.scrollHeight,
      follow ? 'explicit-follow' : 'explicit-latest',
    );
    if (!follow) this.mode = 'reading';
    this.capture();
  }

  dispose() {
    this.disposed = true;
    this.observer.disconnect();
    this.mutations.disconnect();
    this.viewport.removeEventListener('scroll', this.capture);
    this.viewport.removeEventListener('wheel', this.takeControl);
    this.viewport.removeEventListener('pointerdown', this.takeControl);
    this.viewport.removeEventListener('keydown', this.onKeyDown);
  }
}
