import * as React from "react";
import {
  Activity,
  Clapperboard,
  Copy,
  Music,
  Send,
  Sparkles,
  Video,
  X,
} from "lucide-react";
import { cn } from "../../lib/cn";
import { translate, useI18n, type I18nKey } from "../../lib/i18n";
import type { UiLanguage } from "../../lib/studio-types";
import { Dialog } from "../ui/dialog";

export type DirectorProjectType =
  | "anime_short"
  | "music_mv"
  | "motion_transfer"
  | "cinematic_short";

export type DirectorAudioLang = "ja" | "zh" | "en" | "bgm_only";
export type DirectorVoiceMode = "qwen_tts" | "h3_native" | "bgm_only";

export interface AiDirectorRequest {
  projectType: DirectorProjectType;
  idea: string;
  style: string;
  durationSec: number; // 5 | 10 | 15 | 20
  audioLang: DirectorAudioLang;
  voiceMode: DirectorVoiceMode;
  upscale: boolean;
  keyframeFirst: boolean;
  burnSubtitles: boolean;
}

export interface AiDirectorModalProps {
  open: boolean;
  canSendMessage: boolean;
  busy?: boolean;
  onClose: () => void;
  onSubmit: (req: AiDirectorRequest) => Promise<boolean> | boolean;
}

interface ProjectTypeMeta {
  id: DirectorProjectType;
  titleKey: I18nKey;
  Icon: React.FC<{ size?: number; strokeWidth?: number; "aria-hidden"?: boolean }>;
  defaultStyleKey: StylePresetKey;
  defaultAudio: DirectorAudioLang;
  defaultVoiceMode: DirectorVoiceMode;
}

type StylePresetKey =
  | "kyoani_2d"
  | "shinkai_sky"
  | "live_35mm"
  | "cyberpunk_neon"
  | "ink_wash";

const STYLE_PRESETS: Array<{
  key: StylePresetKey;
  zh: string;
  en: string;
}> = [
  {
    key: "kyoani_2d",
    zh: "手绘日漫",
    en: "2D Hand-Drawn Anime",
  },
  {
    key: "shinkai_sky",
    zh: "新海诚电影光影",
    en: "Makoto Shinkai Light & Sky",
  },
  {
    key: "live_35mm",
    zh: "电影实拍 35mm 胶片",
    en: "Live-Action 35mm Cinema",
  },
  {
    key: "cyberpunk_neon",
    zh: "赛博朋克霓虹雨夜",
    en: "Cyberpunk Neon Rain",
  },
  {
    key: "ink_wash",
    zh: "水墨国风动画",
    en: "Chinese Ink Wash Anime",
  },
];

const PROJECT_TYPES: ProjectTypeMeta[] = [
  {
    id: "anime_short",
    titleKey: "aiDirectorTypeAnimeTitle",
    Icon: Sparkles,
    defaultStyleKey: "kyoani_2d",
    defaultAudio: "ja",
    defaultVoiceMode: "qwen_tts",
  },
  {
    id: "music_mv",
    titleKey: "aiDirectorTypeMvTitle",
    Icon: Music,
    defaultStyleKey: "cyberpunk_neon",
    defaultAudio: "bgm_only",
    defaultVoiceMode: "bgm_only",
  },
  {
    id: "motion_transfer",
    titleKey: "aiDirectorTypeMotionTitle",
    Icon: Activity,
    defaultStyleKey: "kyoani_2d",
    defaultAudio: "bgm_only",
    defaultVoiceMode: "bgm_only",
  },
  {
    id: "cinematic_short",
    titleKey: "aiDirectorTypeCinemaTitle",
    Icon: Video,
    defaultStyleKey: "live_35mm",
    defaultAudio: "zh",
    defaultVoiceMode: "qwen_tts",
  },
];

