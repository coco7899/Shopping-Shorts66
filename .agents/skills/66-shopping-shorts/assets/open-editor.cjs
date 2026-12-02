const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { deliver } = require('./capcut-workflow.cjs');
const { miniEditor, readBody, readJson, within } = require('./mini-editor-server.cjs');
const { draftProduction } = require('./draft-production.cjs');
const { workspaceRoot, sessionRoot } = require('./editor-runtime.cjs');
const { sourceEvents, updateWorkflow, workflowState } = require('./update-workflow.cjs');

const voiceRuntimeRestricted = process.platform === 'win32' && os.userInfo().username.toLowerCase() === 'codexsandboxoffline';

async function readWorkflow(directory) {
  const saved = await readJson(path.join(directory, 'workflow.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return {};
  });
  return workflowState(saved);
}

async function startEditor(workspace, directory, port = 0) {
  const template = path.join(__dirname, '쇼츠_대본_편집기.html');
  const sessions = sessionRoot(workspace);
  const usageReceipt = sessions === path.join(workspace, '작업세션') ?
    path.join(sessions, '.usage-notice-accepted') : null;
  const serveMini = miniEditor(workspace, directory);
  const serveProduction = draftProduction(workspace, directory, serveMini.load, voiceRuntimeRestricted);
  let startingNewWork = false;

  async function startNewSession(event) {
    if (startingNewWork) throw new Error('새 작업을 열고 있어요. 잠시만 기다려 주세요.');
    startingNewWork = true;
    try {
      await fs.mkdir(sessions, { recursive: true });
      const root = await fs.realpath(sessions);
      if (!within(workspace, root)) throw new Error('작업 세션 폴더를 확인해 주세요.');
      const newDirectory = await fs.mkdtemp(path.join(root, '쇼츠-'));
      updateWorkflow(newDirectory, event);
      const editorUrl = await startEditor(workspace, newDirectory);
      const link = path.join(directory, 'next-session.txt');
      const stagedLink = link + '.new';
      await fs.writeFile(stagedLink, path.basename(newDirectory), 'utf8');
      await fs.rename(stagedLink, link);
      return editorUrl;
    } finally {
      startingNewWork = false;
    }
  }

  const server = http.createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/usage-notice' && usageReceipt) {
      const host = '127.0.0.1:' + server.address().port;
      if (request.headers.host !== host || request.headers.origin !== 'http://' + host) {
        response.writeHead(403).end();
        return;
      }
      try {
        await fs.mkdir(sessions, { recursive: true });
        await fs.writeFile(usageReceipt, 'confirmed\n', { flag: 'wx' }).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
        response.writeHead(204).end();
      } catch {
        response.writeHead(500).end();
      }
      return;
    }
    if (request.method === 'POST' && ['/workflow/source', '/workflow/reset'].includes(request.url)) {
      const host = '127.0.0.1:' + server.address().port;
      if (request.headers.host !== host || request.headers.origin !== 'http://' + host ||
          String(request.headers['content-type']).split(';', 1)[0].trim() !== 'application/json') {
        response.writeHead(403).end();
        return;
      }
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      try {
        if (request.url === '/workflow/reset') {
          const editorUrl = await startNewSession('source-needed');
          response.end(JSON.stringify({ editorUrl }));
          return;
        }
        const { source } = JSON.parse((await readBody(request, 2_000, '제작 방식 선택을 다시 확인해 주세요.')).toString('utf8'));
        if (typeof source !== 'string' || !Object.hasOwn(sourceEvents, source)) {
          response.writeHead(400).end(JSON.stringify({ message: '제작 방식을 선택해 주세요.' }));
          return;
        }
        const event = sourceEvents[source];
        const current = await readWorkflow(directory);
        if (!current.sourceLocked) {
          response.end(JSON.stringify(updateWorkflow(directory, event)));
          return;
        }
        const editorUrl = await startNewSession(event);
        response.end(JSON.stringify({ editorUrl }));
      } catch (error) {
        response.writeHead(409).end(JSON.stringify({ message: error.message }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/draft/produce') {
      await serveProduction(request, response, `http://127.0.0.1:${server.address().port}`);
      return;
    }
    if (request.url?.startsWith('/mini/')) {
      await serveMini(request, response, `http://127.0.0.1:${server.address().port}`);
      return;
    }
    if (request.method === 'POST' && request.url === '/capcut') {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const reviewId = request.headers['x-capcut-review'];
      if (request.headers.origin !== origin || !/^[a-f0-9]{64}$/.test(reviewId ?? '')) {
        response.writeHead(403).end();
        return;
      }
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      try {
        const url = await deliver(directory, reviewId);
        response.end(JSON.stringify({ url }));
      } catch (error) {
        response.writeHead(409).end(JSON.stringify({ message: error.message }));
      }
      return;
    }
    if (request.method !== 'GET' || !['/', '/workflow.json'].includes(request.url)) {
      response.writeHead(404).end();
      return;
    }

    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Shopping-Shorts-Voice-Runtime', voiceRuntimeRestricted ? 'restricted' : 'standard');
    if (request.url === '/') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      try {
        const html = await fs.readFile(template, 'utf8');
        const pending = usageReceipt && await fs.access(usageReceipt).then(() => false, error => {
          if (error.code !== 'ENOENT') throw error;
          return true;
        });
        response.end(pending ? html.replace('data-usage-notice="false"', 'data-usage-notice="true"') : html);
      } catch {
        response.writeHead(500).end();
      }
      return;
    }

    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      response.end(JSON.stringify(await readWorkflow(directory)));
    } catch (error) {
      response.writeHead(500).end('{}');
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  try {
    const address = `http://127.0.0.1:${server.address().port}/`;
    await fs.writeFile(path.join(directory, 'preview-url.txt'), address, 'utf8');
    serveMini.startSns();
    return address;
  } catch (error) {
    server.close();
    throw error;
  }
}

async function main() {
  const port = Number(process.argv[3] ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('편집기 포트 번호를 확인해 주세요.');
  const workspace = await fs.realpath(workspaceRoot());
  const directory = await fs.realpath(process.argv[2]);
  if (!within(workspace, directory)) throw new Error('편집기 작업 폴더는 현재 프로젝트 폴더 안에 있어야 합니다.');
  console.log(await startEditor(workspace, directory, port));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
