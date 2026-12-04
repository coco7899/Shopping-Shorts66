const fs = require('node:fs');
const path = require('node:path');
const { workspaceRoot } = require('./editor-runtime.cjs');

const defaultCta = '상품 정보 프로필링크 확인';
const stages = ['login', 'search', 'design', 'materials', 'draft', 'production', 'finalReview', 'capcut'];
const sourceEvents = { rednote: 'source-rednote', celebrity: 'source-celebrity' };
const sourcePrompt = '제작에 사용할 영상 종류를 선택해 주세요.';
const transitions = {
  'source-needed': [{}, sourcePrompt],
  'source-rednote': [{ login: 'active', search: 'waiting' }, '인앱에서 샤오홍슈 로그인을 해주세요.'],
  'source-celebrity': [{ login: 'skipped', search: 'skipped' },
    '이 채팅에 연예인 제품 사용 영상(MP4), 제품 상세 영상(MP4), 상품 링크를 함께 보내주세요.'],
  'login-needed': [{ login: 'active' }, '인앱에서 샤오홍슈 로그인을 해주세요.'],
  'login-done': [{ login: 'done' }, '샤오홍슈에서 기준 영상을 열고 ‘찾아’를 입력해 주세요.'],
  'search-start': [{ search: 'active' }, '기준 영상과 같은 상품의 다른 영상을 찾고 있어요.'],
  'search-results-ready': [{}, '후보 영상을 열어뒀어요. 사용할 MP4와 상품 링크를 보내주세요.'],
  'search-done': [{ search: 'done' }, '영상과 상품 링크를 받았어요. 쇼츠에 사용할 목소리를 골라 주세요.'],
  'use-provided': [{ login: 'skipped', search: 'skipped' }, '보내주신 자료로 쇼츠 제작을 준비하고 있어요.'],
  'design-start': [{ design: 'active' }, '쇼츠에 사용할 목소리를 골라 주세요.'],
  'design-done': [{ design: 'done' }, '목소리를 정했어요. 영상과 상품을 확인할 차례예요.'],
  'materials-start': [{ materials: 'active' }, '편집할 영상과 상품 링크를 확인하고 있어요.'],
  'materials-done': [{ materials: 'done' }, '영상과 상품 정보를 확인했어요.'],
  'draft-start': [{ draft: 'active', production: 'waiting', finalReview: 'waiting', capcut: 'waiting' }, '영상에 맞춰 대본을 작성하고 있어요.'],
  'draft-ready': [{ draft: 'active', production: 'waiting', finalReview: 'waiting', capcut: 'waiting' }, '대본을 확인하거나 수정한 뒤 위 대본으로 진행을 눌러 주세요.'],
  'draft-approved': [{ draft: 'done' }, '최신 대본을 승인했어요.'],
  'production-start': [{ production: 'active', finalReview: 'waiting', capcut: 'waiting' }, '승인된 대본으로 영상을 제작하고 있어요.'],
  'production-failed': [{ production: 'waiting', draft: 'active' }, '영상 제작을 마치지 못했어요. 오류를 확인한 후 다시 시도해 주세요.'],
  'production-done': [{ production: 'done' }, '최종 영상, 대표 이미지, 업로드 문구를 검수하고 저장했어요.'],
  'mini-ready': [{ production: 'done' }, '완성 영상의 컷, 음성과 텍스트를 편집할 수 있어요.'],
  'final-review-ready': [{ finalReview: 'active', capcut: 'waiting' }, '최종 영상을 검수하고 저장했어요.'],
  'final-approved': [{ finalReview: 'done' }, '완성 영상의 CapCut 전달을 승인했어요.'],
  'capcut-start': [{ capcut: 'active' }, '장면, 음성, 자막과 글자를 CapCut 편집 프로젝트로 옮기고 있어요.'],
  'capcut-done': [{ capcut: 'done' }, 'CapCut 편집 프로젝트가 저장됐어요.'],
  'capcut-error': [{ capcut: 'waiting' }, 'CapCut 저장을 마치지 못했어요. 안내를 확인한 뒤 다시 시도해 주세요.'],
};