const IDEA_PLACEHOLDERS: Record<DirectorProjectType, { zh: string; en: string }> = {
  anime_short: {
    zh: "例如：雨后放学天台，少女撑伞递来热饮，夕阳破云而出并说出一句温柔告白…",
    en: "e.g. After-school rooftop in light rain: a girl shares warm tea as golden sunset breaks through the clouds…",
  },
  music_mv: {
    zh: "例如：128 BPM 电子摇滚少女乐队 MV，霓虹雨街奔跑接舞台高潮合唱…",
    en: "e.g. 128 BPM neon synth-rock girl band MV cutting from rain-soaked streets to a dazzling rooftop stage chorus…",
  },
  motion_transfer: {
    zh: "例如：用二次元银发剑士替换参考舞蹈视频主体，保持动作同步并融入樱花庭院光影…",
    en: "e.g. Swap the dancer in my reference video with a silver-haired anime swordswoman in a cherry-blossom courtyard…",
  },
  cinematic_short: {
    zh: "例如：深夜东京末班电车车厢，疲惫建筑师凝视窗外雨滴，车门打开迎来意外重逢…",
    en: "e.g. Late-night Tokyo last train: a weary architect watches rain on the window until the doors open to an unexpected reunion…",
  },
};

const STARTER_CHIPS: Record<DirectorProjectType, { zh: string[]; en: string[] }> = {
  anime_short: {
    zh: [
      "黄昏轻音部教室，白发贝斯手少女调音后笑着邀请大家开始排练",
      "夏夜神社祭典烟花下，黑长直少女回眸递出苹果糖并轻声道谢",
      "雪夜车站月台，戴围巾的少年少女在列车进站前匆忙挥手告别",
    ],
    en: [
      "Golden-hour music club room: a white-haired bassist tunes up and smiles to start rehearsal",
      "Summer festival fireworks: a girl turns back under lantern light holding a candy apple",
      "Snowy train platform at night: two friends wave goodbye as the express train rolls in",
    ],
  },
  music_mv: {
    zh: [
      "霓虹雨夜电音城市漫游，女主戴耳机穿梭涩谷十字路口随副歌变装",
      "青春校园摇滚 MV，夕阳天台四人乐队踩点快切 + 飘落纸飞机",
      "赛博未来虚拟歌姬演唱会，全息舞台光柱随 130 BPM 节拍律动",
    ],
    en: [
      "Neon rain synthpop night walk through Shibuya with outfit transitions on the chorus drop",
      "Youth rooftop rock band MV at sunset with beat-synced cuts and drifting paper planes",
      "Futuristic holographic idol concert with laser beams pulsing to a 130 BPM beat",
    ],
  },
  motion_transfer: {
    zh: [
      "把参考宅舞视频复刻到原创水手服动漫少女身上，背景为晴空海滨栈道",
      "用国风红衣侠女复刻参考武术招式视频，保留原节奏与竹林剑气光效",
      "用赛博机甲少女替换参考街舞视频人物，在霓虹地下车库完成齐舞",
    ],
    en: [
      "Transfer reference dance moves onto a sailor-uniform anime girl along a sunny seaside boardwalk",
      "Retarget martial arts video onto a crimson-robed wuxia heroine in a misty bamboo forest",
      "Swap a street dancer with a cybernetic anime heroine inside a neon-lit underground garage",
    ],
  },
  cinematic_short: {
    zh: [
      "35mm 胶片质感：雨夜重庆老巷面馆，独行侦探推门避雨并打开神秘牛皮纸袋",
      "科幻荒漠宇航员在沙尘暴间隙发现半埋的古老观测站，镜头缓推进入光束",
      "晨雾京都茶室，匠人专注点茶的微距特写，水汽与木格窗光影交错",
    ],
    en: [
      "35mm film noir: a detective steps into a misty alley noodle shop and opens a sealed dossier",
      "Sci-fi desert: an astronaut uncovers a half-buried observatory as dust settles into golden sunbeams",
      "Misty Kyoto tea room: macro shots of a tea master whisking matcha in warm morning light",
    ],
  },
};

const DURATION_OPTIONS = [5, 10, 15, 20] as const;

const AUDIO_OPTIONS: Array<{ id: DirectorAudioLang; labelKey: I18nKey }> = [
  { id: "ja", labelKey: "aiDirectorAudioJa" },
  { id: "zh", labelKey: "aiDirectorAudioZh" },
  { id: "en", labelKey: "aiDirectorAudioEn" },
  { id: "bgm_only", labelKey: "aiDirectorAudioBgm" },
];

