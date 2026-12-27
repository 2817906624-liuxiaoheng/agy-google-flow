import * as React from "react";
import type { NodeProps } from "@xyflow/react";
import { Music } from "lucide-react";
import { cn } from "../../../lib/cn";
import { useI18n } from "../../../lib/i18n";
import { basenameOf, resolvePlayableAudioSrc } from "../../../lib/studio-utils";
import type {
  BgmGenEngine,
  BgmGenNodeConfig,
  BgmVocalLanguage,
} from "../../../lib/workflow-types";
import { type RfWorkflowNode, useWorkflowRuntime } from "../../../lib/workflow-utils";
import { ThemedSelect } from "../../ui/themed-select";
import { WorkflowNodeShell } from "./WorkflowNodeShell";

export const BgmGenNode: React.FC<NodeProps<RfWorkflowNode>> = ({ id, data, selected }) => {
  const { t } = useI18n();
  const runtime = useWorkflowRuntime();
  const cfg = (data?.config || {}) as Partial<BgmGenNodeConfig>;

  const engine: BgmGenEngine =
    cfg.engine === "diffrhythm_2" ? "diffrhythm_2" : "acestep_15";
  const isDiffRhythm = engine === "diffrhythm_2";
  const durationSec = Math.max(5, Math.min(210, Math.round(Number(cfg.durationSec ?? 15))));
  const instrumental = cfg.instrumental !== false;
  const tags = typeof cfg.tags === "string" ? cfg.tags : "";
  const lyrics = typeof cfg.lyrics === "string" ? cfg.lyrics : "";
  const bpmVal =
    cfg.bpm === null || cfg.bpm === undefined || !Number.isFinite(Number(cfg.bpm))
      ? ""
      : String(Math.round(Number(cfg.bpm)));
  const vocalLanguage: BgmVocalLanguage =
    cfg.vocalLanguage === "zh" ||
    cfg.vocalLanguage === "ja" ||
    cfg.vocalLanguage === "en" ||
    cfg.vocalLanguage === "ko"
      ? cfg.vocalLanguage
      : "auto";
  const seedVal = cfg.seed === null || cfg.seed === undefined ? "" : String(cfg.seed);

  const showLyricsEditor = !instrumental;
  const lyricsDimmed = instrumental;

  const [bpmDraft, setBpmDraft] = React.useState<string>(bpmVal);
  React.useEffect(() => {
    setBpmDraft(bpmVal);
  }, [bpmVal, engine]);

  const commitBpmDraft = React.useCallback(
    (rawInput: string) => {
      const trimmed = rawInput.trim();
      if (trimmed === "") {
        setBpmDraft("");
        runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, bpm: null }));
        return;
      }
      const parsed = Math.trunc(Number(trimmed));
      if (!Number.isFinite(parsed)) {
        setBpmDraft("");
        runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, bpm: null }));
        return;
      }
      const clamped = Math.max(30, Math.min(300, parsed));
      setBpmDraft(String(clamped));
      runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, bpm: clamped }));
    },
    [id, runtime]
  );

  const nodeState = runtime.activeRun?.nodeStates?.[id];
  const outAudio = typeof nodeState?.outputs?.audio === "string" ? nodeState.outputs.audio : "";

  React.useEffect(() => {
    if (outAudio) {
      runtime.onEnsurePreview(outAudio, false);
    }
  }, [outAudio, runtime]);

  const audioEntry = outAudio ? runtime.previewCache[outAudio] : undefined;
  const audioSrc = resolvePlayableAudioSrc(audioEntry);

  return (
    <WorkflowNodeShell
      id={id}
      nodeType="bgm_gen"
      title={t("wfNodeBgmGen")}
      label={data?.label}
      selected={selected}
      icon={<Music size={13} strokeWidth={2} />}
      inputs={[
        { id: "prompt", label: t("wfPortPrompt"), portType: "text" },
        {
          id: "lyrics",
          label: t("wfPortLyrics"),
          portType: "text",
          dimmed: lyricsDimmed,
          highlighted: !lyricsDimmed,
        },
        { id: "refAudio", label: t("wfPortBgmRefAudio"), portType: "audio" },
      ]}
      outputs={[{ id: "audio", label: t("wfPortAudio"), portType: "audio" }]}
    >
      <div className="wf-form-grid nodrag nopan">
        <div className="wf-field">
          <label>{t("wfBgmEngineLabel")}</label>
          <div className="wf-seg-row" role="group" aria-label={t("wfBgmEngineLabel")}>
            {(
              [
                { id: "acestep_15", label: t("wfBgmEngineAceStep") },
                { id: "diffrhythm_2", label: t("wfBgmEngineDiffRhythm") },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                disabled={runtime.isPreset}
                className={cn("wf-seg-btn", engine === opt.id && "active")}
                onClick={() =>
                  runtime.onUpdateNodeConfig(id, (prev) => {
                    const next: Record<string, unknown> = { ...prev, engine: opt.id };
                    if (opt.id === "diffrhythm_2" && prev.instrumental !== false) {
                      next.instrumental = false;
                    }
                    return next;
                  })
                }
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="wf-node-hint-banner">
          {isDiffRhythm ? t("wfBgmHintDiffRhythm") : t("wfBgmHintAceStep")}
        </div>

        <div className="wf-field">
          <label>{t("wfFallbackPromptLabel")}</label>
          <textarea
            className="wf-textarea nodrag nopan nowheel"
            rows={3}
            value={cfg.prompt || ""}
            placeholder={t("wfBgmPromptPlaceholder")}
            disabled={runtime.isPreset}
            onWheel={(e) => e.stopPropagation()}
            onChange={(e) => {
              const val = e.target.value;
              runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, prompt: val }));
            }}
          />
        </div>

        <div className="wf-field">
          <label>{t("wfBgmTagsLabel")}</label>
          <input
            type="text"
            className="wf-input-sm"
            value={tags}
            placeholder={t("wfBgmTagsPlaceholder")}
            disabled={runtime.isPreset}
            onChange={(e) => {
              const val = e.target.value;
              runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, tags: val }));
            }}
          />
        </div>

        <label className="wf-checkbox-row">
          <input
            type="checkbox"
            checked={instrumental}
            disabled={runtime.isPreset}
            onChange={(e) => {
              const checked = e.target.checked;
              runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, instrumental: checked }));
            }}
          />
          <span>{t("wfBgmInstrumental")}</span>
        </label>

        {showLyricsEditor ? (
          <div className="wf-field">
            <label>{t("wfBgmLyricsLabel")}</label>
            <textarea
              className="wf-textarea nodrag nopan nowheel"
              rows={3}
              value={lyrics}
              placeholder={t("wfBgmLyricsPlaceholder")}
              disabled={runtime.isPreset}
              onWheel={(e) => e.stopPropagation()}
              onChange={(e) => {
                const val = e.target.value;
                runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, lyrics: val }));
              }}
            />
          </div>
        ) : null}

        <div className="wf-field">
          <div className="row-between">
            <label>{t("wfBgmDurationLabel")}</label>
            <span className="wf-mini-label tabular-nums">{durationSec}s</span>
          </div>
          <input
            type="range"
            className="flow-range-slider"
            min={5}
            max={210}
            step={5}
            value={durationSec}
            disabled={runtime.isPreset}
            aria-label={t("wfBgmDurationLabel")}
            onChange={(e) => {
              const nextDur = Math.max(5, Math.min(210, Math.round(Number(e.target.value) || 15)));
              runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, durationSec: nextDur }));
            }}
          />
        </div>

        {engine === "acestep_15" ? (
          <div className="wf-field-row-2">
            <div className="wf-field">
              <label>{t("wfBgmBpmLabel")}</label>
              <input
                type="number"
                className="wf-input-sm"
                min={30}
                max={300}
                value={bpmDraft}
                placeholder={t("wfBgmBpmPlaceholder")}
                disabled={runtime.isPreset}
                onChange={(e) => {
                  const nextRaw = e.target.value;
                  setBpmDraft(nextRaw);
                  const trimmed = nextRaw.trim();
                  if (trimmed === "") {
                    runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, bpm: null }));
                    return;
                  }
                  if (/^\d+$/.test(trimmed)) {
                    const parsed = Math.trunc(Number(trimmed));
                    if (Number.isFinite(parsed) && parsed >= 30 && parsed <= 300) {
                      runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, bpm: parsed }));
                    }
                  }
                }}
                onBlur={(e) => commitBpmDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitBpmDraft(bpmDraft);
                  }
                }}
              />
            </div>

            <div className="wf-field">
              <label>{t("wfBgmVocalLangLabel")}</label>
              <ThemedSelect
                value={vocalLanguage}
                ariaLabel={t("wfBgmVocalLangLabel")}
                disabled={runtime.isPreset}
                options={[
                  { value: "auto", label: t("wfBgmVocalLangAuto") },
                  { value: "zh", label: t("wfBgmVocalLangZh") },
                  { value: "ja", label: t("wfBgmVocalLangJa") },
                  { value: "en", label: t("wfBgmVocalLangEn") },
                  { value: "ko", label: t("wfBgmVocalLangKo") },
                ]}
                onChange={(val) =>
                  runtime.onUpdateNodeConfig(id, (prev) => ({
                    ...prev,
                    vocalLanguage: val as BgmVocalLanguage,
                  }))
                }
              />
            </div>
          </div>
        ) : null}

        <div className="wf-field">
          <label>{t("wfSeedLabel")}</label>
          <input
            type="number"
            className="wf-input-sm"
            value={seedVal}
            placeholder={t("wfSeedPlaceholder")}
            disabled={runtime.isPreset}
            onChange={(e) => {
              const raw = e.target.value.trim();
              const parsed = raw === "" ? null : Math.trunc(Number(raw));
              runtime.onUpdateNodeConfig(id, (prev) => ({
                ...prev,
                seed: parsed !== null && Number.isFinite(parsed) ? parsed : null,
              }));
            }}
          />
        </div>
      </div>

      {outAudio ? (
        <div className="wf-output-preview nodrag nopan" title={outAudio}>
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
