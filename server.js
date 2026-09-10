"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { Readable } = require("node:stream");
const { ProxyAgent } = require("undici");

const ROOT = __dirname;
const CONFIG_PATH = process.env.CONFIG_PATH || path.join(ROOT, "config.json");
const PUBLIC_DIR = path.join(ROOT, "public");
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_ADMIN_PORT = 7090;
const MAX_LOGS = 500;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);

const state = {
  config: loadConfig(),
  channelServers: new Map(),
  channelStatus: new Map(),
  requestLogs: [],
  proxyAgents: new Map()
};

const adminServer = http.createServer(handleAdminRequest);
adminServer.listen(
  state.config.admin.port,
  state.config.admin.host,
  () => {
    reconcileChannelServers();
    console.log(`Proxy-Switch WebUI: http://${state.config.admin.host}:${state.config.admin.port}`);
  }
);

adminServer.on("error", (error) => {
  console.error(`Admin server failed: ${error.message}`);
  process.exitCode = 1;
});

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function loadConfig() {
  const fallback = {
    admin: { host: DEFAULT_HOST, port: DEFAULT_ADMIN_PORT },
    proxy: { enabled: false, url: "" },
    providers: [],
    channels: [],
    channelProviderConfigs: []
  };

  if (!fs.existsSync(CONFIG_PATH)) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return normalizeConfig(parsed);
  } catch (error) {
    console.error(`Failed to read config at ${CONFIG_PATH}: ${error.message}`);
    return fallback;
  }
}

function normalizeConfig(config) {
  return {
    admin: {
      host: config.admin?.host || DEFAULT_HOST,
      port: normalizePort(config.admin?.port, DEFAULT_ADMIN_PORT)
    },
    proxy: normalizeProxy(config.proxy),
    providers: Array.isArray(config.providers) ? config.providers.map(normalizeProvider) : [],
    channels: Array.isArray(config.channels) ? config.channels.map(normalizeChannel) : [],
    channelProviderConfigs: Array.isArray(config.channelProviderConfigs)
      ? config.channelProviderConfigs.map(normalizeChannelProviderConfig)
      : []
  };
}

function normalizeProxy(proxy) {
  return {
    enabled: proxy?.enabled === true,
    url: String(proxy?.url || "").trim()
  };
}

function normalizeProvider(provider) {
  return {
    id: String(provider.id || newId()),
    name: String(provider.name || "Provider"),
    baseUrl: String(provider.baseUrl || "").trim(),
    apiKey: String(provider.apiKey || ""),
    enabled: provider.enabled !== false,
    useProxy: provider.useProxy === true
  };
}

function normalizeChannel(channel) {
  return {
    id: String(channel.id || newId()),
    name: String(channel.name || "Channel"),
    listenHost: String(channel.listenHost || DEFAULT_HOST),
    listenPort: normalizePort(channel.listenPort, 7001),
    activeProviderId: channel.activeProviderId ? String(channel.activeProviderId) : "",
    enabled: channel.enabled !== false
  };
}

function normalizeChannelProviderConfig(config) {
  return {
    channelId: String(config.channelId || ""),
    providerId: String(config.providerId || ""),
    modelMap: isPlainObject(config.modelMap) ? normalizeModelMap(config.modelMap) : {}
  };
}

function normalizeModelMap(modelMap) {
  const normalized = {};
  for (const [from, to] of Object.entries(modelMap)) {
    const source = String(from).trim();
    const target = String(to).trim();
    if (source && target) {
      normalized[source] = target;
    }
  }
  return normalized;
}

