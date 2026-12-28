/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Commit of this build, set by the Dockerfile. */
  readonly VITE_APP_BUILD_SHA?: string;
}
