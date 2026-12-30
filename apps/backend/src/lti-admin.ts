import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { loadConfigFromEnv, type BackendConfig } from "./config.js";
import { DatabaseManager } from "./db/database-manager.js";
import {
  APPLY_ENV_HINT,
  checkSharedSecret,
  LtiPlatformStore,
  PlatformInputError,
  type LtiVersion,
  type PlatformInput,
  type PlatformSummary,
} from "./docks/lti-platform-store.js";
import { LTI11_LAUNCH_PATH } from "./docks/lti11/lti11-dock.js";
import {
  LTI13_JWKS_PATH,
  LTI13_LAUNCH_PATH,
  LTI13_LOGIN_PATH,
} from "./docks/lti13/lti13-dock.js";

const USAGE = `LTI-Plattformen (z. B. Moodle) der Informatik-Werkstatt verwalten.
Läuft auf dem Server, auch während die Werkstatt in Betrieb ist. Anleitung: docs/moodle-lti.md

Aufruf: node apps/backend/dist/lti-admin.js <Befehl>

  moodle-values       zeigt, welche Adressen in Moodle einzutragen sind
  list                zeigt alle eingetragenen Plattformen
  add                 trägt eine Plattform ein und schaltet sie ein
  update <Nummer>     ändert die angegebenen Werte, alles andere bleibt
  disable <Nummer>    schaltet eine Plattform aus
  enable <Nummer>     schaltet sie wieder ein
  unlink <Nummer>     löst Verknüpfungen mit Konten der Schulanmeldung, ohne Arbeiten zu löschen

Angaben für add und update:
  --version 1.3|1.1        LTI-Version (nur bei add)
  --name <Name>            frei wählbarer Name für die Liste
  --url <Adresse>          Startadresse von Moodle, z. B. https://moodle.example.org
  --link-accounts on|off   Konten über die E-Mail-Adresse mit der Schulanmeldung verknüpfen (sonst off)
  --confirm-new-accounts   nur bei update --url: hinnehmen, dass alle ein neues Konto bekommen

Nur LTI 1.3 (Werte zeigt Moodle nach dem Anlegen des Tools an):
  --client-id <ID>         Client-ID
  --deployment-id <ID>     Deployment-ID
  --auth-url <Adresse>     nur nötig, wenn sie von der Moodle-Vorgabe abweicht
  --jwks-url <Adresse>     nur nötig, wenn sie von der Moodle-Vorgabe abweicht
  --token-url <Adresse>    nur nötig, wenn sie von der Moodle-Vorgabe abweicht (Bewertungsbuch)

Nur LTI 1.1:
  --consumer-key <Key>     Anwenderschlüssel, frei wählbar
  --generate-secret        erzeugt ein Geheimnis und zeigt es einmalig an
  --secret-file <Datei>    liest ein vorhandenes Geheimnis aus einer Datei, mit - aus der Standardeingabe
`;

const OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "string" },
  name: { type: "string" },
  url: { type: "string" },
  "client-id": { type: "string" },
  "deployment-id": { type: "string" },
  "auth-url": { type: "string" },
  "jwks-url": { type: "string" },
  "token-url": { type: "string" },
  "consumer-key": { type: "string" },
  "generate-secret": { type: "boolean" },
  "secret-file": { type: "string" },
  "link-accounts": { type: "string" },
  "confirm-new-accounts": { type: "boolean" },
} as const;

type OptionName = keyof typeof OPTIONS;

const ONLY_LTI13: readonly OptionName[] = ["client-id", "deployment-id", "auth-url", "jwks-url", "token-url"];
const ONLY_LTI11: readonly OptionName[] = ["consumer-key", "generate-secret", "secret-file"];
const COMMANDS = ["moodle-values", "list", "add", "update", "disable", "enable", "unlink"];

