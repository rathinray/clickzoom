// Offscreen document: captures the tab, draws it to a canvas with live zoom,
// mixes audio, and records the canvas with MediaRecorder.

const FPS = 30;
const TAU = 180; // zoom smoothing time constant in ms (lower = snappier)
const RIPPLE_MS = 450;

let S = null; // active recording session

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const even = (n) => Math.max(2, n - (n % 2));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "click" && sender.tab) {
    onClick(msg);
    return;
  }
  if (msg.target !== "offscreen") return;

  if (msg.type === "start") {
    startRecording(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg.type === "stop") stopRecording();
  if (msg.type === "pause" && S && S.recorder.state === "recording") S.recorder.pause();
  if (msg.type === "resume" && S && S.recorder.state === "paused") S.recorder.resume();
});

function pickMime(format) {
  const mp4 = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4;codecs=avc1,mp4a.40.2", "video/mp4"];
  const webm = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
  const order = format === "mp4" ? [...mp4, ...webm] : [...webm, ...mp4];
  for (const m of order) {
    if (MediaRecorder.isTypeSupported(m)) return { mime: m, ext: m.startsWith("video/mp4") ? "mp4" : "webm" };
  }
  return { mime: "", ext: "webm" };
}

function teardown(R) {
  if (R.timer) clearInterval(R.timer);
  [R.tabStream, R.micStream, R.canvasStream].forEach((s) => {
    if (s) s.getTracks().forEach((t) => t.stop());
  });
  if (R.audioCtx) R.audioCtx.close().catch(() => {});
  if (R.video) R.video.srcObject = null;
}

async function startRecording({ streamId, settings }) {
  if (S) return { ok: false, error: "Already recording." };
  const R = { settings, chunks: [], ripples: [] };
  const warnings = [];

  try {
    const constraints = {
      video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId, maxFrameRate: FPS } },
    };
    if (settings.tabAudio) {
      constraints.audio = { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } };
    }
    R.tabStream = await navigator.mediaDevices.getUserMedia(constraints);

    // Video source
    R.video = document.createElement("video");
    R.video.muted = true;
    R.video.srcObject = R.tabStream;
    await R.video.play();
    for (let i = 0; i < 60 && !R.video.videoWidth; i++) await sleep(50);
    if (!R.video.videoWidth) throw new Error("No video received from this tab.");

    // Output size
    const srcW = R.video.videoWidth;
    const srcH = R.video.videoHeight;
    const wantH = settings.height === "original" ? srcH : Math.min(Number(settings.height), srcH);
    const outH = even(wantH);
    const outW = even(Math.round((srcW * outH) / srcH));
    R.canvas = document.createElement("canvas");
    R.canvas.width = outW;
    R.canvas.height = outH;
    R.ctx = R.canvas.getContext("2d", { alpha: false });

    // Audio (tab audio + microphone mixed)
    const hasTabAudio = settings.tabAudio && R.tabStream.getAudioTracks().length > 0;
    if (settings.mic) {
      try {
        R.micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
        });
      } catch (e) {
        warnings.push("Microphone not available, recording without it.");
      }
    }
    if (hasTabAudio || R.micStream) {
      R.audioCtx = new AudioContext();
      await R.audioCtx.resume().catch(() => {});
      R.audioDest = R.audioCtx.createMediaStreamDestination();
      if (hasTabAudio) {
        const src = R.audioCtx.createMediaStreamSource(new MediaStream(R.tabStream.getAudioTracks()));
        src.connect(R.audioDest);
        src.connect(R.audioCtx.destination); // keep the tab audible for you
      }
      if (R.micStream) R.audioCtx.createMediaStreamSource(R.micStream).connect(R.audioDest);
    }

    // Zoom state
    R.cur = { scale: 1, cx: 0.5, cy: 0.5 };
    R.target = { scale: 1, cx: 0.5, cy: 0.5 };
    R.until = 0;
    R.last = performance.now();

    // Recorder
    R.canvasStream = R.canvas.captureStream(FPS);
    if (R.audioDest) R.audioDest.stream.getAudioTracks().forEach((t) => R.canvasStream.addTrack(t));
    const { mime, ext } = pickMime(settings.format);
    R.mime = mime;
    R.ext = ext;
    const bitrate = outH >= 1080 ? 8e6 : outH >= 720 ? 4e6 : outH >= 480 ? 2e6 : 1e6;
    R.recorder = new MediaRecorder(R.canvasStream, {
      ...(mime ? { mimeType: mime } : {}),
      videoBitsPerSecond: bitrate,
      audioBitsPerSecond: 128000,
    });
    R.recorder.ondataavailable = (e) => {
      if (e.data && e.data.size) R.chunks.push(e.data);
    };
    R.recorder.onstop = () => finish(R);
    R.recorder.onerror = (e) => fail(R, (e.error && e.error.message) || "Recorder error.");

    // Stop automatically if the tab is closed
    R.tabStream.getVideoTracks()[0].onended = () => stopRecording();

    S = R;
    R.timer = setInterval(() => tick(R), 1000 / FPS);
    R.recorder.start(1000);
    return { ok: true, warning: warnings.join(" ") };
  } catch (e) {
    teardown(R);
    S = null;
    let message = String((e && e.message) || e);
    if (/Error starting tab capture/i.test(message)) {
      message = "Chrome could not capture this tab. Try a normal website tab (not a chrome:// page).";
    }
    return { ok: false, error: message };
  }
}

