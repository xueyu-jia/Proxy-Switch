"use strict";

let appState = null;
let editingProviderId = "";
let editingChannelId = "";
const formDrafts = {
  provider: null,
  channel: null,
  mapping: null
};

const tabs = document.querySelectorAll(".tab");
const panels = document.querySelectorAll(".panel");
const message = document.querySelector("#message");
const proxyDialog = document.querySelector("#proxyDialog");
const proxySettingsButton = document.querySelector("#proxySettingsButton");
const closeProxyDialogButton = document.querySelector("#closeProxyDialog");
const refreshButton = document.querySelector("#refreshButton");

tabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    tabs.forEach((item) => item.classList.remove("active"));
    panels.forEach((item) => item.classList.remove("active"));
    tab.classList.add("active");
    document.querySelector(`#${tab.dataset.tab}`).classList.add("active");
    render();
  });
});

refreshButton.addEventListener("click", loadState);
proxySettingsButton.addEventListener("click", openProxyDialog);
closeProxyDialogButton.addEventListener("click", closeProxyDialog);
proxyDialog.addEventListener("click", (event) => {
  if (event.target === proxyDialog) {
    closeProxyDialog();
  }
});
loadState();
setInterval(loadState, 10000);

async function loadState() {
  const focusState = captureFocus();
  try {
    appState = await api("/admin/state");
    render();
    restoreFocus(focusState);
  } catch (error) {
    showMessage(error.message, true);
  }
}

function render() {
  if (!appState) return;
  renderDashboard();
  renderProviders();
  renderChannels();
  renderMapping();
  renderLogs();
}

function renderDashboard() {
  const root = document.querySelector("#dashboard");
  root.innerHTML = `
    <div class="card">
      <h2>Channels</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>名称</th>
              <th>本地地址</th>
              <th>状态</th>
              <th>当前源</th>
              <th>切换</th>
            </tr>
          </thead>
          <tbody>
            ${appState.channels.map(channelDashboardRow).join("") || emptyRow(5, "还没有渠道")}
          </tbody>
        </table>
      </div>
    </div>
  `;

  root.querySelectorAll("[data-switch-channel]").forEach((button) => {
    button.addEventListener("click", async () => {
      const channelId = button.dataset.switchChannel;
      const select = root.querySelector(`[data-provider-select="${channelId}"]`);
      await api(`/admin/channels/${channelId}/switch-provider`, {
        method: "POST",
        body: { providerId: select.value }
      });
      showMessage("渠道源已切换");
      await loadState();
    });
  });
}

function channelDashboardRow(channel) {
  const provider = providerById(channel.activeProviderId);
  const status = appState.channelStatus[channel.id] || {};
  const statusClass = status.listening ? "ok" : channel.enabled ? "bad" : "warn";
  const statusText = status.listening ? "监听中" : channel.enabled ? status.error || "未监听" : "已禁用";

  return `
    <tr>
      <td>${escapeHtml(channel.name)}</td>
      <td><code>${escapeHtml(channel.listenHost)}:${channel.listenPort}</code></td>
      <td><span class="status ${statusClass}"><span class="dot"></span>${escapeHtml(statusText)}</span></td>
      <td>${provider ? escapeHtml(provider.name) : "<span class=\"muted\">未选择</span>"}</td>
      <td>
        <div class="actions">
          <select data-provider-select="${channel.id}">
            <option value="">不选择</option>
            ${appState.providers.map((item) => option(item.id, item.name, item.id === channel.activeProviderId)).join("")}
          </select>
          <button data-switch-channel="${channel.id}">应用</button>
        </div>
      </td>
    </tr>
  `;
}

