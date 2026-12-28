import Foundation
import UIKit
import WebKit

/// Delegate notified when `window.oideNative` (v1) posts a verified message from
/// the trusted IDE main frame or when a hardware keyboard `UIKeyCommand` fires.
@MainActor
public protocol OideWebViewBridgeDelegate: AnyObject {
    func webView(_ webView: OideWebView, didReceiveBridgeMessage message: NativeBridgeWebToHostMessage)
    func webView(_ webView: OideWebView, didTriggerKeyCommand command: String)
}

/// UIKit `WKWebView` subclass implementing:
/// - Strict `.nonPersistent()` data store isolation when `sharedDevice == true`
/// - `window.oideNative` (v1) frozen JS bridge injected strictly ONLY on the verified IDE origin
/// - Fail-closed origin check before every `evaluateJavaScript` dispatch
/// - Deterministic `UIKeyCommand` responder chain (`⌘S`, `⌘Enter`, `⌘/`, `⌘1`, `⌘2`, `Tab`, etc.)
/// - Structured `URLComponents` `WKNavigationDelegate` allowlist (immune to prefix/userinfo/traversal bypasses)
/// - JavaScript dialogs, new-window links, downloads (both blocked during exams), and a retry screen
@MainActor
public final class OideWebView: WKWebView {
    public static let scriptMessageHandlerName = "oideNativeV1"

    public weak var bridgeDelegate: OideWebViewBridgeDelegate?
    private let configStore: ManagedConfigStore
    private let enableNativeBridge: Bool
    private var navigationAllowlistPrefixes: [String] = []
    /// Valid until a page reports its own context; pages without an editor never do.
    private static let initialEditorContext = NativeEditorContext(
        moduleKind: .java,
        readOnly: true,
        inExam: false
    )
    private var editorContext = OideWebView.initialEditorContext
    private var messageProxy: WeakScriptMessageProxy?

    /// Set while an idle wipe saves behind the privacy shield. Pages, including link pages, then
    /// get no shortcuts and cannot show dialogs or sheets above the shield.
    public static var isInputLocked = false

    /// Set by `DualExamContainerVC` for the duration of a native exam.
    public var isExamActive = false
    /// `true` while the caret is in the code editor; only then does the app claim Tab.
    private var isCodeEditorFocused = false
    /// Answers the visible JavaScript dialog with "cancel" if it goes away without a tap.
    private var cancelPendingPanel: (() -> Void)?
    private var loadFailureView: UIView?
    private var hasCommittedPage = false
    private var lastMainFrameUrl: URL?
    private var lastProcessTermination: ContinuousClock.Instant?
    private var needsReloadAfterTermination = false
    /// Called once after the next page has replaced the current one.
    fileprivate var onNextCommit: (() -> Void)?
    private var activeDownloads: [ObjectIdentifier: (download: WKDownload, file: URL)] = [:]
    private var unreportedDownloads: [DownloadResult] = []

    /// New windows and downloads are blocked in native exams and in exams of the web workbench.
    private var isExamRestricted: Bool {
        isExamActive || editorContext.inExam
    }

