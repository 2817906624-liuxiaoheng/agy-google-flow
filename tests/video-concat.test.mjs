import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { FlowStoreError } from "../server/store.mjs";
import {
  buildConcatFilterComplex,
  concatVideos,
  escapeFfmpegFilterPath,
  parseVideoMetaFromFfmpegStderr,
  probeVideoMeta,
  resolveFfmpegBinary,
  srtToAss,
} from "../server/video-concat.mjs";

function makeTempDir(prefix = "flow-concat-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getAvailableFfmpeg() {
  const bin = resolveFfmpegBinary();
  try {
    execFileSync(bin, ["-version"], { stdio: "ignore", timeout: 5000 });
    return bin;
  } catch {
    return null;
  }
}

test("concatVideos validates input videoPaths and outputPath", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const v1 = path.join(dir, "v1.mp4");
  fs.writeFileSync(v1, "fake");

  await assert.rejects(
    () => concatVideos({ videoPaths: [v1], outputPath: path.join(dir, "out.mp4") }),
    (err) => err instanceof FlowStoreError && err.code === "INVALID_ARGUMENT"
  );

  await assert.rejects(
    () => concatVideos({ videoPaths: [v1, path.join(dir, "missing.mp4")], outputPath: path.join(dir, "out.mp4") }),
    (err) => err instanceof FlowStoreError && err.code === "NOT_FOUND"
  );
});

test("buildConcatFilterComplex builds normalized concat and xfade/acrossfade filter chains", () => {
  const metas = [
    { duration: 4.0, width: 1280, height: 720, hasAudio: true },
    { duration: 3.0, width: 1920, height: 1080, hasAudio: false },
    { duration: 5.0, width: 1280, height: 720, hasAudio: true },
  ];

  const hardCut = buildConcatFilterComplex(metas, { transition: "none", transitionDuration: 0.5 });
  assert.equal(hardCut.effectiveTransition, "none");
  assert.equal(hardCut.audioMap, "[aout]");
  assert.ok(hardCut.filterComplex.includes("anullsrc"));
  assert.ok(hardCut.filterComplex.includes("concat=n=3:v=1:a=1"));

  const fadePlan = buildConcatFilterComplex(metas, { transition: "fade", transitionDuration: 0.6 });
  assert.equal(fadePlan.effectiveTransition, "fade");
  assert.equal(fadePlan.effectiveDuration, 0.6);
  assert.ok(fadePlan.filterComplex.includes("xfade=transition=fade:duration=0.600:offset=3.400"));
  assert.ok(fadePlan.filterComplex.includes("xfade=transition=fade:duration=0.600:offset=5.800"));
  assert.ok(fadePlan.filterComplex.includes("acrossfade=d=0.600"));

  // Very short clip clamps transition duration to <= 40% of min duration
  const shortFade = buildConcatFilterComplex(
    [
      { duration: 1.0, width: 640, height: 360, hasAudio: false },
      { duration: 1.0, width: 640, height: 360, hasAudio: false },
    ],
    { transition: "fadeblack", transitionDuration: 1.5 }
  );
  assert.equal(shortFade.effectiveTransition, "fadeblack");
  assert.equal(shortFade.effectiveDuration, 0.4);
  assert.equal(shortFade.audioMap, null);
  assert.ok(shortFade.filterComplex.includes("xfade=transition=fadeblack:duration=0.400:offset=0.600"));
});

test("concatVideos reports FFMPEG_NOT_FOUND on ENOENT and falls back to re-encode when stream copy fails", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const v1 = path.join(dir, "a.mp4");
  const v2 = path.join(dir, "b.mp4");
  const out = path.join(dir, "out.mp4");
  fs.writeFileSync(v1, "mp4a");
  fs.writeFileSync(v2, "mp4b");

  // 1. Missing ffmpeg -> FFMPEG_NOT_FOUND
  await assert.rejects(
    () =>
      concatVideos({
        videoPaths: [v1, v2],
        outputPath: out,
        execFileFn: (_cmd, _args, _opts, cb) => {
          const err = new Error("spawn ffmpeg ENOENT");
          err.code = "ENOENT";
          cb(err, "", "");
        },
      }),
    (err) => err instanceof FlowStoreError && err.code === "FFMPEG_NOT_FOUND"
  );

  // 2. Stream copy fails -> falls back to normalized re-encode and succeeds
  const ffmpegCalls = [];
  const res = await concatVideos({
    videoPaths: [v1, v2],
    outputPath: out,
    transition: "none",
    execFileFn: (cmd, args, _opts, cb) => {
      if (cmd === "ffprobe") {
        cb(
          null,
          JSON.stringify({
            format: { duration: "2.0" },
            streams: [{ codec_type: "video", width: 1280, height: 720, codec_name: "h264", pix_fmt: "yuv420p" }],
          }),
          ""
        );
        return;
      }
      ffmpegCalls.push(args);
      if (args.includes("copy")) {
        const err = new Error("codec mismatch");
        err.stderr = "Non-monotonous DTS";
        cb(err, "", "Non-monotonous DTS");
        return;
      }
      fs.writeFileSync(out, Buffer.from("reencoded-mp4-bytes"));
      cb(null, "", "");
    },
  });

  assert.equal(ffmpegCalls.length, 2);
  assert.equal(res.engine, "ffmpeg-reencode");
  assert.equal(res.clipCount, 2);
  assert.equal(fs.existsSync(out), true);
});