export interface LtiAdminIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** A generated secret is only ever printed to a terminal, never into a pipe or log file. */
  readonly outIsTerminal: boolean;
  /** Typing a secret into a terminal would echo it, so `--secret-file -` needs a redirect. */
  readonly inIsTerminal: boolean;
  readonly readStdin: () => Promise<string>;
}

interface ParsedCommand {
  readonly command: string;
  readonly id: number | undefined;
  readonly options: ReadonlyMap<OptionName, string>;
}

/** Error messages name options but never repeat values: one of them could be a secret. */
function parseCommand(args: readonly string[]): ParsedCommand | "help" {
  const { tokens } = parseArgs({
    args: [...args],
    options: OPTIONS,
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = new Map<OptionName, string>();
  const positionals: string[] = [];
  for (const token of tokens) {
    if (token.kind === "positional") {
      positionals.push(token.value);
      continue;
    }
    if (token.kind !== "option") {
      continue;
    }
    if (!Object.hasOwn(OPTIONS, token.name)) {
      throw new PlatformInputError(
        /secret|geheim|pass/i.test(token.name)
          ? "Geheimnisse gehören nicht in die Befehlszeile, dort sind sie für andere sichtbar. Bitte --generate-secret oder --secret-file benutzen."
          : `Die Angabe ${token.rawName} gibt es nicht. Hilfe: --help`,
      );
    }
    const name = token.name as OptionName;
    if (name === "help") {
      return "help";
    }
    if (options.has(name)) {
      throw new PlatformInputError(`--${name} steht mehrfach in der Befehlszeile.`);
    }
    if (OPTIONS[name].type === "boolean") {
      if (token.value !== undefined) {
        throw new PlatformInputError(`--${name} steht allein, ohne Wert.`);
      }
      options.set(name, "");
      continue;
    }
    if (token.value === undefined || (!token.inlineValue && token.value.startsWith("--"))) {
      throw new PlatformInputError(`Nach --${name} fehlt der Wert.`);
    }
    options.set(name, token.value);
  }

  const [command, rawId, ...rest] = positionals;
  if (command === undefined) {
    return "help";
  }
  if (!COMMANDS.includes(command)) {
    throw new PlatformInputError(`Unbekannter Befehl. Möglich sind: ${COMMANDS.join(", ")}`);
  }
  const needsId = ["update", "enable", "disable", "unlink"].includes(command);
  if (rest.length > 0 || (!needsId && rawId !== undefined)) {
    throw new PlatformInputError(
      `Nach „${command}“ steht eine überzählige Angabe. Werte mit Leerzeichen gehören in Anführungszeichen.`,
    );
  }
  if (needsId && (rawId === undefined || !/^[1-9]\d{0,8}$/.test(rawId))) {
    throw new PlatformInputError(
      `Nach „${command}“ fehlt die Nummer der Plattform. Der Befehl „list“ zeigt alle Nummern.`,
    );
  }
  if (command !== "add" && command !== "update" && options.size > 0) {
    throw new PlatformInputError(`„${command}“ braucht keine weiteren Angaben.`);
  }
  return { command, id: needsId ? Number(rawId) : undefined, options };
}

function rejectForeignOptions(
  options: ReadonlyMap<OptionName, string>,
  version: LtiVersion,
): void {
  const foreign = (version === "1.1" ? ONLY_LTI13 : ONLY_LTI11).find((name) => options.has(name));
  if (foreign !== undefined) {
    throw new PlatformInputError(`--${foreign} gibt es bei LTI ${version} nicht.`);
  }
}

function parseLinkAccounts(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "on" || raw === "off") {
    return raw === undefined ? undefined : raw === "on";
  }
  throw new PlatformInputError("--link-accounts braucht den Wert on oder off.");
}

async function readSecret(
  options: ReadonlyMap<OptionName, string>,
  io: LtiAdminIo,
): Promise<string | undefined> {
  const file = options.get("secret-file");
  if (options.has("generate-secret")) {
    if (file !== undefined) {
      throw new PlatformInputError("Bitte nur eines angeben: --generate-secret oder --secret-file.");
    }
    if (!io.outIsTerminal) {
      throw new PlatformInputError(
        "--generate-secret zeigt das Geheimnis einmalig an und braucht dafür ein Terminal („docker compose exec“ also ohne -T). In Skripten bitte --secret-file benutzen.",
      );
    }
    return randomBytes(24).toString("base64url");
  }
  if (file === undefined) {
    return undefined;
  }
  if (file === "-") {
    if (io.inIsTerminal) {
      throw new PlatformInputError(
        "Mit --secret-file - kommt das Geheimnis aus einer Umleitung, z. B. … --secret-file - < geheimnis.txt",
      );
    }
    return checkSharedSecret(await io.readStdin());
  }
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    throw new PlatformInputError(
      "Die Datei aus --secret-file lässt sich nicht lesen. Im Container sind Dateien vom Server nicht sichtbar; dort hilft --secret-file - mit < geheimnis.txt",
    );
  }
  return checkSharedSecret(content);
}

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** Public address of the tool; every launch address is built from it exactly like in the docks. */
function requireIdeOrigin(config: BackendConfig): string {
  const origin = config.ideOrigin;
  const url = URL.canParse(origin) ? new URL(origin) : null;
  if (
    url === null ||
    url.origin !== origin ||
    (url.protocol !== "https:" && !isLocalHostname(url.hostname))
  ) {
    throw new PlatformInputError(
      "OIDE_IDE_ORIGIN muss die öffentliche Adresse der Werkstatt sein, mit https:// und ohne Schrägstrich am Ende. Beispiel: https://ide.example.org",
    );
  }
  if (url.hostname !== config.ideHost) {
    throw new PlatformInputError(
      "OIDE_IDE_ORIGIN und OIDE_IDE_HOST nennen verschiedene Rechnernamen. Der Server würde Starts aus Moodle ablehnen.",
    );
  }
  return origin;
}

