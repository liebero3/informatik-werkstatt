/**
 * Empirically hardened 4-layer Node 26 `node:sqlite` bootstrap lockdown preload (`--import`).
 *
 * Layer 1: Captures `node:sqlite` BEFORE sealing and exposes ONLY `openSealedMemoryDb`
 *          (null-prototype frozen facade with `limits.attach = 0`, `allowExtension = false`,
 *          `defensive = true`, strict `setAuthorizer`, and `wrapStatement`).
 * Layer 2: Blocks all forbidden Node builtins via `module.registerHooks` (ESM + CJS) and
 *          `Module._load` with case-insensitive `?query`/`#hash` normalization.
 * Layer 3: Wraps & seals `process.getBuiltinModule` with the identical blocklist.
 * Layer 4: Seals `module.registerHooks`, `module.register`, `module.createRequire`,
 *          `process.dlopen`, `process.binding`, `process._linkedBinding`, and disables
 *          `globalThis.WebAssembly` (`writable: false, configurable: false`).
 */

import moduleApi from "node:module";
import { DatabaseSync, constants as sqliteConstants } from "node:sqlite";

const SEALED_MEMORY_DB_SYMBOL = Symbol.for("oide.sealedMemoryDb");

const READ_ONLY_PRAGMAS = new Set([
  "table_info",
  "foreign_key_list",
  "index_list",
  "table_xinfo",
]);

const BLOCKED_BUILTINS = new Set([
  "node:sqlite",
  "sqlite",
  "node:vm",
  "vm",
  "node:worker_threads",
  "worker_threads",
  "node:child_process",
  "child_process",
  "node:module",
  "module",
  "node:inspector",
  "inspector",
  "node:inspector/promises",
  "inspector/promises",
  "node:fs",
  "fs",
  "node:fs/promises",
  "fs/promises",
  "node:net",
  "net",
  "node:http",
  "http",
  "node:https",
  "https",
  "node:dgram",
  "dgram",
  "node:tls",
  "tls",
  "node:dns",
  "dns",
]);

function normalizeSpecifier(specifier) {
  if (typeof specifier !== "string") {
    return "";
  }
  return specifier.split(/[?#]/)[0].trim().toLowerCase();
}

function makeLockdownError(message) {
  const err = new Error(message);
  err.code = "ERR_OIDE_LOCKDOWN";
  return err;
}

function wrapStatement(stmt) {
  const facade = Object.create(null);
  facade.all = (...params) => stmt.all(...params);
  facade.get = (...params) => stmt.get(...params);
  facade.run = (...params) => {
    const res = stmt.run(...params);
    return Object.freeze(
      Object.assign(Object.create(null), {
        changes: res.changes,
        lastInsertRowid: res.lastInsertRowid,
      }),
    );
  };
  facade.columns = () =>
    stmt.columns().map((col) =>
      Object.freeze(
        Object.assign(Object.create(null), {
          name: col.name,
          column: col.column,
          table: col.table,
          database: col.database,
          type: col.type,
        }),
      ),
    );
  return Object.freeze(facade);
}

function openSealedMemoryDb(options) {
  const allowReadOnlyPragmas = options?.allowReadOnlyPragmas === true;
  const rawDb = new DatabaseSync(":memory:", {
    allowExtension: false,
    defensive: true,
    timeout: options?.timeout ?? 500,
    limits: {
      attach: 0,
      sqlLength: options?.sqlLength ?? 100_000,
      length: options?.length ?? 1_000_000,
      vdbeOp: options?.vdbeOp ?? 500_000,
    },
  });

  rawDb.setAuthorizer((actionCode, arg1, arg2) => {
    if (
      actionCode === sqliteConstants.SQLITE_ATTACH ||
      actionCode === sqliteConstants.SQLITE_DETACH
    ) {
      return sqliteConstants.SQLITE_DENY;
    }
    if (actionCode === sqliteConstants.SQLITE_PRAGMA) {
      if (
        allowReadOnlyPragmas &&
        typeof arg1 === "string" &&
        READ_ONLY_PRAGMAS.has(arg1.toLowerCase())
      ) {
        return sqliteConstants.SQLITE_OK;
      }
      return sqliteConstants.SQLITE_DENY;
    }
    if (
      actionCode === sqliteConstants.SQLITE_FUNCTION &&
      typeof arg2 === "string" &&
      arg2.toLowerCase() === "load_extension"
    ) {
      return sqliteConstants.SQLITE_DENY;
    }
    return sqliteConstants.SQLITE_OK;
  });

  const facade = Object.create(null);
  facade.exec = (sql) => {
    rawDb.exec(sql);
  };
  facade.prepare = (sql) => wrapStatement(rawDb.prepare(sql));
  facade.close = () => {
    rawDb.close();
  };
  return Object.freeze(facade);
}

// Layer 1: Install pre-captured sealed DB factory on non-configurable global symbol
Object.defineProperty(globalThis, SEALED_MEMORY_DB_SYMBOL, {
  value: openSealedMemoryDb,
  writable: false,
  configurable: false,
  enumerable: false,
});

// Layer 2a: Register synchronous module hooks blocking forbidden builtins
moduleApi.registerHooks({
  resolve(specifier, context, nextResolve) {
    const normalized = normalizeSpecifier(specifier);
    if (BLOCKED_BUILTINS.has(normalized)) {
      throw makeLockdownError(`Blocked module import under OIDE lockdown: ${specifier}`);
    }
    return nextResolve(specifier, context);
  },
});

// Layer 2b: Guard CJS Module._load as defense-in-depth
const origCjsLoad = moduleApi._load;
if (typeof origCjsLoad === "function") {
  Object.defineProperty(moduleApi, "_load", {
    value(request, parent, isMain) {
      const normalized = normalizeSpecifier(request);
      if (BLOCKED_BUILTINS.has(normalized)) {
        throw makeLockdownError(`Blocked CJS module load under OIDE lockdown: ${request}`);
      }
      return origCjsLoad.call(this, request, parent, isMain);
    },
    writable: false,
    configurable: false,
  });
}

// Layer 3: Wrap and seal process.getBuiltinModule
if (typeof process.getBuiltinModule === "function") {
  const origGetBuiltinModule = process.getBuiltinModule.bind(process);
  Object.defineProperty(process, "getBuiltinModule", {
    value(id) {
      const normalized = normalizeSpecifier(id);
      if (BLOCKED_BUILTINS.has(normalized)) {
        throw makeLockdownError(`Blocked process.getBuiltinModule under OIDE lockdown: ${id}`);
      }
      return origGetBuiltinModule(id);
    },
    writable: false,
    configurable: false,
  });
}

// Layer 4: Seal module hook registration, CJS require creation, native bindings, and WebAssembly
function disabledApi(name) {
  return function blockedByOideLockdown() {
    throw makeLockdownError(`${name} is disabled under OIDE lockdown`);
  };
}

for (const prop of ["registerHooks", "register", "createRequire"]) {
  if (prop in moduleApi) {
    Object.defineProperty(moduleApi, prop, {
      value: disabledApi(`module.${prop}`),
      writable: false,
      configurable: false,
    });
  }
}

for (const prop of ["dlopen", "binding", "_linkedBinding"]) {
  if (prop in process) {
    Object.defineProperty(process, prop, {
      value: disabledApi(`process.${prop}`),
      writable: false,
      configurable: false,
    });
  }
}

Object.defineProperty(globalThis, "WebAssembly", {
  value: undefined,
  writable: false,
  configurable: false,
});
