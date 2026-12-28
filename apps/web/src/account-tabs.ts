import { generateClientSessionUuid, type AuthClient } from "@oide/client-core";
import { describeLoginError } from "./school-login.js";

/**
 * What the tabs of this browser tell each other about the account. Only sent, never stored. Pages
 * inside an LMS do not hear the tabs outside of it.
 */
export type TabMessage =
  | { readonly kind: "signed-in"; readonly userId: string }
  /** `isWipe`: the device is to be ready for the next person, so guests clear their page as well. */
  | { readonly kind: "signed-out"; readonly isWipe: boolean }
  /** How a login went that the page `pageId` opened in a window of its own. */
  | {
      readonly kind: "login-finished";
      readonly pageId: string;
      /** `null` if the session cookie does without a one-time code. */
      readonly code: string | null;
      /** The fragment that explains a failed login, see `describeLoginError`. */
      readonly fragment: string;
    }
  | { readonly kind: "login-received"; readonly pageId: string };

/** Names this page for the login window it opens. */
export const PAGE_ID = generateClientSessionUuid();

const CHANNEL_NAME = "oide-account";

interface Envelope {
  readonly from: string;
  readonly message: TabMessage;
}

/** `null` where the browser refuses it, such as Firefox in a frame without cross-site cookies. */
function openChannel(): BroadcastChannel | null {
  try {
    return new BroadcastChannel(CHANNEL_NAME);
  } catch {
    return null;
  }
}

/** Without it every tab is on its own, but signing in and out still works. */
export function canReachOtherTabs(): boolean {
  const channel = openChannel();
  channel?.close();
  return channel !== null;
}

export function tellOtherTabs(message: TabMessage): void {
  const channel = openChannel();
  channel?.postMessage({ from: PAGE_ID, message } satisfies Envelope);
  channel?.close();
}

/** Returns a function that stops listening. */
export function listenToOtherTabs(onMessage: (message: TabMessage) => void): () => void {
  const channel = openChannel();
  if (channel === null) {
    return () => {};
  }
  channel.onmessage = ({ data }: MessageEvent<Envelope>) => {
    if (data.from !== PAGE_ID) {
      onMessage(data.message);
    }
  };
  return () => channel.close();
}

/** Notices when another tab signs somebody in with the cookie that this page relies on. */
export function followCookieLogin(authClient: AuthClient, message: TabMessage): void {
  const { principal, hasBearerToken, sessionEnd } = authClient.getState();
  if (principal === null || hasBearerToken) {
    return;
  }
  if (message.kind === "signed-in") {
    if (message.userId !== principal.userId) {
      authClient.reportOtherAccount();
    } else if (sessionEnd === null) {
      return;
    }
  } else if (
    message.kind !== "login-finished" ||
    message.code !== null ||
    describeLoginError(message.fragment) !== null
  ) {
    return;
  }
  // If the server cannot be reached, everything stays as it is.
  void authClient.signIn(null).catch(() => {});
}

/**
 * Before somebody tries again to save: this page may not have heard that its account is back, such
 * as inside an LMS.
 */
export async function lookForOwnLogin(authClient: AuthClient): Promise<void> {
  const { hasBearerToken, sessionEnd } = authClient.getState();
  if (sessionEnd !== null && !hasBearerToken) {
    await authClient.signIn(null).catch(() => {});
  }
}

/** Tells the other tabs whose session the cookie keeps as soon as this page learns it. */
export function announceCookieLogin(authClient: AuthClient): () => void {
  let announced: string | null = null;
  return authClient.onAuthChange(({ principal, hasBearerToken, sessionEnd }) => {
    const userId =
      principal !== null && !hasBearerToken && sessionEnd === null ? principal.userId : null;
    if (userId !== null && userId !== announced) {
      tellOtherTabs({ kind: "signed-in", userId });
    }
    announced = userId;
  });
}
