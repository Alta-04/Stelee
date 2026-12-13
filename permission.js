// Requests microphone access once on behalf of the side panel, then releases it.
navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
  stream.getTracks().forEach((t) => t.stop());
  document.getElementById('result').textContent = 'Microphone allowed. You can close this tab.';
}).catch((err) => {
  document.getElementById('result').textContent = `Not allowed (${err.name}). You can change this in the site settings for this extension.`;
});
