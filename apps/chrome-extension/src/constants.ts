export const NATIVE_HOST_NAME = "com.heylinger.computer";

// Deterministic ID derived from the public key pinned in static/manifest.json.
export const LINGER_DEV_EXTENSION_ID = "dlcekmdooeiimphejbclfcgfcgdamaee";

// Protocol versions accepted from Playwright MCP's CDPRelayServer.
export const MIN_RELAY_PROTOCOL_VERSION = 2;
export const MAX_RELAY_PROTOCOL_VERSION = 2;

export const KEEPALIVE_INTERVAL_MS = 20_000;
export const NATIVE_RECONNECT_ALARM = "linger-native-reconnect";
export const NATIVE_RECONNECT_MINUTES = 0.5;
export const NATIVE_REQUEST_TIMEOUT_MS = 10_000;
