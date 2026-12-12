import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts/common";
import { SafeMarkdown } from "@oide/ui";
import "@oide/ui/styles/tokens.css";
import "@oide/ui/styles/workbench.css";

type ControlSurface = "cockpit" | "beamer";

function ControlApp() {
  const initialSurface: ControlSurface = window.location.pathname.includes("/beamer")
    ? "beamer"
    : "cockpit";
  const [surface, setSurface] = useState<ControlSurface>(initialSurface);
  const [theme, setTheme] = useState<ThemeId>(
    initialSurface === "beamer" ? "hc-light" : "light",
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  return (
    <div
      class="oide-shell"
      data-theme={theme}
      data-profile="sek2"
      style={{ gridTemplateRows: "var(--oide-topbar-h) 1fr var(--oide-bottomtray-h)" }}
    >
      <header class="oide-zone-a">
        <div class="oide-topbar-group">
          <strong class="oide-topbar-title">
            {surface === "beamer"
              ? "Informatik-Werkstatt — Beamer (0 PII)"
              : "Informatik-Werkstatt — Lehrer-Cockpit"}
          </strong>
        </div>
        <div class="oide-topbar-group">
          <button
            type="button"
            class={`oide-btn${surface === "cockpit" ? " oide-btn--primary" : ""}`}
            onClick={() => {
              setSurface("cockpit");
              setTheme("light");
            }}
          >
            Cockpit
          </button>
          <button
            type="button"
            class={`oide-btn${surface === "beamer" ? " oide-btn--primary" : ""}`}
            onClick={() => {
              setSurface("beamer");
              setTheme("hc-light");
            }}
          >
            Beamer (HC)
          </button>
        </div>
      </header>

      <main style={{ padding: "24px", overflow: "auto" }}>
        {surface === "beamer" ? (
          <SafeMarkdown
            markdown={`# Dual-Screen-Plenum (Zone 2)

- **Hoher Kontrast (\`hc-light\`, >= 7:1)** für Klassenraum-Beamer aktiv.
- **Konstruktive PII-Firewall:** 0 Namen, 0 User-IDs, 0 Ausführungs-Worker in Zone 2.
- Bereit für \`/beamer\`-Snapshot-Slots & Live-Annotationen in PR #7.`}
          />
        ) : (
          <SafeMarkdown
            markdown={`# Lehrer-Cockpit & SpeedGrader (Zone 2)

- **Zone-2-Sicherheitsgarantie:** \`worker-src 'none'\`, \`frame-ancestors 'none'\`.
- Bereit für Kurs-Live-Matrix, Hilfe-Queue, SpeedGrader und Bug-Cluster-Triage in PR #7.`}
          />
        )}
      </main>

      <footer class="oide-zone-e">
        <span>Zone 2 (Control) · 0 Execution-Worker</span>
        <span>Theme: {theme}</span>
      </footer>
    </div>
  );
}

const root = document.getElementById("app");
if (root !== null) {
  render(<ControlApp />, root);
}