const VOICE_MODE_OPTIONS: Array<{ id: DirectorVoiceMode; labelKey: I18nKey }> = [
  { id: "qwen_tts", labelKey: "aiDirectorVoiceQwenTts" },
  { id: "h3_native", labelKey: "aiDirectorVoiceH3Native" },
  { id: "bgm_only", labelKey: "aiDirectorVoiceBgmOnly" },
];

const PROJECT_TYPE_TITLE_KEY: Record<DirectorProjectType, I18nKey> = {
  anime_short: "aiDirectorTypeAnimeTitle",
  music_mv: "aiDirectorTypeMvTitle",
  motion_transfer: "aiDirectorTypeMotionTitle",
  cinematic_short: "aiDirectorTypeCinemaTitle",
};

const AUDIO_LABEL_KEY: Record<DirectorAudioLang, I18nKey> = {
  ja: "aiDirectorAudioJa",
  zh: "aiDirectorAudioZh",
  en: "aiDirectorAudioEn",
  bgm_only: "aiDirectorAudioBgm",
};

const VOICE_MODE_LABEL_KEY: Record<DirectorVoiceMode, I18nKey> = {
  qwen_tts: "aiDirectorVoiceQwenTts",
  h3_native: "aiDirectorVoiceH3Native",
  bgm_only: "aiDirectorVoiceBgmOnly",
};

function getStylePresetLabel(key: StylePresetKey, lang: UiLanguage): string {
  const item = STYLE_PRESETS.find((p) => p.key === key) || STYLE_PRESETS[0];
  return lang === "en" ? item.en : item.zh;
}

function getDefaultStyleKeyForType(type: DirectorProjectType): StylePresetKey {
  const meta = PROJECT_TYPES.find((p) => p.id === type) || PROJECT_TYPES[0];
  return meta.defaultStyleKey;
}

function getDefaultAudioForType(type: DirectorProjectType): DirectorAudioLang {
  const meta = PROJECT_TYPES.find((p) => p.id === type) || PROJECT_TYPES[0];
  return meta.defaultAudio;
}

function getDefaultVoiceModeForType(type: DirectorProjectType): DirectorVoiceMode {
  const meta = PROJECT_TYPES.find((p) => p.id === type) || PROJECT_TYPES[0];
  return meta.defaultVoiceMode;
}

export function buildAiDirectorMessage(
  req: AiDirectorRequest,
  opts: { lang: UiLanguage }
): string {
  const isEn = opts.lang === "en";
  const segments = Math.max(1, Math.round(req.durationSec / 5));
  const typeLabel = translate(opts.lang, PROJECT_TYPE_TITLE_KEY[req.projectType]);
  const audioLabel = translate(opts.lang, AUDIO_LABEL_KEY[req.audioLang]);
  const voiceModeLabel = translate(opts.lang, VOICE_MODE_LABEL_KEY[req.voiceMode]);
  const cleanIdea = req.idea.trim();
  const cleanStyle =
    req.style.trim() ||
    (isEn ? "Auto-matched to idea" : "由导演根据创意自动匹配");

  const durationLine = isEn
    ? segments === 1
      ? `Target Duration: ${req.durationSec}s (single 5s window)`
      : `Target Duration: ${req.durationSec}s (recommended ${segments}×5s single-window clips)`
    : segments === 1
      ? `目标时长: ${req.durationSec}s (1×5s 单窗直出)`
      : `目标时长: ${req.durationSec}s (推荐 ${segments}×5s 单窗分段拼接)`;

  const lines = isEn
    ? [
        "[google-flow-action:director]",
        `Project Type: ${typeLabel} (${req.projectType})`,
        `Core Idea: ${cleanIdea}`,
        `Visual Style: ${cleanStyle}`,
        durationLine,
        `Dialogue & Audio: ${audioLabel} (${req.audioLang})`,
        `Voice Mode: ${voiceModeLabel} (${req.voiceMode})`,
        `1080p Upscale: ${req.upscale ? "Yes (video_upscale)" : "No"}`,
        `Keyframe First: ${req.keyframeFirst ? "Yes (FL2VA)" : "No"}`,
        `Burn Subtitles: ${req.burnSubtitles ? "Yes (SRT/ASS)" : "No"}`,
      ]
    : [
        "[google-flow-action:director]",
        `片型: ${typeLabel} (${req.projectType})`,
        `核心创意: ${cleanIdea}`,
        `画风锁定: ${cleanStyle}`,
        durationLine,
        `对白与音频: ${audioLabel} (${req.audioLang})`,
        `配音方式: ${voiceModeLabel} (${req.voiceMode})`,
        `1080p 超分: ${req.upscale ? "是 (video_upscale)" : "否"}`,
        `关键帧先行: ${req.keyframeFirst ? "是 (FL2VA)" : "否"}`,
        `烧录字幕: ${req.burnSubtitles ? "是 (SRT/ASS)" : "否"}`,
      ];

  return lines.join("\n");
}

