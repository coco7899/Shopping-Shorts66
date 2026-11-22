(() => {
  const get = name => document.getElementById('sns-' + name);
  const caption = get('caption');
  const preview = get('video');
  const toggle = get('toggle');
  const panelBody = get('body');
  let projectKey;
  let previewUrl;
  let captionEdited = false;
  let requestId = 0;
  let creatorRequest = 0;
  let filename;
  let sending = false;
  let hasSavedKey;
  let changingConnection = false;
  let creator;
  let historyMarkup;
  const interactions = { allow_comment: 'allow-comment', allow_duet: 'allow-duet', allow_stitch: 'allow-stitch' };
  const statusLabels = { queued: '전송 대기', publishing: '게시 처리 중', published: '게시 완료',
    failed: '게시 실패', review: '게시 여부 확인 필요' };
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

  function updateButton() {
    const tt = get('tiktok').value;
    const privacy = get('privacy').value;
    const commercial = get('commercial').value;
    get('brand-policy').hidden = commercial !== 'brand_content';
    get('save-key').disabled = changingConnection;
    get('refresh-accounts').disabled = changingConnection;
    get('disconnect').disabled = changingConnection || hasSavedKey === false;
    get('publish-now').disabled = sending || changingConnection || !hasSavedKey || !filename || !get('confirm').checked ||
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
    get('connection-status').textContent = connectedAccounts.length ? '게시할 계정을 선택하세요.' :
      value.connected ? 'Zernio에 연결된 Instagram 또는 TikTok 계정을 추가해 주세요.' : '자동 게시가 꺼져 있어요.';
    loadCreator();
  }

  async function updateConnection(action, body) {
    if (changingConnection) return;
    changingConnection = true;
    updateButton();
    try {
      const value = await api(action, body);
      showAccounts(value);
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
      get('connection-status').textContent = error.message;
    } finally {
      changingConnection = false;
      updateButton();
    }
  }

  async function showHistory() {
    if (!projectKey) return;
    const requested = projectKey;
    try {
      const jobs = await api('status?project=' + encodeURIComponent(requested));
      if (requested !== projectKey) return;
      const markup = JSON.stringify(jobs);
      if (historyMarkup === markup) return;
      historyMarkup = markup;
      const rows = jobs.flatMap(job => job.targets.map(target => {
        const row = document.createElement('li');
        row.textContent = (platformLabels[target.platform] || target.platform) + ' · ' + target.name + ' · ' +
          (statusLabels[target.status] || '확인 중') + ' · ' + job.filename;
        if (target.message) row.append(' — ' + target.message);
        if (target.status === 'published' && target.url) {
          const link = document.createElement('a');
          link.href = target.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = '게시물 보기';
          row.append(' ', link);
        }
        return row;
      }));
      get('history').replaceChildren(...rows);
      get('history').hidden = !rows.length;
      const latest = jobs[0];
      if (latest?.targets.every(target => target.status === 'published')) {
        get('publish-status').textContent = '선택한 계정의 게시가 모두 완료됐어요.';
      } else if (latest?.targets.some(target => target.status === 'failed' || target.status === 'review')) {
        get('publish-status').textContent = '채널별 게시 결과를 확인해 주세요.';
      }
    } catch { /* 연결이 돌아오면 같은 게시 요청의 상태를 계속 확인한다. */ }
  }

  async function refresh(key) {
    const id = ++requestId;
    if (projectKey !== key) {
      captionEdited = false;
      caption.value = '';
      get('content').hidden = true;
      get('history').hidden = true;
      get('confirm').checked = false;
      get('publish-status').textContent = '';
      historyMarkup = null;
      filename = null;
    }
    projectKey = key;
    if (!key) {
      get('content').hidden = true;
      get('status').textContent = '영상을 완성하면 MP4와 게시 문구를 불러와요.';
      previewUrl = null;
      preview.removeAttribute('src');
      preview.load();
      return;
    }
    try {
      const response = await fetch('/mini/sns', { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const video = await response.json();
      if (id !== requestId) return;
      if (video.key !== key) throw new Error();
      if (filename !== video.filename) get('confirm').checked = false;
      filename = video.filename;
      const uri = '/mini/sns/video?file=' + encodeURIComponent(video.filename) + '&project=' + encodeURIComponent(key);
      if (previewUrl !== uri) {
        previewUrl = uri;
        preview.src = uri;
      }
      get('file').textContent = video.filename;
      get('info').textContent = video.duration.toFixed(2) + '초 · ' + (video.size / 1_000_000).toFixed(1) + ' MB';
      const note = get('duration-note');
      note.dataset.warn = String(video.duration < 15);
      note.textContent = video.duration < 15 ? '현재 영상은 쇼츠 제작 기준인 15초보다 짧아요.' : '';
      if (!captionEdited) caption.value = video.caption;
      get('content').hidden = false;
      get('status').textContent = video.exported ? '최근 내보낸 MP4를 불러왔어요.' :
        '제작 완료본을 불러왔어요. 편집한 내용을 올리려면 먼저 MP4를 내보내세요.';
      showHistory();
      updateButton();
    } catch {
      if (id !== requestId) return;
      get('content').hidden = true;
      get('status').textContent = '게시 자료를 불러오지 못했어요. 새로고침해 다시 확인해 주세요.';
    }
  }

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
    if (!open) preview.pause();
  });
  caption.addEventListener('input', () => {
    captionEdited = true;
    get('confirm').checked = false;
    updateButton();
  });
  get('copy-caption').addEventListener('click', copyCaption);
  get('refresh-accounts').addEventListener('click', () => updateConnection('accounts'));
  get('save-key').addEventListener('click', () => {
    const field = get('key');
    const key = field.value.trim();
    field.value = '';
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
  for (const field of ['privacy', 'commercial', 'confirm', 'tiktok-consent']) {
    get(field).addEventListener('change', updateButton);
  }
  get('publish-now').addEventListener('click', async () => {
    if (get('publish-now').disabled) return;
    sending = true;
    updateButton();
    const targets = ['instagram', 'tiktok'].map(platform => get(platform).value).filter(Boolean);
    try {
      await api('publish', {
        projectKey, filename, accounts: targets, caption: caption.value, confirm: get('confirm').checked,
        instagramPaid: get('ig-paid').checked, instagramAi: get('ig-ai').checked,
        tiktokConsent: get('tiktok-consent').checked,
        tiktok: { privacy: get('privacy').value, commercial: get('commercial').value,
          ai: get('tt-ai').checked,
          ...Object.fromEntries(Object.entries(interactions).map(([name, element]) => [name, get(element).checked])) },
      });
      get('confirm').checked = false;
      get('publish-status').textContent = '게시를 요청했어요. 채널별 결과는 여기에 표시돼요.';
      await showHistory();
    } catch (error) {
      get('publish-status').textContent = error.message;
    } finally {
      sending = false;
      updateButton();
    }
  });
  setInterval(showHistory, 5_000);
  updateConnection('accounts');
  window.snsPublish = { refresh };
})();
