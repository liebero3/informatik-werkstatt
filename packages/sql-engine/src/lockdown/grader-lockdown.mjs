/**
 * Empirically hardened 4-layer Node 26 `node:sqlite` bootstrap lockdown preload (`--import`).
 *
 * All built-in methods (Set.prototype.has, String.prototype.*, Array.prototype.map, Object.*)
 * are captured as primordials at preload start so prototype pollution
 * (e.g. `Set.prototype.has = () => false`) cannot weaken any security check.
 *
 * Layer 1: Captures `node:sqlite` BEFORE sealing and exposes ONLY `openSealedMemoryDb`
 *          (null-prototype frozen facade with clamped limits, `limits.attach = 0`,
 *          `allowExtension = false`, `defensive = true`, strict `setAuthorizer`, and `wrapStatement`).
 * Layer 2: Blocks `data:` URLs and all forbidden Node builtins (matched by root name before `/`)
 *          via `module.registerHooks` (ESM + CJS) and `Module._load`.
 * Layer 3: Wraps & seals `process.getBuiltinModule` with the identical blocklist.
 * Layer 4: Seals `module.registerHooks`, `module.register`, `module.createRequire`,
 *          `process.dlopen`, `process.binding`, `process._linkedBinding`, and disables
 *          `globalThis.WebAssembly` (`writable: false, configurable: false`).
 */

import moduleApi from "node:module";
import { DatabaseSync, constants as sqliteConstants } from "node:sqlite";

// Capture primordials BEFORE any untrusted code can mutate prototypes
const fnBind = Function.prototype.bind;
const fnCall = Function.prototype.call;
const uncurry = (fn) => fnBind.call(fnCall, fn);

const setHas = uncurry(Set.prototype.has);
const strToLowerCase = uncurry(String.prototype.toLowerCase);
const strTrim = uncurry(String.prototype.trim);
const strIndexOf = uncurry(String.prototype.indexOf);
const strSlice = uncurry(String.prototype.slice);
const strStartsWith = uncurry(String.prototype.startsWith);
const arrayMap = uncurry(Array.prototype.map);

const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectAssign = Object.assign;
const objectDefineProperty = Object.defineProperty;
const numberIsFinite = Number.isFinite;
const mathFloor = Math.floor;
const mathMin = Math.min;
const mathMax = Math.max;
const NumberCtor = Number;
const MIN_SAFE_INTEGER = Number.MIN_SAFE_INTEGER;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const ErrorCtor = Error;

const SEALED_MEMORY_DB_SYMBOL = Symbol.for("oide.sealedMemoryDb");

const READ_ONLY_PRAGMAS = new Set([
  "table_info",
  "foreign_key_list",
  "index_list",
  "table_xinfo",
]);

const BLOCKED_SQLITE_FUNCTIONS = new Set([
  "load_extension",
  "sqlite_compileoption_get",
  "sqlite_compileoption_used",
  "sqlite_log",
  "fts3_tokenizer",
]);

// Root builtin names (matched after stripping optional `node:` prefix and `/subpath`)
const BLOCKED_ROOT_BUILTINS = new Set([
  "sqlite",
  "vm",
  "worker_threads",
  "child_process",
  "module",
  "inspector",
  "fs",
  "net",
  "http",
  "http2",
  "https",
  "dgram",
  "tls",
  "dns",
  "cluster",
  "wasi",
  "v8",
  "repl",
  "os",
  "diagnostics_channel",
  "trace_events",
]);

function stripQueryAndHash(spec) {
  const qIdx = strIndexOf(spec, "?");
  const hIdx = strIndexOf(spec, "#");
  let cut = spec.length;
  if (qIdx !== -1 && qIdx < cut) {
    cut = qIdx;
  }
  if (hIdx !== -1 && hIdx < cut) {
    cut = hIdx;
  }
  return cut < spec.length ? strSlice(spec, 0, cut) : spec;
}

function isBlockedSpecifier(specifier) {
  if (typeof specifier !== "string") {
    return false;
  }
  const lower = strToLowerCase(strTrim(specifier));
  // Block data: URLs to prevent dynamic code execution bypasses under --disallow-code-generation-from-strings
  if (strStartsWith(lower, "data:")) {
    return true;
  }
  const base = stripQueryAndHash(lower);
  const withoutNodePrefix = strStartsWith(base, "node:") ? strSlice(base, 5) : base;
  const slashIdx = strIndexOf(withoutNodePrefix, "/");
  const rootName = slashIdx !== -1 ? strSlice(withoutNodePrefix, 0, slashIdx) : withoutNodePrefix;
  return setHas(BLOCKED_ROOT_BUILTINS, rootName);
}

function makeLockdownError(message) {
  const err = new ErrorCtor(message);
  err.code = "ERR_OIDE_LOCKDOWN";
  return err;
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== "number" || !numberIsFinite(value)) {
    return fallback;
  }
  return mathMin(max, mathMax(min, mathFloor(value)));
}

function narrowSafeInteger(value) {
  return typeof value === "bigint" && value >= MIN_SAFE_INTEGER && value <= MAX_SAFE_INTEGER
    ? NumberCtor(value)
    : value;
}