function saveConfig() {
  const payload = `${JSON.stringify(state.config, null, 2)}\n`;
  const tmpPath = `${CONFIG_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, payload, "utf8");
  fs.renameSync(tmpPath, CONFIG_PATH);
}

function reconcileChannelServers() {
  const desired = new Map();
  for (const channel of state.config.channels) {
    if (!channel.enabled) {
      continue;
    }
    desired.set(channel.id, channel);
  }

  for (const [channelId, runtime] of state.channelServers) {
    const next = desired.get(channelId);
    if (!next || next.listenHost !== runtime.host || next.listenPort !== runtime.port) {
      runtime.server.close();
      state.channelServers.delete(channelId);
      state.channelStatus.delete(channelId);
    }
  }

  for (const channel of desired.values()) {
    if (state.channelServers.has(channel.id)) {
      continue;
    }

    const server = http.createServer((req, res) => {
      handleGatewayRequest(channel.id, req, res);
    });

    const runtime = {
      server,
      host: channel.listenHost,
      port: channel.listenPort
    };

    state.channelServers.set(channel.id, runtime);
    state.channelStatus.set(channel.id, {
      listening: false,
      error: "",
      url: `http://${channel.listenHost}:${channel.listenPort}`
    });

    server.on("listening", () => {
      state.channelStatus.set(channel.id, {
        listening: true,
        error: "",
        url: `http://${channel.listenHost}:${channel.listenPort}`
      });
      console.log(`Channel "${channel.name}" listening: http://${channel.listenHost}:${channel.listenPort}`);
    });

    server.on("error", (error) => {
      state.channelStatus.set(channel.id, {
        listening: false,
        error: error.message,
        url: `http://${channel.listenHost}:${channel.listenPort}`
      });
      console.error(`Channel "${channel.name}" failed: ${error.message}`);
    });

    server.listen(channel.listenPort, channel.listenHost);
  }
}

async function handleGatewayRequest(channelId, req, res) {
  const startedAt = Date.now();
  const channel = state.config.channels.find((item) => item.id === channelId);
  const provider = channel
    ? state.config.providers.find((item) => item.id === channel.activeProviderId)
    : undefined;

  const log = {
    id: newId(),
    at: new Date().toISOString(),
    channelId,
    channelName: channel?.name || "",
    providerId: provider?.id || "",
    providerName: provider?.name || "",
    method: req.method,
    path: safeRequestPath(req.url),
    statusCode: 0,
    durationMs: 0,
    error: ""
  };

  try {
    if (!channel || !channel.enabled) {
      return sendProxyError(res, 404, "channel_not_found", "Channel is not available.", log, startedAt);
    }

    if (!provider || !provider.enabled || !provider.baseUrl) {
      return sendProxyError(res, 503, "provider_not_available", "No enabled provider is selected for this channel.", log, startedAt);
    }

    const targetUrl = buildTargetUrl(provider.baseUrl, req.url);
    const incomingBody = await readRequestBody(req);
    const transformed = transformRequestBody(req, incomingBody, channel.id, provider.id);
    const headers = buildUpstreamHeaders(req.headers, provider.apiKey, transformed.body);

    const fetchOptions = {
      method: req.method,
      headers,
      redirect: "manual"
    };

    if (!["GET", "HEAD"].includes(req.method || "GET")) {
      fetchOptions.body = transformed.body;
      fetchOptions.duplex = "half";
    }

    const upstream = await fetch(targetUrl, buildUpstreamRequestOptions(provider, fetchOptions));
    log.statusCode = upstream.status;
    writeUpstreamHeaders(res, upstream);
    res.writeHead(upstream.status);

    if (!upstream.body) {
      res.end();
    } else {
      await new Promise((resolve, reject) => {
        Readable.fromWeb(upstream.body).on("error", reject).pipe(res).on("finish", resolve).on("error", reject);
      });
    }
  } catch (error) {
    if (!res.headersSent) {
      sendProxyError(res, 502, "upstream_error", error.message, log, startedAt);
      return;
    }
    res.destroy(error);
    log.error = error.message;
  } finally {
    log.durationMs = Date.now() - startedAt;
    addRequestLog(log);
  }
}

function buildTargetUrl(baseUrl, requestUrl) {
  const base = new URL(ensureTrailingSlash(baseUrl));
  const incoming = new URL(requestUrl || "/", "http://local");
  let incomingPath = incoming.pathname || "/";
  const basePath = stripTrailingSlash(base.pathname);

  if (basePath && (incomingPath === basePath || incomingPath.startsWith(`${basePath}/`))) {
    incomingPath = incomingPath.slice(basePath.length) || "/";
  }

  const combinedPath = `${stripTrailingSlash(base.pathname)}/${stripLeadingSlash(incomingPath)}`;
  base.pathname = normalizePath(combinedPath);
  base.search = incoming.search;
  return base.toString();
}

function buildUpstreamRequestOptions(provider, options) {
  if (!state.config.proxy?.enabled || !state.config.proxy?.url || !provider?.useProxy) {
    return options;
  }

  return {
    ...options,
    dispatcher: getProxyAgent(state.config.proxy.url)
  };
}