    public init(
        configStore: ManagedConfigStore,
        dataStore: WKWebsiteDataStore? = nil,
        enableNativeBridge: Bool = true
    ) {
        self.configStore = configStore
        self.enableNativeBridge = enableNativeBridge

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
            ?? (configStore.current.sharedDevice ? .nonPersistent() : .default())
        configuration.allowsInlineMediaPlayback = true
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true

        let userContentController = WKUserContentController()
        if enableNativeBridge {
            let script = WKUserScript(
                source: Self.makeBridgeBootstrapScript(
                    trustedOrigin: Self.normalizedOriginString(from: configStore.current.serverBaseUrl)
                ),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            userContentController.addUserScript(script)
        }
        configuration.userContentController = userContentController

        super.init(frame: .zero, configuration: configuration)

        if enableNativeBridge {
            let proxy = WeakScriptMessageProxy(target: self)
            self.messageProxy = proxy
            configuration.userContentController.add(proxy, name: Self.scriptMessageHandlerName)
        }

        navigationDelegate = self
        uiDelegate = self
        allowsBackForwardNavigationGestures = false
        scrollView.contentInsetAdjustmentBehavior = .never
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(reloadTerminatedPageIfVisible),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    /// Explicitly unregisters the `WKScriptMessageHandler` on the main actor before
    /// tearing down this WebView (avoids accessing `@MainActor` state in `nonisolated deinit`).
    public func tearDownBridge() {
        if enableNativeBridge {
            configuration.userContentController.removeScriptMessageHandler(
                forName: Self.scriptMessageHandlerName
            )
        }
        messageProxy = nil
        answerPendingPanelWithCancel()
        for entry in activeDownloads.values {
            // Without a delegate, the cancelled download is not reported as failed.
            entry.download.delegate = nil
            entry.download.cancel(nil)
            Self.removeDownload(entry.file)
        }
        activeDownloads.removeAll()
        for case .finished(let file) in unreportedDownloads {
            Self.removeDownload(file)
        }
        unreportedDownloads.removeAll()
        needsReloadAfterTermination = false
    }

    public override func didMoveToWindow() {
        super.didMoveToWindow()
        // A dialog dismissed together with its screen never runs its button handlers, but
        // WebKit requires an answer for every dialog.
        answerPendingPanelWithCancel()
        reloadTerminatedPageIfVisible()
    }

    /// Sets an explicit exam URL allowlist (overrides general managed host suffixes while active).
    public func setExamNavigationAllowlist(_ prefixes: [String]) {
        navigationAllowlistPrefixes = prefixes
    }

    /// Updates the active web editor context so `keyCommands` only claims effective shortcuts
    /// (respecting read-only, exam mode, and test-grading availability).
    public func updateEditorContext(_ context: NativeEditorContext) {
        editorContext = context
    }

    /// Fail-closed check ensuring the WebView is currently displaying the verified IDE origin
    /// before any host-to-web `evaluateJavaScript` call executes.
    private var isCurrentlyOnTrustedIdeOrigin: Bool {
        guard enableNativeBridge,
              let currentUrl = self.url else {
            return false
        }
        return configStore.current.isTrustedIdeOrigin(currentUrl)
    }

    /// Pushes a typed `NativeBridgeHostToWebEvent` into `window.oideNative`.
    public func dispatchHostEvent(_ event: NativeBridgeHostToWebEvent) {
        guard isCurrentlyOnTrustedIdeOrigin,
              let data = try? JSONEncoder().encode(event),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "window.__oideNativeDispatch && window.__oideNativeDispatch(\(json));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    /// Resolves a pending Promise on `window.oideNative` for `requestId`.
    public func resolveBridgeRequest<T: Encodable>(requestId: String, payload: T) {
        guard isCurrentlyOnTrustedIdeOrigin,
              let payloadData = try? JSONEncoder().encode(payload),
              let payloadJson = String(data: payloadData, encoding: .utf8),
              let reqIdJson = Self.encodeJsonStringLiteral(requestId) else {
            return
        }
        let js = "window.__oideNativeResolve && window.__oideNativeResolve(\(reqIdJson), \(payloadJson));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    /// Resolves a void Promise on `window.oideNative` for `requestId`.
    public func resolveBridgeVoidRequest(requestId: String) {
        guard isCurrentlyOnTrustedIdeOrigin,
              let reqIdJson = Self.encodeJsonStringLiteral(requestId) else {
            return
        }
        let js = "window.__oideNativeResolve && window.__oideNativeResolve(\(reqIdJson), undefined);"
        evaluateJavaScript(js, completionHandler: nil)
    }

    /// Rejects a pending Promise on `window.oideNative` for `requestId`.
    public func rejectBridgeRequest(requestId: String, message: String) {
        guard isCurrentlyOnTrustedIdeOrigin,
              let reqIdJson = Self.encodeJsonStringLiteral(requestId),
              let msgJson = Self.encodeJsonStringLiteral(message) else {
            return
        }
        let js = "window.__oideNativeReject && window.__oideNativeReject(\(reqIdJson), \(msgJson));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - Deterministic UIKeyCommand Responder Chain

    public override var keyCommands: [UIKeyCommand]? {
        guard !Self.isInputLocked else { return nil }
        guard enableNativeBridge else { return super.keyCommands }

        var definitions: [(input: String, flags: UIKeyModifierFlags, title: String, command: String)] = [
            ("s", .command, "Speichern", "save"),
            ("\r", .command, "Ausführen", "run"),
            ("r", .command, "Ausführen", "run"),
            ("k", .command, "Befehlspalette", "commandPalette"),
            (".", .command, "Stopp", "stop"),
            ("f", .command, "Suchen", "find"),
            ("b", [.command, .shift], "Fehler melden", "reportBug"),
        ]

        if editorContext.canRunTests == true {
            definitions.append(("\r", [.command, .shift], "Prüfen", "runTests"))
        }

        let isEditableCodeEditor = !editorContext.readOnly && (
            editorContext.moduleKind == .java
                || editorContext.moduleKind == .python
                || editorContext.moduleKind == .sql
                || editorContext.moduleKind == .web
        )
        if isEditableCodeEditor {
            definitions.append(("/", .command, "Kommentar umschalten", "toggleComment"))
            definitions.append(("7", [.command, .shift], "Kommentar umschalten (QWERTZ)", "toggleComment"))
        }
        // Everywhere else Tab has to stay available for keyboard navigation.
        if isEditableCodeEditor && isCodeEditorFocused {
            definitions.append(("\t", [], "Einrücken", "indent"))
            definitions.append(("\t", .shift, "Ausrücken", "outdent"))
        }

        if editorContext.inExam {
            definitions.append(("1", .command, "Prüfung Teil A", "switchPartA"))
            definitions.append(("2", .command, "Prüfung Teil B", "switchPartB"))
        }

        return definitions.map { item in
            let cmd = UIKeyCommand(
                title: item.title,
                action: #selector(handleShortcutKeyCommand(_:)),
                input: item.input,
                modifierFlags: item.flags,
                propertyList: item.command
            )
            cmd.wantsPriorityOverSystemBehavior = true
            return cmd
        }
    }

    @objc private func handleShortcutKeyCommand(_ sender: UIKeyCommand) {
        guard let command = sender.propertyList as? String else { return }
        let event = NativeCommandEvent(
            command: command,
            timestamp: ISO8601DateFormatter().string(from: Date())
        )
        dispatchHostEvent(.command(event: event))
        bridgeDelegate?.webView(self, didTriggerKeyCommand: command)
    }

    // MARK: - Bridge Message Decoding & Strict Origin Guard

    fileprivate func handleScriptMessage(_ message: WKScriptMessage) {
        guard enableNativeBridge,
              message.name == Self.scriptMessageHandlerName,
              message.frameInfo.isMainFrame else {
            return
        }

        // Verify BOTH WKSecurityOrigin (protocol, host, normalized default port)
        // AND frameInfo.request.url strictly match the configured IDE origin.
        let secOrigin = message.frameInfo.securityOrigin
        let secPort: Int? = secOrigin.port == 0 ? nil : secOrigin.port
        guard configStore.current.isTrustedIdeOrigin(
            scheme: secOrigin.protocol,
            host: secOrigin.host,
            port: secPort
        ) else {
            return
        }

        guard let requestUrl = message.frameInfo.request.url,
              configStore.current.isTrustedIdeOrigin(requestUrl) else {
            return
        }

        // Shell-internal message of the bootstrap script (not part of the bridge contract).
        if let body = message.body as? [String: Any],
           let focused = body["editorFocused"] as? Bool {
            isCodeEditorFocused = focused
            return
        }

        let rawData: Data?
        if let str = message.body as? String {
            rawData = str.data(using: .utf8)
        } else if JSONSerialization.isValidJSONObject(message.body) {
            rawData = try? JSONSerialization.data(withJSONObject: message.body)
        } else {
            rawData = nil
        }

        guard let data = rawData,
              let decoded = try? JSONDecoder().decode(NativeBridgeWebToHostMessage.self, from: data) else {
            return
        }

        bridgeDelegate?.webView(self, didReceiveBridgeMessage: decoded)
    }

    /// Serializes any Swift string into a safe JSON string literal via `JSONEncoder`
    /// (zero manual quote/backslash escaping).
    private static func encodeJsonStringLiteral(_ value: String) -> String? {
        guard let data = try? JSONEncoder().encode(value) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Returns a normalized browser-compatible `window.location.origin` string
    /// (omitting default ports `:443` for `https` and `:80` for `http`).
    public static func normalizedOriginString(from url: URL) -> String {
        let scheme = (url.scheme ?? "https").lowercased()
        let host = (url.host ?? "").lowercased()
        let defaultPort = scheme == "https" ? 443 : 80
        if let port = url.port, port != defaultPort {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }

    /// Structured exam URL allowlist matcher immune to prefix spoofing (`host.evil.com`),
    /// userinfo spoofing (`user@evil.com`), and `..` path traversal.
    public static func isUrl(
        _ candidate: URL,
        matchingAllowedPrefix rawPrefix: String,
        allowInsecureLocalHttp: Bool
    ) -> Bool {
        guard let prefixUrl = URL(string: rawPrefix),
              let candidateComponents = URLComponents(url: candidate, resolvingAgainstBaseURL: true),
              let prefixComponents = URLComponents(url: prefixUrl, resolvingAgainstBaseURL: true),
              candidateComponents.user == nil,
              candidateComponents.password == nil,
              prefixComponents.user == nil,
              prefixComponents.password == nil,
              let candidateScheme = candidateComponents.scheme?.lowercased(),
              let prefixScheme = prefixComponents.scheme?.lowercased(),
              let candidateHost = candidateComponents.host?.lowercased(),
              let prefixHost = prefixComponents.host?.lowercased(),
              !candidateHost.isEmpty,
              !prefixHost.isEmpty else {
            return false
        }

        let validScheme = candidateScheme == "https"
            || (allowInsecureLocalHttp
                && candidateScheme == "http"
                && ManagedAppConfig.isAllowedLocalDevHost(candidateHost))
        guard validScheme, candidateScheme == prefixScheme else {
            return false
        }

        guard candidateHost == prefixHost else {
            return false
        }

        let defaultPort = candidateScheme == "https" ? 443 : 80
        let candidatePort = candidateComponents.port ?? defaultPort
        let prefixPort = prefixComponents.port ?? defaultPort
        guard candidatePort == prefixPort else {
            return false
        }

        let candidatePath = candidate.standardized.path.isEmpty ? "/" : candidate.standardized.path
        var allowedPath = prefixUrl.standardized.path.isEmpty ? "/" : prefixUrl.standardized.path
        if allowedPath.count > 1 && allowedPath.hasSuffix("/") {
            allowedPath.removeLast()
        }

        if allowedPath == "/" {
            return true
        }
        return candidatePath == allowedPath || candidatePath.hasPrefix(allowedPath + "/")
    }

    /// Generates the frozen `window.oideNative` (v1) bootstrap script matching
    /// `packages/contracts/src/native-bridge.ts` (`OideNativeBridgeV1`).
    private static func makeBridgeBootstrapScript(trustedOrigin: String) -> String {
        let originJson = encodeJsonStringLiteral(trustedOrigin) ?? "\"\""
        let handlerNameJson = encodeJsonStringLiteral(Self.scriptMessageHandlerName) ?? "\"oideNativeV1\""
        return """
        (function() {
          if (window.location.origin !== \(originJson)) { return; }
          if (window.oideNative) { return; }

          var handlerName = \(handlerNameJson);
          var pending = Object.create(null);
          var seq = 0;
          var commandListeners = [];
          var insertTextListeners = [];
          var saveAckListeners = [];
          var examEventListeners = [];
          var dirtyCollector = null;
          var editorContext = null;

          function post(payload) {
            window.webkit.messageHandlers[handlerName].postMessage(JSON.stringify(payload));
          }

          function invoke(type, extra) {
            return new Promise(function(resolve, reject) {
              var requestId = "req_" + (++seq);
              pending[requestId] = { resolve: resolve, reject: reject };
              var body = Object.assign({ type: type, requestId: requestId }, extra || {});
              post(body);
            });
          }

          window.__oideNativeResolve = function(requestId, value) {
            var entry = pending[requestId];
            if (!entry) { return; }
            delete pending[requestId];
            entry.resolve(value);
          };

          window.__oideNativeReject = function(requestId, message) {
            var entry = pending[requestId];
            if (!entry) { return; }
            delete pending[requestId];
            entry.reject(new Error(String(message || "Native bridge error")));
          };

          window.__oideNativeDispatch = function(msg) {
            if (!msg || typeof msg !== "object") { return; }
            switch (msg.type) {
              case "command":
                commandListeners.forEach(function(fn) { fn(msg.event); });
                break;
              case "insertText":
                insertTextListeners.forEach(function(fn) { fn(msg.text); });
                break;
              case "nativeSaveAck":
                saveAckListeners.forEach(function(fn) { fn(msg.ack); });
                break;
              case "examEvent":
                examEventListeners.forEach(function(fn) { fn(msg.event); });
                break;
              case "requestDirtySnapshots":
                var snapshots = typeof dirtyCollector === "function" ? (dirtyCollector() || []) : [];
                post({ type: "dirtySnapshotResponse", requestId: msg.requestId, snapshots: snapshots });
                break;
            }
          };

          function subscribe(list, fn) {
            list.push(fn);
            return function() {
              var idx = list.indexOf(fn);
              if (idx >= 0) { list.splice(idx, 1); }
            };
          }

          var bridge = Object.freeze({
            protocolVersion: \(OideNativeBridgeVersion.current),
            getEnvironment: function() { return invoke("getEnvironment"); },
            getDiagnostics: function() { return invoke("getDiagnostics"); },
            loginKeycloak: function() { return invoke("loginKeycloak"); },
            scanQrLogin: function() { return invoke("scanQrLogin"); },
            wipeSharedDevice: function() { return invoke("wipeSharedDevice"); },
            setAuthToken: function(token) { post(token ? { type: "setAuthToken", token: String(token) } : { type: "setAuthToken" }); },
            setEditorContext: function(context) {
              editorContext = context;
              post({ type: "setEditorContext", context: context });
            },
            onCommand: function(handler) { return subscribe(commandListeners, handler); },
            onInsertText: function(handler) { return subscribe(insertTextListeners, handler); },
            registerDirtyCollector: function(collector) { dirtyCollector = collector; },
            onNativeSaveAck: function(handler) { return subscribe(saveAckListeners, handler); },
            flushPendingOfflineSaves: function() { return invoke("flushPendingOfflineSaves"); },
            startExamFromTicket: function(ticket) { return invoke("startExamFromTicket", { ticket: ticket }); },
            switchExamPart: function(part) { return invoke("switchExamPart", { part: part }); },
            submitExamAndUnlock: function() { return invoke("submitExamAndUnlock"); },
            claimHotSwapViaQr: function() { return invoke("claimHotSwapViaQr"); },
            onExamEvent: function(handler) { return subscribe(examEventListeners, handler); }
          });

          Object.defineProperty(window, "oideNative", {
            value: bridge,
            writable: false,
            configurable: false,
            enumerable: true
          });

          // Tell the shell whether the caret is in the code editor. After Escape, the web editor
          // marks itself for as long as the next Tab leaves it. CodeMirror also lets Tab leave
          // for two seconds after every Escape, even one that only closes a popup.
          var releaseMark = "data-tab-leaves-editor";
          var reportedFocus = false;
          var tabReleaseTimer = 0;

          function focusedEditor() {
            var active = document.activeElement;
            return active ? active.closest(".cm-content") : null;
          }

          function reportEditorFocus() {
            var editor = focusedEditor();
            var focused = editor !== null
              && !editor.hasAttribute(releaseMark)
              && tabReleaseTimer === 0;
            if (focused === reportedFocus) { return; }
            reportedFocus = focused;
            window.webkit.messageHandlers[handlerName].postMessage({ editorFocused: focused });
          }

          document.addEventListener("focusin", reportEditorFocus, true);
          document.addEventListener("focusout", reportEditorFocus, true);
          document.addEventListener("keydown", function(event) {
            if (event.key === "Escape" && focusedEditor() !== null) {
              clearTimeout(tabReleaseTimer);
              tabReleaseTimer = setTimeout(function() {
                tabReleaseTimer = 0;
                reportEditorFocus();
              }, 2000);
            } else if (["Tab", "Shift", "Control", "Alt", "Meta"].indexOf(event.key) < 0) {
              clearTimeout(tabReleaseTimer);
              tabReleaseTimer = 0;
            }
            reportEditorFocus();
          }, true);
          new MutationObserver(reportEditorFocus).observe(document, {
            subtree: true,
            attributes: true,
            attributeFilter: [releaseMark]
          });
          // The shell forgets both reports when a page appears. A page restored from the page
          // cache does not run its start code again.
          window.addEventListener("pageshow", function(event) {
            if (event.persisted && editorContext) {
              post({ type: "setEditorContext", context: editorContext });
            }
            reportedFocus = false;
            reportEditorFocus();
          });
        })();
        """
    }
}

extension OideWebView: WKNavigationDelegate {
    public func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }

        // Allow internal about:blank initialization.
        if url.absoluteString == "about:blank" {
            decisionHandler(.allow)
            return
        }

        let isMainFrame = navigationAction.targetFrame?.isMainFrame == true

        // The web preview renders in an inner srcdoc frame, which has no host to check.
        if navigationAction.targetFrame != nil, !isMainFrame, Self.isSrcdocUrl(url) {
            decisionHandler(.allow)
            return
        }

        if navigationAction.shouldPerformDownload {
            decideDownload(of: url, decisionHandler: decisionHandler)
            return
        }

        // Links to a new window have no target frame; `createWebViewWith` decides about them.
        if navigationAction.targetFrame == nil {
            decisionHandler(isExamRestricted ? .cancel : .allow)
            if isExamRestricted {
                showBlockedAddressNotice(for: url)
            }
            return
        }

        let permitted: Bool
        if navigationAllowlistPrefixes.isEmpty {
            permitted = configStore.current.isAllowedNavigationUrl(url)
        } else {
            // During an active exam, enforce the structured URL allowlist.
            let allowInsecure = configStore.current.allowInsecureLocalHttp
            permitted = navigationAllowlistPrefixes.contains { prefix in
                Self.isUrl(url, matchingAllowedPrefix: prefix, allowInsecureLocalHttp: allowInsecure)
            }
        }
        if permitted && isMainFrame {
            lastMainFrameUrl = url
        }
        decisionHandler(permitted ? .allow : .cancel)
        if !permitted && isMainFrame {
            showBlockedAddressNotice(for: url)
        }
    }

    public func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void
    ) {
        if navigationResponse.isForMainFrame,
           let http = navigationResponse.response as? HTTPURLResponse,
           (502 ... 504).contains(http.statusCode) {
            // The proxy answers, but the server behind it is down (often with an empty page).
            decisionHandler(.cancel)
            reportLoadFailure(
                "Der Server antwortet gerade nicht (HTTP \(http.statusCode)). Versuche es gleich noch einmal.",
                pageIsLost: false
            )
            return
        }
        if navigationResponse.canShowMIMEType {
            decisionHandler(.allow)
        } else {
            let isDownload = navigationResponse.isForMainFrame
            decisionHandler(isDownload && !isExamRestricted ? .download : .cancel)
            if isDownload && isExamRestricted {
                showDownloadBlockedNotice()
            }
        }
    }

    public func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        hasCommittedPage = true
        needsReloadAfterTermination = false
        isCodeEditorFocused = false
        // Otherwise the exam restriction and the symbol bar of the workbench would stick in the
        // cockpit and on the login page.
        editorContext = Self.initialEditorContext
        bridgeDelegate?.webView(
            self,
            didReceiveBridgeMessage: .setEditorContext(context: Self.initialEditorContext)
        )
        removeLoadFailureView()
        let onCommit = onNextCommit
        onNextCommit = nil
        onCommit?()
    }

    public func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: any Error
    ) {
        handleLoadError(error, pageIsLost: false)
    }

    public func webView(
        _ webView: WKWebView,
        didFail navigation: WKNavigation!,
        withError error: any Error
    ) {
        handleLoadError(error, pageIsLost: true)
    }

    /// Implementing this method turns off WebKit's own reload, so the page is reloaded here:
    /// automatically once, and by tapping if the process ends again shortly afterwards.
    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        lastMainFrameUrl = url ?? lastMainFrameUrl
        hasCommittedPage = false
        isCodeEditorFocused = false

        let now = ContinuousClock.now
        let isRepeated = lastProcessTermination.map { $0.duration(to: now) < .seconds(60) } ?? false
        lastProcessTermination = now
        if isRepeated {
            reportLoadFailure(
                "Das iPad hat die Seite mehrmals beendet, vermutlich weil der Speicher knapp ist.",
                pageIsLost: true,
                symbol: "exclamationmark.arrow.circlepath"
            )
        } else {
            needsReloadAfterTermination = true
            reloadTerminatedPageIfVisible()
        }
    }

    /// Waits until the page is visible: iOS mostly ends the process while the app is in the
    /// background, where a reload could not finish. An idle wipe replaces the page anyway.
    @objc private func reloadTerminatedPageIfVisible() {
        guard needsReloadAfterTermination,
              !Self.isInputLocked,
              window != nil,
              UIApplication.shared.applicationState != .background else {
            return
        }
        needsReloadAfterTermination = false
        if reload() == nil {
            retryLoad()
        }
    }

    public func webView(
        _ webView: WKWebView,
        navigationAction: WKNavigationAction,
        didBecome download: WKDownload
    ) {
        download.delegate = self
    }

    public func webView(
        _ webView: WKWebView,
        navigationResponse: WKNavigationResponse,
        didBecome download: WKDownload
    ) {
        download.delegate = self
    }

    private static func isSrcdocUrl(_ url: URL) -> Bool {
        url.absoluteString == "about:srcdoc" || url.absoluteString.hasPrefix("about:srcdoc#")
    }

    private func showBlockedAddressNotice(for url: URL) {
        let address = url.host ?? url.scheme ?? ""
        showNotice(
            title: "Adresse gesperrt",
            message: isExamRestricted
                ? "Diese Adresse ist während der Prüfung gesperrt: \(address)"
                : "Diese Adresse ist in der App nicht freigegeben: \(address)"
        )
    }

    // MARK: - Load Failures

    private func handleLoadError(_ error: any Error, pageIsLost: Bool) {
        // Cancelled loads (blocked address, download, newer navigation) are not outages.
        let nsError = error as NSError
        guard nsError.domain == NSURLErrorDomain, nsError.code != NSURLErrorCancelled else { return }
        reportLoadFailure(
            "Prüfe die WLAN-Verbindung und versuche es noch einmal.\n\(nsError.localizedDescription)",
            pageIsLost: pageIsLost
        )
    }

    /// Shows the retry screen when there is no page left to look at. A page that is still
    /// there may hold unsaved work and stays visible.
    private func reportLoadFailure(
        _ message: String,
        pageIsLost: Bool,
        symbol: String = "wifi.exclamationmark"
    ) {
        let title = "Seite nicht verfügbar"
        if hasCommittedPage && !pageIsLost {
            let retry = UIAlertAction(title: "Erneut versuchen", style: .default) { [weak self] _ in
                self?.retryLoad()
            }
            showNotice(title: title, message: message, extraAction: retry)
            return
        }
        hasCommittedPage = false
        removeLoadFailureView()

        var button = UIButton.Configuration.filled()
        button.title = "Erneut versuchen"
        var content = UIContentUnavailableConfiguration.empty()
        content.image = UIImage(systemName: symbol)
        content.text = title
        content.secondaryText = message
        content.button = button
        content.buttonProperties.primaryAction = UIAction { [weak self] _ in
            self?.retryLoad()
        }
        let failureView = UIContentUnavailableView(configuration: content)
        failureView.backgroundColor = .systemBackground
        failureView.frame = bounds
        failureView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(failureView)
        loadFailureView = failureView
    }

    private func removeLoadFailureView() {
        loadFailureView?.removeFromSuperview()
        loadFailureView = nil
    }

    private func retryLoad() {
        removeLoadFailureView()
        load(URLRequest(url: lastMainFrameUrl ?? configStore.current.serverBaseUrl))
    }
}

// MARK: - JavaScript Dialogs & New Windows

/// Wraps a WebKit completion handler, which must be called exactly once.
@MainActor
private final class OneShotReply<Value> {
    private var handler: (@MainActor (Value) -> Void)?

