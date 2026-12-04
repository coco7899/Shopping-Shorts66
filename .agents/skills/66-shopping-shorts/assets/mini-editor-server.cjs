const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { snsBackground, maxBytes: maxSnsVideoBytes } = require('./sns-background.cjs');
const { uploadedCaptions } = require('./sns-caption.cjs');
const { editorRuntime, sessionRoot } = require('./editor-runtime.cjs');
const { formatPostCaption, fallbackPostCaption } = require('./post-caption.cjs');

const execute = promisify(execFile);
const readJson = async file => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
const within = (root, file) => {
  const relative = path.relative(root, file);
  return Boolean(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};
const seconds = value => Number((value / 1000).toFixed(3));
const imageId = /^[a-f0-9]{64}$/;
const effectId = /^sfx-\d{2}$/;
const maxImageBytes = 20 * 1024 * 1024;
const uploadIdPattern = /^upload-[a-f0-9-]{36}$/;

async function readBody(request, limit, errorMessage) {
  const chunks = [];
  let length = 0;
  for await (const bytes of request) {
    length += bytes.length;
    if (length > limit) throw new Error(errorMessage);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function isStickerPng(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return false;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width >= 1 && width <= 2048 && height >= 1 && height <= 2048;
}

function validate(edit, project) {
  const inRange = (value, min, max) => Number.isFinite(value) && value >= min && value <= max + 0.0005;
  const validLayer = value => value === undefined || (Number.isSafeInteger(value) && value >= 0);
  const sourceDurations = new Map(project.cuts.map(cut => [cut.id, cut.out]));
  if (edit?.key !== project.key || (edit.linkTracks !== undefined && typeof edit.linkTracks !== 'boolean') ||
      !Array.isArray(edit.cuts) || !edit.cuts.length || edit.cuts.length > 80 ||
      edit.cuts.some(cut => !cut || !sourceDurations.has(cut.id) ||
        !inRange(cut.in, 0, cut.out - 0.08) || !inRange(cut.out, 0.08, sourceDurations.get(cut.id)))) {
    throw new Error('영상 컷의 범위를 확인해 주세요.');
  }
  const duration = edit.cuts.reduce((sum, cut) => sum + cut.out - cut.in, 0);
  if (duration > 120 || !Array.isArray(edit.texts) || edit.texts.length > 60 ||
      edit.texts.some(text => !text || typeof text.text !== 'string' || text.text.length > 400 ||
        !Object.hasOwn(project.fonts, text.font) || !['plain', 'outline', 'shadow', 'glow'].includes(text.style) ||
        !/^#[a-f\d]{6}$/i.test(text.color) || !inRange(text.size, 12, 120) ||
        (text.x !== undefined && !inRange(text.x, 0, 100)) ||
        (text.scale !== undefined && !inRange(text.scale, .25, 4)) ||
        (text.bold !== undefined && typeof text.bold !== 'boolean') ||
        (text.strokeEnabled !== undefined && typeof text.strokeEnabled !== 'boolean') ||
        (text.shadowEnabled !== undefined && typeof text.shadowEnabled !== 'boolean') ||
        (text.glowEnabled !== undefined && typeof text.glowEnabled !== 'boolean') ||
        (text.strokeWidth !== undefined && !inRange(text.strokeWidth, 0, 24)) ||
        (text.strokeColor !== undefined && !/^#[a-f\d]{6}$/i.test(text.strokeColor)) ||
        (text.effectColor !== undefined && !/^#[a-f\d]{6}$/i.test(text.effectColor)) ||
        (text.shadowColor !== undefined && !/^#[a-f\d]{6}$/i.test(text.shadowColor)) ||
        (text.glowColor !== undefined && !/^#[a-f\d]{6}$/i.test(text.glowColor)) ||
        !validLayer(text.z) ||
        (text.align !== undefined && !['left', 'center', 'right'].includes(text.align)) ||
        !inRange(text.y, 0, 100) || !inRange(text.start, 0, 120) ||
        !inRange(text.end, text.start + 0.08, 120) || typeof text.persistent !== 'boolean')) {
    throw new Error('텍스트의 스타일이나 타이밍을 확인해 주세요.');
  }
  if (!edit.color || !inRange(edit.color.brightness, 0.6, 1.4) ||
      !inRange(edit.color.contrast, 0.6, 1.4) || !inRange(edit.color.saturation, 0, 2) ||
      (edit.color.tint != null && !/^#[a-f\d]{6}$/i.test(edit.color.tint))) {
    throw new Error('영상 색상 설정을 확인해 주세요.');
  }
  if (edit.design !== undefined && (!Array.isArray(edit.design) || edit.design.length > project.graphics.length ||
      new Set(edit.design.map(item => item?.id)).size !== edit.design.length ||
      edit.design.some(item => !item || !project.graphics.some(asset => asset.id === item.id) ||
        !inRange(item.x, 0, 100) || !inRange(item.y, 0, 100) || !validLayer(item.z) ||
        [item.scale, item.scaleX, item.scaleY].some(scale => scale !== undefined && !inRange(scale, .25, 4))))) {
    throw new Error('디자인 개체의 위치를 확인해 주세요.');
  }
  if (edit.stickers !== undefined && (!Array.isArray(edit.stickers) || edit.stickers.length > 60 ||
      edit.stickers.some(item => {
        if (!item || !inRange(item.x, 0, 100) || !inRange(item.y, 0, 100) || !validLayer(item.z)) return true;
        if ((item.start !== undefined || item.end !== undefined) &&
            (!inRange(item.start, 0, 120) || !inRange(item.end, item.start + .08, 120))) return true;
        if (item.shape === 'image') return typeof item.imageId !== 'string' || !imageId.test(item.imageId) ||
          typeof item.label !== 'string' || item.label.length > 120 ||
          !inRange(item.width, 1, 1090) || !inRange(item.height, 1, 2000);
        return !['rectangle', 'circle', 'star'].includes(item.shape) ||
          !/^#[a-f\d]{6}$/i.test(item.color) || !inRange(item.size, 16, 480) ||
          !inRange(item.width ?? item.size, 16, item.shape === 'rectangle' ? 1090 : 480) ||
          !inRange(item.height ?? item.size, 16, item.shape === 'rectangle' ? 2000 : 480);
      }))) {
    throw new Error('스티커의 모양과 크기, 색상, 위치를 확인해 주세요.');
  }
  if (!Array.isArray(edit.audio) || edit.audio.length > 40 || edit.audio.some(clip => !clip || !project.voice ||
    !inRange(clip.at, 0, 120) || !inRange(clip.gain, 0, 1) ||
    !inRange(clip.in, 0, clip.out - 0.08) || !inRange(clip.out, 0.08, project.voice.duration))) {
    throw new Error('오디오의 타이밍이나 볼륨을 확인해 주세요.');
  }
  const sorted = [...edit.audio].sort((a, b) => a.at - b.at);
  if (sorted.some((clip, index) => index > 0 &&
      sorted[index - 1].at + sorted[index - 1].out - sorted[index - 1].in > clip.at + 0.0005)) {
    throw new Error('음성 클립이 겹치지 않게 배치해 주세요.');
  }
  if (edit.effects !== undefined && (!Array.isArray(edit.effects) || edit.effects.length > 24 ||
      edit.effects.some(clip => !clip || typeof clip.id !== 'string' || !effectId.test(clip.id) ||
        !inRange(clip.at, 0, 120) || !inRange(clip.gain, 0, 1)))) {
    throw new Error('효과음의 타이밍이나 볼륨을 확인해 주세요.');
  }
  if (edit.mixer !== undefined && (!edit.mixer || typeof edit.mixer !== 'object' || Array.isArray(edit.mixer) ||
      Object.entries(edit.mixer).some(([channel, level]) =>
        !['master', 'voice', 'effects'].includes(channel) || !inRange(level, 0, channel === 'effects' ? 2 : 1)))) {
    throw new Error('전체 또는 레이어 볼륨을 확인해 주세요.');
  }
}

async function serveFile(request, response, file, type) {
  const { size } = await fs.stat(file);
  const range = request.headers.range;
  const match = /^bytes=(\d*)-(\d*)$/.exec(range || '');
  if (!range) {
    response.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
    return pipeline(createReadStream(file), response);
  }
  const start = match && (match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2])));
  const end = match && (match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1);
  if (!match || (!match[1] && !match[2]) || start > end || start >= size) {
    response.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
    return;
  }
  response.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}` });
  return pipeline(createReadStream(file, { start, end }), response);
}

function miniEditor(workspace, directory) {
  const stateFile = path.join(directory, 'mini-edit.json');
  const exportFolder = path.join(directory, '편집결과');
  const exportRecord = path.join(directory, 'sns-export.json');
  const uploadFolder = path.join(directory, 'sns-uploads');
  const effectFolder = path.join(workspace, '효과음');
  const imageFolder = path.join(directory, 'mini-images');
  const runtime = editorRuntime(workspace);
  const captions = uploadedCaptions(uploadFolder, runtime.ffmpeg);
  const publisher = snsBackground(directory, path.join(sessionRoot(workspace), '.sns-connection.json'));
  let exporting = false;

  async function effectFile(id) {
    const file = await fs.realpath(path.join(effectFolder, id + '.mp3'));
    if (!within(effectFolder, file)) throw new Error('효과음 파일 경로를 확인해 주세요.');
    return file;
  }

  async function effectLibrary() {
    const entries = await readJson(path.join(effectFolder, '목록.json')).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (!Array.isArray(entries)) return [];
    const valid = entries.filter(item => item && typeof item.id === 'string' && effectId.test(item.id) &&
      typeof item.label === 'string' && item.label.length <= 80 && Number.isFinite(item.duration) &&
      item.duration > 0 && item.duration <= 30);
    return valid.map(({ id, label, duration }) => ({ id, label, duration, url: '/mini/effect/' + id }));
  }

  async function stickerImageFile(id) {
    const file = await fs.realpath(path.join(imageFolder, id + '.png'));
    if (!within(directory, file)) throw new Error('이미지 소스는 작업 폴더에 있어야 해요.');
    return file;
  }

  async function saveStickerImage(bytes) {
    if (!isStickerPng(bytes)) throw new Error('이미지 형식을 확인해 주세요.');
    const id = createHash('sha256').update(bytes).digest('hex');
    await fs.mkdir(imageFolder, { recursive: true });
    const folder = await fs.realpath(imageFolder);
    if (!within(directory, folder)) throw new Error('이미지 소스는 작업 폴더에 있어야 해요.');
    const staging = path.join(folder, randomUUID() + '.pending');
    try {
      await fs.writeFile(staging, bytes, { flag: 'wx' });
      await fs.rename(staging, path.join(folder, id + '.png'));
    } finally {
      await fs.unlink(staging).catch(() => {});
    }
    return id;
  }

  async function load(preparedPlan) {
    const workflow = await readJson(path.join(directory, 'workflow.json'));
    const input = preparedPlan || workflow.miniPlan || workflow.capcutReview?.plan;
    if (!input || (!preparedPlan && workflow.stages?.production !== 'done')) return null;
    const manifest = await fs.realpath(input);
    if (!within(workspace, manifest)) throw new Error('작업 폴더에 있는 편집 소스가 필요합니다.');
    const raw = await fs.readFile(manifest);
    const plan = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    const base = path.dirname(manifest);
    const designPath = path.join(base, path.parse(manifest).name + '.design.json');
    const design = await readJson(designPath).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    const videoTop = design?.videoTop ?? 0;
    if (!Number.isInteger(videoTop) || videoTop < 0 || videoTop >= 1280 ||
        (design && (!Array.isArray(design.clips) || design.clips.length !== plan.clips.length ||
          !Array.isArray(design.layers) || design.layers.length > 60))) {
      throw new Error('분리된 디자인 소스의 설정을 확인해 주세요.');
    }
    const assets = new Map();
    async function asset(id, name, type) {
      const target = path.resolve(base, name);
      const generated = preparedPlan && (type === 'video/mp4' || type === 'audio/wav');
      const file = generated ? target : await fs.realpath(target);
      if (!within(base, file) || (!generated && !(await fs.stat(file)).isFile())) {
        throw new Error('편집 소스가 상품 폴더에 있어야 합니다.');
      }
      assets.set(id, { file, type });
      return '/mini/media/' + encodeURIComponent(id);
    }
    const fonts = {};
    const userFonts = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'Microsoft', 'Windows', 'Fonts');
    const windowsFonts = path.join(process.env.WINDIR || 'C:/Windows', 'Fonts');
    for (const [id, label, candidate, fallback] of [
      ['malgun', '맑은 고딕', path.join(windowsFonts, 'malgun.ttf')],
      ['malgun-bold', '맑은 고딕 Bold', path.join(windowsFonts, 'malgunbd.ttf')],
      ['gmarket', 'G마켓 산스 Bold', 'GmarketSansBold.otf', runtime.gmarket],
      ['kotra', '코트라 볼드체', 'KOTRA_BOLD.ttf', runtime.kotra],
      ['cafe24-one-pretty-night', '카페24 고운밤', 'Cafe24Oneprettynight-v2.0.ttf'],
      ['jalnan-2', '여기어때 잘난체 2', 'Jalnan2.otf'],
      ['nanum-pen', '나눔손글씨 펜', 'NanumPen.otf'],
    ]) {
      const candidates = path.isAbsolute(candidate) ? [candidate] :
        [path.join(userFonts, candidate), path.join(windowsFonts, candidate), fallback].filter(Boolean);
      let file;
      for (const entry of candidates) {
        file = await fs.realpath(entry).catch(() => null);
        if (file) break;
      }
      if (!file) continue;
      assets.set(id, { file, type: path.extname(file) === '.otf' ? 'font/otf' : 'font/ttf' });
      fonts[id] = { label, url: '/mini/media/' + id };
    }
    if (!Object.keys(fonts).length) throw new Error('사용 가능한 한글 글꼴을 찾지 못했습니다.');
    const font = preferred => Object.hasOwn(fonts, preferred) ? preferred : Object.keys(fonts)[0];
    const duration = seconds(plan.duration_ms);
    const cuts = [];
    for (const [index, clip] of plan.clips.entries()) {
      const id = 'v' + index;
      const url = await asset(id, design?.clips[index] ?? clip.file, 'video/mp4');
      cuts.push({ id, label: '컷 ' + (index + 1), in: 0, out: seconds(clip.duration_ms), url });
    }
    const graphics = [];
    const defaultDesign = [];
    for (const [index, layer] of (design?.layers ?? []).entries()) {
      const id = 'design' + index;
      const { label, x, y, width, height } = layer;
      if (typeof label !== 'string' || !Number.isInteger(width) || width < 1 || width > 720 ||
          !Number.isInteger(height) || height < 1 || height > 1280) {
        throw new Error('분리된 디자인 개체의 크기를 확인해 주세요.');
      }
      graphics.push({ id, label, width, height, stretch: layer.stretch === true,
        url: await asset(id, layer.file, 'image/png') });
      defaultDesign.push({ id, x, y });
    }
    const voice = plan.voice ? { url: await asset('voice', plan.voice, 'audio/wav'), duration } : null;
    const texts = [...plan.headers, ...plan.captions].map((item, index) => {
      const persistent = index < plan.headers.length;
      const kind = persistent ? item.layer : 4;
      return {
        label: persistent ? ({1:'상단 안내', 2:'배너', 3:'제목'}[kind] || '상단 문구') : '자막 ' + (index - plan.headers.length + 1),
        text: item.text, size: item.source_font?.size_px ?? ({1:24, 2:42, 3:66, 4:43}[kind] || 42),
        y: Number((item.center_y / 12.8).toFixed(2)), color: item.color,
        font: font(kind === 3 ? 'kotra' : 'gmarket'), style: kind === 4 ? 'glow' : 'plain',
        start: persistent ? 0 : seconds(item.start_ms), end: persistent ? duration : seconds(item.end_ms), persistent,
      };
    });
    const master = preparedPlan ? null : await asset('master', plan.master, 'video/mp4');
    const key = createHash('sha256').update(manifest).update(raw).digest('hex');
    const project = { key, name: plan.name, master, cuts, voice, texts, fonts, graphics, videoTop };
    let edit = { key, cuts: cuts.map(({ id, in: start, out }) => ({ id, in: start, out })), texts,
      audio: voice ? [{ at: 0, in: 0, out: duration, gain: 1 }] : [],
      color: { brightness: 1, contrast: 1, saturation: 1 } };
    const saved = await readJson(stateFile).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (saved?.key === key) { validate(saved, project); edit = saved; }
    else if (!preparedPlan) {
      const initial = await readJson(path.join(base, 'initial-edit.json'))
        .catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      if (initial?.key === key) { validate(initial, project); edit = initial; }
    }
    if (edit.design === undefined) {
      edit.design = defaultDesign;
      const cta = edit.texts.find(item => item.persistent && item.label === '상단 안내');
      if (cta && cta.text === design?.ctaText?.original) {
        cta.text = design.ctaText.text;
        if (cta.x === undefined) cta.x = design.ctaText.x;
      }
      validate(edit, project);
    }
    return { project, edit, assets, base, duration };
  }

  async function snsVideo(data) {
    const original = data.assets.get('master')?.file;
    const previous = await readJson(exportRecord).catch(error => {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
      throw error;
    });
    if (previous?.key === data.project.key && /^\d+\.mp4$/.test(previous.filename) &&
        Number.isFinite(previous.duration) && previous.duration > 0) {
      const file = await fs.realpath(path.join(exportFolder, previous.filename))
        .catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (file && within(exportFolder, file) && (await fs.stat(file)).isFile()) {
        return { file, duration: previous.duration, exported: true };
      }
    }
    if (!original) throw new Error('완성 MP4를 찾지 못했어요.');
    return { file: original, duration: data.duration, exported: false };
  }

  async function snsCaption(data) {
    const file = await fs.realpath(path.join(data.base, '업로드_문구.md'))
      .catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (file && within(data.base, file)) {
      const stat = await fs.stat(file);
      if (stat.isFile() && stat.size <= 64_000) {
        const saved = (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')
          .replace(/^#{1,6}[ \t]+/gm, '')
          .replace(/\[([^\]\r\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 · $2').trim();
        if (saved) return { caption: saved, captionNeedsReview: false };
      }
    }
    const [workflow, plan] = await Promise.all([
      readJson(path.join(directory, 'workflow.json')).catch(() => null),
      readJson(path.join(directory, 'production-plan.json')).catch(() => null),
    ]);
    const caption = formatPostCaption(plan, data.edit);
    return caption ? { caption, captionNeedsReview: false } : fallbackPostCaption(workflow?.draft, plan, data.edit);
  }

  async function storeSnsUpload(request, filename) {
    const size = Number(request.headers['content-length']);
    const limitMessage = '300MB 이하의 MP4 영상만 추가할 수 있어요.';
    if (!/^[^\\/:*?"<>|\x00-\x1f]{1,240}\.mp4$/i.test(filename ?? '') || size > maxSnsVideoBytes) {
      throw new Error(limitMessage);
    }
    await fs.mkdir(uploadFolder, { recursive: true });
    const folder = await fs.realpath(uploadFolder);
    if (!within(directory, folder)) throw new Error('SNS 영상 저장 폴더를 확인해 주세요.');
    const key = 'upload-' + randomUUID();
    const file = path.join(folder, key + '.mp4');
    let bytes = 0;
    const bounded = new Transform({
      transform(chunk, encoding, done) {
        bytes += chunk.length;
        if (bytes > maxSnsVideoBytes) done(new Error(limitMessage));
        else done(null, chunk);
      },
    });
    try {
      await pipeline(request, bounded, createWriteStream(file, { flags: 'wx' }));
      const probe = await execute(runtime.ffmpeg, ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file',
        '-f', 'mov', '-i', file, '-map', '0:v:0',
        '-frames:v', '1', '-an', '-f', 'null', '-'], { windowsHide: true, timeout: 20_000 })
        .catch(() => { throw new Error('MP4 영상이나 FFmpeg 설정을 확인해 주세요.'); });
      const match = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probe.stderr);
      const duration = match && Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      if (!/\bInput #0, mov,mp4,/.test(probe.stderr) || !(duration > 0)) {
        throw new Error('재생할 수 있는 MP4 영상을 선택해 주세요.');
      }
      await fs.writeFile(path.join(folder, key + '.json'), JSON.stringify({ filename, duration }), { flag: 'wx' });
      return key;
    } catch (error) {
      await fs.unlink(file).catch(() => {});
      throw error;
    }
  }

  async function snsSource(uploadKey) {
    if (uploadKey) {
      if (!uploadIdPattern.test(uploadKey)) throw new Error('추가한 SNS 영상을 다시 선택해 주세요.');
      const file = await fs.realpath(path.join(uploadFolder, uploadKey + '.mp4'));
      const meta = await readJson(path.join(uploadFolder, uploadKey + '.json'));
      if (!within(uploadFolder, file)) throw new Error('SNS 영상 저장 폴더를 확인해 주세요.');
      const { draft: caption, updatedAt: captionUpdatedAt } = await captions.read(uploadKey);
      return { ...meta, key: uploadKey, file, caption, captionUpdatedAt, uploaded: true, exported: false };
    }
    const data = await load();
    if (!data) return null;
    const video = await snsVideo(data);
    return { ...video, key: data.project.key, filename: path.basename(video.file), ...await snsCaption(data) };
  }

  const serve = async (request, response, origin) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const address = new URL(request.url, origin);
      const url = address.pathname;
      if (request.method === 'GET' && url === '/mini/editor.js') {
        return await serveFile(request, response, path.join(__dirname, 'mini-editor.js'), 'text/javascript; charset=utf-8');
      }
      const effect = /^\/mini\/effect\/(sfx-\d{2})$/.exec(url);
      if (request.method === 'GET' && effect) {
        const file = await effectFile(effect[1]);
        return await serveFile(request, response, file, 'audio/mpeg');
      }
      if (request.method === 'GET' && url === '/mini/sns.js') {
        return await serveFile(request, response, path.join(__dirname, 'sns-publish.js'), 'text/javascript; charset=utf-8');
      }
      const sns = url === '/mini/sns' || url.startsWith('/mini/sns/');
      const folder = url === '/mini/export-folder' || url === '/mini/open-export-folder';
      if ((sns || folder) && (request.headers.host !== new URL(origin).host || request.headers['sec-fetch-site'] === 'cross-site')) {
        response.writeHead(403).end(); return;
      }
      const expectedType = url === '/mini/image-upload' ? 'image/png' :
        url === '/mini/sns/upload' ? 'video/mp4' : 'application/json';
      if (request.method === 'POST' && (request.headers.origin !== origin ||
          String(request.headers['content-type']).split(';', 1)[0].trim().toLowerCase() !== expectedType)) {
        response.writeHead(403).end(); return;
      }
      if (request.method === 'POST' && url === '/mini/sns/upload') {
        const key = await storeSnsUpload(request, address.searchParams.get('filename'));
        response.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ key }));
        return;
      }
      if (sns && url.startsWith('/mini/sns/auto/')) {
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        const action = url.slice('/mini/sns/auto/'.length);
        let result;
        if (request.method === 'GET' && action === 'accounts') result = await publisher.currentAccounts();
        else if (request.method === 'GET' && action === 'tiktok') result = await publisher.tiktok(address.searchParams.get('id') ?? '');
        else if (request.method === 'GET' && action === 'status') {
          result = await publisher.history(address.searchParams.get('project'));
        } else if (request.method === 'POST' && action === 'disconnect') {
          result = await publisher.disconnect();
        } else if (action === 'caption-connection' && ['GET', 'POST'].includes(request.method)) {
          result = await captions.connection(request.method === 'POST');
        } else if (request.method === 'GET' && action === 'caption') {
          const key = address.searchParams.get('upload');
          if (!uploadIdPattern.test(key ?? '')) throw new Error('직접 추가한 MP4를 선택해 주세요.');
          const video = await snsSource(key);
          result = { draft: video.caption, updatedAt: video.captionUpdatedAt };
        } else if (request.method === 'POST' && ['connect', 'publish', 'schedule-update', 'schedule-delete', 'published-hide', 'caption'].includes(action)) {
          const body = JSON.parse((await readBody(request, 32_000, '게시 요청 내용을 확인해 주세요.')).toString('utf8'));
          if (!body || typeof body !== 'object') throw new Error('SNS 요청 내용을 확인해 주세요.');
          if (action === 'connect') result = { connected: true, accounts: await publisher.connect(body.key) };
          else if (action === 'published-hide') {
            await publisher.hidePublished(body.id);
            result = { id: body.id };
          }
          else if (action === 'schedule-update' || action === 'schedule-delete') {
            await publisher.manageSchedule(body, action === 'schedule-delete');
            result = { id: body.id };
          } else if (action === 'caption') {
            if (!uploadIdPattern.test(body.key ?? '')) throw new Error('직접 추가한 MP4를 선택해 주세요.');
            result = await captions.create(await snsSource(body.key));
          } else {
            const id = await publisher.enqueue(body, async (key, filename) => {
              const video = await snsSource(uploadIdPattern.test(key) ? key : null);
              if (!video || video.key !== key || video.filename !== filename) {
                throw new Error('게시할 MP4를 다시 선택해 주세요.');
              }
              return video;
            });
            result = { id };
            response.statusCode = 202;
          }
        } else {
          response.writeHead(404).end(); return;
        }
        response.end(JSON.stringify(result));
        return;
      }
      if (request.method === 'GET' && (url === '/mini/sns' || url === '/mini/sns/video')) {
        const query = address.searchParams;
        const uploadKey = query.get('upload');
        const video = await snsSource(uploadKey);
        if (!video) { response.writeHead(404).end(); return; }
        const { filename } = video;
        if (url === '/mini/sns/video') {
          if (query.get('file') !== filename || query.get('project') !== video.key) {
            response.writeHead(409).end();
            return;
          }
          if (query.has('download')) {
            response.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(filename).replace(/'/g, '%27'));
          }
          return await serveFile(request, response, video.file, 'video/mp4');
        }
        const { size } = await fs.stat(video.file);
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.end(JSON.stringify({ key: video.key, filename, path: video.file, duration: video.duration, size,
          exported: video.exported, caption: video.caption,
          captionNeedsReview: video.captionNeedsReview === true, uploaded: video.uploaded === true }));
        return;
      }
      if (request.method === 'GET' && url === '/mini/export-folder') {
        const directoryPath = await fs.realpath(exportFolder).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (directoryPath && !within(directory, directoryPath)) throw new Error('편집결과 폴더 경로를 확인해 주세요.');
        const entries = directoryPath ? await fs.readdir(directoryPath, { withFileTypes: true }) : [];
        const files = entries.filter(entry => entry.isFile() && /^[0-9]+\.mp4$/.test(entry.name))
          .map(entry => entry.name).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify({ files }));
        return;
      }
      const data = await load();
      if (request.method === 'POST' && url === '/mini/open-export-folder') {
        await fs.mkdir(exportFolder, { recursive: true });
        const folder = await fs.realpath(exportFolder);
        if (!within(directory, folder)) throw new Error('편집결과 폴더 경로를 확인해 주세요.');
        if (process.platform !== 'win32') throw new Error('폴더 열기는 Windows 편집기에서 사용할 수 있어요.');
        await new Promise((resolve, reject) => {
          const explorer = spawn('explorer.exe', [folder], { detached: true, stdio: 'ignore' });
          explorer.once('error', reject);
          explorer.once('spawn', () => { explorer.unref(); resolve(); });
        });
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.end(JSON.stringify({ opened: true }));
        return;
      }
      if (request.method === 'POST' && url === '/mini/image-upload' && data) {
        const bytes = await readBody(request, maxImageBytes, '이미지는 20MB 이하로 추가해 주세요.');
        const id = await saveStickerImage(bytes);
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.end(JSON.stringify({ id }));
        return;
      }
      const image = /^\/mini\/image\/([a-f0-9]{64})$/.exec(url);
      if (request.method === 'GET' && image && data) {
        response.setHeader('X-Content-Type-Options', 'nosniff');
        return await serveFile(request, response, await stickerImageFile(image[1]), 'image/png');
      }
      if (request.method === 'GET' && url === '/mini/project') {
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        if (data) data.project.effects = await effectLibrary();
        response.end(JSON.stringify(data ? { project: data.project, edit: data.edit } : null)); return;
      }
      if (request.method === 'GET' && url.startsWith('/mini/media/')) {
        const asset = data?.assets.get(decodeURIComponent(url.slice('/mini/media/'.length)));
        if (asset) return await serveFile(request, response, asset.file, asset.type);
      }
      if (request.method === 'GET' && /^\/mini\/export\/[0-9-]+\.mp4$/.test(url)) {
        const filename = path.basename(url);
        response.setHeader('Content-Disposition', `attachment; filename="LALA-${filename}"`);
        return await serveFile(request, response, path.join(exportFolder, filename), 'video/mp4');
      }
      if (request.method === 'POST' && ['/mini/save', '/mini/export'].includes(url) && data) {
        const body = await readBody(request, 150_000, '편집 데이터가 너무 큽니다.');
        const edit = JSON.parse(body.toString('utf8'));
        validate(edit, data.project);
        const uploaded = new Set((edit.stickers ?? []).filter(item => item.shape === 'image').map(item => item.imageId));
        const imageFiles = await Promise.all([...uploaded].map(async id => [id, await stickerImageFile(id)]));
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        if (url === '/mini/save') {
          const staging = stateFile + '.' + randomUUID();
          await fs.writeFile(staging, JSON.stringify(edit, null, 2));
          await fs.rename(staging, stateFile);
          response.end('{"ok":true}');
          return;
        }
        if (exporting) throw new Error('이미 MP4를 내보내고 있어요.');
        exporting = true;
        const filename = Date.now() + '.mp4';
        const job = path.join(directory, 'mini-render-' + randomUUID() + '.json');
        try {
          await fs.mkdir(exportFolder, { recursive: true });
          const effectIds = new Set((edit.effects ?? []).map(clip => clip.id));
          const effectFiles = await Promise.all([...effectIds].map(async id => [id, await effectFile(id)
            .catch(() => { throw new Error('효과음 파일을 찾지 못했어요. 효과음 목록을 확인해 주세요.'); })]));
          const files = Object.fromEntries([...data.assets].map(([id, source]) => [id, source.file]).concat(imageFiles, effectFiles));
          await fs.writeFile(job, JSON.stringify({ edit, files, graphics: data.project.graphics,
            videoTop: data.project.videoTop, output: path.join(exportFolder, filename),
            ffmpeg: runtime.ffmpeg }));
          try {
            await execute(runtime.python, ['-B', path.join(__dirname, 'mini-render.py'), job],
                          { windowsHide: true, timeout: 180_000 });
          } catch (error) {
            console.error(error.stderr || error.message);
            throw new Error('MP4를 만들지 못했어요. 타임라인과 편집 소스를 확인해 주세요.');
          }
          const duration = edit.cuts.reduce((frames, cut) =>
            frames + Math.max(1, Math.round((cut.out - cut.in) * 30)), 0) / 30;
          const record = exportRecord + '.' + randomUUID();
          try {
            await fs.writeFile(record, JSON.stringify({ key: data.project.key, filename, duration }), { flag: 'wx' });
            await fs.rename(record, exportRecord);
          } catch (error) {
            console.error('SNS 내보내기 기록:', error.message);
            await fs.unlink(record).catch(() => {});
          }
          response.end(JSON.stringify({ url: '/mini/export/' + filename }));
        } finally {
          exporting = false;
          await fs.unlink(job).catch(() => {});
        }
        return;
      }
      response.writeHead(404).end();
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(); return; }
      response.writeHead(error.code === 'ENOENT' ? 404 : 400, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ message: error.code === 'ENOENT' ? '편집 소스를 찾지 못했어요.' : error.message }));
    }
  };
  serve.load = load;
  serve.startSns = () => {
    const tick = () => publisher.tick().catch(() => {});
    tick();
    setInterval(tick, 4_000).unref();
  };
  return serve;
}

module.exports = { miniEditor, readBody, readJson, within, validate };