function getProxyAgent(proxyUrl) {
  if (!state.proxyAgents.has(proxyUrl)) {
    state.proxyAgents.set(proxyUrl, new ProxyAgent(proxyUrl));
  }
  return state.proxyAgents.get(proxyUrl);
}

function transformRequestBody(req, body, channelId, providerId) {
  if (!body || body.length === 0) {
    return { body };
  }

  const contentType = String(req.headers["content-type"] || "");
  if (!contentType.toLowerCase().includes("application/json")) {
    return { body };
  }

  const mapping = getModelMap(channelId, providerId);
  if (Object.keys(mapping).length === 0) {
    return { body };
  }

  try {
    const parsed = JSON.parse(body.toString("utf8"));
    if (isPlainObject(parsed) && typeof parsed.model === "string" && mapping[parsed.model]) {
      parsed.model = mapping[parsed.model];
      return { body: Buffer.from(JSON.stringify(parsed), "utf8") };
    }
  } catch {
    return { body };
  }

  return { body };
}

function getModelMap(channelId, providerId) {
  const config = state.config.channelProviderConfigs.find(
    (item) => item.channelId === channelId && item.providerId === providerId
  );
  return config?.modelMap || {};
}

function buildUpstreamHeaders(incomingHeaders, apiKey, body) {
  const headers = {};
  for (const [name, value] of Object.entries(incomingHeaders)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === "host" || lower === "content-length") {
      continue;
    }
    headers[name] = value;
  }

  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  } else {
    delete headers.authorization;
  }

  if (body) {
    headers["content-length"] = String(Buffer.byteLength(body));
  }

  return headers;
}

function writeUpstreamHeaders(res, upstream) {
  upstream.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    // Undici's fetch transparently decodes compressed response bodies but keeps
    // the upstream Content-Encoding header. Forwarding it makes clients decode
    // the already-decoded stream a second time, which terminates the request.
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === "content-length" || lower === "content-encoding") {
      return;
    }
    res.setHeader(name, value);
  });
}

function sendProxyError(res, statusCode, code, message, log, startedAt) {
  log.statusCode = statusCode;
  log.error = message;
  log.durationMs = Date.now() - startedAt;
  res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { code, message } }));
  addRequestLog(log);
}

async function handleAdminRequest(req, res) {
  const requestUrl = new URL(req.url || "/", "http://admin");
  if (requestUrl.pathname.startsWith("/admin/")) {
    await handleAdminApi(req, res, requestUrl);
    return;
  }
  serveStatic(req, res, requestUrl);
}

async function handleAdminApi(req, res, requestUrl) {
  try {
    const parts = requestUrl.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && requestUrl.pathname === "/admin/state") {
      return sendJson(res, 200, getPublicState());
    }

    if (requestUrl.pathname === "/admin/proxy") {
      return await handleProxyApi(req, res);
    }

    if (req.method === "GET" && requestUrl.pathname === "/admin/logs") {
      const limit = Math.min(Number(requestUrl.searchParams.get("limit") || 100), MAX_LOGS);
      return sendJson(res, 200, state.requestLogs.slice(0, limit));
    }

    if (parts[1] === "providers") {
      return await handleProvidersApi(req, res, parts);
    }

    if (parts[1] === "channels") {
      return await handleChannelsApi(req, res, parts);
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    sendJson(res, 500, { error: error.message });
  }
}

async function handleProxyApi(req, res) {
  if (req.method === "GET") {
    return sendJson(res, 200, state.config.proxy);
  }

  if (req.method === "PUT") {
    const body = await readJson(req);
    state.config.proxy = normalizeProxy(body);
    validateProxy(state.config.proxy);
    state.proxyAgents.clear();
    saveConfig();
    return sendJson(res, 200, state.config.proxy);
  }

  sendJson(res, 405, { error: "Method not allowed" });
}