function printMoodleValues(
  config: BackendConfig,
  version: LtiVersion,
  io: LtiAdminIo,
  platform?: PlatformSummary,
): void {
  const origin = requireIdeOrigin(config);
  io.out(`In Moodle einzutragen (LTI ${version}):`);
  if (version === "1.3") {
    io.out(`  Tool-URL (Tool URL):                         ${origin}${LTI13_LAUNCH_PATH}`);
    io.out("  LTI-Version (LTI version):                   LTI 1.3");
    io.out("  Art des Schlüssels (Public key type):        Keyset URL");
    io.out(`  Schlüsseladresse (Public keyset):            ${origin}${LTI13_JWKS_PATH}`);
    io.out(`  Login-Adresse (Initiate login URL):          ${origin}${LTI13_LOGIN_PATH}`);
    io.out(`  Weiterleitungsadresse (Redirection URI(s)):  ${origin}${LTI13_LAUNCH_PATH}`);
    return;
  }
  io.out(`  Tool-URL (Tool URL):                         ${origin}${LTI11_LAUNCH_PATH}`);
  io.out("  LTI-Version (LTI version):                   LTI 1.0/1.1");
  io.out(
    `  Anwenderschlüssel (Consumer key):            ${platform?.clientId ?? "der Wert von --consumer-key"}`,
  );
  io.out("  Geheimnis (Shared secret):                   das Geheimnis zu diesem Schlüssel");
}

/** Matches one `frame-ancestors` source from OIDE_LMS_ORIGINS against the LMS address. */
function allowsEmbedding(entry: string, lms: URL): boolean {
  if (/^https?:$/i.test(entry)) {
    return entry.toLowerCase() === "http:" || entry.toLowerCase() === lms.protocol;
  }
  const match = /^(?:(https?:)\/\/)?([^/:]+)(?::(\d+|\*))?\/?$/i.exec(entry);
  if (match === null) {
    return false;
  }
  const [, scheme = "https:", rawHost = "", port] = match;
  const host = rawHost.toLowerCase();
  const defaultPort = lms.protocol === "https:" ? "443" : "80";
  const lmsPort = lms.port === "" ? defaultPort : lms.port;
  return (
    (scheme.toLowerCase() === "http:" || scheme.toLowerCase() === lms.protocol) &&
    (host === "*" ||
      host === lms.hostname ||
      (host.startsWith("*.") && lms.hostname.endsWith(host.slice(1)))) &&
    (port === "*" || (port ?? defaultPort) === lmsPort)
  );
}

