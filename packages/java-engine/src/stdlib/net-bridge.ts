/**
 * NRW Q2 `Client` & `Server` Deterministic In-Memory Network Simulation
 * (`@oide/java-engine/stdlib`).
 *
 * Clean-room MIT Pure-Java implementation of the official MSW-NRW Q2 networking
 * classes running 100% deterministically in-memory without real sockets.
 *
 * - Isolated per `RegisterVm` execution (all hub state lives in VM static fields).
 * - Uses a bounded FIFO event dispatch queue (`$OideNetHub`) so ping-pong echo/chat
 *   protocols execute iteratively with O(1) call-stack depth and never overflow.
 * - Zero DOM types, zero `node:*` imports, zero external dependencies.
 */

import { usesExceptions, type SourceFileInput } from "../semantics/index.js";
import { extractDeclaredTypeNames } from "./source-scan.js";

export const NRW_NET_HUB_SOURCE = `class $OideNetHub {
  private static int[] serverPorts;
  private static Server[] servers;
  private static int serverCount;
  private static int nextClientPort;

  private static int[] evKind;
  private static Server[] evServer;
  private static Client[] evClient;
  private static String[] evIp;
  private static int[] evPort;
  private static String[] evMsg;
  private static int qHead;
  private static int qTail;
  private static boolean dispatching;

  private static void ensureInit() {
    if (serverPorts == null) {
      serverPorts = new int[8];
      servers = new Server[8];
      serverCount = 0;
      nextClientPort = 50000;
      evKind = new int[64];
      evServer = new Server[64];
      evClient = new Client[64];
      evIp = new String[64];
      evPort = new int[64];
      evMsg = new String[64];
      qHead = 0;
      qTail = 0;
      dispatching = false;
    }
  }

  static void registerServer(int port, Server server) {
    ensureInit();
    for (int i = 0; i < serverCount; i++) {
      if (serverPorts[i] == port) {
        servers[i] = server;
        return;
      }
    }
    if (serverCount >= serverPorts.length) {
      int newCap = serverPorts.length * 2;
      int[] nextPorts = new int[newCap];
      Server[] nextServers = new Server[newCap];
      for (int i = 0; i < serverCount; i++) {
        nextPorts[i] = serverPorts[i];
        nextServers[i] = servers[i];
      }
      serverPorts = nextPorts;
      servers = nextServers;
    }
    serverPorts[serverCount] = port;
    servers[serverCount] = server;
    serverCount = serverCount + 1;
  }

  static void unregisterServer(int port, Server server) {
    ensureInit();
    for (int i = 0; i < serverCount; i++) {
      if (serverPorts[i] == port && servers[i] == server) {
        for (int j = i; j < serverCount - 1; j++) {
          serverPorts[j] = serverPorts[j + 1];
          servers[j] = servers[j + 1];
        }
        serverCount = serverCount - 1;
        servers[serverCount] = null;
        return;
      }
    }
  }

  static Server findServer(int port) {
    ensureInit();
    for (int i = 0; i < serverCount; i++) {
      if (serverPorts[i] == port) {
        return servers[i];
      }
    }
    return null;
  }

  static int allocateClientPort() {
    ensureInit();
    int p = nextClientPort;
    nextClientPort = nextClientPort + 1;
    return p;
  }

  private static void ensureQueueCapacity() {
    if (qTail < evKind.length) {
      return;
    }
    int active = qTail - qHead;
    int newCap = active * 2;
    if (newCap < 64) {
      newCap = 64;
    }
    int[] nKind = new int[newCap];
    Server[] nServer = new Server[newCap];
    Client[] nClient = new Client[newCap];
    String[] nIp = new String[newCap];
    int[] nPort = new int[newCap];
    String[] nMsg = new String[newCap];
    for (int i = 0; i < active; i++) {
      nKind[i] = evKind[qHead + i];
      nServer[i] = evServer[qHead + i];
      nClient[i] = evClient[qHead + i];
      nIp[i] = evIp[qHead + i];
      nPort[i] = evPort[qHead + i];
      nMsg[i] = evMsg[qHead + i];
    }
    evKind = nKind;
    evServer = nServer;
    evClient = nClient;
    evIp = nIp;
    evPort = nPort;
    evMsg = nMsg;
    qHead = 0;
    qTail = active;
  }

  static void enqueue(int kind, Server srv, Client cli, String ip, int port, String msg) {
    ensureInit();
    ensureQueueCapacity();
    evKind[qTail] = kind;
    evServer[qTail] = srv;
    evClient[qTail] = cli;
    evIp[qTail] = ip;
    evPort[qTail] = port;
    evMsg[qTail] = msg;
    qTail = qTail + 1;
    if (dispatching) {
      return;
    }
    dispatching = true;
    /* try */ {
      int processed = 0;
      int maxEvents = 10000;
      while (qHead < qTail && processed < maxEvents) {
        int k = evKind[qHead];
        Server s = evServer[qHead];
        Client c = evClient[qHead];
        String ipAddr = evIp[qHead];
        int p = evPort[qHead];
        String m = evMsg[qHead];
        evServer[qHead] = null;
        evClient[qHead] = null;
        evIp[qHead] = null;
        evMsg[qHead] = null;
        qHead = qHead + 1;
        processed = processed + 1;
        if (k == 0) {
          if (s != null && s.isOpen() && c != null && c.isConnected()) {
            s.processNewConnection(ipAddr, p);
          }
        } else if (k == 1) {
          if (s != null && s.isOpen() && c != null && c.isConnected()) {
            s.processMessage(ipAddr, p, m);
          }
        } else if (k == 2) {
          if (s != null && s.isOpen() && c != null && c.isConnected()) {
            c.processMessage(m);
          }
        } else if (k == 3) {
          if (s != null) {
            s.processClosingConnection(ipAddr, p);
          }
        }
      }
    } /* finally */ {
      // Always clear any remaining queued events (e.g. when maxEvents cap is hit)
      // so leftover ping-pong traffic never leaks into subsequent send() calls.
      for (int i = qHead; i < qTail; i++) {
        evServer[i] = null;
        evClient[i] = null;
        evIp[i] = null;
        evMsg[i] = null;
      }
      qHead = 0;
      qTail = 0;
      dispatching = false;
    }
  }
}
`;

