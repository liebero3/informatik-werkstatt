import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp, type BackendApp, type CreateAppOverrides } from "./app.js";
import { loadConfigFromEnv } from "./config.js";
import { computeOAuth1aSignature } from "./docks/lti11/lti11-dock.js";
import { normalizeIssuer } from "./docks/lti13/lti13-dock.js";
import { runLtiAdmin } from "./lti-admin.js";

const IDE_HOST = "ide.example.org";
const FORM = { host: IDE_HOST, "content-type": "application/x-www-form-urlencoded" };
const CLAIM = "https://purl.imsglobal.org/spec/lti/claim";

const cleanups: Array<() => Promise<unknown> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface CommandResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

interface Bench {
  readonly env: Record<string, string>;
  readonly dir: string;
  readonly start: (
    envChanges?: Record<string, string>,
    overrides?: CreateAppOverrides,
  ) => Promise<BackendApp>;
  readonly run: (
    args: readonly string[],
    io?: { terminal?: boolean; stdin?: string; env?: Record<string, string> },
  ) => Promise<CommandResult>;
}

/** The command and the server share only environment variables and the data directory. */
function makeBench(extraEnv: Record<string, string> = {}): Bench {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-lti-admin-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const env: Record<string, string> = {
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: IDE_HOST,
    OIDE_IDE_ORIGIN: `https://${IDE_HOST}`,
    OIDE_EMBED_HOST: "embed.example.org",
    OIDE_SANDBOX_HOST: "sandbox.example.org",
    OIDE_LMS_ORIGINS: "https://moodle.example.org",
    OIDE_AGENT_TOKEN_MASTER_KEY: "test-master-key",
    OIDE_DOCK_LTI11: "1",
    OIDE_LOG_LEVEL: "silent",
    ...extraEnv,
  };
  return {
    env,
    dir,
    start: async (envChanges = {}, overrides = {}) => {
      const backend = createApp(loadConfigFromEnv({ ...env, ...envChanges }), overrides);
      cleanups.push(() => backend.close());
      await backend.app.ready();
      return backend;
    },
    run: async (args, io = {}) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runLtiAdmin(args, {
        env: { ...env, ...io.env },
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        outIsTerminal: io.terminal ?? false,
        inIsTerminal: io.stdin === undefined,
        readStdin: () => Promise.resolve(io.stdin ?? ""),
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    },
  };
}

/** Reads the address behind a Moodle field label from the command output. */
function moodleValue(output: string, label: string): URL {
  const line = output.split("\n").find((l) => l.includes(`(${label}):`));
  return new URL(line!.slice(line!.indexOf("https://")).trim());
}

interface Redeemed {
  readonly accessToken: string;
  readonly userId: string;
  readonly schoolId: string;
  readonly authMethod: string;
}

async function redeem(backend: BackendApp, location: string): Promise<Redeemed> {
  const code = new URLSearchParams(location.split("#")[1]!).get("code")!;
  const res = await backend.app.inject({
    method: "POST",
    url: "/api/v2/auth/exchange",
    headers: { host: IDE_HOST },
    payload: { exchangeToken: code },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json<{ accessToken: string; principal: Omit<Redeemed, "accessToken"> }>();
  return { ...body.principal, accessToken: body.accessToken };
}

function launchLti11(
  backend: BackendApp,
  consumerKey: string,
  secret: string,
  extra: Record<string, string> = {},
) {
  const params: Record<string, string> = {
    lti_message_type: "basic-lti-launch-request",
    lti_version: "LTI-1p0",
    oauth_consumer_key: consumerKey,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_nonce: crypto.randomUUID(),
    oauth_version: "1.0",
    user_id: "17",
    roles: "Learner",
    context_id: "ctx-1",
    resource_link_id: "rl-1",
    ...extra,
  };
  const url = `https://${IDE_HOST}/dock/lti11/launch`;
  return backend.app.inject({
    method: "POST",
    url: "/dock/lti11/launch",
    headers: FORM,
    payload: new URLSearchParams({
      ...params,
      oauth_signature: computeOAuth1aSignature("POST", url, params, secret),
    }).toString(),
  });
}

describe("lti-admin: a platform entered by the command carries a real launch", () => {
  it("LTI 1.3: login, key lookup at the stored address and signed launch, next to the running server", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "moodle-1", alg: "RS256", use: "sig" };
    const keyRequests: string[] = [];
    const moodle: Server = createServer((req, res) => {
      keyRequests.push(req.url ?? "");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => moodle.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => moodle.close(resolve)));
    const issuer = `http://127.0.0.1:${(moodle.address() as AddressInfo).port}/moodle`;

    // Plain http is only accepted for localhost with dev auth, by the command and the dock alike.
    const bench = makeBench({ OIDE_DEV_AUTH_ENABLED: "1" });
    const backend = await bench.start();
    const added = await bench.run([
      "add", "--version", "1.3", "--name", "Schulmoodle", "--url", `${issuer}/`,
      "--client-id", "AbC123", "--deployment-id", "4",
    ]);
    expect(added.err).toBe("");
    expect(added.code).toBe(0);

    const loginUrl = moodleValue(added.out, "Initiate login URL");
    const launchUrl = moodleValue(added.out, "Redirection URI(s)");
    expect(moodleValue(added.out, "Tool URL").href).toBe(launchUrl.href);
    const jwks = await backend.app.inject({
      url: moodleValue(added.out, "Public keyset").pathname,
      headers: { host: loginUrl.host },
    });
    expect(jwks.json<{ keys: unknown[] }>().keys).toHaveLength(1);

    const login = () =>
      backend.app.inject({
        method: "POST",
        url: loginUrl.pathname,
        headers: FORM,
        payload: new URLSearchParams({
          iss: issuer,
          client_id: "AbC123",
          lti_deployment_id: "4",
          login_hint: "17",
          target_link_uri: launchUrl.href,
        }).toString(),
      });
    const loginRes = await login();
    expect(loginRes.statusCode).toBe(302);
    const authRequest = new URL(loginRes.headers.location as string);
    expect(authRequest.origin + authRequest.pathname).toBe(`${issuer}/mod/lti/auth.php`);
    expect(authRequest.searchParams.get("redirect_uri")).toBe(launchUrl.href);

    const idToken = await new SignJWT({
      nonce: authRequest.searchParams.get("nonce"),
      name: "Test Person",
      [`${CLAIM}/message_type`]: "LtiResourceLinkRequest",
      [`${CLAIM}/version`]: "1.3.0",
      [`${CLAIM}/deployment_id`]: "4",
      [`${CLAIM}/roles`]: ["http://purl.imsglobal.org/vocab/lis/v2/membership#Learner"],
      [`${CLAIM}/context`]: { id: "ctx-1", title: "Informatik" },
      [`${CLAIM}/resource_link`]: { id: "rl-1", title: "Erste Aufgabe" },
    })
      .setProtectedHeader({ alg: "RS256", kid: "moodle-1" })
      .setIssuer(issuer)
      .setSubject("17")
      .setAudience("AbC123")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    const launch = await backend.app.inject({
      method: "POST",
      url: launchUrl.pathname,
      headers: FORM,
      payload: new URLSearchParams({
        id_token: idToken,
        state: authRequest.searchParams.get("state")!,
      }).toString(),
    });
    expect(launch.statusCode).toBe(303);
    expect(keyRequests).toEqual(["/moodle/mod/lti/certs.php"]);
    const principal = await redeem(backend, launch.headers.location as string);
    expect(principal.authMethod).toBe("lti13");
    expect(principal.schoolId).toBe(String(backend.sessionService.ensureDefaultSchool()));

    expect((await bench.run(["list"])).out).not.toContain("noch nie");

    // Switching off and on applies without a restart.
    expect((await bench.run(["disable", "1"])).code).toBe(0);
    expect((await login()).statusCode).toBe(401);
    expect((await bench.run(["enable", "1"])).code).toBe(0);
    expect((await login()).statusCode).toBe(302);
  });

  it("LTI 1.1: shows a generated secret once, stores it encrypted, and replaces it from a file", async () => {
    const bench = makeBench();
    const backend = await bench.start();
    const added = await bench.run(
      ["add", "--version", "1.1", "--name", "Altes Moodle", "--url", "https://moodle.example.org",
        "--consumer-key", "werkstatt", "--generate-secret"],
      { terminal: true },
    );
    expect(added.err).toBe("");
    expect(moodleValue(added.out, "Tool URL").href).toBe(`https://${IDE_HOST}/dock/lti11/launch`);
    const secret = /angezeigt\):\n {2}(\S{32})\n/.exec(added.out)![1]!;

    const launch = await launchLti11(backend, "werkstatt", secret);
    expect(launch.statusCode).toBe(303);
    expect((await redeem(backend, launch.headers.location as string)).authMethod).toBe("lti11");

    const stored = backend.dbManager.read((db) =>
      db.prepare("SELECT secret_enc FROM dock_platforms").get(),
    ) as { secret_enc: string };
    expect(stored.secret_enc).toMatch(/^enc:v1:/);
    expect(stored.secret_enc).not.toContain(secret);
    const listed = await bench.run(["list"]);
    expect(listed.out).toMatch(/Geheimnis:\s+gesetzt$/m);
    expect(listed.out).not.toContain(secret);
    expect(listed.out).not.toContain(stored.secret_enc);

    const replacement = "neues-geheimnis-0123456789";
    const file = path.join(bench.dir, "geheimnis.txt");
    writeFileSync(file, `${replacement}\n`);
    const updated = await bench.run(["update", "1", "--secret-file", file]);
    expect(updated.code).toBe(0);
    expect(updated.out).not.toContain(replacement);
    expect((await launchLti11(backend, "werkstatt", secret)).statusCode).toBe(401);
    expect((await launchLti11(backend, "werkstatt", replacement)).statusCode).toBe(303);
  });

  it("LTI 1.1: a changed master key is reported and repaired by setting the secret again", async () => {
    const bench = makeBench();
    await bench.start();
    const secret = "geheimnis-0123456789";
    await bench.run(
      ["add", "--version", "1.1", "--name", "M", "--url", "https://moodle.example.org",
        "--consumer-key", "werkstatt", "--secret-file", "-"],
      { stdin: secret },
    );
    const env = { OIDE_AGENT_TOKEN_MASTER_KEY: "another-master-key" };
    const backend = await bench.start(env);
    const broken = await launchLti11(backend, "werkstatt", secret);
    expect(broken.statusCode).toBe(500);
    expect(broken.json<{ code: string }>().code).toBe("misconfigured_lti_platform");
    expect((await bench.run(["list"], { env })).out).toContain("nicht mehr lesbar");

    await bench.run(["update", "1", "--secret-file", "-"], { stdin: secret, env });
    expect((await launchLti11(backend, "werkstatt", secret)).statusCode).toBe(303);
  });
});

