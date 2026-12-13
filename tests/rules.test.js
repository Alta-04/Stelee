import test from 'node:test';
import assert from 'node:assert/strict';
import '../lib/rules.js';

const R = globalThis.SteleeRules;
const redact = (s) => R.redactText(s).text;

function validAadhaar(prefix11) {
  for (let d = 0; d <= 9; d++) if (R.verhoeff(prefix11 + d)) return prefix11 + d;
  throw new Error('no check digit');
}

test('checksums', () => {
  assert.equal(R.luhn('4111 1111 1111 1111'), true);
  assert.equal(R.luhn('4111 1111 1111 1112'), false);
  assert.equal(R.luhn('0000000000000000'), false);
  const a = validAadhaar('23456789012');
  assert.equal(R.verhoeff(a), true);
  assert.equal(R.verhoeff(a.slice(0, 11) + ((Number(a[11]) + 1) % 10)), false);
  assert.equal(R.ibanValid('GB82 WEST 1234 5698 7654 32'), true);
  assert.equal(R.ibanValid('GB82 WEST 1234 5698 7654 33'), false);
});

test('redacts sensitive values in text', () => {
  assert.equal(redact('mail me at jane.doe@example.com'), 'mail me at [REDACTED:EMAIL]');
  assert.equal(redact('Card: 4111 1111 1111 1111.'), 'Card: [REDACTED:CARD_NUMBER].');
  assert.equal(redact('call +91 98765 43210 now'), 'call [REDACTED:PHONE] now');
  assert.equal(redact('call (555) 123-4567'), 'call [REDACTED:PHONE]');
  assert.equal(redact('PAN ABCPE1234F'), 'PAN [REDACTED:PAN]');
  assert.equal(redact(`Aadhaar ${validAadhaar('23456789012').replace(/(\d{4})(\d{4})(\d{4})/, '$1 $2 $3')}`), 'Aadhaar [REDACTED:AADHAAR]');
  assert.equal(redact('SSN 123-45-6789'), 'SSN [REDACTED:SSN]');
  assert.match(redact('key sk-ant-abcdefghijklmnopqrstuvwxyz012345'), /\[REDACTED:API_KEY\]/);
  assert.match(redact('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0'), /\[REDACTED:JWT\]/);
});

test('keyword + value context', () => {
  assert.equal(redact('Your OTP is 482913.'), 'Your OTP is [REDACTED:OTP].');
  assert.equal(redact('Password: hunter2'), 'Password: [REDACTED:PASSWORD]');
  assert.equal(redact('Password: hunter'), 'Password: [REDACTED:PASSWORD]');
  assert.equal(redact('Account number: 1234 5678 9012'), 'Account number: [REDACTED:BANK_ACCOUNT]');
  assert.equal(redact('CVV 123'), 'CVV [REDACTED:CARD]');
});

test('leaves labels and ordinary text readable', () => {
  for (const s of [
    'Forgot password?',
    'Your password is incorrect',
    'Password must be at least 8 characters',
    'Enter the OTP sent to your phone',
    'Email address',
    'PIN code 560001',
    'Order 1733900000 placed on 2024-12-11',
    'Showing 1-20 of 4,000 results',
    'Version 4.11.2 released',
  ]) assert.equal(redact(s), s, s);
});

test('classifyField', () => {
  const c = (f) => R.classifyField(f).type;
  assert.equal(c('Email address'), 'EMAIL');
  assert.equal(c('Name on card'), 'CARD');
  assert.equal(c('Expiry year'), 'CARD_EXPIRY');
  assert.equal(c('Pin code'), 'POSTAL_CODE');
  assert.equal(c('PIN'), 'PIN');
  assert.equal(c('Name *'), 'FULL_NAME');
  assert.equal(c({ name: 'firstName' }), 'FIRST_NAME');
  assert.equal(c({ type: 'password', label: 'Anything' }), 'PASSWORD');
  assert.equal(c({ autocomplete: 'shipping postal-code', label: 'Address' }), 'POSTAL_CODE');
  assert.equal(c({ autocomplete: 'cc-number' }), 'CARD');
  assert.equal(c({ type: 'email', label: 'Contact' }), 'EMAIL');
  assert.equal(c('Bank branch'), 'UNKNOWN');
  assert.equal(c('Year of study'), 'YEAR_OF_STUDY');
  assert.equal(R.classifyField('Card number').risk, 'HIGH_RISK');
  assert.equal(R.classifyField('Search').risk, 'SAFE');
});

test('redactUrl', () => {
  assert.equal(R.redactUrl('/help?token=abc123&page=2').url, '/help?token=REDACTED&page=2');
  assert.equal(R.redactUrl('mailto:jane@x.com').url, 'mailto:[REDACTED:EMAIL]');
  assert.equal(R.redactUrl('https://ex.com/cb#access_token=zzz&state=1').url, 'https://ex.com/cb#access_token=REDACTED&state=1');
  assert.equal(R.redactUrl('https://x.com/u/jane.doe@example.com').url, 'https://x.com/u/[REDACTED:EMAIL]');
  assert.equal(R.redactUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=71').url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=71');
});
