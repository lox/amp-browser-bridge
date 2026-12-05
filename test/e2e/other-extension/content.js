// Adds or removes a frame of this extension's own page on request, as a password manager's menu does.
addEventListener("message", (event) => {
  if (event.data === "other-extension-frame") {
    const frame = document.createElement("iframe");
    frame.id = "other-extension-frame";
    frame.src = chrome.runtime.getURL("frame.html");
    document.body.append(frame);
  }
  if (event.data === "other-extension-frame-remove") document.getElementById("other-extension-frame")?.remove();
});
