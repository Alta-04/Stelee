// Voice input for tasks (Web Speech API).
//
// Privacy: Chrome's default speech recognition sends audio to Google's
// servers. When the browser offers on-device recognition (processLocally),
// Stelee uses it; otherwise the button says so before you start.

import { setStatus } from './dom.js';

const Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;

async function onDeviceAvailable(lang) {
  try {
    if (Recognition && typeof Recognition.available === 'function') {
      const status = await Recognition.available({ langs: [lang], processLocally: true });
      return status === 'available';
    }
  } catch { /* older Chrome */ }
  return false;
}

export function initVoice({ button, input, status }) {
  if (!Recognition) {
    button.hidden = true;
    return;
  }
  const lang = navigator.language || 'en-US';
  let rec = null;
  let local = false;
  onDeviceAvailable(lang).then((ok) => {
    local = ok;
    button.title = ok ? 'Speak the task (recognised on this device)' : 'Speak the task (uses Chrome\'s online speech service: audio goes to Google)';
  });

  button.addEventListener('click', () => {
    if (rec) { rec.stop(); return; }
    rec = new Recognition();
    rec.lang = lang;
    rec.interimResults = true;
    rec.continuous = false;
    if (local) { try { rec.processLocally = true; } catch { /* unsupported */ } }
    const before = input.value.trim();
    rec.onresult = (e) => {
      const text = Array.from(e.results).map((r) => r[0].transcript).join(' ');
      input.value = before ? `${before} ${text}` : text;
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        // Side panels can't show the microphone prompt: grant it once in a tab.
        setStatus(status, 'Allow the microphone in the tab that just opened, then try again.', 'error');
        chrome.tabs.create({ url: chrome.runtime.getURL('permission.html') });
      } else if (e.error !== 'aborted' && e.error !== 'no-speech') {
        setStatus(status, `Voice input failed: ${e.error}`, 'error');
      }
    };
    rec.onend = () => {
      rec = null;
      button.classList.remove('listening');
      setStatus(status, '');
    };
    button.classList.add('listening');
    setStatus(status, local ? 'Listening (on device)…' : 'Listening (Chrome speech service)…');
    rec.start();
  });
}
