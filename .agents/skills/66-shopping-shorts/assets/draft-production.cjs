const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { miniEditor, readBody, readJson, within, validate } = require('./mini-editor-server.cjs');
const { updateWorkflow } = require('./update-workflow.cjs');
const { editorRuntime, sessionRoot } = require('./editor-runtime.cjs');
const { formatPostCaption } = require('./post-caption.cjs');

const execute = promisify(execFile);
const supportedVoices = new Set(['인준', '현수 경쾌한 톤', '에이바', '엠마', '비비엔', '현수 기본 톤']);
const typography = [
  [1, 127, '#F8F8F8', 24], [2, 198, '#FFF8EC', 42],
  [3, 267, '#F39BDC', 66], [4, 986, '#FFF5A2', 43],
];

function productionErrorMessage(error, approved) {
  if (!approved) return error.message;
  const detail = [error.message, error.stderr].filter(Boolean).join('\n');
  if (/speech\.platform\.bing\.com|Cannot connect to host|ClientConnectorError|Connection reset|TimeoutError/i.test(detail)) {
    return '음성 합성 서버에 연결하지 못했어요. 인터넷 연결을 확인한 뒤 다시 눌러 주세요.';
  }
  if (/GmarketSansBold|GmarketSansTTF|font.*(not found|no such file)|No such file or directory.*font/i.test(detail)) {
    return '영상 글꼴 파일을 찾지 못했어요. 기본 글꼴로 바꾸거나 글꼴 파일을 프로젝트 fonts 폴더에 넣어 주세요.';
  }
  return '영상 제작 중 오류가 났어요. 편집 세션의 제작오류.log를 확인해 주세요.';
}

function splitCaption(value, maxChars = 12) {
  const lines = [];
  let line = '';
  const flush = () => {
    if (line) lines.push(line);
    line = '';
  };
  for (let word of value.trim().split(/\s+/).filter(Boolean)) {
    let chars = Array.from(word);
    while (chars.length > maxChars) {
      flush();
      lines.push(chars.splice(0, maxChars).join(''));
    }
    word = chars.join('');
    const candidate = line ? line + ' ' + word : word;
    if (Array.from(candidate).length > maxChars) flush();
    line = line ? line + ' ' + word : word;
  }
  flush();
  return lines;
}

function captionItems(value, start, end) {
  const lines = splitCaption(value);
  const weights = lines.map(line => Math.max(1, Array.from(line.replace(/\s/g, '')).length));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let elapsed = 0;
  return lines.map((text, index) => {
    const itemStart = start + (end - start) * elapsed / total;
    elapsed += weights[index];
    return { text, start: itemStart, end: index === lines.length - 1 ? end : start + (end - start) * elapsed / total };
  });
}

async function latestDesign(workspace, directory) {
  const root = sessionRoot(workspace);
  const candidates = [];
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folder = path.join(root, entry.name);
    if (folder === directory) continue;
    const saved = await fs.stat(path.join(folder, 'mini-edit.json')).catch(() => null);
    if (saved?.isFile()) candidates.push({ folder, time: saved.mtimeMs });
  }
  candidates.sort((a, b) => b.time - a.time);
  for (const { folder } of candidates) {
    try {
      const data = await miniEditor(workspace, folder).load();
      if (data && (await readJson(path.join(folder, 'mini-edit.json'))).key === data.project.key) {
        return { ...data, folder };
      }
    } catch (error) {
      console.error('저장 디자인 확인:', error.message);
    }
  }
  return null;
}

