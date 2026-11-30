// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { isFileReference } from '@huabu/shared';

import { readDeviceFile } from '@/api/device-files';
import {
  getCachedDeviceTextFile,
  getDeviceFileCacheEpoch,
  invalidateCachedDeviceFile,
  setCachedDeviceTextFile,
} from '@/api/deviceFileCache';
import { Button } from '@/components/Common/Button';
import { usePreviewScrollMemory } from '@/hooks/usePreviewScrollMemory';
import useCanvasStore, { selectCanWriteCanvas } from '@/store/canvasStore';
import { usePreviewSearchStore } from '@/store/previewSearchStore';
import {
  closePreviewFile,
  openFileReference,
} from '@/store/previewWorkspace/actions';
import { deviceFileName, isPdfDevicePath } from '@/utils/deviceFile';
import {
  downloadDeviceFile,
  formatDeviceDownloadError,
} from '@/utils/io/deviceFileDownload';

import { splitMarkdownFrontmatter } from './markdownFrontmatter';

import type { PreviewComponentProps } from '../previews';
import type { EditorView } from '@codemirror/view';
import type { FileReadResult } from '@huabu/shared';

const SourceViewer = lazy(
  () => import('@/components/CodeMirror/RawMarkdownEditor'),
);
const CommentActions = lazy(async () => ({
  default: (await import('./FileCommentActions')).FileCommentActions,
}));
const MarkdownViewer = lazy(async () => ({
  default: (await import('@/components/Milkdown/MilkdownPreview'))
    .MilkdownPreview,
}));
const DevicePdfViewer = lazy(() => import('./DevicePdfPreview'));
const MAX_PREVIEW_BYTES = 262_144;