function renderProviders() {
  const root = document.querySelector("#providers");
  const provider = editingProviderId ? providerById(editingProviderId) : null;
  root.innerHTML = `
    <div class="grid two">
      <div class="card">
        <h2>Providers</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>名称</th>
                <th>Base URL</th>
                <th>Proxy</th>
                <th>API Key</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              ${appState.providers.map(providerRow).join("") || emptyRow(6, "还没有源")}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h2>${provider ? "编辑源" : "新增源"}</h2>
        <form id="providerForm" class="form" autocomplete="off">
          <label>名称
            <input name="name" required autocomplete="off" value="${escapeAttribute(provider?.name || "")}">
          </label>
          <label>Base URL
            <input name="baseUrl" required autocomplete="off" placeholder="https://api.openai.com/v1" value="${escapeAttribute(provider?.baseUrl || "")}">
          </label>
          <label>API Key
            <input name="apiKey" type="password" autocomplete="new-password" placeholder="${provider?.hasApiKey ? "留空则保持不变" : "sk-..."}">
          </label>
          <label>
            <span><input name="enabled" type="checkbox" ${provider?.enabled === false ? "" : "checked"}> 启用</span>
          </label>
          <label>
            <span><input name="useProxy" type="checkbox" ${provider?.useProxy ? "checked" : ""}> 使用全局代理</span>
          </label>
          <div class="actions">
            <button type="submit">${provider ? "保存" : "创建"}</button>
            ${provider ? "<button type=\"button\" class=\"secondary\" id=\"cancelProviderEdit\">取消</button>" : ""}
          </div>
        </form>
      </div>
    </div>
  `;

  const providerForm = root.querySelector("#providerForm");
  restoreDraft(providerForm, "provider", editingProviderId || "new");
  bindDraft(providerForm, "provider", editingProviderId || "new");
  providerForm.addEventListener("submit", saveProvider);
  root.querySelector("#cancelProviderEdit")?.addEventListener("click", () => {
    clearDraft("provider");
    editingProviderId = "";
    renderProviders();
  });
  root.querySelectorAll("[data-edit-provider]").forEach((button) => {
    button.addEventListener("click", () => {
      clearDraft("provider");
      editingProviderId = button.dataset.editProvider;
      renderProviders();
    });
  });
  root.querySelectorAll("[data-delete-provider]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!confirm("删除这个源？")) return;
      await api(`/admin/providers/${button.dataset.deleteProvider}`, { method: "DELETE" });
      showMessage("源已删除");
      await loadState();
    });
  });
  root.querySelectorAll("[data-test-provider]").forEach((button) => {
    button.addEventListener("click", async () => {
      const result = await api(`/admin/providers/${button.dataset.testProvider}/test`, { method: "POST" });
      showMessage(result.ok ? `连接成功，状态码 ${result.status}` : `连接失败：${result.error || result.statusText}`, !result.ok);
    });
  });
}

function providerRow(provider) {
  return `
    <tr>
      <td>${escapeHtml(provider.name)}</td>
      <td><code>${escapeHtml(provider.baseUrl)}</code></td>
      <td>${provider.useProxy ? "启用" : "直连"}</td>
      <td>${provider.hasApiKey ? escapeHtml(provider.apiKeyMasked) : "<span class=\"muted\">未配置</span>"}</td>
      <td>${provider.enabled ? "启用" : "禁用"}</td>
      <td>
        <div class="actions">
          <button class="secondary" data-edit-provider="${provider.id}">编辑</button>
          <button class="secondary" data-test-provider="${provider.id}">测试</button>
          <button class="danger" data-delete-provider="${provider.id}">删除</button>
        </div>
      </td>
    </tr>
  `;
}

async function saveProvider(event) {
  event.preventDefault();
  const form = new FormData(event.target);
  const payload = {
    name: form.get("name"),
    baseUrl: form.get("baseUrl"),
    enabled: form.get("enabled") === "on",
    useProxy: form.get("useProxy") === "on"
  };
  const apiKey = String(form.get("apiKey") || "");
  if (apiKey || !editingProviderId) {
    payload.apiKey = apiKey;
  }

  await api(editingProviderId ? `/admin/providers/${editingProviderId}` : "/admin/providers", {
    method: editingProviderId ? "PUT" : "POST",
    body: payload
  });
  clearDraft("provider");
  editingProviderId = "";
  showMessage("源已保存");
  await loadState();
}

