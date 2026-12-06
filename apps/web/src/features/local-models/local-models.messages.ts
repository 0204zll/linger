import { defineMessages } from "@/i18n/messages";

/** Settings › Models: a Computer's model source and its local model library. */
export const localModelsMessages = defineMessages("localModels", {
  // The page and its header.
  title: "Models",
  noComputersTitle: "No computers yet",
  noComputersBody:
    "Connect a computer in <link>Computers</link> to download and run models on it.",
  thisComputer: "this computer",
  computerPicker: "Computer",
  computerOffline: "{name} · Offline",
  computerSearchLabel: "Search computers",
  computerSearchPlaceholder: "Search computers…",
  computerSearchClear: "Clear computer search",
  computerStatusFilter: "Filter computers by status",
  computerFilterAll: "All",
  computerFilterOnline: "Online",
  computerFilterOffline: "Offline",
  computerGroupOnline: "Online",
  computerGroupOffline: "Offline",
  computerStatusOffline: "Offline",
  computerEmptyQuery: 'No computers match "{query}".',
  computerEmptyOnline: "No online computers.",
  computerEmptyOffline: "No offline computers.",
  computerClearFilters: "Clear filters",
  memoryFree: "{free} free",
  recheckMemory: "Recheck memory",
  downloadSourceLabel: "Download source",
  downloadSourcePrefix: "Source:",
  downloadSourceResolvedInline: "· {mirror}",
  downloadSourceAuto: "Auto",
  downloadSourceAutoHint: "Picks the fastest mirror automatically",
  downloadSourceAutoUsing: "Using {mirror}",
  downloadSourceAutoUsingDetected: "Using {mirror} (detected)",
  downloadSourceCn: "ModelScope",
  downloadSourceCnHint: "China mirror",
  downloadSourceGlobal: "Hugging Face",
  downloadSourceGlobalHint: "Official global hub",
  downloadSourceRedetect: "Re-detect",
  downloadSourceRedetecting: "Detecting…",
  downloadSourceRedetectTooltip: "Re-detect fastest mirror",
  downloadSourceRedetectAutoOnly: "Available in Auto mode",
  downloadSourceEnvForced: "SIMPLEX_REGION overrides this setting.",
  downloadSourceErrorOffline: "This computer is offline.",
  downloadSourceErrorFailed: "The download source could not be changed.",
  downloadSourceErrorNetwork: "The download source could not be reached.",
  downloadSourceModelscope: "ModelScope",
  downloadSourceHuggingface: "Hugging Face",
  downloadSourceCustom: "Custom",
  details: "Details",
  retrying: "Retrying…",
  switchingComputer:
    "Switching {computer}. This can take a few minutes the first time.",
  offlineByok:
    "<strong>{name} is offline.</strong> Reconnect it in <link>Computers</link> to test or change its model source.",
  offlineByokLastSeen:
    "<strong>{name} is offline (last seen {time}).</strong> Reconnect it in <link>Computers</link> to test or change its model source.",
  offlineLibrary:
    "<strong>{name} is offline.</strong> This is what it last reported. Reconnect it in <link>Computers</link> to manage its models.",
  offlineLibraryLastSeen:
    "<strong>{name} is offline (last seen {time}).</strong> This is what it last reported. Reconnect it in <link>Computers</link> to manage its models.",
  offlineReadOnly:
    "<strong>{name} is offline and managed by its owner.</strong> Showing its last report.",
  offlineReadOnlyLastSeen:
    "<strong>{name} is offline (last seen {time}) and managed by its owner.</strong> Showing its last report.",
  readOnlyNotice:
    "Only the person who connected {name} can download, load or remove its models.",
  openComputer: "Open {name}",
  openMyComputers: "Open my computers",
  loadFailedTitle: "Couldn't load the models of {name}",
  loadFailedTitleThisComputer: "Couldn't load the models of this computer",
  loadingModels: "Loading models",
  modelFailure: "{name}: {reason}",
  assignFailed: "Couldn't switch the Agent to this model. Try again.",
  assignBusy:
    "Couldn't switch {agents} to {model} while working. Switch once the current turn finishes.",
  assignFailedNamed: "Couldn't switch {agents} to {model}. Try again.",
  willSwitch: "Will switch {agents} to {model} once it finishes loading.",
  noModelsTitle: "No local models available",
  noModelsBody: "{name} didn't list any models for this hardware yet.",
  /** Joins two full sentences shown as one notice. */
  sentences: "{first} {second}",
  /** Between the names of a list, such as the Agents that use a model. */
  listSeparator: ", ",

  // Sizes, counts and progress.
  gigabytes: "{value} GB",
  poolSystem: "System memory",
  poolUnified: "Unified memory",
  gpuIndex: "GPU {index}",
  gpuIndexNamed: "GPU {index} · {name}",
  placeSystem: "system memory",
  placeMemory: "memory",
  placeMemoryTitle: "Memory",
  contextTokens: "{tokens} tokens",
  contextKiloTokens: "{thousands}K tokens",
  agentCount: { one: "{count} Agent", other: "{count} Agents" },
  activeParameters: "{parameters} active",
  parametersWithArchitecture: "{scale} ({architecture})",
  secondsLeft: "{seconds}s left",
  minutesLeft: "{minutes}m left",
  hoursMinutesLeft: "{hours}h {minutes}m left",
  hoursLeft: "{hours}h left",
  checkingFile: "checking file",
  percent: "{percent}%",
  perSecond: "{size}/s",
  tokensPerSecond: "{speed} tokens/s",
  promptTokensPerSecond: "{speed} prompt tokens/s",

  // A model row.
  statusAvailable: "Not downloaded",
  statusDownloadOnly: "Download only",
  statusDownloading: "Downloading",
  statusFailed: "Couldn't load",
  statusIdle: "Standby",
  statusLoaded: "Loaded",
  statusLoading: "Loading",
  statusProbingConcurrency: "Probing max concurrency",
  statusUnavailable: "Can't download",
  statusDownloadStopped: "Download stopped",
  endingCancel: "Cancelling",
  endingRemove: "Removing",
  endingUnload: "Unloading",
  endingDiscard: "Discarding",
  openChat: "Open chat",
  featured: "Featured",
  featuredSpotlightRegion: "Featured model: Inkling 2 Mini",
  featuredDismiss: "Dismiss featured model spotlight",
  featuredByThinkingMachines: "Featured · Thinking Machines",
  featuredReadAnnouncement: "Read announcement",
  featuredHuggingFace: "Hugging Face",
  featuredNotInCatalog:
    "Not in this computer's catalog yet. Update Linger to get it.",
  recommended: "Recommended",
  installedBadge: "Installed",
  selectedModel: "Selected",
  runsSlower: "runs slower",
  loadedMemoryHybrid: "{vram} VRAM + {ram} RAM",
  sectionOnComputer: "Installed",
  sectionAvailable: "Available",
  sectionMainModel: "Main model",
  chooseVersion: "Choose version for {name}",
  variantLabelWithEngine: "{quant} · {engine}",
  variantOptionDetail: "{label} · {detail}",
  noRoomYet: "no room to load yet",
  downloadsToStandby: "downloads to standby",
  standbyAutoLoad: "loads automatically",
  lowMemoryModePill: "Low-memory mode",
  lowMemoryModePillPosture: "Low-memory mode · {posture}",
  postureSlotCount: { one: "{count} slot", other: "{count} slots" },
  postureSummary: "{slots} · {context}",
  postureContext: "{thousands}K",
  degradedPostureTooltip: "Requested: {requested} → Active: {effective}",
  degradedPostureDetail:
    "Running in low-memory mode ({effective} instead of {requested}) to fit current memory.",
  degradedPostureDetailSimple:
    "Running in low-memory mode to fit current memory.",
  tightMemoryIndicator: "Tight memory",
  tightMemoryDetail:
    "Loaded under tight memory — closing unused apps improves responsiveness.",
  tightMemoryHighDetail:
    "Loaded under high memory pressure — closing unused apps improves responsiveness.",
  usedByNames: "Used by {names}",
  actionDownload: "Download",
  actionDownloadOnly: "Download only",
  actionResumeDownload: "Resume download",
  actionLoad: "Load",
  actionLoadAnyway: "Load Anyway",
  actionUnload: "Unload",
  downloadModel: "Download {name}",
  downloadOnlyModel: "Download {name} only",
  downloadOnlyButtonHint:
    "Downloads weights to standby without loading into memory.",
  cancelModel: "Cancel {name}",
  resumeDownloadModel: "Resume download {name}",
  removeModel: "Remove {name}",
  retryModel: "Retry {name}",
  loadModel: "Load {name}",
  loadAnywayModel: "Load {name} anyway",
  unloadModel: "Unload {name}",
  switchToModelNamed: "Switch to {name}",
  switchModel: "Switch",
  useWithNamed: "Use {model} with {agent}",
  useWith: "Use with {agent}",
  waitForTurn: "Wait for {agent} to finish the current turn",
  downloadProgress: "{name} download progress",
  detailsOf: "{name} details",
  removeFromComputer: "Remove from computer",
  discardDownload: "Discard download",

  // The details of a model and of a Computer.
  copyEndpointOf: "Copy {name} endpoint",
  copiedEndpointOf: "Copied {name} endpoint",
  copyEndpoint: "Copy endpoint",
  gatewayDirect: "Direct (Pi)",
  gatewayPiNotInstalled: "Direct · Pi not installed",
  gatewayReady: "Ready · Direct (Pi)",
  gatewayRegistering: "Direct · Registering with Pi…",
  gatewaySettingUp: "Direct · Setting up Pi…",
  gatewayPiUnavailable: "Direct · Pi unavailable",
  factLastDownload: "Last download",
  factLastLoad: "Last load",
  factCapabilities: "Capabilities",
  factPublisher: "Publisher",
  factParameters: "Parameters",
  factEngine: "Engine",
  factSystem: "System",
  factConcurrency: "Concurrency",
  factMemory: "Memory",
  factSystemMemory: "System memory",
  factOnDisk: "On disk",
  factDownload: "Download",
  factContext: "Context",
  factLicense: "License",
  factUsedBy: "Used by",
  factGateway: "Connection",
  factEndpoint: "Endpoint",
  factFreeDisk: "Free disk",
  factModelStorage: "Model storage",
  factFileLocation: "File location",
  storageCreatedOnFirstDownload: "Created on first download",
  storageCopyPath: "Copy path",
  storageCopiedPath: "Copied path",
  storageCopyPathOf: "Copy path {path}",
  storageCopiedPathOf: "Copied path {path}",
  storageOpenInFinder: "Open in Finder",
  storageOpenInFileExplorer: "Open in File Explorer",
  storageOpenFolder: "Open folder",
  storageShowInFinder: "Show in Finder",
  storageShowInFileExplorer: "Show in File Explorer",
  storageShowInFolder: "Show in folder",
  storageFilesCount: { one: "{count} file", other: "{count} files" },
  storageFilesMissing: "Some model files are missing on disk.",
  storageRoleMmproj: "mmproj",
  storageRoleOther: "Companion",
  storageSharedBadge: "Shared",
  storageFileMissingBadge: "Missing",
  storageOpenFailed: "Couldn't open folder — copy the path instead.",
  storageNotFound: "This folder or file doesn't exist on disk yet.",
  storageNotAvailable: "Local folder access isn't available for this computer.",
  storageOutsideRoot: "This path is outside Linger's model storage folder.",
  memoryOn: "{size} on {place}",
  runtimeMemory: "Runtime memory",
  diskSpace: "Disk space",
  standbyAutoLoadNote: {
    one: "{names} uses this model. Unloaded to save memory; loads automatically on next message when memory is free.",
    other:
      "{names} use this model. Unloaded to save memory; loads automatically on next message when memory is free.",
  },
  needsFreeMemory: "Needs {size} free",
  noAgentYet: "No Agent yet",
  switchAgentTo: "Switch an Agent to {name}",
  switchingAgent: "Switching…",
  switchAgent: "Switch Agent…",
  agentWorking: "{name} · Working",
  finishTurnToSwitch: "Finish the current turn to switch",
  poolInUse: "{pool}: {used} of {total} in use",
  otherApps: "Other apps",
  otherAppsSize: "Other apps · {size}",
  systemAndEngine: "System & engine",
  systemAndEngineSize: "System & engine · {size}",
  hardware: "Hardware",

  // Confirmations.
  affectedUnload: {
    one: "{names} uses this model. Unloading moves it to standby to free memory now; it loads automatically on next message when memory is free.",
    other:
      "{names} use this model. Unloading moves it to standby to free memory now; it loads automatically on next message when memory is free.",
  },
  affectedRemove: {
    one: "{names} uses this model and can't answer until you choose another model for it.",
    other:
      "{names} use this model and can't answer until you choose another model for them.",
  },
  noAgentUses: "No Agent uses this model.",
  makeRoomTitle: "Make room to load",
  makeRoomDescription: "{name} needs {need} on {pool}; {free} is free.",
  loadAnywayWarning:
    "Forcing a load overrides the memory safety guard and may cause heavy system swap or slowdown.",
  unloadAndLoad: "Unload and load",
  roomFreeNow:
    "Enough memory is free now ({free} available). Click Load to start.",
  unloadTheseLegend: "Unload these to free memory:",
  notUsed: "Not used",
  tooBig:
    "{name} needs more than all {total} of {pool}, so it can't load there.",
  alsoUsingMemory: "Also using this memory",
  closeOtherAppsRecheck:
    "Close other apps that use {place}, then click Recheck memory.",
  closeOtherAppsRetry: "Close other apps that use {place}, then try again.",
  otherAppsCloseRecheck:
    "Other apps are using {size}. Close other apps that use {place}, then click Recheck memory.",
  otherAppsCloseRetry:
    "Other apps are using {size}. Close other apps that use {place}, then try again.",
  unloadNotEnough:
    "Unloading models here doesn't free enough. Choose a smaller model.",
  otherAppsOnPool:
    "Other apps are using {size} on {pool}. Close unnecessary apps and click Recheck memory to free the remaining room.",
  selectMore: "Select at least {size} more to unload before loading {name}.",
  affectedUntilReload:
    "{names} will move to standby and load on next message once memory is free.",
  switchOnceLoaded: "Switch {agents} to {model} once loaded",
  unloadTitle: "Unload {name}?",
  unloadDescription:
    "Frees {size} of memory now and puts the model on standby. It stays on disk and loads automatically when needed.",
  unloadDescriptionPool:
    "Frees {size} of {pool} now and puts the model on standby. It stays on disk and loads automatically when needed.",
  removeTitle: "Remove {name}?",
  removeDescription:
    "Deletes its files and frees {size} of disk on {computer}. You can download it again later.",
  removeDescriptionLoaded:
    "Unloads it, deletes its files and frees {size} of disk on {computer}. You can download it again later.",

  // Where the Agents of a Computer get their model.
  modeByok: "BYOK",
  modeLocal: "Local model",
  modeSubscription: "Subscription",
  sourceByok: "BYOK · {model}",
  sourceSubscription: "Subscription · {runtime}",
  byokExplanation:
    "Use your own OpenAI- or Anthropic-compatible endpoint with Pi.",
  switched: "Switched.",
  agentsNowUse: "Pi Agents now use {source}.",
  agentsNowUseAll: "Agents now use {source}.",
  agentsMoved: {
    one: "{count} Agent was moved.",
    other: "{count} Agents were moved.",
  },
  tasksEnded: {
    one: "{count} task was ended.",
    other: "{count} tasks were ended.",
  },
  terminateTitle: "End running tasks?",
  terminateDescription: {
    one: "{names} is working on tasks on {computer}. Switching Pi's model source ends them for good; to keep them, switch later.",
    other:
      "{names} are working on tasks on {computer}. Switching Pi's model source ends them for good; to keep them, switch later.",
  },
  terminateDescriptionAll: {
    one: "{names} is working on tasks on {computer}. Switching the model source ends them for good; to keep them, switch later.",
    other:
      "{names} are working on tasks on {computer}. Switching the model source ends them for good; to keep them, switch later.",
  },
  terminateDescriptionSome:
    "Some Pi Agents are working on tasks on {computer}. Switching now ends them for good; to keep them, switch later.",
  terminateDescriptionSomeAll:
    "Some Agents are working on tasks on {computer}. Switching now ends them for good; to keep them, switch later.",
  terminateConfirm: "Terminate tasks & Switch",
  modelSource: "Model source",
  inUse: "In use",
  voiceFailedToLoad: "Speech-to-text model failed to load",
  byokUrl: "API URL",
  byokUrlInvalid: "Enter a full http(s) URL without query parameters.",
  byokEdit: "Edit",
  byokChangeKey: "Change",
  byokKeepSavedKey: "Keep saved",
  byokKeyNotSet: "Not set",
  byokKeySavedBadge: "Saved",
  byokShowSuggestions: "Show {label} suggestions",
  byokSuggestions: "{label} suggestions",
  keySavedHint: "Saved. Leave blank to keep it.",
  apiKey: "API key",
  byokShowApiKey: "Show API key",
  byokMaskApiKey: "Mask API key",
  byokDiscardUnsavedTitle: "Discard unsaved changes?",
  byokDiscardUnsavedDescription:
    "You have unsaved changes. Leave this page and discard them?",
  byokDiscardChanges: "Discard",
  model: "Model",
  listModels: "List models",
  byokContextTokens: "{tokens}-token context",
  byokContextKilo: "{thousands}K context",
  byokTest: "Test",
  byokConnected: "Connected",
  byokCouldNotConnect: "Couldn't connect",
  byokDismiss: "Dismiss",
  saveAndSwitch: "Save & Switch to BYOK",

  // Why an action on a model or a read of the page failed.
  refusalOffline:
    "The computer is offline. Reconnect it in Computers, then try again.",
  refusalActionFailed: "The computer couldn't start this. Try again.",
  refusalUnconfirmed:
    "The computer didn't confirm in time. Its models below show what it's doing.",
  refusalForbidden:
    "Only the person who connected this computer can manage its models.",
  refusalDiskInsufficient:
    "There isn't enough free disk on the computer for this model.",
  refusalInvalidState:
    "The model changed on the computer. Check its status and try again.",
  refusalJobRunning:
    "The computer is still working on this model. Wait for it to finish.",
  refusalMemoryInsufficient:
    "The computer doesn't have enough memory for this model.",
  refusalNoRoom:
    "There isn't enough free memory to load it. Close memory-heavy apps or unload another model, then recheck memory.",
  refusalPlatformUnsupported: "This model doesn't run on this computer.",
  refusalGpuUnsupported:
    "This computer doesn't have a supported GPU for local models.",
  refusalDriverUpdateRequired:
    "Update the NVIDIA driver on this computer before downloading or loading local models.",
  refusalRuntimeDependencyMissing:
    "This computer is missing a system runtime library required for local models.",
  refusalModelUnknown: "The computer doesn't have this model anymore.",
  refusalServiceUnavailable:
    "Linger couldn't reach the computer right now. Try again.",
  refusalToolsUnavailable:
    "The local model tools on this computer aren't working.",
  refusalComputerNotFound:
    "This computer wasn't found. It may have been removed.",
  somethingWentWrong: "Something went wrong. Try again.",

  // Why the last load or download of a model failed.
  errorCancelled: "Loading was stopped.",
  errorChecksumMismatch:
    "The downloaded files were damaged. Remove the model and download it again.",
  errorDiskInsufficient: "There wasn't enough free disk.",
  errorDownloadFailed: "The download didn't finish.",
  errorDriverUpdateRequired:
    "The NVIDIA driver on this computer is too old for the local model engine. Update the driver, then try again.",
  errorEngineStartFailed: "The model engine didn't start.",
  errorGatewayRegistrationFailed:
    "It loaded, but Agents couldn't be given access to it.",
  errorGpuUnsupported:
    "This computer doesn't have a supported GPU for local models.",
  errorHealthCheckFailed: "The model started but didn't answer.",
  errorInvalidState: "The model was busy with another step.",
  errorJobRunning: "Another step was still running.",
  errorLoadNoRoom: "There wasn't enough free memory to load it.",
  errorLoadNoRoomShortfall:
    "Needs {shortfall} more free memory ({free} free, {need} minimum required).",
  errorLoadNoRoomShortfallOnly: "Needs {shortfall} more free memory to load.",
  errorMemoryInsufficient: "The computer doesn't have enough memory for it.",
  errorModelFilesMissing:
    "Its files are missing. Remove the model and download it again.",
  errorModelUnknown: "The computer doesn't know this model anymore.",
  errorNetworkUnavailable: "The computer couldn't reach the network.",
  errorOutOfMemory: "It ran out of memory while loading.",
  errorRuntimeDependencyMissing:
    "A required system runtime library is missing on this computer.",
  errorUnknownError: "Something went wrong on this computer. Try again.",
  errorGatewayHomeNotPrivate:
    "It loaded, but Agents couldn't be given access to it: a Linger folder on the computer belongs to another account.",
  errorGatewayHomeNotPrivatePath:
    "It loaded, but Agents couldn't be given access to it: the folder {path} belongs to another account. Quit Linger, rename that folder, then open Linger and load the model again.",
  shortCancelled: "loading stopped",
  shortChecksumMismatch: "files damaged",
  shortDiskInsufficient: "not enough disk",
  shortDriverUpdateRequired: "driver update needed",
  shortEngineStartFailed: "engine didn't start",
  shortGatewayRegistrationFailed: "Agents couldn't reach it",
  shortGpuUnsupported: "GPU not supported",
  shortHealthCheckFailed: "model didn't answer",
  shortBusy: "busy with another step",
  shortLoadNoRoom: "not enough free memory",
  shortLoadNoRoomShortfall: "needs {shortfall} more free memory",
  shortMemoryInsufficient: "not enough memory",
  shortModelFilesMissing: "files missing",
  shortModelUnknown: "no longer on computer",
  shortNetworkUnavailable: "network unavailable",
  shortOutOfMemory: "ran out of memory",
  shortNotForComputer: "not for this computer",
  shortRuntimeDependencyMissing: "missing runtime library",
  shortUnknownError: "unexpected error",
  noteNoRoomToLoad:
    "It downloaded, but there wasn't enough free {place} to load it. Load it when there is room.",
  shortLoadNeedsVramSize: "Needs {need} VRAM to load",
  shortLoadNeedsVram: "Not enough VRAM to load",
  shortLoadNeedsRamSize: "Needs {need} RAM to load",
  shortLoadNeedsRam: "Not enough system memory to load",
  shortLoadNeedsMemorySize: "Needs {need} memory to load",
  shortLoadNeedsMemory: "Not enough memory to load",
  downloadOnlyVramSizes:
    "Not enough GPU memory (VRAM) right now (needs {need}, {have} available). Downloads to standby — free VRAM to load it later.",
  downloadOnlyVram:
    "Not enough GPU memory (VRAM) right now. Downloads to standby — free VRAM to load it later.",
  downloadOnlyRamSizes:
    "Not enough system memory (RAM) right now (needs {need}, {have} available). Downloads to standby — free memory to load it later.",
  downloadOnlyRam:
    "Not enough system memory (RAM) right now. Downloads to standby — free memory to load it later.",
  downloadOnlyMemorySizes:
    "Not enough memory right now (needs {need}, {have} available). Downloads to standby — free memory to load it later.",
  downloadOnlyMemoryNeedOnly:
    "Needs {need} of memory to load. Downloads to standby — free memory to load it later.",
  downloadOnlyMemory:
    "Not enough memory right now. Downloads to standby — free memory to load it later.",
  standbyShortfallVramSizes:
    "Downloaded and waiting in standby — needs {need} of GPU memory (VRAM), {have} available. Free VRAM, then click Load.",
  standbyShortfallVram:
    "Downloaded and waiting in standby — not enough GPU memory (VRAM) right now. Free VRAM, then click Load.",
  standbyShortfallRamSizes:
    "Downloaded and waiting in standby — needs {need} of system memory (RAM), {have} available. Free memory, then click Load.",
  standbyShortfallRam:
    "Downloaded and waiting in standby — not enough system memory (RAM) right now. Free memory, then click Load.",
  standbyShortfallMemorySizes:
    "Downloaded and waiting in standby — needs {need} of memory, {have} available. Free memory, then click Load.",
  standbyShortfallMemoryNeedOnly:
    "Downloaded and waiting in standby — needs {need} of memory to load. Free memory, then click Load.",
  standbyShortfallMemory:
    "Downloaded and waiting in standby — not enough memory right now. Free memory, then click Load.",

  // Why a model can't be downloaded to this Computer.
  shortNeedsDisk: "needs more disk",
  shortNeedsMemory: "needs more memory",
  shortNeedsDiskSize: "needs {need} of disk",
  shortNeedsSize: "needs {need}",
  shortNeedsVram: "needs more VRAM",
  shortNeedsVramSize: "needs {need} VRAM",
  shortNeedsSystemMemory: "needs more system memory",
  shortNeedsSystemMemorySize: "needs {need} RAM",
  shortUnavailable: "unavailable",
  unavailableMemory: "This computer doesn't have enough memory for it.",
  unavailableMemoryReclaimable:
    "This computer doesn't have enough memory for it.",
  unavailableMemorySizes:
    "Needs {need} of memory; this computer has {have} for models.",
  unavailableMemorySizesReclaimable:
    "Needs {need} of memory; this computer has {have} for models.",
  unavailableVram:
    "This computer doesn't have enough GPU memory (VRAM) for it.",
  unavailableVramReclaimable:
    "This computer doesn't have enough GPU memory (VRAM) for it.",
  unavailableVramSizes:
    "Needs {need} of GPU memory (VRAM); this computer has {have} available.",
  unavailableVramSizesReclaimable:
    "Needs {need} of GPU memory (VRAM); this computer has {have} available.",
  unavailableSystemMemory:
    "This computer doesn't have enough system memory (RAM) for it.",
  unavailableSystemMemoryReclaimable:
    "This computer doesn't have enough system memory (RAM) for it.",
  unavailableSystemMemorySizes:
    "Needs {need} of system memory (RAM); this computer has {have} available.",
  unavailableSystemMemorySizesReclaimable:
    "Needs {need} of system memory (RAM); this computer has {have} available.",
  unavailableDisk: "There isn't enough free disk for it.",
  unavailableDiskSizes: "Needs {need} of disk; {have} is free.",
  unavailableGpuAmd:
    "AMD GPUs aren't supported for local models yet. Local models require an NVIDIA GPU or Apple Silicon Mac; use BYOK on this computer instead.",
  unavailableGpuIntel:
    "Intel GPUs aren't supported for local models yet. Local models require an NVIDIA GPU or Apple Silicon Mac; use BYOK on this computer instead.",
  unavailableGpuNone:
    "No supported GPU was detected on this computer. Local models require an NVIDIA GPU or Apple Silicon Mac; use BYOK instead.",
  unavailableDriverUpdateVersions:
    "Update your NVIDIA driver: the current driver supports CUDA {detected}, but local models require CUDA {required} or newer.",
  unavailableDriverUpdateVersionsDriver:
    "Update your NVIDIA driver to {driver}+ (CUDA {required}). The current driver supports CUDA {detected} — only the graphics driver needs an update, not CUDA Toolkit.",
  unavailableDriverEngineVersionsDriver:
    "{engine} requires NVIDIA driver {driver}+ (CUDA {required}). Your driver supports CUDA {detected} — only the graphics driver needs an update, not CUDA Toolkit.",
  unavailableDriverEngineVersions:
    "{engine} requires an NVIDIA driver supporting CUDA {required} or newer. Your current driver supports CUDA {detected}.",
  unavailableDriverEngineRequiredDriver:
    "{engine} requires NVIDIA driver {driver}+ (CUDA {required}). Only the graphics driver needs an update, not CUDA Toolkit.",
  unavailableDriverEngineRequiredOnly:
    "{engine} requires an NVIDIA driver supporting CUDA {required} or newer.",
  unavailableDriverUpdateRequiredOnly:
    "Update your NVIDIA driver: local models require CUDA {required} or newer.",
  unavailableDriverUpdateUnknown:
    "Update your NVIDIA driver to run local models on this computer.",
  updateDriver: "Update driver",
  updateDriverAction: "Update driver…",
  updateDriverNamed: "Update NVIDIA driver for {name}",
  driverGuide: "Upgrade guide",
  driverCheckAgain: "Check again",
  driverDialogTitle: "Update NVIDIA driver",
  driverDialogGpuLabel: "Graphics card",
  driverDialogCurrentLabel: "Current",
  driverDialogRequiredLabel: "Required",
  driverDialogCurrentDriverCuda: "Driver {driver} · CUDA {cuda}",
  driverDialogCurrentCudaOnly: "CUDA {cuda}",
  driverDialogCurrentUnknown: "Not detected",
  driverDialogRequiredDriverCuda: "Driver {driver}+ · CUDA {cuda}",
  driverDialogRequiredCudaOnly: "CUDA {cuda}+",
  driverDialogRequiredLatest: "Latest NVIDIA driver",
  driverDialogNoToolkitNote: "CUDA Toolkit isn't needed.",
  driverDialogInstallUpdate: "Install driver update",
  driverDialogDirectInstallHint:
    "Installs NVIDIA's signed driver; Windows asks for admin permission.",
  driverDialogDownloading: "Downloading NVIDIA driver {version}…",
  driverDialogDownloadingProgress:
    "Downloading NVIDIA driver {version}… {done} / {total} ({percent}%)",
  driverDialogVerifying: "Verifying NVIDIA digital signature for {version}…",
  driverDialogInstalling:
    "Installing NVIDIA driver {version}… Your screen may blink briefly.",
  driverDialogRebootRequired:
    "NVIDIA driver {version} installed. Restart Windows to finish — when you reopen Linger, your GPU will be rechecked automatically.",
  driverDialogInstallComplete:
    "NVIDIA driver {version} installed. Rechecking your GPU now…",
  driverDialogErrorUnsupportedGpu:
    "Automatic install supports GeForce RTX cards. Use NVIDIA App or Download from NVIDIA below.",
  driverDialogErrorLookupFailed:
    "Couldn't reach NVIDIA's driver lookup right now. Try again or use Download from NVIDIA.",
  driverDialogErrorVersionTooOld:
    "NVIDIA hasn't published a compatible automatic package for this CUDA requirement yet. Use Download from NVIDIA.",
  driverDialogErrorDownloadFailed:
    "The driver download was interrupted. Try again or use Download from NVIDIA.",
  driverDialogErrorSignatureInvalid:
    "The downloaded file failed NVIDIA digital signature verification and was deleted for safety. Use Download from NVIDIA.",
  driverDialogErrorUacCancelled:
    "Administrator permission was cancelled. Try again or update through NVIDIA App.",
  driverDialogErrorInstallFailed:
    "The NVIDIA installer didn't finish. Try again, or use NVIDIA App or Download from NVIDIA.",
  driverResumeBannerRegion: "NVIDIA driver update status",
  driverResumeRebootTitle: "Restart Windows to finish the NVIDIA driver update",
  driverResumeRebootBody:
    "NVIDIA driver {version} is installed. Restart Windows, then reopen Linger to unlock local models.",
  driverResumeReadyTitle: "NVIDIA driver {version} is ready",
  driverResumeReadyBody:
    "Your local models have been rechecked with the updated driver.",
  driverResumeReadyModelBody:
    "Your local models have been rechecked — {model} is ready to download.",
  driverResumeDownloadModel: "Download {model}",
  driverResumeDismiss: "Dismiss",
  driverDialogOpenNvidiaApp: "Open NVIDIA App",
  driverDialogOpenGfe: "Open GeForce Experience",
  driverDialogNvidiaAppSteps:
    "In {app}, open Drivers, download the latest driver, and choose Express Installation. Linger checks again when you return.",
  driverDialogDownloadOfficial: "Download from NVIDIA",
  driverDialogWindowsManualHint:
    "Choose your GPU on NVIDIA's download page, install the latest Game Ready or Studio driver, then return here.",
  driverDialogCopyGpu: "Copy GPU name",
  driverDialogLinuxHint:
    "Run this command in a terminal on {computer}, restart, then click Check again.",
  driverDialogLinuxUbuntuTab: "Ubuntu / Debian",
  driverDialogLinuxFedoraTab: "Fedora",
  driverDialogCopyCommand: "Copy command",
  driverDialogVerifyHint:
    "After restarting, confirm the CUDA version at the top right of",
  driverDialogReadGuide: "Read step-by-step guide",
  driverDialogReadyBanner:
    "Your NVIDIA driver now meets the requirement. You can download this model now.",
  driverDialogReadyUpgradeBanner:
    "Your NVIDIA driver now meets the requirement. You can upgrade this model's engine now.",
  driverDialogLaunchFailed:
    "Couldn't launch {app} automatically. Use Download from NVIDIA instead.",
  driverDialogCopyFailed: "Couldn't copy to clipboard.",
  unavailableMissingLibraries:
    "Install the missing system library ({libraries}) on this computer, then click Recheck memory.",
  unavailableGlibcVersions:
    "This system's glibc ({detected}) is older than the {required} required by the local model engine.",
  unavailableRuntimeDependency:
    "This computer is missing a system runtime library required by the local model engine.",
  unavailableGeneric: "This model isn't available on this computer right now.",

  // Host-level blockers and debug mode notices.
  hostBlockerRegion: "Local model requirements",
  hostBlockerGpuTitle: "Local models need an NVIDIA GPU or Apple Silicon Mac",
  hostBlockerGpuAmdBody:
    "This computer has an AMD GPU, which isn't supported for local models yet.",
  hostBlockerGpuIntelBody:
    "This computer has an Intel GPU, which isn't supported for local models yet.",
  hostBlockerGpuNoneBody: "No supported GPU was found on this computer.",
  switchToByok: "Switch to BYOK",
  hostBlockerDriverTitle: "Update the NVIDIA driver to use local models",
  hostBlockerDriverBody:
    "The installed driver supports CUDA {detected}, while the local model engine requires CUDA {required} or newer.",
  hostBlockerDriverRequiredOnlyBody:
    "The local model engine needs an NVIDIA driver with CUDA {required} or newer.",
  hostBlockerDriverUnknownBody:
    "The installed NVIDIA driver is too old for the local model engine.",
  hostBlockerRuntimeTitle:
    "Install missing runtime dependencies to use local models",
  hostBlockerRuntimeLibrariesBody:
    "This computer is missing {libraries} (for example, libgomp1 on Ubuntu/Debian).",
  hostBlockerRuntimeGlibcBody:
    "This system has glibc {detected}, while the local model engine requires glibc {required} or newer.",
  hostBlockerRuntimeGenericBody:
    "This computer is missing a system library the local model engine needs.",
  debugBannerRegion: "Debug mode active",
  debugBannerTinyTitle: "Debug mode active (tiny)",
  debugBannerSimulateTitle: "Debug mode active (simulate)",
  debugBannerEnvBody:
    "LOCALMODELS_DEBUG is overriding the catalog. Unset it and restart Linger.",
  debugBannerConfigBody:
    "A debug config ({path}) is overriding the catalog. Run localmodels debug off or delete it.",
  debugBannerConfigBodyHidden:
    "A debug config on this computer is overriding the catalog. Turn off debug mode there.",

  // A Computer that reports no model library.
  libraryNotReportedTitle: "{computer} hasn't reported local models yet",
  libraryNotReportedBody:
    "It reports them once it connects with an up-to-date Linger app.",
  libraryToolFailedTitle: "Couldn't read the local models on {computer}",
  libraryToolFailedBody:
    "The local model tools on this computer didn't answer. Check that they're installed and working, then open this page again.",
  libraryToolNotInstalledTitle: "Local models aren't set up on {computer}",
  libraryToolNotInstalledBody:
    "Run Quick Install in the Linger desktop app on that computer to add them.",

  capabilityCoding: "Coding",
  capabilityMultilingual: "Multilingual",
  capabilityReasoning: "Reasoning",
  capabilityToolUse: "Tool use",
  capabilityVision: "Vision",
  architectureDense: "Dense",
  architectureMoe: "MoE",
  engineHintPolystrata: "Hybrid GPU + RAM expert offload",
  engineHintPolystrataUnified: "Apple Silicon Metal acceleration",
  engineHintStrata: "Hybrid GPU + RAM expert scheduling",
  engineHintStrataUnified: "Apple Silicon Metal scheduling",
  engineHintLlamaCpp: "All-in-VRAM native engine",
  engineHintLlamaCppUnified: "Unified memory native engine",
  engineHintLlamaCppSystem: "System memory native engine",
  engineHintPolystrataDetail:
    "PolyStrata engine: hybrid GPU + RAM expert offload, faster decoding and long-prompt prefill, and a prefix KV cache.",
  quantFidelityNearLossless: "Near-lossless",
  quantFidelityHighFidelityCompact: "High-fidelity compact",
  quantFidelityBalanced: "Balanced",
  quantFidelityCompact: "Compact",
  quantFidelityUltraCompact: "Ultra-compact",
  quantFidelityWithQuant: "{fidelity} · {quant}",
  baselineSavingsVram:
    "Saves {download} download · {memory} VRAM vs {reference}",
  baselineSavingsMemory:
    "Saves {download} download · {memory} memory vs {reference}",
  baselineSavingsDownload: "Saves {download} download vs {reference}",
  baselineSavingsVramOnly: "Saves {memory} VRAM vs {reference}",
  baselineSavingsMemoryOnly: "Saves {memory} memory vs {reference}",
  quantHintGsqRcoNearLossless:
    "GSQ-RCO precision quantization keeps near-lossless quality with a smaller download and memory footprint.",
  quantHintGsqRcoCompact:
    "GSQ-RCO precision quantization keeps high fidelity in a smaller download and memory footprint than standard 4-bit builds.",
  offloadGpuResident: "Full GPU",
  offloadHybridGpuRam: "Hybrid GPU + RAM",
  offloadUnified: "Unified memory",
  offloadCpu: "CPU only",
  offloadWithSlots: "{mode} · {slots}",
  reasonBestForHardware: "Best for this computer",
  reasonPolystrataEngine: "PolyStrata acceleration",
  reasonHybridOffload: "GPU + RAM offload",
  reasonFitsLowVram: "Runs on smaller GPUs",
  reasonSmallerFootprint: "Smaller download",
  reasonLongContext: "Long context",
  reasonPrefixCache: "Prefix cache",
  recommendedLoaded: "Recommended · Loaded",
  variantGroupRecommended: "{engine} · Recommended",
  factQuantization: "Quantization",
  factMemoryMode: "Memory mode",
  quantizationBits: "{label} · {bits} bpw",
  estimatedSpeed: "≈ {speed} tokens/s est.",
  concurrencySingle: "1 request at a time",
  concurrencyMultiple: "{count} concurrent requests",

  // Why a model-source switch, endpoint test or read failed.
  sourceAgentsWorking: "Agents on this computer are working on tasks.",
  sourceByokAuthFailed: "The endpoint rejected the API key.",
  sourceByokGatewayFailed: "The computer couldn't configure its BYOK profile.",
  sourceByokGatewayFailedDetail:
    "The computer couldn't configure its BYOK profile: {detail}",
  sourceByokInvalidConfig:
    "The computer can't use this endpoint. An HTTPS endpoint needs an API key; plain HTTP works only on this computer or your local network.",
  sourceByokNotFound:
    "Nothing answered at the endpoint's address, or it doesn't serve this model ID.",
  sourceByokUnreachable: "The computer couldn't reach the endpoint.",
  sourceByokUpstreamRejected: "The endpoint rejected the test request.",
  sourceNoRoom:
    "There isn't enough free memory on the computer to load that model. Close memory-heavy apps or unload another model, recheck memory, and try again.",
  sourceSwitchFailed: "The computer couldn't switch. Try again.",
  sourceForbidden:
    "Only the person who connected this computer can change its models.",
  sourceUnavailable:
    "This computer can't switch models. Update Linger on it, then try again.",
  sourceUnconfirmed:
    "The computer didn't answer in time. It may still be switching; check again in a minute.",
  sourceByokProbeUnconfirmed:
    "The computer didn't answer in time while checking the endpoint. Try again.",
  sourceRuntimeNotEnabled: "This AI runtime isn't set up on the computer.",
  sourceReadUnconfirmed: "The computer didn't answer in time. Try again.",
  sourceReadFailed:
    "Couldn't read how Agents on this computer get their model. Try again.",

  // Decoupled localmodels kit updates.
  kitUpdateBannerRegion: "Local models engine update",
  kitUpdateAvailableTitle: "Local models engine {version} is available",
  kitUpdateAvailableTitleGeneric: "A local models engine update is available",
  kitUpdateDownloadSize: "{size} download",
  kitUpdateActionUpdate: "Update",
  kitUpdateActionUpdating: "Updating…",
  kitUpdateActionCheck: "Check for updates",
  kitUpdateActionChecking: "Checking…",
  kitUpdateActionRetry: "Retry",
  kitUpdateActionRollback: "Roll back to previous",
  kitUpdateActionRollingBack: "Rolling back…",
  kitUpdateActionDismiss: "Dismiss",
  kitUpdateIncompatibleTitle:
    "Local models engine {version} requires a newer version of Linger",
  kitUpdateIncompatibleTitleGeneric:
    "A local models engine update requires a newer version of Linger",
  kitUpdateIncompatibleBody:
    "Update Linger to {minVersion} or newer to install this local models engine update.",
  kitUpdateIncompatibleBodyGeneric:
    "Update Linger on this computer to install this local models engine update.",
  kitUpdateDownloadingTitle: "Downloading local models engine {version}…",
  kitUpdateDownloadingTitleGeneric: "Downloading local models engine update…",
  kitUpdateDownloadProgress: "{downloaded} / {total}",
  kitUpdateVerifyingTitle: "Verifying local models engine update…",
  kitUpdateWaitingForJobsTitle:
    "Waiting for active local model tasks to finish before switching…",
  kitUpdateActivatingTitle: "Activating new local models engine…",
  kitUpdateRolledBackTitle:
    "Rolled back local models engine from {from} to {to}",
  kitUpdateRolledBackTitleGeneric:
    "Rolled back local models engine to the previous version",
  kitUpdateRolledBackBody:
    "The new engine did not pass the live health check, so Linger restored the previous version automatically.",
  kitUpdateManualRolledBackTitle:
    "Reverted local models engine from {from} to {to}",
  kitUpdateManualRolledBackTitleGeneric:
    "Reverted local models engine to the previous version",
  kitUpdateManualRolledBackBody:
    "Version {from} will be skipped until a newer release is available.",
  kitUpdateManualRolledBackBodyGeneric:
    "The previous local models engine version is now active.",
  kitRollbackConfirmTitle: "Roll back local models engine?",
  kitRollbackConfirmBody:
    "Revert to the previous version and skip {version} until a newer release is available.",
  kitRollbackConfirmBodyGeneric:
    "Revert to the previous version and skip the current version until a newer release is available.",
  kitRollbackConfirmAction: "Confirm rollback",
  kitRollbackCancelAction: "Cancel",
  kitUpdateFailedTitle: "Local models engine update failed",
  kitUpdateFailedBody:
    "The update could not finish on this computer. Try again.",
  kitDetailsHeading: "Local models engine",
  kitDetailsVersion: "Version",
  kitDetailsVersionUnknown: "Unknown",
  kitDetailsStatus: "Status",
  kitDetailsLastChecked: "Last checked",
  kitDetailsLastUpdated: "Last updated",
  kitOriginBundled: "Bundled",
  kitOriginActive: "Updated",
  kitOriginDev: "Dev",
  kitStateIdle: "Ready",
  kitStateChecking: "Checking for updates…",
  kitStateUpToDate: "Up to date",
  kitStateAvailable: "Update {version} available",
  kitStateAvailableGeneric: "Update available",
  kitStateIncompatible: "Requires Linger {minVersion}+",
  kitStateIncompatibleGeneric: "Requires newer Linger",
  kitStateDownloading: "Downloading update…",
  kitStateVerifying: "Verifying update…",
  kitStateWaitingForJobs: "Waiting for active tasks…",
  kitStateActivating: "Activating update…",
  kitStateRolledBack: "Rolled back to {version}",
  kitStateRolledBackGeneric: "Rolled back",
  kitStateFailed: "Last update failed",
  kitStateDisabled: "Updates disabled",
  kitRefusalOffline:
    "This computer is offline. Reconnect it in Computers settings, then try again.",
  kitRefusalForbidden:
    "Only the person who connected this computer can update its local models engine.",
  kitRefusalUnsupported:
    "This computer does not support independent local models engine updates yet.",
  kitRefusalDisabled:
    "Local models engine updates are disabled on this computer.",
  kitRefusalInProgress:
    "Another local models engine update is already in progress.",
  kitRefusalNoRollbackTarget:
    "There is no previous local models engine version to roll back to.",
  kitRefusalFailed:
    "This computer couldn't start the engine update action. Try again.",
  kitRefusalUnconfirmed:
    "This computer didn't confirm in time. Check the status in a moment.",
  kitRefusalServiceUnavailable:
    "Linger couldn't reach this computer. Try again.",

  // In-place per-model inference engine upgrades.
  refusalEngineUpgradeUnsupported:
    "This computer's local models engine doesn't support in-place upgrades yet. Update the local models engine first.",
  refusalModelBusy:
    "This model is answering a request right now. Wait for the reply to finish or stop active tasks before upgrading.",
  refusalAgentHasActiveRuns:
    "Active Agent runs are using this model right now.",
  engineUpgradeTooltip: "{installed} — {target} available",
  engineUpgradeTooltipGeneric: "{installed} — Engine update available",
  engineUpgradeHeading: "Engine update",
  engineUpgradeVersionTransition: "{installed} → {target}",
  engineUpgradeActionTo: "Upgrade to {version}",
  engineUpgradeActionGeneric: "Upgrade engine",
  engineUpgradeActionRestart: "Restart to update",
  engineUpgradeDownloadSize: "{size} download",
  engineUpgradeWeightsPreserved:
    "Model weights are preserved (no re-download).",
  engineUpgradeStagingTitle: "Downloading engine…",
  engineUpgradeStagingProgress: "{downloaded} / {total}",
  engineUpgradeStagingProgressSpeed: "{downloaded} / {total} · {speed}/s",
  engineUpgradeWaitingTitle: "Waiting for current reply to finish…",
  engineUpgradeRestartingTitle: "Restarting engine…",
  engineUpgradeRolledBackTitle:
    "Couldn't start {target}; reverted to {installed}.",
  engineUpgradeRolledBackTitleGeneric:
    "Couldn't start the new engine; reverted to the previous working engine.",
  engineUpgradeFailedTitle: "Engine upgrade couldn't finish.",
  engineUpgradeBlockedDriver:
    "Engine {version} requires a newer NVIDIA graphics driver on this computer.",
  engineUpgradeBlockedDriverGeneric:
    "The newer engine requires an updated NVIDIA graphics driver on this computer.",
  engineUpgradeBlockedPlatform:
    "This engine update isn't supported on this computer's platform.",
  engineUpgradeBlockedGlibc:
    "This computer's system C library (glibc) is too old for the new engine.",
  engineUpgradeBlockedHostLibrary:
    "This computer is missing a required system runtime library for the new engine.",
  engineUpgradeBlockedDisk:
    "Free up disk space on this computer before upgrading this engine.",
  engineUpgradeBlockedRetired:
    "This model is retired and can no longer receive engine upgrades.",
  engineUpgradeBlockedWeightsChanged:
    "This update requires updated model weights; remove and re-download the model to switch.",
  engineUpgradeBlockedGeneric:
    "This engine update can't be installed on this computer right now.",
  upgradeEngineDialogTitle: "Upgrade engine for {name}?",
  upgradeEngineDialogBusyTitle: "{name} is currently answering a reply",
  upgradeEngineDialogRestartNote:
    "The model will restart briefly to switch to the updated engine. Model weights are preserved (no re-download).",
  upgradeEngineDialogAffected: {
    one: "Used by {names}. It will briefly reconnect during restart.",
    other: "Used by {names}. They will briefly reconnect during restart.",
  },
  upgradeEngineDialogBusyAgents: {
    one: "{names} is currently replying with this model. Choose whether to upgrade after the reply finishes or stop active tasks now.",
    other:
      "{names} are currently replying with this model. Choose whether to upgrade after their replies finish or stop active tasks now.",
  },
  upgradeEngineDialogBusyGeneric:
    "This model is currently answering an active request. Choose whether to upgrade after the reply finishes or stop active tasks now.",
  upgradeEngineDialogNoDownload: "Engine already staged — no download needed.",
  upgradeEngineConfirmAfterReply: "Upgrade after current reply",
  upgradeEngineConfirmForceNow: "Stop active tasks & upgrade now",

  // What freeing memory other apps hold would unlock.
});