export const NRW_SERVER_SOURCE = `public abstract class Server {
  private int port;
  private boolean open;
  private Client[] clients;
  private String[] clientIPs;
  private int[] clientPorts;
  private int clientCount;

  public Server(int pPort) {
    this.port = pPort;
    this.open = true;
    this.clients = new Client[8];
    this.clientIPs = new String[8];
    this.clientPorts = new int[8];
    this.clientCount = 0;
    $OideNetHub.registerServer(pPort, this);
  }

  public boolean isOpen() {
    return this.open;
  }

  void $registerClient(Client pClient, String pClientIP, int pClientPort) {
    if (this.clientCount >= this.clients.length) {
      int newCap = this.clients.length * 2;
      Client[] nClients = new Client[newCap];
      String[] nIPs = new String[newCap];
      int[] nPorts = new int[newCap];
      for (int i = 0; i < this.clientCount; i++) {
        nClients[i] = this.clients[i];
        nIPs[i] = this.clientIPs[i];
        nPorts[i] = this.clientPorts[i];
      }
      this.clients = nClients;
      this.clientIPs = nIPs;
      this.clientPorts = nPorts;
    }
    this.clients[this.clientCount] = pClient;
    this.clientIPs[this.clientCount] = pClientIP;
    this.clientPorts[this.clientCount] = pClientPort;
    this.clientCount = this.clientCount + 1;
  }

  boolean $removeClient(String pClientIP, int pClientPort) {
    for (int i = 0; i < this.clientCount; i++) {
      if (this.clientPorts[i] == pClientPort
          && this.clientIPs[i] != null
          && this.clientIPs[i].equals(pClientIP)) {
        for (int j = i; j < this.clientCount - 1; j++) {
          this.clients[j] = this.clients[j + 1];
          this.clientIPs[j] = this.clientIPs[j + 1];
          this.clientPorts[j] = this.clientPorts[j + 1];
        }
        this.clientCount = this.clientCount - 1;
        this.clients[this.clientCount] = null;
        this.clientIPs[this.clientCount] = null;
        return true;
      }
    }
    return false;
  }

  public void send(String pClientIP, int pClientPort, String pMessage) {
    if (!this.open || pClientIP == null) {
      return;
    }
    for (int i = 0; i < this.clientCount; i++) {
      if (this.clientPorts[i] == pClientPort
          && this.clientIPs[i] != null
          && this.clientIPs[i].equals(pClientIP)) {
        $OideNetHub.enqueue(2, this, this.clients[i], pClientIP, pClientPort, pMessage);
        return;
      }
    }
  }

  public void sendToAll(String pMessage) {
    if (!this.open) {
      return;
    }
    int snapshotCount = this.clientCount;
    Client[] snapshotClients = new Client[snapshotCount];
    String[] snapshotIPs = new String[snapshotCount];
    int[] snapshotPorts = new int[snapshotCount];
    for (int i = 0; i < snapshotCount; i++) {
      snapshotClients[i] = this.clients[i];
      snapshotIPs[i] = this.clientIPs[i];
      snapshotPorts[i] = this.clientPorts[i];
    }
    for (int i = 0; i < snapshotCount; i++) {
      $OideNetHub.enqueue(2, this, snapshotClients[i], snapshotIPs[i], snapshotPorts[i], pMessage);
    }
  }

  public void closeConnection(String pClientIP, int pClientPort) {
    if (pClientIP == null) {
      return;
    }
    for (int i = 0; i < this.clientCount; i++) {
      if (this.clientPorts[i] == pClientPort
          && this.clientIPs[i] != null
          && this.clientIPs[i].equals(pClientIP)) {
        Client target = this.clients[i];
        this.$removeClient(pClientIP, pClientPort);
        target.$markDisconnected();
        $OideNetHub.enqueue(3, this, target, pClientIP, pClientPort, null);
        return;
      }
    }
  }

  public void close() {
    if (!this.open) {
      return;
    }
    this.open = false;
    $OideNetHub.unregisterServer(this.port, this);
    int snapshotCount = this.clientCount;
    Client[] snapshotClients = new Client[snapshotCount];
    String[] snapshotIPs = new String[snapshotCount];
    int[] snapshotPorts = new int[snapshotCount];
    for (int i = 0; i < snapshotCount; i++) {
      snapshotClients[i] = this.clients[i];
      snapshotIPs[i] = this.clientIPs[i];
      snapshotPorts[i] = this.clientPorts[i];
      this.clients[i] = null;
      this.clientIPs[i] = null;
    }
    this.clientCount = 0;
    for (int i = 0; i < snapshotCount; i++) {
      snapshotClients[i].$markDisconnected();
      $OideNetHub.enqueue(3, this, snapshotClients[i], snapshotIPs[i], snapshotPorts[i], null);
    }
  }

  public abstract void processNewConnection(String pClientIP, int pClientPort);
  public abstract void processMessage(String pClientIP, int pClientPort, String pMessage);
  public abstract void processClosingConnection(String pClientIP, int pClientPort);
}
`;

