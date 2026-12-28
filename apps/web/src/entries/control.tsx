import { render } from "preact";
import "@oide/ui/styles/tokens.css";
import "@oide/ui/styles/workbench.css";
import { BeamerApp } from "../control/BeamerApp.js";
import { CockpitApp } from "../control/CockpitApp.js";
import { isSharedAppDevice } from "../school-login.js";

function ControlRouter({ isSharedApp }: { readonly isSharedApp: boolean }) {
  const pathname = window.location.pathname;
  if (pathname === "/beamer" || pathname.startsWith("/beamer/")) {
    return <BeamerApp />;
  }
  return <CockpitApp isSharedApp={isSharedApp} />;
}

const root = document.getElementById("app");
if (root !== null) {
  void isSharedAppDevice().then((isSharedApp) =>
    render(<ControlRouter isSharedApp={isSharedApp} />, root),
  );
}
