/**
 * Loaded into the Next.js process via NODE_OPTIONS=--require.
 * Hides dotenv files and refuses any non-localhost socket.
 */
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

function isEnvFile(p) {
  const s = typeof p === "string" ? p : Buffer.isBuffer(p) ? p.toString("utf8") : "";
  if (!s) return false;
  const base = path.basename(s);
  return base === ".env" || base.startsWith(".env.");
}

function hideEnv(orig) {
  return function (p, ...rest) {
    if (isEnvFile(p)) return false;
    return orig.call(this, p, ...rest);
  };
}

fs.existsSync = hideEnv(fs.existsSync);

function blockRead(orig) {
  return function (p, ...rest) {
    if (isEnvFile(p)) {
      const err = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    }
    return orig.call(this, p, ...rest);
  };
}

fs.readFileSync = blockRead(fs.readFileSync);
fs.readFile = blockRead(fs.readFile);
const readFilePromise = fs.promises.readFile.bind(fs.promises);
fs.promises.readFile = async function (p, ...rest) {
  if (isEnvFile(p)) {
    const err = new Error("ENOENT");
    err.code = "ENOENT";
    throw err;
  }
  return readFilePromise(p, ...rest);
};

const logFile = process.env.STELLA_E2E_BLOCK_LOG;

function note(target) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, String(target) + "\n");
  } catch {
    /* the verify script still fails closed if the page asserts miss */
  }
}

function isLocal(host) {
  const h = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  return h === "" || h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0";
}

function connectHost(args) {
  const a0 = args[0];
  if (typeof a0 === "string") return null;
  if (typeof a0 === "number") return typeof args[1] === "string" ? args[1] : "localhost";
  if (a0 && typeof a0 === "object") {
    if (a0.path) return null;
    return a0.host || a0.hostname || "localhost";
  }
  return "localhost";
}

// Next dev asks the registry for its own version on boot. Refuse in-process.
const NEXT_VERSION_CHECK = "https://registry.npmjs.org/-/package/next/dist-tags";
const origFetch = globalThis.fetch;
if (origFetch) {
  globalThis.fetch = function (input, init) {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url ? input.url : "";
    if (url === NEXT_VERSION_CHECK) return Promise.reject(new Error("hermetic: next version check"));
    let host = "";
    try {
      host = new URL(url, "http://127.0.0.1").hostname;
    } catch {
      host = "";
    }
    if (host && !isLocal(host)) {
      note(url || host);
      return Promise.reject(new Error(`hermetic: blocked ${url}`));
    }
    return origFetch.call(this, input, init);
  };
}

const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const host = connectHost(args);
  if (host && !isLocal(host)) {
    note(`tcp://${host}`);
    const err = new Error(`hermetic: blocked tcp ${host}`);
    err.code = "ENETUNREACH";
    process.nextTick(() => this.emit("error", err));
    return this;
  }
  return origConnect.apply(this, args);
};
