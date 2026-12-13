<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-dark.png"><img src="docs/images/banner-light.png" alt="Stelee: a privacy-first AI agent for your browser. Your data is masked before anything leaves." width="100%"></picture></p>

<p align="center">It reads pages as a semantic tree, runs tasks with a local or cloud model, and masks your personal data on your device before anything is sent.</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-black" alt="License: Apache 2.0"></a>
  <a href="https://github.com/Alta-04/Stelee/releases/latest"><img src="https://img.shields.io/github/v/release/Alta-04/Stelee?color=black" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/Chrome-125%2B-black" alt="Chrome 125 or newer">
  <img src="https://img.shields.io/badge/models-Ollama%20%C2%B7%20LM%20Studio%20%C2%B7%20cloud-black" alt="Works with Ollama, LM Studio or a cloud model">
</p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.webp"><img src="docs/images/hero-light.webp" alt="Stelee in the Chrome side panel, finding blue running shoes on a demo shop and saving them to a table" width="900"></picture></p>


- **Semantic page tree.** Built from the DevTools Protocol (`DOMSnapshot` + accessibility tree), including iframes and shadow DOM. Every interactive element gets an `[#N]` index.
- **Agent.** A local or cloud LLM drives the current tab: click, type, scroll, navigate, read, seek videos. It uses native tool calling where the provider supports it and JSON mode otherwise. You can require approval for risky actions or for every step. A step limit, a token counter and trace export are built in.
- **Redaction before anything leaves.** Emails, phone numbers, card numbers (Luhn-checked), Aadhaar (Verhoeff), IBAN (mod-97), PAN, SSN, OTPs, passwords, API keys and JWTs are masked in the tree, in page text, in URLs and in script output. Field values are masked too. Screenshots get on-device face blurring (ONNX) and OCR-based text blackout (Tesseract).
- **Autofill.** Fills from a profile saved locally, with rule-based field matching. Optional AI matching sends field labels only, never your values. High-risk fields (cards, IDs, OTPs, passwords) are never filled.

