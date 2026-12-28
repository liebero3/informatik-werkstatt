/**
 * Runs inside the previewed page and reports console output, errors, files that did not load and
 * clicks on links to `apps/web/src/entries/sandbox.ts`, which forwards them to the IDE.
 *
 * The page gets the source text of this function, so it must not use anything defined outside.
 * It lives here instead of in the sandbox entry because of the size budget of that page.
 */
function previewBridge(runId: number): void {
  const maxMessages = 100;
  const maxChars = 1000;
  const sent = { output: 0, error: 0 };

  const post = (level: string, message: string, details?: object): void =>
    parent.postMessage(
      { type: "console", runId, level, message: message.slice(0, maxChars), ...details },
      "*",
    );

  /** Errors have a limit of their own, so that they still appear after a lot of output. */
  const postLimited = (level: string, message: string, details?: object): void => {
    const kind = level === "error" || level === "load" ? "error" : "output";
    sent[kind] += 1;
    if (sent[kind] <= maxMessages) {
      post(level, message, details);
    } else if (sent[kind] === maxMessages + 1) {
      post("limit", "");
    }
  };

  /** Similar to JSON, but also shows `undefined`, `NaN`, functions, elements, maps and sets. */
  const format = (value: unknown): string => {
    // Every value needs at least one character, so more of them would be cut off anyway.
    let remaining = maxChars;
    const show = (x: any, parents: readonly unknown[]): string => {
      if (typeof x === "string") {
        return parents.length > 0 ? JSON.stringify(x) : x;
      }
      if (x === null || typeof x !== "object") {
        return String(x);
      }
      if (x instanceof Error) {
        // Chromium starts the stack with a title, Safari does not. That title is also outdated if the
        // program changes `name`, so only the calls are taken from there.
        // A file whose name contains a space appears in it with its whole content as a `data:` URL.
        const stack = (x.stack ?? "").replace(/data:[^:\s]+/g, "…");
        const title = String(x);
        const calls = stack.slice(Math.max(0, stack.search(/^ +at /m)));
        return calls.startsWith(title) ? calls : `${title}\n${calls}`;
      }
      if (x instanceof Node) {
        // The start tag is enough to recognize an element.
        return (x.cloneNode() as Element).outerHTML ?? x.nodeName;
      }
      if (x instanceof Date) {
        return String(x);
      }
      remaining -= 1;
      if (remaining < 0 || parents.includes(x)) {
        return "…";
      }
      const path = [...parents, x];
      // Generators have neither: reading them here would change what the program does.
      if (Symbol.iterator in x && ("length" in x || "size" in x)) {
        const items: string[] = [];
        for (const item of x) {
          if (items.push(show(item, path)) > maxChars) {
            break;
          }
        }
        return `${Array.isArray(x) ? "" : x.constructor.name}[${items.join(",")}]`;
      }
      const fields = Object.keys(x).slice(0, maxChars);
      return `{${fields.map((key) => `${JSON.stringify(key)}:${show(x[key], path)}`).join(",")}}`;
    };
    try {
      return show(value, []);
    } catch {
      return Object.prototype.toString.call(value);
    }
  };

  for (const name of ["log", "info", "warn", "error", "alert", "prompt", "confirm"]) {
    const owner = (name in console ? console : window) as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const original = owner[name]!;
    owner[name] = (...args) => {
      postLimited(name, args.map(format).join(" "));
      return original(...args);
    };
  }

  const reportedAddresses = new Set<string>();
  /**
   * Blocked elements cause two events and `fetch` in a loop many: report every address once.
   * An empty one is common while typing.
   */
  const reportLoadProblem = (url: unknown, address: string, directive?: string): void => {
    if (
      typeof url === "string" &&
      /^https?:/.test(url) &&
      address.trim() !== "" &&
      !reportedAddresses.has(address)
    ) {
      reportedAddresses.add(address);
      postLimited("load", address, { directive });
    }
  };
  const urlOf = (el: any): unknown => el.src || el.href;
  /** The address as written in the page. The resolved one does not reveal a leading `../`. */
  const writtenAddress = (el: Element): string =>
    el.getAttribute("src") ?? el.getAttribute("href") ?? "";

  addEventListener(
    "error",
    (event) => {
      if (event instanceof ErrorEvent) {
        postLimited("error", event.error instanceof Error ? format(event.error) : event.message, {
          file: event.filename,
          line: event.lineno,
          col: event.colno,
        });
      } else if ((event as Event).target instanceof Element) {
        const el = (event as Event).target as Element;
        reportLoadProblem(urlOf(el), writtenAddress(el));
      }
    },
    true,
  );
  addEventListener("unhandledrejection", (event) => postLimited("error", format(event.reason)));
  addEventListener("securitypolicyviolation", (event) => {
    // Relative addresses are resolved against the address of the sandbox page.
    const sandboxFolder = new URL(".", document.baseURI).href;
    const url = event.blockedURI;
    const el = [...document.querySelectorAll("[src],link[href]")].find((e) => urlOf(e) === url);
    reportLoadProblem(
      url,
      el ? writtenAddress(el) : url.replace(sandboxFolder, ""),
      event.effectiveDirective,
    );
  });

  // The sandbox blocks every navigation, which would leave an empty preview.
  addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest(":any-link") : null;
    const href = (link?.getAttribute("href") ?? "").trim();
    if (link === null || event.defaultPrevented || /^javascript:/i.test(href)) {
      return;
    }
    event.preventDefault();
    if (href !== "" && !href.startsWith("#")) {
      post("link", href);
      return;
    }
    const id = href.slice(1);
    // Older pages use <a name="…"> instead of an id.
    const target = document.getElementById(id) ?? document.getElementsByName(id)[0];
    if (target !== undefined) {
      target.scrollIntoView();
    } else if (id === "" || id === "top") {
      scrollTo(0, 0);
    }
  });
}

export const PREVIEW_BRIDGE_SOURCE = previewBridge.toString();