/** Server settings that would still stop a launch from this platform. */
function setupHints(config: BackendConfig, platform: PlatformSummary): string[] {
  const hints: string[] = [];
  if (platform.version === "1.1" && !config.enabledDocks.includes("lti11")) {
    hints.push(
      `Achtung: LTI 1.1 ist auf diesem Server ausgeschaltet. In der .env OIDE_DOCK_LTI11=1 setzen. ${APPLY_ENV_HINT}`,
    );
  }
  if (platform.version === "1.3" && !config.enabledDocks.includes("lti13")) {
    hints.push(
      `Achtung: LTI 1.3 ist auf diesem Server ausgeschaltet. In der .env bei OIDE_DOCKS den Eintrag lti13 ergänzen. ${APPLY_ENV_HINT}`,
    );
  }
  if (isLocalHostname(config.ideHost)) {
    hints.push(
      `Achtung: Die Werkstatt ist nur auf diesem Rechner erreichbar. In der .env OIDE_IDE_HOST und OIDE_IDE_ORIGIN setzen. ${APPLY_ENV_HINT}`,
    );
  }
  const lms = URL.canParse(platform.issuer) ? new URL(platform.issuer) : null;
  if (lms === null || !/^https?:$/.test(lms.protocol)) {
    // Only entries made by hand, before this command existed, can look like this.
    hints.push(
      `Hinweis: Die gespeicherte Moodle-Adresse ist unvollständig. Berichtigen: update ${platform.id} --url https://moodle.example.org (mit der eigenen Adresse)`,
    );
    return hints;
  }
  if (!config.lmsOrigins.some((entry) => allowsEmbedding(entry, lms))) {
    hints.push(
      `Hinweis: Eingebettet in die Moodle-Seite öffnet sich die Werkstatt erst, wenn in der .env bei OIDE_LMS_ORIGINS ${lms.origin} steht. ${APPLY_ENV_HINT} In einem neuen Fenster geht es auch so.`,
    );
  }
  return hints;
}

/** Says what switching the linking of accounts on or off does and does not do. */
function linkingHints(linkAccounts: boolean | undefined, id: number, linked: number): string[] {
  if (linkAccounts === true) {
    return [
      "Achtung: Das Verknüpfen ist nur sicher, wenn in Moodle und in der Schulanmeldung niemand die eigene E-Mail-Adresse ändern kann. Sonst könnte sich jemand mit der Adresse einer Lehrkraft deren Konto verschaffen.",
    ];
  }
  if (linkAccounts === false && linked > 0) {
    return [
      `Hinweis: Neue Verknüpfungen entstehen nicht mehr, aber ${linked === 1 ? "1 bestehende Verknüpfung bleibt" : `${linked} bestehende Verknüpfungen bleiben`}. Lösen: unlink ${id}`,
    ];
  }
  return [];
}

const SECRET_STATE_LABEL: Readonly<Record<PlatformSummary["secretState"], string>> = {
  set: "gesetzt",
  missing: "fehlt",
  plaintext: "gesetzt, noch unverschlüsselt (das nächste update verschlüsselt es)",
  unreadable:
    "gesetzt, aber nicht mehr lesbar (Schlüssel in der .env geändert). Bitte mit update neu setzen.",
};

