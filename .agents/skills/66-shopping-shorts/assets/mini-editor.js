(() => {
  const get = id => document.getElementById('mini-' + id);
  const canvas = get('canvas');
  const ctx = canvas.getContext('2d');
  const video = document.createElement('video');
  const lastFrame = document.createElement('canvas');
  lastFrame.width = 360;
  lastFrame.height = 640;
  const lastCtx = lastFrame.getContext('2d');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  const sound = new Audio();
  const effectSample = new Audio();
  const effectNodes = new WeakMap();
  let effectContext;
  let effectAssets = new Map(), effectPlayers = [];
  const durationOf = clip => clip.out - clip.in;
  const round = number => Number(number.toFixed(3));
  const position = time => Math.max(0, Math.min(total, time));
  const showStatus = message => { get('status').textContent = message; };
  const textStrokeWidth = item => (item.strokeEnabled ?? ['outline', 'glow'].includes(item.style))
    ? item.strokeWidth ?? 4 : 0;
  const textStrokeColor = item => item.strokeColor ?? '#38230c';
  const textHasShadow = item => item.shadowEnabled ?? (item.style === 'shadow');
  const textHasGlow = item => item.glowEnabled ?? (item.style === 'glow');
  const textShadowColor = item => item.shadowColor ?? (item.style === 'shadow' ? item.effectColor : null) ?? '#000000';
  const textGlowColor = item => item.glowColor ?? (item.style === 'glow' ? item.effectColor : null) ?? '#ffc027';
  const textOpacity = (item, key) => Math.max(0, Math.min(100, Number(item[key] ?? 100)));
  const colorWithOpacity = (color, opacity) => {
    const match = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(color);
    return match ? `rgba(${parseInt(match[1], 16)}, ${parseInt(match[2], 16)}, ${parseInt(match[3], 16)}, ${opacity / 100})` : color;
  };
  const isNarrationCaption = item => !item.persistent && item.label !== '추가 텍스트';
  const captionRows = new WeakMap();
  const stickerLabels = { rectangle: '사각형', circle: '동그라미', star: '별' };
  const stickerLimits = shape => ['rectangle', 'image'].includes(shape) ? { width: 1090, height: 2000 } : { width: 480, height: 480 };
  const stickerMinimum = shape => shape === 'image' ? 1 : 16;
  const starPoints = [[.5, 0], [.65, .34], [1, .38], [.74, .64], [.81, 1],
    [.5, .81], [.19, 1], [.26, .64], [0, .38], [.35, .34]];
  let project, edit, registeredPlan, pendingPlan;
  let sources = new Map(), cuts = [], total = 0, current = 0, frame = 0, playing = false;
  let selected = { track: 'video', index: 0 }, activeText = 0, stamp = 0, generation = 0;
  let waveform = null;
  let graphics = new Map(), stickerImages = new Map(), objectAreas = [], objectDrag = null;
  let previewKind = null, activeDesign = 0;
  let objectGroup = [];
  let haveLastFrame = false, scrubFrame = 0;
  const frameTime = time => position(Math.round(time * 30) / 30);
  const undoStack = [], redoStack = [];
  let lastGroup = null, lastChange = 0;

  function snapshot() {
    const group = objectGroup.map(({ kind, item }) => ({ kind, index: objectList(kind).indexOf(item) }));
    return { data: JSON.stringify(edit), selected: { ...selected }, activeText, current, previewKind, activeDesign, group };
  }

  function refreshHistoryButtons() {
    get('undo').disabled = !undoStack.length;
    get('redo').disabled = !redoStack.length;
  }

  function change(apply, group = null, mergeMs = 850) {
    const before = snapshot();
    apply();
    if (before.data === JSON.stringify(edit)) return;
    const now = performance.now();
    if (!group || lastGroup !== group || now - lastChange > mergeMs || redoStack.length) {
      undoStack.push(before);
      if (undoStack.length > 100) undoStack.shift();
    }
    redoStack.length = 0;
    lastGroup = group;
    lastChange = now;
    refreshHistoryButtons();
  }

  function restoreHistory(redo) {
    const from = redo ? redoStack : undoStack;
    const to = redo ? undoStack : redoStack;
    const previous = from.pop();
    if (!previous) {
      showStatus(redo ? '다시 적용할 작업이 없어요.' : '되돌릴 작업이 없어요.');
      return;
    }
    const field = document.activeElement;
    const inline = field === get('caption-edit');
    const detailed = field && field === get('text-controls').querySelector('textarea');
    const listIndex = field?.matches('#mini-caption-list textarea') ? Number(field.closest('li').dataset.index) : null;
    const caret = inline || detailed || listIndex !== null ? field.selectionStart : null;
    to.push(snapshot());
    lastGroup = null;
    pause();
    const sameCaption = selected.track === previous.selected.track && selected.index === previous.selected.index;
    const sameText = activeText === previous.activeText;
    edit = JSON.parse(previous.data);
    ({ selected, activeText, current, previewKind, activeDesign } = previous);
    objectGroup = previous.group.flatMap(({ kind, index }) => {
      const item = objectList(kind)[index];
      return item ? [{ kind, item }] : [];
    });
    refreshClips(current);
    renderTextControls();
    refreshHistoryButtons();
    const target = inline && sameCaption && !get('caption-inline').hidden ? get('caption-edit') :
      detailed && sameText ? get('text-controls').querySelector('textarea') :
      listIndex !== null ? captionRows.get(edit.texts[listIndex])?.content : null;
    if (target) {
      target.focus({ preventScroll: true });
      target.setSelectionRange(caret, caret);
    }
    showStatus(redo ? '편집을 다시 적용했어요.' : '한 단계 되돌렸어요.');
  }

  get('undo').addEventListener('click', () => restoreHistory(false));
  get('redo').addEventListener('click', () => restoreHistory(true));

  function button(label, action) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.addEventListener('click', action);
    return element;
  }

  function field(label, input) {
    const wrapper = document.createElement('label');
    wrapper.append(document.createTextNode(label), input);
    return wrapper;
  }

  function number(label, value, min, max, step, onChange, live = false) {
    const input = document.createElement('input');
    Object.assign(input, { type: 'number', min, max, step, value: value ?? '' });
    input.defaultValue = value ?? '';
    if (value === null) input.placeholder = '혼합';
    const applyValue = () => {
      if (!Number.isFinite(input.valueAsNumber) || input.valueAsNumber < min || input.valueAsNumber > max + 0.0005) {
        return false;
      }
      if (!live || input.value !== input.defaultValue) {
        onChange(input.valueAsNumber);
        input.defaultValue = input.value;
      }
      return true;
    };
    if (live) input.addEventListener('input', applyValue);
    input.addEventListener('change', () => {
      if (!applyValue()) {
        input.value = input.defaultValue;
        showStatus('입력 범위를 확인해 주세요.');
      }
    });
    return field(label, input);
  }

  function dropdown(label, values, value, onChange) {
    const input = document.createElement('select');
    input.replaceChildren(...Object.entries(values).map(([key, name]) => new Option(name, key)));
    if (value === null) {
      const mixed = new Option('혼합', '');
      mixed.disabled = true;
      input.prepend(mixed);
    }
    input.value = value ?? '';
    input.addEventListener('change', () => onChange(input.value));
    return field(label, input);
  }

  function rememberFrame() {
    if (video.readyState < 2 || video.seeking) return;
    lastCtx.drawImage(video, 0, 0, lastFrame.width, lastFrame.height);
    haveLastFrame = true;
  }

  function paint() {
    objectAreas = [];
    if (!edit) return;
    ctx.fillStyle = '#111827';
    ctx.fillRect(0, 0, 720, 1280);
    const image = video.readyState >= 2 && !video.seeking ? video : haveLastFrame ? lastFrame : null;
    if (image) {
      const { brightness, contrast, saturation } = edit.color;
      ctx.filter = `brightness(${brightness}) contrast(${contrast}) saturate(${saturation})`;
      const videoTop = project.videoTop ?? 0;
      ctx.drawImage(image, 0, videoTop, 720, 1280 - videoTop);
      ctx.filter = 'none';
      if (edit.color.tint) {
        ctx.globalAlpha = .17;
        ctx.fillStyle = edit.color.tint;
        ctx.fillRect(0, 318, 720, 962);
        ctx.globalAlpha = 1;
      }
    }
    const time = Math.min(current, Math.max(0, total - 0.001));
    const layers = orderedObjects();
    for (const { item, index, kind } of layers) {
      if (kind === 'design') paintDesign(item, index);
      else if (kind === 'sticker') {
        if (time >= (item.start ?? 0) && time < (item.end ?? total)) paintSticker(item, index);
      }
      else if (item.text.trim() && (item.persistent || (time >= item.start && time < item.end))) paintText(item, index);
    }
    if (objectGroup.length) {
      for (const area of objectAreas) {
        if (inObjectGroup(area.kind, objectList(area.kind)[area.index])) paintBox(area, false);
      }
    } else {
      const area = selectedObjectArea();
      if (area) paintBox(area);
    }
    if (objectDrag && !objectDrag.resize && (objectDrag.snapX || objectDrag.snapY)) {
      const pixel = canvas.width / Math.max(1, canvas.clientWidth);
      ctx.save();
      ctx.strokeStyle = 'rgba(72, 230, 215, .9)';
      ctx.lineWidth = pixel * 1.5;
      ctx.setLineDash([pixel * 8, pixel * 6]);
      ctx.beginPath();
      if (objectDrag.snapX) { ctx.moveTo(360, 0); ctx.lineTo(360, 1280); }
      if (objectDrag.snapY) { ctx.moveTo(0, 640); ctx.lineTo(720, 640); }
      ctx.stroke();
      ctx.restore();
    }
    refreshLayerButtons(layers);
  }

  function snapToCenter(value, axis) {
    const coordinate = value * (axis === 'x' ? 7.2 : 12.8);
    const center = axis === 'x' ? 360 : 640;
    const tolerance = 24 * canvas.width / Math.max(1, canvas.clientWidth);
    return Math.abs(coordinate - center) <= tolerance ? { value: 50, snapped: true } : { value, snapped: false };
  }

  function paintDesign(item, index) {
    const asset = graphics.get(item.id);
    if (!asset) return;
    const placement = objectPlacement(item);
    const scale = placement.scale ?? 1;
    const width = Math.max(1, Math.round(asset.width * (placement.scaleX ?? scale)));
    const height = Math.max(1, Math.round(asset.height * (placement.scaleY ?? scale)));
    const left = Math.round(placement.x * 7.2 - width / 2);
    const top = Math.round(placement.y * 12.8 - height / 2);
    ctx.drawImage(asset.image, left, top, width, height);
    objectAreas.push({ kind: 'design', index, stretch: asset.stretch, left, top, right: left + width, bottom: top + height });
  }

  function paintText(item, index) {
    const lines = item.text.split(/\r?\n/);
    let size = item.size;
    ctx.font = `${size}px "LALA-${item.font}", "Malgun Gothic", sans-serif`;
    const width = Math.max(...lines.map(line => ctx.measureText(line).width));
    if (width > 660) size = Math.max(1, Math.floor(size * 660 / width));
    const placement = objectPlacement(item);
    const scale = placement.scale ?? 1;
    size = Math.max(1, Math.round(size * scale));
    ctx.font = `${size}px "LALA-${item.font}", "Malgun Gothic", sans-serif`;
    const alignment = item.align ?? 'center';
    ctx.textAlign = alignment;
    ctx.textBaseline = 'middle';
    const groupPosition = objectDrag?.allCaptions && isNarrationCaption(item) ? objectDrag : placement;
    const centerX = (groupPosition.x ?? 50) * 7.2;
    const centerY = groupPosition.y * 12.8;
    ctx.fillStyle = item.color;
    ctx.lineJoin = 'round';
    const strokeWidth = textStrokeWidth(item);
    const outlineRadius = strokeWidth > 0 ? Math.max(1, Math.round(strokeWidth * scale / 2)) : 0;
    const boldRadius = item.bold ? Math.max(1, Math.round(size * .04)) : 0;
    const inkPadding = outlineRadius + boldRadius;
    const effects = [];
    if (textHasGlow(item)) effects.push({ color: colorWithOpacity(textGlowColor(item), textOpacity(item, 'glowOpacity')), blur: 14, offsetX: 0, offsetY: 0 });
    if (textHasShadow(item)) {
      const angle = (Number(item.shadowAngle ?? 90) % 360) * Math.PI / 180;
      effects.push({ color: colorWithOpacity(textShadowColor(item), textOpacity(item, 'shadowOpacity')),
        blur: 8, offsetX: Math.cos(angle) * 3, offsetY: Math.sin(angle) * 3 });
    }
    const rows = lines.map((line, row) => ({
      line, y: centerY + (row - (lines.length - 1) / 2) * size * 1.22,
    }));
    for (const effect of effects) {
      ctx.save();
      // Shift the glyph off-canvas and put only its shadow back in the preview.
      ctx.shadowOffsetX = canvas.width * 3 + effect.offsetX * scale;
      ctx.shadowOffsetY = effect.offsetY * scale;
      ctx.shadowBlur = effect.blur * scale;
      ctx.shadowColor = effect.color;
      ctx.strokeStyle = effect.color;
      const lineWidth = 2 * (Math.round(5 * scale) + boldRadius);
      if (lineWidth) ctx.lineWidth = lineWidth;
      for (const { line, y } of rows) {
        const x = centerX - ctx.shadowOffsetX;
        if (lineWidth) ctx.strokeText(line, x, y);
        ctx.fillText(line, x, y);
      }
      ctx.restore();
    }
    const area = { kind: 'text', index, left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (const { line, y } of rows) {
      if (outlineRadius) {
        ctx.lineWidth = 2 * (outlineRadius + boldRadius);
        ctx.strokeStyle = colorWithOpacity(textStrokeColor(item), textOpacity(item, 'strokeOpacity'));
        ctx.strokeText(line, centerX, y);
      }
      if (boldRadius) {
        ctx.lineWidth = 2 * boldRadius;
        ctx.strokeStyle = item.color;
        ctx.strokeText(line, centerX, y);
      }
      ctx.fillText(line, centerX, y);
      if (line.trim()) {
        const lineWidth = ctx.measureText(line).width;
        const left = centerX - ({ left: 0, center: lineWidth / 2, right: lineWidth })[alignment];
        area.left = Math.min(area.left, left - inkPadding);
        area.right = Math.max(area.right, left + lineWidth + inkPadding);
        area.top = Math.min(area.top, y - size * .6 - inkPadding);
        area.bottom = Math.max(area.bottom, y + size * .6 + inkPadding);
      }
    }
    objectAreas.push(area);
  }

  function paintSticker(item, index) {
    const placement = objectPlacement(item);
    const width = placement.width ?? placement.size;
    const height = placement.height ?? placement.size;
    const left = Math.round(placement.x * 7.2 - width / 2);
    const top = Math.round(placement.y * 12.8 - height / 2);
    const area = { kind: 'sticker', stretch: true, index, left, top, right: left + width, bottom: top + height };
    if (item.shape === 'image') {
      const image = stickerImages.get(item.imageId);
      if (!image) return;
      ctx.drawImage(image, left, top, width, height);
      objectAreas.push(area);
      return;
    }
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = item.color;
    ctx.beginPath();
    if (item.shape === 'rectangle') ctx.rect(left, top, width, height);
    else if (item.shape === 'circle') ctx.ellipse(left + width / 2, top + height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
    else {
      starPoints.forEach(([x, y], point) => {
        const position = [left + x * width, top + y * height];
        if (point === 0) ctx.moveTo(...position);
        else ctx.lineTo(...position);
      });
      ctx.closePath();
    }
    ctx.fill();
    ctx.restore();
    objectAreas.push(area);
  }

  function previewIndex() {
    return previewKind === 'text' ? activeText : activeDesign;
  }

  function objectList(kind) {
    if (kind === 'text') return edit.texts;
    return (kind === 'design' ? edit.design : edit.stickers) ?? [];
  }

  function objectPlacement(item) {
    if (objectDrag?.allCaptions && isNarrationCaption(item)) {
      return { ...item, x: objectDrag.x, y: objectDrag.y };
    }
    if (objectDrag?.members?.includes(item)) {
      return { ...item, x: round((item.x ?? 50) + objectDrag.dx), y: round(item.y + objectDrag.dy) };
    }
    return objectDrag?.item === item ? objectDrag : item;
  }

  function inObjectGroup(kind, item) {
    return objectGroup.some(entry => entry.kind === kind && entry.item === item);
  }

  function toggleObjectSelection(kind, index) {
    const item = objectList(kind)[index];
    if (!item) return;
    lastGroup = null;
    const primary = previewKind && objectList(previewKind)[previewIndex()];
    if (!objectGroup.length && primary) objectGroup = [{ kind: previewKind, item: primary }];
    if (inObjectGroup(kind, item)) objectGroup = objectGroup.filter(entry => entry.item !== item);
    else objectGroup.push({ kind, item });
    if (objectGroup.length === 1) {
      const [entry] = objectGroup;
      selectPreviewObject(entry.kind, objectList(entry.kind).indexOf(entry.item));
      return;
    }
    pause();
    previewKind = null;
    selected = { track: 'video', index: 0 };
    const timed = inObjectGroup(kind, item) && !item.persistent && kind !== 'design';
    const start = item.start ?? 0;
    const end = item.end ?? total;
    refreshClips(timed && (current < start || current >= end) ? start : current);
    renderTextControls();
  }

  function clearObjectSelection() {
    const grouped = objectGroup.length;
    if (grouped) lastGroup = null;
    objectGroup = [];
    previewKind = null;
    if (grouped) refreshClips();
    renderTextControls();
    paint();
  }

  function orderedObjects() {
    return ['design', 'sticker', 'text'].flatMap(kind => objectList(kind).map((item, index) => ({ item, index, kind })))
      .map((entry, base) => ({ ...entry, order: entry.item.z ?? base }))
      .sort((a, b) => a.order - b.order);
  }

  function refreshLayerButtons(layers) {
    const area = selectedObjectArea();
    const index = objectAreas.indexOf(area);
    const canRaise = index >= 0 && index < objectAreas.length - 1;
    const canLower = index > 0;
    const layerIndex = area ? layers.findIndex(layer => layer.kind === area.kind && layer.index === area.index) : -1;
    const enabled = { up: canRaise, down: canLower,
      top: layerIndex >= 0 && layerIndex < layers.length - 1, bottom: layerIndex > 0 };
    for (const button of get('layer-actions').querySelectorAll('button')) {
      const disabled = !enabled[button.dataset.layer];
      if (button.disabled !== disabled) button.disabled = disabled;
    }
  }

  function moveLayer(direction) {
    const area = selectedObjectArea();
    const visibleIndex = objectAreas.indexOf(area);
    if (visibleIndex < 0) return;
    const layers = orderedObjects();
    const indexOf = hit => layers.findIndex(layer => layer.kind === hit.kind && layer.index === hit.index);
    const sourceIndex = indexOf(area);
    const neighbor = objectAreas[visibleIndex + (direction === 'up' ? 1 : -1)];
    const targetIndex = direction === 'top' ? layers.length - 1 : direction === 'bottom' ? 0 : neighbor ? indexOf(neighbor) : -1;
    if (targetIndex < 0 || sourceIndex === targetIndex) return;
    const [moved] = layers.splice(sourceIndex, 1);
    layers.splice(targetIndex, 0, moved);
    change(() => layers.forEach(({ item }, index) => { item.z = index; }));
    paint();
  }

  for (const button of get('layer-actions').querySelectorAll('button')) {
    button.addEventListener('click', () => moveLayer(button.dataset.layer));
  }

  function selectedObjectArea() {
    if (objectGroup.length) return null;
    return objectAreas.find(area => area.kind === previewKind &&
      area.index === previewIndex());
  }

  function boxGeometry(area) {
    const pixel = canvas.width / Math.max(1, canvas.clientWidth);
    const padX = Math.max(pixel * 2, (20 * pixel - (area.right - area.left)) / 2);
    const padY = Math.max(pixel * 2, (20 * pixel - (area.bottom - area.top)) / 2);
    const left = Math.max(pixel * 4, area.left - padX);
    const top = Math.max(pixel * 4, area.top - padY);
    const right = Math.min(720 - pixel * 4, area.right + padX);
    const bottom = Math.min(1280 - pixel * 4, area.bottom + padY);
    if (right <= left || bottom <= top) return null;
    const middleX = (left + right) / 2;
    const middleY = (top + bottom) / 2;
    const corners = [
      [left, top, 'nwse-resize', area.right, area.bottom],
      [right, top, 'nesw-resize', area.left, area.bottom],
      [left, bottom, 'nesw-resize', area.right, area.top],
      [right, bottom, 'nwse-resize', area.left, area.top],
    ];
    const edges = area.stretch ? [
      [left, middleY, 'ew-resize', area.right, null, 'x'],
      [right, middleY, 'ew-resize', area.left, null, 'x'],
      [middleX, top, 'ns-resize', null, area.bottom, 'y'],
      [middleX, bottom, 'ns-resize', null, area.top, 'y'],
    ] : [];
    return { pixel, left, top, right, bottom, handles: [...corners, ...edges] };
  }

  function paintBox(area, resize = true) {
    const box = boxGeometry(area);
    if (!box) return;
    const { pixel, left, top, right, bottom, handles } = box;
    ctx.save();
    ctx.strokeStyle = '#132d3d';
    ctx.lineWidth = pixel * 3;
    ctx.strokeRect(left, top, right - left, bottom - top);
    ctx.strokeStyle = '#6ef7e9';
    ctx.lineWidth = pixel * 1.5;
    ctx.strokeRect(left, top, right - left, bottom - top);
    ctx.fillStyle = '#6ef7e9';
    ctx.lineWidth = pixel;
    ctx.strokeStyle = '#132d3d';
    if (resize) {
      for (const [x, y] of handles) {
        ctx.fillRect(x - pixel * 3, y - pixel * 3, pixel * 6, pixel * 6);
        ctx.strokeRect(x - pixel * 3, y - pixel * 3, pixel * 6, pixel * 6);
      }
    }
    ctx.restore();
  }

  function previewPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return { x: (event.clientX - rect.left) * canvas.width / rect.width,
      y: (event.clientY - rect.top) * canvas.height / rect.height };
  }

  function objectUnder(point) {
    return objectAreas.findLast(area => {
      const pad = area.kind === 'text' ? 8 : 0;
      return point.x >= area.left - pad && point.x <= area.right + pad &&
        point.y >= area.top - pad && point.y <= area.bottom + pad;
    });
  }

  function resizeHandle(point, area) {
    const box = area && boxGeometry(area);
    if (!box) return null;
    const candidates = box.handles.map(([x, y], i) => ({ i, distance: Math.hypot(x - point.x, y - point.y) }));
    const closest = candidates.sort((a, b) => a.distance - b.distance)[0];
    if (closest.distance > 8 * box.pixel) return null;
    const [x, y, cursor, anchorX, anchorY, axis] = box.handles[closest.i];
    const dx = axis === 'y' ? 0 : x - (x === box.left ? box.right : box.left);
    const dy = axis === 'x' ? 0 : y - (y === box.top ? box.bottom : box.top);
    return { cursor, anchorX, anchorY, axis, dx, dy, stretch: area.stretch };
  }

  canvas.addEventListener('pointerdown', event => {
    if (!edit || !event.isPrimary || event.button !== 0) return;
    const start = previewPoint(event);
    const multiSelect = event.ctrlKey || event.metaKey;
    const area = selectedObjectArea();
    const resize = multiSelect ? null : resizeHandle(start, area);
    const hit = resize ? area : objectUnder(start);
    event.preventDefault();
    canvas.focus({ preventScroll: true });
    if (!hit) {
      if (!multiSelect) clearObjectSelection();
      return;
    }
    if (multiSelect) { toggleObjectSelection(hit.kind, hit.index); return; }
    pause();
    const hitItem = objectList(hit.kind)[hit.index];
    if (inObjectGroup(hit.kind, hitItem)) {
      objectDrag = { pointerId: event.pointerId, start, members: objectGroup.map(({ item }) => item), dx: 0, dy: 0 };
      canvas.setPointerCapture(event.pointerId);
      canvas.style.cursor = 'grabbing';
      return;
    }
    const group = !resize && hit.kind === 'text' && isNarrationCaption(edit.texts[hit.index]);
    const item = selectPreviewObject(hit.kind, hit.index);
    objectDrag = { ...item, item, kind: hit.kind, pointerId: event.pointerId, start, resize, x: item.x ?? 50,
      allCaptions: group };
    canvas.setPointerCapture(event.pointerId);
    canvas.style.cursor = resize?.cursor ?? 'grabbing';
  });

  canvas.addEventListener('pointermove', event => {
    const point = previewPoint(event);
    if (!objectDrag) {
      canvas.style.cursor = resizeHandle(point, selectedObjectArea())?.cursor ?? (objectUnder(point) ? 'grab' : '');
      return;
    }
    if (event.pointerId !== objectDrag.pointerId) return;
    const { item, start, resize, members } = objectDrag;
    if (members) {
      const xs = members.map(item => item.x ?? 50);
      const ys = members.map(item => item.y);
      let dx = round(Math.max(-Math.min(...xs), Math.min(100 - Math.max(...xs), (point.x - start.x) / 7.2)));
      let dy = round(Math.max(-Math.min(...ys), Math.min(100 - Math.max(...ys), (point.y - start.y) / 12.8)));
      const snapX = snapToCenter((Math.min(...xs) + Math.max(...xs)) / 2 + dx, 'x');
      const snapY = snapToCenter((Math.min(...ys) + Math.max(...ys)) / 2 + dy, 'y');
      if (snapX.snapped) dx = round(dx + 50 - ((Math.min(...xs) + Math.max(...xs)) / 2 + dx));
      if (snapY.snapped) dy = round(dy + 50 - ((Math.min(...ys) + Math.max(...ys)) / 2 + dy));
      objectDrag.dx = dx;
      objectDrag.dy = dy;
      objectDrag.snapX = snapX.snapped;
      objectDrag.snapY = snapY.snapped;
      paint();
      return;
    }
    const clamp = value => round(Math.max(0, Math.min(100, value)));
    const x = item.x ?? 50;
    const y = item.y;
    if (resize) {
      objectDrag.snapX = objectDrag.snapY = false;
      const { dx, dy, anchorX, anchorY, axis, stretch } = resize;
      const factor = 1 + ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx ** 2 + dy ** 2);
      let ratioX, ratioY;
      if (stretch) {
        const sticker = objectDrag.kind === 'sticker';
        const baseX = sticker ? (item.width ?? item.size) : (item.scaleX ?? item.scale ?? 1);
        const baseY = sticker ? (item.height ?? item.size) : (item.scaleY ?? item.scale ?? 1);
        const minimum = sticker ? stickerMinimum(item.shape) : .25;
        const limits = sticker ? stickerLimits(item.shape) : { width: 4, height: 4 };
        const quantize = sticker ? Math.round : round;
        const minRatio = Math.max(axis === 'y' ? 0 : minimum / baseX, axis === 'x' ? 0 : minimum / baseY);
        const maxRatio = Math.min(axis === 'y' ? Infinity : limits.width / baseX, axis === 'x' ? Infinity : limits.height / baseY);
        const ratio = Math.min(maxRatio, Math.max(minRatio, factor));
        const width = axis === 'y' ? baseX : quantize(baseX * ratio);
        const height = axis === 'x' ? baseY : quantize(baseY * ratio);
        ratioX = width / baseX;
        ratioY = height / baseY;
        if (sticker) Object.assign(objectDrag, { width, height });
        else Object.assign(objectDrag, { scaleX: width, scaleY: height });
      } else {
        const baseScale = item.scale ?? 1;
        objectDrag.scale = round(Math.min(4, Math.max(.25, baseScale * factor)));
        ratioX = ratioY = objectDrag.scale / baseScale;
      }
      if (axis !== 'y') objectDrag.x = clamp((anchorX + (x * 7.2 - anchorX) * ratioX) / 7.2);
      if (axis !== 'x') objectDrag.y = clamp((anchorY + (y * 12.8 - anchorY) * ratioY) / 12.8);
    } else {
      const snappedX = snapToCenter(clamp(x + (point.x - start.x) / 7.2), 'x');
      const snappedY = snapToCenter(clamp(y + (point.y - start.y) / 12.8), 'y');
      objectDrag.x = snappedX.value;
      objectDrag.y = snappedY.value;
      objectDrag.snapX = snappedX.snapped;
      objectDrag.snapY = snappedY.snapped;
    }
    paint();
  });

  function finishObjectDrag(event) {
    if (event.pointerId !== objectDrag?.pointerId) return;
    const { item, kind, x, y, scale, scaleX, scaleY, width, height, allCaptions: group, members, dx, dy } = objectDrag;
    objectDrag = null;
    canvas.style.cursor = '';
    if (members) {
      if (event.type === 'pointerup' && edit && (dx || dy)) {
        change(() => {
          for (const member of members) {
            if (dx) member.x = round((member.x ?? 50) + dx);
            if (dy) member.y = round(member.y + dy);
          }
        });
        renderTextControls();
      }
      if (edit) paint();
      return;
    }
    if (event.type === 'pointerup' && edit && objectList(kind).includes(item)) {
      change(() => {
        if (group) {
          if (x !== (item.x ?? 50) || y !== item.y) {
            for (const caption of narrationCaptions()) Object.assign(caption, { x, y });
          }
          return;
        }
        if (x !== (item.x ?? 50)) item.x = x;
        if (y !== item.y) item.y = y;
        if (scale !== undefined && scale !== (item.scale ?? 1)) item.scale = scale;
        if (scaleX !== undefined && scaleX !== (item.scaleX ?? item.scale ?? 1)) item.scaleX = scaleX;
        if (scaleY !== undefined && scaleY !== (item.scaleY ?? item.scale ?? 1)) item.scaleY = scaleY;
        if (kind === 'sticker') {
          if (width !== undefined && width !== (item.width ?? item.size)) item.width = width;
          if (height !== undefined && height !== (item.height ?? item.size)) item.height = height;
        }
      });
      if (kind === 'text') renderTextControls();
      if (kind === 'sticker') renderStickerControls();
    }
    if (edit) paint();
  }

  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(type, finishObjectDrag);
  }

  function sync(force = false) {
    if (!edit) return;
    const time = Math.min(current, Math.max(0, total - 0.001));
    const cut = cuts.find(item => time < item.end) || cuts.at(-1);
    const source = sources.get(cut.id);
    if (video.getAttribute('src') !== source.url) {
      rememberFrame();
      video.src = source.url;
      force = true;
    }
    const target = cut.in + time - cut.start;
    if (video.readyState >= 1 && Math.abs(video.currentTime - target) > (force ? .008 : .22)) {
      rememberFrame();
      video.currentTime = target;
    }
    if (playing && video.paused && video.readyState >= 2) video.play().catch(() => {});
    const audio = edit.audio.find(item => time >= item.at && time < item.at + durationOf(item));
    if (audio && sound.readyState >= 1) {
      const audioTime = audio.in + time - audio.at;
      sound.volume = audio.gain * channelGain('voice');
      if (Math.abs(sound.currentTime - audioTime) > (force ? .008 : .18)) sound.currentTime = audioTime;
      if (playing && sound.paused) sound.play().catch(() => {});
    } else sound.pause();
    for (const [index, clip] of (edit.effects ?? []).entries()) {
      const player = effectPlayers[index]?.player;
      if (!player) continue;
      const offset = time - clip.at;
      if (!playing || offset < 0 || offset >= player.duration || player.readyState < 1) {
        player.pause();
        continue;
      }
      setEffectVolume(player, clip.gain * channelGain('effects'));
      if (player.paused || Math.abs(player.currentTime - offset) > (force ? .008 : .14)) player.currentTime = offset;
      if (player.paused) player.play().catch(() => {});
    }
    updatePlayhead();
    if (!video.seeking) paint();
  }

  function updatePlayhead() {
    const head = get('playhead');
    const previewScrubber = get('preview-scrubber');
    get('time').textContent = `${current.toFixed(2)} / ${total.toFixed(2)}초`;
    previewScrubber.max = total.toFixed(3);
    previewScrubber.value = current.toFixed(3);
    previewScrubber.disabled = !edit || total <= 0;
    head.style.left = (total ? current / total * 100 : 0) + '%';
    head.setAttribute('aria-valuemax', total.toFixed(3));
    head.setAttribute('aria-valuenow', current.toFixed(3));
    head.setAttribute('aria-valuetext', current.toFixed(2) + '초');
  }

  function renderRuler() {
    const ruler = get('ruler');
    const step = [0.5, 1, 2, 3, 5, 10, 15, 30].find(value => total / value <= 9) || 30;
    const ticks = document.createDocumentFragment();
    for (let time = 0; time < total - step * .25; time += step) {
      const tick = document.createElement('div');
      const label = document.createElement('span');
      tick.className = 'mini-tick';
      tick.style.left = time / total * 100 + '%';
      label.textContent = time + '초';
      tick.append(label);
      ticks.append(tick);
    }
    ruler.replaceChildren(ticks);
  }

  function seek(time) {
    cancelAnimationFrame(scrubFrame);
    scrubFrame = 0;
    current = position(time);
    sync(true);
  }

  function queueScrub(time) {
    current = frameTime(time);
    updatePlayhead();
    if (!scrubFrame) scrubFrame = requestAnimationFrame(() => {
      scrubFrame = 0;
      sync(true);
    });
  }

  get('preview-scrubber').addEventListener('input', event => {
    if (!edit) return;
    pause();
    queueScrub(Number(event.currentTarget.value));
  });
  get('preview-scrubber').addEventListener('change', event => {
    if (!edit) return;
    seek(frameTime(Number(event.currentTarget.value)));
  });

  for (const element of [get('ruler'), get('playhead')]) {
    element.addEventListener('pointerdown', event => {
      if (!edit || !event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      pause();
      const rect = get('ruler').getBoundingClientRect();
      const head = get('playhead');
      const draggingHead = element === head;
      const headX = rect.left + current / total * rect.width;
      const offsetX = draggingHead ? event.clientX - headX : 0;
      const timeAt = x => (x - rect.left - offsetX) / rect.width * total;
      const pointer = event.pointerId;
      head.focus({ preventScroll: true });
      element.setPointerCapture(pointer);
      if (!draggingHead) queueScrub(timeAt(event.clientX));
      function move(next) {
        if (next.pointerId === pointer) queueScrub(timeAt(next.clientX));
      }
      function finish(next) {
        if (next.pointerId !== pointer) return;
        element.removeEventListener('pointermove', move);
        element.removeEventListener('pointerup', finish);
        element.removeEventListener('pointercancel', finish);
        seek(next.type === 'pointercancel' ? current : frameTime(timeAt(next.clientX)));
      }
      element.addEventListener('pointermove', move);
      element.addEventListener('pointerup', finish);
      element.addEventListener('pointercancel', finish);
    });
  }

  get('playhead').addEventListener('keydown', event => {
    if (!edit || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    pause();
    const direction = event.key === 'ArrowLeft' ? -1 : 1;
    seek(event.key === 'Home' ? 0 : event.key === 'End' ? total :
      frameTime(current + direction * (event.shiftKey ? 10 : 1) / 30));
  });

  function pause() {
    playing = false;
    cancelAnimationFrame(frame);
    video.pause();
    sound.pause();
    effectSample.pause();
    for (const effect of effectPlayers) effect?.player.pause();
    get('play').textContent = '재생';
  }

  function tick(now) {
    current = position(current + (now - stamp) / 1000);
    stamp = now;
    sync();
    if (current >= total) pause();
    else if (playing) frame = requestAnimationFrame(tick);
  }

  function togglePlayback() {
    if (playing) { pause(); return; }
    if (current >= total) current = 0;
    effectSample.pause();
    if (effectPlayers.some(Boolean)) resumeEffectAudio();
    playing = true;
    stamp = performance.now();
    get('play').textContent = '일시정지';
    sync(true);
    frame = requestAnimationFrame(tick);
  }
  get('play').addEventListener('click', togglePlayback);
  video.addEventListener('loadeddata', () => sync(true));
  video.addEventListener('seeked', () => { if (edit) paint(); });
  sound.addEventListener('loadeddata', () => sync(true));

  async function readWaveform(url, serial) {
    const audioContext = new AudioContext();
    try {
      const response = await fetch(url);
      if (!response.ok) return;
      const decoded = await audioContext.decodeAudioData(await response.arrayBuffer());
      if (serial !== generation) return;
      const samples = decoded.getChannelData(0);
      const peaks = new Float32Array(Math.ceil(decoded.duration * 100));
      for (let index = 0; index < samples.length; index++) {
        const bin = Math.floor(index / decoded.sampleRate * 100);
        peaks[bin] = Math.max(peaks[bin], Math.abs(samples[index]));
      }
      waveform = peaks;
      renderLanes();
      sync();
    } finally { await audioContext.close(); }
  }

  function waveCanvas(clip, isSelected) {
    const graph = document.createElement('canvas');
    graph.className = 'mini-wave';
    graph.width = 340;
    graph.height = 34;
    graph.setAttribute('aria-hidden', 'true');
    if (!waveform) return graph;
    const ink = graph.getContext('2d');
    ink.fillStyle = isSelected ? '#b7f5e4' : 'rgba(26,110,88,.65)';
    for (let x = 0; x < graph.width; x += 3) {
      const from = Math.floor((clip.in + durationOf(clip) * x / graph.width) * 100);
      const to = Math.ceil((clip.in + durationOf(clip) * (x + 3) / graph.width) * 100);
      let peak = 0;
      for (let i = from; i < to; i++) peak = Math.max(peak, waveform[i] || 0);
      const height = Math.min(32, 2 + peak * 61);
      ink.fillRect(x, (34 - height) / 2, 2, height);
    }
    return graph;
  }

  function nearestAudioPosition(clip, index, wanted) {
    const rest = edit.audio.filter((_, i) => i !== index).sort((a, b) => a.at - b.at);
    const length = durationOf(clip);
    const maximum = Math.max(0, total - 0.05);
    const choices = [];
    let lower = 0;
    for (const item of rest) {
      const upper = Math.min(maximum, item.at - length);
      if (lower <= upper + .0005) choices.push(Math.max(lower, Math.min(upper, wanted)));
      lower = Math.max(lower, item.at + durationOf(item));
    }
    if (lower <= maximum) choices.push(Math.max(lower, Math.min(maximum, wanted)));
    return round(choices.sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))[0] ?? clip.at);
  }

  const effectLength = clip => effectAssets.get(clip.id)?.duration ?? .25;
  const effectMaxStart = () => Math.max(0, round(total - 1 / 30));
  const clipStart = (track, clip) => track === 'audio' || track === 'effect' ? clip.at : (clip.start ?? 0);
  const clipEnd = (track, clip) => track === 'effect' ? round(clip.at + effectLength(clip)) :
    track === 'audio' ? round(clip.at + durationOf(clip)) : (clip.end ?? total);
  const timedClips = track => track === 'audio' ? edit.audio :
    track === 'effect' ? (edit.effects ?? []) :
    track === 'sticker' ? (edit.stickers ?? []) : edit.texts.filter(item => !item.persistent);
  const stackedTrack = track => track === 'caption' || track === 'sticker' || track === 'effect';

  function snapPosition(wanted, targets, tolerance, low, high) {
    const value = Math.max(low, Math.min(high, wanted));
    let snap;
    let distance = tolerance;
    for (const target of targets) {
      const gap = Math.abs(wanted - target);
      if (target >= low - .0005 && target <= high + .0005 && gap <= distance) {
        snap = target;
        distance = gap;
      }
    }
    return { value: round(snap ?? value), snap };
  }

  function attachDrag(wrapper, lane, track, clip, index, from) {
    wrapper.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary) return;
      if ((event.ctrlKey || event.metaKey) && ['caption', 'sticker'].includes(track)) return;
      const side = event.target.closest('[data-side]')?.dataset.side;
      const bounds = lane.getBoundingClientRect();
      const source = track === 'video' ? sources.get(clip.id) : null;
      const neighbors = track === 'video' ? [] : timedClips(track).filter(item => item !== clip);
      const edges = neighbors.flatMap(item => [clipStart(track, item), clipEnd(track, item)]);
      const tolerance = Math.min(.35, 9 * total / bounds.width);
      const startX = event.clientX;
      let dragging = false;
      let result;
      let marker;
      let captionMove;
      let reorderPlan;
      const percent = time => time / total * 100 + '%';
      const select = () => { selected = { track, index }; };

      function mark(time) {
        if (time == null) { marker?.remove(); marker = null; return; }
        if (!marker) {
          marker = document.createElement('i');
          marker.className = 'mini-drop';
          lane.append(marker);
        }
        marker.style.left = `min(calc(100% - 3px), ${percent(time)})`;
      }

      function moveTimed(wanted, length) {
        const starts = [0, ...neighbors.map(item => clipEnd(track, item))];
        const before = neighbors.map(item => round(clipStart(track, item) - length));
        const maximum = track === 'audio' ? Math.max(0, total - .05) : Math.max(0, total - length);
        const candidates = [...starts, ...before].filter(value => track !== 'audio' ||
          Math.abs(nearestAudioPosition(clip, index, value) - value) <= .0005);
        const snapped = snapPosition(wanted, candidates, tolerance, 0, maximum);
        mark(snapped.snap != null && !starts.includes(snapped.snap) ? snapped.snap + length : snapped.snap);
        return track === 'audio' ? nearestAudioPosition(clip, index, snapped.value) : snapped.value;
      }

      function move(next) {
        if (next.pointerId !== event.pointerId) return;
        const distance = next.clientX - startX;
        if (!dragging && Math.abs(distance) < 4) return;
        if (!dragging) {
          dragging = true;
          pause();
          if (objectGroup.length) {
            objectGroup = [];
            lastGroup = null;
            renderTextControls();
            paint();
          }
          select();
          wrapper.dataset.dragging = '';
          get('status').textContent = '';
        }
        const delta = distance / bounds.width * total;
        if (track === 'effect') {
          const snapped = snapPosition(from + delta, [0, ...cuts.map(cut => cut.start), ...edges], tolerance, 0, effectMaxStart());
          result = snapped.value;
          mark(snapped.snap);
          wrapper.style.left = percent(result);
          wrapper.style.width = percent(Math.min(effectLength(clip), total - result));
          showStatus('효과음 위치 ' + result.toFixed(2) + '초');
        } else if (stackedTrack(track)) {
          let start = clipStart(track, clip);
          let end = clipEnd(track, clip);
          if (track === 'sticker') end = Math.min(end, total);
          const duration = end - start;
          if (side) {
            const inward = side === 'in';
            const minDuration = track === 'sticker' ? Math.min(.08, duration) : .08;
            const snapped = snapPosition((inward ? start : end) + delta, [0, ...edges, total], tolerance,
              inward ? 0 : start + minDuration, inward ? end - minDuration : Math.max(total, start + minDuration));
            if (inward) start = snapped.value;
            else end = snapped.value;
            mark(snapped.snap);
          } else {
            start = moveTimed(start + delta, duration);
            end = start + duration;
          }
          result = { start: round(start), end: round(end) };
          wrapper.style.left = percent(result.start);
          wrapper.style.width = percent(Math.min(total, result.end) - result.start);
          showStatus(`${track === 'sticker' ? '스티커' : '자막'} ${result.start.toFixed(2)}–${result.end.toFixed(2)}초`);
        } else if (track === 'audio') {
          const end = clipEnd(track, clip);
          result = { at: clip.at, in: clip.in, out: clip.out };
          if (side === 'in') {
            const prior = Math.max(...neighbors.filter(item => clipEnd(track, item) <= from).map(item => clipEnd(track, item)), 0);
            const snapped = snapPosition(from + delta, [0, ...edges], tolerance,
              Math.max(prior, from - clip.in), end - .08);
            result.at = snapped.value;
            result.in = round(clip.in + result.at - from);
            mark(snapped.snap);
          } else if (side === 'out') {
            const following = Math.min(...neighbors.filter(item => item.at >= end).map(item => item.at), Infinity);
            const snapped = snapPosition(end + delta, [...edges, total], tolerance,
              from + .08, Math.min(following, end + project.voice.duration - clip.out));
            result.out = round(clip.out + snapped.value - end);
            mark(snapped.snap);
          } else {
            result.at = moveTimed(from + delta, durationOf(clip));
            if (edit.linkTracks !== false && captionMove?.at !== result.at) {
              const shift = round(result.at - clip.at);
              const plan = shift ? planCaptions(item =>
                captionSegments(item, [[0, clip.at, 0], [clip.at, end, shift], [end, Infinity, 0]])) : null;
              captionMove = { at: result.at, plan };
              renderCaptionLane(plan?.captions ?? edit.texts, false);
            }
          }
          wrapper.style.left = percent(result.at);
          wrapper.style.width = percent(Math.min(durationOf(result), total - result.at));
          showStatus('오디오 위치 ' + result.at.toFixed(2) + '초');
        } else if (side) {
          const value = side === 'in' ? Math.max(0, Math.min(clip.out - .10, clip.in + delta)) :
            Math.max(clip.in + .10, Math.min(source.out, clip.out + delta));
          result = round(value);
          if (side === 'in') wrapper.style.left = percent(from + result - clip.in);
          wrapper.style.width = percent(side === 'in' ? clip.out - result : result - clip.in);
          showStatus((side === 'in' ? '원본 시작 ' : '원본 끝 ') + result.toFixed(2) + '초');
        } else {
          const time = (next.clientX - bounds.left) / bounds.width * total;
          const remaining = cuts.filter((_, i) => i !== index);
          const destination = remaining.filter(item => (item.start + item.end) / 2 < time).length;
          if (edit.linkTracks !== false && destination !== result) {
            reorderPlan = destination === index ? null : planVideoReorder(index, destination);
            renderAudioLane(reorderPlan?.audio ?? edit.audio, false);
            renderCaptionLane(reorderPlan?.text.captions ?? edit.texts, false);
          }
          result = destination;
          mark(remaining[result]?.start ?? total);
          wrapper.style.transform = `translateX(${distance}px)`;
        }
      }

      function finish(next) {
        if (next.pointerId !== event.pointerId) return;
        wrapper.removeEventListener('pointermove', move);
        wrapper.removeEventListener('pointerup', finish);
        wrapper.removeEventListener('pointercancel', finish);
        if (!dragging) {
          if (next.type === 'pointerup') selectClip(track, index, current, true);
          return;
        }
        if (next.type === 'pointercancel') { refreshClips(); return; }
        if (track === 'effect') {
          change(() => { clip.at = result; });
          selectClip(track, index, result, true);
          showStatus('효과음 위치를 ' + result.toFixed(2) + '초로 옮겼어요.');
          return;
        } else if (track === 'caption') {
          change(() => Object.assign(edit.texts[index], result));
          selectClip(track, index, current);
        } else if (track === 'sticker') {
          if (round(result.end - result.start) >= .08) change(() => Object.assign(clip, result));
          selectClip(track, index, current);
        } else if (track === 'audio') {
          const from = side === 'in' ? clip.at : clipEnd('audio', result);
          const until = side === 'in' ? result.at : clipEnd('audio', clip);
          const updateAudio = () => Object.assign(edit.audio[index], result);
          if (side && from < until) {
            if (!changeAudioTiming(clip, from, until, 'trim', updateAudio)) { refreshClips(); return; }
          } else {
            const plan = captionMove?.plan;
            if (plan && !validCaptionPlan(plan)) { refreshClips(); return; }
            change(() => {
              updateAudio();
              if (plan) applyCaptionPlan(plan);
            });
          }
          refreshClips();
          if (side || captionMove?.plan) renderTextControls();
        } else if (side) {
          const edge = round(side === 'in' ? clip.start : clip.end);
          const removed = round(side === 'in' ? result - clip.in : clip.out - result);
          const from = side === 'out' && removed > 0 ? round(edge - removed) : edge;
          const until = side === 'in' && removed > 0 ? round(edge + removed) : edge;
          if (!changeVideoTiming(from, until, Math.max(0, -removed), () => { edit.cuts[index][side] = result; })) {
            refreshClips();
            return;
          }
          refreshClips();
          renderTextControls();
        } else {
          if (reorderPlan && !validVideoReorder(reorderPlan)) { refreshClips(); return; }
          change(() => {
            const [moved] = edit.cuts.splice(index, 1);
            edit.cuts.splice(result, 0, moved);
            if (reorderPlan) {
              edit.audio = reorderPlan.audio;
              applyCaptionPlan(reorderPlan.text);
            }
          });
          selected.index = result;
          refreshClips();
          if (reorderPlan) renderTextControls();
        }
        showStatus('');
      }

      wrapper.setPointerCapture(event.pointerId);
      wrapper.addEventListener('pointermove', move);
      wrapper.addEventListener('pointerup', finish);
      wrapper.addEventListener('pointercancel', finish);
    });
  }

  function renderLane(track, entries, interactive = true) {
    const lane = get(track + '-track');
    const tiles = [];
    const rowEnds = [];
    entries.forEach(({ clip, index, from, label, duration }) => {
      const length = Math.min(duration, total - from);
      if (length <= 0) return;
      const kind = { caption: 'text', sticker: 'sticker' }[track];
      const tile = button('', event => {
        if (kind && (event.ctrlKey || event.metaKey)) {
          toggleObjectSelection(kind, index);
          get('playhead').focus({ preventScroll: true });
        } else selectClip(track, index, current, true);
      });
      const wrapper = document.createElement('div');
      wrapper.className = 'mini-clip';
      wrapper.dataset.index = index;
      wrapper.style.left = from / total * 100 + '%';
      wrapper.style.width = length / total * 100 + '%';
      if (stackedTrack(track)) {
        let row = rowEnds.findIndex(end => end <= from + .0005);
        if (row < 0) row = rowEnds.length;
        rowEnds[row] = from + length;
        wrapper.style.top = (3 + row * 35) + 'px';
        tile.title = label;
      }
      const name = document.createElement('span');
      name.className = 'mini-clip-label';
      name.textContent = label;
      const isSelected = objectGroup.length ? Boolean(kind && inObjectGroup(kind, clip)) :
        selected.track === track && selected.index === index;
      if (track === 'audio') tile.append(waveCanvas(clip, isSelected));
      tile.append(name);
      tile.setAttribute('aria-pressed', String(isSelected));
      wrapper.append(tile);
      for (const side of track === 'effect' ? [] : ['in', 'out']) {
        const grip = document.createElement('span');
        grip.className = 'mini-grip';
        grip.dataset.side = side;
        grip.title = side === 'in' ? '시작점 조절' : '끝점 조절';
        wrapper.append(grip);
      }
      if (interactive) attachDrag(wrapper, lane, track, clip, index, from);
      tiles.push(wrapper);
    });
    lane.replaceChildren(...tiles);
    if (stackedTrack(track)) lane.style.height = (39 + Math.max(0, rowEnds.length - 1) * 35) + 'px';
  }

  function renderCaptionLane(texts, interactive = true) {
    get('caption-track').inert = !interactive;
    renderLane('caption', texts.flatMap((clip, index) => clip.persistent ? [] : [{
      clip, index, from: clip.start, duration: clip.end - clip.start, label: clip.text || clip.label,
    }]).sort((a, b) => a.from - b.from), interactive);
  }

  function renderAudioLane(audio, interactive = true) {
    get('audio-track').inert = !interactive;
    renderLane('audio', audio.map((clip, index) => ({ clip, index, from: clip.at, duration: durationOf(clip),
      label: '음성 ' + (index + 1) })), interactive);
  }

  function renderEffectLane() {
    renderLane('effect', (edit.effects ?? []).map((clip, index) => ({
      clip, index, from: clip.at, duration: effectLength(clip), label: effectAssets.get(clip.id)?.label ?? clip.id,
    })).sort((a, b) => a.from - b.from));
  }

  function stickerLabel(item, index) {
    return item.shape === 'image' ? item.label : stickerLabels[item.shape] + ' 스티커 ' + (index + 1);
  }

  function renderStickerLane() {
    renderLane('sticker', timedClips('sticker').map((clip, index) => {
      const from = clipStart('sticker', clip);
      return { clip, index, from, duration: clipEnd('sticker', clip) - from, label: stickerLabel(clip, index) };
    }).sort((a, b) => a.from - b.from));
  }

  function renderLanes() {
    let start = 0;
    cuts = edit.cuts.map(clip => {
      const result = { ...clip, start, end: start + durationOf(clip) };
      start = result.end;
      return result;
    });
    total = start;
    renderRuler();
    renderLane('video', cuts.map((clip, index) => ({ clip, index, from: clip.start, duration: durationOf(clip),
      label: sources.get(clip.id).label })));
    renderAudioLane(edit.audio);
    renderEffectLane();
    renderCaptionLane(edit.texts);
    renderStickerLane();
  }

  for (const type of ['video', 'audio', 'effect', 'caption', 'sticker']) {
    const lane = get(type + '-track');
    lane.addEventListener('pointerdown', event => {
      if (!edit || event.target !== lane || event.button !== 0) return;
      const rect = lane.getBoundingClientRect();
      pause();
      seek(frameTime((event.clientX - rect.left) / rect.width * total));
      get('playhead').focus({ preventScroll: true });
    });
  }

  function selectClip(track, index, time, focusSelection = false) {
    if (objectGroup.length) lastGroup = null;
    objectGroup = [];
    if (track === 'effect') {
      const clip = edit.effects?.[index];
      if (!clip) return;
      pause();
      selected = { track, index };
      previewKind = null;
      refreshClips(clip.at);
      renderTextControls();
      if (focusSelection) get('effect-track').querySelector('[data-index="' + index + '"] button')?.focus({ preventScroll: true });
      return;
    }
    if (track === 'sticker') {
      pause();
      selectPreviewObject('sticker', index, time);
      if (focusSelection) get('playhead').focus({ preventScroll: true });
      return;
    }
    const fromCaptionList = focusSelection === 'caption-list';
    selected = { track, index, fromCaptionList };
    pause();
    previewKind = track === 'caption' ? 'text' : null;
    if (track === 'caption') activeText = index;
    refreshClips(time);
    renderTextControls();
    if (track === 'caption' && focusSelection && !fromCaptionList) get('caption-edit').focus({ preventScroll: true });
  }

  function refreshClips(time = current) {
    renderLanes();
    syncEffectPlayers();
    renderVolumeControls();
    get('remove-effect').hidden = selected.track !== 'effect';
    const linked = edit.linkTracks !== false;
    const linkButton = get('link-tracks');
    const linkLabel = linked ? '트랙 연결 켜짐' : '트랙 연결 꺼짐';
    linkButton.setAttribute('aria-pressed', String(linked));
    linkButton.setAttribute('aria-label', linkLabel);
    linkButton.title = linkLabel;
    get('restore-audio').hidden = !project.voice || edit.audio.length > 0;
    const caption = selected.track === 'caption' ? edit.texts[selected.index] : null;
    get('caption-inline').hidden = !caption || selected.fromCaptionList;
    if (caption) get('caption-edit').value = caption.text;
    renderCaptionList();
    seek(time);
  }

  function channelGain(channel) {
    return edit.mixer?.[channel] ?? 1;
  }

  function resumeEffectAudio() {
    const AudioEngine = window.AudioContext ?? window.webkitAudioContext;
    if (!AudioEngine) return;
    effectContext ??= new AudioEngine();
    if (effectContext.state === 'suspended') effectContext.resume().catch(() => {});
  }

  function setEffectVolume(player, value) {
    if (!effectContext) {
      player.volume = Math.min(1, value);
      return;
    }
    let nodes = effectNodes.get(player);
    if (!nodes) {
      const source = effectContext.createMediaElementSource(player);
      const gain = effectContext.createGain();
      source.connect(gain);
      gain.connect(effectContext.destination);
      nodes = { source, gain };
      effectNodes.set(player, nodes);
    }
    player.volume = 1;
    nodes.gain.gain.value = value;
  }

  const gainInputs = [...get('volume-controls').querySelectorAll('input[data-gain]')];
  function renderVolumeControls() {
    for (const field of gainInputs) {
      field.value = Math.round(channelGain(field.dataset.gain) * 100);
      field.parentElement.querySelector('output').textContent = field.value + '%';
    }
  }

  get('volume').addEventListener('click', () => {
    const panel = get('volume-controls');
    panel.hidden = !panel.hidden;
    get('volume').setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) renderVolumeControls();
  });

  for (const field of gainInputs) {
    field.addEventListener('input', () => {
      const key = field.dataset.gain;
      const value = field.valueAsNumber / 100;
      change(() => { (edit.mixer ??= {})[key] = value; }, 'volume-' + key);
      field.parentElement.querySelector('output').textContent = field.value + '%';
      setEffectVolume(effectSample, .46 * channelGain('effects'));
      sync();
    });
  }

  function renderEffectCatalog() {
    const items = [...effectAssets.values()].map(effect => {
      const row = document.createElement('li');
      const name = button(effect.label, () => addEffect(effect));
      const preview = button('', () => listenEffect(effect));
      name.className = 'mini-effect-name';
      name.title = '현재 재생 위치에 추가';
      preview.className = 'mini-effect-preview';
      preview.title = '미리 듣기';
      preview.setAttribute('aria-label', effect.label + ' 미리 듣기');
      row.append(name, preview);
      return row;
    });
    get('effect-title').textContent = items.length ? '효과음 (' + items.length + '개)' : '효과음';
    get('effect-catalog').replaceChildren(...items);
    get('effect-catalog').hidden = get('effect-tip').hidden = !items.length;
    get('effect-empty').hidden = Boolean(items.length);
  }

  function syncEffectPlayers() {
    const clips = edit.effects ?? [];
    const previous = effectPlayers;
    effectPlayers = clips.map((clip, index) => {
      const asset = effectAssets.get(clip.id);
      if (!asset) return null;
      if (previous[index]?.id === clip.id) return previous[index];
      const player = new Audio(asset.url);
      player.preload = 'auto';
      return { id: clip.id, player };
    });
    for (const [index, old] of previous.entries()) {
      if (!old || old === effectPlayers[index]) continue;
      old.player.pause();
      const nodes = effectNodes.get(old.player);
      if (nodes) {
        nodes.source.disconnect();
        nodes.gain.disconnect();
        effectNodes.delete(old.player);
      }
    }
  }

  function removeEffect(index) {
    if (!edit.effects?.[index]) return;
    pause();
    change(() => edit.effects.splice(index, 1));
    if (selected.track === 'effect' && selected.index === index) selected = { track: 'video', index: 0 };
    else if (selected.track === 'effect' && selected.index > index) selected.index--;
    refreshClips();
    showStatus('선택한 효과음을 삭제했어요.');
  }

  get('remove-effect').addEventListener('click', () => {
    if (selected.track === 'effect') {
      removeEffect(selected.index);
      get('playhead').focus({ preventScroll: true });
    }
  });

  function listenEffect(effect) {
    pause();
    resumeEffectAudio();
    effectSample.src = effect.url;
    setEffectVolume(effectSample, .46 * channelGain('effects'));
    effectSample.play().catch(error => {
      if (error.name !== 'AbortError') showStatus('효과음을 재생하지 못했어요.');
    });
  }

  get('effect-panel').addEventListener('toggle', event => {
    if (!event.currentTarget.open) effectSample.pause();
  });

  function addEffect(effect) {
    if ((edit.effects?.length ?? 0) >= 24) {
      showStatus('효과음은 최대 24개까지 추가할 수 있어요.');
      return;
    }
    pause();
    if (current >= total) {
      showStatus('영상이 끝나기 전 위치를 선택해 주세요.');
      return;
    }
    change(() => { (edit.effects ??= []).push({ id: effect.id, at: round(current), gain: .46 }); });
    selectClip('effect', edit.effects.length - 1, current);
    showStatus(effect.label + ' 효과음을 ' + current.toFixed(2) + '초에 추가했어요.');
  }

  get('link-tracks').addEventListener('click', () => {
    change(() => { edit.linkTracks = edit.linkTracks === false; });
    refreshClips();
  });

  function changeVideoTiming(from, until, inserted, updateVideo) {
    if (edit.linkTracks === false || (from === until && !inserted)) {
      change(updateVideo);
      return true;
    }

    const shift = round(inserted - (until - from));
    const audio = edit.audio.flatMap(clip => {
      const end = clipEnd('audio', clip);
      const remaining = [];
      const leftEnd = round(Math.min(end, from));
      const rightStart = round(Math.max(clip.at, until));
      if (round(leftEnd - clip.at) >= .08) {
        remaining.push({ ...clip, out: round(clip.in + leftEnd - clip.at) });
      }
      if (round(end - rightStart) >= .08) {
        remaining.push({ ...clip, at: round(rightStart + shift), in: round(clip.in + rightStart - clip.at) });
      }
      return remaining;
    });
    if (audio.length > 40) {
      showStatus('오디오 조각이 40개를 넘어요. 오디오를 정리하거나 트랙 연결을 꺼 주세요.');
      return false;
    }

    const currentText = edit.texts[activeText];
    change(() => {
      updateVideo();
      edit.audio = audio;
      edit.texts = edit.texts.filter(item => {
        if (item.persistent) return true;
        item.start = round(item.start >= until ? item.start + shift : Math.min(item.start, from));
        item.end = round(item.end <= from ? item.end : item.end >= until ? item.end + shift : from);
        return round(item.end - item.start) >= .08;
      });
      const savedIndex = edit.texts.indexOf(currentText);
      activeText = savedIndex >= 0 ? savedIndex : Math.max(0, Math.min(activeText, edit.texts.length - 1));
    });
    return true;
  }

  function removeText(index, ripple = true) {
    const item = edit.texts[index];
    if (!item) return;
    change(() => {
      if (ripple && !item.persistent) closeFollowingGap('caption', item, item.end - item.start);
      edit.texts.splice(index, 1);
    });
    if (selected.track === 'caption') {
      if (selected.index === index) selected = { track: 'video', index: 0 };
      else if (selected.index > index) selected.index--;
    }
    activeText = Math.max(0, Math.min(index, edit.texts.length - 1));
    if (previewKind === 'text') previewKind = null;
    refreshClips();
    renderTextControls();
  }

  function removeSelected() {
    if (selected.track === 'effect') { removeEffect(selected.index); return; }
    if (selected.track === 'caption') { removeText(selected.index); return; }
    if (selected.track === 'sticker') {
      removeSticker(selected.index);
      return;
    }
    const track = selected.track === 'video' ? edit.cuts : edit.audio;
    if (!track[selected.index]) return;
    if (selected.track === 'video' && track.length === 1) {
      showStatus('영상 컷은 하나 이상 남겨 주세요.');
      return;
    }
    const index = selected.index;
    if (selected.track === 'video') {
      const { start, end } = cuts[index];
      if (!changeVideoTiming(round(start), round(end), 0, () => track.splice(index, 1))) return;
    } else {
      const clip = track[index];
      if (!changeAudioTiming(clip, clip.at, clipEnd('audio', clip), 'ripple', () => track.splice(index, 1))) return;
    }
    if (!track.length) selected = { track: 'video', index: 0 };
    else selected.index = Math.min(selected.index, track.length - 1);
    refreshClips();
    renderTextControls();
    showStatus('선택한 클립을 삭제했어요.');
  }

  function followingClips(track, clip) {
    const start = item => clipStart(track, item);
    const end = item => clipEnd(track, item);
    let boundary = end(clip);
    const neighbors = timedClips(track).filter(item => item !== clip && end(item) > start(clip) + .0005)
      .sort((a, b) => start(a) - start(b));
    const following = [];
    for (let index = 0; index < neighbors.length; index++) {
      const item = neighbors[index];
      if (Math.abs(start(item) - boundary) > .0005) break;
      const next = neighbors[index + 1];
      boundary = end(item);
      if (next && start(next) < boundary - .0005) break;
      following.push(item);
    }
    return following;
  }

  function shiftClips(track, clips, removed) {
    for (const item of clips) {
      if (track === 'audio') item.at = round(item.at - removed);
      else {
        item.start = round(item.start - removed);
        item.end = round(item.end - removed);
      }
    }
  }

  function closeFollowingGap(track, clip, removed) {
    shiftClips(track, followingClips(track, clip), removed);
  }

  function captionSegments(item, ranges, minimum = .08) {
    if (item.persistent) return [item];
    const { start, end } = item;
    const intervals = ranges.map(([low, high, shift]) => ({
      start: round(Math.max(start, low) + shift), end: round(Math.min(120, Math.min(end, high) + shift)),
    })).filter(part => part.start < part.end).sort((a, b) => a.start - b.start);
    const segments = [];
    for (const part of intervals) {
      const previous = segments.at(-1);
      if (previous && previous.end >= part.start) previous.end = Math.max(previous.end, part.end);
      else segments.push({ ...item, ...part });
    }
    return segments.filter(part => round(part.end - part.start) >= minimum);
  }

  function planCaptions(splitItem) {
    const parts = edit.texts.map(splitItem);
    const captions = parts.flat();
    const activeIndex = Math.max(0, Math.min(captions.length - 1, parts.slice(0, activeText).flat().length));
    return { captions, activeIndex };
  }

  function validCaptionPlan(plan) {
    if (plan.captions.length <= 60) return true;
    showStatus('자막 조각이 60개를 넘어요. 자막을 정리하거나 트랙 연결을 꺼 주세요.');
    return false;
  }

  function applyCaptionPlan(plan) {
    edit.texts = plan.captions;
    activeText = plan.activeIndex;
  }

  function planVideoReorder(index, destination) {
    const { start, end } = cuts[index];
    const length = round(end - start);
    const before = round(cuts[destination].start);
    const after = round(cuts[destination].end);
    const from = round(start);
    const until = round(end);
    const ranges = destination < index ?
      [[0, before, 0], [before, from, length], [from, until, round(before - from)], [until, Infinity, 0]] :
      [[0, from, 0], [from, until, round(after - until)], [until, after, -length], [after, Infinity, 0]];
    const audio = edit.audio.flatMap(clip => {
      const clipEndTime = clipEnd('audio', clip);
      const parts = ranges.flatMap(([low, high, shift]) => {
        const first = Math.max(clip.at, low);
        const last = Math.min(clipEndTime, high);
        if (first >= last) return [];
        return [{ ...clip, at: round(first + shift),
          in: round(clip.in + first - clip.at), out: round(clip.in + last - clip.at) }];
      }).sort((a, b) => a.at - b.at);
      const joined = [];
      for (const part of parts) {
        const previous = joined.at(-1);
        if (previous && previous.out === part.in && clipEnd('audio', previous) === part.at) previous.out = part.out;
        else joined.push(part);
      }
      return joined;
    }).sort((a, b) => a.at - b.at);
    return { audio, text: planCaptions(item => captionSegments(item, ranges, 0)) };
  }

  function validVideoReorder(plan) {
    if (plan.audio.length > 40) {
      showStatus('오디오 조각이 40개를 넘어요. 오디오를 정리하거나 트랙 연결을 꺼 주세요.');
      return false;
    }
    if (plan.audio.some(clip => round(durationOf(clip)) < .08) ||
        plan.text.captions.some(item => !item.persistent && round(item.end - item.start) < .08)) {
      showStatus('0.08초보다 짧은 조각이 생겨요. 오디오나 자막 경계를 조정하거나 트랙 연결을 꺼 주세요.');
      return false;
    }
    return validCaptionPlan(plan.text);
  }

  function changeAudioTiming(clip, from, until, mode, updateAudio) {
    const following = mode === 'ripple' ? followingClips('audio', clip) : [];
    const removed = mode === 'ripple' ? round(until - from) : 0;
    let plan;
    if (edit.linkTracks !== false) {
      const through = mode === 'ripple' ? clipEnd('audio', following.at(-1) ?? clip) : until;
      plan = planCaptions(item => {
        if (mode !== 'split') return captionSegments(item, [[0, from, 0], [until, through, -removed], [through, Infinity, 0]]);
        if (item.persistent || round(from - item.start) < .08 || round(item.end - from) < .08) return [item];
        return [{ ...item, end: from }, { ...item, start: from }];
      });
      if (!validCaptionPlan(plan)) return false;
    }
    change(() => {
      shiftClips('audio', following, removed);
      updateAudio();
      if (plan) applyCaptionPlan(plan);
    });
    return true;
  }

  function editAtPlayhead(operation) {
    const kind = selected.track;
    if (kind === 'effect') {
      showStatus('효과음 블록을 끌어서 위치를 바꿀 수 있어요.');
      return;
    }
    if (kind === 'sticker') {
      showStatus('스티커 클립의 양끝을 끌어 표시 시간을 조절해 주세요.');
      return;
    }
    const isVideo = kind === 'video';
    const isCaption = kind === 'caption';
    const track = isVideo ? edit.cuts : isCaption ? edit.texts : edit.audio;
    const startOf = index => isVideo ? cuts[index].start : clipStart(kind, track[index]);
    const endOf = index => isVideo ? cuts[index].end : clipEnd(kind, track[index]);
    const inside = index => Boolean(track[index]) && !track[index].persistent &&
      current >= startOf(index) + .08 && current <= endOf(index) - .08;
    const index = inside(selected.index) ? selected.index : track.findIndex((_, i) => inside(i));
    if (!inside(index)) { showStatus(''); return; }
    const clip = track[index];
    const start = startOf(index);
    const offset = round(current - start);
    const time = round(start + offset);
    const point = isCaption ? time : round(clip.in + offset);
    const left = isCaption ? { ...clip, end: time } : { ...clip, out: point };
    const right = isCaption ? { ...clip, start: time } : { ...clip, in: point };
    if (kind === 'audio') right.at = time;
    if (operation === 'split') {
      if (track.length >= (isVideo ? 80 : isCaption ? 60 : 40)) {
        showStatus('나눌 수 있는 클립 수에 도달했어요.');
        return;
      }
      const splitClip = () => track.splice(index, 1, left, right);
      if (kind === 'audio') {
        if (!changeAudioTiming(clip, time, time, 'split', splitClip)) return;
      } else change(splitClip);
      selected.index = index + 1;
    } else {
      const trimLeft = operation === 'left';
      const updateClip = () => { track[index] = trimLeft ? right : left; };
      if (isVideo) {
        const from = trimLeft ? start : time;
        const until = trimLeft ? time : endOf(index);
        if (!changeVideoTiming(round(from), round(until), 0, updateClip)) return;
      } else if (kind === 'audio') {
        const from = trimLeft ? start : time;
        const until = trimLeft ? time : endOf(index);
        if (trimLeft) right.at = start;
        if (!changeAudioTiming(clip, round(from), round(until), 'ripple', updateClip)) return;
      } else {
        change(() => {
          closeFollowingGap(kind, clip, trimLeft ? offset : endOf(index) - time);
          if (isCaption && trimLeft) {
            right.start = start;
            right.end = round(clip.end - offset);
          }
          updateClip();
        });
      }
      selected.index = index;
    }
    const nextTime = operation === 'left' ? start : current;
    if (isCaption) selectClip('caption', selected.index, nextTime);
    else {
      refreshClips(nextTime);
      if (kind === 'audio' || operation !== 'split') renderTextControls();
    }
    showStatus(({ split: '재생 위치에서 나눴어요.', left: '재생 위치 앞쪽을 잘랐어요.', right: '재생 위치 뒤쪽을 잘랐어요.' })[operation]);
  }

  document.addEventListener('keydown', event => {
    if (!edit || get('body').hidden || get('layout').hidden || event.defaultPrevented || event.isComposing) return;
    const keyboardTarget = event.target;
    if (keyboardTarget.closest?.('#mini-folder-dialog')) return;
    const space = event.code === 'Space' || event.key === ' ';
    if (event.repeat && !space) return;
    const historyKey = (event.ctrlKey || event.metaKey) && !event.altKey &&
      (event.code === 'KeyZ' || event.key.toLowerCase() === 'z');
    if (historyKey) {
      if (keyboardTarget.closest?.('#script-body, [contenteditable]')) return;
      event.preventDefault();
      restoreHistory(event.shiftKey);
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
        keyboardTarget.closest?.('#script-body, textarea, select, input, [contenteditable]')) return;
    if (space) {
      if (keyboardTarget.closest?.('button:not(#mini-play, .mini-clip button), a, summary')) return;
      event.preventDefault();
      if (!event.repeat) togglePlayback();
      return;
    }
    if (event.key === 'Escape' && (keyboardTarget === canvas || objectGroup.length)) {
      clearObjectSelection();
      return;
    }
    const key = event.code ? ({ KeyC: 'c', KeyQ: 'q', KeyW: 'w', Delete: 'delete' }[event.code]) :
      event.key.toLowerCase();
    if (objectGroup.length || !['c', 'q', 'w', 'delete'].includes(key)) return;
    event.preventDefault();
    pause();
    if (key === 'delete') {
      if (keyboardTarget === canvas) removePreviewObject();
      else removeSelected();
    }
    else {
      seek(frameTime(current));
      editAtPlayhead(({ c: 'split', q: 'left', w: 'right' })[key]);
    }
  });

  get('restore-audio').addEventListener('click', () => {
    if (!project.voice || edit.audio.length) return;
    change(() => edit.audio.push({ in: 0, out: project.voice.duration, at: 0, gain: 1 }));
    selected = { track: 'audio', index: 0 };
    refreshClips();
  });

  function changeText(index, value) {
    const item = edit.texts[index];
    change(() => { item.text = value; }, 'text-' + index);
    const tile = get('caption-track').querySelector(`[data-index="${index}"] button`);
    if (tile) {
      tile.querySelector('.mini-clip-label').textContent = value || item.label;
      tile.title = value || item.label;
    }
    const inputs = [captionRows.get(item)?.content];
    if (selected.track === 'caption' && selected.index === index) inputs.push(get('caption-edit'));
    if (activeText === index) inputs.push(get('text-controls').querySelector('textarea'));
    for (const input of inputs) {
      if (input && input.value !== value) input.value = value;
    }
    paint();
  }

  function createCaptionRow(item) {
    const row = document.createElement('li');
    row.className = 'mini-caption-item';
    const content = document.createElement('textarea');
    Object.assign(content, { rows: 1, maxLength: 400, title: 'Enter로 자막 나누기 · Shift+Enter로 줄바꿈' });
    content.setAttribute('aria-keyshortcuts', 'Enter');
    const preview = () => {
      const index = edit.texts.indexOf(item);
      const alreadyVisible = !playing && current >= item.start && current < item.end;
      if (selected.track !== 'caption' || selected.index !== index || !selected.fromCaptionList || !alreadyVisible) {
        const previewTime = item.start + Math.min(1 / 30, (item.end - item.start) / 2);
        selectClip('caption', index, alreadyVisible ? current : previewTime, 'caption-list');
      }
      return index;
    };
    content.addEventListener('focus', preview);
    content.addEventListener('click', preview);
    content.addEventListener('input', () => {
      const value = content.value;
      changeText(preview(), value);
    });
    content.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat) splitCaptionAtCaret(item, content.selectionStart);
    });
    row.append(content);
    return { row, content };
  }

  function splitCaptionAtCaret(item, caret) {
    const before = item.text.slice(0, caret).trimEnd();
    const after = item.text.slice(caret).trimStart();
    if (!before.trim() || !after.trim()) {
      showStatus('나눌 글자 사이에 커서를 놓아 주세요.');
      return;
    }
    const duration = round(item.end - item.start);
    if (edit.texts.length >= 60 || duration < .16) {
      showStatus('자막 개수나 표시 시간이 분할 가능 범위를 벗어났어요.');
      return;
    }
    const index = edit.texts.indexOf(item);
    const offset = Math.max(.08, Math.min(duration - .08, duration * caret / item.text.length));
    const time = round(item.start + offset);
    const next = { ...item, text: after, start: time };
    change(() => edit.texts.splice(index, 1, { ...item, text: before, end: time }, next));
    selectClip('caption', index + 1, time, 'caption-list');
    const content = captionRows.get(next)?.content;
    content?.focus({ preventScroll: true });
    content?.setSelectionRange(0, 0);
    showStatus('커서 위치에서 자막을 나눴어요.');
  }

  function renderCaptionList() {
    const list = get('caption-list');
    const rows = edit.texts.flatMap((item, index) => item.persistent ? [] : [{ item, index }]);
    get('caption-title').textContent = '전체 자막 (' + rows.length + '개)';
    if (!get('caption-panel').open) return;
    const elements = rows.map(({ item, index }, order) => {
      const controls = captionRows.get(item) ?? createCaptionRow(item);
      captionRows.set(item, controls);
      const { row, content } = controls;
      row.dataset.index = index;
      row.setAttribute('aria-current', String(selected.track === 'caption' && selected.index === index));
      content.setAttribute('aria-label', '자막 ' + (order + 1));
      if (content.value !== item.text) content.value = item.text;
      return row;
    });
    if (list.children.length !== elements.length || elements.some((row, index) => row !== list.children[index])) {
      list.replaceChildren(...elements);
    }
    get('caption-empty').hidden = Boolean(rows.length);
  }

  get('caption-panel').addEventListener('toggle', () => {
    if (edit) renderCaptionList();
  });
  get('caption-list').addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) get('playhead').focus({ preventScroll: true });
  });
  get('caption-edit').addEventListener('input', event => {
    if (selected.track !== 'caption') return;
    changeText(selected.index, event.target.value);
  });
  get('caption-edit').addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) get('playhead').focus({ preventScroll: true });
  });

  function narrationCaptions() {
    return edit.texts.filter(isNarrationCaption);
  }

  function setTextColor(targets, value, group = null) {
    change(() => { for (const text of targets) text.color = value; }, group);
    paint();
  }

  function textTargets() {
    if (objectGroup.length) return objectGroup.filter(({ kind }) => kind === 'text').map(({ item }) => item);
    const item = edit.texts[activeText];
    return item ? [item] : [];
  }

  function captionStyleSource() {
    if (objectGroup.length) {
      const selected = objectGroup.find(({ kind, item }) => kind === 'text' && item === edit.texts[activeText] && isNarrationCaption(item));
      const firstCaption = objectGroup.find(({ kind, item }) => kind === 'text' && isNarrationCaption(item));
      return (selected ?? firstCaption)?.item ?? null;
    }
    const source = edit.texts[activeText];
    return source && isNarrationCaption(source) ? source : null;
  }

  function textSettings(id, label, fields) {
    const settings = document.createElement('details');
    settings.id = 'mini-text-' + id;
    settings.className = 'mini-text-settings';
    settings.open = document.getElementById(settings.id)?.open ?? false;
    const title = document.createElement('summary');
    title.textContent = label;
    const controls = document.createElement('div');
    controls.className = 'mini-text-fields';
    controls.append(...fields);
    settings.append(title, controls);
    return settings;
  }

  function renderTextControls() {
    renderObjectControls();
    const root = get('text-controls');
    const menu = get('text-select');
    const captions = narrationCaptions();
    const options = edit.texts.map((item, index) => new Option(item.label, index));
    if (activeText < 0 || activeText >= edit.texts.length) activeText = 0;
    const grouped = objectGroup.length > 0;
    const targets = textTargets();
    if (grouped) {
      const option = new Option('선택한 글자 (' + targets.length + '개)', '');
      option.disabled = true;
      options.unshift(option);
    }
    menu.replaceChildren(...options);
    menu.value = grouped ? '' : activeText;
    const sourceCaption = captionStyleSource();
    get('all-captions').disabled = !captions.length || !sourceCaption;
    const groupNote = get('object-group-note');
    groupNote.hidden = !grouped;
    if (grouped) {
      const textNote = targets.length ? '선택한 글자 ' + targets.length + '개에 효과가 함께 적용돼요.' :
        '글자를 함께 선택하면 효과를 적용할 수 있어요.';
      groupNote.textContent = '개체 ' + objectGroup.length + '개 선택 · ' + textNote;
    }
    const item = grouped ? null : targets[0];
    const shared = (key, fallback) => {
      const value = targets[0]?.[key] ?? fallback;
      return targets.every(text => (text[key] ?? fallback) === value) ? value : null;
    };
    get('remove-text').disabled = !item;
    for (const control of get('align').querySelectorAll('button')) {
      control.disabled = !targets.length;
      control.setAttribute('aria-pressed', String(Boolean(targets.length) && control.dataset.align === shared('align', 'center')));
    }
    if (!targets.length) { root.replaceChildren(); return; }
    const form = document.createElement('div');
    form.className = 'mini-text-form';
    if (item) {
      const input = document.createElement('textarea');
      input.rows = 1;
      input.maxLength = 400;
      input.value = item.text;
      input.addEventListener('input', () => changeText(activeText, input.value));
      const content = field('내용', input);
      content.className = 'mini-text-content';
      form.append(content);
    }
    const color = document.createElement('input');
    color.type = 'color';
    color.setAttribute('aria-label', '글자 색상');
    const colorValue = document.createElement('span');
    colorValue.className = 'mini-color-value';
    const code = document.createElement('output');
    colorValue.append(color, code);
    const usedColors = document.createElement('div');
    usedColors.className = 'mini-used-colors';
    usedColors.setAttribute('role', 'group');
    usedColors.setAttribute('aria-label', '영상에서 사용 중인 글자 색상');
    function showTextColors() {
      const first = targets[0].color.toLowerCase();
      const common = targets.every(text => text.color.toLowerCase() === first) ? first : null;
      color.value = first;
      code.value = common?.toUpperCase() ?? '혼합';
      usedColors.replaceChildren(...Array.from(new Set(edit.texts.map(text => text.color.toLowerCase())), value => {
        const chip = button('', () => {
          const restoreFocus = document.activeElement === chip;
          applyTextColor(value);
          if (restoreFocus) usedColors.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
        });
        chip.title = value.toUpperCase();
        chip.style.backgroundColor = value;
        chip.setAttribute('aria-label', chip.title + ' 적용');
        chip.setAttribute('aria-pressed', String(value === common));
        return chip;
      }));
    }
    function applyTextColor(value, group = null) {
      setTextColor(targets, value, group);
      showTextColors();
    }
    showTextColors();
    color.addEventListener('input', () => {
      applyTextColor(color.value, 'text-color-' + activeText);
    });
    const colorField = document.createElement('div');
    colorField.className = 'mini-text-color';
    colorField.append(field('글자 색상', colorValue), usedColors);
    const update = (key, group = null) => value => {
      change(() => {
        for (const text of targets) {
          text[key] = value;
        }
      }, group);
      paint();
    };
    const size = shared('size');
    const sizeField = number('글자 크기(px)', size, 12, 120, 1, update('size'));
    const bold = button('B', () => {
      update('bold')(shared('bold', false) !== true);
      showBold();
    });
    bold.className = 'mini-icon-button mini-bold-toggle';
    bold.setAttribute('aria-label', '굵게');
    function showBold() {
      const value = shared('bold', false);
      bold.setAttribute('aria-pressed', value === null ? 'mixed' : String(value));
      bold.title = value === null ? '굵게 · 혼합' : '굵게';
    }
    showBold();
    function sharedValue(read) {
      const value = read(targets[0]);
      return targets.every(text => read(text) === value) ? value : null;
    }
    let refreshOutlineControls = () => {};
    const strokeField = number('두께(px)', sharedValue(textStrokeWidth), 0, 24, 1, value => {
      change(() => {
        for (const text of targets) {
          text.strokeWidth = value;
          text.strokeEnabled = value > 0;
        }
      }, 'text-stroke-width-' + activeText);
      refreshOutlineControls();
      paint();
    }, true);
    const strokeInput = strokeField.querySelector('input');
    function styleColor(label, key, effectiveColor, enabled = () => true) {
      const input = document.createElement('input');
      input.type = 'color';
      input.setAttribute('aria-label', label);
      const value = document.createElement('span');
      value.className = 'mini-color-value';
      const code = document.createElement('output');
      value.append(input, code);
      const refresh = () => {
        const first = effectiveColor(targets[0]).toLowerCase();
        input.disabled = !enabled();
        input.value = first;
        code.value = targets.every(text => effectiveColor(text).toLowerCase() === first) ? first.toUpperCase() : '혼합';
      };
      input.addEventListener('input', () => {
        change(() => { for (const text of targets) text[key] = input.value; }, 'text-' + key + '-' + activeText);
        refresh();
        paint();
      });
      refresh();
      return { field: field(label, value), refresh };
    }
    const strokeColor = styleColor('색상', 'strokeColor', textStrokeColor, () => targets.some(text => textStrokeWidth(text) > 0));
    const shadowColor = styleColor('색상', 'shadowColor', textShadowColor, () => targets.some(textHasShadow));
    const glowColor = styleColor('색상', 'glowColor', textGlowColor, () => targets.some(textHasGlow));
    const rangeControl = (label, key, enabled, min = 0, max = 100, step = 1, suffix = '%', fallback = 100) => {
      const input = document.createElement('input');
      input.type = 'range';
      Object.assign(input, { min, max, step });
      const value = document.createElement('output');
      const wrapper = document.createElement('label');
      wrapper.className = 'mini-effect-range';
      wrapper.append(document.createTextNode(label), value, input);
      const refresh = () => {
        const current = shared(key, fallback);
        input.value = current ?? min;
        input.disabled = !enabled();
        value.value = current === null ? '혼합' : `${current}${suffix}`;
        input.setAttribute('aria-label', label);
      };
      input.addEventListener('input', () => {
        const next = Number(input.value);
        change(() => { for (const text of targets) text[key] = next; }, 'text-' + key + '-' + activeText);
        value.value = `${next}${suffix}`;
        paint();
      });
      refresh();
      return { field: wrapper, refresh };
    };
    const strokeOpacity = rangeControl('투명도', 'strokeOpacity', () => targets.some(text => textStrokeWidth(text) > 0));
    const shadowOpacity = rangeControl('투명도', 'shadowOpacity', () => targets.some(textHasShadow));
    const shadowAngle = rangeControl('방향', 'shadowAngle', () => targets.some(textHasShadow), 0, 359, 1, '°', 90);
    const glowOpacity = rangeControl('투명도', 'glowOpacity', () => targets.some(textHasGlow));
    function effectButton(label, iconPath, isEnabled, apply, refreshControl) {
      const control = button('', () => {
        const enabled = sharedValue(isEnabled) !== true;
        change(() => { for (const text of targets) apply(text, enabled); });
        refresh();
        refreshControl();
        paint();
      });
      control.className = 'mini-effect-toggle';
      control.setAttribute('aria-label', label);
      const namespace = 'http://www.w3.org/2000/svg';
      const icon = document.createElementNS(namespace, 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(namespace, 'path');
      path.setAttribute('d', iconPath);
      icon.append(path);
      const mixed = document.createElement('span');
      mixed.className = 'mini-toggle-mixed';
      mixed.textContent = '혼합';
      control.append(icon, document.createTextNode(label), mixed);
      function refresh() {
        const enabled = sharedValue(isEnabled);
        control.setAttribute('aria-pressed', enabled === null ? 'mixed' : String(enabled));
        mixed.hidden = enabled !== null;
      }
      refresh();
      return { control, refresh };
    }
    const outline = effectButton('외곽선', 'M5 19 12 5l7 14M8 14h8', text => textStrokeWidth(text) > 0, (text, enabled) => {
      text.strokeEnabled = enabled;
      if (enabled && text.strokeWidth === 0) text.strokeWidth = 4;
    }, () => refreshOutlineControls());
    refreshOutlineControls = () => {
      outline.refresh();
      const stroke = sharedValue(textStrokeWidth);
      strokeInput.value = stroke ?? '';
      strokeInput.defaultValue = strokeInput.value;
      strokeInput.placeholder = stroke === null ? '혼합' : '';
      strokeInput.disabled = !targets.some(text => textStrokeWidth(text) > 0);
      strokeColor.refresh();
      strokeOpacity.refresh();
    };
    refreshOutlineControls();
    const shadow = effectButton('그림자', 'M4 4h11v11H4zM8 18v2h12V8h-2', textHasShadow,
      (text, enabled) => { text.shadowEnabled = enabled; }, () => {
        shadowColor.refresh(); shadowOpacity.refresh(); shadowAngle.refresh();
      });
    const glow = effectButton('빛 번짐', 'M12 3l2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5z', textHasGlow,
      (text, enabled) => { text.glowEnabled = enabled; }, () => { glowColor.refresh(); glowOpacity.refresh(); });
    const effectCard = (control, fields) => {
      const card = document.createElement('section');
      card.className = 'mini-effect-card';
      const controls = document.createElement('div');
      controls.className = 'mini-effect-controls';
      controls.append(...fields);
      card.append(control.control, controls);
      return card;
    };
    const effects = document.createElement('div');
    effects.className = 'mini-effect-cards';
    effects.setAttribute('role', 'group');
    effects.setAttribute('aria-label', '글자 효과');
    effects.append(
      effectCard(outline, [strokeColor.field, strokeOpacity.field, strokeField]),
      effectCard(shadow, [shadowColor.field, shadowOpacity.field, shadowAngle.field]),
      effectCard(glow, [glowColor.field, glowOpacity.field]),
    );
    const format = document.createElement('div');
    format.className = 'mini-text-format';
    format.append(dropdown('글꼴', Object.fromEntries(Object.entries(project.fonts).map(([k, v]) => [k, v.label])),
      shared('font'), update('font')), sizeField, bold);
    const effectGroup = document.createElement('div');
    effectGroup.className = 'mini-text-group';
    effectGroup.append(textSettings('effect-settings', '효과 설정', [effects]));
    const placement = [
      number('가로 위치(%)', shared('x', 50), 0, 100, 0.001, update('x')),
      number('세로 위치(%)', shared('y'), 0, 100, 0.001, update('y')),
    ];
    const timed = item && !item.persistent;
    if (timed) {
      placement.push(number('표시 시작(초)', item.start, 0, round(item.end - 0.08), 0.001,
        value => { change(() => { item.start = value; }); refreshClips(value); renderTextControls(); }),
      number('표시 끝(초)', item.end, round(item.start + 0.08), 120, 0.001,
        value => { change(() => { item.end = value; }); refreshClips(); renderTextControls(); }));
    }
    form.append(format, colorField, effectGroup, textSettings('placement-settings', timed ? '위치 및 표시 시간' : '위치', placement));
    root.replaceChildren(form);
  }

  get('remove-text').addEventListener('click', () => removeText(activeText));
  function renderObjectControls() {
    const menu = get('object-select');
    const placeholder = new Option(objectGroup.length ? '선택한 개체 (' + objectGroup.length + '개)' : '미리보기 개체 선택', '');
    const options = (label, entries) => {
      const group = document.createElement('optgroup');
      group.label = label;
      group.append(...entries);
      return group;
    };
    const designOptions = (edit.design ?? []).flatMap((item, index) => {
      const asset = graphics.get(item.id);
      return asset ? [new Option(asset.label, 'design:' + index)] : [];
    });
    const textOptions = edit.texts.map((item, index) => new Option(item.label, 'text:' + index));
    const stickerOptions = (edit.stickers ?? []).map((item, index) =>
      new Option(stickerLabel(item, index), 'sticker:' + index));
    const groups = [['디자인', designOptions], ['텍스트', textOptions], ['스티커', stickerOptions]];
    menu.replaceChildren(placeholder, ...groups.flatMap(([label, entries]) => entries.length ? [options(label, entries)] : []));
    menu.value = previewKind ? previewKind + ':' + previewIndex() : '';
    get('object-delete').disabled = !menu.value;
    renderStickerControls();
  }

  function selectPreviewObject(kind, index, time = current) {
    const grouped = objectGroup.length;
    if (grouped) lastGroup = null;
    objectGroup = [];
    previewKind = kind;
    if (kind !== 'text') {
      activeDesign = index;
      const item = objectList(kind)[index];
      if (kind === 'sticker') {
        selected = { track: 'sticker', index };
        const visibleTime = Math.min(time, Math.max(0, total - .001));
        const start = clipStart('sticker', item);
        const end = clipEnd('sticker', item);
        refreshClips(start < total && (visibleTime < start || visibleTime >= end) ? start : time);
      } else if (grouped) {
        refreshClips(time);
      }
      renderTextControls();
      paint();
      return item;
    }
    const item = edit.texts[index];
    activeText = index;
    if (!item.persistent) {
      const time = current >= item.start && current < item.end ? current : item.start;
      selectClip('caption', index, time);
    } else {
      if (selected.track === 'caption' || grouped) {
        selected = { track: 'video', index: 0 };
        refreshClips();
      }
      renderTextControls();
    }
    paint();
    return item;
  }

  function removePreviewObject() {
    if (previewKind === 'text') { removeText(activeText, false); return; }
    if (previewKind === 'sticker') { removeSticker(activeDesign); return; }
    if (!previewKind || !objectList(previewKind)[activeDesign]) return;
    change(() => objectList(previewKind).splice(activeDesign, 1));
    previewKind = null;
    renderObjectControls();
    paint();
  }

  function removeSticker(index) {
    if (!edit.stickers?.[index]) return;
    change(() => edit.stickers.splice(index, 1));
    if (selected.track === 'sticker') selected = { track: 'video', index: 0 };
    if (previewKind === 'sticker') previewKind = null;
    refreshClips();
    renderObjectControls();
  }

  get('object-select').addEventListener('change', event => {
    const [kind, index] = event.target.value.split(':');
    if (kind) {
      pause();
      selectPreviewObject(kind, Number(index));
    } else {
      clearObjectSelection();
    }
  });
  get('object-delete').addEventListener('click', removePreviewObject);
  function renderStickerControls() {
    const controls = get('sticker-controls');
    const item = previewKind === 'sticker' ? edit.stickers?.[activeDesign] : null;
    if (!item) { controls.replaceChildren(); return; }
    const dimension = (label, key) => {
      const input = document.createElement('input');
      Object.assign(input, { type: 'number', min: stickerMinimum(item.shape), max: stickerLimits(item.shape)[key],
        step: 1, value: item[key] ?? item.size });
      input.addEventListener('input', () => {
        if (!input.validity.valid || !Number.isFinite(input.valueAsNumber)) return;
        change(() => { item[key] = input.valueAsNumber; }, 'sticker-' + key + '-' + activeDesign);
        paint();
      });
      input.addEventListener('change', () => { input.value = item[key] ?? item.size; });
      return field(label, input);
    };
    controls.replaceChildren(
      dimension('스티커 가로(px)', 'width'),
      dimension('스티커 세로(px)', 'height'),
    );
    if (item.shape !== 'image') {
      const color = document.createElement('input');
      color.type = 'color';
      color.value = item.color;
      color.addEventListener('input', () => {
        change(() => { item.color = color.value; }, 'sticker-color-' + activeDesign);
        paint();
      });
      controls.append(field('스티커 색상', color));
    }
    const start = round(clipStart('sticker', item));
    const end = round(clipEnd('sticker', item));
    const updateTime = (nextStart, nextEnd) => {
      change(() => Object.assign(item, { start: nextStart, end: nextEnd }));
      selectClip('sticker', activeDesign, current);
    };
    controls.append(
      number('스티커 표시 시작(초)', start, 0, round(end - .08), .001, value => updateTime(value, end)),
      number('스티커 표시 끝(초)', end, round(start + .08), 120, .001, value => updateTime(start, value)),
    );
  }

  function addSticker(sticker) {
    if ((edit.stickers?.length ?? 0) >= 60) {
      showStatus('스티커는 최대 60개까지 추가할 수 있어요.');
      return false;
    }
    pause();
    change(() => {
      const z = (orderedObjects().at(-1)?.order ?? -1) + 2;
      (edit.stickers ??= []).push({ x: 50, y: 50, z, ...sticker });
    });
    selectPreviewObject('sticker', edit.stickers.length - 1);
    return true;
  }

  for (const control of get('sticker-options').querySelectorAll('[data-shape]')) {
    control.addEventListener('click', () => {
      addSticker({ shape: control.dataset.shape, size: 100, color: '#f59e0b' });
    });
  }

  async function normalizeStickerImage(file) {
    const bitmap = await createImageBitmap(file);
    try {
      const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
      const picture = document.createElement('canvas');
      picture.width = Math.max(1, Math.round(bitmap.width * scale));
      picture.height = Math.max(1, Math.round(bitmap.height * scale));
      picture.getContext('2d').drawImage(bitmap, 0, 0, picture.width, picture.height);
      const png = await new Promise(resolve => picture.toBlob(resolve, 'image/png'));
      if (!png) throw new Error('이미지를 읽을 수 없어요.');
      return { picture, png };
    } finally { bitmap.close(); }
  }

  const stickerFile = get('sticker-file');
  const uploadSticker = get('upload-sticker');
  uploadSticker.addEventListener('click', () => stickerFile.click());
  stickerFile.addEventListener('change', async () => {
    const file = stickerFile.files[0];
    stickerFile.value = '';
    if (!file || !edit) return;
    if ((edit.stickers?.length ?? 0) >= 60) {
      showStatus('스티커는 최대 60개까지 추가할 수 있어요.');
      return;
    }
    if (!/\.(png|jpe?g|webp)$/i.test(file.name) || file.size > 20 * 1024 * 1024) {
      showStatus('20MB 이하의 PNG·JPG·WebP 이미지를 선택해 주세요.');
      return;
    }
    const serial = generation;
    uploadSticker.disabled = true;
    showStatus('이미지를 추가하는 중이에요.');
    try {
      const { picture, png } = await normalizeStickerImage(file);
      if (serial !== generation || !edit) return;
      const response = await fetch('/mini/image-upload', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
      const asset = await response.json().catch(() => null);
      if (!response.ok || !asset?.id) throw new Error(asset?.message || '이미지를 추가하지 못했어요.');
      if (serial !== generation || !edit) return;
      stickerImages.set(asset.id, picture);
      const scale = Math.min(1, 320 / Math.max(picture.width, picture.height));
      const label = file.name.replace(/\.[^.]+$/, '').slice(0, 120) || '이미지 스티커';
      if (addSticker({ shape: 'image', imageId: asset.id, label,
        width: Math.max(1, Math.round(picture.width * scale)),
        height: Math.max(1, Math.round(picture.height * scale)) })) showStatus('이미지를 추가했어요.');
    } catch (error) {
      if (serial === generation) showStatus(error instanceof DOMException ? '이 이미지 파일을 열 수 없어요.' : error.message);
    } finally { uploadSticker.disabled = false; }
  });

  for (const control of get('align').querySelectorAll('button')) {
    control.addEventListener('click', () => {
      const targets = textTargets();
      if (!targets.length) return;
      const item = targets[0];
      const align = control.dataset.align;
      const x = ({ left: 30, center: 360, right: 690 })[align] / 7.2;
      change(() => { for (const text of targets) Object.assign(text, { align, x: round(x) }); });
      const individual = !objectGroup.length;
      if (individual) previewKind = 'text';
      renderTextControls();
      if (individual && !item.persistent && item.start < total && (current < item.start || current >= item.end)) {
        pause();
        seek(item.start);
      } else paint();
    });
  }

  function selectTextForEditing(index) {
    const grouped = objectGroup.length;
    if (grouped) lastGroup = null;
    objectGroup = [];
    activeText = index;
    previewKind = 'text';
    const item = edit.texts[index];
    if (item && !item.persistent) { selectClip('caption', index, item.start); return; }
    let time = current;
    if (selected.track === 'caption' || grouped) {
      selected = { track: 'video', index: 0 };
      refreshClips(time);
    } else if (time !== current) {
      pause();
      seek(time);
    }
    renderTextControls();
    paint();
  }

  get('text-select').addEventListener('change', event => selectTextForEditing(Number(event.target.value)));
  let captionStyleAppliedTimer;
  get('all-captions').addEventListener('click', () => {
    const source = captionStyleSource();
    const captions = narrationCaptions();
    if (!source || !captions.length) {
      showStatus('먼저 기준이 될 자막을 선택해 주세요.');
      return;
    }
    const styleKeys = ['font', 'size', 'scale', 'bold', 'color', 'align', 'style', 'effectColor',
      'strokeEnabled', 'strokeColor', 'strokeWidth', 'strokeOpacity', 'shadowEnabled', 'shadowColor',
      'shadowOpacity', 'shadowAngle', 'glowEnabled', 'glowColor', 'glowOpacity', 'x', 'y'];
    change(() => captions.forEach(caption => {
      for (const key of styleKeys) {
        if (Object.prototype.hasOwnProperty.call(source, key)) caption[key] = source[key];
        else delete caption[key];
      }
    }));
    renderTextControls();
    paint();
    const button = get('all-captions');
    button.textContent = '적용 완료';
    clearTimeout(captionStyleAppliedTimer);
    captionStyleAppliedTimer = setTimeout(() => { button.textContent = '전체 적용'; }, 1800);
    showStatus('기준 자막의 스타일을 ' + captions.length + '개 자막에 적용했어요. 실행 취소로 되돌릴 수 있어요.');
  });
  get('add-text').addEventListener('click', () => {
    if (edit.texts.length >= 60) { showStatus('텍스트는 최대 60개까지 추가할 수 있어요.'); return; }
    const start = round(Math.max(0, Math.min(current, total - 0.1)));
    change(() => edit.texts.push({ label: '추가 텍스트', text: '새 텍스트', font: Object.keys(project.fonts)[0],
      color: '#ffffff', size: 40, style: 'outline', y: 50, start, end: round(Math.min(total, start + 3)), persistent: false }));
    selectClip('caption', edit.texts.length - 1, start, true);
  });

  async function post(operation) {
    const response = await fetch('/mini/' + operation, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(edit),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || '편집 작업을 처리하지 못했어요.');
    return data;
  }

  for (const [key, label] of [['save', '편집 저장'], ['export', 'MP4 내보내기']]) {
    get(key).addEventListener('click', async () => {
      const action = get(key);
      const exporting = key === 'export';
      const serial = generation;
      action.disabled = true;
      pause();
      if (exporting) {
        action.textContent = '내보내는 중…';
        get('export-result').textContent = '';
      }
      showStatus(label + ' 중이에요.');
      try {
        const result = await post(key);
        if (serial !== generation || !edit) return;
        if (exporting) {
          const filename = result.url.split('/').at(-1);
          get('export-result').textContent = '저장 위치  다운로드/' + filename;
          showStatus('MP4를 다운로드 폴더에 저장했어요.');
          window.snsPublish?.refresh(project.key);
          const badge = document.getElementById('stage-mini');
          badge.textContent = '완료';
          badge.dataset.state = 'done';
        } else showStatus('편집 내용을 저장했어요.');
      } catch (error) {
        if (serial === generation && edit) showStatus(error.message);
      } finally {
        if (exporting) action.textContent = label;
        action.disabled = false;
      }
    });
  }

  get('open-folder').addEventListener('click', async () => {
    const button = get('open-folder');
    button.disabled = true;
    try {
      const response = await fetch('/mini/open-export-folder', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || '다운로드 폴더를 열지 못했어요.');
      showStatus('다운로드 폴더를 탐색기에서 열었어요.');
    } catch (error) {
      showStatus(error.message || '다운로드 폴더를 열지 못했어요.');
    } finally {
      button.disabled = false;
    }
  });

  async function loadImage(url) {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  }

  function toggleEditor(open) {
    if (!open) pause();
    get('body').hidden = !open;
    get('toggle').textContent = open ? '접기' : '펼치기';
    get('toggle').setAttribute('aria-expanded', String(open));
  }

  get('toggle').addEventListener('click', () => toggleEditor(get('body').hidden));

  async function update(produced, plan) {
    const badge = document.getElementById('stage-mini');
    if (produced && !get('waiting').hidden) toggleEditor(true);
    get('waiting').hidden = produced;
    if (!produced) {
      if (project || pendingPlan) {
        window.snsPublish?.refresh(null);
        generation++;
        pause();
        registeredPlan = pendingPlan = project = edit = null;
        get('layout').hidden = get('original').hidden = true;
      }
      get('loading').hidden = true;
      badge.textContent = '대기';
      badge.dataset.state = 'waiting';
      return;
    }
    if (!plan) {
      if (registeredPlan) {
        window.snsPublish?.refresh(null);
        pause();
        registeredPlan = project = edit = null;
        get('layout').hidden = get('original').hidden = true;
      }
      get('loading').hidden = false;
      get('loading').textContent = '완성본의 분리된 컷과 음성을 등록하면 이곳에서 편집할 수 있어요.';
      return;
    }
    if (registeredPlan === plan || pendingPlan === plan) return;
    pendingPlan = plan;
    const serial = ++generation;
    get('loading').hidden = false;
    get('loading').textContent = '편집 소스를 불러오는 중이에요.';
    get('layout').hidden = get('original').hidden = true;
    get('export-result').textContent = '';
    pause();
    try {
      const response = await fetch('/mini/project', { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok || !data) throw new Error(data?.message || '편집 소스를 찾지 못했어요.');
      const savedImages = new Set((data.edit.stickers ?? []).filter(item => item.shape === 'image').map(item => item.imageId));
      const [layers, images] = await Promise.all([
        Promise.all((data.project.graphics ?? []).map(async asset => [asset.id, { ...asset, image: await loadImage(asset.url) }])),
        Promise.all([...savedImages].map(async id => {
          try { return [id, await loadImage('/mini/image/' + id)]; }
          catch { throw new Error('저장한 이미지 스티커 파일을 불러오지 못했어요.'); }
        })),
      ]);
      if (serial !== generation) return;
      ({ project, edit } = data);
      if (edit.mixer?.master !== undefined) {
        const { master, voice = 1, effects = 1 } = edit.mixer;
        edit.mixer = { voice: voice * master, effects: effects * master };
      }
      effectAssets = new Map((project.effects ?? []).map(effect => [effect.id, effect]));
      renderEffectCatalog();
      window.snsPublish?.refresh(project.key);
      graphics = new Map(layers);
      stickerImages = new Map(images);
      previewKind = objectDrag = null;
      objectGroup = [];
      activeDesign = 0;
      undoStack.length = redoStack.length = 0;
      lastGroup = null;
      refreshHistoryButtons();
      haveLastFrame = false;
      waveform = null;
      sources = new Map(project.cuts.map(cut => [cut.id, cut]));
      for (const [name, config] of Object.entries(project.fonts)) {
        new FontFace('LALA-' + name, `url(${config.url})`).load().then(font => {
          document.fonts.add(font);
          if (edit) paint();
        }).catch(() => {});
      }
      if (project.voice) {
        sound.src = project.voice.url;
        readWaveform(project.voice.url, serial).catch(() => {});
      }
      else sound.removeAttribute('src');
      selected = { track: 'video', index: 0 };
      activeText = 0;
      get('original').href = project.master;
      get('original').hidden = get('layout').hidden = false;
      get('loading').hidden = true;
      refreshClips(0);
      renderTextControls();
      badge.textContent = '편집 가능';
      badge.dataset.state = 'active';
      registeredPlan = plan;
    } catch (error) {
      if (serial === generation) get('loading').textContent = error.message;
    } finally {
      if (serial === generation) pendingPlan = null;
    }
  }

  window.miniShorts = { update };
})();
