import * as React from "react";
import { useNodeConnections, type NodeProps } from "@xyflow/react";
import { FileText, Lock, Music, Plus, Trash2, Upload, Volume2, X } from "lucide-react";
import { cn } from "../../../lib/cn";
import { useI18n } from "../../../lib/i18n";
import { basenameOf, resolvePlayableAudioSrc } from "../../../lib/studio-utils";
import type {
  VoiceGenCharacterCard,
  VoiceGenLanguage,
  VoiceGenMode,
  VoiceGenNodeConfig,
  VoiceGenScriptLine,
} from "../../../lib/workflow-types";
import { type RfWorkflowNode, useWorkflowRuntime } from "../../../lib/workflow-utils";
import { ThemedSelect } from "../../ui/themed-select";
import { WorkflowNodeShell } from "./WorkflowNodeShell";

const VOICE_GEN_MAX_SEED = 2147483647;
const QWEN3_TTS_SPEAKERS = [
  "Serena",
  "Vivian",
  "Uncle_Fu",
  "Dylan",
  "Eric",
  "Ryan",
  "Aiden",
  "Ono_Anna",
  "Sohee",
] as const;

function normalizeSpeakerForSelect(rawSpeaker: unknown, rawVoiceSource: unknown): string {
  if (rawVoiceSource === "design") return "";
  const candidate = typeof rawSpeaker === "string" ? rawSpeaker.trim().toLowerCase() : "";
  if (!candidate) return "";
  return QWEN3_TTS_SPEAKERS.find((name) => name.toLowerCase() === candidate) ?? "";
}

function countSrtCues(srtText: string): number {
  const clean = srtText.trim();
  if (!clean) return 0;
  const matches = clean.match(/-->/g);
  return matches ? matches.length : 0;
}

function nextCharacterId(existing: ReadonlyArray<VoiceGenCharacterCard>): string {
  const used = new Set(existing.map((c) => c.id));
  let idx = existing.length + 1;
  while (used.has(`S${idx}`)) {
    idx += 1;
  }
  return `S${idx}`;
}

