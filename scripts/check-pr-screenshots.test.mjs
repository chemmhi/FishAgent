import assert from 'node:assert/strict';
import test from 'node:test';
import { extractImageRefs, isUiChangedFile, validatePrScreenshots } from './check-pr-screenshots.mjs';

test('isUiChangedFile detects web UI source files and ignores test files', () => {
  assert.equal(isUiChangedFile('apps/web/src/features/settings/components/TailscaleDerpGuideCard.tsx'), true);
  assert.equal(isUiChangedFile('apps/web/src/features/settings/components/settings.css'), true);
  assert.equal(isUiChangedFile('apps/web/src/features/settings/components/TailscaleDerpGuideCard.test.tsx'), false);
  assert.equal(isUiChangedFile('apps/api/src/app.ts'), false);
});

test('extractImageRefs parses both markdown and GitHub HTML img attachments', () => {
  const body = [
    '![UI](https://github.com/user-attachments/assets/abc-123)',
    '<img width="1200" alt="tests" src="https://github.com/user-attachments/assets/def-456" />',
  ].join('\n');
  assert.deepEqual(extractImageRefs(body), [
    'https://github.com/user-attachments/assets/abc-123',
    'https://github.com/user-attachments/assets/def-456',
  ]);
});

test('validatePrScreenshots requires >=2 images when UI changed and >=1 image otherwise', () => {
  const uiFiles = ['apps/web/src/features/settings/components/TailscaleDerpGuideCard.tsx'];
  assert.equal(validatePrScreenshots({ body: 'no images', changedFiles: uiFiles }).ok, false);
  assert.equal(
    validatePrScreenshots({
      body: '![only one](https://github.com/user-attachments/assets/one)',
      changedFiles: uiFiles,
    }).ok,
    false,
  );
  assert.equal(
    validatePrScreenshots({
      body: '![ui](https://github.com/user-attachments/assets/ui)\n![tests](https://github.com/user-attachments/assets/tests)',
      changedFiles: uiFiles,
    }).ok,
    true,
  );

  const nonUiFiles = ['apps/api/src/app.ts'];
  assert.equal(validatePrScreenshots({ body: '', changedFiles: nonUiFiles }).ok, false);
  assert.equal(
    validatePrScreenshots({
      body: '![tests](https://github.com/user-attachments/assets/tests)',
      changedFiles: nonUiFiles,
    }).ok,
    true,
  );
});
