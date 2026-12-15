import { defineMessages } from "@/i18n/messages";

/** Voice setup guidance and provider key validation. */
export const voiceKeyMessages = defineMessages("voiceKey", {
  title: "{provider} key",
  turnOnVoice: "Turn on voice",
  manageInVoiceSettings: "Manage the {provider} key in Voice → Cloud.",
  sonioxPurpose: "Speech to text for meetings, Pocket Notes, and chat.",
  livePurpose: "Real-time voice chat with agents.",
  openaiPurpose:
    "GPT-Live 1.1 voice calls with agents and tools. Uses your OpenAI API credits.",
  apiKey: "{provider} API key",
  turningOn: "Turning on voice…",
  setupFailed: "Voice could not be turned on. Try again.",
  invalidKey: "Enter a valid API key.",
  keyRejected: "{provider} rejected this key. Check it and try again.",
  noBalance:
    "Your {provider} account is out of balance or reached its monthly budget. Add funds or raise the budget in the {provider} Console, then try again.",
  noRealtimePermission:
    "This key cannot use {provider} real-time transcription. Allow it for the key in the {provider} Console, or use another key.",
  keyFromEnvironment:
    "This server sets the {provider} key with {variable}, so it cannot be changed here.",
  storageUnavailable:
    "This server cannot store keys. Whoever runs it must set {storageVariable}.",
  rateLimited: "{provider} is limiting requests. Wait a moment and try again.",
  openaiCheck: "Saving checks model access. Calls use your OpenAI API credits.",
  providerUnreachable:
    "Could not reach {provider} to check the key. Try again in a moment.",
  voiceOff: "Voice is turned off on this server.",
  saveFailed: "Could not save the key. Try again.",
  savedKeyReadyNotice:
    "A {provider} API key is already saved. Switch transcription to {provider} to use it now.",
  useProvider: "Use {provider}",
  replaceKey: "Replace key",
  switchFailed: "Could not switch transcription to {provider}. Try again.",
});