function approvedDraft(workflow, body, plan) {
  const draft = workflow.draft;
  const canApprove = workflow.stages.draft === 'active' || workflow.stages.production === 'done';
  if (!workflow.draftReady || !canApprove || !draft || draft.revision !== body.revision) {
    throw new Error('최신 대본을 열고 다시 시도해 주세요.');
  }
  const keys = ['banner', 'title', 'cta'];
  if (keys.some(key => typeof body[key] !== 'string' || body[key].length > 200) ||
      !Array.isArray(body.scenes) || body.scenes.length !== plan.scenes.length ||
      body.scenes.length > 40) {
    throw new Error('대본 문구와 장면 수를 확인해 주세요.');
  }
  const edge = value => Math.round(Number(value.replace(',', '.')) * 30) / 30;
  let end = 0;
  const rows = body.scenes.map((row, index) => {
    if (!Array.isArray(row) || row.length !== 3 || row.some(field => typeof field !== 'string' || field.length > 400)) {
      throw new Error('구간, 내레이션과 사용할 장면을 확인해 주세요.');
    }
    const times = /^\s*(\d+(?:[.,]\d+)?)\s*초?\s*[-–—~]\s*(\d+(?:[.,]\d+)?)\s*초?\s*$/.exec(row[0]);
    if (!times || edge(times[1]) !== end || edge(times[2]) - end < .5 || edge(times[2]) > 120 || !row[1].trim()) {
      throw new Error('구간은 0초부터 빈틈없이 이어지게 적고 내레이션을 입력해 주세요.');
    }
    if (row[2].trim() !== plan.scenes[index].scene.trim()) {
      throw new Error('사용할 장면을 바꾼 경우 새 장면을 준비할 수 있도록 채팅에 알려주세요.');
    }
    const start = end;
    end = edge(times[2]);
    return { start, end, duration: end - start, line: row[1] };
  });
  if (!draft.silent && !supportedVoices.has(draft.voice)) {
    throw new Error('이 목소리는 자동 음성 생성 설정이 필요해요. 채팅에 알려주세요.');
  }
  return { draft: { ...draft, banner: body.banner, title: body.title, cta: body.cta, scenes: body.scenes }, rows };
}

async function prepareDesign(output, memory, fallback, length) {
  if (!memory) return { videoTop: fallback.videoTop ?? 318, layers: fallback.layers ?? [] };
  const { project, edit, assets, folder } = memory;
  const layers = [];
  for (const graphic of project.graphics) {
    const file = 'design-' + layers.length + '.png';
    await fs.copyFile(assets.get(graphic.id).file, path.join(output, file));
    const placement = edit.design.find(item => item.id === graphic.id);
    layers.push({ ...graphic, file, x: placement?.x ?? 50, y: placement?.y ?? 50 });
  }
  const stickers = [];
  for (const item of edit.stickers ?? []) {
    const sticker = { ...item };
    if (item.end != null) {
      sticker.end = Math.min(item.end, length);
      if (sticker.end - sticker.start < .08) continue;
    }
    if (item.shape === 'image') {
      const name = item.imageId + '.png';
      const source = await fs.realpath(path.join(folder, 'mini-images', name));
      if (!within(folder, source)) throw new Error('기억한 이미지 스티커를 찾지 못했어요.');
      sticker.file = path.join(output, name);
      await fs.copyFile(source, sticker.file);
    }
    stickers.push(sticker);
  }
  return { videoTop: project.videoTop, layers, stickers, edit };
}

function applyDesign(data, design, length) {
  if (!design.edit) return;
  const { edit } = data;
  const saved = design.edit;
  const captions = saved.texts.filter(item => !item.persistent);
  edit.texts = edit.texts.map((item, index) => {
    const style = item.persistent ? saved.texts.find(text => text.persistent && text.label === item.label) :
      captions[index - 3] ?? captions[0];
    if (!style) return item;
    const { x, y, size, color, align, scale, bold, strokeColor, strokeWidth, strokeEnabled, effectColor,
      shadowEnabled, shadowColor, glowEnabled, glowColor, z, font } = style;
    return { ...item, x, y, size, color, align, scale, bold, strokeColor, strokeWidth, strokeEnabled, effectColor,
      shadowEnabled, shadowColor, glowEnabled, glowColor, z,
      font: Object.hasOwn(data.project.fonts, font) ? font : item.font, style: style.style };
  });
  for (const item of saved.texts.filter(item => item.persistent && !edit.texts.some(text => text.label === item.label))) {
    if (Object.hasOwn(data.project.fonts, item.font) && edit.texts.length < 60) {
      edit.texts.push({ ...item, start: 0, end: length });
    }
  }
  edit.design = saved.design;
  edit.color = saved.color;
  edit.stickers = design.stickers.map(({ file, ...item }) => item);
}

