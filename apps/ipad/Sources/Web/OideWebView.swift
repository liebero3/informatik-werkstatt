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
/// - Deterministic `UIKeyCommand` responder chain (`⌘S`, `⌘Enter`, `⌘/`, `⌘1`, `⌘2`, `Tab`, etc.)
/// - Strict `WKNavigationDelegate` allowlist
@MainActor
public final class OideWebView: WKWebView {
    public static let scriptMessageHandlerName = "oideNativeV1"

    public weak var bridgeDelegate: OideWebViewBridgeDelegate?
    private let configStore: ManagedConfigStore
    private let enableNativeBridge: Bool
    private var navigationAllowlistPrefixes: [String] = []
    private var messageProxy: WeakScriptMessageProxy?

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
                    trustedOrigin: Self.originString(from: configStore.current.serverBaseUrl)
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
        allowsBackForwardNavigationGestures = false
        scrollView.contentInsetAdjustmentBehavior = .never
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    deinit {
        configuration.userContentController.removeScriptMessageHandler(
            forName: Self.scriptMessageHandlerName
        )
    }

    /// Sets an explicit exam URL allowlist (overrides general managed host suffixes while active).
    public func setExamNavigationAllowlist(_ prefixes: [String]) {
        navigationAllowlistPrefixes = prefixes
    }

    /// Pushes a typed `NativeBridgeHostToWebEvent` into `window.oideNative`.
    public func dispatchHostEvent(_ event: NativeBridgeHostToWebEvent) {
        guard enableNativeBridge,
              let data = try? JSONEncoder().encode(event),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "window.__oideNativeDispatch && window.__oideNativeDispatch(\(json));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    /// Resolves a pending Promise on `window.oideNative` for `requestId`.
    public func resolveBridgeRequest<T: Encodable>(requestId: String, payload: T) {
        guard enableNativeBridge,
              let payloadData = try? JSONEncoder().encode(payload),
              let payloadJson = String(data: payloadData, encoding: .utf8),
              let reqIdData = try? JSONEncoder().encode(requestId),
              let reqIdJson = String(data: reqIdData, encoding: .utf8) else {
            return
        }
        let js = "window.__oideNativeResolve && window.__oideNativeResolve(\(reqIdJson), \(payloadJson));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    /// Resolves a void Promise on `window.oideNative` for `requestId`.
    public func resolveBridgeVoidRequest(requestId: String) {
        guard enableNativeBridge,
              let reqIdData = try? JSONEncoder().encode(requestId),
              let reqIdJson = String(data: reqIdData, encoding: .utf8) else {
            return
        }
        let js = "window.__oideNativeResolve && window.__oideNativeResolve(\(reqIdJson), undefined);"
        evaluateJavaScript(js, completionHandler: nil)
    }

    /// Rejects a pending Promise on `window.oideNative` for `requestId`.
    public func rejectBridgeRequest(requestId: String, message: String) {
        guard enableNativeBridge,
              let reqIdData = try? JSONEncoder().encode(requestId),
              let reqIdJson = String(data: reqIdData, encoding: .utf8),
              let msgData = try? JSONEncoder().encode(message),
              let msgJson = String(data: msgData, encoding: .utf8) else {
            return
        }
        let js = "window.__oideNativeReject && window.__oideNativeReject(\(reqIdJson), \(msgJson));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - Deterministic UIKeyCommand Responder Chain

    public override var keyCommands: [UIKeyCommand]? {
        guard enableNativeBridge else { return super.keyCommands }

        let definitions: [(input: String, flags: UIKeyModifierFlags, title: String, command: String)] = [
            ("s", .command, "Speichern", "save"),
            ("\r", .command, "Ausführen", "run"),
            ("\r", [.command, .shift], "Tests ausführen", "runTests"),
            ("/", .command, "Kommentar umschalten", "toggleComment"),
            ("7", [.command, .shift], "Kommentar umschalten (QWERTZ)", "toggleComment"),
            ("1", .command, "Prüfung Teil A", "switchPartA"),
            ("2", .command, "Prüfung Teil B", "switchPartB"),
            ("r", .command, "Ausführen", "run"),
            (".", .command, "Stopp", "stop"),
            ("f", .command, "Suchen", "find"),
            ("b", [.command, .shift], "Fehler melden", "reportBug"),
            ("\t", [], "Einrücken", "indent"),
        ]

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
        if command == "indent" {
            dispatchHostEvent(.insertText(text: "    "))
            return
        }
        let event = NativeCommandEvent(
            command: command,
            timestamp: ISO8601DateFormatter().string(from: Date())
        )
        dispatchHostEvent(.command(event: event))
        bridgeDelegate?.webView(self, didTriggerKeyCommand: command)
    }

    // MARK: - Bridge Message Decoding & Origin Guard

    fileprivate func handleScriptMessage(_ message: WKScriptMessage) {
        guard enableNativeBridge,
              message.name == Self.scriptMessageHandlerName,
              message.frameInfo.isMainFrame,
              let originUrl = message.frameInfo.request.url,
              configStore.current.isTrustedIdeOrigin(originUrl) else {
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

    private static func originString(from url: URL) -> String {
        let scheme = url.scheme ?? "https"
        let host = url.host ?? ""
        if let port = url.port {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }

    /// Generates the frozen `window.oideNative` (v1) bootstrap script matching
    /// `packages/contracts/src/native-bridge.ts` (`OideNativeBridgeV1`).
    private static func makeBridgeBootstrapScript(trustedOrigin: String) -> String {
        let escapedOrigin = trustedOrigin.replacingOccurrences(of: "\"", with: "\\\"")
        return """
        (function() {
          if (window.location.origin !== "\(escapedOrigin)") { return; }
          if (window.oideNative) { return; }

          var pending = Object.create(null);
          var seq = 0;
          var commandListeners = [];
          var insertTextListeners = [];
          var saveAckListeners = [];
          var examEventListeners = [];
          var dirtyCollector = null;

          function post(payload) {
            window.webkit.messageHandlers.\(Self.scriptMessageHandlerName).postMessage(JSON.stringify(payload));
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
            setEditorContext: function(context) { post({ type: "setEditorContext", context: context }); },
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

        // During an active exam, enforce the strict ticket URL prefix allowlist.
        if !navigationAllowlistPrefixes.isEmpty {
            let urlString = url.absoluteString
            let permitted = navigationAllowlistPrefixes.contains { prefix in
                urlString.hasPrefix(prefix)
            }
            decisionHandler(permitted ? .allow : .cancel)
            return
        }

        decisionHandler(configStore.current.isAllowedNavigationUrl(url) ? .allow : .cancel)
    }
}

/// Prevents `WKUserContentController` retain cycles when registering a script message handler.
private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    private weak var target: OideWebView?

    init(target: OideWebView) {
        self.target = target
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        Task { @MainActor in
            target?.handleScriptMessage(message)
        }
    }
}