    init(_ handler: @escaping @MainActor (Value) -> Void) {
        self.handler = handler
    }

    func send(_ value: Value) {
        let pending = handler
        handler = nil
        pending?(value)
    }
}

extension OideWebView: WKUIDelegate {
    public func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable () -> Void
    ) {
        let reply = OneShotReply<Void> { _ in completionHandler() }
        let alert = makePanel(message: message, frame: frame)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in reply.send(()) })
        presentPanel(alert, reply: reply, cancelValue: ())
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
    ) {
        let reply = OneShotReply<Bool>(completionHandler)
        let alert = makePanel(message: message, frame: frame)
        alert.addAction(UIAlertAction(title: "Abbrechen", style: .cancel) { _ in reply.send(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in reply.send(true) })
        presentPanel(alert, reply: reply, cancelValue: false)
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable (String?) -> Void
    ) {
        let reply = OneShotReply<String?>(completionHandler)
        let alert = makePanel(message: prompt, frame: frame)
        alert.addTextField { field in
            field.text = defaultText
        }
        alert.addAction(UIAlertAction(title: "Abbrechen", style: .cancel) { _ in reply.send(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
            reply.send(alert?.textFields?.first?.text ?? "")
        })
        presentPanel(alert, reply: reply, cancelValue: nil)
    }

    /// Always returns `nil`: the configuration WebKit passes in shares the bridge handler of
    /// this WebView, so pages in new windows get their own WebView without the bridge.
    public func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard let url = navigationAction.request.url,
              let scheme = url.scheme?.lowercased(),
              scheme != "about" else {
            return nil
        }
        guard !isExamRestricted, scheme == "https" || scheme == "http" else {
            showBlockedAddressNotice(for: url)
            return nil
        }
        if configStore.current.isAllowedNavigationUrl(url) {
            let sheet = LinkSheetViewController(
                configStore: configStore,
                dataStore: configuration.websiteDataStore,
                request: navigationAction.request
            )
            let navigation = UINavigationController(rootViewController: sheet)
            navigation.modalPresentationStyle = .fullScreen
            freePresenter?.present(navigation, animated: true)
        } else {
            UIApplication.shared.open(url, options: [:]) { [weak self] opened in
                if !opened {
                    self?.showBlockedAddressNotice(for: url)
                }
            }
        }
        return nil
    }

    /// The view controller showing this WebView, unless it already presents something or is
    /// just appearing or disappearing, when UIKit ignores a new presentation.
    private var freePresenter: UIViewController? {
        guard window != nil, !Self.isInputLocked else { return nil }
        var responder: UIResponder? = next
        while let current = responder {
            if let controller = current as? UIViewController {
                let screen = controller.navigationController ?? controller
                let isFree = controller.presentedViewController == nil
                    && !screen.isBeingPresented
                    && !screen.isBeingDismissed
                return isFree ? controller : nil
            }
            responder = current.next
        }
        return nil
    }

    private func showNotice(title: String, message: String, extraAction: UIAlertAction? = nil) {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: extraAction == nil ? .default : .cancel))
        if let extraAction {
            alert.addAction(extraAction)
        }
        freePresenter?.present(alert, animated: true)
    }

    private func makePanel(message: String, frame: WKFrameInfo) -> UIAlertController {
        UIAlertController(
            title: frame.securityOrigin.host,
            message: message,
            preferredStyle: .alert
        )
    }

    private func presentPanel<Value>(
        _ alert: UIAlertController,
        reply: OneShotReply<Value>,
        cancelValue: Value
    ) {
        guard let presenter = freePresenter else {
            reply.send(cancelValue)
            return
        }
        cancelPendingPanel = { reply.send(cancelValue) }
        presenter.present(alert, animated: true)
        if presenter.presentedViewController !== alert {
            // UIKit refused to show the dialog, so nobody could ever answer it.
            answerPendingPanelWithCancel()
        }
    }

    private func answerPendingPanelWithCancel() {
        let cancel = cancelPendingPanel
        cancelPendingPanel = nil
        cancel?()
    }
}

