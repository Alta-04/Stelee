# Stelee privacy policy

Stelee is a browser extension that reads web pages so a language model can
help you with them. This page explains what it reads, what leaves your
device, and where it goes.

## The short version

- Stelee has no server. The developer receives nothing: no analytics, no
  telemetry, no crash reports, no accounts.
- Page content goes only to the model provider **you** configure. With a local
  model (Ollama, LM Studio, etc.) nothing leaves your computer.
- Before anything is sent, Stelee masks sensitive values on your device:
  passwords, card and bank numbers, government IDs, OTPs, emails, phone
  numbers, and (if you allow it) your own saved name, phone and address.
  Screenshots have faces blurred and sensitive text blacked out on-device.

## What Stelee reads

| Data | When | Where it stays |
| --- | --- | --- |
| Page structure and text (semantic tree) | When you capture, ask, or run a task | Redacted, then sent to your chosen model provider |
| Screenshots | Only when screenshots are enabled for a task, or in the Redact tab | Redacted on-device; only the redacted image may be sent |
| Your saved profile (name, email, address…) | When you autofill, or the agent uses a `{{profile.…}}` placeholder | Your device only. Placeholders are filled in locally; the model never sees the values |
| API keys | When you save them | Your browser's extension storage (optionally AES-256-GCM encrypted with your passphrase), sent only to that provider |
| Task history, recordings, saved tasks, watchers | When you use those features | Your device only |
| Timeline thumbnails | During tasks | The side panel only; never stored or sent |
| Voice input | When you press 🎤 | Recognised on-device when Chrome supports it; otherwise Chrome's speech service (Google) processes the audio, and the button says so |
| Teach mode | While you record a recording | Your clicks, typed text and dropdown choices on that tab become steps stored on your device. Password, card, OTP and ID fields are never recorded; text matching your saved profile is stored as a `{{profile.…}}` placeholder |
| Read aloud | When you press "Read this page" | The page outline stays in the panel. It is spoken with your computer's voices; if you pick a voice marked "(online)", or your system has no on-device voice, the text goes to that voice provider, with codes, card numbers and similar values masked first |
| Scheduled recordings | At the times you set | Replayed in a background tab on your device; no model is involved and nothing is sent anywhere |
| Site rules, token limit | When you set them | Your device only |

Stelee never types into password, card, OTP or ID fields, and hides payment
and CAPTCHA frames from the model entirely.

## Third parties

The only third parties are the model providers you choose (for example
OpenAI, Anthropic, Google, or a server you run yourself). Their own privacy
policies apply to what you send them. Bundled libraries (Tesseract OCR, ONNX
Runtime and a face-detection model) run locally and never send page content
anywhere. One exception: unless you add the English OCR language file to
`lib/tessdata/` (see the README), Tesseract downloads it once from the
jsDelivr CDN the first time OCR runs. That request contains no page content,
but it does reveal to jsDelivr that OCR was used.

The local-model setup only talks to `localhost` (Ollama on port 11434, LM
Studio on 1234). When you press **Download** on a recommended model, Ollama
itself fetches it from its model library; Stelee sends nothing about you.

## Permissions

- **debugger**: reads the page structure and performs clicks and typing for tasks you start.
- **scripting, host access to all sites**: runs the redaction scanner, autofill and the on-page cursor on the page you are using.
- **storage**: keeps your settings, profile and history on your device.
- **sidePanel, offscreen**: the panel UI, and on-device image processing.
- **alarms, notifications**: page watchers and scheduled recordings that you set up.
- **tabGroups**: groups the tabs a task opens.
- **contextMenus**: the right-click "Ask Stelee" entry.
- **downloads**: cancels files a page tries to download while a task is running (unless you allow downloads). Stelee never reads your download history.

## Deleting your data

Removing the extension deletes everything it stored. Inside the extension,
the Library tab has "Clear history", saved tasks, recordings and watchers each
have a delete button, and emptying the Autofill fields and saving clears your
saved info. The settings page has **Delete everything**, which removes all of
it at once, including keys, site rules and schedules.

## Contact

Questions about this policy: open an issue on the project's repository.
