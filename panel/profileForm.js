// The "Saved info" form, shared by the Autofill tab and the settings page.

import { PROFILE_FIELDS } from '../lib/profile.js';
import { getProfile, saveProfile } from '../lib/storage.js';
import { el, flash } from './dom.js';

const PROFILE_KEY = 'stelee:profile';

export async function initProfileForm({ container, saveButton, status }) {
  const inputs = new Map();
  for (const f of PROFILE_FIELDS) {
    const id = `pf-${f.key}`;
    const input = f.multiline
      ? el('textarea', { id, rows: '2' })
      : el('input', { id, type: f.inputType || 'text', autocomplete: 'off', ...(f.placeholder ? { placeholder: f.placeholder } : {}) });
    inputs.set(f.key, input);
    container.append(el('div', { className: 'field' }, el('label', { for: id, text: f.label }), input));
  }
  const fill = (p) => { for (const [key, input] of inputs) input.value = (p && p[key]) || ''; };
  fill(await getProfile());
  saveButton.addEventListener('click', async () => {
    const p = {};
    for (const [key, input] of inputs) p[key] = input.value.trim();
    await saveProfile(p);
    flash(status, 'Saved');
  });
  // Follow saves, imports and deletions made in another Stelee page.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(PROFILE_KEY in changes)) return;
    if (container.contains(document.activeElement)) return; // don't overwrite while typing
    fill(changes[PROFILE_KEY].newValue);
  });
}