function renderChannels() {
  const root = document.querySelector("#channels");
  const channel = editingChannelId ? channelById(editingChannelId) : null;
  root.innerHTML = `
    <div class="grid two">
      <div class="card">
        <h2>Channels</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>名称</th>
                <th>监听</th>
                <th>当前源</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              ${appState.channels.map(channelRow).join("") || emptyRow(5, "还没有渠道")}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h2>${channel ? "编辑渠道" : "新增渠道"}</h2>
        <form id="channelForm" class="form" autocomplete="off">
          <label>名称
            <input name="name" required autocomplete="off" value="${escapeAttribute(channel?.name || "")}">
          </label>
          <div class="row">
            <label>Host
              <input name="listenHost" required autocomplete="off" value="${escapeAttribute(channel?.listenHost || "127.0.0.1")}">
            </label>
            <label>Port
              <input name="listenPort" type="number" min="1" max="65535" required autocomplete="off" value="${escapeAttribute(channel?.listenPort || nextPort())}">
            </label>
          </div>
          <label>当前源
            <select name="activeProviderId">
              <option value="">不选择</option>
              ${appState.providers.map((item) => option(item.id, item.name, item.id === channel?.activeProviderId)).join("")}
            </select>
          </label>
          <label>
            <span><input name="enabled" type="checkbox" ${channel?.enabled === false ? "" : "checked"}> 启用</span>
          </label>
          <div class="actions">
            <button type="submit">${channel ? "保存" : "创建"}</button>
            ${channel ? "<button type=\"button\" class=\"secondary\" id=\"cancelChannelEdit\">取消</button>" : ""}
          </div>
        </form>
      </div>
    </div>
  `;

  const channelForm = root.querySelector("#channelForm");
  restoreDraft(channelForm, "channel", editingChannelId || "new");
  bindDraft(channelForm, "channel", editingChannelId || "new");
  channelForm.addEventListener("submit", saveChannel);
  root.querySelector("#cancelChannelEdit")?.addEventListener("click", () => {
    clearDraft("channel");
    editingChannelId = "";
    renderChannels();
  });
  root.querySelectorAll("[data-edit-channel]").forEach((button) => {
    button.addEventListener("click", () => {
      clearDraft("channel");
      editingChannelId = button.dataset.editChannel;
      renderChannels();
    });
  });
  root.querySelectorAll("[data-delete-channel]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!confirm("删除这个渠道？")) return;
      await api(`/admin/channels/${button.dataset.deleteChannel}`, { method: "DELETE" });
      showMessage("渠道已删除");
      await loadState();
    });
  });
}

function channelRow(channel) {
  const provider = providerById(channel.activeProviderId);
  const status = appState.channelStatus[channel.id] || {};
  return `
    <tr>
      <td>${escapeHtml(channel.name)}</td>
      <td><code>${escapeHtml(channel.listenHost)}:${channel.listenPort}</code></td>
      <td>${provider ? escapeHtml(provider.name) : "<span class=\"muted\">未选择</span>"}</td>
      <td>${channel.enabled ? escapeHtml(status.error || "启用") : "禁用"}</td>
      <td>
        <div class="actions">
          <button class="secondary" data-edit-channel="${channel.id}">编辑</button>
          <button class="danger" data-delete-channel="${channel.id}">删除</button>
        </div>
      </td>
    </tr>
  `;
}

async function saveChannel(event) {
  event.preventDefault();
  const form = new FormData(event.target);
  const payload = {
    name: form.get("name"),
    listenHost: form.get("listenHost"),
    listenPort: Number(form.get("listenPort")),
    activeProviderId: form.get("activeProviderId"),
    enabled: form.get("enabled") === "on"
  };

  await api(editingChannelId ? `/admin/channels/${editingChannelId}` : "/admin/channels", {
    method: editingChannelId ? "PUT" : "POST",
    body: payload
  });
  clearDraft("channel");
  editingChannelId = "";
  showMessage("渠道已保存");
  await loadState();
}

