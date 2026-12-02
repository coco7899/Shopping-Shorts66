const FONT_CREDIT = '코트라 볼드체 · 대한무역투자진흥공사 https://www.kogl.or.kr/recommend/recommendDivView.do?division=font&recommendIdx=34222';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function tags(plan) {
  return Array.isArray(plan?.tags)
    ? [...new Set(plan.tags.map(text).filter(tag => /^#[^\s#]+$/.test(tag)))].slice(0, 5).join(' ')
    : '';
}

function formatPostCaption(plan, edit) {
  const post = plan?.postCaption;
  const hook = text(post?.hook);
  const usage = text(post?.usage);
  const buyingCheck = text(post?.buyingCheck);
  const action = text(post?.action);
  if (![hook, usage, buyingCheck, action].every(Boolean)) return '';
  const credit = edit?.texts?.some(item => item.font === 'kotra' && text(item.text)) ? FONT_CREDIT : '';
  const caption = [text(post.disclosure), hook, usage, buyingCheck, credit, tags(plan), action]
    .filter(Boolean).join('\n\n');
  return caption.length <= 2200 ? caption : '';
}

function fallbackPostCaption(draft, plan, edit) {
  const lines = Array.isArray(draft?.scenes)
    ? [...new Set(draft.scenes.map(row => Array.isArray(row) ? text(row[1]) : '').filter(Boolean))]
    : [...new Set((edit?.texts ?? []).filter(item => !item.persistent).map(item => text(item.text)).filter(Boolean))];
  if (!lines.length) return { caption: '', captionNeedsReview: true };
  const actionIndex = lines.findLastIndex(line => /(?:프로필|상품|상세)\s*링크/.test(line));
  const action = actionIndex > 0 ? lines.splice(actionIndex, 1)[0] : '';
  const hook = lines.shift();
  const buyingIndex = lines.findIndex(line => /(?:구매|고르기|주문|설치)\s*전/.test(line));
  const buyingCheck = buyingIndex >= 0 ? lines.splice(buyingIndex, 1)[0] : '';
  return {
    caption: [hook, lines.slice(0, 2).join(' '), buyingCheck, tags(plan), action].filter(Boolean).join('\n\n'),
    captionNeedsReview: true,
  };
}

module.exports = { formatPostCaption, fallbackPostCaption };
