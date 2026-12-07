const $ = (id) => document.getElementById(id);
const send = (m) => chrome.runtime.sendMessage(m);

const DEFAULTS = {
  autoZoom: true,
  zoomLevel: 2,
  holdMs: 1500,
  height: "720",
  format: "mp4",
  mic: false,
  tabAudio: true,
};

let localMsg = null; // { text, cls } shown until the next successful state change

function readSettings() {
  return {
    autoZoom: $("autoZoom").checked,
    zoomLevel: Number($("zoomLevel").value),
    holdMs: Number($("holdMs").value),
    height: $("height").value,
    format: $("format").value,
    mic: $("mic").checked,
    tabAudio: $("tabAudio").checked,
  };
}

function applySettings(s) {
  $("autoZoom").checked = s.autoZoom;
  $("zoomLevel").value = String(s.zoomLevel);
  $("holdMs").value = String(s.holdMs);
  $("height").value = String(s.height);
  $("format").value = s.format;
  $("mic").checked = s.mic;
  $("tabAudio").checked = s.tabAudio;
}

function fmt(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const p = (n) => String(n).padStart(2, "0");
  return `${p(Math.floor(t / 60))}:${p(t % 60)}`;
}

function setStatus(text, cls = "") {
  const el = $("status");
  el.textContent = text;
  el.className = "status " + cls;
}

function render(st) {
  const rec = !!st.recording;
  $("start").hidden = rec;
  $("pause").hidden = !rec || !!st.saving;
  $("stop").hidden = !rec || !!st.saving;
  $("pause").textContent = st.paused ? "Resume" : "Pause";
  $("settings").disabled = rec;

  if (rec) {
    const now = st.paused ? st.pausedAt : Date.now();
    $("timer").textContent = fmt(now - st.startedAt - (st.pausedTotal || 0));
  } else {
    $("timer").textContent = "00:00";
  }

  if (st.saving) return setStatus("Saving…", "rec");
  if (rec) return setStatus(st.paused ? "Paused" : "Recording this tab", "rec");
  if (localMsg) return setStatus(localMsg.text, localMsg.cls);
  if (st.last && st.last.ok) return setStatus("Saved: Downloads/" + st.last.name, "ok");
  if (st.last && !st.last.ok) return setStatus(st.last.error, "error");
  setStatus("Ready");
}

async function refresh() {
  try {
    const st = await send({ type: "status" });
    render(st || {});
  } catch (_) {}
}

async function onStart() {
  localMsg = null;
  const settings = readSettings();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url || /^(chrome|edge|about|chrome-extension|devtools):/.test(tab.url)) {
    localMsg = { text: "Open a normal website tab first (chrome:// pages can't be recorded).", cls: "error" };
    return refresh();
  }

  if (settings.mic) {
    let state = "prompt";
    try {
      state = (await navigator.permissions.query({ name: "microphone" })).state;
    } catch (_) {}
    if (state !== "granted") {
      await chrome.tabs.create({ url: chrome.runtime.getURL("permission.html") });
      localMsg = { text: "Allow the microphone in the new tab, then return to your tab and press Start.", cls: "" };
      return refresh();
    }
  }

  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const res = await send({ type: "start", tabId: tab.id, streamId, settings });
    if (!res || !res.ok) {
      localMsg = { text: (res && res.error) || "Could not start recording.", cls: "error" };
    } else if (res.warning) {
      localMsg = { text: res.warning, cls: "" };
    }
  } catch (e) {
    localMsg = { text: e.message, cls: "error" };
  }
  refresh();
}

async function init() {
  const saved = await chrome.storage.local.get("settings");
  applySettings({ ...DEFAULTS, ...(saved.settings || {}) });

  document.querySelectorAll("#settings input, #settings select").forEach((el) => {
    el.addEventListener("change", () => chrome.storage.local.set({ settings: readSettings() }));
  });

  $("start").addEventListener("click", onStart);
  $("stop").addEventListener("click", async () => {
    await send({ type: "stop" });
    refresh();
  });
  $("pause").addEventListener("click", async () => {
    const st = await send({ type: "status" });
    await send({ type: st && st.paused ? "resume" : "pause" });
    refresh();
  });

  await refresh();
  setInterval(refresh, 500);
}

init();
