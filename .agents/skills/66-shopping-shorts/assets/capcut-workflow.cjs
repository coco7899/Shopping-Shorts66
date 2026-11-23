const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { workspaceRoot, editorRuntime } = require('./editor-runtime.cjs');

const execute = promisify(execFile);
const workspace = workspaceRoot();
const { python } = editorRuntime(workspace);
const skills = path.join(os.homedir(), '.codex', 'plugin-marketplaces', 'CapCut', 'codex', 'skills');

async function run(file, args) {
  try {
    const { stdout } = await execute(file, args, {
      cwd: workspace, windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' },
    });
    return stdout.trim();
  } catch (error) {
    throw new Error(error.stderr?.trim() || 'CapCut 실행 파일 또는 연결을 확인해 주세요.');
  }
}

async function workspacePath(input) {
  const target = await fs.realpath(input);
  const relative = path.relative(await fs.realpath(workspace), target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('작업 파일은 현재 프로젝트 폴더 안에 있어야 합니다.');
  }
  return target;
}

async function findCodex() {
  const bin = path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
  const candidates = await Promise.all((await fs.readdir(bin)).map(async entry => {
    const file = path.join(bin, entry, 'codex.exe');
    const stat = await fs.stat(file).catch(() => null);
    return stat?.isFile() ? { file, date: stat.mtimeMs } : null;
  }));
  const latest = candidates.filter(Boolean).sort((a, b) => b.date - a.date)[0];
  if (!latest) throw new Error('Codex 설치 경로를 확인해 주세요.');
  return latest.file;
}

function stage(directory, event, details) {
  return run(process.execPath, [path.join(__dirname, 'update-workflow.cjs'), directory, event, ...(details ? [details] : [])]);
}

function inspectPlan(plan, action, ...args) {
  return run(python, ['-B', path.join(__dirname, 'capcut-handoff.py'), plan, action, ...args]);
}

async function prepare(directory, input) {
  const plan = await workspacePath(input);
  await inspectPlan(plan, 'check', path.join(skills, 'capcut-stdraft-builder'));
  const id = await inspectPlan(plan, 'review');
  await stage(directory, 'final-review-ready', JSON.stringify({ plan, id }));
}

async function deliver(directory, requestedReview) {
  const session = await workspacePath(directory);
  const lockPath = path.join(session, 'capcut-delivery.lock');
  const lock = await fs.open(lockPath, 'wx').catch(error => {
    if (error.code === 'EEXIST') throw new Error('이미 CapCut으로 전달하고 있어요.');
    throw error;
  });
  try {
    const workflow = JSON.parse((await fs.readFile(path.join(session, 'workflow.json'), 'utf8')).replace(/^\uFEFF/, ''));
    const review = workflow.capcutReview;
    if (!review || (requestedReview && requestedReview !== review.id)) {
      throw new Error('최신 완성본 화면을 확인한 뒤 다시 눌러 주세요.');
    }
    if (workflow.stages.capcut === 'done' && workflow.capcutUrl) return workflow.capcutUrl;
    const plan = await workspacePath(review.plan);
    const cli = await findCodex();
    await inspectPlan(plan, 'approve', '--review', review.id);
    if (workflow.stages.finalReview === 'active') await stage(session, 'final-approved');
    if (workflow.stages.capcut !== 'active') await stage(session, 'capcut-start');
    try {
      const result = JSON.parse(await run(process.execPath, [path.join(__dirname, 'publish-capcut.cjs'), plan, python, cli, skills]));
      await stage(session, 'capcut-done', result.web || result.embedded);
      return result.web || result.embedded;
    } catch (error) {
      await stage(session, 'capcut-error');
      throw error;
    }
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}

module.exports = { deliver, findCodex };

if (require.main === module) {
  const [, , directory, action, input] = process.argv;
  const task = action === 'review' ? prepare(directory, input) : action === 'deliver' ? deliver(directory) :
    Promise.reject(new Error('review 또는 deliver를 지정해 주세요.'));
  task.then(result => { if (result) console.log(result); }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