async function handleProvidersApi(req, res, parts) {
  const providerId = parts[2];

  if (req.method === "GET" && !providerId) {
    return sendJson(res, 200, state.config.providers.map(providerToPublic));
  }

  if (req.method === "POST" && !providerId) {
    const body = await readJson(req);
    const provider = normalizeProvider({
      id: body.id || newId(),
      name: body.name,
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
      enabled: body.enabled,
      useProxy: body.useProxy
    });
    validateProvider(provider);
    state.config.providers.push(provider);
    saveConfig();
    return sendJson(res, 201, providerToPublic(provider));
  }

  const provider = state.config.providers.find((item) => item.id === providerId);
  if (!provider) {
    return sendJson(res, 404, { error: "Provider not found" });
  }

  if (req.method === "PUT") {
    const body = await readJson(req);
    provider.name = String(body.name || provider.name);
    provider.baseUrl = String(body.baseUrl || provider.baseUrl).trim();
    if (Object.prototype.hasOwnProperty.call(body, "apiKey")) {
      provider.apiKey = String(body.apiKey || "");
    }
    provider.enabled = body.enabled !== false;
    provider.useProxy = body.useProxy === true;
    validateProvider(provider);
    saveConfig();
    return sendJson(res, 200, providerToPublic(provider));
  }

  if (req.method === "DELETE") {
    state.config.providers = state.config.providers.filter((item) => item.id !== providerId);
    for (const channel of state.config.channels) {
      if (channel.activeProviderId === providerId) {
        channel.activeProviderId = "";
      }
    }
    state.config.channelProviderConfigs = state.config.channelProviderConfigs.filter((item) => item.providerId !== providerId);
    saveConfig();
    reconcileChannelServers();
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "POST" && parts[3] === "test") {
    return await testProvider(res, provider);
  }

  sendJson(res, 405, { error: "Method not allowed" });
}

async function handleChannelsApi(req, res, parts) {
  const channelId = parts[2];

  if (req.method === "GET" && !channelId) {
    return sendJson(res, 200, state.config.channels);
  }

  if (req.method === "POST" && !channelId) {
    const body = await readJson(req);
    const channel = normalizeChannel({
      id: body.id || newId(),
      name: body.name,
      listenHost: body.listenHost || DEFAULT_HOST,
      listenPort: body.listenPort,
      activeProviderId: body.activeProviderId,
      enabled: body.enabled
    });
    validateChannel(channel);
    state.config.channels.push(channel);
    saveConfig();
    reconcileChannelServers();
    return sendJson(res, 201, channel);
  }

  const channel = state.config.channels.find((item) => item.id === channelId);
  if (!channel) {
    return sendJson(res, 404, { error: "Channel not found" });
  }

  if (req.method === "PUT" && parts.length === 3) {
    const body = await readJson(req);
    channel.name = String(body.name || channel.name);
    channel.listenHost = String(body.listenHost || channel.listenHost || DEFAULT_HOST);
    channel.listenPort = normalizePort(body.listenPort, channel.listenPort);
    channel.activeProviderId = body.activeProviderId ? String(body.activeProviderId) : "";
    channel.enabled = body.enabled !== false;
    validateChannel(channel);
    saveConfig();
    reconcileChannelServers();
    return sendJson(res, 200, channel);
  }

  if (req.method === "DELETE" && parts.length === 3) {
    state.config.channels = state.config.channels.filter((item) => item.id !== channelId);
    state.config.channelProviderConfigs = state.config.channelProviderConfigs.filter((item) => item.channelId !== channelId);
    saveConfig();
    reconcileChannelServers();
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "POST" && parts[3] === "switch-provider") {
    const body = await readJson(req);
    const providerId = String(body.providerId || "");
    if (providerId && !state.config.providers.some((item) => item.id === providerId)) {
      return sendJson(res, 400, { error: "Provider not found" });
    }
    channel.activeProviderId = providerId;
    saveConfig();
    return sendJson(res, 200, channel);
  }

  if (parts[3] === "providers" && parts[5] === "config") {
    const providerId = parts[4];
    return await handleChannelProviderConfigApi(req, res, channelId, providerId);
  }

  sendJson(res, 405, { error: "Method not allowed" });
}

