const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const server = 'capcut_creation';
const platform = 'desktop';

function read(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function fullApplicationResult(outer) {
  if (outer.isError) throw new Error('CapCut 도구가 실패 응답을 반환했습니다.');
  let value = outer.structuredContent ?? outer.structured_content;
  if (!value) {
    const block = outer.content?.find(item => item.type === 'text' && /^[\s]*[\[{]/.test(item.text));
    if (!block) throw new Error('CapCut 응답 데이터를 읽을 수 없습니다.');
    value = JSON.parse(block.text);
  }
  if (value.success === false || (value.code && ![0, '0', 'OK', 'SUCCESS'].includes(value.code))) {
    const code = /^[A-Za-z0-9_-]+$/.test(String(value.code ?? '')) ? value.code : '실패';
    throw new Error(`CapCut 응답: ${code}`);
  }
  return value.data ?? value;
}

function createClient(cli) {
  const child = spawn(cli, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const lines = readline.createInterface({ input: child.stdout });
  const requests = new Map();
  let counter = 0;
  const write = message => child.stdin.write(JSON.stringify(message) + '\n');
  function close(error) {
    for (const request of requests.values()) request.reject(error);
    requests.clear();
  }
  child.on('error', () => close(new Error('Codex 연결을 시작할 수 없습니다.')));
  child.on('close', () => close(new Error('Codex 연결이 종료됐습니다.')));
  child.stdin.on('error', () => close(new Error('Codex 연결에 쓸 수 없습니다.')));
  lines.on('line', line => {
    const message = JSON.parse(line);
    const request = requests.get(message.id);
    if (!request || !('result' in message || 'error' in message)) return;
    requests.delete(message.id);
    if (message.error) request.reject(new Error(`CapCut 연결 호출 실패 (${message.error.code})`));
    else request.resolve(message.result);
  });
  return {
    async request(method, params, timeoutMs = 60000) {
      const id = ++counter;
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`${method} 응답 시간 초과`)), timeoutMs);
          requests.set(id, { resolve, reject });
          write({ id, method, params });
        });
      } finally {
        clearTimeout(timer);
        requests.delete(id);
      }
    },
    initialized() { write({ method: 'initialized', params: {} }); },
    stop() { lines.close(); child.stdin.end(); if (child.exitCode === null) child.kill(); },
  };
}

function run(executable, args, input) {
  return spawnSync(executable, args, {
    input, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
}

function requireSuccess(result, message) {
  if (result.status !== 0) throw new Error(message);
  return result.stdout;
}

function saveJob(file, job) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(job, null, 2) + '\n', { flag: 'wx' });
  fs.renameSync(temporary, file);
}

function summary(result) {
  return { version: result.server_package_id ?? result.package_id,
    web: result.web_editor_url, embedded: result.embed_editor_url, label: result.web_editor_text };
}

async function connectCapcut(cli) {
  const client = createClient(cli);
  try {
    await client.request('initialize', { clientInfo: { name: 'capcut_handoff_worker', version: '1.0.0' } });
    client.initialized();
    // A short-lived API context, with no model turn and no saved chat.
    const context = await client.request('thread/start', { ephemeral: true, cwd: process.cwd() });
    return {
      async tool(name, args) {
        const response = await client.request('mcpServer/tool/call', {
          threadId: context.thread.id, server, tool: name, arguments: { ...args, platform },
        });
        return fullApplicationResult(response);
      },
      stop: () => client.stop(),
    };
  } catch (error) {
    client.stop();
    throw error;
  }
}

async function findSavedProject(tool, sessionId) {
  const session_id = sessionId;
  const baseline = await tool('check_stdraft_state', { session_id, local_package_id: '' });
  if (!baseline.server_package_id) return null;
  const snapshot = await tool('get_stdraft_snapshot', { session_id });
  const saved = summary(snapshot);
  if (!saved.web && !saved.embedded) throw new Error('저장된 CapCut 편집 프로젝트에서 편집 링크를 확인할 수 없습니다.');
  return { ...saved, version: saved.version ?? baseline.server_package_id };
}