test("parseVideoMetaFromFfmpegStderr extracts duration, resolution, codec, pixel format, and audio", () => {
  const sample = [
    "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':",
    "  Duration: 00:00:08.24, start: 0.000000, bitrate: 1450 kb/s",
    "  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1280x720 [SAR 1:1 DAR 16:9], 1320 kb/s, 24 fps",
    "  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 128 kb/s",
  ].join("\n");
  const meta = parseVideoMetaFromFfmpegStderr(sample);
  assert.equal(meta.probed, true);
  assert.equal(meta.duration, 8.24);
  assert.equal(meta.width, 1280);
  assert.equal(meta.height, 720);
  assert.equal(meta.codec, "h264");
  assert.equal(meta.pixFmt, "yuv420p");
  assert.equal(meta.hasAudio, true);
});

test("concatVideos integrates with bundled/system ffmpeg (hard cut, fade & fadeblack transitions)", async (t) => {
  const ffmpegBin = getAvailableFfmpeg();
  if (!ffmpegBin) {
    t.skip("neither bundled ffmpeg-static nor system ffmpeg is available");
    return;
  }

  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const clip1 = path.join(dir, "clip1.mp4");
  const clip2 = path.join(dir, "clip2.mp4");
  execFileSync(
    ffmpegBin,
    ["-y", "-f", "lavfi", "-i", "color=c=red:s=320x180:d=1:r=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip1],
    { stdio: "ignore", timeout: 20000 }
  );
  execFileSync(
    ffmpegBin,
    ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x180:d=1:r=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip2],
    { stdio: "ignore", timeout: 20000 }
  );

  const outCut = path.join(dir, "merged_cut.mp4");
  const cutRes = await concatVideos({ videoPaths: [clip1, clip2], outputPath: outCut, transition: "none" });
  assert.equal(cutRes.clipCount, 2);
  assert.ok(fs.statSync(outCut).size > 1000);

  const outFade = path.join(dir, "merged_fade.mp4");
  const fadeRes = await concatVideos({
    videoPaths: [clip1, clip2],
    outputPath: outFade,
    transition: "fade",
    transitionDuration: 0.4,
  });
  assert.equal(fadeRes.transition, "fade");
  assert.equal(fadeRes.engine, "ffmpeg-fade");
  assert.ok(fs.statSync(outFade).size > 1000);

  const outBlack = path.join(dir, "merged_black.mp4");
  const blackRes = await concatVideos({
    videoPaths: [clip1, clip2],
    outputPath: outBlack,
    transition: "fadeblack",
    transitionDuration: 0.3,
  });
  assert.equal(blackRes.transition, "fadeblack");
  assert.equal(blackRes.engine, "ffmpeg-fadeblack");
  assert.ok(fs.statSync(outBlack).size > 1000);

  // Mix a generated BGM audio track with fade-out onto concatenated clips
  const bgmWav = path.join(dir, "bgm.wav");
  execFileSync(
    ffmpegBin,
    ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "pcm_s16le", bgmWav],
    { stdio: "ignore", timeout: 20000 }
  );
  const outBgm = path.join(dir, "merged_bgm.mp4");
  const bgmRes = await concatVideos({
    videoPaths: [clip1, clip2],
    outputPath: outBgm,
    transition: "fade",
    transitionDuration: 0.3,
    bgmPath: bgmWav,
    bgmVolume: 0.4,
    muteOriginalAudio: false,
    bgmFadeOut: 0.5,
  });
  assert.equal(bgmRes.clipCount, 2);
  assert.ok(fs.statSync(outBgm).size > 2000);
});