async function handleChannelProviderConfigApi(req, res, channelId, providerId) {
  if (!state.config.providers.some((item) => item.id === providerId)) {
    return sendJson(res, 404, { error: "Provider not found" });
  }

  let config = state.config.channelProviderConfigs.find(
    (item) => item.channelId === channelId && item.providerId === providerId
  );

  if (req.method === "GET") {
    return sendJson(res, 200, config || { channelId, providerId, modelMap: {} });
  }

  if (req.method === "PUT") {
    const body = await readJson(req);
    if (!config) {
      config = { channelId, providerId, modelMap: {} };
      state.config.channelProviderConfigs.push(config);
    }
    config.modelMap = normalizeModelMap(body.modelMap || {});
    saveConfig();
    return sendJson(res, 200, config);
  }

  sendJson(res, 405, { error: "Method not allowed" });
}

async function testProvider(res, provider) {
  try {
    const target = buildTargetUrl(provider.baseUrl, "/v1/models");
    const headers = {};
    if (provider.apiKey) {
      headers.authorization = `Bearer ${provider.apiKey}`;
    }
    const response = await fetch(target, buildUpstreamRequestOptions(provider, { method: "GET", headers }));
    return sendJson(res, 200, {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText
    });
  } catch (error) {
    return sendJson(res, 200, {
      ok: false,
      error: error.message
    });
  }
}

function getPublicState() {
  return {
    admin: state.config.admin,
    proxy: state.config.proxy,
    providers: state.config.providers.map(providerToPublic),
    channels: state.config.channels,
    channelProviderConfigs: state.config.channelProviderConfigs,
    channelStatus: Object.fromEntries(state.channelStatus),
    requestLogs: state.requestLogs.slice(0, 100)
  };
}

function providerToPublic(provider) {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    enabled: provider.enabled,
    useProxy: provider.useProxy,
    hasApiKey: Boolean(provider.apiKey),
    apiKeyMasked: provider.apiKey ? maskSecret(provider.apiKey) : ""
  };
}

function serveStatic(req, res, requestUrl) {
  const pathname = requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": contentType(filePath) });
    res.end(content);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

async function readJson(req) {
  const body = await readRequestBody(req);
  if (!body || body.length === 0) {
    return {};
  }
  return JSON.parse(body.toString("utf8"));
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function addRequestLog(log) {
  if (state.requestLogs.some((item) => item.id === log.id)) {
    return;
  }
  state.requestLogs.unshift(log);
  if (state.requestLogs.length > MAX_LOGS) {
    state.requestLogs.length = MAX_LOGS;
  }
}

function validateProvider(provider) {
  if (!provider.name.trim()) {
    throw new Error("Provider name is required.");
  }
  if (!provider.baseUrl) {
    throw new Error("Provider base URL is required.");
  }
  new URL(provider.baseUrl);
  if (provider.useProxy && state.config.proxy?.enabled && state.config.proxy?.url) {
    new URL(state.config.proxy.url);
  }
}

function validateProxy(proxy) {
  if (!proxy.enabled && !proxy.url) {
    return;
  }
  if (proxy.enabled && !proxy.url) {
    throw new Error("Proxy URL is required when proxy is enabled.");
  }
  if (proxy.url) {
    new URL(proxy.url);
  }
}

function validateChannel(channel) {
  if (!channel.name.trim()) {
    throw new Error("Channel name is required.");
  }
  normalizePort(channel.listenPort);
  if (channel.activeProviderId && !state.config.providers.some((item) => item.id === channel.activeProviderId)) {
    throw new Error("Selected provider does not exist.");
  }
}

function normalizePort(value, fallback) {
  const port = Number(value);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) {
    return port;
  }
  if (fallback !== undefined) {
    return fallback;
  }
  throw new Error("Port must be an integer between 1 and 65535.");
}

function newId() {
  return crypto.randomUUID();
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function ensureTrailingSlash(value) {
  return value.endsWith("/") ? value : `${value}/`;
}

function stripTrailingSlash(value) {
  return value.replace(/\/+$/, "");
}

function stripLeadingSlash(value) {
  return value.replace(/^\/+/, "");
}

function normalizePath(value) {
  const normalized = value.replace(/\/{2,}/g, "/");
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

function safeRequestPath(value) {
  try {
    const url = new URL(value || "/", "http://local");
    return `${url.pathname}${url.search}`;
  } catch {
    return value || "/";
  }
}

function maskSecret(value) {
  if (value.length <= 8) {
    return "********";
  }
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function contentType(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

function shutdown() {
  for (const runtime of state.channelServers.values()) {
    runtime.server.close();
  }
  adminServer.close(() => process.exit(0));
}