function renderMapping() {
  const root = document.querySelector("#mapping");
  const selectedChannel = appState.channels[0]?.id || "";
  const selectedProvider = appState.providers[0]?.id || "";
  root.innerHTML = `
    <div class="card">
      <h2>Model Mapping</h2>
      <form id="mappingForm" class="form" autocomplete="off">
        <div class="row">
          <label>渠道
            <select name="channelId">
              ${appState.channels.map((item) => option(item.id, item.name, item.id === selectedChannel)).join("")}
            </select>
          </label>
          <label>源
            <select name="providerId">
              ${appState.providers.map((item) => option(item.id, item.name, item.id === selectedProvider)).join("")}
            </select>
          </label>
        </div>
        <label>映射规则
          <textarea name="modelMap" autocomplete="off" placeholder="客户端模型名 = 上游模型名"></textarea>
        </label>
        <div class="actions">
          <button type="submit">保存映射</button>
          <span class="muted">每行一条：client-model = provider-model</span>
        </div>
      </form>
    </div>
  `;

  const form = root.querySelector("#mappingForm");
  const channelSelect = form.elements.channelId;
  const providerSelect = form.elements.providerId;
  const textarea = form.elements.modelMap;

  const sync = () => {
    clearDraft("mapping");
    textarea.value = modelMapToText(findMapping(channelSelect.value, providerSelect.value)?.modelMap || {});
  };

  channelSelect.addEventListener("change", sync);
  providerSelect.addEventListener("change", sync);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!channelSelect.value || !providerSelect.value) {
      showMessage("需要先创建渠道和源", true);
      return;
    }
    await api(`/admin/channels/${channelSelect.value}/providers/${providerSelect.value}/config`, {
      method: "PUT",
      body: { modelMap: textToModelMap(textarea.value) }
    });
    clearDraft("mapping");
    showMessage("模型映射已保存");
    await loadState();
  });
  sync();
  restoreDraft(form, "mapping", mappingContext(form));
  bindDraft(form, "mapping", () => mappingContext(form));
}

