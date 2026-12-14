// MSIX package content: embedded Python runtime, executable location and
// the public dev certificate published for sideload installs.
//
// Regression covered: the 2026-12-14 operational validation built and
// signed the MSIX, but inspection rejected it because the package had
// no Python runtime (copying to the entry-point OutDir does not make
// the .wapproj package it) and inspection expected the executable at
// the package root instead of LomaTunesWindows\.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const workflow = fs.readFileSync(
  path.join(root, '..', '.github', 'workflows', 'lomatunes-windows.yml'),
  'utf8');
const wapproj = fs.readFileSync(
  path.join(root, 'windows', 'LomaTunesWindows.Package',
    'LomaTunesWindows.Package.wapproj'),
  'utf8');
const pythonModule = fs.readFileSync(
  path.join(root, 'native', 'LomaTunesPython', 'LomaTunesPythonModule.h'),
  'utf8');

test('wapproj packages the Python runtime beside the executable', () => {
  assert.match(wapproj,
    /<Content Include="\.\.\\\.\.\\runtime\\python\\\*\*\\\*"/);
  assert.match(wapproj,
    /<Link>LomaTunesWindows\\python\\%\(RecursiveDir\)/);
  assert.match(wapproj,
    /<Content Include="\.\.\\\.\.\\runtime\\python-app\\\*\*\\\*"/);
  assert.match(wapproj,
    /<Link>LomaTunesWindows\\python-app\\%\(RecursiveDir\)/);
});

test('build-time-only Python files stay out of the package', () => {
  assert.match(wapproj, /runtime\\python\\include\\\*\*\\\*/);
  assert.match(wapproj, /runtime\\python\\libs\\\*\*\\\*/);
  assert.match(workflow, /MSIX must not contain/);
});

test('packaging fails closed when the runtime was not prepared', () => {
  assert.match(wapproj, /EnsureEmbeddedPythonRuntime/);
  assert.match(wapproj, /runtime\\python\\python312\.dll/);
  assert.match(wapproj, /runtime\\python-app\\ytdlp\\main\.py/);
});

test('inspection derives the app folder from the final manifest', () => {
  assert.match(workflow,
    /\$manifest\.Package\.Applications\.Application\.Executable/);
  assert.match(workflow, /\$appDir\\python\\python312\.dll/);
  assert.match(workflow, /\$appDir\\python-app\\ytdlp\\main\.py/);
  assert.match(workflow, /\$appDir\\Bundle\\index\.windows\.bundle/);
  // The old root-of-package expectation must not come back.
  assert.doesNotMatch(workflow, /'LomaTunesWindows\.exe',/);
  assert.doesNotMatch(workflow, /'python\\python312\.dll',/);
});

test('app looks for Python beside the exe, not the working directory', () => {
  assert.match(pythonModule, /GetModuleFileNameW/);
  assert.match(pythonModule, /parent_path\(\)/);
  // Long install paths must grow the buffer, not truncate silently.
  assert.match(pythonModule, /exePath\.resize\(exePath\.size\(\) \* 2\)/);
  assert.doesNotMatch(pythonModule,
    /auto exeDir = std::filesystem::current_path\(\);/);
});

test('public dev certificate is exported and published, PFX is not', () => {
  assert.match(workflow, /Export-Certificate .*LomaTunes-dev\.cer/);
  assert.match(workflow,
    /gh release upload \$tag \$msix\.FullName \$zip \$cer/);
  assert.doesNotMatch(workflow, /gh release upload[^\n]*\.pfx/);
});