function printPlatform(platform: PlatformSummary, io: LtiAdminIo): void {
  io.out(`Plattform ${platform.id}: ${platform.name}`);
  const line = (label: string, value: string): void => {
    io.out(`  ${`${label}:`.padEnd(21)}${value}`);
  };
  line("LTI-Version", platform.version);
  line("Zustand", platform.enabled ? "eingeschaltet" : "ausgeschaltet");
  line("Moodle-Adresse", platform.issuer);
  if (platform.version === "1.3") {
    line("Client-ID", platform.clientId);
    line("Deployment-ID", platform.deploymentId);
    line("Anmeldeadresse", platform.authEndpoint ?? "fehlt");
    line("Schlüsseladresse", platform.jwksUri ?? "fehlt");
    if (platform.tokenEndpoint !== undefined) {
      line("Token-Adresse", platform.tokenEndpoint);
    }
  } else {
    line("Anwenderschlüssel", platform.clientId);
    line("Geheimnis", SECRET_STATE_LABEL[platform.secretState]);
  }
  line("Konten verknüpfen", platform.linkAccounts ? "ja, über die E-Mail-Adresse" : "nein");
  line("Zuletzt benutzt", platform.lastUsedAt ?? "noch nie");
}

/**
 * The server creates and migrates the database. Creating one here would hide a wrong data
 * directory: the entry would end up in a database that no server reads.
 */
function openDatabase(config: BackendConfig): DatabaseManager {
  const dbPath = path.join(config.dataDir, "onlineide.db");
  if (!existsSync(dbPath)) {
    throw new PlatformInputError(
      `In ${config.dataDir} liegt keine Datenbank. Stimmt OIDE_DATA_DIR? Bei einer neuen Installation bitte zuerst den Server einmal starten.`,
    );
  }
  return new DatabaseManager({ dbPath });
}

