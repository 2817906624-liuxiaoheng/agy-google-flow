import * as React from "react";
import { useI18n } from "../../lib/i18n";
import { collectMediaItems } from "../../lib/studio-utils";
import type {
  BatchActionKind,
  FilterView,
  Job,
  MediaPreviewEntry,
  SelectedMediaItem,
} from "../../lib/studio-types";
import { GalleryMediaCard, GalleryStatusCard } from "./GalleryCard";
import { JobCard } from "./JobCard";
import { NarrowFilterBar } from "./NarrowFilterBar";

export interface MainStageProps {
  jobs: Job[];
  focusJobId?: string | null;
  activeFilter: FilterView;
  counts: { all: number; image: number; video: number; queue: number };
  previewCache: Record<string, MediaPreviewEntry>;
  multiSelectMode: boolean;
  hideFailedJobs?: boolean;
  hideWorkflowSteps?: boolean;
  failedOrCancelledCount?: number;
  busyClearFailed?: boolean;
  selectedMediaMap: Map<string, SelectedMediaItem>;
  busyBatchAction: BatchActionKind;
  deletingMediaMap: Record<string, "local" | "remote">;
  retryingJobIds: Record<string, boolean>;
  onSelectFilter: (filter: FilterView) => void;
  onToggleHideFailed?: () => void;
  onToggleHideWorkflowSteps?: () => void;
  onClearFailedJobs?: () => void;
  onToggleMultiselect: () => void;
  onSelectAllMedia: () => void;
  onClearSelectedMedia: () => void;
  onBatchDownload: () => void;
  onBatchDelete: () => void;
  onToggleSelectMedia: (path: string, jobId: string) => void;
  onOpenLightbox: (path: string, jobId: string) => void;
  onPreviewVideo: (path: string) => void;
  onOpenInSidePane: (path: string) => void;
  onDownloadMedia: (path: string) => void;
  onViewPrompt: (jobId: string) => void;
  onCancelJob: (jobId: string) => void;
  onRetryJob: (jobId: string) => void;
  onReuseJob: (jobId: string) => void;
  onSetRef: (path: string) => void;
  onDeleteJob: (jobId: string) => void;
  onDeleteMedia: (path: string, jobId: string) => void;
  onEnsurePreview?: (path: string, isVideo?: boolean) => void;
  onVisiblePathsChange?: (visiblePaths: Set<string>) => void;
  onPreviewImageError?: (path: string) => void;
}

