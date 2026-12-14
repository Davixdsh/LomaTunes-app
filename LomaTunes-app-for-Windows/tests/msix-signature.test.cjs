// MSIX cryptographic signature validation in the Windows workflow.
// The predicate below mirrors the Inspect MSIX step in
// .github/workflows/lomatunes-windows.yml: signer subject must match the
// manifest Publisher AND the Authenticode status must prove the signed
// content is intact. A matching certificate alone is never enough.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(
  path.join(__dirname, '..', '..', '.github', 'workflows', 'lomatunes-windows.yml'),
  'utf8');

function acceptsSignature({status, statusMessage = '', signerSubject, publisher}) {
  if (!signerSubject || signerSubject !== publisher) return false;
  const untrustedRoot = /root certificate which is not trusted/.test(statusMessage);
  return status === 'Valid' || status === 'NotTrusted' ||
    (status === 'UnknownError' && untrustedRoot);
}

const publisher = 'CN=root';

test('valid signature with expected signer is accepted', () => {
  assert.equal(acceptsSignature(
    {status: 'Valid', signerSubject: publisher, publisher}), true);
  // Intact self-signed dev signature: untrusted root is expected.
  assert.equal(acceptsSignature({
    status: 'UnknownError',
    statusMessage: 'A certificate chain processed, but terminated in a root certificate which is not trusted by the trust provider.',
    signerSubject: publisher, publisher}), true);
  assert.equal(acceptsSignature(
    {status: 'NotTrusted', signerSubject: publisher, publisher}), true);
});

test('tampered package (hash mismatch) is rejected despite matching signer', () => {
  assert.equal(acceptsSignature({
    status: 'HashMismatch',
    statusMessage: 'The contents of file have been changed since it was signed.',
    signerSubject: publisher, publisher}), false);
});

test('unsigned package is rejected', () => {
  assert.equal(acceptsSignature(
    {status: 'NotSigned', signerSubject: null, publisher}), false);
  assert.equal(acceptsSignature(
    {status: 'NotSigned', signerSubject: publisher, publisher}), false);
});

test('unexpected certificate is rejected even with valid status', () => {
  assert.equal(acceptsSignature({
    status: 'Valid', signerSubject: 'CN=Microsoft Corporation', publisher}), false);
});

test('other invalid statuses are rejected', () => {
  for (const status of ['Incompatible', 'NotSupportedFileFormat']) {
    assert.equal(acceptsSignature(
      {status, signerSubject: publisher, publisher}), false, status);
  }
  assert.equal(acceptsSignature({
    status: 'UnknownError', statusMessage: 'some other failure',
    signerSubject: publisher, publisher}), false);
});

test('workflow keeps the cryptographic status guard', () => {
  assert.match(workflow, /Get-AuthenticodeSignature/);
  assert.match(workflow, /MSIX signature status not acceptable/);
  assert.match(workflow, /'Valid', 'NotTrusted'/);
  assert.match(workflow, /root certificate which is not trusted/);
});

test('workflow preserves solution build, single-package selection, prerelease', () => {
  assert.match(workflow, /msbuild \/restore windows\\LomaTunesWindows\.sln/);
  assert.match(workflow, /LomaTunesWindows\.Package_\*\.msix/);
  assert.match(workflow, /\\\\Dependencies\\\\/);
  assert.match(workflow, /Expected exactly 1 LomaTunes MSIX/);
  assert.match(workflow, /gh release create .*--prerelease/);
});