function loadConfig(env: LtiAdminIo["env"]): BackendConfig {
  try {
    return loadConfigFromEnv(env);
  } catch (err: unknown) {
    throw new PlatformInputError(
      `Die Einstellungen des Servers sind ungültig: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function execute(args: readonly string[], io: LtiAdminIo): Promise<void> {
  const parsed = parseCommand(args);
  if (parsed === "help") {
    io.out(USAGE);
    return;
  }
  const { command, id, options } = parsed;
  const config = loadConfig(io.env);

  if (command === "moodle-values") {
    printMoodleValues(config, "1.3", io);
    io.out("");
    printMoodleValues(config, "1.1", io);
    return;
  }

  const dbManager = openDatabase(config);
  try {
    const store = new LtiPlatformStore(dbManager, config);

    if (command === "list") {
      const platforms = store.list();
      if (platforms.length === 0) {
        io.out("Es ist noch keine LTI-Plattform eingetragen.");
      }
      platforms.forEach((platform, index) => {
        if (index > 0) {
          io.out("");
        }
        printPlatform(platform, io);
      });
      return;
    }

    if (id !== undefined && command === "unlink") {
      const { links: count, activeAgentKeys } = store.unlinkAccounts(id);
      io.out(
        count === 0
          ? "Es gibt keine Verknüpfungen zu lösen."
          : `${count === 1 ? "1 Verknüpfung" : `${count} Verknüpfungen`} gelöst. Die Konten der Schulanmeldung behalten alle Arbeiten. Wer das nächste Mal aus Moodle startet, bekommt ein eigenes, leeres Konto.`,
      );
      if (activeAgentKeys.length > 0) {
        const total = activeAgentKeys.length;
        io.out("");
        io.out(
          `Achtung: Zu diesen Konten ${total === 1 ? "gehört 1 aktiver Agent-Schlüssel, der" : `gehören ${total} aktive Agent-Schlüssel, die`} weiter gültig ${total === 1 ? "bleibt" : "bleiben"}. Bitte mit den Lehrkräften prüfen, ob sie alle bekannt sind, und unbekannte widerrufen:`,
        );
        for (const key of activeAgentKeys) {
          io.out(`  ${key.publicId}  ${key.name.replace(/\p{C}/gu, "")}`);
        }
      }
      return;
    }

    if (id !== undefined && command !== "update") {
      const platform = store.setEnabled(id, command === "enable");
      io.out(
        platform.enabled
          ? `Plattform ${id} („${platform.name}“) ist eingeschaltet.`
          : `Plattform ${id} („${platform.name}“) ist ausgeschaltet. Neue Starts werden abgelehnt; wer schon angemeldet ist, bleibt es bis zum Ende der Sitzung.`,
      );
      return;
    }

    const before = id === undefined ? undefined : store.get(id);
    const version = before?.version ?? options.get("version");
    if (before !== undefined && options.has("version")) {
      throw new PlatformInputError(
        "Die LTI-Version lässt sich nicht ändern. Bitte die Plattform mit add neu eintragen und die alte mit disable ausschalten.",
      );
    }
    if (version !== "1.1" && version !== "1.3") {
      throw new PlatformInputError("Es fehlt --version 1.3 oder --version 1.1.");
    }
    if (before !== undefined && options.size === 0) {
      throw new PlatformInputError("Es ist nichts zum Ändern angegeben. Hilfe: --help");
    }
    rejectForeignOptions(options, version);
    if (options.has("confirm-new-accounts") && (before === undefined || !options.has("url"))) {
      throw new PlatformInputError("--confirm-new-accounts gibt es nur bei update mit --url.");
    }
    if (before === undefined) {
      requireIdeOrigin(config);
    }

    const secret = await readSecret(options, io);
    const input: PlatformInput = {
      name: options.get("name"),
      url: options.get("url"),
      clientId: options.get(version === "1.1" ? "consumer-key" : "client-id"),
      deploymentId: options.get("deployment-id"),
      authEndpoint: options.get("auth-url"),
      jwksUri: options.get("jwks-url"),
      tokenEndpoint: options.get("token-url"),
      secret,
      confirmNewAccounts: options.has("confirm-new-accounts"),
      linkAccounts: parseLinkAccounts(options.get("link-accounts")),
    };
    const platform = id === undefined ? store.add(version, input) : store.update(id, input);

    io.out(id === undefined ? "Eingetragen und eingeschaltet:" : "Geändert:");
    printPlatform(platform, io);
    if (id === undefined) {
      io.out("");
      printMoodleValues(config, version, io, platform);
    }
    if (secret !== undefined && options.has("generate-secret")) {
      io.out("");
      io.out("Geheimnis für Moodle (wird nur dieses eine Mal angezeigt):");
      io.out(`  ${secret}`);
      io.out(
        `Jetzt in Moodle eintragen. Geht es verloren: update ${platform.id} --generate-secret`,
      );
    }
    const hints = [
      ...linkingHints(
        input.linkAccounts,
        platform.id,
        input.linkAccounts === false ? store.countLinkedAccounts(platform.id) : 0,
      ),
      ...setupHints(config, platform),
    ];
    for (const hint of hints) {
      io.out("");
      io.out(hint);
    }
  } finally {
    dbManager.close();
  }
}

/** Runs one command and returns the process exit code. */
export async function runLtiAdmin(args: readonly string[], io: LtiAdminIo): Promise<number> {
  try {
    await execute(args, io);
    return 0;
  } catch (err: unknown) {
    if (err instanceof PlatformInputError) {
      io.err(`Fehler: ${err.message}`);
    } else if (/database is locked|SQLITE_BUSY/i.test(String(err))) {
      io.err("Fehler: Die Datenbank ist gerade belegt. Bitte in einem Moment noch einmal versuchen.");
    } else {
      io.err(`Unerwarteter Fehler: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 1;
  }
}

if (import.meta.main) {
  // `… list | head` closes the pipe early; that is not an error worth a stack trace.
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    process.exit(err.code === "EPIPE" ? 0 : 1);
  });
  process.exitCode = await runLtiAdmin(process.argv.slice(2), {
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    outIsTerminal: process.stdout.isTTY === true,
    inIsTerminal: process.stdin.isTTY === true,
    readStdin: () => text(process.stdin),
  });
}
