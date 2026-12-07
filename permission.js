const msg = document.getElementById("msg");

navigator.mediaDevices
  .getUserMedia({ audio: true })
  .then((stream) => {
    stream.getTracks().forEach((t) => t.stop());
    msg.textContent = "Microphone allowed. You can close this tab, go back to the tab you want to record, and press Start.";
  })
  .catch((e) => {
    msg.textContent =
      "Microphone was blocked (" + e.name + "). Open chrome://settings/content/microphone, allow this extension, " +
      "or turn off the Microphone option in ClickZoom.";
  });
