const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const skillParent = path.resolve(__dirname, '../..');
const hasExistingLayout = path.basename(skillParent) === '샤오홍슈' &&
  path.basename(path.dirname(skillParent)) === '콘텐츠제작';
const codexDirectory = path.dirname(skillParent);

function workspaceRoot() {
  if (hasExistingLayout) return path.resolve(skillParent, '../..');
  if (path.basename(skillParent) === 'skills' && ['.agents', '.codex'].includes(path.basename(codexDirectory))) {
    const project = path.dirname(codexDirectory);
    if (path.relative(os.homedir(), project)) return project;
  }
  return process.cwd();
}

function sessionRoot(workspace) {
  return path.join(hasExistingLayout ? skillParent : workspace, '작업세션');
}

function editorRuntime(workspace) {
  const legacyTools = hasExistingLayout ? path.join(skillParent, '쿠팡쇼츠_7098082372', '_work') : null;
  const legacyPython = hasExistingLayout ? path.resolve(workspace,
    '../../.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe') : null;
  const projectPython = [
    path.join(workspace, '.venv312', 'Scripts', 'python.exe'),
    path.join(workspace, '.venv', 'Scripts', 'python.exe'),
  ].find(file => fs.existsSync(file));
  const projectFfmpeg = path.join(workspace, '.venv', 'ffmpeg', 'bin', 'ffmpeg.exe');
  const available = (...files) => files.find(file => file && fs.existsSync(file));
  const fonts = path.join(workspace, 'fonts');
  const windowsFonts = path.join(process.env.WINDIR || 'C:/Windows', 'Fonts');
  return {
    python: process.env.SHOPPING_SHORTS_PYTHON || available(legacyPython, projectPython) || 'python',
    ffmpeg: process.env.SHOPPING_SHORTS_FFMPEG ||
      available(legacyTools && path.join(legacyTools, 'ffmpeg.exe'), projectFfmpeg) || 'ffmpeg',
    voiceDependencies: legacyTools && path.join(legacyTools, 'deps'),
    ocrDependencies: available(path.join(workspace, '.shopping-shorts-ocr')),
    gmarket: available(path.join(fonts, 'GmarketSansTTFBold.ttf'), hasExistingLayout &&
      path.join(skillParent, '쿠팡쇼츠_9738833770', '_work', 'fonts', 'GmarketSansTTFBold.ttf'),
      path.join(__dirname, 'fonts', 'GmarketSansBold.otf'),
      path.join(windowsFonts, 'malgunbd.ttf')),
    kotra: available(path.join(fonts, 'KOTRA_BOLD.ttf'), legacyTools && path.join(legacyTools, 'KOTRA_BOLD.ttf')),
  };
}

module.exports = { workspaceRoot, sessionRoot, editorRuntime };
