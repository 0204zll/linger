/**
 * Bundled static MP3 voice preview catalog served from `/voice-previews/`.
 * Pre-generated offline for built-in local TTS voices so Voice Settings
 * previews play immediately without waiting for local model cold-load.
 */
const STATIC_PREVIEW_VOICES: Readonly<Record<string, ReadonlySet<string>>> = {
  "kokoro-v1.0-int8": new Set([
    "af_heart",
    "af_bella",
    "af_nicole",
    "af_sarah",
    "af_sky",
    "af_kore",
    "am_adam",
    "am_michael",
    "am_eric",
    "am_fenrir",
    "am_puck",
    "bf_emma",
    "bm_george",
    "zf_xiaoyi",
    "zf_xiaoxiao",
    "zf_xiaobei",
    "zm_yunxi",
    "zm_yunyang",
    "zm_yunjian",
    "zm_yunxia",
  ]),
  "moss-tts-nano-100m": new Set([
    "Ava",
    "Bella",
    "Adam",
    "Nathan",
    "Junhao",
    "Zhiming",
    "Weiguo",
    "Xiaoyu",
    "Yuewen",
    "Lingyu",
    "Sakura",
    "Yui",
    "Aoi",
    "Hina",
    "Mei",
  ]),
};

/**
 * Returns the static MP3 path for a built-in voice preview, or undefined for
 * custom/cloned voices or models without bundled preview clips.
 */
export function staticTtsPreviewUrl(
  modelId: string | undefined,
  voiceId: string | undefined,
): string | undefined {
  if (!modelId || !voiceId) return undefined;
  if (!STATIC_PREVIEW_VOICES[modelId]?.has(voiceId)) return undefined;
  return `/voice-previews/${encodeURIComponent(modelId)}/${encodeURIComponent(voiceId)}.mp3`;
}
