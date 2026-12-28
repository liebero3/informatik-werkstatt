import type { AuthClient } from "@oide/client-core";

/**
 * Keeps links between the IDE and the cockpit signed in where no session cookie does it: in the iPad
 * app, on shared devices and after an LMS launch. A click on such a link adds a one-time code to its
 * address, and the browser then opens it as usual. Returns a function that stops this.
 */
export function keepLinksSignedIn(authClient: AuthClient): () => void {
  let restoreLink = (): void => {};
  const onClick = (event: MouseEvent): void => {
    // The second click of a double click can come before the timer below.
    restoreLink();
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    // The secondary button opens a menu.
    if (!(link instanceof HTMLAnchorElement) || event.defaultPrevented || event.button === 2) {
      return;
    }
    const { origin, pathname, search } = link;
    const isCockpit = pathname === "/cockpit";
    if (origin !== location.origin || !(isCockpit || /^\/app(\/|$)/.test(pathname))) {
      return;
    }
    const plain = { href: link.getAttribute("href")!, target: link.target };
    const code = authClient.handOffSession();
    if (code !== null) {
      link.href = isCockpit
        ? `${pathname}${search}#code=${code}`
        : `/app/dock-handoff#code=${code}&next=${encodeURIComponent(pathname + search)}`;
    }
    if (isCockpit && window.self !== window.top) {
      // The cockpit refuses to be shown inside a frame.
      link.target = "_blank";
      link.relList.add("noopener");
    }
    // The browser reads the address right after this event; the code works only once.
    restoreLink = () => {
      link.setAttribute("href", plain.href);
      link.target = plain.target;
      restoreLink = () => {};
    };
    setTimeout(restoreLink);
  };
  document.addEventListener("click", onClick);
  document.addEventListener("auxclick", onClick);
  return () => {
    document.removeEventListener("click", onClick);
    document.removeEventListener("auxclick", onClick);
  };
}

/** Follows such a link from code, for example once the open task has been saved. */
export function followLink(href: string): void {
  const link = document.createElement("a");
  link.href = href;
  document.body.append(link);
  link.click();
  link.remove();
}