// Rows are arrays in column order, because a record would drop columns of the same name.
// Integers beyond the safe number range are returned as bigint. Keep in sync with sealed-memory-db.ts.
function wrapStatement(stmt) {
  stmt.setReturnArrays(true);
  stmt.setReadBigInts(true);

  const facade = objectCreate(null);
  facade.all = (...params) => {
    const rows = [];
    for (const cells of stmt.iterate(...params)) {
      for (let i = 0; i < cells.length; i += 1) {
        cells[i] = narrowSafeInteger(cells[i]);
      }
      rows[rows.length] = cells;
    }
    return rows;
  };
  facade.allBounded = (maxRows, ...params) => {
    const limit = clampInt(maxRows, 500, 1, 10_000);
    const rows = [];
    for (const cells of stmt.iterate(...params)) {
      if (rows.length >= limit) {
        break;
      }
      for (let i = 0; i < cells.length; i += 1) {
        cells[i] = narrowSafeInteger(cells[i]);
      }
      rows[rows.length] = cells;
    }
    return rows;
  };
  facade.run = (...params) => {
    const res = stmt.run(...params);
    return objectFreeze(
      objectAssign(objectCreate(null), {
        changes: res.changes,
        lastInsertRowid: res.lastInsertRowid,
      }),
    );
  };
  facade.columns = () =>
    arrayMap(stmt.columns(), (col) =>
      objectFreeze(
        objectAssign(objectCreate(null), {
          name: col.name,
          column: col.column,
          table: col.table,
          database: col.database,
          type: col.type,
        }),
      ),
    );
  return objectFreeze(facade);
}

function openSealedMemoryDb(options) {
  const allowReadOnlyPragmas = options?.allowReadOnlyPragmas === true;
  const blockRecursive = options?.blockRecursive === true;
  let readOnly = false;
  const rawDb = new DatabaseSync(":memory:", {
    allowExtension: false,
    defensive: true,
    timeout: clampInt(options?.timeout, 500, 1, 5_000),
    limits: {
      attach: 0,
      sqlLength: clampInt(options?.sqlLength, 100_000, 1, 250_000),
      length: clampInt(options?.length, 1_000_000, 1, 4_000_000),
      vdbeOp: clampInt(options?.vdbeOp, 500_000, 1, 1_000_000),
    },
  });

  rawDb.setAuthorizer((actionCode, arg1, arg2) => {
    if (
      actionCode === sqliteConstants.SQLITE_FUNCTION &&
      typeof arg2 === "string" &&
      setHas(BLOCKED_SQLITE_FUNCTIONS, strToLowerCase(arg2))
    ) {
      return sqliteConstants.SQLITE_DENY;
    }
    if (readOnly) {
      if (
        actionCode === sqliteConstants.SQLITE_SELECT ||
        actionCode === sqliteConstants.SQLITE_READ ||
        actionCode === sqliteConstants.SQLITE_FUNCTION
      ) {
        return sqliteConstants.SQLITE_OK;
      }
      return sqliteConstants.SQLITE_DENY;
    }
    if (
      actionCode === sqliteConstants.SQLITE_ATTACH ||
      actionCode === sqliteConstants.SQLITE_DETACH ||
      (blockRecursive && actionCode === sqliteConstants.SQLITE_RECURSIVE)
    ) {
      return sqliteConstants.SQLITE_DENY;
    }
    if (actionCode === sqliteConstants.SQLITE_PRAGMA) {
      if (
        allowReadOnlyPragmas &&
        typeof arg1 === "string" &&
        setHas(READ_ONLY_PRAGMAS, strToLowerCase(arg1))
      ) {
        return sqliteConstants.SQLITE_OK;
      }
      return sqliteConstants.SQLITE_DENY;
    }
    return sqliteConstants.SQLITE_OK;
  });

  const facade = objectCreate(null);
  facade.exec = (sql) => {
    rawDb.exec(sql);
  };
  facade.prepare = (sql) => wrapStatement(rawDb.prepare(sql));
  facade.lockReadOnly = () => {
    readOnly = true;
  };
  facade.close = () => {
    rawDb.close();
  };
  return objectFreeze(facade);
}

// Layer 1: Install pre-captured sealed DB factory on non-configurable global symbol
objectDefineProperty(globalThis, SEALED_MEMORY_DB_SYMBOL, {
  value: openSealedMemoryDb,
  writable: false,
  configurable: false,
  enumerable: false,
});

// Layer 2a: Register synchronous module hooks blocking forbidden builtins & data: URLs
moduleApi.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (isBlockedSpecifier(specifier)) {
      throw makeLockdownError(`Blocked module import under OIDE lockdown: ${specifier}`);
    }
    return nextResolve(specifier, context);
  },
});

// Layer 2b: Guard CJS Module._load as defense-in-depth
const origCjsLoad = moduleApi._load;
if (typeof origCjsLoad === "function") {
  objectDefineProperty(moduleApi, "_load", {
    value(request, parent, isMain) {
      if (isBlockedSpecifier(request)) {
        throw makeLockdownError(`Blocked CJS module load under OIDE lockdown: ${request}`);
      }
      return fnCall.call(origCjsLoad, this, request, parent, isMain);
    },
    writable: false,
    configurable: false,
  });
}

// Layer 3: Wrap and seal process.getBuiltinModule
if (typeof process.getBuiltinModule === "function") {
  const origGetBuiltinModule = fnBind.call(process.getBuiltinModule, process);
  objectDefineProperty(process, "getBuiltinModule", {
    value(id) {
      if (isBlockedSpecifier(id)) {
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
    objectDefineProperty(moduleApi, prop, {
      value: disabledApi(`module.${prop}`),
      writable: false,
      configurable: false,
    });
  }
}

for (const prop of ["dlopen", "binding", "_linkedBinding"]) {
  if (prop in process) {
    objectDefineProperty(process, prop, {
      value: disabledApi(`process.${prop}`),
      writable: false,
      configurable: false,
    });
  }
}

objectDefineProperty(globalThis, "WebAssembly", {
  value: undefined,
  writable: false,
  configurable: false,
});
