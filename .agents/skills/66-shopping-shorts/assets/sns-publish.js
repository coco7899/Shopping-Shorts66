(() => {
  const get = name => document.getElementById('sns-' + name);
  const caption = get('caption');
  const toggle = get('toggle');
  const panelBody = get('body');
  const editedCaptions = new Map();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let editorKey;
  let uploadedKey;
  let useUpload = false;
  try {
    uploadedKey = sessionStorage.getItem('sns-upload-key');
    useUpload = Boolean(uploadedKey && sessionStorage.getItem('sns-use-upload') === 'true');
  } catch { /* 업로드한 영상은 현재 화면에서 사용할 수 있다. */ }
  let projectKey;
  let checkingEditorVideo = false;
  let serverCaption;
  let serverCaptionNeedsReview;
  let uploading = false;
  let activeJobId;
  let requestId = 0;
  let creatorRequest = 0;
  let filename;
  let sending = false;
  let hasSavedKey;
  let changingConnection = false;
  let creator;
  let historyMarkup;
  let editingId;
  let managing = false;
  const hidingPublished = new Set();
  let generating = false;
  let captionConnection;
  let checkingCaptionConnection = false;
  let connectingCaptionKey;
  let checkingDraft = false;
  const draftRequests = new Map();
  const newDrafts = new Map();
  const interactions = { allow_comment: 'allow-comment', allow_duet: 'allow-duet', allow_stitch: 'allow-stitch' };
  const statusLabels = { queued: '전송 대기', publishing: '게시 처리 중', scheduled: '예약 완료', published: '게시 완료',
    failed: '게시 실패', review: '게시 여부 확인 필요', deleted: '예약 삭제됨' };
  const privacyLabels = { PUBLIC_TO_EVERYONE: '전체 공개', MUTUAL_FOLLOW_FRIENDS: '맞팔 친구',
    FOLLOWER_OF_CREATOR: '팔로워', SELF_ONLY: '나만 보기' };
  const commercialLabels = { none: '해당 없음', brand_organic: '내 브랜드 홍보', brand_content: '광고·제휴 / 브랜드 협업' };
  const platformLabels = { instagram: 'Instagram', tiktok: 'TikTok' };

  async function api(action, body) {
    const response = await fetch('/mini/sns/auto/' + action, {
      cache: 'no-store',
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || result === null) throw new Error(result?.message || 'SNS 연결을 확인하지 못했어요.');
    return result;
  }

  function normalizeClock(value) {
    const match = /^(\d{1,2}):?(\d{2})$/.exec(value.trim());
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return '';
    return match[1].padStart(2, '0') + ':' + match[2];
  }

  function localDateTime(date) {
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  }

  function reservationTime(prefix) {
    const date = get(prefix + '-date').value;
    const clock = normalizeClock(get(prefix + '-time').value);
    if (!date || !clock) return null;
    const local = date + 'T' + clock;
    const result = new Date(local);
    return Number.isFinite(result.getTime()) && localDateTime(result) === local ? result : null;
  }

  function syncClock(prefix) {
    const field = get(prefix + '-time');
    const clock = normalizeClock(field.value);
    field.setCustomValidity(field.value && !clock ? '24시간제로 입력해 주세요. 예: 18:30 또는 1830' : '');
    for (const button of document.querySelectorAll('[data-sns-clock="' + prefix + '"] button')) {
      button.setAttribute('aria-pressed', String(button.dataset.time === clock));
    }
  }

  for (const group of document.querySelectorAll('[data-sns-clock]')) {
    const prefix = group.dataset.snsClock;
    const field = get(prefix + '-time');
    get(prefix + '-note').textContent = '24시간제 · 예: 18:30 또는 1830 · ' + timeZone + ' · 현재보다 최소 1분 뒤';
    get(prefix + '-date').addEventListener('input', updateButton);
    field.addEventListener('input', () => {
      syncClock(prefix);
      updateButton();
    });
    field.addEventListener('blur', () => {
      field.value = normalizeClock(field.value) || field.value;
    });
    for (const button of group.querySelectorAll('button')) {
      button.addEventListener('click', () => {
        field.value = button.dataset.time;
        syncClock(prefix);
        updateButton();
      });
    }
  }

  function updateButton() {
    get('generate-caption').hidden = !useUpload;
    get('generate-caption').disabled = generating || uploading || !filename || Boolean(connectingCaptionKey);
    get('caption-connect').hidden = !useUpload || !filename ||
      !['disconnected', 'connecting'].includes(captionConnection);
    get('caption-connect').disabled = Boolean(connectingCaptionKey) || captionConnection === 'connecting' || generating;
    get('caption-connect').textContent = captionConnection === 'connecting' ? 'Codex 연결 중' : 'Codex 연결';
    get('apply-caption').hidden = !useUpload || !newDrafts.has(projectKey);
    const tt = get('tiktok').value;
    const privacy = get('privacy').value;
    const commercial = get('commercial').value;
    get('brand-policy').hidden = commercial !== 'brand_content';
    get('save-key').disabled = changingConnection;
    get('refresh-accounts').disabled = changingConnection;
    get('disconnect').disabled = changingConnection || hasSavedKey === false;
    const scheduling = get('timing').value === 'scheduled';
    const scheduledTime = reservationTime('schedule');
    const validTime = scheduledTime && scheduledTime.getTime() >= Date.now() + 60_000;
    get('schedule-options').hidden = !scheduling;
    get('publish-now').textContent = scheduling ? '예약 발행 등록' : '백그라운드 게시';
    get('publish-now').disabled = sending || uploading || changingConnection || !hasSavedKey || !filename ||
      !get('confirm').checked || (scheduling && !validTime) ||
      (!get('instagram').value && !tt) || Boolean(tt && (!creator?.canPost || !privacy || !commercial ||
        !get('tiktok-consent').checked || (privacy === 'SELF_ONLY' && commercial === 'brand_content')));
  }

  function chooseOptions(select, items, placeholder) {
    select.replaceChildren(new Option(placeholder, ''), ...items.map(([id, label]) => new Option(label, id)));
  }

  async function loadCreator() {
    const id = get('tiktok').value;
    const token = ++creatorRequest;
    creator = null;
    get('tt-options').hidden = true;
    get('tiktok-consent').checked = false;
    get('tt-ai').checked = false;
    get('tiktok-status').textContent = id ? 'TikTok 계정의 게시 옵션을 확인 중이에요.' : '';
    updateButton();
    if (!id) return;
    try {
      const info = await api('tiktok?id=' + encodeURIComponent(id));
      if (token !== creatorRequest) return;
      creator = info;
      chooseOptions(get('privacy'), info.privacy.map(value => [value, privacyLabels[value] || value]), '공개 범위 선택');
      chooseOptions(get('commercial'), info.commercial.map(value => [value, commercialLabels[value] || value]), '상업 콘텐츠 선택');
      for (const [option, element] of Object.entries(interactions)) {
        get(element).checked = false;
        get(element).disabled = !info.interactions[option];
      }
      get('tiktok-status').textContent = info.canPost ? 'TikTok 게시 계정 · ' + info.name :
        '지금은 이 TikTok 계정에서 게시할 수 없어요.';
      get('tt-options').hidden = false;
    } catch (error) {
      if (token !== creatorRequest) return;
      get('tiktok-status').textContent = error.message;
    }
    updateButton();
  }

  function showAccounts(value) {
    hasSavedKey = value.connected;
    const connectedAccounts = value.accounts;
    for (const platform of ['instagram', 'tiktok']) {
      const items = connectedAccounts.filter(account => account.platform === platform);
      const select = get(platform);
      const previous = select.value;
      chooseOptions(select, items.map(item => [item.id, item.name]), '게시하지 않음');
      if (items.some(item => item.id === previous)) select.value = previous;
    }
    get('ig-options').hidden = !get('instagram').value;
    get('auto').hidden = !connectedAccounts.length;
    const nextStep = connectedAccounts.length ? '게시할 계정을 선택하세요.' :
      'Zernio에 Instagram 또는 TikTok 계정을 추가해 주세요.';
    const connectionStatus = get('connection-status');
    connectionStatus.dataset.connected = String(value.connected === true);
    connectionStatus.textContent = value.connected ? 'Zernio API 키가 연결됐어요. ' + nextStep :
      '자동 게시가 꺼져 있어요.';
    loadCreator();
  }

  async function updateConnection(action, body) {
    if (changingConnection) return;
    changingConnection = true;
    updateButton();
    try {
      const value = await api(action, body);
      showAccounts(value);
      if (action === 'connect') get('key').value = '';
      if (action === 'connect' && value.accounts.length) get('connect').open = false;
      if (action === 'disconnect') {
        get('key').value = '';
        get('confirm').checked = false;
        get('ig-paid').checked = false;
        get('ig-ai').checked = false;
        get('connection-status').textContent = '저장된 API 키를 지웠어요. 자동 게시가 꺼졌어요.';
      }
    } catch (error) {
      get('connect').open = true;
      get('connection-status').removeAttribute('data-connected');
      get('connection-status').textContent = error.message;
    } finally {
      changingConnection = false;
      updateButton();
    }
  }

  function historyRow(job, targets, group) {
    const row = document.createElement('li');
    row.className = 'sns-history-row';
    const filename = document.createElement('strong');
    filename.textContent = job.filename;
    row.append(filename);
    const channels = document.createElement('div');
    channels.className = 'sns-history-channels';
    for (const target of targets) {
      const channel = document.createElement('div');
      channel.className = 'sns-history-channel';
      const account = document.createElement('span');
      account.textContent = (platformLabels[target.platform] || target.platform) + ' · ' + target.name;
      channel.append(account);
      if (group === 'other') {
        const status = document.createElement('span');
        status.textContent = statusLabels[target.status] || '확인 중';
        channel.append(status);
      }
      if (group === 'published') {
        const link = document.createElement(target.url ? 'a' : 'span');
        link.className = 'sns-post-link';
        link.textContent = '게시물 보기';
        if (target.url) {
          link.href = target.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        } else {
          link.setAttribute('aria-disabled', 'true');
          link.title = 'SNS에서 게시물 주소를 아직 받지 못했어요.';
        }
        channel.append(link);
      }
      channels.append(channel);
      if (target.message) {
        const note = document.createElement('p');
        note.className = 'sns-note';
        note.textContent = target.message;
        channels.append(note);
      }
    }
    row.append(channels);
    if (group === 'scheduled') {
      const actions = document.createElement('div');
      actions.className = 'sns-history-controls';
      const choices = [['게시물 보기', () => viewSchedule(job, targets)]];
      if (job.editable) choices.push(['수정', () => editSchedule(job)], ['삭제', () => deleteSchedule(job)]);
      for (const [name, action] of choices) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = name;
        button.setAttribute('aria-label', job.filename + ' 예약 ' + name);
        button.addEventListener('click', action);
        actions.append(button);
      }
      row.append(actions);
    } else if (group === 'published') {
      const remove = document.createElement('button');
      const icon = document.createElement('span');
      remove.type = 'button';
      remove.className = 'sns-history-remove';
      remove.title = '목록에서 삭제';
      remove.setAttribute('aria-label', job.filename + ' 게시 완료 목록에서 삭제');
      remove.disabled = hidingPublished.has(job.id);
      icon.className = 'sns-trash-icon';
      icon.setAttribute('aria-hidden', 'true');
      remove.append(icon);
      remove.addEventListener('click', () => hidePublished(job, remove));
      row.append(remove);
    }
    return row;
  }

  async function hidePublished(job, button) {
    if (hidingPublished.has(job.id)) return;
    hidingPublished.add(job.id);
    button.disabled = true;
    try {
      await api('published-hide', { id: job.id });
      await showHistory();
      get('published-heading').focus();
      get('published-status').textContent = '완료 목록에서 삭제했어요.';
    } catch (error) {
      get('published-status').textContent = error.message;
    } finally {
      hidingPublished.delete(job.id);
      button.disabled = false;
    }
  }

  function renderHistory(jobs) {
    const scheduled = jobs.filter(job => job.targets.some(target => target.status === 'scheduled'))
      .sort((first, second) => Date.parse(first.scheduledFor) - Date.parse(second.scheduledFor));
    for (const group of ['scheduled', 'published', 'other']) {
      const rows = (group === 'scheduled' ? scheduled : jobs).flatMap(job => {
        const targets = job.targets.filter(target => group === 'other' ?
          !['scheduled', 'published', 'deleted'].includes(target.status) : target.status === group);
        return targets.length ? [historyRow(job, targets, group)] : [];
      });
      const list = get(group + '-list');
      list.replaceChildren(...rows);
      if (group === 'other') {
        get('other-group').hidden = !rows.length;
        get('other-count').textContent = '(' + rows.length + '건)';
      } else {
        list.hidden = !rows.length;
        get(group + '-empty').hidden = Boolean(rows.length);
      }
    }
  }

  async function showHistory() {
    try {
      const jobs = await api('status');
      const markup = JSON.stringify(jobs);
      if (historyMarkup === markup) return;
      if (editingId && !managing && !jobs.some(job => job.id === editingId && job.editable)) {
        closeSchedule();
        get('manage-status').textContent = '예약 시간이 임박했거나 게시가 처리되어 수정 창을 닫았어요.';
      }
      renderHistory(jobs);
      historyMarkup = markup;
      const latest = jobs.find(job => job.id === activeJobId) ?? jobs.find(job => job.projectKey === projectKey);
      if (latest?.targets.every(target => target.status === 'published')) {
        get('publish-status').textContent = '선택한 계정의 게시가 모두 완료됐어요.';
      } else if (latest?.targets.every(target => ['scheduled', 'published'].includes(target.status))) {
        get('publish-status').textContent = 'Zernio에 예약이 등록됐어요. 편집기를 닫아도 예약 시간에 게시돼요.';
      } else if (latest?.targets.some(target => target.status === 'failed' || target.status === 'review')) {
        get('publish-status').textContent = '채널별 게시 결과를 확인해 주세요.';
      } else if (latest?.targets.every(target => target.status === 'deleted')) {
        get('publish-status').textContent = '';
      }
    } catch { /* 연결이 돌아오면 같은 게시 요청의 상태를 계속 확인한다. */ }
  }

  function viewSchedule(job, targets) {
    get('view-filename').textContent = job.filename;
    get('view-schedule-time').textContent = new Date(job.scheduledFor).toLocaleString('ko-KR', {
      timeZone, dateStyle: 'medium', timeStyle: 'short',
    });
    get('view-accounts').textContent = targets.map(target =>
      (platformLabels[target.platform] || target.platform) + ' · ' + target.name).join(', ');
    get('view-caption').textContent = job.caption ?? '';
    get('view-caption').hidden = !job.caption;
    get('view-schedule').showModal();
    if (job.projectKey) {
      const query = new URLSearchParams({ file: job.filename, project: job.projectKey });
      if (job.projectKey.startsWith('upload-')) query.set('upload', job.projectKey);
      get('view-video').src = '/mini/sns/video?' + query;
    }
  }

  get('view-video').addEventListener('loadedmetadata', () => {
    get('view-video').hidden = !get('view-schedule').open;
  });
  get('view-schedule').addEventListener('close', () => {
    const video = get('view-video');
    video.hidden = true;
    video.removeAttribute('src');
    video.load();
  });

  function closeSchedule() {
    editingId = undefined;
    get('edit').hidden = true;
  }

  function editSchedule(job) {
    if (managing) return;
    const [date, time] = localDateTime(new Date(job.scheduledFor)).split('T');
    get('edit-date').value = date;
    get('edit-time').value = time;
    syncClock('edit');
    get('edit-caption').value = job.caption;
    editingId = job.id;
    get('manage-status').textContent = job.filename + ' 예약을 수정하고 있어요.';
    get('edit').hidden = false;
    get('edit-time').focus();
  }

  async function changeSchedule(action, body, message) {
    if (managing) return;
    managing = true;
    get('save-edit').disabled = true;
    get('cancel-edit').disabled = true;
    get('manage-status').textContent = 'Zernio에서 예약을 처리하고 있어요.';
    try {
      await api(action, body);
      if (editingId === body.id) closeSchedule();
      get('manage-status').textContent = message;
      await showHistory();
    } catch (error) {
      get('manage-status').textContent = error.message;
    } finally {
      managing = false;
      get('save-edit').disabled = false;
      get('cancel-edit').disabled = false;
    }
  }

  function deleteSchedule(job) {
    if (!managing && window.confirm(job.filename + '의 Zernio 예약을 삭제할까요?')) {
      changeSchedule('schedule-delete', { id: job.id }, 'Zernio 예약을 삭제했어요.');
    }
  }

  get('edit').addEventListener('submit', event => {
    event.preventDefault();
    const time = reservationTime('edit');
    if (!time || time.getTime() < Date.now() + 60_000) {
      get('manage-status').textContent = '예약 시간은 현재보다 최소 1분 뒤로 선택해 주세요.';
      return;
    }
    changeSchedule('schedule-update', { id: editingId, caption: get('edit-caption').value,
      scheduledFor: time.toISOString() }, 'Zernio 예약의 시간과 문구를 수정했어요.');
  });
  get('cancel-edit').addEventListener('click', () => {
    closeSchedule();
    get('manage-status').textContent = '';
  });

  function offerCaption(key, draft) {
    if (key !== projectKey || caption.value.trim()) {
      newDrafts.set(key, draft);
      if (key === projectKey) get('caption-status').textContent = '새 초안이 준비됐어요. 적용하면 현재 문구를 바꿔요.';
    } else {
      caption.value = draft;
      caption.dispatchEvent(new Event('input'));
      get('caption-status').textContent = '장면에 맞춰 초안을 작성했어요. 게시 전에 문구를 검토해 주세요.';
    }
    updateButton();
  }

  function showCaptionRequest() {
    const pending = useUpload ? draftRequests.get(projectKey) : null;
    get('caption-handoff').hidden = !pending;
    get('caption-request').value = pending?.chat ?? '';
    if (pending) get('caption-status').textContent = captionConnection === 'disconnected' ?
      'Codex에 연결하면 여기에서 바로 문구를 만들 수 있어요.' :
      '자동 작성에 문제가 생겼어요. 다시 시도하거나 채팅에서 작성할 수 있어요.';
  }

  async function checkCaptionRequest() {
    if (checkingDraft || !useUpload) return;
    const key = projectKey;
    const pending = draftRequests.get(key);
    if (!pending) return;
    checkingDraft = true;
    try {
      const { draft, updatedAt } = await api('caption?upload=' + encodeURIComponent(key));
      if (!draft || updatedAt <= pending.previous) return;
      draftRequests.delete(key);
      if (key === projectKey) showCaptionRequest();
      offerCaption(key, draft);
    } catch { /* 다음 주기에 초안을 다시 확인한다. */ }
    finally { checkingDraft = false; }
  }

  async function generateCaption() {
    const key = projectKey;
    if (generating || !useUpload || !filename) return;
    generating = true;
    get('caption-status').textContent = '영상 장면을 확인하고 있어요.';
    updateButton();
    try {
      const { updatedAt: previous } = await api('caption?upload=' + encodeURIComponent(key));
      const result = await api('caption', { key });
      if (result.draft) {
        draftRequests.delete(key);
        if (key === projectKey) showCaptionRequest();
        offerCaption(key, result.draft);
      } else if (result.chat) {
        if (result.needsConnection) captionConnection = 'disconnected';
        draftRequests.set(key, { chat: result.chat, previous });
        if (key === projectKey) showCaptionRequest();
      }
    } catch (error) {
      if (key === projectKey) get('caption-status').textContent = error.message;
    } finally {
      generating = false;
      updateButton();
    }
  }

  async function refreshCaptionConnection(start = false) {
    if (checkingCaptionConnection || !useUpload || !filename) return;
    const key = projectKey;
    checkingCaptionConnection = true;
    if (start) {
      connectingCaptionKey = key;
      get('caption-status').textContent = '열리는 브라우저에서 ChatGPT 계정으로 로그인해 주세요.';
      updateButton();
    }
    try {
      const { state } = await api('caption-connection', start ? {} : undefined);
      captionConnection = state;
      if (state !== 'connecting' && connectingCaptionKey) {
        const sameVideo = connectingCaptionKey === projectKey && useUpload;
        connectingCaptionKey = undefined;
        if (sameVideo && state === 'connected') {
          await generateCaption();
        } else if (sameVideo) {
          get('caption-status').textContent = 'Codex 로그인이 완료되지 않았어요. 연결 버튼으로 다시 시작할 수 있어요.';
        }
      }
    } catch {
      if (connectingCaptionKey) {
        connectingCaptionKey = undefined;
        if (key === projectKey) get('caption-status').textContent = 'Codex 연결 상태를 확인하지 못했어요. 다시 시도해 주세요.';
      }
    } finally {
      checkingCaptionConnection = false;
      updateButton();
    }
  }

  get('generate-caption').addEventListener('click', generateCaption);
  get('caption-connect').addEventListener('click', () => refreshCaptionConnection(true));
  get('apply-caption').addEventListener('click', () => {
    const draft = newDrafts.get(projectKey);
    if (!draft) return;
    caption.value = draft;
    newDrafts.delete(projectKey);
    caption.dispatchEvent(new Event('input'));
    get('caption-status').textContent = '새 초안을 넣었어요. 게시 전에 문구를 검토해 주세요.';
  });
  get('copy-request').addEventListener('click', async () => {
    const field = get('caption-request');
    try {
      await navigator.clipboard.writeText(field.value);
      get('caption-status').textContent = '복사했어요. Codex 채팅에 붙여넣어 보내세요.';
    } catch {
      field.focus();
      field.select();
      get('caption-status').textContent = '선택된 요청을 Ctrl+C로 복사해 주세요.';
    }
  });

  async function refresh(key) {
    editorKey = key;
    await refreshSource();
  }

  async function selectSource(upload) {
    useUpload = upload;
    try {
      sessionStorage.setItem('sns-upload-key', uploadedKey ?? '');
      sessionStorage.setItem('sns-use-upload', String(useUpload));
    } catch { /* 현재 화면은 계속 사용할 수 있다. */ }
    await refreshSource();
  }

  async function refreshSource() {
    const key = useUpload ? uploadedKey : editorKey;
    const id = ++requestId;
    get('use-edited').hidden = !editorKey || !uploadedKey;
    get('use-upload').hidden = !uploadedKey;
    get('use-edited').setAttribute('aria-pressed', String(!useUpload));
    get('use-upload').setAttribute('aria-pressed', String(useUpload));
    if (projectKey !== key) {
      get('caption-status').textContent = '';
      caption.value = '';
      get('content').hidden = true;
      get('confirm').checked = false;
      get('publish-status').textContent = '';
      activeJobId = undefined;
      historyMarkup = null;
      filename = null;
    }
    projectKey = key;
    showCaptionRequest();
    if (!key) {
      get('content').hidden = true;
      get('status').textContent = '편집기에서 영상을 완성하거나 MP4를 직접 추가하세요.';
      updateButton();
      return;
    }
    try {
      const uploadQuery = useUpload ? 'upload=' + encodeURIComponent(key) : '';
      const response = await fetch('/mini/sns' + (uploadQuery ? '?' + uploadQuery : ''), { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const video = await response.json();
      if (id !== requestId) return;
      if (video.key !== key) throw new Error();
      if (filename !== video.filename) get('confirm').checked = false;
      filename = video.filename;
      get('file').textContent = video.filename;
      get('info').textContent = video.duration.toFixed(2) + '초 · ' + (video.size / 1_000_000).toFixed(1) + ' MB';
      const note = get('duration-note');
      note.dataset.warn = String(video.duration < 15);
      note.textContent = video.duration < 15 ? '현재 영상은 쇼츠 제작 기준인 15초보다 짧아요.' : '';
      serverCaption = video.caption;
      serverCaptionNeedsReview = video.captionNeedsReview;
      caption.value = editedCaptions.get(key) ?? serverCaption;
      get('content').hidden = false;
      get('status').textContent = video.uploaded ? '직접 추가한 MP4예요.' :
        video.exported ? '최근 내보낸 MP4를 불러왔어요.' :
        '제작 완료본을 불러왔어요. 편집한 내용을 올리려면 먼저 MP4를 내보내세요.';
      if (video.captionNeedsReview && !editedCaptions.has(key)) {
        get('status').textContent = serverCaption ? '대본에서 가져온 초안이에요. 실제 사용 장면과 구매 전 확인점을 넣어 주세요.' :
          '실제 사용 장면과 구매 전 확인점을 게시 문구에 입력해 주세요.';
      }
      showHistory();
      if (video.uploaded) refreshCaptionConnection();
      updateButton();
    } catch {
      if (id !== requestId) return;
      filename = null;
      get('confirm').checked = false;
      get('content').hidden = true;
      get('status').textContent = '게시 자료를 불러오지 못했어요. 새로고침해 다시 확인해 주세요.';
      updateButton();
    }
  }

  async function checkEditorVideo() {
    if (checkingEditorVideo || !editorKey || useUpload || panelBody.hidden ||
        document.visibilityState === 'hidden') return;
    checkingEditorVideo = true;
    try {
      const response = await fetch('/mini/sns', { cache: 'no-store' });
      if (!response.ok) return;
      const video = await response.json();
      if (useUpload || video.key !== editorKey) return;
      if (video.filename !== filename || video.caption !== serverCaption ||
          video.captionNeedsReview !== serverCaptionNeedsReview) await refreshSource();
    } catch { /* 다음 확인 때 내보낸 MP4와 게시 문구를 다시 읽는다. */ }
    finally { checkingEditorVideo = false; }
  }

  get('add-video').addEventListener('click', () => get('upload-file').click());
  get('use-edited').addEventListener('click', () => selectSource(false));
  get('use-upload').addEventListener('click', () => selectSource(true));
  get('upload-file').addEventListener('change', async event => {
    const [file] = event.currentTarget.files;
    event.currentTarget.value = '';
    if (!file || uploading) return;
    const message = get('upload-status');
    message.hidden = false;
    if (!/\.mp4$/i.test(file.name) || !file.size || file.size > 300_000_000) {
      message.textContent = '300MB 이하의 MP4 영상만 추가할 수 있어요.';
      return;
    }
    uploading = true;
    get('add-video').disabled = true;
    message.textContent = 'MP4를 편집기에 추가하고 있어요.';
    updateButton();
    try {
      const response = await fetch('/mini/sns/upload?filename=' + encodeURIComponent(file.name), {
        method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: file,
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.key) throw new Error(result?.message || 'MP4를 추가하지 못했어요.');
      uploadedKey = result.key;
      message.hidden = true;
      await selectSource(true);
    } catch (error) {
      message.textContent = error.message;
      message.hidden = false;
    } finally {
      uploading = false;
      get('add-video').disabled = false;
      updateButton();
    }
  });

  async function copyCaption() {
    if (!caption.value.trim()) return;
    try {
      await navigator.clipboard.writeText(caption.value);
      get('status').textContent = '게시 문구를 복사했어요.';
    } catch {
      caption.focus();
      caption.select();
      get('status').textContent = '선택된 문구를 Ctrl+C로 복사해 주세요.';
    }
  }

  toggle.addEventListener('click', () => {
    const open = panelBody.hidden;
    panelBody.hidden = !open;
    toggle.textContent = open ? '접기' : '펼치기';
    toggle.setAttribute('aria-expanded', String(open));
  });
  caption.addEventListener('input', () => {
    editedCaptions.set(projectKey, caption.value);
    get('confirm').checked = false;
    updateButton();
  });
  get('copy-caption').addEventListener('click', copyCaption);
  get('refresh-accounts').addEventListener('click', () => updateConnection('accounts'));
  get('save-key').addEventListener('click', () => {
    const field = get('key');
    const key = field.value.trim();
    if (!key) {
      get('connection-status').removeAttribute('data-connected');
      get('connection-status').textContent = 'Zernio API 키를 입력한 뒤 연결 저장을 눌러 주세요.';
      return;
    }
    updateConnection('connect', { key });
  });
  get('disconnect').addEventListener('click', () => updateConnection('disconnect', {}));
  get('tiktok').addEventListener('change', () => {
    get('confirm').checked = false;
    loadCreator();
  });
  get('instagram').addEventListener('change', () => {
    get('ig-options').hidden = !get('instagram').value;
    get('ig-paid').checked = false;
    get('ig-ai').checked = false;
    get('confirm').checked = false;
    updateButton();
  });
  for (const field of ['privacy', 'commercial', 'confirm', 'tiktok-consent', 'timing']) {
    get(field).addEventListener('change', updateButton);
  }
  get('publish-now').addEventListener('click', async () => {
    if (get('publish-now').disabled) return;
    const scheduled = get('timing').value === 'scheduled';
    const timing = scheduled ? reservationTime('schedule') : null;
    if (scheduled && (!timing || timing.getTime() < Date.now() + 60_000)) {
      get('publish-status').textContent = '예약 시간은 현재보다 최소 1분 뒤로 선택해 주세요.';
      updateButton();
      return;
    }
    sending = true;
    updateButton();
    const targets = ['instagram', 'tiktok'].map(platform => get(platform).value).filter(Boolean);
    try {
      const result = await api('publish', {
        projectKey, filename, accounts: targets, caption: caption.value, confirm: get('confirm').checked,
        ...(scheduled ? { scheduledFor: timing.toISOString() } : {}),
        instagramPaid: get('ig-paid').checked, instagramAi: get('ig-ai').checked,
        tiktokConsent: get('tiktok-consent').checked,
        tiktok: { privacy: get('privacy').value, commercial: get('commercial').value,
          ai: get('tt-ai').checked,
          ...Object.fromEntries(Object.entries(interactions).map(([name, element]) => [name, get(element).checked])) },
      });
      activeJobId = result.id;
      get('confirm').checked = false;
      get('publish-status').textContent = scheduled ?
        '예약 등록을 요청했어요. 예약 완료가 표시될 때까지 편집기를 열어 두세요.' :
        '게시를 요청했어요. 채널별 결과는 여기에 표시돼요.';
      await showHistory();
    } catch (error) {
      get('publish-status').textContent = error.message;
    } finally {
      sending = false;
      updateButton();
    }
  });
  setInterval(() => {
    showHistory();
    checkCaptionRequest();
    checkEditorVideo();
    if (connectingCaptionKey || captionConnection === 'connecting') refreshCaptionConnection();
    updateButton();
  }, 5_000);
  showHistory();
  if (useUpload) refreshSource();
  updateConnection('accounts');
  window.snsPublish = { refresh };
})();
