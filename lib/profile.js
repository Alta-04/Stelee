// The autofill profile: which fields exist, how they map to classified
// form-field types, and how AI matching works WITHOUT sending values.
//
// Nothing high-risk (government IDs, bank/card details, OTPs, passwords) is
// ever part of the profile, so there is nothing of that kind to leak.

export const PROFILE_FIELDS = [
  { key: 'fullName', label: 'Full name', description: "the person's full name" },
  { key: 'email', label: 'Email', description: 'email address', inputType: 'email' },
  { key: 'phone', label: 'Phone', description: 'phone or mobile number', inputType: 'tel' },
  { key: 'collegeName', label: 'College name', description: 'college / university / institute name' },
  { key: 'degree', label: 'Degree', description: 'degree or qualification, e.g. B.Tech' },
  { key: 'branch', label: 'Branch', description: 'branch / major / specialisation of study' },
  { key: 'yearOfStudy', label: 'Year of study', description: 'current year of study, e.g. 2nd Year', placeholder: '1st Year' },
  { key: 'city', label: 'City', description: 'city or town' },
  { key: 'postalCode', label: 'PIN / postal code', description: 'postal code / PIN code / ZIP' },
  { key: 'dob', label: 'Date of birth', description: 'date of birth (YYYY-MM-DD)', placeholder: 'YYYY-MM-DD' },
  { key: 'address', label: 'Address', description: 'street address', multiline: true },
];

/** Classified field type (lib/rules.js) -> profile key. */
export const FIELD_TYPE_TO_PROFILE = {
  FULL_NAME: 'fullName',
  FIRST_NAME: 'firstName',
  LAST_NAME: 'lastName',
  EMAIL: 'email',
  PHONE: 'phone',
  ADDRESS: 'address',
  CITY: 'city',
  POSTAL_CODE: 'postalCode',
  DATE_OF_BIRTH: 'dob',
  COLLEGE: 'collegeName',
  DEGREE: 'degree',
  BRANCH: 'branch',
  YEAR_OF_STUDY: 'yearOfStudy',
};

/** Adds derived values (first/last name) to a saved profile. */
export function expandProfile(profile) {
  const p = { ...(profile || {}) };
  const parts = String(p.fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length) {
    p.firstName = parts[0];
    p.lastName = parts.length > 1 ? parts[parts.length - 1] : '';
  }
  return p;
}

/** Key -> description list for AI matching. Only keys that have a value, and never the values themselves. */
export function profileKeyCatalog(profile) {
  const p = expandProfile(profile);
  const catalog = PROFILE_FIELDS.filter((f) => p[f.key]).map((f) => ({ key: f.key, description: f.description }));
  if (p.firstName) catalog.push({ key: 'firstName', description: 'first / given name' });
  if (p.lastName) catalog.push({ key: 'lastName', description: 'last name / surname' });
  return catalog;
}

/**
 * Rule-based plan: fieldIndex -> value, plus the fields still unresolved.
 * fields: output of SteleePage.scanFields()
 */
export function planAutofill(fields, profile) {
  const p = expandProfile(profile);
  const fillMap = {};
  const unresolved = [];
  for (const f of fields) {
    if (f.risk === 'HIGH_RISK' || f.hasValue) continue;
    const key = FIELD_TYPE_TO_PROFILE[f.type];
    if (key && p[key]) fillMap[f.index] = p[key];
    else unresolved.push(f);
  }
  return { fillMap, unresolved };
}

/** Prompt for AI matching: the model returns { "<fieldIndex>": "<profileKey>" } and never sees a value. */
export function buildMatchPrompt(unresolved, profile) {
  const system = [
    'You map web form fields to keys of a user profile, for browser autofill.',
    'You get a JSON list of form fields (index, label, inputType, options for dropdowns) and a list of profile keys with descriptions.',
    'You do NOT see the profile values. Reply with ONLY a JSON object {"<field index>": "<profile key>"} for fields you are confident about.',
    'Omit anything uncertain. Never map a field that asks for a government ID, bank or card details, a one-time code, a PIN or a password.',
  ].join(' ');
  const user = JSON.stringify({
    fields: unresolved.map((f) => ({ index: f.index, label: f.label, inputType: f.inputType, autocomplete: f.autocomplete || undefined, options: f.options })),
    profileKeys: profileKeyCatalog(profile),
  });
  return { system, user };
}

/** Validates the model's {index: key} answer and turns it into {index: value}. */
export function applyMatches(answer, fields, profile) {
  const p = expandProfile(profile);
  const byIndex = new Map(fields.map((f) => [String(f.index), f]));
  const out = {};
  for (const [idx, key] of Object.entries(answer || {})) {
    const f = byIndex.get(String(idx));
    if (!f || f.risk === 'HIGH_RISK' || typeof key !== 'string' || !p[key]) continue;
    out[f.index] = p[key];
  }
  return out;
}

// ---------------------------------------------------------------------
// Known-value redaction and secret placeholders
// ---------------------------------------------------------------------

const KNOWN_TYPES = {
  fullName: 'PERSONAL_NAME',
  firstName: 'PERSONAL_NAME',
  lastName: 'PERSONAL_NAME',
  email: 'EMAIL',
  phone: 'PHONE',
  address: 'ADDRESS',
  city: null, // a city name alone is not identifying and is often needed to read a page
  postalCode: 'POSTAL_CODE',
  dob: 'DATE_OF_BIRTH',
};

/** The user's own values to mask wherever they appear (see SteleeRules.setKnownValues). */
export function knownValuesFromProfile(profile) {
  const p = expandProfile(profile);
  const out = [];
  for (const [key, type] of Object.entries(KNOWN_TYPES)) {
    if (!type || !p[key]) continue;
    out.push({ type, value: p[key] });
    // Addresses are often shown one line at a time.
    if (key === 'address') for (const line of String(p[key]).split(/[\n,]/)) if (line.trim().length >= 6) out.push({ type, value: line.trim() });
  }
  return out;
}

const PLACEHOLDER = /\{\{\s*profile\.([a-zA-Z]+)\s*\}\}/g;

/** "Use {{profile.email}}" lines for the agent prompt: keys only, never values. */
export function placeholderCatalog(profile) {
  return profileKeyCatalog(profile).map((c) => ({ placeholder: `{{profile.${c.key}}}`, description: c.description }));
}

export function hasPlaceholders(text) {
  PLACEHOLDER.lastIndex = 0;
  return PLACEHOLDER.test(String(text || ''));
}

/**
 * Replaces {{profile.key}} with the saved value, on the user's device only.
 * -> { text, used: [keys] }; throws on a key that isn't saved.
 */
export function resolvePlaceholders(text, profile) {
  const p = expandProfile(profile);
  const used = [];
  const out = String(text || '').replace(PLACEHOLDER, (_m, key) => {
    if (!p[key]) throw new Error(`{{profile.${key}}} is not in your saved info.`);
    used.push(key);
    return p[key];
  });
  return { text: out, used };
}
