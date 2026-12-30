import type { DatabaseSync } from "node:sqlite";
import { SessionService } from "../auth/session-service.js";
import { isPublicSecret, type BackendConfig } from "../config.js";
import type { DatabaseManager } from "../db/database-manager.js";
import { decryptDockSecret, encryptDockSecret, isEncryptedDockSecret } from "./dock-secret.js";
import { isAllowedPlatformUrl, normalizeIssuer } from "./lti13/lti13-dock.js";

/** A problem the operator can fix; the German message is printed as is. */
export class PlatformInputError extends Error {}

/** Appended to every request to edit `.env`; a plain restart keeps the old values in Docker. */
export const APPLY_ENV_HINT =
  "Danach übernehmen mit „docker compose up -d“ (ohne Docker: Server neu starten).";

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
  readonly tokenEndpoint?: string | undefined;
  /** LTI 1.1 shared secret in plain text. */
  readonly secret?: string | undefined;
  readonly linkAccounts?: boolean | undefined;
  /** The operator accepts that a new LMS address gives everyone a new account. */
  readonly confirmNewAccounts?: boolean | undefined;
}

export interface UnlinkResult {
  readonly links: number;
  /** Agent keys of the unlinked accounts that still work; the operator decides about them. */
  readonly activeAgentKeys: ReadonlyArray<{ readonly publicId: string; readonly name: string }>;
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
  readonly tokenEndpoint: string | undefined;
  /**
   * `plaintext`: stored before encryption existed, the next update encrypts it.
   * `unreadable`: stored under a different master key, so launches fail until it is set again.
   */
  readonly secretState: "set" | "missing" | "plaintext" | "unreadable";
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

/** Pages people copy from the browser instead of the start address of Moodle. */
const MOODLE_PAGE =
  /\/(?:(?:my|login|course|user|admin|mod|grade|calendar|message)(?:\/.*)?|[^/]+\.php(?:\/.*)?)$/i;

function checkBaseUrl(raw: string, config: BackendConfig): string {
  const label = "Die Moodle-Adresse (--url)";
  const url = checkUrl(label, raw, config);
  const basePath = url.pathname.replace(MOODLE_PAGE, "").replace(/\/+$/, "");
  if (url.search !== "" || MOODLE_PAGE.test(url.pathname)) {
    throw new PlatformInputError(
      `${label} muss die Startadresse sein, nicht die Adresse einer einzelnen Seite. Gemeint ist vermutlich ${url.origin}${basePath}`,
    );
  }
  return normalizeIssuer(url.href);
}

/** Addresses that Moodle uses below its base address. */
function moodleEndpoints(issuer: string): {
  authEndpoint: string;
  jwksUri: string;
  tokenEndpoint: string;
} {
  const base = normalizeIssuer(issuer);
  return {
    authEndpoint: `${base}/mod/lti/auth.php`,
    jwksUri: `${base}/mod/lti/certs.php`,
    tokenEndpoint: `${base}/mod/lti/token.php`,
  };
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
  if (isPublicSecret(key)) {
    throw new PlatformInputError(
      `OIDE_AGENT_TOKEN_MASTER_KEY ist nicht gesetzt. Damit wird das Geheimnis verschlüsselt. Bitte in der .env einen eigenen Wert eintragen (openssl rand -hex 32). ${APPLY_ENV_HINT}`,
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
      decryptDockSecret(row.secret_enc, config.agentTokenMasterKey, row.id);
      secretState = isEncryptedDockSecret(row.secret_enc) ? "set" : "plaintext";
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
    tokenEndpoint: endpoint("tokenEndpoint"),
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
    (row) => row.id !== ownId && (kind === "lti11" || normalizeIssuer(row.issuer) === normalizeIssuer(issuer)),
  );
  if (other !== undefined) {
    throw new PlatformInputError(
      `${kind === "lti11" ? "Dieser Anwenderschlüssel" : "Diese Client-ID"} gehört schon zu Plattform ${other.id} („${other.name}“). Zum Ändern: update ${other.id}`,
    );
  }
}

function findLinks(db: DatabaseSync, row: PlatformRow): Array<{ id: number; user_id: number }> {
  return db
    .prepare(
      `SELECT ei.id, ei.user_id
         FROM external_identities ei
         JOIN users u ON u.id = ei.user_id AND u.is_locked = 0
        WHERE ei.provider = ? AND ei.issuer = ?
          AND EXISTS (
                SELECT 1 FROM external_identities oidc
                 WHERE oidc.user_id = ei.user_id AND oidc.provider = 'oidc'
              )`,
    )
    .all(row.dock_kind, row.issuer) as Array<{ id: number; user_id: number }>;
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

  /**
   * School accounts that launches from this platform lead to. Identities belong to the LMS
   * address, so platforms with the same address and LTI version share them.
   */
  countLinkedAccounts(id: number): number {
    return this.dbManager.read((db) => findLinks(db, requireRow(db, id)).length);
  }

  /**
   * Removes these links and ends the sessions they opened. The school accounts keep everything;
   * the next launch gets an account of its own. Locked accounts stay linked, otherwise a launch
   * would get around the lock.
   */
  unlinkAccounts(id: number): UnlinkResult {
    return this.dbManager.writeTx((db) => {
      const row = requireRow(db, id);
      const stillLinking = (
        db
          .prepare(`${SELECT_LTI} AND dock_kind = ? AND trusted_federation = 1 ORDER BY id`)
          .all(row.dock_kind) as unknown as PlatformRow[]
      ).filter((other) => normalizeIssuer(other.issuer) === normalizeIssuer(row.issuer));
      if (stillLinking.length > 0) {
        const names = stillLinking.map((other) => `Plattform ${other.id} („${other.name}“)`);
        const commands = stillLinking.map((other) => `update ${other.id} --link-accounts off`);
        throw new PlatformInputError(
          `Das Verknüpfen ist für diese Moodle-Adresse noch eingeschaltet: ${names.join(", ")}. Der nächste Start würde die Konten wieder verbinden. Bitte zuerst: ${commands.join(" und ")}`,
        );
      }
      const links = findLinks(db, row);
      const activeAgentKeys: Array<{ publicId: string; name: string }> = [];
      const selectKeys = db.prepare(
        `SELECT public_id AS publicId, name FROM agent_keys
          WHERE owner_user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY id`,
      );
      const nowIso = new Date().toISOString();
      for (const userId of new Set(links.map((link) => link.user_id))) {
        activeAgentKeys.push(
          ...(selectKeys.all(userId, nowIso) as Array<{ publicId: string; name: string }>),
        );
      }
      for (const link of links) {
        db.prepare("DELETE FROM external_identities WHERE id = ?").run(link.id);
        db.prepare("DELETE FROM sessions WHERE user_id = ? AND auth_method = ?").run(
          link.user_id,
          row.dock_kind,
        );
        db.prepare("DELETE FROM ephemeral_tokens WHERE user_id = ? AND purpose = 'lti_launch'").run(
          link.user_id,
        );
      }
      return { links: links.length, activeAgentKeys };
    }, "lti-admin:unlink-accounts");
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
    const issuer = pick(input.url, current?.issuer, "Es fehlt --url (Adresse von Moodle).", (v) => {
      const entered = checkBaseUrl(v, this.config);
      // Accounts hang on the stored spelling, so the same address must not replace it.
      return current !== null && normalizeIssuer(current.issuer) === entered
        ? current.issuer
        : entered;
    });
    if (current !== null && issuer !== current.issuer && input.confirmNewAccounts !== true) {
      const { accounts } = db
        .prepare(
          `SELECT COUNT(DISTINCT user_id) AS accounts FROM external_identities
            WHERE provider = ? AND issuer = ?`,
        )
        .get(kind, current.issuer) as { accounts: number };
      if (accounts > 0) {
        throw new PlatformInputError(
          `Es wurde nichts geändert. An der bisherigen Moodle-Adresse ${accounts === 1 ? "hängt 1 Konto" : `hängen ${accounts} Konten`}. Mit der neuen Adresse bekommen alle ein neues Konto und sehen ihre bisherigen Arbeiten nicht mehr. Wenn das so sein soll, denselben Befehl mit --confirm-new-accounts wiederholen.`,
        );
      }
    }
    const clientOption = kind === "lti11" ? "--consumer-key" : "--client-id";
    const clientId = pick(input.clientId, current?.client_id, `Es fehlt ${clientOption}.`, (v) =>
      checkText(`Der Wert von ${clientOption}`, v, false),
    );
    let deploymentId = current?.deployment_id ?? "";
    const platformConfig = parseConfigJson(current?.config_json ?? "{}");
    const storedSecret = current?.secret_enc ?? "";
    let newSecret: string | undefined;

    if (kind === "lti13") {
      deploymentId = pick(
        input.deploymentId,
        current?.deployment_id,
        "Es fehlt --deployment-id.",
        (v) => checkText("Der Wert von --deployment-id", v, false),
      );
      if (input.url !== undefined) {
        // An address the operator has set stays; only the ones derived from the old address move.
        const derived = moodleEndpoints(issuer);
        const previous = moodleEndpoints(current?.issuer ?? issuer);
        for (const key of ["authEndpoint", "jwksUri", "tokenEndpoint"] as const) {
          const stored = platformConfig[key];
          if (typeof stored !== "string" || normalizeIssuer(stored) === previous[key]) {
            platformConfig[key] = derived[key];
          }
        }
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
      if (input.tokenEndpoint !== undefined) {
        platformConfig["tokenEndpoint"] = checkUrl(
          "Die Token-Adresse (--token-url)",
          input.tokenEndpoint,
          this.config,
        ).href;
      }
    } else if (input.secret !== undefined) {
      newSecret = checkSharedSecret(input.secret);
    } else if (storedSecret.length === 0) {
      throw new PlatformInputError(
        "Für LTI 1.1 fehlt das Geheimnis: --generate-secret erzeugt eines, --secret-file <Datei> liest ein vorhandenes ein.",
      );
    } else if (!isEncryptedDockSecret(storedSecret)) {
      newSecret = storedSecret;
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
      linkAccounts,
    ];
    let id: number;
    if (current === null) {
      const inserted = db
        .prepare(
          `INSERT INTO dock_platforms (
             name, issuer, client_id, deployment_id, config_json,
             trusted_federation, school_id, dock_kind, enabled
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        )
        .run(...values, schoolId, kind);
      id = Number(inserted.lastInsertRowid);
    } else {
      id = current.id;
      db.prepare(
        `UPDATE dock_platforms
            SET name = ?, issuer = ?, client_id = ?, deployment_id = ?, config_json = ?,
                trusted_federation = ?
          WHERE id = ?`,
      ).run(...values, id);
    }
    if (newSecret !== undefined) {
      db.prepare("UPDATE dock_platforms SET secret_enc = ? WHERE id = ?").run(
        encryptDockSecret(newSecret, requireMasterKey(this.config), id),
        id,
      );
    }
    return toSummary(requireRow(db, id), this.config);
  }
}
