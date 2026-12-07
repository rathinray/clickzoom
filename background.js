const STATE_KEY = "cz_state";
const LAST_KEY = "cz_last";
const DL_KEY = "cz_dl";

async function getState() {
  const o = await chrome.storage.session.get(STATE_KEY);
  return o[STATE_KEY] || { recording: false };
}
const setState = (s) => chrome.storage.session.set({ [STATE_KEY]: s });
const setLast = (l) => chrome.storage.session.set({ [LAST_KEY]: l });

function badge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

async function hasOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return ctx.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: "Record the tab and microphone and apply live zoom.",
  });
}

async function closeOffscreen() {
  if (await hasOffscreen()) await chrome.offscreen.closeDocument();
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

async function startTracking(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "start-tracking" });
  } catch (_) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      await chrome.tabs.sendMessage(tabId, { type: "start-tracking" });
    } catch (_) {
      // Page cannot be scripted; recording still works, just without click zoom.
    }
  }
}

async function stopTracking(tabId) {
  if (tabId == null) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: "stop-tracking" });
  } catch (_) {}
}

async function resetState() {
  const st = await getState();
  await stopTracking(st.tabId);
  await setState({ recording: false });
  badge("");
}

async function startRecording({ tabId, streamId, settings }) {
  const st = await getState();
  if (st.recording) return { ok: false, error: "Already recording." };

  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: "offscreen", type: "start", streamId, settings });
  if (!res || !res.ok) {
    await closeOffscreen();
    return res || { ok: false, error: "The recorder did not start." };
  }

  await setState({
    recording: true,
    paused: false,
    saving: false,
    startedAt: Date.now(),
    pausedAt: 0,
    pausedTotal: 0,
    tabId,
  });
  await setLast(null);
  badge("REC", "#d93025");
  await startTracking(tabId);
  return res;
}

async function stopRecording() {
  const st = await getState();
  if (!st.recording) return { ok: false, error: "Not recording." };
  if (!(await hasOffscreen())) {
    await resetState();
    return { ok: false, error: "Recorder was closed." };
  }
  await setState({ ...st, saving: true });
  await stopTracking(st.tabId);
  chrome.runtime.sendMessage({ target: "offscreen", type: "stop" }).catch(() => {});
  return { ok: true };
}

async function pauseResume(pause) {
  const st = await getState();
  if (!st.recording || st.saving) return { ok: false };
  if (pause && !st.paused) {
    st.paused = true;
    st.pausedAt = Date.now();
    chrome.runtime.sendMessage({ target: "offscreen", type: "pause" }).catch(() => {});
    badge("II", "#f9ab00");
  } else if (!pause && st.paused) {
    st.pausedTotal += Date.now() - st.pausedAt;
    st.paused = false;
    st.pausedAt = 0;
    chrome.runtime.sendMessage({ target: "offscreen", type: "resume" }).catch(() => {});
    badge("REC", "#d93025");
  }
  await setState(st);
  return { ok: true };
}

async function onFinished(msg) {
  const st = await getState();
  await stopTracking(st.tabId);
  const name = `ClickZoom/clickzoom-${stamp()}.${msg.ext}`;
  try {
    const id = await chrome.downloads.download({ url: msg.url, filename: name, conflictAction: "uniquify" });
    await chrome.storage.session.set({ [DL_KEY]: id });
    await setLast({ ok: true, name });
  } catch (e) {
    await setLast({ ok: false, error: "Could not save the file: " + e.message });
    await closeOffscreen();
  }
  await setState({ recording: false });
  badge("");
}

async function onError(msg) {
  await resetState();
  await setLast({ ok: false, error: msg.error || "Recording failed." });
  await closeOffscreen();
}

// Close the recorder page once the file has been written to disk.
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state) return;
  const o = await chrome.storage.session.get(DL_KEY);
  if (o[DL_KEY] !== delta.id) return;
  if (delta.state.current === "complete" || delta.state.current === "interrupted") {
    await chrome.storage.session.remove(DL_KEY);
    const st = await getState();
    if (!st.recording) await closeOffscreen();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target === "offscreen") return; // meant for the offscreen page

  switch (msg.type) {
    case "status":
      (async () => {
        let st = await getState();
        if (st.recording && !st.saving && !(await hasOffscreen())) {
          await resetState();
          st = await getState();
        }
        const o = await chrome.storage.session.get(LAST_KEY);
        sendResponse({ ...st, last: o[LAST_KEY] || null });
      })();
      return true;
    case "start":
      startRecording(msg)
        .then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;
    case "stop":
      stopRecording().then(sendResponse);
      return true;
    case "pause":
      pauseResume(true).then(sendResponse);
      return true;
    case "resume":
      pauseResume(false).then(sendResponse);
      return true;
    case "is-recording":
      getState().then((s) => sendResponse({ recording: !!s.recording && s.tabId === (sender.tab && sender.tab.id) }));
      return true;
    case "recording-finished":
      onFinished(msg);
      return;
    case "recording-error":
      onError(msg);
      return;
  }
});
