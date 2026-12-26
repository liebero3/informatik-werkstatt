import type { DatabaseSync } from "node:sqlite";
import { SessionService } from "../auth/session-service.js";
import type { BackendConfig } from "../config.js";
import type { DatabaseManager } from "../db/database-manager.js";
import { decryptDockSecret, encryptDockSecret } from "./dock-secret.js";
import { isAllowedPlatformUrl } from "./lti13/lti13-dock.js";

/** A problem the operator can fix; the German message is printed as is. */
export class PlatformInputError extends Error {}

export type LtiVersion = "1.1" | "1.3";

/** Everything an operator can enter. `undefined` means "not given". */
export interface PlatformInput {
  readonly name?: string | undefined;
  /** Base address of the LMS; also the LTI 1.3 issuer. */
  readonly url?: string | undefined;
  /** LTI 1.3 client id or LTI 1.1 consumer key. */
  readonly clientId?: string | undefined;
  readonly deploymentId?: string | undefined;
  /** Overrides for an LMS that does not use the Moodle addresses. */
  readonly authEndpoint?: string | undefined;
  readonly jwksUri?: string | undefined;
  /** LTI 1.1 shared secret in plain text. */
  readonly secret?: string | undefined;
  readonly linkAccounts?: boolean | undefined;
}

export interface PlatformSummary {
  readonly id: number;
  readonly version: LtiVersion;
  readonly name: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly deploymentId: string;
  readonly authEndpoint: string | undefined;
  readonly jwksUri: string | undefined;
  /** `unreadable`: stored under a different master key, so launches fail until it is set again. */
  readonly secretState: "set" | "missing" | "unreadable";
  readonly linkAccounts: boolean;
  readonly enabled: boolean;
  readonly lastUsedAt: string | null;
}

interface PlatformRow {
  readonly id: number;
  readonly dock_kind: "lti11" | "lti13";
  readonly name: string;
  readonly issuer: string;
  readonly client_id: string;
  readonly deployment_id: string;
  readonly config_json: string;
  readonly secret_enc: string | null;
  readonly trusted_federation: number;
  readonly enabled: number;
  readonly last_used_at: string | null;
}

const MAX_TEXT_LENGTH = 255;
const MIN_SECRET_LENGTH = 16;

function checkText(label: string, raw: string, allowSpaces: boolean): string {
  const value = raw.trim();
  if (value.length === 0) {
    throw new PlatformInputError(`${label} darf nicht leer sein.`);
  }
  if (value.length > MAX_TEXT_LENGTH) {
    throw new PlatformInputError(`${label} ist zu lang (höchstens ${MAX_TEXT_LENGTH} Zeichen).`);
  }
  if (/\p{C}/u.test(value) || (!allowSpaces && /\s/.test(value))) {
    throw new PlatformInputError(
      `${label} enthält ${allowSpaces ? "unsichtbare Steuerzeichen" : "Leerzeichen oder unsichtbare Zeichen"}. Bitte neu kopieren.`,
    );
  }
  return value;
}

function checkUrl(label: string, raw: string, config: BackendConfig): URL {
  const value = checkText(label, raw, false);
  if (!URL.canParse(value)) {
    throw new PlatformInputError(
      `${label} ist keine vollständige Adresse. Beispiel: https://moodle.example.org`,
    );
  }
  if (!isAllowedPlatformUrl(value, config.devAuthEnabled)) {
    throw new PlatformInputError(`${label} muss mit https:// beginnen.`);
  }
  const url = new URL(value);
  if (url.username !== "" || url.password !== "" || url.hash !== "") {
    throw new PlatformInputError(`${label} darf weder Zugangsdaten noch einen #-Teil enthalten.`);
  }
  return url;
}