export const VoiceGenNode: React.FC<NodeProps<RfWorkflowNode>> = ({ id, data, selected }) => {
  const { t, lang } = useI18n();
  const runtime = useWorkflowRuntime();
  const cfg = (data?.config || {}) as Partial<VoiceGenNodeConfig>;

  const mode: VoiceGenMode = cfg.mode === "script" ? "script" : "single";
  const language: VoiceGenLanguage =
    cfg.language === "auto" ||
    cfg.language === "zh" ||
    cfg.language === "ja" ||
    cfg.language === "en" ||
    cfg.language === "ko"
      ? cfg.language
      : "zh";
  const text = typeof cfg.text === "string" ? cfg.text : "";
  const rawVoiceSource = cfg.voiceSource;
  const hasExplicitPreset = rawVoiceSource === "preset";
  const speaker = normalizeSpeakerForSelect(cfg.speaker, rawVoiceSource);
  const voiceInstruct = typeof cfg.voiceInstruct === "string" ? cfg.voiceInstruct : "";
  const refAudioPath = typeof cfg.refAudioPath === "string" ? cfg.refAudioPath.trim() : "";
  const refAudioPlaceholder =
    typeof cfg.refAudioPlaceholderFilename === "string" ? cfg.refAudioPlaceholderFilename : "";
  const refText = typeof cfg.refText === "string" ? cfg.refText : "";
  const rawClipDur = Number(cfg.clipDurationSec);
  const clipDurationSec =
    Number.isFinite(rawClipDur) && rawClipDur >= 1 && rawClipDur <= 60 ? rawClipDur : 5.17;
  const characters: VoiceGenCharacterCard[] = Array.isArray(cfg.characters) ? cfg.characters : [];
  const lines: VoiceGenScriptLine[] = Array.isArray(cfg.lines) ? cfg.lines : [];
  const rawSpeed = Number(cfg.speed);
  const speed = Number.isFinite(rawSpeed)
    ? Math.max(0.5, Math.min(2.0, Math.round(rawSpeed * 10) / 10))
    : 1.0;
  const generateSubtitles = cfg.generateSubtitles !== false;
  const fitToClipSlot = cfg.fitToClipSlot !== false;
  const seedVal = cfg.seed === null || cfg.seed === undefined ? "" : String(cfg.seed);

  const refInputId = `wf-voice-ref-${id}`;

  const scriptConnections = useNodeConnections({
    id,
    handleType: "target",
    handleId: "script",
  });
  const refAudioConnections = useNodeConnections({
    id,
    handleType: "target",
    handleId: "refAudio",
  });
  const hasWiredScript = scriptConnections.length > 0;
  const hasWiredRefAudio = refAudioConnections.length > 0;
  const hasAnyRefAudio = Boolean(refAudioPath) || hasWiredRefAudio;

  const nodeState = runtime.activeRun?.nodeStates?.[id];
  const isRunning = nodeState?.status === "running";
  const outAudio = typeof nodeState?.outputs?.audio === "string" ? nodeState.outputs.audio : "";
  const outSubtitles =
    typeof nodeState?.outputs?.subtitles === "string" ? nodeState.outputs.subtitles : "";
  const srtCueCount = React.useMemo(() => countSrtCues(outSubtitles), [outSubtitles]);

  const rawOutSeed = nodeState?.outputs?.seed;
  const lastSeed =
    typeof rawOutSeed === "number" &&
    Number.isSafeInteger(rawOutSeed) &&
    rawOutSeed >= 0 &&
    rawOutSeed <= VOICE_GEN_MAX_SEED
      ? rawOutSeed
      : null;
  const hasExplicitSeed = cfg.seed !== null && cfg.seed !== undefined;
  const canLockLastSeed = !isRunning && lastSeed !== null && !hasExplicitSeed;

  React.useEffect(() => {
    if (outAudio) {
      runtime.onEnsurePreview(outAudio, false);
    }
  }, [outAudio, runtime]);

  const audioEntry = outAudio ? runtime.previewCache[outAudio] : undefined;
  const audioSrc = resolvePlayableAudioSrc(audioEntry);

  const [clipDurDraft, setClipDurDraft] = React.useState<string>(String(clipDurationSec));
  React.useEffect(() => {
    setClipDurDraft(String(clipDurationSec));
  }, [clipDurationSec]);

  const commitClipDuration = React.useCallback(
    (rawInput: string) => {
      const parsed = Number(rawInput.trim());
      if (!Number.isFinite(parsed)) {
        setClipDurDraft(String(clipDurationSec));
        return;
      }
      const clamped = Math.max(1, Math.min(60, Math.round(parsed * 100) / 100));
      setClipDurDraft(String(clamped));
      runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, clipDurationSec: clamped }));
    },
    [clipDurationSec, id, runtime]
  );

  const speakerOptions = React.useMemo(
    () => [
      { value: "", label: t("wfVoiceSpeakerCustom") },
      ...QWEN3_TTS_SPEAKERS.map((name) => ({ value: name, label: name })),
    ],
    [t]
  );

  const addCharacter = () => {
    if (characters.length >= 16) return;
    const newId = nextCharacterId(characters);
    const defaultName =
      lang === "en" ? `Role ${characters.length + 1}` : `角色 ${characters.length + 1}`;
    const nextChar: VoiceGenCharacterCard = {
      id: newId,
      name: defaultName,
      speaker: "",
      voiceSource: "auto",
      instruct: "",
      refAudioPath: "",
      refText: "",
      sampleText: "",
    };
    runtime.onUpdateNodeConfig(id, (prev) => ({
      ...prev,
      characters: [...characters, nextChar],
    }));
  };

  const updateCharacter = (idx: number, patch: Partial<VoiceGenCharacterCard>) => {
    const next = characters.map((c, i) => (i === idx ? { ...c, ...patch } : c));
    runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, characters: next }));
  };

  const removeCharacter = (idx: number) => {
    const next = characters.filter((_, i) => i !== idx);
    runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, characters: next }));
  };

  const addLine = () => {
    if (lines.length >= 100) return;
    const lastClip = lines.length > 0 ? Number(lines[lines.length - 1]?.clipIndex || 1) : 0;
    const nextClip = Math.max(1, Math.min(100, Math.trunc(lastClip) + 1));
    const defaultSpeaker = characters[0]?.id || "S1";
    const nextLine: VoiceGenScriptLine = {
      clipIndex: nextClip,
      offsetSec: 0.25,
      character: defaultSpeaker,
      text: "",
      instruct: "",
    };
    runtime.onUpdateNodeConfig(id, (prev) => ({
      ...prev,
      lines: [...lines, nextLine],
    }));
  };

  const updateLine = (idx: number, patch: Partial<VoiceGenScriptLine>) => {
    const next = lines.map((line, i) => (i === idx ? { ...line, ...patch } : line));
    runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, lines: next }));
  };

  const removeLine = (idx: number) => {
    const next = lines.filter((_, i) => i !== idx);
    runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, lines: next }));
  };

  return (
    <WorkflowNodeShell
      id={id}
      nodeType="voice_gen"
      title={t("wfNodeVoiceGen")}
      label={data?.label}
      selected={selected}
      icon={<Volume2 size={13} strokeWidth={2} />}
      inputs={[
        { id: "script", label: t("wfPortScript"), portType: "text" },
        { id: "refAudio", label: t("wfPortRefAudio"), portType: "audio" },
      ]}
      outputs={[
        { id: "audio", label: t("wfPortAudio"), portType: "audio" },
        { id: "subtitles", label: t("wfPortSubtitles"), portType: "text" },
      ]}
    >
      <div className="wf-form-grid nodrag nopan">
        <div className="wf-field-row-2">
          <div className="wf-field">
            <label>{t("wfVoiceModeLabel")}</label>
            <div className="wf-seg-row" role="group" aria-label={t("wfVoiceModeLabel")}>
              {(
                [
                  { id: "single", label: t("wfVoiceModeSingle") },
                  { id: "script", label: t("wfVoiceModeScript") },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-wf-voice-mode={opt.id}
                  aria-pressed={mode === opt.id}
                  disabled={runtime.isPreset}
                  className={cn("wf-seg-btn", mode === opt.id && "active")}
                  onClick={() =>
                    runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, mode: opt.id }))
                  }
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="wf-field">
            <label>{t("wfVoiceLangLabel")}</label>
            <ThemedSelect
              value={language}
              ariaLabel={t("wfVoiceLangLabel")}
              disabled={runtime.isPreset}
              options={[
                { value: "zh", label: t("wfVoiceLangZh") },
                { value: "ja", label: t("wfVoiceLangJa") },
                { value: "en", label: t("wfVoiceLangEn") },
                { value: "ko", label: t("wfVoiceLangKo") },
                { value: "auto", label: t("wfVoiceLangAuto") },
              ]}
              onChange={(val) =>
                runtime.onUpdateNodeConfig(id, (prev) => ({
                  ...prev,
                  language: val as VoiceGenLanguage,
                }))
              }
            />
          </div>
        </div>

        {mode === "single" ? (
          <>
            <div className="wf-field">
              <label>{t("wfVoiceTextLabel")}</label>
              {hasWiredScript ? (
                <div className="wf-concat-slot-row" data-wf-voice-wired-script="true">
                  <FileText size={11} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
                  <span className="wf-concat-slot-name">{t("wfVoiceWiredScript")}</span>
                </div>
              ) : (
                <textarea
                  className="wf-textarea nodrag nopan nowheel"
                  data-wf-voice-field="text"
                  rows={3}
                  value={text}
                  placeholder={t("wfVoiceTextPlaceholder")}
                  disabled={runtime.isPreset}
                  onWheel={(e) => e.stopPropagation()}
                  onChange={(e) => {
                    const val = e.target.value;
                    runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, text: val }));
                  }}
                />
              )}
            </div>

            {!hasAnyRefAudio || hasExplicitPreset ? (
              <>
                <div className="wf-field">
                  <label>{t("wfVoiceSpeakerLabel")}</label>
                  <div data-wf-voice-field="speaker">
                    <ThemedSelect
                      value={speaker}
                      ariaLabel={t("wfVoiceSpeakerLabel")}
                      disabled={runtime.isPreset}
                      options={speakerOptions}
                      onChange={(val) =>
                        runtime.onUpdateNodeConfig(id, (prev) => ({
                          ...prev,
                          speaker: val,
                          voiceSource: val ? "preset" : "auto",
                        }))
                      }
                    />
                  </div>
                </div>

                <div className="wf-field">
                  <label>
                    {speaker ? t("wfVoiceEmotionInstructLabel") : t("wfVoiceInstructLabel")}
                  </label>
                  <input
                    type="text"
                    className="wf-input-sm"
                    data-wf-voice-field="voiceInstruct"
                    value={voiceInstruct}
                    placeholder={
                      speaker
                        ? t("wfVoiceEmotionInstructPlaceholder")
                        : t("wfVoiceInstructPlaceholder")
                    }
                    disabled={runtime.isPreset}
                    onChange={(e) => {
                      const val = e.target.value;
                      runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, voiceInstruct: val }));
                    }}
                  />
                </div>
              </>
            ) : null}

            <div className="wf-field">
              <div className="row-between">
                <label>{t("wfVoiceRefAudioLabel")}</label>
                {!hasWiredRefAudio ? (
                  <>
                    <label
                      htmlFor={refInputId}
                      className="btn btn-xs"
                      style={
                        runtime.isPreset || runtime.busyUpload
                          ? { opacity: 0.5, pointerEvents: "none" }
                          : undefined
                      }
                    >
                      <Upload size={11} strokeWidth={2} aria-hidden="true" />
                      <span>{t("wfVoiceUploadRefAudio")}</span>
                    </label>
                    <input
                      id={refInputId}
                      className="hidden-file-input"
                      type="file"
                      accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.flac"
                      disabled={runtime.isPreset || runtime.busyUpload}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (file) {
                          runtime.onUploadMediaToNode(id, file, "audio");
                        }
                      }}
                    />
                  </>
                ) : null}
              </div>

              {hasWiredRefAudio ? (
                <div className="wf-concat-slot-row" data-wf-voice-wired-ref="true">
                  <Music size={11} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
                  <span className="wf-concat-slot-name">{t("wfVoiceWiredRefAudio")}</span>
                </div>
              ) : refAudioPath ? (
                <div className="wf-concat-slot-row" title={refAudioPath}>
                  <Music size={11} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
                  <span className="wf-concat-slot-name">{basenameOf(refAudioPath)}</span>
                  <button
                    type="button"
                    className="wf-slot-icon-btn is-danger"
                    title={t("wfConcatBgmClear")}
                    aria-label={t("wfConcatBgmClear")}
                    disabled={runtime.isPreset}
                    onClick={() =>
                      runtime.onUpdateNodeConfig(id, (prev) => ({
                        ...prev,
                        refAudioPath: "",
                        refAudioPlaceholderFilename: "",
                      }))
                    }
                  >
                    <X size={11} strokeWidth={2} aria-hidden="true" />
                  </button>
                </div>
              ) : refAudioPlaceholder ? (
                <div className="wf-mini-hint">
                  {t("wfMediaPlaceholderHint", { names: refAudioPlaceholder })}
                </div>
              ) : null}
            </div>

            {hasAnyRefAudio && !hasExplicitPreset ? (
              <div className="wf-field">
                <label>{t("wfVoiceRefTextLabel")}</label>
                <input
                  type="text"
                  className="wf-input-sm"
                  data-wf-voice-field="refText"
                  value={refText}
                  placeholder={t("wfVoiceRefTextPlaceholder")}
                  disabled={runtime.isPreset}
                  onChange={(e) => {
                    const val = e.target.value;
                    runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, refText: val }));
                  }}
                />
              </div>
            ) : null}
          </>
        ) : (
          <>
            <div className="wf-field-row-2">
              <div className="wf-field">
                <label>{t("wfVoiceClipDurationLabel")}</label>
                <input
                  type="number"
                  className="wf-input-sm tabular-nums"
                  data-wf-voice-field="clipDurationSec"
                  min={1}
                  max={60}
                  step={0.01}
                  value={clipDurDraft}
                  disabled={runtime.isPreset}
                  onChange={(e) => {
                    const nextRaw = e.target.value;
                    setClipDurDraft(nextRaw);
                    const parsed = Number(nextRaw.trim());
                    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 60) {
                      runtime.onUpdateNodeConfig(id, (prev) => ({
                        ...prev,
                        clipDurationSec: Math.round(parsed * 100) / 100,
                      }));
                    }
                  }}
                  onBlur={(e) => commitClipDuration(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitClipDuration(clipDurDraft);
                    }
                  }}
                />
              </div>
              <div className="wf-field" style={{ justifyContent: "flex-end" }}>
                <div className="wf-voice-summary-bar" data-wf-voice-summary="true">
                  <span className="tabular-nums">
                    {t("wfVoiceSummary", { chars: characters.length, lines: lines.length })}
                  </span>
                </div>
              </div>
            </div>

            <div className="wf-field">
              <div className="row-between">
                <label>{t("wfVoiceCharactersLabel")}</label>
                <button
                  type="button"
                  className="btn btn-xs"
                  data-wf-voice-add-char="true"
                  disabled={runtime.isPreset || characters.length >= 16}
                  onClick={addCharacter}
                >
                  <Plus size={11} strokeWidth={2} aria-hidden="true" />
                  <span>{t("wfVoiceAddCharacter")}</span>
                </button>
              </div>
              {characters.length > 0 ? (
                <div
                  className="wf-voice-list nowheel"
                  data-wf-voice-char-list="true"
                  onWheel={(e) => e.stopPropagation()}
                >
                  {characters.map((char, idx) => {
                    const charSpeaker = normalizeSpeakerForSelect(char.speaker, char.voiceSource);
                    return (
                      <div
                        key={`${char.id}-${idx}`}
                        className="wf-voice-item-row"
                        data-wf-voice-char-row={String(idx)}
                      >
                        <div className="wf-voice-item-head">
                          <input
                            type="text"
                            className="wf-input-sm"
                            style={{ flex: 1, minWidth: 0 }}
                            value={char.name}
                            placeholder={t("wfVoiceCharNamePlaceholder")}
                            aria-label={t("wfVoiceCharNamePlaceholder")}
                            disabled={runtime.isPreset}
                            onChange={(e) => updateCharacter(idx, { name: e.target.value })}
                          />
                          <div
                            className="wf-voice-speaker-select"
                            data-wf-voice-char-speaker={String(idx)}
                          >
                            <ThemedSelect
                              value={charSpeaker}
                              ariaLabel={t("wfVoiceSpeakerLabel")}
                              disabled={runtime.isPreset}
                              options={speakerOptions}
                              onChange={(val) =>
                                updateCharacter(idx, {
                                  speaker: val,
                                  voiceSource: val ? "preset" : "auto",
                                })
                              }
                            />
                          </div>
                          <button
                            type="button"
                            className="wf-slot-icon-btn is-danger"
                            disabled={runtime.isPreset}
                            aria-label={t("wfVoiceRemoveChar")}
                            title={t("wfVoiceRemoveChar")}
                            onClick={() => removeCharacter(idx)}
                          >
                            <Trash2 size={11} strokeWidth={1.85} aria-hidden="true" />
                          </button>
                        </div>
                        {!charSpeaker ? (
                          <input
                            type="text"
                            className="wf-input-sm"
                            value={char.instruct}
                            placeholder={t("wfVoiceCharInstructPlaceholder")}
                            aria-label={t("wfVoiceCharInstructPlaceholder")}
                            disabled={runtime.isPreset}
                            onChange={(e) => updateCharacter(idx, { instruct: e.target.value })}
                          />
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>

            <div className="wf-field">
              <div className="row-between">
                <label>{t("wfVoiceLinesLabel")}</label>
                <button
                  type="button"
                  className="btn btn-xs"
                  data-wf-voice-add-line="true"
                  disabled={runtime.isPreset || lines.length >= 100}
                  onClick={addLine}
                >
                  <Plus size={11} strokeWidth={2} aria-hidden="true" />
                  <span>{t("wfVoiceAddLine")}</span>
                </button>
              </div>
              {lines.length > 0 ? (
                <div
                  className="wf-voice-list nowheel"
                  data-wf-voice-line-list="true"
                  onWheel={(e) => e.stopPropagation()}
                >
                  {lines.map((line, idx) => {
                    const charOptions = characters.map((c) => ({
                      value: c.id,
                      label: c.name || c.id,
                    }));
                    const hasMatchingChar = charOptions.some(
                      (o) => o.value === line.character || o.label === line.character
                    );
                    const resolvedValue =
                      charOptions.find((o) => o.value === line.character)?.value ||
                      charOptions.find((o) => o.label === line.character)?.value ||
                      line.character ||
                      "S1";
                    if (!hasMatchingChar && resolvedValue) {
                      charOptions.unshift({ value: resolvedValue, label: resolvedValue });
                    }
                    return (
                      <div
                        key={idx}
                        className="wf-voice-item-row"
                        data-wf-voice-line-row={String(idx)}
                      >
                        <div className="wf-voice-item-head">
                          <input
                            type="number"
                            className="wf-input-sm wf-voice-clip-input tabular-nums"
                            min={1}
                            max={100}
                            value={line.clipIndex}
                            placeholder={t("wfVoiceLineClipPlaceholder")}
                            aria-label={`${t("wfVoiceLineClipPlaceholder")} ${idx + 1}`}
                            disabled={runtime.isPreset}
                            onChange={(e) => {
                              const parsed = Math.trunc(Number(e.target.value));
                              const clamped = Number.isFinite(parsed)
                                ? Math.max(1, Math.min(100, parsed))
                                : 1;
                              updateLine(idx, { clipIndex: clamped });
                            }}
                          />
                          <div className="wf-voice-char-select">
                            <ThemedSelect
                              value={resolvedValue}
                              ariaLabel={t("wfVoiceCharactersLabel")}
                              disabled={runtime.isPreset}
                              options={charOptions}
                              onChange={(val) => updateLine(idx, { character: val })}
                            />
                          </div>
                          <button
                            type="button"
                            className="wf-slot-icon-btn is-danger"
                            disabled={runtime.isPreset}
                            aria-label={t("wfVoiceRemoveLine")}
                            title={t("wfVoiceRemoveLine")}
                            onClick={() => removeLine(idx)}
                          >
                            <Trash2 size={11} strokeWidth={1.85} aria-hidden="true" />
                          </button>
                        </div>
                        <input
                          type="text"
                          className="wf-input-sm"
                          value={line.text}
                          placeholder={t("wfVoiceLineTextPlaceholder")}
                          aria-label={t("wfVoiceLineTextPlaceholder")}
                          disabled={runtime.isPreset}
                          onChange={(e) => updateLine(idx, { text: e.target.value })}
                        />
                        <input
                          type="text"
                          className="wf-input-sm"
                          data-wf-voice-line-instruct={String(idx)}
                          value={line.instruct || ""}
                          placeholder={t("wfVoiceLineInstructPlaceholder")}
                          aria-label={t("wfVoiceLineInstructPlaceholder")}
                          disabled={runtime.isPreset}
                          onChange={(e) => updateLine(idx, { instruct: e.target.value })}
                        />
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </>
        )}

        <div className="wf-field">
          <div className="row-between">
            <label>{t("wfVoiceSpeedLabel")}</label>
            <span className="wf-mini-label tabular-nums">{speed.toFixed(1)}x</span>
          </div>
          <input
            type="range"
            className="flow-range-slider"
            data-wf-voice-field="speed"
            min={0.5}
            max={2.0}
            step={0.1}
            value={speed}
            disabled={runtime.isPreset}
            aria-label={t("wfVoiceSpeedLabel")}
            onChange={(e) => {
              const nextSpeed = Math.max(
                0.5,
                Math.min(2.0, Math.round((Number(e.target.value) || 1.0) * 10) / 10)
              );
              runtime.onUpdateNodeConfig(id, (prev) => ({ ...prev, speed: nextSpeed }));
            }}
          />
        </div>

        <div className="wf-voice-check-row">
          <label className="wf-checkbox-row">
            <input
              type="checkbox"
              data-wf-voice-field="generateSubtitles"
              checked={generateSubtitles}
              disabled={runtime.isPreset}
              onChange={(e) => {
                const checked = e.target.checked;
                runtime.onUpdateNodeConfig(id, (prev) => ({
                  ...prev,
                  generateSubtitles: checked,
                }));
              }}
            />
            <span>{t("wfVoiceGenSubtitles")}</span>
          </label>
          {mode === "script" ? (
            <label className="wf-checkbox-row">
              <input
                type="checkbox"
                data-wf-voice-field="fitToClipSlot"
                checked={fitToClipSlot}
                disabled={runtime.isPreset}
                onChange={(e) => {
                  const checked = e.target.checked;
                  runtime.onUpdateNodeConfig(id, (prev) => ({
                    ...prev,
                    fitToClipSlot: checked,
                  }));
                }}
              />
              <span>{t("wfVoiceFitClipSlot")}</span>
            </label>
          ) : null}
        </div>

        <div className="wf-field">
          <label>{t("wfSeedLabel")}</label>
          <div className="wf-seed-row">
            <input
              type="number"
              className="wf-input-sm"
              min={0}
              max={VOICE_GEN_MAX_SEED}
              value={seedVal}
              placeholder={t("wfSeedPlaceholder")}
              disabled={runtime.isPreset || isRunning}
              onChange={(e) => {
                const raw = e.target.value.trim();
                const parsed = raw === "" ? null : Math.trunc(Number(raw));
                const clamped =
                  parsed !== null && Number.isFinite(parsed)
                    ? Math.max(0, Math.min(VOICE_GEN_MAX_SEED, parsed))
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
      </div>

      {outAudio || srtCueCount > 0 ? (
        <div className="wf-output-preview nodrag nopan" title={outAudio || undefined}>
          {outAudio ? (
            audioSrc ? (
              <audio controls preload="metadata" className="wf-audio-player" src={audioSrc} />
            ) : (
              <div className="wf-concat-slot-row">
                <Music size={11} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
                <span className="wf-concat-slot-name">{basenameOf(outAudio)}</span>
              </div>
            )
          ) : null}
          {srtCueCount > 0 ? (
            <div className="wf-concat-slot-row" data-wf-voice-srt-count={String(srtCueCount)}>
              <FileText size={11} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span className="wf-concat-slot-name tabular-nums">
                {t("wfVoiceSrtReady", { n: srtCueCount })}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </WorkflowNodeShell>
  );
};