function renderLogs() {
  const root = document.querySelector("#logs");
  root.innerHTML = `
    <div class="card">
      <h2>Recent Requests</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>时间</th>
              <th>渠道</th>
              <th>源</th>
              <th>请求</th>
              <th>状态</th>
              <th>耗时</th>
              <th>错误</th>
            </tr>
          </thead>
          <tbody>
            ${appState.requestLogs.map(logRow).join("") || emptyRow(7, "还没有请求")}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function logRow(log) {
  return `
    <tr>
      <td class="mono">${escapeHtml(new Date(log.at).toLocaleTimeString())}</td>
      <td>${escapeHtml(log.channelName || log.channelId)}</td>
      <td>${escapeHtml(log.providerName || log.providerId || "-")}</td>
      <td><code>${escapeHtml(log.method)} ${escapeHtml(log.path)}</code></td>
      <td>${log.statusCode || "-"}</td>
      <td>${log.durationMs} ms</td>
      <td>${escapeHtml(log.error || "")}</td>
    </tr>
  `;
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    method: options.method || "GET",
    headers: options.body ? { "content-type": "application/json" } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) {
    throw new Error(data?.error || response.statusText);
  }
  return data;
}

function providerById(id) {
  return appState.providers.find((item) => item.id === id);
}

function channelById(id) {
  return appState.channels.find((item) => item.id === id);
}

function findMapping(channelId, providerId) {
  return appState.channelProviderConfigs.find((item) => item.channelId === channelId && item.providerId === providerId);
}

function modelMapToText(modelMap) {
  return Object.entries(modelMap).map(([from, to]) => `${from} = ${to}`).join("\n");
}

function textToModelMap(text) {
  const map = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex === -1) continue;
    const from = trimmed.slice(0, separatorIndex).trim();
    const to = trimmed.slice(separatorIndex + 1).trim();
    if (from && to) {
      map[from] = to;
    }
  }
  return map;
}

function nextPort() {
  const used = new Set(appState.channels.map((item) => item.listenPort));
  let port = 7001;
  while (used.has(port)) port += 1;
  return port;
}

function option(value, label, selected) {
  return `<option value="${escapeAttribute(value)}" ${selected ? "selected" : ""}>${escapeHtml(label)}</option>`;
}

function emptyRow(columns, text) {
  return `<tr><td colspan="${columns}" class="muted">${escapeHtml(text)}</td></tr>`;
}

function showMessage(text, isError = false) {
  message.textContent = text;
  message.classList.toggle("error", isError);
  message.classList.remove("hidden");
  setTimeout(() => message.classList.add("hidden"), 4000);
}

function openProxyDialog() {
  syncProxyDialog();
  if (typeof proxyDialog.showModal === "function") {
    proxyDialog.showModal();
  } else {
    proxyDialog.setAttribute("open", "");
  }
}

function closeProxyDialog() {
  if (typeof proxyDialog.close === "function") {
    proxyDialog.close();
  } else {
    proxyDialog.removeAttribute("open");
  }
}

function syncProxyDialog() {
  const form = proxyDialog.querySelector("#proxyForm");
  if (!form || !appState) {
    return;
  }

  form.elements.enabled.checked = Boolean(appState.proxy?.enabled);
  form.elements.url.value = appState.proxy?.url || "";
  form.onsubmit = async (event) => {
    event.preventDefault();
    await api("/admin/proxy", {
      method: "PUT",
      body: {
        enabled: form.elements.enabled.checked,
        url: form.elements.url.value
      }
    });
    showMessage("代理配置已保存");
    closeProxyDialog();
    await loadState();
  };
}

function bindDraft(form, key, context) {
  form.setAttribute("autocomplete", "off");
  form.querySelectorAll("input, textarea, select").forEach((field) => {
    field.setAttribute("autocomplete", "off");
  });

  const save = () => {
    formDrafts[key] = {
      context: resolveContext(context),
      fields: snapshotForm(form)
    };
  };

  form.addEventListener("input", save);
  form.addEventListener("change", save);
}

function resolveContext(context) {
  return typeof context === "function" ? context() : context;
}

function restoreDraft(form, key, context) {
  const draft = formDrafts[key];
  if (!draft || draft.context !== context) {
    return;
  }

  for (const [name, value] of Object.entries(draft.fields)) {
    const field = form.elements[name];
    if (!field) {
      continue;
    }
    if (field.type === "checkbox") {
      field.checked = value === true;
    } else {
      field.value = value;
    }
  }
}

function clearDraft(key) {
  formDrafts[key] = null;
}

function snapshotForm(form) {
  const fields = {};
  for (const field of form.querySelectorAll("input, textarea, select")) {
    if (!field.name) {
      continue;
    }
    fields[field.name] = field.type === "checkbox" ? field.checked : field.value;
  }
  return fields;
}

function mappingContext(form) {
  return `${form.elements.channelId.value}:${form.elements.providerId.value}`;
}

function captureFocus() {
  const field = document.activeElement;
  if (!field || !field.matches?.("input, textarea, select")) {
    return null;
  }

  const form = field.closest("form");
  if (!form?.id || !field.name) {
    return null;
  }

  return {
    formId: form.id,
    name: field.name,
    selectionStart: typeof field.selectionStart === "number" ? field.selectionStart : null,
    selectionEnd: typeof field.selectionEnd === "number" ? field.selectionEnd : null
  };
}

function restoreFocus(focusState) {
  if (!focusState) {
    return;
  }

  const form = document.getElementById(focusState.formId);
  const field = form?.elements[focusState.name];
  if (!field || typeof field.focus !== "function") {
    return;
  }

  field.focus({ preventScroll: true });
  if (
    typeof field.setSelectionRange === "function" &&
    focusState.selectionStart !== null &&
    focusState.selectionEnd !== null
  ) {
    const end = String(field.value || "").length;
    field.setSelectionRange(Math.min(focusState.selectionStart, end), Math.min(focusState.selectionEnd, end));
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeAttribute(value) {
  return escapeHtml(value);
}