/** Moodle sends its base address without a trailing slash as issuer, so it is stored that way. */
function checkBaseUrl(raw: string, config: BackendConfig): string {
  const label = "Die Moodle-Adresse (--url)";
  const url = checkUrl(label, raw, config);
  if (url.search !== "" || /\.php$/i.test(url.pathname)) {
    throw new PlatformInputError(
      `${label} muss die Startadresse sein, also ohne Unterseite wie /login/index.php.`,
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Checks a shared secret without ever repeating it in an error message. */
export function checkSharedSecret(raw: string): string {
  const secret = raw.trim();
  if (secret.length < MIN_SECRET_LENGTH || secret.length > MAX_TEXT_LENGTH) {
    throw new PlatformInputError(
      `Das Geheimnis muss ${MIN_SECRET_LENGTH} bis ${MAX_TEXT_LENGTH} Zeichen lang sein.`,
    );
  }
  if (!/^[\x21-\x7e]+$/.test(secret)) {
    throw new PlatformInputError(
      "Das Geheimnis darf nur aus einer Zeile mit Buchstaben, Ziffern und einfachen Sonderzeichen bestehen (keine Leerzeichen, keine Umlaute).",
    );
  }
  return secret;
}

/** Refuses to encrypt with the publicly known development or template value. */
function requireMasterKey(config: BackendConfig): string {
  const key = config.agentTokenMasterKey;
  if (key.startsWith("dev-only-insecure") || key.startsWith("CHANGE_ME")) {
    throw new PlatformInputError(
      "OIDE_AGENT_TOKEN_MASTER_KEY ist nicht gesetzt. Damit wird das Geheimnis verschlüsselt. Bitte in der .env einen eigenen Wert eintragen (openssl rand -hex 32) und den Server neu starten.",
    );
  }
  return key;
}

function parseConfigJson(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? { ...parsed }
    : {};
}

function toSummary(row: PlatformRow, config: BackendConfig): PlatformSummary {
  const platformConfig = parseConfigJson(row.config_json);
  const endpoint = (key: string): string | undefined => {
    const value = platformConfig[key];
    return typeof value === "string" ? value : undefined;
  };
  let secretState: PlatformSummary["secretState"] = "missing";
  if (row.secret_enc !== null && row.secret_enc.length > 0) {
    try {
      decryptDockSecret(row.secret_enc, config.agentTokenMasterKey);
      secretState = "set";
    } catch {
      secretState = "unreadable";
    }
  }
  return {
    id: row.id,
    version: row.dock_kind === "lti11" ? "1.1" : "1.3",
    name: row.name,
    issuer: row.issuer,
    clientId: row.client_id,
    deploymentId: row.deployment_id,
    authEndpoint: endpoint("authEndpoint"),
    jwksUri: endpoint("jwksUri"),
    secretState,
    linkAccounts: row.trusted_federation === 1,
    enabled: row.enabled === 1,
    lastUsedAt: row.last_used_at,
  };
}

const SELECT_LTI = "SELECT * FROM dock_platforms WHERE dock_kind IN ('lti11', 'lti13')";

function requireRow(db: DatabaseSync, id: number): PlatformRow {
  const row = db.prepare(`${SELECT_LTI} AND id = ?`).get(id) as unknown as PlatformRow | undefined;
  if (row === undefined) {
    throw new PlatformInputError(
      `Es gibt keine LTI-Plattform mit der Nummer ${id}. Der Befehl „list“ zeigt alle Nummern.`,
    );
  }
  return row;
}

/**
 * The docks pick a platform by consumer key (LTI 1.1) or issuer and client id (LTI 1.3) alone.
 * A second match, even a disabled one, would make it unclear which entry a launch uses.
 */
function assertUnique(
  db: DatabaseSync,
  kind: PlatformRow["dock_kind"],
  issuer: string,
  clientId: string,
  ownId: number | null,
): void {
  const rows = db
    .prepare(`${SELECT_LTI} AND dock_kind = ? AND client_id = ?`)
    .all(kind, clientId) as unknown as PlatformRow[];
  const other = rows.find(
    (row) => row.id !== ownId && (kind === "lti11" || row.issuer === issuer),
  );
  if (other !== undefined) {
    throw new PlatformInputError(
      `${kind === "lti11" ? "Dieser Anwenderschlüssel" : "Diese Client-ID"} gehört schon zu Plattform ${other.id} („${other.name}“). Zum Ändern: update ${other.id}`,
    );
  }
}

/** Lists LTI platforms, creates and changes them. Changes apply to the next launch. */
export class LtiPlatformStore {
  private readonly dbManager: DatabaseManager;
  private readonly config: BackendConfig;

  constructor(dbManager: DatabaseManager, config: BackendConfig) {
    this.dbManager = dbManager;
    this.config = config;
  }

  list(): PlatformSummary[] {
    const rows = this.dbManager.read((db) =>
      db.prepare(`${SELECT_LTI} ORDER BY id`).all(),
    ) as unknown as PlatformRow[];
    return rows.map((row) => toSummary(row, this.config));
  }

  get(id: number): PlatformSummary {
    return toSummary(this.dbManager.read((db) => requireRow(db, id)), this.config);
  }

  add(version: LtiVersion, input: PlatformInput): PlatformSummary {
    return this.dbManager.writeTx((db) => {
      // School single sign-on uses the same school, so accounts and courses stay together.
      const schoolId = new SessionService(this.dbManager).ensureDefaultSchool();
      return this.save(db, version === "1.1" ? "lti11" : "lti13", schoolId, null, input);
    }, "lti-admin:add-platform");
  }

  update(id: number, input: PlatformInput): PlatformSummary {
    return this.dbManager.writeTx((db) => {
      const row = requireRow(db, id);
      return this.save(db, row.dock_kind, null, row, input);
    }, "lti-admin:update-platform");
  }

  setEnabled(id: number, enabled: boolean): PlatformSummary {
    return this.dbManager.writeTx((db) => {
      requireRow(db, id);
      db.prepare("UPDATE dock_platforms SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
      return toSummary(requireRow(db, id), this.config);
    }, "lti-admin:set-platform-enabled");
  }

  /** Inserts (`current === null`) or updates one row; values that were not given stay as they are. */
  private save(
    db: DatabaseSync,
    kind: PlatformRow["dock_kind"],
    schoolId: number | null,
    current: PlatformRow | null,
    input: PlatformInput,
  ): PlatformSummary {
    const pick = (
      raw: string | undefined,
      existing: string | undefined,
      missing: string,
      check: (value: string) => string,
    ): string => {
      if (raw !== undefined) {
        return check(raw);
      }
      if (existing === undefined) {
        throw new PlatformInputError(missing);
      }
      return existing;
    };

    const name = pick(input.name, current?.name, "Es fehlt --name.", (v) =>
      checkText("Der Name (--name)", v, true),
    );
    const issuer = pick(input.url, current?.issuer, "Es fehlt --url (Adresse von Moodle).", (v) =>
      checkBaseUrl(v, this.config),
    );
    const clientOption = kind === "lti11" ? "--consumer-key" : "--client-id";
    const clientId = pick(input.clientId, current?.client_id, `Es fehlt ${clientOption}.`, (v) =>
      checkText(`Der Wert von ${clientOption}`, v, false),
    );
    let deploymentId = current?.deployment_id ?? "";
    const platformConfig = parseConfigJson(current?.config_json ?? "{}");
    let secretEnc = current?.secret_enc ?? null;

    if (kind === "lti13") {
      deploymentId = pick(
        input.deploymentId,
        current?.deployment_id,
        "Es fehlt --deployment-id.",
        (v) => checkText("Der Wert von --deployment-id", v, false),
      );
      if (input.url !== undefined) {
        platformConfig["authEndpoint"] = `${issuer}/mod/lti/auth.php`;
        platformConfig["jwksUri"] = `${issuer}/mod/lti/certs.php`;
      }
      if (input.authEndpoint !== undefined) {
        platformConfig["authEndpoint"] = checkUrl(
          "Die Anmeldeadresse (--auth-url)",
          input.authEndpoint,
          this.config,
        ).href;
      }
      if (input.jwksUri !== undefined) {
        platformConfig["jwksUri"] = checkUrl(
          "Die Schlüsseladresse (--jwks-url)",
          input.jwksUri,
          this.config,
        ).href;
      }
    } else if (input.secret !== undefined) {
      secretEnc = encryptDockSecret(checkSharedSecret(input.secret), requireMasterKey(this.config));
    } else if (secretEnc === null || secretEnc.length === 0) {
      throw new PlatformInputError(
        "Für LTI 1.1 fehlt das Geheimnis: --generate-secret erzeugt eines, --secret-file <Datei> liest ein vorhandenes ein.",
      );
    }
    const linkAccounts =
      input.linkAccounts === undefined
        ? (current?.trusted_federation ?? 0)
        : input.linkAccounts
          ? 1
          : 0;

    assertUnique(db, kind, issuer, clientId, current?.id ?? null);

    const values = [
      name,
      issuer,
      clientId,
      deploymentId,
      JSON.stringify(platformConfig),
      secretEnc,
      linkAccounts,
    ];
    let id: number;
    if (current === null) {
      const inserted = db
        .prepare(
          `INSERT INTO dock_platforms (
             name, issuer, client_id, deployment_id, config_json, secret_enc,
             trusted_federation, school_id, dock_kind, enabled
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        )
        .run(...values, schoolId, kind);
      id = Number(inserted.lastInsertRowid);
    } else {
      id = current.id;
      db.prepare(
        `UPDATE dock_platforms
            SET name = ?, issuer = ?, client_id = ?, deployment_id = ?, config_json = ?,
                secret_enc = ?, trusted_federation = ?
          WHERE id = ?`,
      ).run(...values, id);
    }
    return toSummary(requireRow(db, id), this.config);
  }
}
