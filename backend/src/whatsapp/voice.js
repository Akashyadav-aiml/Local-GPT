// Voice-note transcoding for true WhatsApp PTT (push-to-talk) compatibility.
//
// Browsers (Chrome MediaRecorder) can only produce Opus inside a *WebM*
// container. WhatsApp voice notes require Opus inside an *Ogg* container
// (`audio/ogg; codecs=opus`). Sending the WebM bytes with an Ogg label is what
// makes WhatsApp show "something is wrong with the audio file" — the codec is
// right but the container is wrong. This module repackages WebM/Opus → Ogg/Opus
// (mono, voip profile, the same shape WhatsApp itself uses) and derives the
// `seconds` (duration) + `waveform` (64-byte amplitude array) metadata so the
// bubble renders as a native voice note (mic icon, waveform, duration, seek).
//
// ffmpeg comes from the bundled `ffmpeg-static` binary — no system install, and
// the same package ships a Linux binary for the VPS. Scoped to the voice send
// path only; nothing here touches text/media/queue/session logic.

import { spawn } from "child_process";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import crypto from "crypto";

import ffmpegPath from "ffmpeg-static";
import { getAudioDuration } from "@whiskeysockets/baileys";

import { logger } from "../util/logger.js";

// Number of amplitude buckets WhatsApp expects in audioMessage.waveform.
const WAVEFORM_SAMPLES = 64;

/**
 * Run the bundled ffmpeg with the given args. Resolves with stdout as a Buffer
 * (used for the PCM pipe path) or after the process exits (file output path).
 */
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    const out = [];
    const err = [];
    proc.stdout.on("data", (d) => out.push(d));
    proc.stderr.on("data", (d) => err.push(d));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) return resolve(Buffer.concat(out));
      reject(
        new Error(
          `ffmpeg exited ${code}: ${Buffer.concat(err).toString().slice(-400)}`
        )
      );
    });
  });
}

/**
 * Build the 64-sample, 0–100 amplitude waveform WhatsApp renders behind a
 * voice note. Decodes the source to raw mono PCM (8 kHz s16le is plenty for a
 * 64-bucket visual), then takes the RMS of each bucket and normalizes to the
 * loudest bucket. Returns undefined on failure — WhatsApp then draws its own
 * generic bars, so this is best-effort, never fatal.
 */
async function buildWaveform(inPath) {
  const pcm = await runFfmpeg([
    "-hide_banner", "-loglevel", "error",
    "-i", inPath,
    "-vn", "-ac", "1", "-ar", "8000",
    "-f", "s16le", "pipe:1",
  ]);
  if (!pcm || pcm.length < 2) return undefined;
  // Copy into a fresh, 2-byte-aligned ArrayBuffer (Node's pooled Buffers can
  // have an odd byteOffset, which Int16Array won't accept).
  const aligned = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.length & ~1));
  const samples = new Int16Array(aligned);
  if (samples.length === 0) return undefined;

  const per = Math.max(1, Math.floor(samples.length / WAVEFORM_SAMPLES));
  const rms = new Array(WAVEFORM_SAMPLES).fill(0);
  let peak = 1;
  for (let i = 0; i < WAVEFORM_SAMPLES; i++) {
    let sum = 0;
    let n = 0;
    const start = i * per;
    const end = Math.min(start + per, samples.length);
    for (let j = start; j < end; j++) {
      const v = samples[j];
      sum += v * v;
      n++;
    }
    const r = n ? Math.sqrt(sum / n) : 0;
    rms[i] = r;
    if (r > peak) peak = r;
  }
  const wf = new Uint8Array(WAVEFORM_SAMPLES);
  for (let i = 0; i < WAVEFORM_SAMPLES; i++) {
    wf[i] = Math.min(100, Math.round((rms[i] / peak) * 100));
  }
  return wf;
}

/**
 * Transcode a browser voice recording (WebM/Opus, or any audio ffmpeg reads)
 * into a WhatsApp-native PTT payload.
 *
 * @param {Buffer} inputBuffer raw recording bytes from the upload
 * @returns {Promise<{ buffer: Buffer, seconds: number, waveform?: Uint8Array }>}
 */
export async function transcodeToWhatsAppVoice(inputBuffer) {
  const tmp = os.tmpdir();
  const id = crypto.randomBytes(8).toString("hex");
  const inPath = path.join(tmp, `wa-voice-${id}.in`);
  const oggPath = path.join(tmp, `wa-voice-${id}.ogg`);
  try {
    await fsp.writeFile(inPath, inputBuffer);
    // Container remux + normalize to what WhatsApp voice notes use: Opus, mono,
    // ~24 kbps, voip application. Output is a real Ogg/Opus stream (`OggS`).
    await runFfmpeg([
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", inPath,
      "-vn",
      "-c:a", "libopus",
      "-ac", "1",
      "-b:a", "24k",
      "-application", "voip",
      "-f", "ogg",
      oggPath,
    ]);
    const buffer = await fsp.readFile(oggPath);

    let seconds = 0;
    try {
      const d = await getAudioDuration(buffer);
      if (Number.isFinite(d) && d > 0) seconds = Math.round(d);
    } catch (e) {
      logger.warn({ err: e?.message }, "voice_duration_failed");
    }

    let waveform;
    try {
      waveform = await buildWaveform(inPath);
    } catch (e) {
      logger.warn({ err: e?.message }, "voice_waveform_failed");
    }

    return { buffer, seconds, waveform };
  } finally {
    fsp.unlink(inPath).catch(() => {});
    fsp.unlink(oggPath).catch(() => {});
  }
}
