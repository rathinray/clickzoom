// Tracks mouse clicks on the page while a recording is running.
// Click positions are sent as normalized (0..1) coordinates of the viewport.
(() => {
  if (window.__clickzoomLoaded) return;
  window.__clickzoomLoaded = true;

  let active = false;
  const clamp01 = (n) => Math.min(1, Math.max(0, n));

  function onDown(e) {
    if (!active || e.button !== 0) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (!w || !h) return;
    try {
      chrome.runtime
        .sendMessage({ type: "click", nx: clamp01(e.clientX / w), ny: clamp01(e.clientY / h) })
        .catch(() => {});
    } catch (_) {
      // Extension was reloaded; ignore.
    }
  }

  function attach() {
    if (active) return;
    active = true;
    window.addEventListener("mousedown", onDown, true);
  }

  function detach() {
    active = false;
    window.removeEventListener("mousedown", onDown, true);
  }

  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "start-tracking") attach();
      if (msg && msg.type === "stop-tracking") detach();
    });

    // After a page navigation or reload, resume tracking if this tab is being recorded.
    chrome.runtime
      .sendMessage({ type: "is-recording" })
      .then((r) => {
        if (r && r.recording) attach();
      })
      .catch(() => {});
  } catch (_) {
    // Extension context invalidated.
  }
})();