export function FileReferencePreview({
  id,
  searchNodeId = id,
  data,
  scrollViewKey,
}: PreviewComponentProps) {
  const { t } = useTranslation();
  const reference = isFileReference(data.fileReference)
    ? data.fileReference
    : null;
  const agentletId = reference?.agentletId;
  const path = reference?.path;
  const isPdf = path ? isPdfDevicePath(path) : false;
  const fileIdentity = `${agentletId ?? ''}\0${path ?? ''}`;
  const [refreshState, setRefreshState] = useState<{
    identity: string;
    count: number;
  }>({ identity: fileIdentity, count: 0 });
  const refresh =
    refreshState.identity === fileIdentity ? refreshState.count : 0;
  const [loaded, setLoaded] = useState<{
    identity: string;
    refresh: number;
    result: FileReadResult;
    loadedBytes: number;
  } | null>(() => {
    if (!agentletId || !path || isPdf) return null;
    const cached = getCachedDeviceTextFile(agentletId, path);
    return cached
      ? {
          identity: fileIdentity,
          refresh: 0,
          result: cached.result,
          loadedBytes: cached.loadedBytes,
        }
      : null;
  });
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const activeLoaded = loaded?.identity === fileIdentity ? loaded : null;
  const result = activeLoaded?.result ?? null;
  const currentLoadedBytes = activeLoaded?.loadedBytes ?? 0;
  const [errorState, setErrorState] = useState<{
    identity: string;
    message: string;
  } | null>(null);
  const error =
    errorState?.identity === fileIdentity ? errorState.message : null;
  const setError = (message: string | null) =>
    setErrorState(message ? { identity: fileIdentity, message } : null);
  const [pending, setPending] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const downloadController = useRef<AbortController | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  usePreviewScrollMemory(scrollContainerRef, isPdf ? undefined : scrollViewKey);
  const canvasId = useCanvasStore((state) => state.canvasId);
  const canWrite = useCanvasStore(selectCanWriteCanvas);
  const [view, setView] = useState<EditorView | null>(null);
  const [modeState, setModeState] = useState<{
    identity: string;
    mode: 'reading' | 'source';
  }>(() => ({
    identity: fileIdentity,
    mode: activeLoaded?.result.nextCursor ? 'source' : 'reading',
  }));
  const mode = modeState.identity === fileIdentity ? modeState.mode : 'reading';
  const setMode = (nextMode: 'reading' | 'source') =>
    setModeState({ identity: fileIdentity, mode: nextMode });
  const [renderErrorState, setRenderErrorState] = useState<{
    identity: string;
    message: string;
  } | null>(null);
  const renderError =
    renderErrorState?.identity === fileIdentity
      ? renderErrorState.message
      : null;
  const setRenderError = (message: string | null) =>
    setRenderErrorState(message ? { identity: fileIdentity, message } : null);
  const frontmatterRegionId = useId();
  const [collapsedFileIdentity, setCollapsedFileIdentity] = useState<
    string | null
  >(null);
  const frontmatterExpanded = collapsedFileIdentity !== fileIdentity;
  const isMarkdown = /\.(?:md|markdown|mdown|mkd)$/i.test(path ?? '');
  const canReadMarkdown =
    isMarkdown && !!result && !result.nextCursor && !pending && !error;
  const reading = canReadMarkdown && mode === 'reading' && !renderError;
  const sourceText = result?.text;
  const parsedMarkdown = useMemo(
    () =>
      canReadMarkdown && sourceText !== undefined
        ? splitMarkdownFrontmatter(sourceText)
        : null,
    [canReadMarkdown, sourceText],
  );
  const frontmatter = parsedMarkdown?.frontmatter ?? null;
  const markdownBody = parsedMarkdown
    ? parsedMarkdown.body
    : (sourceText ?? '');
  const hasMarkdownBody =
    frontmatter === null || markdownBody.trim().length > 0;
  useEffect(() => {
    downloadController.current?.abort();
    downloadController.current = null;
    setDownloading(false);
    return () => {
      downloadController.current?.abort();
      downloadController.current = null;
    };
  }, [agentletId, path]);
  useEffect(() => {
    const current = ++generation.current;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const cleanup = () => {
      generation.current = current + 1;
      abort.abort();
      if (controller.current === abort) controller.current = null;
    };
    if (!agentletId || !path || isPdf) {
      setPending(false);
      return cleanup;
    }
    const currentLoaded = loadedRef.current;
    if (
      currentLoaded?.identity === fileIdentity &&
      currentLoaded.refresh === refresh
    ) {
      if (!getCachedDeviceTextFile(agentletId, path)) {
        setCachedDeviceTextFile(agentletId, path, {
          result: currentLoaded.result,
          loadedBytes: currentLoaded.loadedBytes,
        });
      }
      setPending(false);
      return cleanup;
    }
    if (refresh === 0) {
      const cached = getCachedDeviceTextFile(agentletId, path);
      if (cached) {
        setErrorState(null);
        setRenderErrorState(null);
        setPending(false);
        if (cached.result.nextCursor) {
          setModeState({ identity: fileIdentity, mode: 'source' });
        }
        setLoaded({
          identity: fileIdentity,
          refresh: 0,
          result: cached.result,
          loadedBytes: cached.loadedBytes,
        });
        return cleanup;
      }
    }
    const cacheEpoch = getDeviceFileCacheEpoch();
    setLoaded(null);
    setErrorState(null);
    setRenderErrorState(null);
    setPending(true);
    void readDeviceFile(agentletId, { path }, abort.signal)
      .then((value) => {
        if (current !== generation.current || abort.signal.aborted) return;
        setCachedDeviceTextFile(
          agentletId,
          path,
          { result: value, loadedBytes: value.byteLength },
          cacheEpoch,
        );
        if (value.nextCursor) {
          setModeState({ identity: fileIdentity, mode: 'source' });
        }
        setLoaded({
          identity: fileIdentity,
          refresh,
          result: value,
          loadedBytes: value.byteLength,
        });
      })
      .catch((failure: unknown) => {
        if (current === generation.current && !abort.signal.aborted) {
          setErrorState({
            identity: fileIdentity,
            message:
              failure instanceof Error ? failure.message : t('files.failed'),
          });
        }
      })
      .finally(() => {
        if (current === generation.current) setPending(false);
      });
    return cleanup;
  }, [agentletId, fileIdentity, isPdf, path, refresh, t]);

  const more = async () => {
    if (
      !result?.nextCursor ||
      !agentletId ||
      !path ||
      pending ||
      MAX_PREVIEW_BYTES - currentLoadedBytes < 4
    )
      return;
    const current = generation.current;
    const signal = controller.current?.signal;
    const cacheEpoch = getDeviceFileCacheEpoch();
    setPending(true);
    setError(null);
    try {
      const next = await readDeviceFile(
        agentletId,
        {
          path,
          cursor: result.nextCursor,
          limitBytes: Math.min(65_536, MAX_PREVIEW_BYTES - currentLoadedBytes),
        },
        signal,
      );
      if (current !== generation.current || signal?.aborted) return;
      if (next.contentVersion !== result.contentVersion)
        throw new Error(t('files.changed'));
      const nextLoadedBytes = currentLoadedBytes + next.byteLength;
      const mergedResult = { ...next, text: result.text + next.text };
      setCachedDeviceTextFile(
        agentletId,
        path,
        { result: mergedResult, loadedBytes: nextLoadedBytes },
        cacheEpoch,
      );
      setLoaded({
        identity: fileIdentity,
        refresh,
        result: mergedResult,
        loadedBytes: nextLoadedBytes,
      });
    } catch (failure) {
      if (current === generation.current && !signal?.aborted) {
        invalidateCachedDeviceFile(agentletId, path);
        setError(
          failure instanceof Error ? failure.message : t('files.failed'),
        );
      }
    } finally {
      if (current === generation.current) setPending(false);
    }
  };
  const isSearchUnavailable =
    !reference || (!isPdf && Boolean(error && !result));
  useEffect(() => {
    if (
      isSearchUnavailable &&
      searchNodeId &&
      usePreviewSearchStore.getState().nodeId === searchNodeId
    ) {
      usePreviewSearchStore.getState().close();
    }
  }, [isSearchUnavailable, searchNodeId]);

  if (!reference)
    return (
      <div role="alert" data-search-unavailable="" className="text-danger p-4">
        {t('files.invalidReference')}
      </div>
    );
  if (isPdf) {
    return (
      <Suspense
        fallback={
          <div data-search-exclude className="p-3">
            {t('files.loading')}
          </div>
        }
      >
        <DevicePdfViewer
          id={id}
          searchNodeId={searchNodeId}
          reference={reference}
          scrollViewKey={scrollViewKey}
        />
      </Suspense>
    );
  }
  return (
    <div
      ref={surfaceRef}
      data-search-unavailable={isSearchUnavailable ? '' : undefined}
      className="flex h-full min-h-0 flex-col"
    >
      {canvasId && agentletId ? (
        <div className="contents" data-search-exclude>
          <Suspense fallback={null}>
            <CommentActions
              key={`${canvasId}\0${id ?? ''}\0${agentletId}\0${path}`}
              view={view}
              surfaceRef={surfaceRef}
              canvasId={canvasId}
              nodeId={id}
              agentletId={agentletId}
              file={result}
              disabled={pending || !!error || reading}
            />
          </Suspense>
        </div>
      ) : null}
      <div
        data-search-exclude
        className="border-edge-default flex shrink-0 flex-wrap items-center gap-2 border-b p-2 text-xs"
      >
        <span className="text-fg-muted min-w-0 flex-1 break-all">
          {reference.deviceName ?? agentletId} · {path}
        </span>
        {id || !canWrite || !canvasId ? null : (
          // Opened straight from the file browser: nothing is in the Space yet.
          // Adding a reference hands this Preview over to the new node.
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              try {
                openFileReference(
                  canvasId,
                  reference,
                  deviceFileName(reference.path),
                );
                closePreviewFile(reference);
              } catch (failure) {
                setError(
                  failure instanceof Error
                    ? failure.message
                    : t('files.creationFailed'),
                );
              }
            }}
          >
            {t('files.addToSpace')}
          </Button>
        )}
        {isMarkdown ? (
          <div
            className="flex items-center gap-1"
            role="group"
            aria-label={t('files.viewMode')}
          >
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={reading}
              disabled={!canReadMarkdown || !!renderError}
              onClick={() => setMode('reading')}
            >
              {t('files.reading')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={!reading}
              onClick={() => setMode('source')}
            >
              {t('files.source')}
            </Button>
          </div>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          disabled={downloading}
          onClick={() => {
            if (!agentletId || !path || downloading) return;
            downloadController.current?.abort();
            const abort = new AbortController();
            downloadController.current = abort;
            setDownloading(true);
            setError(null);
            void downloadDeviceFile(agentletId, path, { signal: abort.signal })
              .catch((failure: unknown) => {
                if (!abort.signal.aborted) {
                  setError(formatDeviceDownloadError(failure, t));
                }
              })
              .finally(() => {
                if (downloadController.current === abort) {
                  downloadController.current = null;
                  setDownloading(false);
                }
              });
          }}
        >
          {downloading ? t('files.downloading') : t('files.download')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => {
            if (agentletId && path)
              invalidateCachedDeviceFile(agentletId, path);
            setRefreshState((previous) => ({
              identity: fileIdentity,
              count:
                (previous.identity === fileIdentity ? previous.count : 0) + 1,
            }));
          }}
        >
          {t('files.refresh')}
        </Button>
      </div>
      {isMarkdown ? (
        <p data-search-exclude className="text-fg-muted px-3 py-2 text-xs">
          {result?.nextCursor
            ? t('files.partialMarkdown')
            : t('files.singleFileMarkdown')}
        </p>
      ) : null}
      {renderError ? (
        <div
          role="alert"
          data-search-exclude
          className="text-danger p-3 text-xs"
        >
          {t('files.renderFailed')} {renderError}
        </div>
      ) : null}
      {error ? (
        <div
          role="alert"
          data-search-exclude
          className="text-danger p-3 text-xs"
        >
          {error}
        </div>
      ) : null}
      {pending ? (
        <div
          role="status"
          data-search-exclude
          className="text-fg-muted p-2 text-xs"
        >
          {t('files.loading')}
        </div>
      ) : null}
      <div
        ref={scrollContainerRef}
        className={
          reading
            ? 'min-h-0 flex-1 overflow-auto p-4'
            : 'min-h-0 flex-1 overflow-auto'
        }
      >
        {result ? (
          <Suspense
            fallback={
              <div data-search-exclude className="p-3">
                {t('files.loading')}
              </div>
            }
          >
            {reading ? (
              <>
                {frontmatter !== null ? (
                  <section
                    aria-label={t('files.frontmatter')}
                    className={
                      hasMarkdownBody
                        ? 'border-edge-default bg-bg-default mb-4 overflow-hidden rounded-md border'
                        : 'border-edge-default bg-bg-default overflow-hidden rounded-md border'
                    }
                  >
                    <Button
                      size="sm"
                      variant="ghost"
                      data-search-exclude
                      aria-expanded={frontmatterExpanded}
                      aria-controls={
                        frontmatterExpanded ? frontmatterRegionId : undefined
                      }
                      onClick={() =>
                        setCollapsedFileIdentity((current) =>
                          current === fileIdentity ? null : fileIdentity,
                        )
                      }
                      className="text-fg-muted enabled:hover:text-fg-default w-full justify-start rounded-none px-3 py-1.5 text-left text-xs font-medium"
                    >
                      {frontmatterExpanded ? (
                        <ChevronDown aria-hidden="true" />
                      ) : (
                        <ChevronRight aria-hidden="true" />
                      )}
                      <span>{t('files.frontmatter')}</span>
                    </Button>
                    {frontmatterExpanded ? (
                      <div
                        id={frontmatterRegionId}
                        className="border-edge-default border-t px-3 py-2"
                      >
                        {frontmatter.trim().length > 0 ? (
                          <pre className="text-fg-default overflow-x-auto font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
                            <code>{frontmatter}</code>
                          </pre>
                        ) : (
                          <p
                            data-search-exclude
                            className="text-fg-subtle text-xs italic"
                          >
                            {t('files.emptyFrontmatter')}
                          </p>
                        )}
                      </div>
                    ) : null}
                  </section>
                ) : null}
                {hasMarkdownBody ? (
                  <MarkdownViewer
                    key={`${agentletId}:${path}:${refresh}`}
                    markdown={markdownBody}
                    singleFile
                    ariaLabel={t('files.readOnlyMarkdown')}
                    onLoadError={(failure) => setRenderError(failure.message)}
                  />
                ) : null}
              </>
            ) : (
              <SourceViewer
                key={`${agentletId}:${path}`}
                value={result.text}
                readOnly
                plainText
                languageFilename={path}
                onReady={setView}
                searchNodeId={searchNodeId}
                ariaLabel={t('files.readOnlyText')}
                className="min-h-full"
              />
            )}
          </Suspense>
        ) : null}
      </div>
      {result?.nextCursor ? (
        <div
          data-search-exclude
          className="border-edge-default shrink-0 border-t p-2"
        >
          {MAX_PREVIEW_BYTES - currentLoadedBytes >= 4 ? (
            <Button
              size="sm"
              variant="outline"
              disabled={pending || !!error}
              onClick={() => void more()}
            >
              {t('files.readMore')}
            </Button>
          ) : (
            <span className="text-fg-muted text-xs">
              {t('files.previewLimit')}
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
}