test("escapeFfmpegFilterPath and srtToAss handle Windows paths, control chars, CJK multiline cues, brace stripping, invalid timestamps, and ASS pass-through", () => {
  assert.equal(
    escapeFfmpegFilterPath("C:\\Users\\Alice's [Work]\\sub,1;2=a.ass"),
    "C\\:/Users/Alice'\\\\\\''s [Work]/sub,1;2=a.ass"
  );
  for (const badPath of ["C:\\a\nb.ass", "C:\\a\rb.ass", "C:\\a\0b.ass"]) {
    assert.throws(
      () => escapeFfmpegFilterPath(badPath),
      (err) => err instanceof FlowStoreError && err.code === "INVALID_ARGUMENT"
    );
  }

  // Empty, invalid, or false-positive lone [Events] SRT returns ""
  assert.equal(srtToAss(""), "");
  assert.equal(srtToAss("not a valid srt\njust plain text"), "");
  assert.equal(srtToAss("[Events]\nnot actually an ass dialogue"), "");

  // Existing ASS script passes through intact (BOM stripped)
  const rawAss = "\uFEFF[Script Info]\nScriptType: v4.00+\n[Events]\nDialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,Keep me";
  assert.equal(srtToAss(rawAss).startsWith("[Script Info]"), true);
  assert.ok(srtToAss(rawAss).includes("Keep me"));

  // Minimal [Events] + Dialogue: ASS also passes through
  const eventsAss = "[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Minimal ASS";
  assert.equal(srtToAss(eventsAss), eventsAss);

  // SRT with BOM, CRLF, comma & dot ms separators, CJK multiline, ASS brace injection, and invalid/reversed cues
  const rawSrt = [
    "\uFEFF1",
    "00:00:00,250 --> 00:00:01,750",
    "{\\pos(0,0)}第一行中文台词",
    "Second line English {italic}",
    "",
    "2",
    "00:65:00,000 --> 00:65:02,000",
    "Out-of-range minutes must be skipped",
    "",
    "3",
    "00:00:05,000 --> 00:00:03,000",
    "Reversed timestamp must be skipped",
    "",
    "4",
    "00:00:04,000 --> 00:00:04,000",
    "Zero-duration cue must be skipped",
    "",
    "5",
    "00:00:02.05 --> 00:00:03.5",
    "夜风拂过霓虹街角",
  ].join("\r\n");

  const ass = srtToAss(rawSrt, { width: 1920, height: 1080 });
  assert.ok(ass.includes("[Script Info]"));
  assert.ok(ass.includes("PlayResX: 1920"));
  assert.ok(ass.includes("PlayResY: 1080"));
  assert.ok(ass.includes("Style: Default,Microsoft YaHei,56,&H00FFFFFF"));
  assert.ok(ass.includes("Dialogue: 0,0:00:00.25,0:00:01.75,Default,,0,0,0,,\\pos(0,0)第一行中文台词\\NSecond line English italic"));
  assert.ok(ass.includes("Dialogue: 0,0:00:02.05,0:00:03.50,Default,,0,0,0,,夜风拂过霓虹街角"));
  assert.equal(ass.includes("Out-of-range"), false);
  assert.equal(ass.includes("Reversed timestamp"), false);
  assert.equal(ass.includes("Zero-duration"), false);
  const dialogueLines = ass.split("\n").filter((l) => l.startsWith("Dialogue:"));
  assert.equal(dialogueLines.length, 2);
  for (const line of dialogueLines) {
    assert.equal(line.includes("{"), false, "Dialogue line must not contain raw '{'");
    assert.equal(line.includes("}"), false, "Dialogue line must not contain raw '}'");
  }
});

test("buildConcatFilterComplex wires loudnorm (only real audio), sidechaincompress ducking, and ASS burn-in", () => {
  const metas = [
    { duration: 3.0, width: 1280, height: 720, hasAudio: true },
    { duration: 3.0, width: 1280, height: 720, hasAudio: false },
  ];

  const plan = buildConcatFilterComplex(metas, {
    transition: "none",
    hasBgm: true,
    bgmVolume: 0.4,
    muteOriginalAudio: false,
    loudnessNormalize: true,
    bgmDucking: true,
    assFilePath: "C:\\temp\\sub.ass",
  });

  // Only clip 0 has real audio -> loudnorm applied to [0:a], NOT to anullsrc
  const segments = plan.filterComplex.split(";");
  const clip0Audio = segments.find((s) => s.startsWith("[0:a]"));
  const clip1Silent = segments.find((s) => s.startsWith("anullsrc="));
  assert.ok(clip0Audio && clip0Audio.includes(",loudnorm=I=-16:TP=-1.5:LRA=11"));
  assert.ok(clip1Silent && !clip1Silent.includes("loudnorm"));

  // Sidechain ducking + limiter
  assert.ok(plan.filterComplex.includes("[aorig]asplit=2[aorig_mix][aorig_sc]"));
  assert.ok(
    plan.filterComplex.includes(
      "[abgm][aorig_sc]sidechaincompress=threshold=0.04:ratio=6:attack=30:release=350[abgm_duck]"
    )
  );
  assert.ok(
    plan.filterComplex.includes(
      "[aorig_mix][abgm_duck]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]"
    )
  );

  // ASS subtitle burn-in on final video stream uses explicit filename= option
  assert.ok(plan.filterComplex.includes("[vpre_sub]ass=filename='C\\:/temp/sub.ass'[vout]"));

  // Single-clip + subtitles also routes through ass filter
  const singlePlan = buildConcatFilterComplex(
    [{ duration: 2.0, width: 640, height: 360, hasAudio: false }],
    { assFilePath: "C:\\temp\\one.ass" }
  );
  assert.ok(singlePlan.filterComplex.includes("[vpre_sub]ass=filename='C\\:/temp/one.ass'[vout]"));
});

