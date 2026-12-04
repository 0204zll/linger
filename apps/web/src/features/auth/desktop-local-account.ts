import { useEffect, useState } from "react";

export type DesktopLocalAccountSignIn =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

// The desktop app's sign-in with the owner account of the Linger it installed
// on this computer (`window.lingerDesktop.localAccount`). The desktop reads
// the account file and signs this window in itself; the page never sees the
// password.
export interface DesktopLocalAccount {
  available(): Promise<boolean>;
  signIn(): Promise<DesktopLocalAccountSignIn>;
  syncEmail?(): Promise<void>;
  syncPassword?(password: string): Promise<void>;
}

function desktopLocalAccount(): DesktopLocalAccount | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: { localAccount?: DesktopLocalAccount } })
        .lingerDesktop?.localAccount;
}

export async function syncDesktopLocalAccountEmail(): Promise<void> {
  const api = desktopLocalAccount();
  if (!api?.syncEmail) return;
  await api.syncEmail().catch(() => undefined);
}

export async function syncDesktopLocalAccountPassword(
  password: string,
): Promise<void> {
  const api = desktopLocalAccount();
  if (!api?.syncPassword) return;
  await api.syncPassword(password).catch(() => undefined);
}

// How often the page asks again whether the desktop can still sign it in:
// the local services can stop, or another program take their port, while
// the page is open.
export const DESKTOP_LOCAL_ACCOUNT_CHECK_MS = 15_000;

export const DESKTOP_LOCAL_RECOVERY_COOLDOWN_MS = 30_000;

const DESKTOP_LOCAL_SIGNED_OUT_KEY = "linger:desktop-local-signed-out";

let silentSignInInFlight: Promise<boolean> | null = null;
let silentSignInCooldownUntil = 0;

export function markDesktopLocalAccountSignedOut(): void {
  try {
    window.localStorage.setItem(DESKTOP_LOCAL_SIGNED_OUT_KEY, "1");
  } catch {
    // Restricted storage cannot persist the marker; explicit logout still navigates to /login.
  }
}

export function clearDesktopLocalAccountSignedOut(): void {
  try {
    window.localStorage.removeItem(DESKTOP_LOCAL_SIGNED_OUT_KEY);
  } catch {
    // Ignore restricted storage.
  }
}

export function isDesktopLocalAccountSignedOut(): boolean {
  try {
    return window.localStorage.getItem(DESKTOP_LOCAL_SIGNED_OUT_KEY) === "1";
  } catch {
    return false;
  }
}

export function trySilentDesktopLocalSignIn(): Promise<boolean> {
  const api = desktopLocalAccount();
  if (!api || isDesktopLocalAccountSignedOut()) {
    return Promise.resolve(false);
  }
  if (Date.now() < silentSignInCooldownUntil) {
    return Promise.resolve(false);
  }
  if (silentSignInInFlight) {
    return silentSignInInFlight;
  }
  const attempt = (async () => {
    try {
      const available = await api.available().catch(() => false);
      if (isDesktopLocalAccountSignedOut()) {
        return false;
      }
      if (!available) {
        silentSignInCooldownUntil =
          Date.now() + DESKTOP_LOCAL_RECOVERY_COOLDOWN_MS;
        return false;
      }
      const result = await api.signIn().catch(() => ({
        ok: false as const,
        message: "",
      }));
      if (isDesktopLocalAccountSignedOut()) {
        return false;
      }
      if (result.ok) {
        return true;
      }
      silentSignInCooldownUntil =
        Date.now() + DESKTOP_LOCAL_RECOVERY_COOLDOWN_MS;
      return false;
    } finally {
      silentSignInInFlight = null;
    }
  })();
  silentSignInInFlight = attempt;
  return attempt;
}

export function resetDesktopLocalSignInStateForTest(): void {
  silentSignInInFlight = null;
  silentSignInCooldownUntil = 0;
  clearDesktopLocalAccountSignedOut();
}

/**
 * The account sign-in when this page runs in the desktop app and shows the
 * Linger installed on this computer, while its server answers as itself;
 * undefined in a browser, in older desktop builds and for any other server.
 * Asked again every DESKTOP_LOCAL_ACCOUNT_CHECK_MS and whenever the window
 * comes back into view.
 */
export function useDesktopLocalAccount(): DesktopLocalAccount | undefined {
  const [account, setAccount] = useState<DesktopLocalAccount>();
  useEffect(() => {
    const api = desktopLocalAccount();
    if (!api) return;
    let active = true;
    let checking = false;
    const check = () => {
      if (checking || document.visibilityState === "hidden") return;
      checking = true;
      void api
        .available()
        .catch(() => false)
        .then((available) => {
          if (active) setAccount(available ? api : undefined);
        })
        .finally(() => {
          checking = false;
        });
    };
    check();
    const timer = window.setInterval(check, DESKTOP_LOCAL_ACCOUNT_CHECK_MS);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);
  return account;
}
