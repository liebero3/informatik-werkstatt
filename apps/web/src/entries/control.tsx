import { render } from "preact";
import "@oide/ui/styles/tokens.css";
import "@oide/ui/styles/workbench.css";
import { BeamerApp } from "../control/BeamerApp.js";
import { CockpitApp } from "../control/CockpitApp.js";

function ControlRouter() {
  const pathname = window.location.pathname;
  if (pathname === "/beamer" || pathname.startsWith("/beamer/")) {
    return <BeamerApp />;
  }
  return <CockpitApp />;
}

const root = document.getElementById("app");
if (root !== null) {
  render(<ControlRouter />, root);
}