export const MainStage: React.FC<MainStageProps> = ({
  jobs,
  focusJobId,
  activeFilter,
  counts,
  previewCache,
  multiSelectMode,
  hideFailedJobs = false,
  hideWorkflowSteps = false,
  failedOrCancelledCount = 0,
  busyClearFailed = false,
  selectedMediaMap,
  busyBatchAction,
  deletingMediaMap,
  retryingJobIds,
  onSelectFilter,
  onToggleHideFailed,
  onToggleHideWorkflowSteps,
  onClearFailedJobs,
  onToggleMultiselect,
  onSelectAllMedia,
  onClearSelectedMedia,
  onBatchDownload,
  onBatchDelete,
  onToggleSelectMedia,
  onOpenLightbox,
  onPreviewVideo,
  onOpenInSidePane,
  onDownloadMedia,
  onViewPrompt,
  onCancelJob,
  onRetryJob,
  onReuseJob,
  onSetRef,
  onDeleteJob,
  onDeleteMedia,
  onEnsurePreview,
  onVisiblePathsChange,
  onPreviewImageError,
}) => {
  const { t } = useI18n();
  const isBusyBatch = busyBatchAction !== null;
  const isDownloading = busyBatchAction === "download";
  const isDeleting = busyBatchAction === "delete";

  const allActiveJobs = React.useMemo(
    () => (jobs || []).filter((j) => j.status === "queued" || j.status === "running"),
    [jobs]
  );

  const visibleActiveJobs = React.useMemo(
    () => (activeFilter === "queue" ? allActiveJobs : []),
    [allActiveJobs, activeFilter]
  );

  const hasActiveJobsForFilter = React.useMemo(
    () =>
      activeFilter === "image" || activeFilter === "video"
        ? allActiveJobs.some((j) => j.mode === activeFilter)
        : allActiveJobs.length > 0,
    [allActiveJobs, activeFilter]
  );

  const historyJobs = React.useMemo(
    () =>
      activeFilter === "queue"
        ? (jobs || []).filter((j) => j.status !== "queued" && j.status !== "running")
        : [],
    [jobs, activeFilter]
  );

  const galleryItems = React.useMemo(
    () => (activeFilter === "queue" ? [] : collectMediaItems(jobs || [], activeFilter)),
    [jobs, activeFilter]
  );

  const galleryTitle =
    activeFilter === "queue"
      ? t("historyTitle")
      : activeFilter === "image"
        ? t("imageGalleryTitle")
        : activeFilter === "video"
          ? t("videoGalleryTitle")
          : t("allWorksTitle");

  const galleryCount = activeFilter === "queue" ? historyJobs.length : galleryItems.length;

  const stageRef = React.useRef<HTMLElement | null>(null);
  const visiblePathsRef = React.useRef<Set<string>>(new Set());
  const onEnsurePreviewRef = React.useRef(onEnsurePreview);
  onEnsurePreviewRef.current = onEnsurePreview;
  const onVisiblePathsChangeRef = React.useRef(onVisiblePathsChange);
  onVisiblePathsChangeRef.current = onVisiblePathsChange;

  const observablePathSet = React.useMemo(() => {
    const paths = new Set<string>();
    for (const item of galleryItems) {
      if (item.type === "media" && item.out?.path && item.out.exists !== false) {
        paths.add(item.out.path);
      }
    }
    for (const job of visibleActiveJobs) {
      for (const out of (job.outputs || []).slice(0, 4)) {
        if (out?.path && out.exists !== false) paths.add(out.path);
      }
    }
    for (const job of historyJobs) {
      for (const out of (job.outputs || []).slice(0, 4)) {
        if (out?.path && out.exists !== false) paths.add(out.path);
      }
    }
    return paths;
  }, [galleryItems, visibleActiveJobs, historyJobs]);

  const observablePathsKey = React.useMemo(
    () => Array.from(observablePathSet).join("\n"),
    [observablePathSet]
  );

  React.useEffect(() => {
    const root = stageRef.current;
    const prevVisible = visiblePathsRef.current;
    let pruned = false;
    for (const p of Array.from(prevVisible)) {
      if (!observablePathSet.has(p)) {
        prevVisible.delete(p);
        pruned = true;
      }
    }
    if (pruned) {
      onVisiblePathsChangeRef.current?.(new Set(prevVisible));
    }

    if (!root || typeof IntersectionObserver === "undefined") {
      return;
    }

    const targets = root.querySelectorAll<HTMLElement>(
      "[data-media-path]:not(.is-missing), [data-job-thumb-path]"
    );
    if (targets.length === 0) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false;
        const newlyVisible: string[] = [];
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          const p =
            el.getAttribute("data-media-path") ||
            el.getAttribute("data-job-thumb-path") ||
            "";
          if (!p) continue;
          if (entry.isIntersecting) {
            if (!visiblePathsRef.current.has(p)) {
              visiblePathsRef.current.add(p);
              changed = true;
            }
            newlyVisible.push(p);
          } else if (visiblePathsRef.current.has(p)) {
            visiblePathsRef.current.delete(p);
            changed = true;
          }
        }
        if (changed) {
          onVisiblePathsChangeRef.current?.(new Set(visiblePathsRef.current));
        }
        for (const p of newlyVisible) {
          onEnsurePreviewRef.current?.(p, false);
        }
      },
      { rootMargin: "300px 0px", threshold: 0.01 }
    );

    targets.forEach((el) => observer.observe(el));

    return () => {
      observer.disconnect();
    };
  }, [observablePathsKey, observablePathSet]);

  React.useEffect(() => {
    return () => {
      if (visiblePathsRef.current.size > 0) {
        visiblePathsRef.current.clear();
        onVisiblePathsChangeRef.current?.(new Set());
      }
    };
  }, []);

  return (
    <main id="main-stage-slot" ref={stageRef}>
      <NarrowFilterBar
        activeFilter={activeFilter}
        counts={counts}
        onSelectFilter={onSelectFilter}
      />

      {visibleActiveJobs.length > 0 ? (
        <section className="queue-section-card" id="active-queue-section">
          <div className="stage-section-header">
            <h2 className="stage-section-title tabular-nums">
              {t("activeTasks")} ({visibleActiveJobs.length})
            </h2>
          </div>
          <div className="jobs-list">
            {visibleActiveJobs.map((job) => (
              <JobCard
                key={job.id}
                job={job}
                isFocus={Boolean(focusJobId && focusJobId === job.id)}
                previewCache={previewCache}
                onOpenLightbox={onOpenLightbox}
                onViewPrompt={onViewPrompt}
                onCancelJob={onCancelJob}
                onReuseJob={onReuseJob}
                onDeleteJob={onDeleteJob}
              />
            ))}
          </div>
        </section>
      ) : null}

      <section className="stage-section" id="gallery-section">
        <div className="stage-section-header">
          <h2 className="stage-section-title tabular-nums">
            {galleryTitle} ({galleryCount})
          </h2>

          <div className="row" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
            {activeFilter !== "queue" && multiSelectMode ? (
              <>
                <span className="muted-text tabular-nums" role="status" aria-live="polite">
                  {t("selectedCount", { n: selectedMediaMap.size })}
                </span>
                <button
                  className="btn btn-xs"
                  id="btn-select-all-media"
                  type="button"
                  disabled={isBusyBatch}
                  onClick={onSelectAllMedia}
                >
                  {t("selectAll")}
                </button>
                <button
                  className="btn btn-xs"
                  id="btn-clear-selected-media"
                  type="button"
                  disabled={isBusyBatch || selectedMediaMap.size === 0}
                  onClick={onClearSelectedMedia}
                >
                  {t("clearSelection")}
                </button>
                <button
                  className="btn btn-xs btn-tinted"
                  id="btn-batch-download"
                  type="button"
                  disabled={isBusyBatch || selectedMediaMap.size === 0}
                  onClick={onBatchDownload}
                >
                  {isDownloading
                    ? t("batchDownloading")
                    : t("batchDownload", { n: selectedMediaMap.size })}
                </button>
                <button
                  className="btn btn-xs btn-danger"
                  id="btn-batch-delete"
                  type="button"
                  disabled={isBusyBatch || selectedMediaMap.size === 0}
                  onClick={onBatchDelete}
                >
                  {isDeleting
                    ? t("batchDeleting")
                    : t("batchDelete", { n: selectedMediaMap.size })}
                </button>
                <button
                  className="btn btn-xs"
                  id="btn-toggle-multiselect"
                  type="button"
                  disabled={isBusyBatch}
                  onClick={onToggleMultiselect}
                >
                  {t("done")}
                </button>
              </>
            ) : (
              <>
                {onToggleHideFailed ? (
                  <button
                    className={hideFailedJobs ? "btn btn-xs btn-tinted" : "btn btn-xs"}
                    id="btn-filter-hide-failed"
                    type="button"
                    aria-pressed={hideFailedJobs}
                    onClick={onToggleHideFailed}
                  >
                    {t("hideFailedJobs")}
                  </button>
                ) : null}
                {onToggleHideWorkflowSteps ? (
                  <button
                    className={hideWorkflowSteps ? "btn btn-xs btn-tinted" : "btn btn-xs"}
                    id="btn-filter-hide-wf-steps"
                    type="button"
                    aria-pressed={hideWorkflowSteps}
                    onClick={onToggleHideWorkflowSteps}
                  >
                    {t("hideWorkflowSteps")}
                  </button>
                ) : null}
                {onClearFailedJobs && failedOrCancelledCount > 0 ? (
                  <button
                    className="btn btn-xs btn-danger"
                    id="btn-clear-failed-jobs"
                    type="button"
                    disabled={busyClearFailed}
                    onClick={onClearFailedJobs}
                  >
                    {busyClearFailed
                      ? t("clearingFailedJobs")
                      : t("clearFailedJobs", { n: failedOrCancelledCount })}
                  </button>
                ) : null}
                {activeFilter !== "queue" ? (
                  <button
                    className="btn btn-xs btn-tinted"
                    id="btn-toggle-multiselect"
                    type="button"
                    onClick={onToggleMultiselect}
                  >
                    {t("multiSelect")}
                  </button>
                ) : null}
              </>
            )}
          </div>
        </div>

        {activeFilter === "queue" ? (
          historyJobs.length === 0 ? (
            <div className="empty-state">
              {visibleActiveJobs.length > 0 ? t("emptyQueueRunning") : t("emptyQueueIdle")}
            </div>
          ) : (
            <div className="jobs-list">
              {historyJobs.map((job) => (
                <JobCard
                  key={job.id}
                  job={job}
                  isFocus={Boolean(focusJobId && focusJobId === job.id)}
                  retrying={Boolean(retryingJobIds[job.id])}
                  previewCache={previewCache}
                  onOpenLightbox={onOpenLightbox}
                  onViewPrompt={onViewPrompt}
                  onCancelJob={onCancelJob}
                  onRetryJob={onRetryJob}
                  onReuseJob={onReuseJob}
                  onDeleteJob={onDeleteJob}
                />
              ))}
            </div>
          )
        ) : galleryItems.length === 0 ? (
          <div className="empty-state">
            {hasActiveJobsForFilter ? t("emptyGalleryRunning") : t("emptyGalleryIdle")}
          </div>
        ) : (
          <div className="gallery-grid">
            {galleryItems.map((item) =>
              item.type === "media" ? (
                <GalleryMediaCard
                  key={item.key}
                  out={item.out}
                  job={item.job}
                  isFocus={Boolean(focusJobId && focusJobId === item.job.id)}
                  multiSelectMode={multiSelectMode}
                  isSelected={multiSelectMode && selectedMediaMap.has(item.out.path)}
                  deletingMode={deletingMediaMap[item.out.path] || null}
                  cachedPreview={previewCache[item.out.path]}
                  onToggleSelect={onToggleSelectMedia}
                  onOpenLightbox={onOpenLightbox}
                  onPreviewVideo={onPreviewVideo}
                  onOpenInSidePane={onOpenInSidePane}
                  onDownloadMedia={onDownloadMedia}
                  onReuseJob={onReuseJob}
                  onSetRef={onSetRef}
                  onDeleteMedia={onDeleteMedia}
                  onPreviewImageError={onPreviewImageError}
                />
              ) : (
                <GalleryStatusCard
                  key={item.key}
                  job={item.job}
                  isFocus={Boolean(focusJobId && focusJobId === item.job.id)}
                  retrying={Boolean(retryingJobIds[item.job.id])}
                  onRetryJob={onRetryJob}
                  onReuseJob={onReuseJob}
                  onDeleteJob={onDeleteJob}
                />
              )
            )}
          </div>
        )}
      </section>
    </main>
  );
};