function makeCuts(plan, rows) {
  const cuts = [];
  for (const [index, group] of plan.scenes.entries()) {
    const row = rows[index];
    const total = group.cuts.reduce((sum, cut) => sum + cut.weight, 0);
    let start = row.start;
    let weight = 0;
    for (const cut of group.cuts) {
      weight += cut.weight;
      const end = Math.round((row.start + row.duration * weight / total) * 30) / 30;
      if (end - start < .1) throw new Error('장면을 모두 담을 수 있도록 구간 시간을 늘려 주세요.');
      const id = 'v' + cuts.length;
      cuts.push({ ...cut, id, file: id + '.mp4', length: end - start, start_ms: Math.round(start * 1000),
        duration_ms: Math.round(end * 1000) - Math.round(start * 1000) });
      start = end;
    }
  }
  return cuts;
}

async function produce(workspace, directory, plan, draft, rows, revision, load) {
  const output = path.join(directory, '제작-' + revision);
  await fs.mkdir(output);
  const duration = rows.at(-1).end;
  const memory = plan.design === 'remembered' ? await latestDesign(workspace, directory) : null;
  const fallback = { ...plan.fallback, layers: [] };
  for (const [index, layer] of (plan.fallback?.layers ?? []).entries()) {
    const source = await fs.realpath(path.resolve(directory, layer.file));
    if (!within(directory, source)) throw new Error('기본 디자인 파일을 찾지 못했어요.');
    const file = 'base-design-' + index + '.png';
    await fs.copyFile(source, path.join(output, file));
    fallback.layers.push({ ...layer, file });
  }
  const design = await prepareDesign(output, memory, fallback, duration);
  const cuts = makeCuts(plan, rows);
  const text = (index, value) => {
    const [layer, center_y, color, size_px] = typography[index];
    return { text: value, layer, center_y, color, source_font: { size_px } };
  };
  const manifest = path.join(output, 'mini-editor.json');
  const layout = path.join(output, 'mini-editor.design.json');
  const metadata = {
    name: draft.title, master: '쇼츠.mp4', voice: draft.silent ? null : '음성.wav', duration_ms: Math.round(duration * 1000),
    clips: cuts.map(({ file, start_ms, duration_ms }) => ({ file, start_ms, duration_ms })),
    headers: [text(0, draft.cta.replace(/\s*↗$/, '') + ' ↗'), text(1, draft.banner), text(2, draft.title)],
    captions: rows.flatMap(row => captionItems(row.line, row.start, row.end).map(item => ({ ...text(3, item.text),
      start_ms: Math.round(item.start * 1000), end_ms: Math.round(item.end * 1000) }))),
  };
  await fs.writeFile(manifest, JSON.stringify(metadata, null, 2));
  await fs.writeFile(layout, JSON.stringify({ videoTop: design.videoTop, layers: design.layers,
    clips: cuts.map(cut => cut.file) }, null, 2));
  const data = await load(manifest);
  applyDesign(data, design, duration);
  // Keep the approved narration untouched; show each short caption line in sequence.
  const narrationCaptions = data.edit.texts.filter(item => !item.persistent);
  data.edit.texts = [...data.edit.texts.filter(item => item.persistent),
    ...rows.flatMap((row, index) => captionItems(row.line, row.start, row.end).map(item => ({
      ...narrationCaptions[index], text: item.text, start: item.start, end: item.end,
    })))];
  const effectFolder = path.join(workspace, '효과음');
  const defaultEffectId = 'sfx-02';
  if (!(data.edit.effects ?? []).length) {
    const effect = await fs.stat(path.join(effectFolder, defaultEffectId + '.mp3')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (effect?.isFile()) {
      data.edit.effects = [{ id: defaultEffectId, at: Math.min(duration - 0.3, rows[0].start + 0.5), gain: 0.18 }];
    }
  }
  validate(data.edit, data.project);
  const runtime = editorRuntime(workspace);
  const files = Object.fromEntries([...data.assets].map(([id, source]) => [id, source.file]));
  for (const { id } of data.edit.effects ?? []) files[id] = path.join(effectFolder, id + '.mp3');
  for (const sticker of design.stickers ?? []) {
    if (!sticker.file) continue;
    const image = path.join(directory, 'mini-images', sticker.imageId + '.png');
    await fs.mkdir(path.dirname(image), { recursive: true });
    await fs.copyFile(sticker.file, image);
    files[sticker.imageId] = image;
  }
  const job = path.join(output, 'production.json');
  await fs.writeFile(job, JSON.stringify({ rows, duration, sourceCuts: cuts, files, edit: data.edit,
    graphics: data.project.graphics, videoTop: data.project.videoTop, voiceName: draft.voice,
    output: path.join(output, metadata.master), cover: path.join(output, '대표이미지.jpg'),
    ffmpeg: runtime.ffmpeg, voiceDependencies: runtime.voiceDependencies,
    ocrDependencies: runtime.ocrDependencies }));
  await execute(runtime.python, ['-B', '-X', 'utf8', path.join(__dirname, 'produce-short.py'), job],
    { windowsHide: true, timeout: 720_000 });
  const { edit: renderedEdit } = await readJson(job);
  const postCaption = formatPostCaption(plan, renderedEdit);
  if (postCaption) await fs.writeFile(path.join(output, '업로드_문구.md'), postCaption + '\n', 'utf8');
  validate(renderedEdit, data.project);
  await fs.writeFile(path.join(output, 'initial-edit.json'), JSON.stringify(renderedEdit, null, 2));
  updateWorkflow(directory, 'production-done', manifest);
}

function draftProduction(workspace, directory, load, voiceRuntimeRestricted = false) {
  const state = path.join(directory, 'workflow.json');
  const planPath = path.join(directory, 'production-plan.json');
  let working = false;
  return async (request, response, origin) => {
    if (request.headers.origin !== origin ||
        String(request.headers['content-type']).split(';', 1)[0].trim() !== 'application/json') {
      response.writeHead(403).end();
      return;
    }
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    if (working) {
      response.writeHead(409).end(JSON.stringify({ message: '이미 영상을 제작하고 있어요.' }));
      return;
    }
    working = true;
    let approved = false;
    try {
      const body = JSON.parse((await readBody(request, 100_000, '대본이 너무 깁니다.')).toString('utf8'));
      const [workflow, plan] = await Promise.all([readJson(state), readJson(planPath).catch(error => {
        if (error.code === 'ENOENT') throw new Error('영상 소스를 연결한 뒤 대본으로 진행할 수 있어요.');
        throw error;
      })]);
      const { draft, rows } = approvedDraft(workflow, body, plan);
      if (voiceRuntimeRestricted && !draft.silent) {
        response.writeHead(503).end(JSON.stringify({ message: '이 편집기는 음성 서비스에 연결할 수 없어요. 채팅에 66을 입력해 편집기를 다시 열어 주세요.' }));
        return;
      }
      updateWorkflow(directory, 'draft-approved', draft);
      updateWorkflow(directory, 'production-start');
      approved = true;
      await produce(workspace, directory, plan, draft, rows, workflow.draft.revision + 1, load);
      response.end(JSON.stringify({ message: '영상을 만들었어요. 아래 영상편집에서 확인해 주세요.' }));
    } catch (error) {
      if (approved) {
        updateWorkflow(directory, 'production-failed');
        const diagnostic = error.stderr || error.message;
        console.error(diagnostic);
        await fs.writeFile(path.join(directory, '제작오류.log'), String(diagnostic).slice(-20000), 'utf8').catch(() => {});
      }
      const detail = /ValueError: ((?:\d+번째 내레이션|문장 사이 쉼이|중국어 문구)[^\r\n]+)/.exec(error.stderr ?? '')?.[1];
      const message = detail || productionErrorMessage(error, approved);
      response.writeHead(409).end(JSON.stringify({ message }));
    } finally {
      working = false;
    }
  };
}

module.exports = { draftProduction, latestDesign };
