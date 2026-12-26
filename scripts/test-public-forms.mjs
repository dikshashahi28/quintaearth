import assert from 'node:assert/strict';
import test from 'node:test';
import { isPersonName, normalizePhone } from '../src/lib/forms.ts';

test('public forms accept real names across scripts', () => {
  for (const name of ["O'Brien", 'O’Brien', 'Anne-Marie', 'Dr. Sharma', 'J. R. Rao', 'R.K. Sharma', 'A.P.J. Abdul Kalam', 'ஆர்.கே. நாராயணன்', 'प्रिया शर्मा', 'அருண் குமார்', 'Jose\u0301 Silva', '李雷', 'محمد\u200cرضا', 'राज्\u200dकुमार', 'A'.repeat(80)]) {
    assert.equal(isPersonName(name), true, name);
  }
});

test('public forms reject invalid names and keep the length limit', () => {
  for (const name of ['', 'A', 'A\u0301', 'A\u200d', '42', '---', '👋', 'mail@example.com', 'example.com', 'https://example.com', 'A'.repeat(81)]) {
    assert.equal(isPersonName(name), false, name);
  }
});

test('phone normalization removes formatting without clipping digits', () => {
  for (const [input, expected] of [
    ['+91 (98765) 43210', '+919876543210'],
    ['0091 98765-43210', '+919876543210'],
    ['098765 43210', '09876543210'],
    ['9876543210', '9876543210'],
    ['+44 20 7946 0958', '+442079460958'],
    ['+91 12345 67890 12345 67890', '+9112345678901234567890'],
    ['98765.43210', '9876543210'],
    ['030/901820', '030901820'],
    ['\u202a+91 98765\u201143210\u202c', '+919876543210'],
    ['+91 (0)98765 43210', '+919876543210'],
    ['+44 (0)20 7946 0958', '+442079460958'],
    ['0044 (0)20 7946 0958', '+442079460958'],
    ['+44/(0)20 7946 0958', '+442079460958'],
    ['+39 (0)2 36763280', '+390236763280'],
    ['0039 (0)2 36763280', '+390236763280'],
    ['+225(0)7 78 76 78 21', '+2250778767821'],
    ['+49-(0)89-289-01', '+498928901'],
    ['+353 (0)1 234 5678', '+35312345678'],
    ['(0)98765 43210', '09876543210'],
    ['123 ext 45', '123 ext 45'],
  ]) {
    assert.equal(normalizePhone(input), expected, input);
  }
});
