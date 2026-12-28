import * as React from "react";
import type { NodeProps } from "@xyflow/react";
import { Film, Lock, Music, Play, Video, X } from "lucide-react";
import { cn } from "../../../lib/cn";
import { useI18n } from "../../../lib/i18n";
import {
  basenameOf,
  resolvePlayableAudioSrc,
  resolveVideoPosterSrc,
} from "../../../lib/studio-utils";
import type {
  MinimaxH3Resolution,
  MinimaxH3StepsMode,
  MinimaxH3VideoMode,
  MinimaxH3VideoNodeConfig,
} from "../../../lib/workflow-types";
import { type RfWorkflowNode, useWorkflowRuntime } from "../../../lib/workflow-utils";
import { WorkflowNodeShell } from "./WorkflowNodeShell";

const MINIMAX_H3_MAX_SEED = 2147483647;

const DURATION_OPTIONS = [
  { sec: 5, frames: 124, labelKey: "wfH3Dur5s" },
  { sec: 8, frames: 192, labelKey: "wfH3Dur8s" },
  { sec: 10, frames: 243, labelKey: "wfH3Dur10s" },
  { sec: 15, frames: 362, labelKey: "wfH3Dur15s" },
] as const;

export const MiniMaxH3VideoNode: React.FC<NodeProps<RfWorkflowNode>> = ({
  id,
  data,
  selected,
}) => {
  const { t } = useI18n();
  const runtime = useWorkflowRuntime();
  const cfg = (data?.config || {}) as Partial<MinimaxH3VideoNodeConfig>;

  const mode: MinimaxH3VideoMode =
    cfg.mode === "i2v" || cfg.mode === "flf2v" ? cfg.mode : "r2v";
  const resolution: MinimaxH3Resolution =
    cfg.resolution === "576p" || cfg.resolution === "768p" ? cfg.resolution : "480p";
  const resDimLabel =
    resolution === "768p" ? "1344×768" : resolution === "576p" ? "1024×576" : "864×480";
  const rawDurationSec = Number(cfg.durationSec);
  const durationSec =
    cfg.durationSec !== null &&
    cfg.durationSec !== undefined &&
    (cfg.durationSec as unknown) !== "" &&
    Number.isFinite(rawDurationSec)
      ? Math.max(2, Math.min(15, Math.round(rawDurationSec * 10) / 10))
      : 5;
  const activeDurMeta = DURATION_OPTIONS.find((d) => d.sec === durationSec) || null;
  const estAlignedFrames = (() => {
    const rawF = Math.max(5, Math.round(durationSec * 24));
    const k = Math.max(0, Math.ceil((rawF - 5) / 17));
    return Math.min(362, Math.max(5, 5 + 17 * k));
  })();
  const durationBadgeLabel = activeDurMeta
    ? t(activeDurMeta.labelKey)
    : `${durationSec}s (${estAlignedFrames}f)`;

  const rawStepsMode: MinimaxH3StepsMode =
    cfg.stepsMode === "turbo_8" || cfg.stepsMode === "native_20" ? cfg.stepsMode : "turbo_4";
  const stepsMode: MinimaxH3StepsMode =
    mode === "r2v" && rawStepsMode === "turbo_8" ? "turbo_4" : rawStepsMode;

  const latentUpscale = Boolean(cfg.latentUpscale);
  const precompress = cfg.precompress !== false;
  const seedVal = cfg.seed === null || cfg.seed === undefined ? "" : String(cfg.seed);

  const vramTotal = runtime.remoteHealth?.vramTotalGb;
  const isLowVram = typeof vramTotal === "number" && Number.isFinite(vramTotal) && vramTotal < 20;

  const nodeState = runtime.activeRun?.nodeStates?.[id];
  const isRunning = nodeState?.status === "running";
  const outVideo = typeof nodeState?.outputs?.video === "string" ? nodeState.outputs.video : "";
  const outAudio = typeof nodeState?.outputs?.audio === "string" ? nodeState.outputs.audio : "";
  const rawOutSeed = nodeState?.outputs?.seed;
  const lastSeed =
    typeof rawOutSeed === "number" &&
    Number.isSafeInteger(rawOutSeed) &&
    rawOutSeed >= 0 &&
    rawOutSeed <= MINIMAX_H3_MAX_SEED
      ? rawOutSeed
      : null;
  const hasExplicitSeed = cfg.seed !== null && cfg.seed !== undefined;
  const canLockLastSeed = !isRunning && lastSeed !== null && !hasExplicitSeed;

  React.useEffect(() => {
    if (outVideo) {
      runtime.onEnsurePreview(outVideo, false);
    }
  }, [outVideo, runtime]);

  React.useEffect(() => {
    if (outAudio) {
      runtime.onEnsurePreview(outAudio, false);
    }
  }, [outAudio, runtime]);

  const videoPreview = outVideo ? runtime.previewCache[outVideo] : undefined;
  const videoPosterSrc = resolveVideoPosterSrc(videoPreview);
  const audioEntry = outAudio ? runtime.previewCache[outAudio] : undefined;
  const audioSrc = resolvePlayableAudioSrc(audioEntry);

  return (
    <WorkflowNodeShell
      id={id}
      nodeType="minimax_h3_video"
      title={t("wfNodeMinimaxH3Video")}
      label={data?.label}
      selected={selected}
      icon={<Video size={13} strokeWidth={2} />}
      inputs={[
        { id: "prompt", label: t("wfPortPrompt"), portType: "text", highlighted: true },
        {
          id: "startFrame",
          label: t("wfPortStartFrame"),
          portType: "image",
          highlighted: mode === "i2v" || mode === "flf2v",
          dimmed: mode === "r2v",
        },
        {
          id: "endFrame",
          label: t("wfPortEndFrame"),
          portType: "image",
          highlighted: mode === "flf2v",
          dimmed: mode !== "flf2v",
        },
        {
          id: "refImages",
          label: t("wfPortRefImages"),
          portType: "images",
          highlighted: mode === "r2v",
          dimmed: mode !== "r2v",
        },
        {
          id: "refVideo",
          label: t("wfPortRefVideo"),
          portType: "video",
          highlighted: mode === "r2v",
          dimmed: mode !== "r2v",
        },
        {
          id: "refAudio",
          label: t("wfPortRefAudio"),
          portType: "audio",
          highlighted: mode === "r2v",
          dimmed: mode !== "r2v",
        },
      ]}
      outputs={[
        { id: "video", label: t("wfPortGenVideo"), portType: "video" },
        { id: "audio", label: t("wfPortSepAudio"), portType: "audio" },
      ]}
    >
      <div className="wf-form-grid nodrag nopan">
        {isLowVram ? (
          <div className="wf-node-err-banner" role="alert">
            {t("wfMotionH3UnsupportedGpuWarn", { vram: Number(vramTotal).toFixed(1) })}
          </div>
        ) : null}

        <div className="wf-field">
          <label>{t("wfH3ModeLabel")}</label>
          <div className="wf-seg-row" role="tablist" aria-label={t("wfH3ModeLabel")}>
            {(
              [
                { id: "r2v", label: t("wfH3ModeR2v") },
                { id: "i2v", label: t("wfH3ModeI2v") },
                { id: "flf2v", label: t("wfH3ModeFlf2v") },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={mode === opt.id}
                disabled={runtime.isPreset}
                title={opt.label}
                className={cn("wf-seg-btn", mode === opt.id && "active")}
                onClick={() =>
                  runtime.onUpdateNodeConfig(id, (prev) => ({
                    ...prev,
                    mode: opt.id,
                    ...(opt.id === "r2v" && prev.stepsMode === "turbo_8"
                      ? { stepsMode: "turbo_4" }
                      : {}),
                  }))
                }
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="wf-field">
          <label>{t("wfH3PromptLabel")}</label>
          <textarea
            className="wf-textarea nodrag nopan nowheel"
            rows={3}
            value={cfg.prompt || ""}
            placeholder={t("wfH3PromptPlaceholder")}
            disabled={runtime.isPreset}
            onWheel={(e) => e.stopPropagation()}
            onChange={(e) => {
              const val = e.target.value;
              runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, prompt: val }));
            }}
          />
        </div>

        <div className="wf-field">
          <div className="row-between">
            <label>{t("wfH3ResolutionLabel")}</label>
            <span className="wf-mini-label tabular-nums">{resDimLabel}</span>
          </div>
          <div className="wf-seg-row" role="group" aria-label={t("wfH3ResolutionLabel")}>
            {(
              [
                { id: "480p", title: t("wfMotionRes480pH3") },
                { id: "576p", title: t("wfMotionRes576pH3") },
                { id: "768p", title: t("wfMotionRes768pH3") },
              ] as const
            ).map((r) => (
              <button
                key={r.id}
                type="button"
                disabled={runtime.isPreset}
                title={r.title}
                className={cn("wf-seg-btn", resolution === r.id && "active")}
                onClick={() =>
                  runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, resolution: r.id }))
                }
              >
                {r.id}
              </button>
            ))}
          </div>
        </div>

        <div className="wf-field">
          <div className="row-between">
            <label>{t("wfH3DurationLabel")}</label>
            <span className="wf-mini-label tabular-nums">{durationBadgeLabel}</span>
          </div>
          <div className="wf-seg-row" role="group" aria-label={t("wfH3DurationLabel")}>
            {DURATION_OPTIONS.map((opt) => (
              <button
                key={opt.sec}
                type="button"
                disabled={runtime.isPreset}
                title={t(opt.labelKey)}
                className={cn("wf-seg-btn", durationSec === opt.sec && "active")}
                onClick={() =>
                  runtime.onUpdateNodeConfig(id, (prev) => ({
                    ...prev,
                    durationSec: opt.sec,
                  }))
                }
              >
                {opt.sec}s
              </button>
            ))}
            {!activeDurMeta ? (
              <button
                type="button"
                disabled={runtime.isPreset}
                title={durationBadgeLabel}
                className="wf-seg-btn active"
                aria-pressed="true"
              >
                {durationSec}s
              </button>
            ) : null}
          </div>
          {durationSec > 5 ? (
            <div className="wf-node-warn-banner" role="status">
              {t("wfH3DurationMultiWindowWarn")}
            </div>
          ) : null}
        </div>

        <div className="wf-field">
          <label>{t("wfH3StepsModeLabel")}</label>
          <div className="wf-seg-row" role="group" aria-label={t("wfH3StepsModeLabel")}>
            {(
              [
                { id: "turbo_4", label: t("wfH3StepsTurbo4") },
                { id: "turbo_8", label: t("wfH3StepsTurbo8") },
                { id: "native_20", label: t("wfH3StepsNative20") },
              ] as const
            ).map((opt) => {
              const blockedInR2v = mode === "r2v" && opt.id === "turbo_8";
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={runtime.isPreset || blockedInR2v}
                  title={blockedInR2v ? t("wfH3R2vTurbo8Note") : opt.label}
                  className={cn(
                    "wf-seg-btn",
                    stepsMode === opt.id && "active",
                    blockedInR2v && "is-disabled-opt"
                  )}
                  onClick={() =>
                    runtime.onUpdateNodeConfig(id, (prev) => ({
                      ...prev,
                      stepsMode: opt.id,
                    }))
                  }
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="wf-field">
          <label>{t("wfSeedLabel")}</label>
          <div className="wf-seed-row">
            <input
              type="number"
              className="wf-input-sm"
              min={0}
              max={MINIMAX_H3_MAX_SEED}
              value={seedVal}
              placeholder={t("wfSeedPlaceholder")}
              disabled={runtime.isPreset || isRunning}
              onChange={(e) => {
                const raw = e.target.value.trim();
                const parsed = raw === "" ? null : Math.trunc(Number(raw));
                const clamped =
                  parsed !== null && Number.isFinite(parsed)
                    ? Math.max(0, Math.min(MINIMAX_H3_MAX_SEED, parsed))
                    : null;
                runtime.onUpdateNodeConfig(id, (prev) => ({
                  ...prev,
                  seed: clamped,
                }));
              }}
            />
            {canLockLastSeed ? (
              <button
                type="button"
                className="btn btn-xs wf-seed-action-btn tabular-nums"
                disabled={runtime.isPreset || isRunning}
                title={t("wfH3LockLastSeedTitle", { seed: lastSeed })}
                aria-label={t("wfH3LockLastSeed", { seed: lastSeed })}
                onClick={() =>
                  runtime.onUpdateNodeConfig(id, (prev) => ({
                    ...prev,
                    seed: lastSeed,
                  }))
                }
              >
                <Lock size={11} strokeWidth={2} aria-hidden="true" />
                <span>{t("wfH3LockLastSeed", { seed: lastSeed })}</span>
              </button>
            ) : hasExplicitSeed ? (
              <button
                type="button"
                className="btn btn-xs btn-ghost wf-seed-action-btn"
                disabled={runtime.isPreset || isRunning}
                title={t("wfH3UnlockSeed")}
                aria-label={t("wfH3UnlockSeed")}
                onClick={() =>
                  runtime.onUpdateNodeConfig(id, (prev) => ({
                    ...prev,
                    seed: null,
                  }))
                }
              >
                <X size={11} strokeWidth={2} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        <label className="wf-checkbox-row">
          <input
            type="checkbox"
            checked={latentUpscale}
            disabled={runtime.isPreset}
            onChange={(e) => {
              const checked = e.target.checked;
              runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, latentUpscale: checked }));
            }}
          />
          <span>{t("wfH3LatentUpscale")}</span>
        </label>

        <label className="wf-checkbox-row">
          <input
            type="checkbox"
            checked={precompress}
            disabled={runtime.isPreset}
            onChange={(e) => {
              const checked = e.target.checked;
              runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, precompress: checked }));
            }}
          />
          <span>{t("wfH3Precompress")}</span>
        </label>
      </div>

      {outVideo ? (
        <div className="wf-video-preview-box nodrag nopan">
          {videoPosterSrc ? (
            <button
              type="button"
              className="wf-video-poster-btn"
              title={outVideo}
              aria-label={basenameOf(outVideo)}
              onClick={() => runtime.onOpenLightbox(outVideo)}
            >
              <img
                className="wf-video-poster-img"
                src={videoPosterSrc}
                alt={basenameOf(outVideo)}
              />
              <span className="wf-video-play-pill" aria-hidden="true">
                <Play size={14} fill="currentColor" strokeWidth={0} />
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-xs btn-tinted wf-media-filename-btn"
              title={outVideo}
              onClick={() => runtime.onOpenLightbox(outVideo)}
            >
              <Film size={12} strokeWidth={1.85} aria-hidden="true" />
              <span className="wf-media-filename-text">{basenameOf(outVideo)}</span>
            </button>
          )}
        </div>
      ) : null}

      {outAudio ? (
        <div className="wf-output-preview nodrag nopan" title={outAudio}>
          <div className="wf-h3-audio-badge">
            <Music size={11} strokeWidth={2} aria-hidden="true" />
            <span>{t("wfH3AudioReadyBadge")}</span>
          </div>
          {audioSrc ? (
            <audio controls preload="metadata" className="wf-audio-player" src={audioSrc} />
          ) : (
            <div className="wf-concat-slot-row">
              <Music size={11} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span className="wf-concat-slot-name">{basenameOf(outAudio)}</span>
            </div>
          )}
        </div>
      ) : null}
    </WorkflowNodeShell>
  );
};