describe("lti-admin: input checks", () => {
  const LTI13 = [
    "add", "--version", "1.3", "--name", "M", "--url", "https://moodle.example.org",
    "--client-id", "c1", "--deployment-id", "1",
  ];
  const LTI11 = [
    "add", "--version", "1.1", "--name", "M", "--url", "https://moodle.example.org",
    "--consumer-key", "k1",
  ];
  /** Replaces the value behind an option, or removes the option if there is no new value. */
  const change = (args: readonly string[], option: string, value?: string): string[] => {
    const at = args.indexOf(option);
    return [...args.slice(0, at), ...(value === undefined ? [] : [option, value]), ...args.slice(at + 2)];
  };

  it("rejects incomplete or wrong values in German and stores nothing", async () => {
    const bench = makeBench();
    await bench.start();
    const cases: ReadonlyArray<readonly [readonly string[], string]> = [
      [change(LTI13, "--version"), "Es fehlt --version"],
      [change(LTI13, "--name"), "Es fehlt --name"],
      [change(LTI13, "--url"), "Es fehlt --url"],
      [change(LTI13, "--client-id"), "Es fehlt --client-id"],
      [change(LTI13, "--deployment-id"), "Es fehlt --deployment-id"],
      [change(LTI13, "--url", "http://moodle.example.org"), "muss mit https:// beginnen"],
      [change(LTI13, "--url", "moodle.example.org"), "keine vollständige Adresse"],
      [change(LTI13, "--url", "https://moodle.example.org/login/index.php"), "muss die Startadresse sein"],
      [change(LTI13, "--url", "https://a:b@moodle.example.org"), "weder Zugangsdaten"],
      [change(LTI13, "--client-id", "a b"), "Leerzeichen"],
      [change(LTI13, "--name", "a\u001b[2Jb"), "Steuerzeichen"],
      [[...LTI13, "--jwks-url", "http://moodle.example.org/keys"], "--jwks-url) muss mit https://"],
      [[...LTI13, "--auth-url", "ftp://moodle.example.org"], "--auth-url) muss mit https://"],
      [[...LTI13, "--consumer-key", "k"], "--consumer-key gibt es bei LTI 1.3 nicht"],
      [[...LTI13, "--link-accounts", "ja"], "on oder off"],
      [[...LTI13, "--name", "N"], "mehrfach"],
      [[...LTI13, "--deployment"], "--deployment gibt es nicht"],
      [["add", "--name", "--url", "https://moodle.example.org"], "Nach --name fehlt der Wert"],
      [LTI11, "fehlt das Geheimnis"],
      [change(LTI11, "--consumer-key"), "Es fehlt --consumer-key"],
      [[...LTI11, "--client-id", "x"], "--client-id gibt es bei LTI 1.1 nicht"],
      [["update", "7", "--name", "N"], "keine LTI-Plattform mit der Nummer 7"],
      [["enable", "7"], "keine LTI-Plattform mit der Nummer 7"],
      [["disable"], "fehlt die Nummer"],
      [["remove", "1"], "Unbekannter Befehl"],
    ];
    for (const [args, message] of cases) {
      const result = await bench.run(args);
      expect(result.err, args.join(" ")).toContain(message);
      expect(result.code).toBe(1);
    }
    expect((await bench.run(["list"])).out).toBe("Es ist noch keine LTI-Plattform eingetragen.");
  });

  it("never repeats a secret and refuses unsafe ways to pass or show one", async () => {
    const bench = makeBench();
    await bench.start();
    const secret = "streng-geheim-0123456789";
    const cases: ReadonlyArray<readonly [readonly string[], Parameters<Bench["run"]>[1], string]> = [
      [[...LTI11, "--secret", secret], {}, "gehören nicht in die Befehlszeile"],
      [[...LTI11, `--shared-secret=${secret}`], {}, "gehören nicht in die Befehlszeile"],
      [[...LTI11, "--generate-secret", secret], { terminal: true }, "überzählige Angabe"],
      [[...LTI11, `--generate-secret=${secret}`], { terminal: true }, "ohne Wert"],
      [[...LTI11, "--generate-secret"], { terminal: false }, "braucht dafür ein Terminal"],
      [[...LTI11, "--secret-file", "-"], {}, "Umleitung"],
      [[...LTI11, "--secret-file", secret], {}, "lässt sich nicht lesen"],
      [[...LTI11, "--secret-file", "-"], { stdin: "kurz-geheim" }, "Zeichen lang"],
      [[...LTI11, "--secret-file", "-"], { stdin: `${secret}\n${secret}` }, "nur aus einer Zeile"],
      [
        [...LTI11, "--secret-file", "-"],
        { stdin: secret, env: { OIDE_AGENT_TOKEN_MASTER_KEY: "CHANGE_ME_GENERATE_64_HEX_CHARS" } },
        "OIDE_AGENT_TOKEN_MASTER_KEY ist nicht gesetzt",
      ],
    ];
    for (const [args, io, message] of cases) {
      const result = await bench.run(args, io);
      expect(result.err).toContain(message);
      expect(result.code).toBe(1);
      expect(`${result.out}${result.err}`).not.toMatch(/streng-geheim|kurz-geheim/);
    }
    expect((await bench.run(["list"])).out).toBe("Es ist noch keine LTI-Plattform eingetragen.");
  });

  it("keeps each platform unambiguous and changes only the given values", async () => {
    const bench = makeBench();
    await bench.start();
    await bench.run([...LTI13, "--jwks-url", "https://keys.example.org/moodle.json"]);
    const twin = await bench.run(change(LTI13, "--deployment-id", "2"));
    expect(twin.err).toContain("gehört schon zu Plattform 1");
    expect((await bench.run(change(LTI13, "--client-id", "c2"))).code).toBe(0);
    expect((await bench.run(["update", "2", "--client-id", "c1"])).err).toContain("Plattform 1");

    // The consumer key alone selects an LTI 1.1 platform, whatever its address is.
    const stdin = "geheimnis-0123456789";
    expect((await bench.run([...LTI11, "--secret-file", "-"], { stdin })).code).toBe(0);
    const sameKey = change(LTI11, "--url", "https://other.example.org");
    expect((await bench.run([...sameKey, "--secret-file", "-"], { stdin })).err).toContain(
      "gehört schon zu Plattform 3",
    );

    const renamed = await bench.run(["update", "1", "--name", "Neu", "--link-accounts", "on"]);
    expect(renamed.out).toContain("Plattform 1: Neu");
    expect(renamed.out).toContain("https://keys.example.org/moodle.json");
    expect(renamed.out).toContain("ja, über die E-Mail-Adresse");

    // Nobody has launched yet, so there are no accounts to lose.
    const moved = await bench.run(["update", "1", "--url", "https://neu.example.org/moodle"]);
    expect(moved.err).toBe("");
    expect(moved.out).toContain("https://neu.example.org/moodle/mod/lti/auth.php");
    expect(moved.out).toContain("https://keys.example.org/moodle.json");
    expect((await bench.run(["update", "1", "--version", "1.1"])).err).toContain("nicht ändern");
    expect((await bench.run(["update", "1"])).err).toContain("nichts zum Ändern");
  });

  it("points out server settings that would stop the launch", async () => {
    const bench = makeBench({ OIDE_DOCK_LTI11: "0", OIDE_LMS_ORIGINS: "", OIDE_DOCKS: "standalone" });
    await bench.start();
    const lti13 = await bench.run(LTI13);
    expect(lti13.out).toContain("LTI 1.3 ist auf diesem Server ausgeschaltet");
    expect(lti13.out).toContain("bei OIDE_LMS_ORIGINS https://moodle.example.org steht");
    const lti11 = await bench.run([...LTI11, "--secret-file", "-"], { stdin: "geheimnis-0123456789" });
    expect(lti11.out).toContain("OIDE_DOCK_LTI11=1");

    for (const origin of ["https://ide.example.org/", "http://ide.example.org", "https://x.example.org"]) {
      const result = await bench.run(["moodle-values"], { env: { OIDE_IDE_ORIGIN: origin } });
      expect(result.err).toContain("OIDE_IDE_ORIGIN");
      expect(result.code).toBe(1);
    }
  });

  it("does not create a database in a wrong data directory", async () => {
    const bench = makeBench();
    const missing = path.join(bench.dir, "typo");
    const result = await bench.run(["list"], { env: { OIDE_DATA_DIR: missing } });
    expect(result.err).toContain("liegt keine Datenbank");
    expect(() => readFileSync(path.join(missing, "onlineide.db"))).toThrow();
  });
});

