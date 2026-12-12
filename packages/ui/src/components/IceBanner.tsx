import { useEffect, useState } from "preact/hooks";
import type { ReproCaptureService } from "@oide/client-core";

export interface IceBannerProps {
  /** Deterministic fingerprint of the internal compiler/runtime error. */
  readonly fingerprint: string | null;
  readonly messageDe?: string;
  readonly reproService: ReproCaptureService;
  readonly onReportClick: () => void;
  readonly onDismiss?: () => void;
}

/**
 * Anti-nag Auto-ICE banner: shown at most once per error fingerprint per session
 * via `ReproCaptureService.claimAutoIceBanner()`.
 */
export function IceBanner({
  fingerprint,
  messageDe = "Hoppla – hier ist ein interner Fehler aufgetreten. Lehrkraft anonym Bescheid geben?",
  reproService,
  onReportClick,
  onDismiss,
}: IceBannerProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (fingerprint === null || fingerprint.trim().length === 0) {
      setVisible(false);
      return;
    }
    const claimed = reproService.claimAutoIceBanner(fingerprint);
    setVisible(claimed);
  }, [fingerprint, reproService]);

  if (!visible) {
    return null;
  }

  return (
    <div class="oide-ice-banner" role="alert">
      <span>{messageDe}</span>
      <div class="oide-topbar-group">
        <button
          type="button"
          class="oide-btn oide-btn--compact oide-btn--primary"
          onClick={() => {
            setVisible(false);
            onReportClick();
          }}
        >
          Anonym melden
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          aria-label="Hinweis schließen"
          onClick={() => {
            setVisible(false);
            onDismiss?.();
          }}
        >
          Später
        </button>
      </div>
    </div>
  );
}
