// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useRef, useState } from 'react';

import { Button } from '../components/Common/Button';
import { cn } from '../components/Common/cn';

import type {
  DesktopEulaApi,
  DesktopEulaDocument,
} from '@huabu/shared/desktop-eula';

export function EulaWindow({
  document,
  api,
}: {
  document: DesktopEulaDocument;
  api: DesktopEulaApi;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [activeSection, setActiveSection] = useState(0);
  const headings = useRef(new Map<number, HTMLHeadingElement>());
  const navigation = useRef<HTMLElement>(null);
  const paragraphs = document.text.trim().split(/\r?\n\s*\r?\n/);
  const sections = paragraphs.flatMap((paragraph, index) =>
    /^\d+\.\s+\S/.test(paragraph) ? [{ index, title: paragraph }] : [],
  );

  useEffect(() => {
    navigation.current
      ?.querySelector('[aria-current="location"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeSection]);

  const respond = async (decision: 'agree' | 'decline' | 'close') => {
    setBusy(true);
    setError('');
    try {
      await api.respond(decision);
    } catch (error) {
      console.error('[eula] Could not submit decision:', error);
      setError(error instanceof Error ? error.message : String(error));
      setBusy(false);
    }
  };
  return (
    <div className="bg-surface text-fg-default flex h-dvh flex-col">
      <header
        aria-hidden="true"
        className="bg-surface flex shrink-0 overflow-hidden [-webkit-app-region:drag]"
        style={{ height: 'env(titlebar-area-height, 0px)' }}
      >
        <div className="bg-sidebar border-edge-default w-44 shrink-0 border-r md:w-56" />
      </header>
      <main
        role="dialog"
        aria-modal="true"
        aria-labelledby="eula-section-0"
        aria-describedby="eula-description"
        className="bg-surface flex min-h-0 flex-1 overflow-hidden"
      >
        <aside className="bg-sidebar border-edge-default flex w-44 shrink-0 flex-col border-r py-8 md:w-56 md:py-10">
          <nav
            ref={navigation}
            aria-label="Agreement sections"
            className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain px-3"
          >
            {sections.map(({ index, title }) => (
              <Button
                key={index}
                variant="ghost"
                size="sm"
                aria-controls={`eula-section-${index}`}
                aria-current={activeSection === index ? 'location' : undefined}
                className={cn(
                  'focus-visible:outline-info w-full justify-start px-3 py-1.5 text-left text-xs leading-5 focus-visible:outline-2 focus-visible:outline-offset-2',
                  activeSection === index
                    ? 'bg-sidebar-selected text-fg-default enabled:hover:bg-sidebar-selected font-medium'
                    : 'text-fg-subtle enabled:hover:text-fg-muted font-normal',
                )}
                onClick={() => {
                  const heading = headings.current.get(index);
                  heading?.scrollIntoView({ block: 'start' });
                  heading?.focus({ preventScroll: true });
                  setActiveSection(index);
                }}
              >
                {title}
              </Button>
            ))}
          </nav>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col pt-8 md:pt-10">
          {/* eslint-disable jsx-a11y/no-noninteractive-tabindex -- The complete agreement must support keyboard scrolling. */}
          <section
            tabIndex={0}
            aria-label="Full license agreement"
            className="focus-visible:ring-info min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-2 outline-none focus-visible:ring-2 focus-visible:ring-inset md:px-10"
            onScroll={(event) => {
              const viewport = event.currentTarget;
              const top = viewport.getBoundingClientRect().top + 48;
              let current = 0;
              for (const [index, heading] of headings.current) {
                if (heading.getBoundingClientRect().top <= top) current = index;
              }
              if (
                viewport.scrollTop > 0 &&
                Math.ceil(viewport.scrollTop + viewport.clientHeight) >=
                  viewport.scrollHeight
              ) {
                current = sections[sections.length - 1].index;
              }
              setActiveSection(current);
            }}
          >
            <article className="text-fg-muted text-[13px] leading-5 break-words">
              {paragraphs.map((paragraph, index) => {
                const headingRef = (element: HTMLHeadingElement | null) => {
                  if (element) headings.current.set(index, element);
                  else headings.current.delete(index);
                };
                if (index === 0) {
                  return (
                    <h1
                      key={index}
                      ref={headingRef}
                      id={`eula-section-${index}`}
                      aria-label="Huabu End-User License Agreement"
                      tabIndex={-1}
                      className="text-fg-default focus-visible:outline-info text-[22px] leading-8 font-semibold tracking-tight outline-none focus-visible:outline-2 focus-visible:outline-offset-2"
                    >
                      {paragraph}
                    </h1>
                  );
                }
                if (index === 1 && paragraph.startsWith('Last Updated:')) {
                  return (
                    <p key={index} className="text-fg-subtle mt-2 mb-8 text-xs">
                      {paragraph}
                    </p>
                  );
                }
                if (/^\d+\.\s+\S/.test(paragraph)) {
                  return (
                    <h2
                      key={index}
                      ref={headingRef}
                      id={`eula-section-${index}`}
                      tabIndex={-1}
                      className="text-fg-default focus-visible:outline-info mt-8 mb-3 text-base leading-8 font-semibold outline-none focus-visible:outline-2 focus-visible:outline-offset-2"
                    >
                      {paragraph}
                    </h2>
                  );
                }
                return (
                  <p key={index} className="mb-3 whitespace-pre-wrap">
                    {paragraph}
                  </p>
                );
              })}
            </article>
          </section>
          {/* eslint-enable jsx-a11y/no-noninteractive-tabindex */}
          <footer className="shrink-0 px-6 pt-5 pb-7 md:px-10 md:pb-8">
            {error ? (
              <p role="alert" className="text-danger-fg mb-3 text-sm">
                {error}
              </p>
            ) : null}
            <p id="eula-description" className="sr-only">
              {document.requiresAcceptance
                ? 'By selecting Agree, you accept this agreement. If you decline, Huabu will close.'
                : 'Viewing this agreement does not change your saved acceptance.'}
            </p>
            <div
              className={cn(
                'flex flex-wrap gap-3',
                document.requiresAcceptance ? 'justify-center' : 'justify-end',
              )}
            >
              {document.requiresAcceptance ? (
                <>
                  <Button
                    className="focus-visible:outline-info min-w-32 focus-visible:outline-2 focus-visible:outline-offset-2"
                    disabled={busy}
                    onClick={() => void respond('agree')}
                  >
                    Agree
                  </Button>
                  <Button
                    variant="outline"
                    className="focus-visible:outline-info min-w-32 focus-visible:outline-2 focus-visible:outline-offset-2"
                    disabled={busy}
                    onClick={() => void respond('decline')}
                  >
                    Decline
                  </Button>
                </>
              ) : (
                <Button
                  className="focus-visible:outline-info min-w-32 focus-visible:outline-2 focus-visible:outline-offset-2"
                  disabled={busy}
                  onClick={() => void respond('close')}
                >
                  Close
                </Button>
              )}
            </div>
          </footer>
        </div>
      </main>
    </div>
  );
}