function onClick({ nx, ny }) {
  if (!S) return;
  const now = performance.now();
  S.ripples.push({ nx, ny, t: now });
  if (S.settings.autoZoom) {
    S.target = { scale: S.settings.zoomLevel, cx: nx, cy: ny };
    S.until = now + S.settings.holdMs;
  }
}

function tick(R) {
  const v = R.video;
  const W = v.videoWidth;
  const H = v.videoHeight;
  if (!W || !H) return;

  const now = performance.now();
  const dt = now - R.last;
  R.last = now;

  if (now > R.until && R.target.scale !== 1) R.target = { scale: 1, cx: 0.5, cy: 0.5 };

  const k = 1 - Math.exp(-dt / TAU);
  R.cur.scale += (R.target.scale - R.cur.scale) * k;
  R.cur.cx += (R.target.cx - R.cur.cx) * k;
  R.cur.cy += (R.target.cy - R.cur.cy) * k;

  const sw = W / R.cur.scale;
  const sh = H / R.cur.scale;
  const sx = clamp(R.cur.cx * W - sw / 2, 0, W - sw);
  const sy = clamp(R.cur.cy * H - sh / 2, 0, H - sh);

  const cw = R.canvas.width;
  const ch = R.canvas.height;
  R.ctx.drawImage(v, sx, sy, sw, sh, 0, 0, cw, ch);

  // Click highlight
  R.ripples = R.ripples.filter((r) => now - r.t < RIPPLE_MS);
  const unit = ch / 720;
  for (const r of R.ripples) {
    const p = (now - r.t) / RIPPLE_MS;
    const px = ((r.nx * W - sx) / sw) * cw;
    const py = ((r.ny * H - sy) / sh) * ch;
    const radius = (10 + 30 * p) * unit * Math.min(R.cur.scale, 2);
    R.ctx.beginPath();
    R.ctx.arc(px, py, radius, 0, Math.PI * 2);
    R.ctx.fillStyle = `rgba(255, 193, 7, ${0.25 * (1 - p)})`;
    R.ctx.fill();
    R.ctx.lineWidth = 3 * unit;
    R.ctx.strokeStyle = `rgba(255, 193, 7, ${1 - p})`;
    R.ctx.stroke();
  }
}

function stopRecording() {
  if (S && S.recorder.state !== "inactive") S.recorder.stop();
}

function finish(R) {
  const blob = new Blob(R.chunks, { type: (R.mime || "video/webm").split(";")[0] });
  teardown(R);
  S = null;
  if (!blob.size) {
    chrome.runtime.sendMessage({ type: "recording-error", error: "The recording is empty." });
    return;
  }
  const url = URL.createObjectURL(blob);
  chrome.runtime.sendMessage({ type: "recording-finished", url, ext: R.ext, size: blob.size });
}

function fail(R, error) {
  teardown(R);
  S = null;
  chrome.runtime.sendMessage({ type: "recording-error", error });
}