function workflowState(workflow) {
  const steps = workflow.stages ?? {};
  const started = step => ['active', 'done'].includes(steps[step]);
  const hasProject = Boolean(workflow.draft || workflow.miniPlan || workflow.capcutReview);
  const sourceLocked = hasProject || steps.login === 'done' || started('search') ||
    ['design', 'materials', 'draft', 'production'].some(started);
  let sourceMode = workflow.sourceMode ?? null;
  if (!sourceMode && (started('login') || started('search'))) sourceMode = 'rednote';
  if (!sourceMode && (sourceLocked || steps.login === 'skipped' || steps.search === 'skipped')) {
    sourceMode = 'provided';
  }
  return { ...workflow, sourceMode, sourceLocked, stages: { ...steps, source: sourceMode ? 'done' : 'active' } };
}

function readDraft(draft, revision) {
  if (typeof draft === 'string') draft = JSON.parse(fs.readFileSync(draft, 'utf8').replace(/^\uFEFF/, ''));
  if (!draft) throw new Error('대본이 필요합니다.');
  const isText = value => typeof value === 'string';
  if (!Array.isArray(draft.scenes) || !draft.scenes.length ||
      !draft.scenes.every(row => Array.isArray(row) && row.length === 3 && row.every(isText)) ||
      !Array.isArray(draft.hooks) ||
      !draft.hooks.every(hook => hook && [hook.label, hook.line, hook.scene].every(isText)) ||
      ![draft.banner, draft.title].every(isText) ||
      (draft.cta != null && !isText(draft.cta))) {
    throw new Error('대본에 배너, 제목, CTA, 후킹 목록과 세 칸으로 구성된 장면이 필요합니다.');
  }
  return { ...draft, cta: draft.cta?.trim() || defaultCta, revision };
}