test("concatVideos real FFmpeg integration: loudnessNormalize, bgmDucking, and CJK/EN subtitle burn-in", async (t) => {
  const ffmpegBin = getAvailableFfmpeg();
  if (!ffmpegBin) {
    t.skip("neither bundled ffmpeg-static nor system ffmpeg is available");
    return;
  }

  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Helper that reliably captures ffmpeg stderr (ffmpeg writes volumedetect stats to stderr even on exit 0)
  const { spawnSync } = await import("node:child_process");
  const getMeanVolumeDb = (filePath, audioFilter = "volumedetect") => {
    const proc = spawnSync(
      ffmpegBin,
      ["-hide_banner", "-i", filePath, "-af", audioFilter, "-f", "null", "-"],
      { encoding: "utf8", timeout: 20000 }
    );
    assert.equal(proc.status, 0, `volumedetect failed: ${proc.stderr}`);
    const m = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i.exec(proc.stderr || "");
    assert.ok(m, `Could not parse mean_volume from: ${proc.stderr}`);
    return Number(m[1]);
  };

  // 1. Loudness Normalization: loud clip (0.9) + quiet clip (0.04) converge closely
  const loudClip = path.join(dir, "loud.mp4");
  const quietClip = path.join(dir, "quiet.mp4");
  execFileSync(
    ffmpegBin,
    [
      "-y",
      "-f", "lavfi", "-i", "color=c=black:s=320x180:d=2:r=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-af", "volume=0.9",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
      loudClip,
    ],
    { stdio: "ignore", timeout: 20000 }
  );
  execFileSync(
    ffmpegBin,
    [
      "-y",
      "-f", "lavfi", "-i", "color=c=navy:s=320x180:d=2:r=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-af", "volume=0.04",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
      quietClip,
    ],
    { stdio: "ignore", timeout: 20000 }
  );

  const rawDiffDb = Math.abs(getMeanVolumeDb(loudClip) - getMeanVolumeDb(quietClip));
  assert.ok(rawDiffDb > 18, `Expected large initial loudness gap (>18 dB), got ${rawDiffDb}`);

  const outLoudnorm = path.join(dir, "out_loudnorm.mp4");
  const loudRes = await concatVideos({
    videoPaths: [loudClip, quietClip],
    outputPath: outLoudnorm,
    loudnessNormalize: true,
  });
  assert.equal(loudRes.engine, "ffmpeg-reencode");
  const loudMeta = await probeVideoMeta(outLoudnorm);
  assert.equal(loudMeta.hasAudio, true);
  const firstHalfDb = getMeanVolumeDb(outLoudnorm, "atrim=0.2:1.8,volumedetect");
  const secondHalfDb = getMeanVolumeDb(outLoudnorm, "atrim=2.2:3.8,volumedetect");
  const normDiffDb = Math.abs(firstHalfDb - secondHalfDb);
  assert.ok(
    normDiffDb < 4.0,
    `Expected loudnessNormalize to balance clips within 4 dB (got ${firstHalfDb} dB vs ${secondHalfDb} dB, diff ${normDiffDb.toFixed(2)} dB)`
  );

  // 2. BGM Sidechain Ducking: speech burst (0..1.5s @ 3500Hz) + silence (1.5..3.5s) mixed with continuous 200Hz BGM
  const speechClip = path.join(dir, "speech_burst.mp4");
  const bgmTone = path.join(dir, "bgm_200hz.wav");
  execFileSync(
    ffmpegBin,
    [
      "-y",
      "-f", "lavfi", "-i", "color=c=darkslategray:s=320x180:d=3.5:r=24",
      "-f", "lavfi", "-i", "sine=frequency=3500:duration=1.5",
      "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100:d=2.0",
      "-filter_complex", "[1:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=6.0[s1];[2:a]atrim=0:2.0,asetpts=PTS-STARTPTS[s2];[s1][s2]concat=n=2:v=0:a=1[a]",
      "-map", "0:v", "-map", "[a]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
      speechClip,
    ],
    { stdio: "ignore", timeout: 20000 }
  );
  execFileSync(
    ffmpegBin,
    ["-y", "-f", "lavfi", "-i", "sine=frequency=200:duration=4", "-af", "volume=4.0", "-c:a", "pcm_s16le", bgmTone],
    { stdio: "ignore", timeout: 20000 }
  );

  const outNoDuck = path.join(dir, "out_noduck.mp4");
  const outDuck = path.join(dir, "out_duck.mp4");
  await concatVideos({
    videoPaths: [speechClip],
    outputPath: outNoDuck,
    bgmPath: bgmTone,
    bgmVolume: 0.6,
    bgmFadeOut: 0,
    bgmDucking: false,
  });
  await concatVideos({
    videoPaths: [speechClip],
    outputPath: outDuck,
    bgmPath: bgmTone,
    bgmVolume: 0.6,
    bgmFadeOut: 0,
    bgmDucking: true,
  });

  // Steep cascaded lowpass isolates the 200Hz BGM cleanly from the 3500Hz speech burst
  const bgmDuringSpeechUnducked = getMeanVolumeDb(
    outNoDuck,
    "atrim=0.3:1.3,lowpass=f=350,lowpass=f=350,volumedetect"
  );
  const bgmDuringSpeechDucked = getMeanVolumeDb(
    outDuck,
    "atrim=0.3:1.3,lowpass=f=350,lowpass=f=350,volumedetect"
  );
  const bgmDuringSilenceDucked = getMeanVolumeDb(
    outDuck,
    "atrim=2.3:3.2,lowpass=f=350,lowpass=f=350,volumedetect"
  );
  assert.ok(
    bgmDuringSpeechDucked < bgmDuringSpeechUnducked - 8.0,
    `Expected BGM ducking during speech (>8 dB attenuation): ducked=${bgmDuringSpeechDucked} dB vs unducked=${bgmDuringSpeechUnducked} dB`
  );
  assert.ok(
    bgmDuringSilenceDucked > bgmDuringSpeechDucked + 8.0,
    `Expected BGM to recover during silence: silence=${bgmDuringSilenceDucked} dB vs speech=${bgmDuringSpeechDucked} dB`
  );

  // 3. Subtitle burn-in: inline CJK + English SRT AND external .srt file, plus temp .ass cleanup check
  const beforeTmpSubs = new Set(
    fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("flow-sub-") && f.endsWith(".ass"))
  );
  const srtInline = [
    "1",
    "00:00:00,000 --> 00:00:02,000",
    "你好世界 Hello World",
    "",
  ].join("\n");

  const outInlineSub = path.join(dir, "out_inline_sub.mp4");
  const subRes = await concatVideos({
    videoPaths: [loudClip],
    outputPath: outInlineSub,
    subtitleText: srtInline,
  });
  assert.equal(subRes.clipCount, 1);
  assert.equal(subRes.engine, "ffmpeg-reencode");
  assert.ok(fs.statSync(outInlineSub).size > 1000);
  const subMeta = await probeVideoMeta(outInlineSub);
  assert.equal(subMeta.width, 320);
  assert.equal(subMeta.height, 180);

  const extSrtPath = path.join(dir, "dialogues.srt");
  fs.writeFileSync(extSrtPath, srtInline, "utf8");
  const outFileSub = path.join(dir, "out_file_sub.mp4");
  const fileSubRes = await concatVideos({
    videoPaths: [loudClip, quietClip],
    outputPath: outFileSub,
    subtitlePath: extSrtPath,
  });
  assert.equal(fileSubRes.clipCount, 2);
  assert.ok(fs.statSync(outFileSub).size > 1000);

  const afterTmpSubs = fs
    .readdirSync(os.tmpdir())
    .filter((f) => f.startsWith("flow-sub-") && f.endsWith(".ass") && !beforeTmpSubs.has(f));
  assert.deepEqual(afterTmpSubs, [], "Temporary flow-sub-*.ass files must be cleaned up");

  // 4. Real FFmpeg ASS burn-in with special chars (', [, ], ,, ;, =) in path + pixel luma verification
  const getMeanLuma = (filePath) => {
    const proc = spawnSync(
      ffmpegBin,
      ["-hide_banner", "-i", filePath, "-vf", "signalstats,metadata=print:file=-", "-frames:v", "5", "-f", "null", "-"],
      { encoding: "utf8", timeout: 20000 }
    );
    assert.equal(proc.status, 0, `signalstats failed: ${proc.stderr}`);
    const matches = [...(proc.stdout || "").matchAll(/lavfi\.signalstats\.YAVG=([0-9.]+)/g)];
    assert.ok(matches.length > 0, `Could not parse YAVG from: ${proc.stdout}`);
    return matches.reduce((sum, m) => sum + Number(m[1]), 0) / matches.length;
  };

  const specialSubPath = path.join(dir, "alice's [sub],1;2=test.ass");
  fs.writeFileSync(specialSubPath, srtToAss(srtInline, { width: 320, height: 180 }), "utf8");
  const specialPlan = buildConcatFilterComplex(
    [{ duration: 2.0, width: 320, height: 180, hasAudio: false }],
    { assFilePath: specialSubPath }
  );
  const outSpecialSub = path.join(dir, "out_special_sub.mp4");
  const specialProc = spawnSync(
    ffmpegBin,
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", loudClip,
      "-filter_complex", specialPlan.filterComplex,
      "-map", specialPlan.videoMap,
      "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
      outSpecialSub,
    ],
    { encoding: "utf8", timeout: 20000 }
  );
  assert.equal(specialProc.status, 0, `Special-char ASS path burn-in failed: ${specialProc.stderr}`);
  const plainBlackLuma = getMeanLuma(loudClip);
  const burnedSubLuma = getMeanLuma(outSpecialSub);
  assert.ok(
    burnedSubLuma > plainBlackLuma + 0.5,
    `Expected burned white subtitles to increase frame luma: burned=${burnedSubLuma} vs plain=${plainBlackLuma}`
  );

  // 5. Temp .ass cleanup on FFmpeg failure (corrupt input clip)
  const corruptClip = path.join(dir, "corrupt.mp4");
  fs.writeFileSync(corruptClip, "not-a-valid-mp4-stream");
  await assert.rejects(
    () =>
      concatVideos({
        videoPaths: [corruptClip],
        outputPath: path.join(dir, "corrupt_out.mp4"),
        subtitleText: srtInline,
      }),
    (err) => err instanceof FlowStoreError && err.code === "VIDEO_CONCAT_FAILED"
  );
  const afterFailTmpSubs = fs
    .readdirSync(os.tmpdir())
    .filter((f) => f.startsWith("flow-sub-") && f.endsWith(".ass") && !beforeTmpSubs.has(f));
  assert.deepEqual(afterFailTmpSubs, [], "Temporary flow-sub-*.ass must be cleaned up even when FFmpeg fails");

  // 6. Malformed/unparseable subtitleText or .srt file throws INVALID_ARGUMENT (never silently dropped)
  await assert.rejects(
    () =>
      concatVideos({
        videoPaths: [loudClip],
        outputPath: path.join(dir, "bad_sub_text.mp4"),
        subtitleText: "totally invalid subtitle garbage",
      }),
    (err) => err instanceof FlowStoreError && err.code === "INVALID_ARGUMENT"
  );
  const badSrtFile = path.join(dir, "bad.srt");
  fs.writeFileSync(badSrtFile, "1\n00:00:05,000 --> 00:00:02,000\nreversed only\n", "utf8");
  await assert.rejects(
    () =>
      concatVideos({
        videoPaths: [loudClip],
        outputPath: path.join(dir, "bad_sub_file.mp4"),
        subtitlePath: badSrtFile,
      }),
    (err) => err instanceof FlowStoreError && err.code === "INVALID_ARGUMENT"
  );

  // 7. bgmDucking=true with silent-only video clips + BGM succeeds cleanly, and loudnessNormalize=true on silent clips preserves stream copy
  const silent1 = path.join(dir, "silent1.mp4");
  const silent2 = path.join(dir, "silent2.mp4");
  execFileSync(
    ffmpegBin,
    ["-y", "-f", "lavfi", "-i", "color=c=green:s=320x180:d=1:r=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", silent1],
    { stdio: "ignore", timeout: 20000 }
  );
  execFileSync(
    ffmpegBin,
    ["-y", "-f", "lavfi", "-i", "color=c=purple:s=320x180:d=1:r=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", silent2],
    { stdio: "ignore", timeout: 20000 }
  );

  const outSilentDuck = path.join(dir, "out_silent_duck.mp4");
  const silentDuckRes = await concatVideos({
    videoPaths: [silent1, silent2],
    outputPath: outSilentDuck,
    bgmPath: bgmTone,
    bgmVolume: 0.4,
    bgmDucking: true,
  });
  assert.equal(silentDuckRes.clipCount, 2);
  assert.equal((await probeVideoMeta(outSilentDuck)).hasAudio, true);

  const outSilentLoudCopy = path.join(dir, "out_silent_loud_copy.mp4");
  const silentLoudRes = await concatVideos({
    videoPaths: [silent1, silent2],
    outputPath: outSilentLoudCopy,
    loudnessNormalize: true,
  });
  assert.equal(
    silentLoudRes.engine,
    "ffmpeg-copy",
    "Silent-only clips with loudnessNormalize=true should preserve lossless stream copy fast path"
  );
});