export const AiDirectorModal: React.FC<AiDirectorModalProps> = ({
  open,
  canSendMessage,
  busy: externalBusy = false,
  onClose,
  onSubmit,
}) => {
  const { t, lang } = useI18n();
  const [projectType, setProjectType] = React.useState<DirectorProjectType>("anime_short");
  const [idea, setIdea] = React.useState("");
  const [selectedStylePresetKey, setSelectedStylePresetKey] =
    React.useState<StylePresetKey | null>("kyoani_2d");
  const [style, setStyle] = React.useState(() => getStylePresetLabel("kyoani_2d", lang));
  const [styleTouched, setStyleTouched] = React.useState(false);
  const [durationSec, setDurationSec] = React.useState<number>(15);
  const [audioLang, setAudioLang] = React.useState<DirectorAudioLang>("ja");
  const [audioTouched, setAudioTouched] = React.useState(false);
  const [voiceMode, setVoiceMode] = React.useState<DirectorVoiceMode>("qwen_tts");
  const [voiceModeTouched, setVoiceModeTouched] = React.useState(false);
  const [upscale, setUpscale] = React.useState(false);
  const [keyframeFirst, setKeyframeFirst] = React.useState(false);
  const [burnSubtitles, setBurnSubtitles] = React.useState(false);
  const [localBusy, setLocalBusy] = React.useState(false);
  const busyRef = React.useRef(false);
  const ideaRef = React.useRef<HTMLTextAreaElement | null>(null);

  const isBusy = localBusy || externalBusy;

  // Keep preset-backed style label synchronized when language toggles
  React.useEffect(() => {
    if (selectedStylePresetKey !== null) {
      setStyle(getStylePresetLabel(selectedStylePresetKey, lang));
    }
  }, [lang, selectedStylePresetKey]);

  // Reset local busy guard when modal closes
  React.useEffect(() => {
    if (!open) {
      busyRef.current = false;
      setLocalBusy(false);
    }
  }, [open]);

  const handleSelectProjectType = React.useCallback(
    (nextType: DirectorProjectType) => {
      setProjectType(nextType);
      if (!styleTouched) {
        const defaultKey = getDefaultStyleKeyForType(nextType);
        setSelectedStylePresetKey(defaultKey);
        setStyle(getStylePresetLabel(defaultKey, lang));
      }
      if (!audioTouched) {
        setAudioLang(getDefaultAudioForType(nextType));
      }
      if (!voiceModeTouched) {
        setVoiceMode(getDefaultVoiceModeForType(nextType));
      }
    },
    [audioTouched, lang, styleTouched, voiceModeTouched]
  );

  const handleSubmit = React.useCallback(async () => {
    const cleanIdea = idea.trim();
    if (!cleanIdea || busyRef.current || externalBusy) return;
    busyRef.current = true;
    setLocalBusy(true);
    try {
      const ok = await onSubmit({
        projectType,
        idea: cleanIdea,
        style: style.trim(),
        durationSec,
        audioLang,
        voiceMode,
        upscale,
        keyframeFirst,
        burnSubtitles,
      });
      if (ok) {
        onClose();
      }
    } catch {
      // Errors are surfaced via onSubmit's toast; swallow here to prevent unhandled rejections
    } finally {
      busyRef.current = false;
      setLocalBusy(false);
    }
  }, [
    audioLang,
    burnSubtitles,
    durationSec,
    externalBusy,
    idea,
    keyframeFirst,
    onClose,
    onSubmit,
    projectType,
    style,
    upscale,
    voiceMode,
  ]);

  const starters = lang === "en" ? STARTER_CHIPS[projectType].en : STARTER_CHIPS[projectType].zh;
  const placeholder =
    lang === "en" ? IDEA_PLACEHOLDERS[projectType].en : IDEA_PLACEHOLDERS[projectType].zh;

  return (
    <Dialog
      open={open}
      onClose={isBusy ? undefined : onClose}
      backdropId="ai-director-backdrop"
      modalId="ai-director-modal"
      topLayer
      zIndex={115}
      className="ai-director-dialog"
      ariaLabel={t("aiDirectorTitle")}
      initialFocusRef={ideaRef}
    >
      <div className="modal-header ai-director-header">
        <div className="ai-director-header-text">
          <h2 className="modal-title ai-director-title">
            <Clapperboard size={15} strokeWidth={1.9} aria-hidden="true" />
            <span>{t("aiDirectorTitle")}</span>
          </h2>
        </div>
        <button
          className="modal-close-btn"
          id="btn-close-ai-director"
          type="button"
          title={t("close")}
          aria-label={t("close")}
          disabled={isBusy}
          onClick={onClose}
        >
          <X size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      <div className="modal-body ai-director-body">
        {/* Project Type 2x2 Cards */}
        <div className="ai-director-section">
          <div className="ai-director-section-label">{t("aiDirectorProjectTypeLabel")}</div>
          <div
            className="ai-director-type-grid"
            role="group"
            aria-label={t("aiDirectorProjectTypeLabel")}
          >
            {PROJECT_TYPES.map(({ id, titleKey, Icon }) => {
              const active = projectType === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  data-director-type={id}
                  className={cn("ai-director-type-card", active && "active")}
                  disabled={isBusy}
                  onClick={() => handleSelectProjectType(id)}
                >
                  <Icon size={15} strokeWidth={1.9} aria-hidden={true} />
                  <span className="ai-director-type-title">{t(titleKey)}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Core Idea + Starter Chips */}
        <div className="ai-director-section">
          <label className="ai-director-section-label" htmlFor="ai-director-idea">
            {t("aiDirectorIdeaLabel")}
          </label>
          <textarea
            ref={ideaRef}
            id="ai-director-idea"
            className="studio-textarea ai-director-idea-input"
            rows={3}
            value={idea}
            placeholder={placeholder}
            disabled={isBusy}
            onChange={(e) => setIdea(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />
          <div className="ai-director-starters" aria-label={t("aiDirectorStartersLabel")}>
            <span className="ai-director-starters-prefix">{t("aiDirectorStartersLabel")}</span>
            {starters.map((text, idx) => (
              <button
                key={`${projectType}-${idx}`}
                type="button"
                className="ai-director-chip"
                data-director-starter={String(idx)}
                disabled={isBusy}
                title={text}
                onClick={() => {
                  setIdea(text);
                  ideaRef.current?.focus();
                }}
              >
                {text}
              </button>
            ))}
          </div>
        </div>

        {/* Visual Style */}
        <div className="ai-director-section">
          <label className="ai-director-section-label" htmlFor="ai-director-style">
            {t("aiDirectorStyleLabel")}
          </label>
          <input
            id="ai-director-style"
            type="text"
            className="studio-input"
            value={style}
            placeholder={t("aiDirectorStylePlaceholder")}
            disabled={isBusy}
            onChange={(e) => {
              setStyle(e.target.value);
              setStyleTouched(true);
              setSelectedStylePresetKey(null);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />
          <div className="ai-director-chip-row">
            {STYLE_PRESETS.map((preset) => {
              const label = lang === "en" ? preset.en : preset.zh;
              const active =
                selectedStylePresetKey !== null
                  ? selectedStylePresetKey === preset.key
                  : style.trim() === label;
              return (
                <button
                  key={preset.key}
                  type="button"
                  className={cn("ai-director-pill-chip", active && "active")}
                  data-director-style={preset.key}
                  aria-pressed={active}
                  disabled={isBusy}
                  onClick={() => {
                    setSelectedStylePresetKey(preset.key);
                    setStyle(label);
                    setStyleTouched(true);
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Duration & Audio Row */}
        <div className="ai-director-split-grid">
          <div className="ai-director-section">
            <div className="ai-director-section-label">{t("aiDirectorDurationLabel")}</div>
            <div className="ai-director-pill-group" role="group" aria-label={t("aiDirectorDurationLabel")}>
              {DURATION_OPTIONS.map((sec) => {
                const active = durationSec === sec;
                return (
                  <button
                    key={sec}
                    type="button"
                    className={cn("ai-director-pill", active && "active")}
                    data-director-duration={String(sec)}
                    aria-pressed={active}
                    disabled={isBusy}
                    onClick={() => setDurationSec(sec)}
                  >
                    <span className="tabular-nums">{sec}s</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="ai-director-section">
            <div className="ai-director-section-label">{t("aiDirectorAudioLabel")}</div>
            <div className="ai-director-pill-group" role="group" aria-label={t("aiDirectorAudioLabel")}>
              {AUDIO_OPTIONS.map((opt) => {
                const active = audioLang === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={cn("ai-director-pill", active && "active")}
                    data-director-audio={opt.id}
                    aria-pressed={active}
                    disabled={isBusy}
                    onClick={() => {
                      setAudioLang(opt.id);
                      setAudioTouched(true);
                      if (!voiceModeTouched) {
                        setVoiceMode(opt.id === "bgm_only" ? "bgm_only" : "qwen_tts");
                      }
                    }}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Voice Mode */}
        <div className="ai-director-section">
          <div className="ai-director-section-label">{t("aiDirectorVoiceModeLabel")}</div>
          <div
            className="ai-director-pill-group ai-director-pill-group-3"
            role="group"
            aria-label={t("aiDirectorVoiceModeLabel")}
          >
            {VOICE_MODE_OPTIONS.map((opt) => {
              const active = voiceMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={cn("ai-director-pill", active && "active")}
                  data-director-voice-mode={opt.id}
                  aria-pressed={active}
                  disabled={isBusy}
                  onClick={() => {
                    setVoiceMode(opt.id);
                    setVoiceModeTouched(true);
                  }}
                >
                  {t(opt.labelKey)}
                </button>
              );
            })}
          </div>
        </div>

        {/* Options Checkboxes */}
        <div className="ai-director-options">
          <label className="ai-director-checkbox" htmlFor="ai-director-upscale">
            <input
              id="ai-director-upscale"
              type="checkbox"
              checked={upscale}
              disabled={isBusy}
              onChange={(e) => setUpscale(e.target.checked)}
            />
            <span>{t("aiDirectorUpscaleLabel")}</span>
          </label>
          <label className="ai-director-checkbox" htmlFor="ai-director-keyframe-first">
            <input
              id="ai-director-keyframe-first"
              type="checkbox"
              checked={keyframeFirst}
              disabled={isBusy}
              onChange={(e) => setKeyframeFirst(e.target.checked)}
            />
            <span>{t("aiDirectorKeyframeFirstLabel")}</span>
          </label>
          <label className="ai-director-checkbox" htmlFor="ai-director-burn-subtitles">
            <input
              id="ai-director-burn-subtitles"
              type="checkbox"
              checked={burnSubtitles}
              disabled={isBusy}
              onChange={(e) => setBurnSubtitles(e.target.checked)}
            />
            <span>{t("aiDirectorBurnSubtitlesLabel")}</span>
          </label>
        </div>
      </div>

      <div className="modal-footer ai-director-footer">
        <button
          id="btn-ai-director-cancel"
          type="button"
          className="btn btn-sm"
          disabled={isBusy}
          onClick={onClose}
        >
          {t("cancel")}
        </button>
        <button
          id="btn-ai-director-submit"
          type="button"
          className="btn btn-sm btn-primary"
          disabled={!idea.trim() || isBusy}
          onClick={() => void handleSubmit()}
        >
          {canSendMessage ? (
            <Send size={13} strokeWidth={2} aria-hidden="true" />
          ) : (
            <Copy size={13} strokeWidth={2} aria-hidden="true" />
          )}
          <span>
            {isBusy
              ? t("aiDirectorSubmitSending")
              : canSendMessage
                ? t("aiDirectorSubmitSend")
                : t("aiDirectorSubmitCopy")}
          </span>
        </button>
      </div>
    </Dialog>
  );
};