describe("lti-admin: details that decide whether a launch works", () => {
  const add13 = (url: string, ...more: string[]): string[] => [
    "add", "--version", "1.3", "--name", "M", "--url", url,
    "--client-id", "c1", "--deployment-id", "1", ...more,
  ];
  const ADD11 = [
    "add", "--version", "1.1", "--name", "M", "--url", "https://moodle.example.org",
    "--consumer-key", "k1", "--secret-file", "-",
  ];
  const SECRET = "geheimnis-0123456789";

  it("finds the platform whatever way the Moodle address is spelled, and checks the token issuer as sent", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
    const bench = makeBench();
    const backend = await bench.start({}, { lti13JwksResolver: () => createLocalJWKSet({ keys: [jwk] }) });
    // Typed in lower case here, configured with capitals in Moodle, and the other way round.
    await bench.run(add13("https://Moodle.Example.org/Schule/"));
    const login = (iss: string) =>
      backend.app.inject({
        method: "POST",
        url: "/dock/lti13/login",
        headers: FORM,
        payload: new URLSearchParams({ iss, client_id: "c1", login_hint: "1" }).toString(),
      });
    const launch = async (iss: string, tokenIssuer: string) => {
      const auth = new URL(String((await login(iss)).headers.location));
      const idToken = await new SignJWT({
        nonce: auth.searchParams.get("nonce"),
        [`${CLAIM}/message_type`]: "LtiResourceLinkRequest",
        [`${CLAIM}/version`]: "1.3.0",
        [`${CLAIM}/deployment_id`]: "1",
        [`${CLAIM}/context`]: { id: "c" },
      })
        .setProtectedHeader({ alg: "RS256", kid: "k" })
        .setIssuer(tokenIssuer)
        .setSubject("17")
        .setAudience("c1")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      return backend.app.inject({
        method: "POST",
        url: "/dock/lti13/launch",
        headers: FORM,
        payload: new URLSearchParams({ id_token: idToken, state: auth.searchParams.get("state")! }).toString(),
      });
    };
    const users = new Set<string>();
    for (const iss of ["https://moodle.example.org/Schule", "https://MOODLE.example.org/Schule"]) {
      const res = await launch(iss, iss);
      expect(res.statusCode, iss).toBe(303);
      users.add((await redeem(backend, String(res.headers.location))).userId);
    }
    expect(users.size).toBe(1);
    expect((await launch("https://moodle.example.org/Schule", "https://evil.example.org")).statusCode).toBe(401);
    expect((await login("https://moodle.example.org/schule")).statusCode).toBe(401);
    expect((await login("https://other.example.org/Schule")).statusCode).toBe(401);
  });

  it("recognises addresses copied from the browser and suggests the start address", async () => {
    const bench = makeBench();
    await bench.start();
    for (const page of ["/my/", "/my/courses.php", "/course/view.php?id=3", "/login", "/admin/search.php", "/?redirect=0"]) {
      const result = await bench.run(add13(`https://moodle.example.org/schule${page}`));
      expect(result.code, page).toBe(1);
      expect(result.err, page).toMatch(/Gemeint ist vermutlich https:\/\/moodle\.example\.org\/schule$/);
    }
    expect((await bench.run(add13("https://moodle.example.org/mycampus"))).code).toBe(0);
  });

  it("keeps own endpoint addresses when the Moodle address changes", async () => {
    const bench = makeBench();
    await bench.start();
    await bench.run(add13("https://alt.example.org", "--auth-url", "https://login.example.org/auth"));
    const moved = await bench.run(["update", "1", "--url", "https://neu.example.org"]);
    expect(moved.out).toContain("https://login.example.org/auth");
    expect(moved.out).toContain("https://neu.example.org/mod/lti/certs.php");
  });

  it("checks wildcard entries in OIDE_LMS_ORIGINS against the Moodle address", async () => {
    const bench = makeBench();
    await bench.start();
    await bench.run(add13("https://moodle.example.org"));
    const hintFor = async (origins: string): Promise<boolean> =>
      (
        await bench.run(["update", "1", "--name", "M"], { env: { OIDE_LMS_ORIGINS: origins } })
      ).out.includes("OIDE_LMS_ORIGINS");
    for (const origins of ["https://*.example.org", "*", "https:", "moodle.example.org", "https://a.example https://moodle.example.org/"]) {
      expect(await hintFor(origins), origins).toBe(false);
    }
    for (const origins of ["https://*.other.org", "https://*.moodle.example.org", "https://*.le.org", "https://moodle.example.org:8443"]) {
      expect(await hintFor(origins), origins).toBe(true);
    }
  });

  it("names the command that really applies a changed .env", async () => {
    const bench = makeBench({ OIDE_DOCK_LTI11: "0", OIDE_LMS_ORIGINS: "" });
    await bench.start();
    const added = await bench.run(ADD11, { stdin: SECRET });
    expect(added.out.match(/docker compose up -d/g)).toHaveLength(2);
    const noKey = await bench.run(["update", "1", "--secret-file", "-"], {
      stdin: SECRET,
      env: { OIDE_AGENT_TOKEN_MASTER_KEY: "CHANGE_ME" },
    });
    expect(noKey.err).toContain("docker compose up -d");
  });

  it("encrypts a plain-text secret from before on the next update and shows it until then", async () => {
    const bench = makeBench();
    const backend = await bench.start();
    await bench.run(ADD11, { stdin: SECRET });
    backend.dbManager.writeTx((db) => db.prepare("UPDATE dock_platforms SET secret_enc = ?").run(SECRET));
    const before = await bench.run(["list"]);
    expect(before.out).toContain("noch unverschlüsselt");
    expect(before.out).not.toContain(SECRET);
    expect((await bench.run(["update", "1", "--name", "Neu"])).out).toMatch(/Geheimnis:\s+gesetzt$/m);
    const { secret_enc: stored } = backend.dbManager.read((db) =>
      db.prepare("SELECT secret_enc FROM dock_platforms").get(),
    ) as { secret_enc: string };
    expect(stored).not.toContain(SECRET);
    expect((await launchLti11(backend, "k1", SECRET)).statusCode).toBe(303);
  });

  it("binds a stored secret to its platform but survives a change of every editable field", async () => {
    const bench = makeBench();
    const backend = await bench.start();
    await bench.run(ADD11, { stdin: SECRET });
    await bench.run(["update", "1", "--url", "https://neu.example.org", "--consumer-key", "k2", "--name", "N"]);
    expect((await launchLti11(backend, "k2", SECRET)).statusCode).toBe(303);

    await bench.run([...ADD11.slice(0, -2), "--secret-file", "-"], { stdin: "anderes-geheimnis-0123" });
    backend.dbManager.writeTx((db) =>
      db
        .prepare("UPDATE dock_platforms SET secret_enc = (SELECT secret_enc FROM dock_platforms WHERE id = 1) WHERE id = 2")
        .run(),
    );
    expect((await launchLti11(backend, "k1", SECRET)).statusCode).toBe(500);
  });

  it("warns about linking, and unlinks without losing the school account or its work", async () => {
    const bench = makeBench();
    const backend = await bench.start();
    const added = await bench.run([...ADD11, "--link-accounts", "on"], { stdin: SECRET });
    expect(added.out).toContain("niemand die eigene E-Mail-Adresse ändern kann");
    expect((await bench.run(["update", "1", "--name", "N"])).out).not.toContain("E-Mail-Adresse ändern");

    const teacherId = backend.sessionService.ensureDemoUser({ username: "teacher", schoolRole: "teacher" });
    backend.dbManager.writeTx((db) =>
      db
        .prepare(
          `INSERT INTO external_identities (user_id, provider, issuer, external_subject, email, trusted_for_link)
           VALUES (?, 'oidc', 'https://sso.example.org', 't', 'teacher@example.org', 1)`,
        )
        .run(teacherId),
    );
    const linked = await launchLti11(backend, "k1", SECRET, { lis_person_contact_email_primary: "teacher@example.org" });
    const session = await redeem(backend, String(linked.headers.location));
    expect(session.userId).toBe(String(teacherId));
    // A user without a school account is not linked and must stay untouched.
    const own = await redeem(backend, String((await launchLti11(backend, "k1", SECRET, { user_id: "99" })).headers.location));

    expect((await bench.run(["unlink", "1"])).err).toContain("--link-accounts off");
    const off = await bench.run(["update", "1", "--link-accounts", "off"]);
    expect(off.out).toContain("1 bestehende Verknüpfung bleibt");
    expect(off.out).toContain("unlink 1");
    const again = await redeem(backend, String((await launchLti11(backend, "k1", SECRET)).headers.location));
    expect(again.userId).toBe(String(teacherId));

    const unlinked = await bench.run(["unlink", "1"]);
    expect(unlinked.err).toBe("");
    expect(unlinked.out).toContain("1 Verknüpfung gelöst");
    const me = await backend.app.inject({
      url: "/api/v2/auth/me",
      headers: { host: IDE_HOST, authorization: `Bearer ${session.accessToken}` },
    });
    expect(me.statusCode).toBe(401);
    const fresh = await redeem(backend, String((await launchLti11(backend, "k1", SECRET)).headers.location));
    expect([String(teacherId), own.userId]).not.toContain(fresh.userId);
    const teacher = backend.dbManager.read((db) =>
      db
        .prepare(
          `SELECT u.school_role, (SELECT COUNT(*) FROM course_memberships m WHERE m.user_id = u.id) AS courses
             FROM users u WHERE u.id = ?`,
        )
        .get(teacherId),
    );
    expect(teacher).toEqual({ school_role: "teacher", courses: 1 });
    expect((await redeem(backend, String((await launchLti11(backend, "k1", SECRET, { user_id: "99" })).headers.location))).userId).toBe(own.userId);
    expect((await bench.run(["unlink", "1"])).out).toContain("keine Verknüpfungen");
  });

  it("asks before a new Moodle address separates people from their accounts", async () => {
    const bench = makeBench();
    const backend = await bench.start();
    await bench.run(ADD11, { stdin: SECRET });
    const before = await redeem(backend, String((await launchLti11(backend, "k1", SECRET)).headers.location));
    const move = ["update", "1", "--url", "https://neu.example.org"];
    const asked = await bench.run(move);
    expect(asked.code).toBe(1);
    expect(asked.err).toContain("1 Konto");
    expect(asked.err).toContain("--confirm-new-accounts");
    expect((await bench.run(["list"])).out).toContain("https://moodle.example.org");
    expect((await bench.run(["update", "1", "--name", "N", "--confirm-new-accounts"])).err).toContain(
      "nur bei update mit --url",
    );

    expect((await bench.run([...move, "--confirm-new-accounts"])).code).toBe(0);
    const after = await redeem(backend, String((await launchLti11(backend, "k1", SECRET)).headers.location));
    expect(after.userId).not.toBe(before.userId);
  });

  it("keeps the stored spelling when the same Moodle address is entered again", async () => {
    const bench = makeBench();
    const backend = await bench.start();
    await bench.run(ADD11, { stdin: SECRET });
    backend.dbManager.writeTx((db) =>
      db.prepare("UPDATE dock_platforms SET issuer = 'https://Moodle.example.org/'").run(),
    );
    const before = await redeem(backend, String((await launchLti11(backend, "k1", SECRET)).headers.location));
    const updated = await bench.run(["update", "1", "--url", "https://moodle.example.org"]);
    expect(updated.err).toBe("");
    expect(updated.out).toContain("https://Moodle.example.org/");
    const after = await redeem(backend, String((await launchLti11(backend, "k1", SECRET)).headers.location));
    expect(after.userId).toBe(before.userId);
  });

  it("derives and moves LTI 1.3 endpoints whatever way the stored address is spelled", async () => {
    const bench = makeBench();
    const backend = await bench.start();
    await bench.run(add13("https://moodle.example.org"));
    const store = (issuer: string, config: object) =>
      backend.dbManager.writeTx((db) =>
        db
          .prepare("UPDATE dock_platforms SET issuer = ?, config_json = ?")
          .run(issuer, JSON.stringify(config)),
      );
    const endpoints = () => {
      const row = backend.dbManager.read((db) =>
        db.prepare("SELECT config_json FROM dock_platforms").get(),
      ) as { config_json: string };
      return JSON.parse(row.config_json) as unknown;
    };
    const endpointsOf = (base: string) => ({
      authEndpoint: `${base}/mod/lti/auth.php`,
      jwksUri: `${base}/mod/lti/certs.php`,
      tokenEndpoint: `${base}/mod/lti/token.php`,
    });

    // Missing endpoints are filled in without a doubled slash.
    store("https://Moodle.example.org/", {});
    await bench.run(["update", "1", "--url", "https://moodle.example.org"]);
    expect(endpoints()).toEqual(endpointsOf("https://moodle.example.org"));

    for (const spelling of ["https://moodle.example.org", "https://Moodle.example.org", "https://moodle.example.org:443"]) {
      store("https://Moodle.example.org/", endpointsOf(spelling));
      expect((await bench.run(["update", "1", "--url", "https://neu.example.org"])).code).toBe(0);
      expect(endpoints(), spelling).toEqual(endpointsOf("https://neu.example.org"));
    }

    // Explicit --token-url override stays preserved across --url updates.
    expect(
      (await bench.run(["update", "1", "--token-url", "https://auth.example.org/oauth/token"]))
        .code,
    ).toBe(0);
    expect((await bench.run(["update", "1", "--url", "https://moodle2.example.org"])).code).toBe(0);
    expect(endpoints()).toEqual({
      authEndpoint: "https://moodle2.example.org/mod/lti/auth.php",
      jwksUri: "https://moodle2.example.org/mod/lti/certs.php",
      tokenEndpoint: "https://auth.example.org/oauth/token",
    });
  });

  it("finishes an update when the stored address of an old entry is not a complete URL", async () => {
    const bench = makeBench();
    const backend = await bench.start();
    await bench.run(ADD11, { stdin: SECRET });
    // The second one parses as a URL whose scheme is the host name.
    for (const issuer of ["moodle", "moodle.example.org:443"]) {
      backend.dbManager.writeTx((db) => db.prepare("UPDATE dock_platforms SET issuer = ?").run(issuer));
      const updated = await bench.run(["update", "1", "--name", "Neu"]);
      expect(updated.err, issuer).toBe("");
      expect(updated.code, issuer).toBe(0);
      expect(updated.out, issuer).toContain("Plattform 1: Neu");
      expect(updated.out, issuer).toContain("update 1 --url");
    }
  });

  it("keeps old entries apart whose stored addresses are not web addresses", async () => {
    const bench = makeBench();
    const backend = await bench.start();
    await bench.run(ADD11, { stdin: SECRET });
    const second = ADD11.map((arg) => (arg === "k1" ? "k2" : arg === "M" ? "Zweites" : arg));
    await bench.run([...second, "--link-accounts", "on"], { stdin: SECRET });
    // Both parse as URLs without a host, whose origin is "null".
    for (const [id, issuer] of [["1", "moodle-a.example.org:443"], ["2", "moodle-b.example.org:443"]] as const) {
      backend.dbManager.writeTx((db) =>
        db.prepare("UPDATE dock_platforms SET issuer = ? WHERE id = ?").run(issuer, id),
      );
      expect(normalizeIssuer(issuer)).toBe(issuer);
    }

    const unlinked = await bench.run(["unlink", "1"]);
    expect(unlinked.err).toBe("");
    expect(unlinked.code).toBe(0);
  });

  it("does not unlink while another platform for the same Moodle still links accounts", async () => {
    const bench = makeBench();
    await bench.start();
    await bench.run(ADD11, { stdin: SECRET });
    const second = ADD11.map((arg) => (arg === "k1" ? "k2" : arg === "M" ? "Zweites" : arg));
    await bench.run([...second, "--link-accounts", "on"], { stdin: SECRET });
    // Other LTI version, other address: neither can restore these links.
    await bench.run(add13("https://moodle.example.org", "--link-accounts", "on"));
    const elsewhere = ADD11.map((arg) => (arg === "k1" ? "k4" : arg.replace("moodle.", "other.")));
    await bench.run([...elsewhere, "--link-accounts", "on"], { stdin: SECRET });

    const refused = await bench.run(["unlink", "1"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("Plattform 2 („Zweites“)");
    expect(refused.err).not.toMatch(/Plattform [134]/);
    await bench.run(["update", "2", "--link-accounts", "off"]);
    expect((await bench.run(["unlink", "1"])).code).toBe(0);
  });

  it("names active agent keys of unlinked accounts and leaves them alone", async () => {
    const bench = makeBench();
    const backend = await bench.start();
    await bench.run(ADD11, { stdin: SECRET });
    const schoolId = backend.sessionService.ensureDefaultSchool();
    const makeUser = (username: string) =>
      backend.sessionService.ensureDemoUser({ username, schoolRole: "teacher" });
    const [linked, other] = [makeUser("linked"), makeUser("other")];
    backend.dbManager.writeTx((db) => {
      const add = db.prepare(
        "INSERT INTO external_identities (user_id, provider, issuer, external_subject) VALUES (?, ?, ?, ?)",
      );
      add.run(linked, "oidc", "https://sso.example.org", "t");
      add.run(linked, "lti11", "https://moodle.example.org", "17");
    });
    const key = (ownerUserId: number, nowMs?: number) =>
      backend.agentAuthService.createAgentKey({
        ownerUserId, schoolId, name: "Skript", profile: "gitops-ci", scopes: ["submissions:read"],
        expiresInDays: 1, ...(nowMs !== undefined ? { nowMs } : {}),
      });
    const active = key(linked);
    const revoked = key(linked);
    backend.agentAuthService.revokeAgentKey(revoked.publicId, {
      ownerUserId: linked, schoolId, schoolRole: "teacher",
    });
    const expired = key(linked, Date.now() - 5 * 24 * 60 * 60 * 1000);
    const foreign = key(other);

    const result = await bench.run(["unlink", "1"]);
    expect(result.out).toContain("1 aktiver Agent-Schlüssel");
    expect(result.out).toContain(active.publicId);
    for (const { publicId } of [revoked, expired, foreign]) {
      expect(result.out).not.toContain(publicId);
    }
    expect(result.out).not.toContain(active.token);
    expect(backend.agentAuthService.authenticateAgentBearer(active.token)).not.toBeNull();
  });

  it("runs when started through a symlink or without the file extension", () => {
    const entry = path.join(import.meta.dirname, "../dist/lti-admin.js");
    const dir = mkdtempSync(path.join(os.tmpdir(), "oide-lti-link-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const link = path.join(dir, "lti-admin");
    symlinkSync(entry, link);
    for (const started of [entry, link, entry.replace(/\.js$/, "")]) {
      const result = spawnSync(process.execPath, [started, "nonsense"], { encoding: "utf8" });
      expect(result.stderr, started).toContain("Unbekannter Befehl");
      expect(result.status, started).toBe(1);
    }
  });
});

describe("docs/moodle-lti.md", () => {
  it("names the real addresses, commands and options", async () => {
    const guide = readFileSync(path.join(import.meta.dirname, "../../../docs/moodle-lti.md"), "utf8");
    const bench = makeBench();
    const values = (await bench.run(["moodle-values"])).out.match(/https:\/\/\S+/g)!;
    expect(new Set(values).size).toBe(4);
    for (const value of values) {
      expect(guide).toContain(value);
    }
    const help = (await bench.run(["--help"])).out;
    for (const option of new Set(guide.match(/(?<=\s|`)--[a-z][a-z-]+/g))) {
      // `--env-file` belongs to node itself.
      if (option !== "--env-file" && option !== "--help") {
        expect(help, option).toContain(option);
      }
    }
    expect(guide).toContain("node apps/backend/dist/lti-admin.js");
  });
});