async function publish(planPath, python, cli, skillsDir, connect = connectCapcut) {
  const helper = path.join(__dirname, 'capcut-handoff.py');
  const args = ['-B', helper, planPath];
  const sourceList = run(python, [...args, 'upload-list']);
  if (sourceList.status !== 0) {
    throw new Error(sourceList.stderr?.trim().split(/\r?\n/).at(-1) ||
      '현재 완성본의 CapCut 전달 승인을 확인할 수 없습니다.');
  }
  const files = JSON.parse(sourceList.stdout);
  const approval = read(planPath.replace(/\.json$/i, '.approval.json'));
  const work = path.join(path.dirname(planPath), '_work');
  const approvalKey = createHash('sha256').update(JSON.stringify(approval)).digest('hex').slice(0, 16);
  const state = path.join(work, `capcut-delivery-${approvalKey}.json`);
  const uploadResult = state.replace(/\.json$/, '-uploads.json');
  const draftFile = state.replace(/\.json$/, '-stdraft.json');
  const job = fs.existsSync(state) ? read(state) : {};
  if (job.saved?.web || job.saved?.embedded) return job.saved;
  const uploader = path.join(skillsDir, 'capcut-upload', 'scripts', 'capcut-upload.mjs');
  const builder = path.join(skillsDir, 'capcut-stdraft-builder');
  const update = fields => { Object.assign(job, fields); saveJob(state, job); };
  function complete(saved) {
    update({ saved });
    return saved;
  }
  const { tool, stop } = await connect(cli);
  let attemptedSave = false;
  let saveError;
  try {
    if (job.sessionId) {
      const saved = await findSavedProject(tool, job.sessionId);
      if (saved) {
        if (!job.pushStarted) throw new Error('기존 CapCut 편집 내용을 덮어쓸 수 없습니다.');
        return complete(saved);
      }
    }

    if (!fs.existsSync(uploadResult)) {
      if (job.uploadStarted) throw new Error('이전 업로드 결과가 불확실하여 중복 업로드를 중단했습니다.');
      const uploaderFiles = [uploader, '--files', JSON.stringify(files), '--json'];
      const inspected = JSON.parse(requireSuccess(run(process.execPath, [...uploaderFiles, '--inspect']),
        '업로드 파일 검사에 실패했습니다.'));
      const specs = inspected.files.map(({file_name, size_bytes}) => ({file_name, size_bytes}));
      console.error(`승인된 미디어 ${specs.length}개를 CapCut에 전달합니다.`);
      const credentials = await tool('capcut_asset_upload_credential', { version: 1, files: specs });
      if (credentials.status !== 'success' || !credentials.vod_credential) {
        throw new Error('CapCut 업로드 연결 응답의 형식을 확인할 수 없습니다.');
      }
      update({uploadStarted:true});
      const uploaded = run(process.execPath,
        [...uploaderFiles, '--upload-session-stdin', '--file-parallel', '4', '--result-file', uploadResult],
        JSON.stringify(credentials) + '\n');
      if (uploaded.status !== 0) {
        const completed = fs.existsSync(uploadResult) ? read(uploadResult).results?.filter(x=>x.success).length : 0;
        if (uploaded.status === 2 && !fs.existsSync(uploadResult)) {
          const message = uploaded.stdout.split('\n').filter(Boolean).at(-1);
          const errors = message ? JSON.parse(message).errors : [];
          if (Array.isArray(errors) && errors.length > 0 && errors.every(error => error.startsWith('参数解析失败:'))) {
            update({uploadStarted:false});
          }
        }
        throw new Error(`공식 업로더 단계 실패 (완료 ${completed ?? 0}/${specs.length}, 상태 ${uploaded.status}).`);
      }
      console.error('미디어 업로드를 확인했습니다.');
    }
    requireSuccess(run(python, [...args, 'build', builder, uploadResult, draftFile]),
      '업로드된 미디어와 승인본을 검증하거나 CapCut 편집 프로젝트를 만드는 데 실패했습니다.');
    if (!job.sessionId) {
      if (job.sessionStarted) throw new Error('이전 편집 세션 응답이 불확실하여 중복 생성을 중단했습니다.');
      update({sessionStarted:true});
      const session = await tool('start_stdraft_session', {});
      if (!session.session_id) throw new Error('CapCut 편집 세션 ID가 응답에 없습니다.');
      update({sessionId:session.session_id});
      if (await findSavedProject(tool, job.sessionId)) throw new Error('기존 CapCut 편집 내용을 덮어쓸 수 없습니다.');
    }
    const session_id = job.sessionId;
    const draft = fs.readFileSync(draftFile, 'utf8');
    update({pushStarted:true});
    attemptedSave = true;
    const pushed = await tool('push_stdraft_snapshot', {session_id,base_package_id:'',stdraft_json:draft});
    const saved = summary(pushed);
    if (!saved.version || (!saved.web && !saved.embedded)) {
      throw new Error('CapCut 저장 버전과 편집 링크를 확인할 수 없습니다.');
    }
    const serverDraft = typeof pushed.stdraft_json === 'string' ? JSON.parse(pushed.stdraft_json) : pushed.stdraft_json;
    const segments = serverDraft?.segments;
    if (segments) saved.counts = Object.fromEntries(['VIDEO','AUDIO','TEXT'].map(type =>
      [type,segments.filter(segment=>segment.type===type).length]));
    return complete(saved);
  } catch (error) {
    if (!attemptedSave) throw error;
    saveError = error;
  } finally { stop(); }

  // A failed response may follow a successful save. Reconnect for a read-only check.
  const recovery = await connect(cli);
  try {
    const saved = await findSavedProject(recovery.tool, job.sessionId);
    if (saved) return complete(saved);
    throw saveError;
  } finally { recovery.stop(); }
}

module.exports = { publish };

if (require.main === module) {
  const args = process.argv.slice(2).map(value => path.resolve(value));
  const task = args.length === 4 ? publish(...args) :
    Promise.reject(new Error('계획 파일, Python, Codex, 공식 CapCut 스킬 폴더가 필요합니다.'));
  task.then(saved => console.log(JSON.stringify(saved))).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
