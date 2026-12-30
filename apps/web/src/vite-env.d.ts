/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Commit of this build, set by the Dockerfile. */
  readonly VITE_APP_BUILD_SHA?: string;
  /** `"1"` when built with `OIDE_STATIC_MODE=1` (`pnpm build:static`), `"0"` otherwise. */
  readonly VITE_OIDE_STATIC_MODE?: string;
  /** Configured public base path for static deployments (`OIDE_STATIC_BASE`). */
  readonly VITE_OIDE_STATIC_BASE?: string;
}
