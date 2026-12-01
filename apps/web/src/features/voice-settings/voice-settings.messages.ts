import { defineMessages } from "@/i18n/messages";

export const voiceSettingsMessages = defineMessages("voiceSettings", {
  title: "Voice",
  speechModelHeading: "Speech model",
  tabLocal: "On this computer",
  voiceSettingsLink: "Voice settings",
  openVoiceSettings: "More voice settings",
  modelsTabVoice: "Voice",

  badgeGpu: "GPU",
  badgeCpu: "CPU",
  runtimeLoading: "Loading…",
  runtimeError: "Runtime error",

  fallbackInsufficientVram:
    "Running on CPU because available GPU memory (VRAM) is not enough for this speech model.",
  fallbackInsufficientUnifiedMemory:
    "Running on CPU because available unified memory is not enough for GPU acceleration.",
  fallbackMemoryPressureWarn:
    "Running on CPU to reduce system memory pressure.",
  fallbackMemoryPressureCritical:
    "Running on CPU because system memory pressure is critical.",
  fallbackDriverUpdateRequired:
    "Running on CPU because the GPU driver needs an update for speech acceleration.",
  fallbackVulkanUnavailable:
    "Running on CPU because Vulkan GPU support is unavailable on this computer.",
  fallbackGpuEngineUnavailable:
    "Running on CPU because the GPU speech engine is not installed on this computer.",
  fallbackGpuUnsupportedPlatform:
    "Running on CPU because GPU acceleration is not supported on this platform.",
  fallbackCpuOptimalForInt8:
    "Running on CPU — this INT8 speech model is optimized for fast CPU execution with zero GPU memory.",
  fallbackGpuInitFailed:
    "GPU initialization failed, so speech recognition automatically fell back to CPU.",
  fallbackRuntimeOomFallback:
    "GPU ran out of memory during transcription and automatically fell back to CPU.",
  fallbackYieldedToLlm:
    "Speech recognition yielded GPU memory to the active local LLM and is running on CPU.",
  fallbackNoSupportedGpu:
    "No supported GPU was detected on this computer; running on CPU automatically.",

  qualityFast: "Fast",
  qualityHighAccuracy: "High accuracy",
  modelSensevoiceDescription: "Chinese, English, Japanese, Korean, Cantonese.",
  modelQwen3AsrDescription:
    "High-accuracy recognition across ~30 languages and 20+ Chinese dialects. Runs on CPU with no GPU needed.",
  modelWhisperDescription: "~99 languages. Supports GPU and CPU.",
  modelLanguagesCount: "~{count} languages",
  modelLicenseOptInNotice: "Custom license — opt-in download.",
  factParameters: "Parameters",
  factMemory: "Memory",
  factMemoryCpu: "System memory",
  factMemoryGpuOrCpu: "GPU / CPU memory",
  factDownload: "Download",
  factOnDisk: "On disk",
  factDiskSpace: "Disk space",
  factLanguages: "Languages",
  factLanguagesExact: "{count} languages",
  factLanguagesSensevoice: "CN, EN, JA, KO, YUE",
  factLanguagesQwen3Asr: "20+ Chinese dialects",
  factLanguagesMultilingual: "Multilingual",
  factPublisher: "Publisher",
  factEngine: "Engine",
  factDevice: "Acceleration",
  factDeviceCpuOnly: "CPU only",
  factDeviceGpuOrCpu: "GPU / CPU",
  factLicense: "License",
  factDeployment: "Deployment",
  factDeploymentCloud: "Cloud API",
  factDeploymentStreaming: "Real-time streaming",
  factSpeakers: "Speakers",
  factSpeakersDiarization: "Diarization",
  factSpeakersSeparation: "Speaker separation",
  factNoLocalStorage: "No local storage",
  factLanguagesCloud: "60+ languages",
  factProvider: "Provider",
  factApiKey: "API key",
  factPrivacy: "Privacy",
  factPrivacyCloudAudio: "Cloud audio",
  capabilitySpeech: "Speech",
  capabilityCloud: "Cloud",
  capabilityDiarization: "Diarization",
  sizeKb: "{kb} KB",
  sizeMb: "{mb} MB",
  sizeGb: "{gb} GB",
  downloadProgressLabel: "{name} download progress",
  downloadStepVerify: "Verifying…",
  // The kit probes its download mirrors before the first byte arrives, which
  // can take up to a minute on a slow network.
  downloadStarting:
    "Choosing the fastest download source (up to a minute on a slow network)…",
  downloadProgressStats: "{percent}% · {done} / {total}",
  downloadProgressStatsWithSpeed: "{percent}% · {done} / {total} · {speed}/s",
  downloadProgressStatsWithTimeLeft:
    "{percent}% · {done} / {total} · {speed}/s · {left}",

  statusDownloaded: "Downloaded",
  statusDownloading: "Downloading…",
  statusLoading: "Loading…",
  statusInUse: "In use",
  statusFailed: "Failed",
  statusLoadFailed: "Failed to load",
  endingCancel: "Cancelling…",
  endingRemove: "Deleting…",

  actionDownload: "Download",
  actionCancel: "Cancel",
  actionUse: "Use",
  actionRemoveFromComputer: "Remove from Computer",
  actionRetry: "Retry",
  actionRefresh: "Refresh",
  actionSwitchToCloud: "Switch to Cloud",
  actionUseInstead: "Use {name} instead",

  runtimeFailedTitle: "{name} failed to load",
  runtimeFailedTitleUnnamed: "The speech model failed to load",
  runtimeFailedBody:
    "Voice input on this computer will not work until the model loads. Try again, use another speech model or cloud speech, or save diagnostics for support.",
  runtimeFailedDetails: "Technical details",

  licenseDialogTitle: "Review model license",
  licenseDialogBody:
    "Before downloading {name}, review and accept its custom license ({license}).",
  licenseDialogViewLink: "View {license}",
  licenseDialogConfirm: "Agree & download",

  deleteDialogTitle: "Delete speech model?",
  deleteDialogBody:
    "Remove {name} from this computer to free {size} of disk space. You can download it again later.",
  deleteDialogConfirm: "Delete",

  unavailableNoComputerTitle: "No local Computer connected",
  unavailableNoComputerBody:
    "Connect a Computer in <link>Settings → Computers</link> to run speech recognition on your own machine, or switch to Cloud.",
  unavailableOfflineTitle: "{name} is offline",
  unavailableOfflineBody:
    "Reconnect {name} in <link>Settings → Computers</link> to download or manage local speech models, or switch to Cloud.",
  unavailableToolNotInstalled:
    "Local speech tools are not installed on this Computer yet. Check <link>Settings → Computers</link> or switch to Cloud.",
  unavailableSpeechUnsupported:
    "This Computer's local models tool does not support local speech yet. Update it in <link>Settings → Computers</link> or switch to Cloud.",
  unavailableToolFailed:
    "The local speech runtime reported an error on this Computer. Try refreshing or switch to Cloud.",
  unavailableNotReported:
    "Waiting for this Computer to report its local speech status. Try refreshing or switch to Cloud.",
  unavailableReadOnly:
    "Only this Computer's owner can download or remove local speech models.",
  loadFailedTitle: "Could not load local speech models",

  errorComputerOffline: "This Computer is offline. Reconnect it and try again.",
  errorForbidden:
    "Only this Computer's owner can change its local speech models.",
  errorUnavailable: "Local speech is currently unavailable on this Computer.",
  errorModelUnknown: "This Computer does not recognize that speech model.",
  errorInvalidState:
    "That action is not available in the model's current state.",
  errorJobRunning:
    "Another speech model task is already running on this Computer.",
  errorDiskInsufficient:
    "Not enough free disk space on this Computer to download this model.",
  errorMemoryInsufficient:
    "Not enough free memory on this Computer to load this model.",
  errorPlatformUnsupported:
    "This speech model is not supported on this Computer's platform.",
  errorActionFailed:
    "The Computer could not complete that speech model action.",
  errorActionUnconfirmed:
    "The Computer did not confirm the action in time. Try again.",
  errorServiceUnavailable:
    "Local speech management is temporarily unavailable. Try again.",
  errorSettingsSave: "Could not save voice settings. Try again.",

  languageLabel: "Language",
  languageDescription: "Spoken language for transcription.",
  languageAuto: "Auto-detect",
  languageZh: "Chinese",
  languageEn: "English",
  languageJa: "Japanese",
  languageKo: "Korean",
  languageYue: "Cantonese",
  languageEs: "Spanish",
  languageFr: "French",
  languageDe: "German",
  languagePt: "Portuguese",
  languageRu: "Russian",
  languageAr: "Arabic",
  languageHi: "Hindi",

  cloudHeading: "Soniox Cloud",
  cloudDescription: "Cloud transcription with speaker separation.",
  cloudUseButton: "Use",
  cloudUsingBadge: "In use",
  cloudKeyReplace: "Replace key",
  cloudKeyAdd: "Add key",
  cloudKeySaved: "Soniox key saved.",
  cloudNotConfiguredHint: "Add a Soniox API key to enable cloud transcription.",

  microphoneHeading: "Microphone",
  inputLabel: "Input",
  inputDescription: "Browser-only microphone choice.",
  inputSystemDefault: "System default",
  inputGrantAccess: "Grant microphone access",
  inputTest: "Test",
  inputStopTest: "Stop test",
  inputActiveSessionHint:
    "Microphone is currently in use by an active recording or Voice Mode session.",
  inputLevelLabel: "Microphone input level",
  inputTestingHint:
    "Speak to check your microphone input level (input level check only, not transcription).",
  inputTestTimedOut: "Microphone test stopped automatically after 60 seconds.",
  inputNoDevices: "No microphone found.",

  useGpuLabel: "Use GPU",
  useGpuDescription: "Use GPU when available; falls back to CPU.",
  useGpuNoGpuCaption: "No supported GPU detected; running on CPU.",

  quickSetupLocalTab: "On this computer",
  quickSetupRecommended: "Recommended",
  quickSetupCloudTab: "Cloud",
  quickSetupLocalSubtitle:
    "Free & private — runs speech recognition locally on your Computer with no API key.",
  quickSetupDownloadAndEnable: "Download & enable",
  quickSetupUseModel: "Use model",
  quickSetupEnabling: "Enabling…",
  quickSetupNoOnlineComputer:
    "No online Computer with local speech was found. You can still use Cloud transcription.",

  voiceInputEyebrow: "Voice input",
  ttsSectionHeading: "Read aloud",
  ttsSectionDescription:
    "Read assistant replies aloud with local models or system speech.",
  ttsRefreshAction: "Refresh local TTS",
  ttsShowReadButtonLabel: "Read-aloud button",
  ttsShowReadButtonDescription: "Show on assistant replies",
  ttsAutoReadLabel: "Auto-read replies",
  ttsAutoReadDescription: "Read each reply aloud automatically",
  ttsEngineLabel: "TTS engine",
  ttsEngineDescription: "Choose how Linger generates spoken audio.",
  ttsEngineLocal: "Linger local model",
  ttsEngineSystem: "System speech",
  ttsEngineCloud: "Cloud API",
  ttsEngineSystemHint:
    "Uses your operating system's built-in speech voices — zero download, zero VRAM.",
  ttsEngineCloudUnavailable:
    "Cloud TTS API is not configured on this server yet. Switch to a local model or system speech to read replies aloud.",
  ttsModelLabel: "TTS model",
  ttsModelDescription: "Downloaded locally on your Computer",
  ttsModelPlaceholder: "Select a TTS model",
  ttsModelStatusDownloaded: "Downloaded · {size}",
  ttsModelStatusLoaded: "Loaded · {size}",
  ttsModelStatusNotDownloaded: "Not downloaded · {size}",
  ttsModelStatusDownloading: "Downloading…",
  ttsModelStatusLoading: "Loading…",
  ttsModelStatusFailed: "Failed",
  ttsModelPillStreaming: "Streaming",
  ttsModelPillSentence: "Sentence",
  ttsModelPillCpuOnly: "0 VRAM · CPU",
  ttsModelPillGpuVram: "~{vram} VRAM · GPU/CPU",
  ttsModelPillSampleRate: "{khz} kHz",
  ttsModelActionDownload: "Download",
  ttsModelActionCancel: "Cancel",
  ttsModelActionRemove: "Remove",
  ttsModelActionRetry: "Retry",
  ttsModelDeleteTitle: "Delete TTS model?",
  ttsModelDeleteBody:
    "Remove {name} from this computer to free {size} of disk space. You can download it again later.",
  ttsUnavailableDeploymentTitle: "Local models are not enabled here",
  ttsUnavailableDeploymentBody:
    "This server does not run local speech models. Switch to System speech for zero-download playback.",
  ttsUnavailableNoComputerTitle: "No local Computer connected",
  ttsUnavailableNoComputerBody:
    "Connect a Computer in <link>Settings → Computers</link> to use local TTS models, or switch to System speech.",
  ttsUnavailableOfflineTitle: "Local TTS unavailable ({name} offline)",
  ttsUnavailableOfflineBody:
    "Reconnect {name} in <link>Settings → Computers</link> to manage or play local TTS models, or switch to System speech.",
  ttsUnavailableUnsupportedTitle: "Local TTS requires a newer kit",
  ttsUnavailableUnsupportedBody:
    "This Computer's local models tool does not include local TTS yet. Update it in <link>Settings → Computers</link>, or use System speech right away.",
  ttsUnavailableToolNotInstalled:
    "Local models tools are not installed on this Computer yet. Check <link>Settings → Computers</link>, or use System speech.",
  ttsUnavailableToolFailed:
    "The local TTS runtime reported an error on this Computer. Try refreshing or switch to System speech.",
  ttsUnavailableNotReported:
    "Waiting for this Computer to report its local TTS catalog. Try refreshing or switch to System speech.",
  ttsUnavailableReadOnly:
    "Only this Computer's owner can download or remove local TTS models.",
  ttsSwitchToSystemAction: "Use system speech",
  ttsFallbackYieldedToStt:
    "Read aloud yielded GPU memory to active speech recognition and is running on CPU.",
  ttsCoexistLabel: "Keep chat model loaded",
  ttsCoexistDescription:
    "Control how TTS shares memory with your local chat LLM.",
  ttsCoexistYieldToLlm: "Yield to chat model (Recommended)",
  ttsCoexistKeepBoth: "Keep both loaded",
  ttsCoexistUnloadChat: "Unload chat model while reading",
  ttsCoexistHintCpuOnly:
    "{name} runs on CPU using 0 VRAM and coexists with your local chat model without unloading it.",
  ttsCoexistHintGpuYield:
    "{name} runs at lower priority (RANK=3), auto-unloads after idle, and falls back to CPU whenever your local chat model needs VRAM.",
  ttsCoexistHintGpuKeepBoth:
    "Keeps both {name} and your chat model resident when VRAM allows; requires more available GPU memory.",
  ttsCoexistHintGpuUnloadChat:
    "Allows the local chat model to unload during read-aloud so {name} gets full GPU memory.",
  ttsCoexistHintGenericYield:
    "CPU-only TTS models use 0 VRAM; GPU-capable models automatically yield to CPU when VRAM is tight.",
  ttsVoiceLabel: "Voice",
  ttsVoiceDescriptionLocal: "Voice provided by the selected local TTS model.",
  ttsVoiceDescriptionSystem:
    "Voice provided by your browser or operating system.",
  ttsVoiceSystemDefault: "System default voice",
  ttsVoiceModelDefault: "Model default voice",
  ttsVoiceUnavailable: "No voices reported yet",
  ttsCloneComplianceTitle: "Voice cloning compliance notice (GB 45438-2025)",
  ttsCloneComplianceBody:
    "Before using a cloned voice, obtain explicit authorization from the speaker and ensure AI-synthesized audio (AIGC) is clearly labeled.",
  ttsSpeedLabel: "Speed",
  ttsSpeedDescription: "Playback speed for read-aloud audio.",
  ttsVolumeLabel: "Volume",
  ttsVolumeDescription: "Output volume for read-aloud audio.",
  ttsPreviewLabel: "Preview voice",
  ttsPreviewDescription: "Synthesize and play a short sample phrase.",
  ttsPreviewAction: "Preview",
  ttsPreviewStop: "Stop",
  ttsPreviewLoading: "Synthesizing…",
  ttsPreviewPlaying: "Playing sample…",
  ttsPreviewPlayingDevice: "Playing sample ({device})…",
  ttsPreviewSample: "Hello! This is a voice preview from Linger Read Aloud.",
  ttsPreviewNeedsDownload:
    "Download the selected TTS model first, or switch to System speech.",
  ttsPreviewNeedsOnlineComputer:
    "Reconnect your Computer to preview local TTS, or switch to System speech.",
  ttsPreviewSystemUnsupported:
    "System speech synthesis is not available in this browser.",
  ttsPreviewFailed: "Could not preview this voice right now. Try again.",
  ttsErrorVoiceUnknown: "This Computer does not recognize the selected voice.",
  ttsErrorUnsupported:
    "This Computer's local models tool does not support local TTS yet.",
  ttsErrorUnavailable: "Local TTS is currently unavailable on this Computer.",
  ttsErrorActionFailed: "The Computer could not complete that TTS action.",
  ttsErrorSynthesizeFailed: "Local TTS synthesis failed on this Computer.",
  ttsErrorServiceUnavailable:
    "Local TTS management is temporarily unavailable. Try again.",
  ttsErrorJobRunning:
    "Another TTS model task is already running on this Computer.",
  ttsErrorModelUnknown: "This Computer does not recognize that TTS model.",
  ttsErrorPlatformUnsupported:
    "This TTS model is not supported on this Computer's platform.",
  ttsErrorForbidden:
    "Only this Computer's owner can change its local TTS models.",
});