function updateWorkflow(directory, event, draftFile, productLink, ...additionalSources) {
  const workspace = fs.realpathSync(workspaceRoot());
  const session = fs.realpathSync(directory);
  const relative = path.relative(workspace, session);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error('편집기 작업 폴더는 현재 프로젝트 폴더 안에 있어야 합니다.');
  }
  if (!Object.hasOwn(transitions, event)) throw new Error('알 수 없는 진행 이벤트입니다.');

  const destination = path.join(session, 'workflow.json');
  let workflow = {};
  try {
    workflow = JSON.parse(fs.readFileSync(destination, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const current = workflowState(workflow);
  const selected = Object.keys(sourceEvents).find(mode => sourceEvents[mode] === event);
  if ((event === 'source-needed' && current.sourceMode) || (selected && selected === current.sourceMode)) return current;
  if (selected && current.sourceLocked) {
    throw new Error('진행 중인 작업이에요. 다른 제작 방식은 새 작업에서 선택해 주세요.');
  }
  const status = Object.fromEntries(stages.map(stage => [stage, workflow.stages?.[stage] ?? 'waiting']));
  if (event === 'search-start' && status.login !== 'done') throw new Error('로그인 확인이 필요합니다.');
  if (['search-results-ready', 'search-done'].includes(event) && status.search !== 'active') {
    throw new Error('영상 검색 진행 상태가 필요합니다.');
  }
  if (event === 'search-done') {
    const sources = [draftFile, ...additionalSources].map(file => {
      const source = file && fs.existsSync(file) ? fs.realpathSync(file) : '';
      const info = source && fs.statSync(source);
      if (!info || path.dirname(source) !== path.join(session, '원본영상') ||
          path.extname(source).toLowerCase() !== '.mp4' || !info.isFile() || !info.size) {
        throw new Error('이 작업의 원본영상 폴더에 사용할 MP4를 먼저 추가해 주세요.');
      }
      return path.relative(session, source);
    });
    const url = URL.canParse(productLink) ? new URL(productLink) : null;
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('사용할 상품 링크를 함께 보내주세요.');
    }
    workflow.sourceIntake = { videos: sources, productUrl: productLink.trim() };
  }
  if ((event === 'draft-start' || event === 'draft-ready') &&
      (status.design !== 'done' || status.materials !== 'done')) {
    throw new Error('목소리·디자인 결정과 영상·상품 확인이 필요합니다.');
  }
  const canApproveDraft = status.draft === 'active' || status.production === 'done';
  if (event === 'draft-approved' && (!canApproveDraft || !workflow.draftReady || !workflow.draft)) {
    throw new Error('사용자에게 표시한 검수 중 대본이 필요합니다.');
  }
  if (event === 'production-start' && status.draft !== 'done') throw new Error('최신 대본 승인이 필요합니다.');
  if (['production-done', 'production-failed'].includes(event) && status.production !== 'active') throw new Error('영상 제작 진행 상태가 필요합니다.');
  if (event === 'mini-ready' || (event === 'production-done' && draftFile)) {
    if ((event === 'mini-ready' && status.production !== 'done') || !draftFile) {
      throw new Error('완성 영상과 편집 소스 계획이 필요합니다.');
    }
    const plan = fs.realpathSync(draftFile);
    const planRelative = path.relative(workspace, plan);
    if (planRelative.startsWith('..' + path.sep) || path.isAbsolute(planRelative) || !fs.statSync(plan).isFile()) {
      throw new Error('편집 계획은 작업 폴더 안에 있어야 합니다.');
    }
    workflow.miniPlan = plan;
  }
  if (event === 'final-review-ready' && status.production !== 'done') throw new Error('완성본 검수가 필요합니다.');
  if (event === 'final-approved' && status.finalReview !== 'active') throw new Error('완성본을 먼저 보여주세요.');
  if (event === 'capcut-start' && (status.finalReview !== 'done' || status.capcut !== 'waiting')) {
    throw new Error('현재 완성본에 대한 CapCut 전달 승인이 필요합니다.');
  }
  if (event === 'capcut-error' && status.capcut !== 'active') throw new Error('CapCut 전달 진행 상태가 필요합니다.');
  if (event === 'capcut-done' && status.capcut !== 'active' && !(status.capcut === 'done' && draftFile)) {
    throw new Error('CapCut 전달 진행 상태가 필요합니다.');
  }

  const [changes, message] = transitions[event];
  if (event === 'use-provided') {
    for (const stage of ['login', 'search']) {
      if (status[stage] !== 'done') status[stage] = 'skipped';
    }
  } else {
    Object.assign(status, changes);
  }
  if (event === 'design-done' && status.materials === 'waiting') status.materials = 'active';
  if (event === 'search-done' && status.design === 'waiting') status.design = 'active';
  if (event === 'draft-ready' || (event === 'draft-approved' && draftFile)) {
    workflow.draft = readDraft(draftFile, (workflow.draft?.revision ?? 0) + 1);
  }
  if (event === 'draft-start') workflow.draftReady = false;
  if (event === 'draft-ready') workflow.draftReady = true;
  if (['draft-start', 'draft-ready', 'production-start'].includes(event)) delete workflow.miniPlan;
  if (['draft-start', 'draft-ready', 'production-start', 'final-review-ready'].includes(event)) {
    delete workflow.capcutReview;
    delete workflow.capcutUrl;
  }
  if (event === 'final-review-ready' && draftFile) {
    const review = JSON.parse(draftFile);
    if (typeof review.plan !== 'string' || !/^[a-f0-9]{64}$/.test(review.id)) throw new Error('완성본 확인 정보가 올바르지 않습니다.');
    workflow.capcutReview = review;
  }
  if (event === 'capcut-done' && draftFile) {
    const url = new URL(draftFile);
    if (url.origin !== 'https://www.capcut.com' || !url.pathname.startsWith('/editor/') || url.username || url.password) {
      throw new Error('CapCut 편집 링크가 올바르지 않습니다.');
    }
    workflow.capcutUrl = url.href;
  }
  const sourceMode = selected ?? current.sourceMode ??
    (event === 'use-provided' ? 'provided' : event === 'login-needed' || event === 'login-done' ? 'rednote' : null);
  status.source = sourceMode ? 'done' : 'active';
  workflow = { ...workflow, sourceMode, stages: status, message };

  const temporary = path.join(session, `workflow.${process.pid}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(workflow, null, 2) + '\n', { flag: 'wx' });
  try {
    fs.renameSync(temporary, destination);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return workflowState(workflow);
}

module.exports = { updateWorkflow, workflowState, sourceEvents };

if (require.main === module) {
  try {
    updateWorkflow(...process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