export const NRW_CLIENT_SOURCE = `public abstract class Client {
  private Server server;
  private String clientIP;
  private int clientPort;
  private boolean connected;

  public Client(String pServerIP, int pServerPort) {
    this.server = $OideNetHub.findServer(pServerPort);
    this.clientIP = "127.0.0.1";
    this.clientPort = $OideNetHub.allocateClientPort();
    if (this.server != null && this.server.isOpen()) {
      this.connected = true;
      this.server.$registerClient(this, this.clientIP, this.clientPort);
      $OideNetHub.enqueue(0, this.server, this, this.clientIP, this.clientPort, null);
    } else {
      this.server = null;
      this.connected = false;
    }
  }

  public boolean isConnected() {
    return this.connected;
  }

  void $markDisconnected() {
    this.connected = false;
    this.server = null;
  }

  public void send(String pMessage) {
    if (!this.connected || this.server == null || !this.server.isOpen()) {
      return;
    }
    $OideNetHub.enqueue(1, this.server, this, this.clientIP, this.clientPort, pMessage);
  }

  public void close() {
    if (!this.connected) {
      return;
    }
    Server srv = this.server;
    this.connected = false;
    this.server = null;
    if (srv != null) {
      srv.$removeClient(this.clientIP, this.clientPort);
      $OideNetHub.enqueue(3, srv, this, this.clientIP, this.clientPort, null);
    }
  }

  public abstract void processMessage(String pMessage);
}
`;

/**
 * Returns `SourceFileInput[]` for NRW Q2 `Server` and `Client` classes (plus internal
 * `$OideNetHub`), omitting any class already declared by the user.
 */
export function getNetStdlibSources(
  userFiles: readonly SourceFileInput[] = [],
): readonly SourceFileInput[] {
  const userDeclared = extractDeclaredTypeNames(userFiles);
  // Coupled bundle: if the user declares any of Server, Client, or $OideNetHub,
  // omit the entire net-bridge bundle to avoid partial-override type collisions.
  if (
    userDeclared.has("Server") ||
    userDeclared.has("Client") ||
    userDeclared.has("$OideNetHub")
  ) {
    return [];
  }
  // Otherwise the network would stay silent after an exception the program has caught.
  const hubSource = userFiles.some((f) => usesExceptions(f.source))
    ? NRW_NET_HUB_SOURCE.replace("/* try */", "try").replace("/* finally */", "finally")
    : NRW_NET_HUB_SOURCE;
  return [
    { uri: "stdlib:///nrw/$OideNetHub.java", source: hubSource },
    { uri: "stdlib:///nrw/Server.java", source: NRW_SERVER_SOURCE },
    { uri: "stdlib:///nrw/Client.java", source: NRW_CLIENT_SOURCE },
  ];
}