test("buildConcatFilterComplex 3-track voice_gen + originalAudio + BGM graph and real FFmpeg mastering", async (t) => {
  // 1. Unit checks for filter graph structure
  const metas = [
    { duration: 2.0, width: 640, height: 360, hasAudio: true },
    { duration: 2.0, width: 640, height: 360, hasAudio: true },
  ];

  // 3-track mix with bgmDucking + loudnessNormalize + originalAudioVolume=0.25
  const threeTrackPlan = buildConcatFilterComplex(metas, {
    transition: "none",
    hasVoice: true,
    voiceVolume: 1.1,
    hasBgm: true,
    bgmVolume: 0.35,
    muteOriginalAudio: false,
    originalAudioVolume: 0.25,
    bgmFadeOut: 0.5,
    loudnessNormalize: true,
    bgmDucking: true,
  });
  assert.equal(threeTrackPlan.totalVideoDuration, 4);
  assert.equal(threeTrackPlan.audioMap, "[aout]");
  const segs3 = threeTrackPlan.filterComplex.split(";");
  // Original audio gets volume=0.25 and NO loudnorm when hasVoice is true
  const orig0 = segs3.find((s) => s.startsWith("[0:a]"));
  assert.ok(orig0 && orig0.includes(",volume=0.25"), `Expected original audio volume=0.25, got: ${orig0}`);
  assert.ok(!orig0.includes("loudnorm"), `Original audio must not run loudnorm when hasVoice=true: ${orig0}`);
  // Voice gets input 2 ([2:a]), loudnorm, volume=1.10, apad + atrim=0:4.000
  const voiceSeg = segs3.find((s) => s.startsWith("[2:a]"));
  assert.ok(voiceSeg && voiceSeg.includes("loudnorm=I=-16:TP=-1.5:LRA=11"), `Expected voice loudnorm: ${voiceSeg}`);
  assert.ok(voiceSeg && voiceSeg.includes(",volume=1.10"), `Expected voice volume=1.10: ${voiceSeg}`);
  assert.ok(voiceSeg && voiceSeg.includes(",apad,atrim=0:4.000,asetpts=PTS-STARTPTS[avoice]"), `Expected voice pad+trim to 4.000: ${voiceSeg}`);
  // BGM is input 3 ([3:a]), ducked by [avoice_sc], and mixed with 3 inputs
  const bgmSeg = segs3.find((s) => s.startsWith("[3:a]"));
  assert.ok(bgmSeg && bgmSeg.includes("atrim=0:4.000"), `Expected BGM atrim=0:4.000: ${bgmSeg}`);
  assert.ok(threeTrackPlan.filterComplex.includes("[avoice]asplit=2[avoice_mix][avoice_sc]"));
  assert.ok(
    threeTrackPlan.filterComplex.includes(
      "[abgm][avoice_sc]sidechaincompress=threshold=0.04:ratio=6:attack=30:release=350[abgm_duck]"
    )
  );
  assert.ok(
    threeTrackPlan.filterComplex.includes(
      "[avoice_mix][aorig][abgm_duck]amix=inputs=3:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]"
    )
  );

  // 2. Real FFmpeg execution tests
  const ffmpegBin = getAvailableFfmpeg();
  if (!ffmpegBin) {
    t.skip("neither bundled ffmpeg-static nor system ffmpeg is available");
    return;
  }

  const dir = makeTempDir("flow-concat-3track-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { spawnSync } = await import("node:child_process");
  const getMeanVolumeDb = (filePath, audioFilter = "volumedetect") => {
    const proc = spawnSync(
      ffmpegBin,
      ["-hide_banner", "-i", filePath, "-af", audioFilter, "-f", "null", "-"],
      { encoding: "utf8", timeout: 20000 }
    );
    assert.equal(proc.status, 0, `volumedetect failed: ${proc.stderr}`);
    const m = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i.exec(proc.stderr || "");
    assert.ok(m, `Could not parse mean_volume from: ${proc.stderr}`);
    return Number(m[1]);
  };

  // Create two 2.0s clips with quiet original ambience (total 4.0s)
  const clipA = path.join(dir, "clipA.mp4");
  const clipB = path.join(dir, "clipB.mp4");
  for (const [outFile, color, freq] of [
    [clipA, "navy", 600],
    [clipB, "darkgreen", 650],
  ]) {
    execFileSync(
      ffmpegBin,
      [
        "-y",
        "-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=2:r=24`,
        "-f", "lavfi", "-i", `sine=frequency=${freq}:duration=2`,
        "-af", "volume=0.5",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
        outFile,
      ],
      { stdio: "ignore", timeout: 20000 }
    );
  }

  // Create a SHORTER 1.2s quiet voice track (should be padded to 4.0s, never truncating video!)
  const shortVoice = path.join(dir, "short_voice.wav");
  execFileSync(
    ffmpegBin,
    ["-y", "-f", "lavfi", "-i", "sine=frequency=2200:duration=1.2", "-af", "volume=0.08", "-c:a", "pcm_s16le", shortVoice],
    { stdio: "ignore", timeout: 20000 }
  );

  // Create a 2.5s BGM track (shorter than 4.0s too, looped via -stream_loop -1 and trimmed to 4.0s)
  const bgmWav = path.join(dir, "bgm.wav");
  execFileSync(
    ffmpegBin,
    ["-y", "-f", "lavfi", "-i", "sine=frequency=200:duration=2.5", "-af", "volume=0.8", "-c:a", "pcm_s16le", bgmWav],
    { stdio: "ignore", timeout: 20000 }
  );

  // Missing voicePath throws NOT_FOUND
  await assert.rejects(
    () =>
      concatVideos({
        videoPaths: [clipA, clipB],
        voicePath: path.join(dir, "nonexistent_voice.wav"),
        outputPath: path.join(dir, "missing_voice_out.mp4"),
      }),
    (err) => err instanceof FlowStoreError && err.code === "NOT_FOUND"
  );

  // Test A: 2 clips + shorter voicePath + muteOriginalAudio + bgmPath + loudnessNormalize + bgmDucking + subtitleText
  const outMastered = path.join(dir, "out_voice_bgm_sub.mp4");
  const srtText = [
    "1",
    "00:00:00,100 --> 00:00:01,200",
    "旁白：测试短配音不截断整片时长",
    "",
  ].join("\n");
  const masteredRes = await concatVideos({
    videoPaths: [clipA, clipB],
    outputPath: outMastered,
    muteOriginalAudio: true,
    voicePath: shortVoice,
    voiceVolume: 1.0,
    bgmPath: bgmWav,
    bgmVolume: 0.35,
    bgmFadeOut: 0.5,
    loudnessNormalize: true,
    bgmDucking: true,
    subtitleText: srtText,
  });
  assert.equal(masteredRes.clipCount, 2);
  assert.equal(masteredRes.engine, "ffmpeg-reencode");
  const masteredMeta = await probeVideoMeta(outMastered);
  assert.equal(masteredMeta.hasAudio, true);
  assert.ok(
    masteredMeta.duration !== null && masteredMeta.duration >= 3.85 && masteredMeta.duration <= 4.2,
    `Expected full ~4.0s output duration (NOT truncated by 1.2s voice), got ${masteredMeta.duration}s`
  );
  // Loudness normalized voice during 0.2..1.0s should be far louder than raw -25dB input
  const rawVoiceDb = getMeanVolumeDb(shortVoice);
  const masteredVoiceDb = getMeanVolumeDb(outMastered, "atrim=0.2:1.0,highpass=f=1000,volumedetect");
  assert.ok(
    masteredVoiceDb > rawVoiceDb + 4.0,
    `Expected loudnessNormalize to lift quiet voice: raw=${rawVoiceDb} dB vs mastered=${masteredVoiceDb} dB`
  );

  // Test B: 3-track mix (muteOriginalAudio: false, originalAudioVolume: 0.25, voicePath, bgmPath, bgmDucking: true)
  const outThreeTrack = path.join(dir, "out_three_track.mp4");
  const threeRes = await concatVideos({
    videoPaths: [clipA, clipB],
    outputPath: outThreeTrack,
    muteOriginalAudio: false,
    originalAudioVolume: 0.25,
    voicePath: shortVoice,
    voiceVolume: 1.0,
    bgmPath: bgmWav,
    bgmVolume: 0.35,
    bgmFadeOut: 0.5,
    loudnessNormalize: true,
    bgmDucking: true,
  });
  assert.equal(threeRes.clipCount, 2);
  const threeMeta = await probeVideoMeta(outThreeTrack);
  assert.equal(threeMeta.hasAudio, true);
  assert.ok(
    threeMeta.duration !== null && threeMeta.duration >= 3.85 && threeMeta.duration <= 4.2,
    `Expected 3-track output ~4.0s, got ${threeMeta.duration}s`
  );

  // Test C: Single clip + voicePath is allowed without error
  const outSingleVoice = path.join(dir, "out_single_voice.mp4");
  const singleRes = await concatVideos({
    videoPaths: [clipA],
    outputPath: outSingleVoice,
    muteOriginalAudio: true,
    voicePath: shortVoice,
  });
  assert.equal(singleRes.clipCount, 1);
  assert.equal(singleRes.engine, "ffmpeg-reencode");
  const singleMeta = await probeVideoMeta(outSingleVoice);
  assert.equal(singleMeta.hasAudio, true);
  assert.ok(
    singleMeta.duration !== null && singleMeta.duration >= 1.85 && singleMeta.duration <= 2.2,
    `Expected single clip + shorter voice to stay ~2.0s, got ${singleMeta.duration}s`
  );
});
