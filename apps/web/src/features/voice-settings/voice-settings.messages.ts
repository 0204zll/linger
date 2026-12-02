import { defineMessages } from "@/i18n/messages";

export const voiceSettingsMessages = defineMessages("voiceSettings", {
  title: "Voice",
  localHardwareHeading: "Local computer",
  localHardwareDescription:
    "Hardware shared by local dictation and local read-aloud models.",
  localHardwareComputerLabel: "Computer",
  localHardwareComputerDescription:
    "Choose which computer runs local dictation and local read-aloud models.",
  localHardwareComputerOnline: "Online",
  localHardwareComputerOffline: "Offline",

  dictationHeading: "Dictation",
  dictationDescription: "Speech-to-text for chat, Pocket Notes, and meetings.",
  speechModelHeading: "Dictation models",
  tabLocal: "On this computer",
  voiceSettingsLink: "Voice settings",
  openVoiceSettings: "More voice settings",
  modelsTabVoice: "Voice",

  liveVoiceHeading: "Live Voice",
  liveVoiceDescription:
    "Real-time two-way voice conversations with your Agents.",
  liveVoiceProviderTitle: "xAI real-time voice",
  liveVoiceProviderDescription:
    "Add an xAI API key to start real-time voice conversations.",
  liveVoiceKeySaved: "xAI key saved.",
  liveVoiceNotConfiguredHint: "Add an xAI API key to enable Live Voice.",

  badgeGpu: "GPU",
  badgeCpu: "CPU",
  runtimeLoading: "Loading…",
  runtimeError: "Runtime error",

  fallbackInsufficientVram:
    "Running on CPU because available GPU memory (VRAM) is not enough for this dictation model.",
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
    "Running on CPU — this INT8 dictation model is optimized for fast CPU execution with zero GPU memory.",
  fallbackGpuInitFailed:
    "GPU initialization failed, so dictation automatically fell back to CPU.",
  fallbackRuntimeOomFallback:
    "GPU ran out of memory during transcription and automatically fell back to CPU.",
  fallbackYieldedToLlm:
    "Dictation yielded GPU memory to the active local chat model and is running on CPU.",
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
  factEngineSoniox: "Soniox Cloud",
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
  factNoLocalStorageValue: "0 MB",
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
  runtimeFailedTitleUnnamed: "The dictation model failed to load",
  runtimeFailedBody:
    "Dictation on this computer will not work until the model loads. Try again, use another dictation model, or switch to cloud dictation.",
  runtimeFailedDetails: "Technical details",

  licenseDialogTitle: "Review model license",
  licenseDialogBody:
    "Before downloading {name}, review and accept its custom license ({license}).",
  licenseDialogViewLink: "View {license}",
  licenseDialogConfirm: "Agree & download",

  deleteDialogTitle: "Delete dictation model?",
  deleteDialogBody:
    "Remove {name} from this computer to free {size} of disk space. You can download it again later.",
  deleteDialogConfirm: "Delete",

  unavailableNoComputerTitle: "No local Computer connected",
  unavailableNoComputerBody:
    "Connect a Computer in <link>Settings › Computers</link> to run dictation on your own machine, or switch to Cloud.",
  unavailableOfflineTitle: "{name} is offline",
  unavailableOfflineBody:
    "Reconnect {name} in <link>Settings › Computers</link> to download or manage local dictation models, or switch to Cloud.",
  unavailableToolNotInstalled:
    "Local speech tools are not installed on this Computer yet. Check <link>Settings › Computers</link> or switch to Cloud.",
  unavailableSpeechUnsupported:
    "This Computer's local models tool does not support local dictation yet. Update it in <link>Settings › Computers</link> or switch to Cloud.",
  unavailableToolFailed:
    "The local speech service reported an error on this Computer. Try refreshing or switch to Cloud.",
  unavailableNotReported:
    "Waiting for this Computer to report its local dictation status. Try refreshing or switch to Cloud.",
  unavailableReadOnly:
    "Only this Computer's owner can download or remove local dictation models.",
  loadFailedTitle: "Could not load local dictation models",

  errorComputerOffline: "This Computer is offline. Reconnect it and try again.",
  errorForbidden:
    "Only this Computer's owner can change its local dictation models.",
  errorUnavailable:
    "Local dictation is currently unavailable on this Computer.",
  errorModelUnknown: "This Computer does not recognize that dictation model.",
  errorInvalidState:
    "That action is not available in the model's current state.",
  errorJobRunning:
    "Another dictation model task is already running on this Computer.",
  errorDiskInsufficient:
    "Not enough free disk space on this Computer to download this model.",
  errorMemoryInsufficient:
    "Not enough free memory on this Computer to load this model.",
  errorPlatformUnsupported:
    "This dictation model is not supported on this Computer's platform.",
  errorActionFailed:
    "The Computer could not complete that dictation model action.",
  errorActionUnconfirmed:
    "The Computer did not confirm the action in time. Try again.",
  errorServiceUnavailable:
    "Local dictation management is temporarily unavailable. Try again.",
  errorSettingsSave: "Could not save voice settings. Try again.",

  languageLabel: "Dictation language",
  languageDescription: "Spoken language for dictation and transcription.",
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

  cloudHeading: "Cloud dictation (Soniox)",
  cloudDescription: "Cloud speech-to-text with speaker separation.",
  cloudUseButton: "Use",
  cloudUsingBadge: "In use",
  cloudKeyReplace: "Replace key",
  cloudKeyAdd: "Add key",
  cloudKeySaved: "Soniox key saved.",
  cloudNotConfiguredHint:
    "Add a Soniox API key to enable cloud dictation and transcription.",

  microphoneHeading: "Microphone",
  inputLabel: "Microphone",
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
  useGpuDescription:
    "Applies to local dictation and local read-aloud models on this computer.",
  useGpuNoGpuCaption: "No supported GPU detected; running on CPU.",

  quickSetupLocalTab: "On this computer",
  quickSetupRecommended: "Recommended",
  quickSetupCloudTab: "Cloud",
  quickSetupLocalSubtitle:
    "Free & private — runs dictation locally on your Computer with no API key.",
  quickSetupDownloadAndEnable: "Download & enable",
  quickSetupUseModel: "Use model",
  quickSetupEnabling: "Enabling…",
  quickSetupNoOnlineComputer:
    "No online Computer with local dictation was found. You can still use Cloud dictation.",

  voiceInputEyebrow: "Dictation",
  ttsSectionHeading: "Read aloud",
  ttsSectionDescription:
    "Read Agent replies aloud with local models or system voices.",
  ttsRefreshAction: "Refresh local read-aloud models",
  ttsShowReadButtonLabel: "Read-aloud button",
  ttsShowReadButtonDescription: "Show on Agent replies",
  ttsAutoReadLabel: "Auto-read Agent replies",
  ttsAutoReadDescription: "Read each Agent reply aloud automatically",
  ttsEngineLabel: "Read-aloud engine",
  ttsEngineDescription: "Choose how Linger generates spoken audio.",
  ttsEngineLocal: "On-device (Local)",
  ttsEngineSystem: "System voice",
  ttsEngineSystemHint:
    "Uses your operating system's built-in voices — zero download, zero GPU memory.",
  ttsEngineCloudMigrationTitle: "Cloud read-aloud is no longer available",
  ttsEngineCloudMigrationBody:
    "Switch to an on-device local model or a system voice to read Agent replies aloud.",
  ttsEngineCloudMigrationPlaceholder: "Choose a read-aloud engine",
  ttsSwitchToLocalAction: "Use on-device (Local)",
  ttsModelLabel: "Read-aloud models",
  ttsModelDescription: "Downloaded locally on your Computer.",
  ttsModelRecommended: "Recommended",
  ttsModelStatusInUse: "In use",
  ttsModelStatusDownloaded: "Downloaded",
  ttsModelStatusNotDownloaded: "Not downloaded",
  ttsModelStatusDownloading: "Downloading…",
  ttsModelStatusLoading: "Loading…",
  ttsModelStatusFailed: "Failed",
  ttsModelFactPlayback: "Playback",
  ttsModelFactVoices: "Voices",
  ttsModelVoicesCount: {
    one: "{count} voice",
    other: "{count} voices",
  },
  ttsModelPillStreaming: "Streaming",
  ttsModelPillSentence: "Sentence",
  ttsModelPillCpuOnly: "CPU",
  ttsModelPillGpuVram: "~{vram} VRAM",
  ttsModelPillSampleRate: "{khz} kHz",
  ttsModelActionDownload: "Download",
  ttsModelActionCancel: "Cancel",
  ttsModelActionUse: "Use",
  ttsModelActionRetry: "Retry",
  ttsModelDeleteTitle: "Delete read-aloud model?",
  ttsModelDeleteBody:
    "Remove {name} from this computer to free {size} of disk space. You can download it again later.",
  ttsUnavailableDeploymentTitle: "Local models are not enabled here",
  ttsUnavailableDeploymentBody:
    "This server does not run local read-aloud models. Switch to System voice for zero-download playback.",
  ttsUnavailableNoComputerTitle: "No local Computer connected",
  ttsUnavailableNoComputerBody:
    "Connect a Computer in <link>Settings › Computers</link> to use local read-aloud models, or switch to System voice.",
  ttsUnavailableOfflineTitle: "Local read-aloud unavailable ({name} offline)",
  ttsUnavailableOfflineBody:
    "Reconnect {name} in <link>Settings › Computers</link> to manage or play local read-aloud models, or switch to System voice.",
  ttsUnavailableUnsupportedTitle:
    "Update Linger Desktop to use local read-aloud models",
  ttsUnavailableUnsupportedBody:
    "This Computer's local models tool does not include local read-aloud yet. Update Linger Desktop or its local models tool in <link>Settings › Computers</link>, or use System voice right away.",
  ttsUnavailableToolNotInstalled:
    "Local models tools are not installed on this Computer yet. Check <link>Settings › Computers</link>, or use System voice.",
  ttsUnavailableToolFailed:
    "The local read-aloud service reported an error on this Computer. Try refreshing or switch to System voice.",
  ttsUnavailableNotReported:
    "Waiting for this Computer to report its local read-aloud catalog. Try refreshing or switch to System voice.",
  ttsUnavailableReadOnly:
    "Only this Computer's owner can download or remove local read-aloud models.",
  ttsSwitchToSystemAction: "Use system voice",
  ttsFallbackYieldedToStt:
    "Read aloud yielded GPU memory to active dictation and is running on CPU.",
  ttsCoexistLabel: "Share GPU with chat model",
  ttsCoexistDescription:
    "Control how local read-aloud shares GPU memory with your local chat model.",
  ttsCoexistYieldToLlm: "Pause read aloud when GPU is busy (Recommended)",
  ttsCoexistKeepBoth: "Keep both loaded (15 min idle)",
  ttsCoexistHintGpuYield:
    "{name} runs at lower priority, unloads after 10 minutes idle, and falls back to CPU whenever your local chat model needs GPU memory.",
  ttsCoexistHintGpuKeepBoth:
    "Keeps {name} loaded for 15 minutes of idle time when GPU memory allows while following your GPU setting and memory guardrails.",
  ttsCoexistHintGenericYield:
    "CPU-only models use no GPU memory; GPU models automatically yield to CPU when GPU memory is tight.",
  ttsVoiceLabel: "Voice",
  ttsVoiceDescriptionLocal:
    "Voice provided by the active local read-aloud model.",
  ttsVoiceDescriptionSystem:
    "Voice provided by your browser or operating system.",
  ttsVoiceSystemDefault: "System default voice",
  ttsVoiceModelDefault: "Model default voice",
  ttsVoiceUnavailable: "No voices reported yet",
  ttsVoiceGenderFemale: "Female",
  ttsVoiceGenderMale: "Male",
  ttsVoiceGenderNeutral: "Neutral",
  ttsVoiceCloneTag: "Cloned",
  ttsVoiceSearchPlaceholder: "Filter voices…",
  ttsVoiceSearchLabel: "Filter voices",
  ttsVoiceSearchClear: "Clear voice filter",
  ttsVoiceSearchEmpty: 'No voices match "{query}".',
  ttsVoiceGroupOther: "Other languages",
  ttsCloneComplianceTitle: "Voice cloning consent",
  ttsCloneComplianceBody:
    "Only use a cloned voice with the speaker's clear permission, and clearly label AI-generated audio (including under regulations such as GB 45438-2025).",
  ttsSpeedLabel: "Speed",
  ttsSpeedDescription: "Playback speed for read-aloud audio.",
  ttsVolumeLabel: "Volume",
  ttsVolumeDescription: "Output volume for read-aloud audio.",
  ttsPreviewAction: "Preview",
  ttsPreviewStop: "Stop",
  ttsPreviewLoading: "Synthesizing…",
  ttsPreviewPlaying: "Playing sample…",
  ttsPreviewPlayingDevice: "Playing sample ({device})…",
  ttsPreviewSample: "Hello! This is a voice preview from Linger Read Aloud.",
  ttsPreviewNeedsDownload:
    "Download and select a local read-aloud model first, or switch to System voice.",
  ttsPreviewNeedsOnlineComputer:
    "Reconnect your Computer to preview local read-aloud, or switch to System voice.",
  ttsPreviewSystemUnsupported:
    "System voice synthesis is not available in this browser.",
  ttsPreviewFailed: "Could not preview this voice right now. Try again.",
  ttsErrorVoiceUnknown: "This Computer does not recognize the selected voice.",
  ttsErrorUnsupported:
    "This Computer's local models tool does not support local read-aloud yet.",
  ttsErrorUnavailable:
    "Local read-aloud is currently unavailable on this Computer.",
  ttsErrorActionFailed:
    "The Computer could not complete that read-aloud model action.",
  ttsErrorSynthesizeFailed:
    "Local read-aloud synthesis failed on this Computer.",
  ttsErrorServiceUnavailable:
    "Local read-aloud management is temporarily unavailable. Try again.",
  ttsErrorJobRunning:
    "Another read-aloud model task is already running on this Computer.",
  ttsErrorModelUnknown:
    "This Computer does not recognize that read-aloud model.",
  ttsErrorPlatformUnsupported:
    "This read-aloud model is not supported on this Computer's platform.",
  ttsErrorForbidden:
    "Only this Computer's owner can change its local read-aloud models.",
});