// MARK: - Downloads

private enum DownloadResult {
    case finished(URL)
    case failed
}

extension OideWebView: WKDownloadDelegate {
    private func decideDownload(
        of url: URL,
        decisionHandler: @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        if isExamRestricted {
            decisionHandler(.cancel)
            showDownloadBlockedNotice()
        } else if url.scheme?.lowercased() == "blob" || configStore.current.isAllowedNavigationUrl(url) {
            // Pages can only link to blob: addresses of their own origin.
            decisionHandler(.download)
        } else {
            decisionHandler(.cancel)
            showBlockedAddressNotice(for: url)
        }
    }

    public func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping @MainActor @Sendable (URL?) -> Void
    ) {
        // The destination must not exist yet, so every download gets its own folder. The
        // shared-device wipe purges the temporary directory as well.
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("download-\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        } catch {
            completionHandler(nil)
            reportDownload(.failed)
            return
        }
        let lastComponent = (suggestedFilename as NSString).lastPathComponent
        let fileName = ["", ".", "..", "/"].contains(lastComponent) ? "Download" : lastComponent
        let file = directory.appendingPathComponent(fileName, isDirectory: false)
        activeDownloads[ObjectIdentifier(download)] = (download: download, file: file)
        completionHandler(file)
    }

    public func downloadDidFinish(_ download: WKDownload) {
        guard let file = activeDownloads.removeValue(forKey: ObjectIdentifier(download))?.file else {
            return
        }
        reportDownload(.finished(file))
    }

    public func download(
        _ download: WKDownload,
        didFailWithError error: any Error,
        resumeData: Data?
    ) {
        // There is no file yet if the download fails before its destination is chosen.
        if let file = activeDownloads.removeValue(forKey: ObjectIdentifier(download))?.file {
            Self.removeDownload(file)
        }
        reportDownload(.failed)
    }

    /// Every download ends visibly, because the page itself always reports success.
    private func reportDownload(_ result: DownloadResult) {
        unreportedDownloads.append(result)
        showNextDownloadResult()
    }

    /// Waits while a dialog, a share sheet, or a link page covers this page.
    private func showNextDownloadResult() {
        guard let result = unreportedDownloads.first else { return }
        guard let presenter = freePresenter else {
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(500))
                self?.showNextDownloadResult()
            }
            return
        }
        unreportedDownloads.removeFirst()
        switch result {
        case .failed:
            showNotice(
                title: "Download fehlgeschlagen",
                message: "Die Datei konnte nicht heruntergeladen werden. Versuche es noch einmal."
            )
        case .finished(let file) where isExamRestricted:
            Self.removeDownload(file)
            showDownloadBlockedNotice()
        case .finished(let file):
            share(file, from: presenter)
        }
    }

    private func share(_ file: URL, from presenter: UIViewController) {
        let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        share.completionWithItemsHandler = { activityType, completed, _, _ in
            // Cancelling a single activity keeps the share sheet open, which needs the file.
            if completed || activityType == nil {
                Self.removeDownload(file)
            }
        }
        // iPad presents the share sheet as a popover and requires an anchor.
        share.popoverPresentationController?.sourceView = self
        share.popoverPresentationController?.sourceRect = CGRect(x: bounds.midX, y: bounds.midY, width: 0, height: 0)
        share.popoverPresentationController?.permittedArrowDirections = []
        presenter.present(share, animated: true)
    }

    private func showDownloadBlockedNotice() {
        showNotice(
            title: "Download gesperrt",
            message: "Während der Prüfung sind Downloads gesperrt."
        )
    }

    private static func removeDownload(_ file: URL) {
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }
}