Created by **Roger E** ([@Alta-04](https://github.com/Alta-04)) and **Ajay Krishna D** ([@ajaykrishnad](https://github.com/ajaykrishnad)). The semantic-tree approach is adapted from the Python [Web-Use](https://github.com/Jeomon/Web-Use) agent by CursorTouch (MIT); see [Credits](#credits).

## Screenshots

<table>
  <tr>
    <td align="center" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/agent-dark.webp"><img src="docs/images/agent-light.webp" alt="Finished run with the collected data table and the privacy receipt" width="280"></picture><br><sub><b>Agent</b>: results, data and a privacy receipt</sub></td>
    <td align="center" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/inspect-dark.webp"><img src="docs/images/inspect-light.webp" alt="The semantic page tree with numbered interactive elements" width="280"></picture><br><sub><b>Inspect</b>: the page as the model sees it</sub></td>
    <td align="center" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/read-dark.webp"><img src="docs/images/read-light.webp" alt="Read aloud: a keyboard-navigable outline of the page" width="280"></picture><br><sub><b>Read aloud</b>: page outline spoken on-device</sub></td>
  </tr>
  <tr>
    <td align="center" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/library-dark.webp"><img src="docs/images/library-light.webp" alt="Library with saved tasks, a scheduled recording and run history" width="280"></picture><br><sub><b>Library</b>: Teach mode, schedules, history</sub></td>
    <td align="center" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/redact-dark.webp"><img src="docs/images/redact-light.webp" alt="Screenshot redaction with an original/redacted comparison slider" width="280"></picture><br><sub><b>Redact</b>: on-device screenshot redaction</sub></td>
    <td align="center" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/settings-dark.webp"><img src="docs/images/settings-light.webp" alt="Settings page with per-site rules" width="280"></picture><br><sub><b>Settings</b>: per-site rules, model, data</sub></td>
  </tr>
</table>

<sub>Screenshots use a fictional demo shop; no real accounts or personal data.</sub>

## Install (unpacked)

1. Open `chrome://extensions` and turn on **Developer mode**.
2. **Load unpacked** → select this folder. Chrome 125 or newer is required.
3. Click the toolbar icon to open the side panel.
4. Choose **Local model** or **Cloud provider** on the first-run card. For a local model, Stelee finds Ollama or LM Studio on this computer, lists the models you already have with a one-click **Use**, and can download a recommended one with a progress bar.

### Ollama

The **Set up a local model** card (model button → Local) handles detection and downloads. If Ollama is running but refuses the extension, the card shows the one command to fix it, which is:

```
OLLAMA_ORIGINS=chrome-extension://* ollama serve
```

Set the **context window** in the Model tab (16k by default). Ollama silently drops anything past `num_ctx`, so a page tree bigger than the window gets cut off.

### Offline OCR (optional)

Without a local language file, Tesseract downloads `eng.traineddata` from its CDN the first time OCR runs. That is a static model file; no page content is sent. To keep OCR fully offline, put the file at `lib/tessdata/eng.traineddata.gz`:

```
mkdir lib/tessdata
curl -L -o lib/tessdata/eng.traineddata.gz https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz
```

## Using it

| Tab | What it does |
| --- | --- |
| **Agent** | Opens first. Give it a task (typed or spoken). Each step shows as a card with the agent's reasoning, the action and a thumbnail, followed by a **privacy receipt** of exactly what was sent. The agent can click, type, pick dropdown options, hover, scroll, open and switch tabs, collect rows of data (export CSV/JSON), take a redacted look at the screen, and hand over to you for logins, CAPTCHAs and 2FA. Save a successful run as a **recording** and replay it without the model. |
| **Inspect** | Captures the tree (lossless or compact; optional viewport-only, hidden elements, all attributes). Copy or download it, ask the model about the page, or one-click **TL;DR**. **Read aloud** lists the page in reading order (headings, regions, text, links, buttons, fields) and speaks it with your computer's voices; move with the arrow keys or jump by heading, link, button, field or region (<kbd>H</kbd> <kbd>L</kbd> <kbd>B</kbd> <kbd>F</kbd> <kbd>D</kbd>), and press <kbd>Enter</kbd> to click or edit. **Watch** an element (a price, a stock label) and get a notification when it changes. |
| **Library** | Saved tasks, recordings and run history. **Teach**: do a task yourself while Stelee writes down each click, entry and choice; it saves as a recording that replays with no model (passwords and codes are never recorded). Give any recording a **schedule** (hourly to daily) and it replays in a background tab while Chrome is open, notifying you of the result; anything needing approval stops it. |
| **Autofill** | Saved info plus one-click autofill, and a live highlight of sensitive fields. The agent types saved info as `{{profile.email}}`-style placeholders, filled in on your device. |
| **Redact** | Before/after screenshot redaction demo (fast mode scans only images, video, canvas and frames). |
| **Model** (header button) | Local (Ollama, LM Studio) or cloud (OpenAI, Anthropic, Gemini, OpenRouter, or any OpenAI-compatible endpoint such as Groq or vLLM). Optional passphrase lock for API keys. |

The model button in the panel header opens model settings; the sun/moon button switches light and dark. The **settings page** (gear button, or chrome://extensions → Stelee → Extension options) holds everything in one place: appearance, model and key lock, agent defaults, site rules, saved info, backup and import (never includes API keys), deleting your data, and shortcuts.

**Site rules.** Block sites Stelee must never act on (your bank, work tools), or switch to "only allowed sites". Rules cover agent runs, replays, schedules, Teach mode and Ask; the agent stops before reading a blocked page and refuses to open one. **Never on this site** in Run settings blocks the current site in one click.

**Token limit.** Set a per-run limit in Run settings. The panel shows a live counter ("12k / 50k tokens") and the run stops when it reaches the limit.

Shortcuts: <kbd>Alt+Shift+S</kbd> opens Stelee, <kbd>Alt+Shift+C</kbd> captures the page, <kbd>Alt+Shift+A</kbd> starts a task, <kbd>Alt+Shift+R</kbd> reads the page aloud. Type `st` and a space in the address bar to hand a task to Stelee, or right-click selected text and choose **Ask Stelee**.

The agent runs in the service worker. Closing the side panel or pressing **Stop** ends the run and detaches the debugger. Closing the tab, or dismissing Chrome's "is debugging this browser" bar, also stops it.

## Privacy model

- Redaction happens in the extension before a prompt is built (`lib/redaction.js`, rules in `lib/rules.js`). Labels such as "Password" or "Card number" stay readable; values are masked.
- The agent cannot type into high-risk fields (passwords, cards, OTPs, ID numbers). You enter those yourself.
- Page content is treated as untrusted. It is wrapped in tags carrying a random per-run id, suspected prompt injections are flagged, and risky actions can require your approval.
- Navigation guard: opening a site the task didn't mention, or a URL that carries a blob of data, asks you first. Downloads are blocked during tasks unless you allow them.
- Payment and CAPTCHA frames are never shown to the model. Cross-site iframes otherwise are, through their own debugger sessions.
- Your own saved name, phone and address are masked wherever they appear on pages (can be turned off).
- `run_script` is off by default.
- Site rules: blocked sites are never read, opened or sent anywhere by the agent, replays or schedules.
- API keys are sent only to the provider you chose. Gemini keys go in a header, not the URL. Untick **Remember the key** to keep it only for the browser session, or turn on the passphrase lock (AES-256-GCM, PBKDF2-SHA-256).
- Screenshots are redacted in an offscreen document. Nothing unredacted is ever sent: if redaction fails, the screenshot is skipped.

Redaction is pattern-based. It catches common formats, not everything. See [PRIVACY.md](PRIVACY.md) for the full policy.

## Layout

```
manifest.json
background.js           service worker: CDP session, actions, agent runs, message handlers
offscreen.html/.js      on-device screenshot redaction (ONNX face detector + Tesseract OCR)
sidepanel.html/.css/.js side panel shell; per-tab modules in panel/
lib/
  rules.js              sensitive-data rules + validators (single source of truth; classic script)
  semanticTree.js       DOMSnapshot + AX tree -> semantic tree (lossless / compact presets)
  redaction.js          redacts tree nodes, text and URLs
  capture.js            shared CDP capture parameters
  screenshot.js         offscreen document + page region scan
  providers.js          Ollama / OpenAI-compatible / Anthropic / Gemini clients (tools, streaming, usage)
  storage.js            settings, keys, profile, recordings, site rules
  siteRules.js          per-site rules (block list / allow list)
  schedule.js           schedules for recordings
  readAloud.js          read-aloud speech and keyboard jumps
  localSetup.js         Ollama / LM Studio detection and model downloads
  backup.js             backup, import and delete-everything
  profile.js            autofill planning
  page/pageTools.js     injected into pages: field scan, fill, highlight, screenshot regions
  page/interact.js      injected into pages: Teach-mode recorder, read-aloud outline
  agent/                tools, prompt, parsing, loop guard, runner, replay
panel/                  one module per side-panel tab (+ voice input)
permission.html/.js     one-time microphone grant for voice input
scripts/                CDP helpers, fixture capture, smoke test, build (dev only)
tests/                  node --test suites (fixtures captured from a real browser)
```

## Development

Requires Node 20+ (tests use only built-in modules).

```
npm test
```

End-to-end smoke test (loads the unpacked extension into headless Chrome through CDP `Extensions.loadUnpacked`, serves a fixture page and a fake model on localhost, and checks capture, autofill, screenshot redaction, a full agent run and Stop):

```
npm run smoke
```

To regenerate the tree fixture from `tests/fixtures/page.html` with a local Chrome or Edge:

```
node scripts/capture-fixture.mjs
```

Package for the Chrome Web Store (writes `dist/stelee-<version>.zip` with runtime files only):

```
npm run build
```

Linting and formatting (`npm install` first):

```
npm run lint
npm run format
```

## Responsible use

Stelee acts in your browser, with your accounts, on your instructions. You are responsible for what you ask it to do. That includes following the terms of the websites you automate and the laws that apply to you. Redaction is pattern-based and can miss things, so review what a task will send before using it on sensitive pages. Stelee is provided as-is, without warranty (see sections 7 and 8 of the license).

## Credits

Stelee was originally designed and developed by **Roger E** and **Ajay Krishna D**; see [AUTHORS.md](AUTHORS.md).

- The semantic page tree (`lib/semanticTree.js`), the loop guard (`lib/agent/loopGuard.js`) and the page-marking run loop are adapted from [Web-Use](https://github.com/Jeomon/Web-Use), Copyright (c) 2025 CursorTouch, MIT License. Stelee is an independent project and is not affiliated with or endorsed by CursorTouch.
- Bundled libraries and models (ONNX Runtime Web, tesseract.js, and a face-detection model) are listed with their licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

Copyright 2026 Roger E and Ajay Krishna D.

Licensed under the [Apache License, Version 2.0](LICENSE). You may use, modify and share Stelee, including commercially, as long as you:

- keep the copyright notices and include a copy of the [LICENSE](LICENSE),
- keep the [NOTICE](NOTICE) file, which credits the original developers, in anything you redistribute,
- state which files you changed, and
- don't use the name "Stelee" or its authors' names to promote your version without permission.

Third-party components keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
