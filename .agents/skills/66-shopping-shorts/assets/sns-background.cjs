const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');

const platforms = ['instagram', 'tiktok'];
const terminal = new Set(['published', 'failed', 'review', 'deleted']);
const options = ['allow_comment', 'allow_duet', 'allow_stitch'];
const api = 'https://zernio.com/api/v1';
const maxBytes = 300_000_000;
const scheduleLead = 60_000;
const scheduleSubmitLead = 30_000;
const cleanId = /^[a-z\d_-]{1,100}$/i;

function windowsSecret(text, decrypt) {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$value = [Console]::In.ReadToEnd()
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
if (` + (decrypt ? '$true' : '$false') + String.raw`) {
  $clear = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($value), $null, $scope)
  [Console]::Write([Text.Encoding]::UTF8.GetString($clear))
} else {
  $cipher = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($value), $null, $scope)
  [Console]::Write([Convert]::ToBase64String($cipher))
}`;
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Windows 사용자 계정에서 연결 키를 열거나 저장하지 못했어요.'));
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { child.kill(); fail(); }, 8_000);
    let result = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { result += chunk; });
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 || !result) fail();
      else resolve(result);
    });
    child.stdin.end(text);
  });
}

async function saveJson(file, value) {
  const staging = file + '.' + randomUUID();
  try {
    await fs.writeFile(staging, JSON.stringify(value, null, 2), { flag: 'wx' });
    await fs.rename(staging, file);
  } finally {
    await fs.unlink(staging).catch(() => {});
  }
}

const readJson = async (file, fallback) => {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function request(key, route, { body, method = body ? 'POST' : 'GET', idempotency, seconds = 20 } = {}) {
  const headers = { Authorization: 'Bearer ' + key };
  if (body) headers['Content-Type'] = 'application/json';
  if (idempotency) headers['Idempotency-Key'] = idempotency;
  const response = await fetch(api + route, {
    method, headers, body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(seconds * 1000), redirect: 'error',
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const message = response.status === 401 ? 'Zernio API 키를 확인해 주세요.' :
      response.status === 403 ? '계정 연결 상태와 API 키의 게시 권한을 확인해 주세요.' :
      response.status === 429 ? 'SNS 서비스의 요청 한도에 도달했어요.' :
      'Zernio가 요청을 처리하지 못했어요. 대시보드에서 상태를 확인해 주세요.';
    throw Object.assign(new Error(message), { status: response.status });
  }
  if (response.status === 204 || method === 'DELETE') return result ?? {};
  if (!result) throw new Error('SNS 서비스 응답을 확인하지 못했어요.');
  return result;
}

async function listAccounts(key, call) {
  const result = await call(key, '/accounts?status=connected&excludeHidden=true&platforms=instagram,tiktok');
  if (!Array.isArray(result.accounts)) throw new Error('연결된 SNS 계정을 읽지 못했어요.');
  return result.accounts.filter(account => platforms.includes(account.platform) &&
    typeof account._id === 'string' && cleanId.test(account._id) && account.enabled !== false && !account.isSandbox)
    .map(account => ({ id: account._id, platform: account.platform,
      name: account.username || account.displayName || account._id }));
}

async function creatorInfo(key, id, call) {
  const result = await call(key, '/accounts/' + encodeURIComponent(id) + '/tiktok/creator-info?mediaType=video');
  if (!result.creator || !Array.isArray(result.privacyLevels) || !Array.isArray(result.commercialContentTypes)) {
    throw new Error('TikTok 계정의 게시 설정을 확인하지 못했어요.');
  }
  return { name: result.creator.nickname, canPost: result.creator.canPostMore === true,
    privacy: result.privacyLevels.map(item => item.value),
    commercial: result.commercialContentTypes.map(item => item.value),
    maxDuration: result.postingLimits?.maxVideoDurationSec,
    interactions: Object.fromEntries(options.map(option => [option,
      result.postingLimits?.interactionSettings?.[option]?.enabled === true])) };
}

function allowedUrl(value, domain) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        (url.hostname === domain || url.hostname.endsWith('.' + domain))) return url;
  } catch { /* Invalid URL. */ }
  return null;
}

async function upload(key, bytes, call, put) {
  const result = await call(key, '/media/presign', {
    body: { filename: 'shorts-' + randomUUID() + '.mp4', contentType: 'video/mp4', size: bytes.length },
  });
  const from = allowedUrl(result.uploadUrl, 'r2.cloudflarestorage.com');
  const to = allowedUrl(result.publicUrl, 'media.zernio.com');
  if (!from || !to || !to.pathname.startsWith('/temp/')) {
    throw new Error('SNS 임시 영상 저장 주소를 확인하지 못했어요.');
  }
  const response = await put(from, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' },
    body: bytes, signal: AbortSignal.timeout(120_000), redirect: 'error' });
  if (!response.ok) throw new Error('SNS에 영상 파일을 전송하지 못했어요.');
  return to.href;
}

function applyStatus(job, response) {
  const post = response.post;
  if (!post || !cleanId.test(post._id ?? '')) throw new Error('게시 요청 번호를 확인하지 못했어요.');
  job.postId = post._id;
  for (const target of job.targets) {
    const status = post.platforms?.find(item => item.platform === target.platform);
    if (status?.status === 'published' && !status.platformSpecificData?.isDraft) {
      target.status = 'published';
      target.url = allowedUrl(status.platformPostUrl, target.platform + '.com')?.href;
      delete target.message;
    } else if (status?.status === 'failed' || status?.status === 'cancelled' ||
               post.status === 'failed' || post.status === 'cancelled') {
      target.status = 'failed';
      target.message = '플랫폼에서 게시를 거절했어요. Zernio 게시 내역에서 이유를 확인해 주세요.';
    } else if (!terminal.has(target.status)) {
      target.status = job.scheduledFor && post.status === 'scheduled' ? 'scheduled' : 'publishing';
    }
  }
}

function scheduledTime(value) {
  const time = typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ?
    Date.parse(value) : NaN;
  if (!Number.isFinite(time) || time < Date.now() + scheduleLead) {
    throw new Error('예약 시간은 현재보다 최소 1분 뒤로 선택해 주세요.');
  }
  return new Date(time).toISOString();
}

function canManage(job) {
  return Boolean(job?.postId && Date.parse(job.scheduledFor) >= Date.now() + scheduleSubmitLead &&
    job.targets.every(target => target.status === 'scheduled'));
}

function snsBackground(directory, keyFile, deps = {}) {
  const jobsFile = path.join(directory, 'sns-posts.json');
  const call = deps.request ?? request;
  const protect = deps.protect ?? windowsSecret;
  const put = deps.put ?? fetch;
  let working = false;
  let accepting = false;
  let changingConnection = false;

  async function connection() {
    const saved = await readJson(keyFile, null);
    if (!saved?.sealed) return null;
    return protect(saved.sealed, true);
  }

  async function connect(key) {
    if (typeof key !== 'string' || !/^[!-~]{12,300}$/.test(key)) {
      throw new Error('Zernio API 키를 확인해 주세요.');
    }
    if (changingConnection) throw new Error('계정 연결 설정을 변경하고 있어요. 잠시 후 다시 시도해 주세요.');
    changingConnection = true;
    try {
      const accounts = await listAccounts(key, call);
      await fs.mkdir(path.dirname(keyFile), { recursive: true });
      await saveJson(keyFile, { sealed: await protect(key, false) });
      return accounts;
    } finally {
      changingConnection = false;
    }
  }

  async function disconnect() {
    if (changingConnection) throw new Error('계정 연결 설정을 변경하고 있어요. 잠시 후 다시 시도해 주세요.');
    changingConnection = true;
    try {
      await fs.rm(keyFile, { force: true });
      return { connected: false, accounts: [] };
    } catch {
      throw new Error('저장된 API 키를 지우지 못했어요. 잠시 후 다시 시도해 주세요.');
    } finally {
      changingConnection = false;
    }
  }

  async function currentAccounts() {
    const key = await connection();
    return { connected: Boolean(key), accounts: key ? await listAccounts(key, call) : [] };
  }

  async function tiktok(id) {
    const key = await connection();
    if (!key || !cleanId.test(id) || !(await listAccounts(key, call)).some(item => item.id === id && item.platform === 'tiktok')) {
      throw new Error('연결된 TikTok 계정을 선택해 주세요.');
    }
    return creatorInfo(key, id, call);
  }

  async function validateTikTok(key, channel, settings, duration) {
    const info = await creatorInfo(key, channel, call);
    if (!info.canPost || (info.maxDuration && duration > info.maxDuration)) {
      throw new Error('현재 이 TikTok 계정에서 해당 길이의 영상을 게시할 수 없어요.');
    }
    if (!info.privacy.includes(settings?.privacy) || !info.commercial.includes(settings?.commercial)) {
      throw new Error('TikTok의 공개 범위와 상업 콘텐츠 표시를 다시 선택해 주세요.');
    }
    if (settings.commercial === 'brand_content' && settings.privacy === 'SELF_ONLY') {
      throw new Error('TikTok 브랜드 협업 영상은 나만 보기로 게시할 수 없어요.');
    }
    return { privacy_level: settings.privacy, commercialContentType: settings.commercial,
      content_preview_confirmed: true, express_consent_given: true,
      video_made_with_ai: settings.ai === true,
      ...Object.fromEntries(options.map(option => [option, info.interactions[option] && settings[option] === true])) };
  }

  async function enqueue(body, getVideo) {
    if (accepting || working) throw new Error('다른 게시 요청을 처리하고 있어요.');
    accepting = true;
    try {
      const scheduledFor = body.scheduledFor == null ? undefined : scheduledTime(body.scheduledFor);
      if (body.confirm !== true || typeof body.caption !== 'string' || body.caption.length > 2200 ||
          !Array.isArray(body.accounts) || !body.accounts.length || body.accounts.length > 2 ||
          new Set(body.accounts).size !== body.accounts.length || body.accounts.some(id => typeof id !== 'string' || !cleanId.test(id))) {
        throw new Error('게시할 계정, 문구와 확인 항목을 확인해 주세요.');
      }
      const key = await connection();
      if (!key) throw new Error('SNS 계정을 먼저 연결해 주세요.');
      const accounts = await listAccounts(key, call);
      const selected = accounts.filter(account => body.accounts.includes(account.id));
      if (selected.length !== body.accounts.length || new Set(selected.map(account => account.platform)).size !== selected.length) {
        throw new Error('Instagram과 TikTok에서 각각 한 계정을 선택할 수 있어요.');
      }
      const video = await getVideo(body.projectKey, body.filename);
      const size = (await fs.stat(video.file)).size;
      if (size <= 0 || size > maxBytes) throw new Error('300MB 이하의 완성 MP4를 선택해 주세요.');
      if (selected.some(account => account.platform === 'instagram') && video.duration > 90) {
        throw new Error('Instagram 릴스용 MP4는 90초 이내로 내보내 주세요.');
      }
      const tt = selected.find(item => item.platform === 'tiktok');
      const ig = selected.find(item => item.platform === 'instagram');
      if (tt && body.tiktokConsent !== true) throw new Error('TikTok 게시 동의를 확인해 주세요.');
      const ttSettings = tt ? await validateTikTok(key, tt.id, body.tiktok, video.duration) : undefined;
      const digest = hash(await fs.readFile(video.file));
      const jobs = await readJson(jobsFile, []);
      if (jobs.some(job => job.digest === digest && job.targets.some(target =>
        !['failed', 'deleted'].includes(target.status) && selected.some(account => account.id === target.id)))) {
        throw new Error('같은 MP4의 게시 요청이 이미 있어요. 아래 결과를 확인해 주세요.');
      }
      const job = { id: randomUUID(), projectKey: body.projectKey, file: video.file, digest,
        filename: video.filename ?? path.basename(video.file), caption: body.caption.trim(), created: Date.now(), scheduledFor,
        targets: selected.map(item => ({ ...item, status: 'queued' })), ttSettings,
        instagram: ig ? { isPaidPartnership: body.instagramPaid === true, isAiGenerated: body.instagramAi === true } : undefined };
      jobs.push(job);
      await saveJson(jobsFile, jobs);
      return job.id;
    } finally {
      accepting = false;
    }
  }

  async function manageSchedule(body, remove) {
    if (accepting || working) throw new Error('다른 게시 요청을 처리하고 있어요. 잠시 후 다시 시도해 주세요.');
    accepting = true;
    try {
      const scheduledFor = remove ? undefined : scheduledTime(body.scheduledFor);
      if (!remove && (typeof body.caption !== 'string' || body.caption.length > 2200)) {
        throw new Error('게시 문구를 2,200자 이내로 입력해 주세요.');
      }
      const jobs = await readJson(jobsFile, []);
      const job = jobs.find(item => item.id === body.id);
      if (remove && job?.targets.every(target => target.status === 'deleted')) return;
      if (!canManage(job)) throw new Error('예약이 임박했거나 이미 처리됐어요. Zernio에서 상태를 확인해 주세요.');
      const key = await connection();
      if (!key) throw new Error('SNS 계정을 먼저 연결해 주세요.');
      const route = '/posts/' + encodeURIComponent(job.postId);
      const { post } = await call(key, route);
      if (post?._id !== job.postId || post.status !== 'scheduled' ||
          Date.parse(post.scheduledFor) < Date.now() + scheduleSubmitLead || !Number.isFinite(Date.parse(post.scheduledFor)) ||
          !job.targets.every(target => post.platforms?.some(item => item.platform === target.platform && item.status === 'pending'))) {
        throw new Error('Zernio에서 수정할 수 있는 예약 상태인지 확인해 주세요.');
      }
      if (remove) {
        await call(key, route, { method: 'DELETE' });
        for (const target of job.targets) target.status = 'deleted';
      } else {
        const content = body.caption.trim();
        const updated = await call(key, route, {
          method: 'PUT', body: { content, scheduledFor: scheduledTime(scheduledFor), timezone: 'UTC' },
        });
        if (updated.post?._id !== job.postId || updated.post.status !== 'scheduled' ||
            Date.parse(updated.post.scheduledFor) !== Date.parse(scheduledFor)) {
          throw new Error('변경된 예약을 확인하지 못했어요. Zernio에서 확인해 주세요.');
        }
        job.caption = content;
        job.scheduledFor = scheduledFor;
        applyStatus(job, updated);
        job.nextCheck = nextStatusCheck(job, Date.parse(scheduledFor));
      }
      await saveJson(jobsFile, jobs);
    } finally {
      accepting = false;
    }
  }

  async function tick() {
    if (working || accepting) return;
    working = true;
    try {
      const jobs = await readJson(jobsFile, []);
      const job = jobs.find(item => item.targets.some(target => !terminal.has(target.status)) &&
        (!item.nextCheck || item.nextCheck <= Date.now()));
      if (!job) return;
      const saved = await readJson(keyFile, null);
      if (!saved?.sealed) return;
      const key = await protect(saved.sealed, true);
      const scheduledTime = Date.parse(job.scheduledFor);
      try {
        if (job.postId) {
          applyStatus(job, await call(key, '/posts/' + encodeURIComponent(job.postId)));
          job.nextCheck = nextStatusCheck(job, scheduledTime);
        } else {
          if (scheduledTime < Date.now() + scheduleSubmitLead) {
            throw Object.assign(new Error('예약 시간이 너무 가까워졌어요.'), { scheduleExpired: true });
          }
          if (!job.mediaUrl) {
            const stat = await fs.stat(job.file);
            if (stat.size <= 0 || stat.size > maxBytes) {
              throw new Error('게시 요청 이후 MP4가 변경되었어요.');
            }
            const bytes = await fs.readFile(job.file);
            if (hash(bytes) !== job.digest) throw new Error('게시 요청 이후 MP4가 변경되었어요.');
            if ((await readJson(keyFile, null))?.sealed !== saved.sealed) return;
            job.mediaUrl = await upload(key, bytes, call, put);
          }
          if ((await readJson(keyFile, null))?.sealed !== saved.sealed) return;
          if (scheduledTime < Date.now() + scheduleSubmitLead) {
            throw Object.assign(new Error('예약 시간이 너무 가까워졌어요.'), { scheduleExpired: true });
          }
          job.submittedAt ??= Date.now();
          for (const target of job.targets) target.status = 'publishing';
          await saveJson(jobsFile, jobs);
          if (Date.now() - job.submittedAt > 30 * 60_000) {
            throw new Error('게시 응답이 지연되어 Zernio에서 게시 여부를 확인해야 해요.');
          }
          const timing = job.scheduledFor ? { scheduledFor: job.scheduledFor, timezone: 'UTC' } : { publishNow: true };
          const body = { content: job.caption, ...timing,
            mediaItems: [{ type: 'video', url: job.mediaUrl }],
            platforms: job.targets.map(target => ({ platform: target.platform, accountId: target.id,
              ...(target.platform === 'instagram' ? { platformSpecificData: job.instagram } : {}) })),
            ...(job.ttSettings ? { tiktokSettings: job.ttSettings } : {}) };
          if ((await readJson(keyFile, null))?.sealed !== saved.sealed) return;
          if (scheduledTime < Date.now() + scheduleSubmitLead) {
            throw Object.assign(new Error('예약 시간이 너무 가까워졌어요.'), { scheduleExpired: true });
          }
          applyStatus(job, await call(key, '/posts', { body, idempotency: job.id, seconds: 75 }));
          job.nextCheck = nextStatusCheck(job, scheduledTime);
        }
      } catch (error) {
        if (error.scheduleExpired) {
          for (const target of job.targets.filter(target => !terminal.has(target.status))) {
            target.status = job.submittedAt ? 'review' : 'failed';
            target.message = job.submittedAt ?
              '예약 시간이 가까워졌어요. Zernio에서 기존 예약 여부를 확인해 주세요.' :
              '예약 시간이 가까워져 등록하지 않았어요. 새 예약 시간으로 다시 시도해 주세요.';
          }
        } else if (job.postId && Date.now() - (scheduledTime || job.created) < 24 * 60 * 60_000) {
          job.nextCheck = Date.now() + 60_000;
        } else if (job.submittedAt && !error.status && Date.now() - job.submittedAt < 29 * 60_000) {
          job.nextCheck = Date.now() + 35_000;
        } else {
          const uncertain = Boolean(job.postId || job.submittedAt && (!error.status || error.status === 409 || error.status >= 500));
          for (const target of job.targets.filter(target => !terminal.has(target.status))) {
            target.status = uncertain ? 'review' : 'failed';
            target.message = uncertain ? 'Zernio 대시보드에서 게시 여부를 확인해 주세요.' :
              '전송에 실패했어요. 계정 연결과 영상 파일을 확인해 주세요.';
          }
        }
      }
      await saveJson(jobsFile, jobs);
    } finally {
      working = false;
    }
  }

  function nextStatusCheck(job, scheduledTime) {
    const now = Date.now();
    if (scheduledTime > now) return Math.min(scheduledTime + 10_000, now + 60 * 60_000);
    return now + (now - (scheduledTime || job.created) > 300_000 ? 120_000 : 12_000);
  }

  async function hidePublished(id) {
    if (accepting || working) throw new Error('게시 내역을 처리하고 있어요. 잠시 후 다시 시도해 주세요.');
    accepting = true;
    try {
      const jobs = await readJson(jobsFile, []);
      const job = jobs.find(item => item.id === id);
      if (!job?.targets.some(target => target.status === 'published')) {
        throw new Error('게시 완료 항목을 찾지 못했어요.');
      }
      const hidden = job.hiddenPublishedPlatforms ?? [];
      const published = job.targets.filter(target => target.status === 'published').map(target => target.platform);
      if (published.every(platform => hidden.includes(platform))) return;
      job.hiddenPublishedPlatforms = [...new Set([...hidden, ...published])];
      await saveJson(jobsFile, jobs);
    } finally {
      accepting = false;
    }
  }

  async function history(projectKey) {
    const jobs = await readJson(jobsFile, []);
    const matching = jobs.filter(item => !projectKey || item.projectKey === projectKey).reverse().flatMap(job => {
      if (!job.hiddenPublishedPlatforms?.length) return [job];
      const targets = job.targets.filter(target => target.status !== 'published' ||
        !job.hiddenPublishedPlatforms.includes(target.platform));
      return targets.length ? [{ ...job, targets }] : [];
    });
    const scheduled = matching.filter(job => job.targets.some(target => target.status === 'scheduled'));
    const recent = matching.filter(job => !scheduled.includes(job)).slice(0, 8);
    return [...scheduled, ...recent].map(job => ({
      id: job.id, projectKey: job.projectKey, filename: job.filename, targets: job.targets, scheduledFor: job.scheduledFor,
      ...(canManage(job) ? { editable: true, caption: job.caption } : {}),
    }));
  }

  return { connect, disconnect, currentAccounts, tiktok, enqueue, tick, history, manageSchedule, hidePublished };
}

module.exports = { snsBackground, maxBytes };