/// Full-screen page for links that open a new window (e.g. "Live mitarbeiten" in the cockpit).
/// "Fertig" returns to the page underneath, which stays loaded.
@MainActor
private final class LinkSheetViewController: UIViewController {
    private let webView: OideWebView
    private let request: URLRequest

    init(configStore: ManagedConfigStore, dataStore: WKWebsiteDataStore, request: URLRequest) {
        self.webView = OideWebView(
            configStore: configStore,
            dataStore: dataStore,
            enableNativeBridge: false
        )
        self.request = request
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        navigationItem.title = request.url?.host
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            title: "Fertig",
            style: .plain,
            target: self,
            action: #selector(closePage)
        )

        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
        webView.load(request)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        // Not if another screen only covers the page.
        if navigationController?.isBeingDismissed == true {
            webView.tearDownBridge()
        }
    }

    /// Leaves the page before closing it: a page that is left saves its last changes, while a
    /// page that is simply destroyed does not.
    @objc private func closePage() {
        navigationItem.rightBarButtonItem?.isEnabled = false
        webView.onNextCommit = { [weak self] in
            self?.dismiss(animated: true)
        }
        webView.load(URLRequest(url: URL(string: "about:blank")!))
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard let self, self.webView.onNextCommit != nil else { return }
            self.webView.onNextCommit = nil
            self.dismiss(animated: true)
        }
    }
}

/// Prevents `WKUserContentController` retain cycles while matching Swift 6 `@MainActor`
/// isolation of `WKScriptMessageHandler`.
@MainActor
private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    private weak var target: OideWebView?

    init(target: OideWebView) {
        self.target = target
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.handleScriptMessage(message)
    }
}
