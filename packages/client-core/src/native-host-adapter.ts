import type {
  NativeCommandEvent,
  NativeDiagnostics,
  NativeDirtyFileSnapshot,
  NativeEditorContext,
  NativeEnvironment,
  NativeExamEvent,
  NativeSaveAckEvent,
  OideNativeBridgeV1,
} from "@oide/contracts";
import type {
  KeepaliveItem,
  KeepaliveNativeBypassAdapter,
} from "./keepalive-scheduler.js";

/**
 * Minimal target interface implemented by `SaveEngine` for native iPadOS bridge integration.
 */
export interface NativeSaveEngineTarget {
  collectDirtySnapshots(): readonly NativeDirtyFileSnapshot[];
  applyNativeSaveAck(ack: NativeSaveAckEvent): Promise<void>;
}

/**
 * Minimal target interface implemented by `AuthClient` for syncing the short-lived
 * in-RAM Bearer token to the native iPadOS `BackgroundSaveManager` (0 bytes persistent).
 */
export interface NativeAuthClientTarget {
  getAccessToken(): string | null;
  onAuthChange(listener: () => void): () => void;
}

/**
 * Container object inspected for `oideNative` (defaults to `globalThis`).
 */
export interface NativeBridgeHostGlobal {
  readonly oideNative?: unknown;
}

/**
 * Runtime type guard validating that a host-injected `window.oideNative` object
 * conforms to `OideNativeBridgeV1` (`protocolVersion === 1`).
 */
export function isOideNativeBridgeV1(candidate: unknown): candidate is OideNativeBridgeV1 {
  if (typeof candidate !== "object" || candidate === null) {
    return false;
  }
  const obj = candidate as Record<string, unknown>;
  return (
    obj["protocolVersion"] === 1 &&
    typeof obj["getEnvironment"] === "function" &&
    typeof obj["getDiagnostics"] === "function" &&
    typeof obj["registerDirtyCollector"] === "function" &&
    typeof obj["onNativeSaveAck"] === "function" &&
    typeof obj["flushPendingOfflineSaves"] === "function"
  );
}

/** The app answers from memory, so this is only for one that does not answer at all. */
const ENVIRONMENT_TIMEOUT_MS = 3000;

/**
 * Safe typed wrapper around `window.oideNative` (v1) with graceful no-op fallback
 * on standard web browsers and Node 26 test environments.
 */
export class NativeHostAdapter implements KeepaliveNativeBypassAdapter {
  private readonly bridge: OideNativeBridgeV1 | null;
  private activeSaveBindingToken = 0;

  constructor(hostGlobal: NativeBridgeHostGlobal = globalThis as NativeBridgeHostGlobal) {
    this.bridge = isOideNativeBridgeV1(hostGlobal.oideNative)
      ? hostGlobal.oideNative
      : null;
  }

  /**
   * Returns `true` when running inside the iPadOS thin shell with `window.oideNative` v1.
   */
  isAvailable(): boolean {
    return this.bridge !== null;
  }

  /**
   * Returns the underlying bridge instance, or `null` on plain web browsers.
   */
  getBridge(): OideNativeBridgeV1 | null {
    return this.bridge;
  }

  async getEnvironment(): Promise<NativeEnvironment | null> {
    if (this.bridge === null) {
      return null;
    }
    return this.bridge.getEnvironment();
  }

  /**
   * Whether this is the iPadOS app on a device that several people use. Without a readable answer
   * in time the app counts as shared, so that nothing is left behind there.
   */
  async isSharedDevice(): Promise<boolean> {
    if (this.bridge === null) {
      return false;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ENVIRONMENT_TIMEOUT_MS);
    });
    try {
      const environment = await Promise.race([this.bridge.getEnvironment(), timeout]);
      return environment?.sharedDevice !== false;
    } catch {
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  async getDiagnostics(): Promise<NativeDiagnostics | null> {
    if (this.bridge === null) {
      return null;
    }
    return this.bridge.getDiagnostics();
  }

  setAuthToken(token: string | null): void {
    this.bridge?.setAuthToken?.(token);
  }

  /**
   * Synchronizes the short-lived in-RAM Bearer token from `AuthClient` to the native
   * iPadOS host so `BackgroundSaveManager` can authorize background `PUT` requests.
   * Clears the native token on unbind (zero persistent storage).
   */
  bindAuthClient(authClient: NativeAuthClientTarget): () => void {
    if (this.bridge === null) {
      return () => {};
    }
    const syncToken = () => {
      this.setAuthToken(authClient.getAccessToken());
    };
    syncToken();
    const unsubscribe = authClient.onAuthChange(syncToken);
    return () => {
      unsubscribe();
      this.setAuthToken(null);
    };
  }

  setEditorContext(context: NativeEditorContext): void {
    this.bridge?.setEditorContext(context);
  }

  onCommand(handler: (event: NativeCommandEvent) => void): () => void {
    if (this.bridge === null) {
      return () => {};
    }
    return this.bridge.onCommand(handler);
  }

  onInsertText(handler: (text: string) => void): () => void {
    if (this.bridge === null) {
      return () => {};
    }
    return this.bridge.onInsertText(handler);
  }

  onExamEvent(handler: (event: NativeExamEvent) => void): () => void {
    if (this.bridge === null) {
      return () => {};
    }
    return this.bridge.onExamEvent(handler);
  }

  async wipeSharedDevice(): Promise<void> {
    if (this.bridge === null) {
      return;
    }
    await this.bridge.wipeSharedDevice();
  }

  async flushPendingOfflineSaves(): Promise<{
    readonly flushedCount: number;
    readonly remainingCount: number;
  } | null> {
    if (this.bridge === null) {
      return null;
    }
    return this.bridge.flushPendingOfflineSaves();
  }

  /**
   * Wires `SaveEngine` dirty snapshot collection and native save acknowledgements
   * to `window.oideNative`. Returns an unsubscribe callback that detaches both
   * the ack listener and the dirty snapshot collector so late callbacks never
   * confirm edits on a replaced or disposed `SaveEngine`.
   */
  bindSaveEngine(saveEngine: NativeSaveEngineTarget): () => void {
    if (this.bridge === null) {
      return () => {};
    }
    const bindingToken = ++this.activeSaveBindingToken;
    let active = true;
    const bridge = this.bridge;

    bridge.registerDirtyCollector(() => {
      if (!active || this.activeSaveBindingToken !== bindingToken) {
        return [];
      }
      return saveEngine.collectDirtySnapshots();
    });

    const unsubscribeAck = bridge.onNativeSaveAck((ack) => {
      if (!active || this.activeSaveBindingToken !== bindingToken) {
        return;
      }
      void saveEngine.applyNativeSaveAck(ack);
    });

    return () => {
      if (!active) {
        return;
      }
      active = false;
      unsubscribeAck();
      if (this.activeSaveBindingToken === bindingToken) {
        bridge.registerDirtyCollector(() => []);
      }
    };
  }

  /**
   * `KeepaliveNativeBypassAdapter` hook: delegates `pagehide` flush to native iPadOS
   * background save handling (no 64 KiB browser keepalive cap).
   */
  async flushOnPagehide(_items: readonly KeepaliveItem[]): Promise<void> {
    if (this.bridge === null) {
      return;
    }
    await this.bridge.flushPendingOfflineSaves();
  }
}
