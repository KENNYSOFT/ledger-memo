'use strict';

/**
 * 가계부 메모 프론트엔드.
 *
 * 빌드 도구 없이 동작하는 단일 스크립트다 (DESIGN.md 5). 파싱 규칙은 서버에만 있고
 * 여기서는 미리보기를 요청해 칩으로 보여주기만 한다.
 */

const PARSE_DEBOUNCE_MS = 300;
const QUEUE_KEY = 'ledger-memo.queue';
const THUMB_MAX_EDGE = 320;
const CAMERA_MAX_EDGE = 4096;
/** 업로드 한도. spring.servlet.multipart.max-file-size 와 맞춘다 (application.yml). */
const UPLOAD_MAX_BYTES = 8 * 1024 * 1024;
/**
 * 원본 바이트를 그대로 보존하는 형식. PC 에서 붙여넣는 스크린샷이 PNG 라 여기 해당한다.
 * JPEG 로 다시 인코딩하면 글자가 뭉개진다.
 */
const PRESERVED_TYPES = {
  'image/png': 'png',
};
/**
 * 그 밖의 형식을 다시 인코딩할 기준. 카메라 사진 원본을 그대로 두면 저장량이 커져서
 * 원본 해상도에 가깝게 줄이고, 그래도 업로드 한도를 넘을 때만 다음 단계로 내려간다.
 */
const REENCODE_ATTEMPTS = [
  { maxEdge: 4096, quality: 0.9 },
  { maxEdge: 2560, quality: 0.9 },
  { maxEdge: 1600, quality: 0.9 },
];

/** 저장 버튼을 누르기 전까지 들고 있는 사진들. */
let pendingPhotos = [];
/** 사진마다 붙이는 식별자. 시각 라디오의 키로 쓴다. */
let nextPhotoId = 1;
/** 기록 시각으로 쓸 사진 시각 후보의 키. 사진 목록이 바뀌면 유효한 값으로 다시 맞춘다. */
let selectedTimeKey = null;
/**
 * 저장 본문별 멱등 키. 응답이 유실돼 같은 내용을 다시 저장할 때 서버가 중복 기록을 만들지
 * 않게 한다. 본문이 바뀌면 새 키를 쓴다.
 */
let pendingCreate = null;
let parseTimer = null;
let lastParsed = null;
/** 사진 처리 중인 파일 수. 처리 중에는 저장을 막아 사진이 빠진 기록이 저장되지 않게 한다. */
let processingPhotos = 0;
/** 저장 요청 진행 여부. */
let saving = false;
/** 앱 안 카메라 열기 요청 번호. 닫거나 다시 열면 이전 비동기 요청을 무효로 만든다. */
let cameraToken = 0;
/** 앱 안 카메라의 미디어 스트림. */
let cameraStream = null;

// --- 공통 -------------------------------------------------------------------

function $(id) {
  return document.getElementById(id);
}

function toast(message, duration = 1800) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), duration);
}

/** Spring Security 가 내려준 CSRF 쿠키를 헤더로 되돌려준다. */
function csrfHeader() {
  const match = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
  return match ? { 'X-XSRF-TOKEN': decodeURIComponent(match[1]) } : {};
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.headers || {}), ...csrfHeader() },
  });
  if (response.status === 401) {
    location.href = '/login.html';
    throw new Error('unauthorized');
  }
  if (!response.ok) {
    throw new Error(`${options.method || 'GET'} ${path} → ${response.status}`);
  }
  return response.status === 204 ? null : response.json();
}

function json(method, body, headers = {}) {
  return { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 재시도 사이에서도 같은 요청임을 서버가 알아볼 수 있게 하는 키. */
function newKey() {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * 네트워크 실패(fetch 거부)만 짧게 다시 보낸다.
 *
 * 응답이 유실돼도 서버는 이미 처리했을 수 있으므로 호출자는 멱등 키를 함께 보내 같은
 * 요청이 중복을 만들지 않게 해야 한다. HTTP 오류는 다시 보내도 결과가 같으므로 그대로 올린다.
 */
async function apiRetry(path, options, attempts = 3) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await api(path, options);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      lastError = error;
      if (attempt < attempts - 1) await sleep(400 * (attempt + 1));
    }
  }
  throw lastError;
}

function formatAmount(amount) {
  return amount == null ? '' : `${amount.toLocaleString('ko-KR')}원`;
}

function formatDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const weekday = '일월화수목금토'[new Date(y, m - 1, d).getDay()];
  return `${m}/${d} (${weekday})`;
}

/**
 * 서버가 준 저장 시각(UTC 의 ISO 문자열)을 이 기기의 시간대로 `M/D HH:MM` 으로 쓴다.
 *
 * 소수 초가 3자리를 넘어 올 수 있는데, 표준이 해석을 보장하는 형식은 3자리까지라 잘라서 넘긴다.
 */
function formatInputTime(instant) {
  const at = new Date(instant.replace(/(\.\d{3})\d+/, '$1'));
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getMonth() + 1}/${at.getDate()} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

// --- 작성 화면 --------------------------------------------------------------

function renderChips(parsed) {
  const chips = [];
  if (parsed.place) chips.push({ text: parsed.place });
  parsed.items.forEach((item) => {
    const qty = item.qty ? ` x${item.qty}` : '';
    const amount = item.amount == null ? '' : ` ${formatAmount(item.amount)}`;
    chips.push({ text: `${item.name}${qty}${amount}` });
  });
  if (parsed.totalAmount != null) chips.push({ text: `합계 ${formatAmount(parsed.totalAmount)}`, cls: 'amount' });
  if (parsed.headcount) chips.push({ text: `${parsed.headcount}명` });
  parsed.personNames.forEach((name) => chips.push({ text: name }));
  parsed.tags.forEach((tag) => chips.push({ text: `#${tag}` }));
  if (parsed.uncertain) chips.push({ text: '불확실', cls: 'warn' });

  $('chips').innerHTML = chips
    .map((chip) => `<span class="chip ${chip.cls || ''}">${escapeHtml(chip.text)}</span>`)
    .join('');
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// --- 분개장 미리보기 --------------------------------------------------------

/**
 * 분개장 컬럼 순서. 본 가계부 "분개장" 탭과 같아야 시트에 그대로 붙는다.
 *
 * TX#/차변/대변/검증은 비워 둔다. 차대변은 행번호를 참조하는 수식이고 TX# 는 사용자가
 * 부여하므로, 붙여넣은 뒤 위 행에서 끌어내리면 된다.
 */
function journalTsv(preview) {
  return preview.rows
    .map((row) => [
      '',                 // TX#
      preview.date,
      preview.time,
      row.item,
      row.amount,         // 숫자로 넣는다. "₩ 10,000" 은 시트의 표시 형식이다
      '', '', '',         // 차변 / 대변 / 검증
      row.incomeRelated,
      row.title,
      row.paymentMethod,
      row.payee,
      row.account,
      row.memo,
    ].join('\t'))
    .join('\n');
}

function renderJournal(container, preview) {
  if (!preview || preview.rows.length === 0) {
    container.innerHTML = '<div class="jrow"><span class="j-detail">분개할 금액이 없습니다</span></div>';
    return;
  }

  const rows = preview.rows.map((row) => {
    // 결제 행에만 있는 값들. 비용 행은 비어 있는 것이 정상이다.
    const detail = [row.title, row.paymentMethod, row.payee, row.memo]
      .filter((v) => v)
      .join(' · ');
    const attention = row.account.includes('?') ? ' attention' : '';
    return `
      <div class="jrow${attention}">
        <span class="j-account">${escapeHtml(row.account)}</span>
        <span class="j-amount">${formatAmount(row.amount)}</span>
        <span class="j-item">${escapeHtml(row.item)}</span>
        <span></span>
        ${detail ? `<span class="j-detail">${escapeHtml(detail)}</span>` : ''}
      </div>`;
  }).join('');

  const balanced = preview.debitTotal === preview.creditTotal;
  const sum = `
    <div class="journal-sum${balanced ? '' : ' unbalanced'}">
      <span>차변 ${formatAmount(preview.debitTotal)} / 대변 ${formatAmount(preview.creditTotal)}</span>
      <span>${balanced ? '균형' : '불균형'}</span>
    </div>`;

  container.innerHTML = rows + sum;
}

/** 클립보드 복사. HTTPS 가 아니면 Clipboard API 를 못 쓰므로 선택 방식으로 떨어진다. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  }
}

async function copyJournal(preview) {
  if (!preview || preview.rows.length === 0) {
    toast('복사할 분개가 없습니다');
    return;
  }
  const ok = await copyText(journalTsv(preview));
  toast(ok ? `${preview.rows.length}행 복사했습니다` : '복사에 실패했습니다');
}

function schedulePreview() {
  clearTimeout(parseTimer);
  parseTimer = setTimeout(async () => {
    const text = $('line').value.trim();
    if (!text) {
      lastParsed = null;
      $('chips').innerHTML = '';
      $('journal-box').hidden = true;
      return;
    }
    try {
      lastParsed = await api('/api/parse', json('POST', { text }));
      renderChips(lastParsed);
      renderJournal($('journal'), lastParsed.journal);
      $('journal-box').hidden = false;
    } catch (error) {
      // 오프라인이면 미리보기만 포기한다. 저장은 큐로 처리된다.
      console.debug('parse 실패', error);
    }
  }, PARSE_DEBOUNCE_MS);
}

/**
 * 사진을 캔버스로 줄여 JPEG 로 다시 인코딩한다.
 *
 * 썸네일과, 원본을 그대로 올릴 수 없을 때의 대체본에 쓴다. 서버는 이미지 처리를 하지
 * 않으므로 이 일은 클라이언트 몫이다 (DESIGN.md 1.4).
 */
function resize(file, maxEdge, quality) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, maxEdge / Math.max(image.width, image.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(image.width * scale);
      canvas.height = Math.round(image.height * scale);
      const context = canvas.getContext('2d');
      // 투명한 PNG 를 JPEG 으로 인코딩하면 투명한 곳이 검게 남는다. 종이처럼 흰 바탕을 깐다.
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob 실패'))), 'image/jpeg', quality);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('이미지를 읽을 수 없습니다'));
    };
    image.src = url;
  });
}

/**
 * 서버로 보낼 사진을 고른다.
 *
 * PNG 는 받은 바이트를 그대로 올린다. PC 에서 붙여넣는 스크린샷이 PNG 이고, JPEG 로 다시
 * 인코딩하면 글자가 뭉개지기 때문이다. 그 밖의 형식은 원본을 그대로 두면 저장량이 커지므로
 * 원본 해상도에 가깝게 다시 인코딩하고, 업로드 한도를 넘으면 단계적으로 더 줄인다.
 * 서버는 여전히 이미지를 처리하지 않는다.
 */
async function prepareFull(file) {
  const type = (file.type || '').toLowerCase();
  const extension = PRESERVED_TYPES[type];
  if (extension && file.size <= UPLOAD_MAX_BYTES) {
    return { blob: file, name: `photo.${extension}` };
  }
  for (const attempt of REENCODE_ATTEMPTS) {
    const blob = await resize(file, attempt.maxEdge, attempt.quality);
    if (blob.size <= UPLOAD_MAX_BYTES) {
      return { blob, name: 'photo.jpg' };
    }
  }
  throw new Error('사진 용량이 너무 큽니다');
}

/**
 * 이미지의 EXIF 에서 촬영 시각(DateTimeOriginal)을 읽는다.
 *
 * 브라우저는 파일의 생성 시각을 주지 않고 lastModified 만 준다. 그런데 모바일 갤러리
 * 피커는 원본이 아니라 캐시 사본을 넘겨 lastModified 가 선택 시각이 되기도 한다. 사진과
 * 스크린샷 자체에 남은 EXIF 는 사본에도 그대로 실려 오므로 그 값을 쓴다. EXIF 가 없으면
 * null 이다.
 */
async function readExifShotAt(file) {
  const type = (file.type || '').toLowerCase();
  if (type && type !== 'image/jpeg' && type !== 'image/jpg' && type !== 'image/png') return null;
  try {
    // EXIF 는 JPEG 의 APP1 한 세그먼트(최대 64KB)나 PNG 의 앞쪽 eXIf 청크에 들어간다.
    const bytes = new Uint8Array(await file.slice(0, 128 * 1024).arrayBuffer());
    return parseExifShotAt(bytes);
  } catch {
    return null;
  }
}

/**
 * 이미지 바이트에서 EXIF 촬영 시각을 뽑는다. 없으면 null.
 *
 * JPEG 는 APP1 의 "Exif" 세그먼트를, PNG 는 eXIf 청크를 읽는다. 안드로이드 스크린샷은
 * PNG 이면서 eXIf 에 촬영 시각을 남긴다.
 */
function parseExifShotAt(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return parseJpegExif(bytes);
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return parsePngExif(bytes);
  }
  return null;
}

/** JPEG 바이트의 APP1 세그먼트에서 촬영 시각을 읽는다. */
function parseJpegExif(bytes) {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    // SOS(0xDA) 앞까지가 메타데이터다. 그 뒤는 압축된 이미지 데이터라 볼 필요가 없다.
    if (marker === 0xda || marker === 0xd9) return null;
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) return null;
    if (marker === 0xe1 && offset + 10 <= bytes.length
      && bytes[offset + 4] === 0x45 && bytes[offset + 5] === 0x78
      && bytes[offset + 6] === 0x69 && bytes[offset + 7] === 0x66
      && bytes[offset + 8] === 0 && bytes[offset + 9] === 0) {
      return readExifDate(bytes, offset + 10);
    }
    offset += 2 + length;
  }
  return null;
}

/** PNG 의 eXIf 청크(TIFF 블록)에서 촬영 시각을 읽는다. */
function parsePngExif(bytes) {
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = ((bytes[offset] << 24) | (bytes[offset + 1] << 16)
      | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    if (length > bytes.length - offset - 12) return null;
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (type === 'eXIf') return readExifDate(bytes, offset + 8);
    // 이미지 데이터 뒤에는 메타데이터가 오지 않는다. eXIf 는 그 앞에 있다.
    if (type === 'IDAT' || type === 'IEND') return null;
    offset += 12 + length;
  }
  return null;
}

/** TIFF 헤더부터 Exif IFD 의 DateTimeOriginal 을 읽는다. */
function readExifDate(bytes, start) {
  const little = bytes[start] === 0x49 && bytes[start + 1] === 0x49;
  const big = bytes[start] === 0x4d && bytes[start + 1] === 0x4d;
  if (!little && !big) return null;

  const u16 = (at) => (little
    ? bytes[at] | (bytes[at + 1] << 8)
    : (bytes[at] << 8) | bytes[at + 1]);
  const u32 = (at) => (little
    ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
    : ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0);

  /** IFD 에서 주어진 태그 중 하나를 찾아 항목의 위치를 돌려준다. */
  const findEntry = (ifd, tags) => {
    if (ifd + 2 > bytes.length) return null;
    const count = u16(ifd);
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + i * 12;
      if (entry + 12 > bytes.length) return null;
      if (tags.includes(u16(entry))) return entry;
    }
    return null;
  };

  /** ASCII 항목을 읽는다. 4바이트를 넘는 값은 오프셋을 따라간다. */
  const readAscii = (entry) => {
    if (u16(entry + 2) !== 2) return null;
    const count = u32(entry + 4);
    if (count < 2) return null;
    const at = count > 4 ? start + u32(entry + 8) : entry + 8;
    if (at + count > bytes.length) return null;
    let text = '';
    for (let i = 0; i < count && bytes[at + i] !== 0; i++) {
      text += String.fromCharCode(bytes[at + i]);
    }
    return text;
  };

  const ifd0 = start + u32(start + 4);
  const exifPointer = findEntry(ifd0, [0x8769]);
  if (!exifPointer) return null;
  const exifIfd = start + u32(exifPointer + 8);

  const dateEntry = findEntry(exifIfd, [0x9003, 0x9004]);
  if (!dateEntry) return null;
  const text = readAscii(dateEntry);
  if (!text) return null;

  const match = text.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59) return null;

  // OffsetTimeOriginal 이 있으면 그 오프셋을, 없으면 카메라가 기록한 지역 시각을 쓴다.
  const offsetEntry = findEntry(exifIfd, [0x9011]);
  const zone = offsetEntry ? readAscii(offsetEntry) : null;
  const at = zone && /^[+-]\d{2}:\d{2}$/.test(zone.trim())
    ? new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${zone.trim()}`)
    : new Date(year, month - 1, day, hour, minute, second);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/**
 * 사진들을 처리해 업로드할 목록으로 만든다.
 *
 * 처리에 실패한 파일은 건너뛰고 토스트로 알린다. 목록을 전역에 바로 쌓지 않는 이유는
 * 작성 화면의 대기 사진이 상세 기록에 붙는 일을 막기 위해서다.
 */
async function preparePhotos(files, options = {}) {
  const photos = [];
  for (const file of files) {
    try {
      const [full, thumb, shotAt] = await Promise.all([
        prepareFull(file),
        resize(file, THUMB_MAX_EDGE, 0.7),
        readExifShotAt(file),
      ]);
      photos.push({
        id: nextPhotoId++,
        // 같은 사진을 다시 올려도 서버가 중복 첨부를 만들지 않게 하는 키.
        uploadKey: newKey(),
        blob: full.blob,
        name: full.name,
        thumb,
        // 촬영 시각(EXIF). 없으면 앱 안 카메라가 넘긴 촬영 시각을 쓰고, 그것도 없으면 null.
        shotAt: shotAt || options.shotAt || null,
      });
    } catch (error) {
      toast(`사진을 처리하지 못했습니다: ${error.message}`);
    }
  }
  return photos;
}

/** 방금 처리한 사진을 작성 화면의 대기 목록에 더한다. 처리된 장수를 돌려준다. */
async function addPhotos(files, options = {}) {
  if (files.length === 0) return 0;
  processingPhotos += files.length;
  renderPendingThumbs();
  updateSaveButton();
  try {
    const photos = await preparePhotos(files, options);
    pendingPhotos.push(...photos);
    return photos.length;
  } finally {
    processingPhotos -= files.length;
    renderPendingThumbs();
    updateSaveButton();
  }
}

/** 처리 중인 사진이 있으면 저장 버튼을 잠근다. 사진 없이 기록만 저장되는 경합을 막는다. */
function updateSaveButton() {
  $('btn-save').disabled = saving || processingPhotos > 0;
}

function renderPendingThumbs() {
  const container = $('pending-thumbs');
  container.innerHTML = '';
  pendingPhotos.forEach((photo, index) => {
    const img = document.createElement('img');
    img.src = URL.createObjectURL(photo.thumb);
    img.title = '탭하면 제거';
    img.onclick = () => {
      pendingPhotos.splice(index, 1);
      renderPendingThumbs();
    };
    container.appendChild(img);
  });
  if (processingPhotos > 0) {
    const processing = document.createElement('span');
    processing.className = 'thumb-processing';
    processing.textContent = '사진 처리 중...';
    container.appendChild(processing);
  }
  renderTimeChoices();
}

/**
 * 대기 사진의 기록 시각 후보.
 *
 * EXIF 촬영 시각이 있는 사진만 후보를 내놓고, 마지막에 "사용 안 함"을 둔다. 기록의 시각은
 * 하나이므로 화면에서는 이 후보들을 라디오 하나로 묶어 하나만 고르게 한다.
 */
function timeOptions(photos) {
  const options = [];
  photos.forEach((photo, index) => {
    // 기기 시계가 어긋난 사진의 미래 촬영 시각은 기록 시각 후보로 쓰지 않는다.
    if (photo.shotAt && new Date(photo.shotAt).getTime() <= Date.now()) {
      options.push({
        key: `${photo.id}-shot`,
        text: `사진 ${index + 1} 촬영 ${formatPhotoTime(photo.shotAt)}`,
        at: photo.shotAt,
      });
    }
  });
  // 사진 시각을 아예 쓰지 않고 원문과 기존 기본값만 쓰는 선택지.
  if (options.length > 0) {
    options.push({ key: 'none', text: '사용 안 함', at: null });
  }
  return options;
}

function renderTimeChoices() {
  const container = $('time-choice');
  const options = timeOptions(pendingPhotos);
  container.innerHTML = '';
  container.hidden = options.length === 0;
  if (options.length === 0) {
    selectedTimeKey = null;
    return;
  }

  // 사진이 바뀌어 고른 후보가 사라졌으면 첫 후보로 돌아간다.
  if (!options.some((option) => option.key === selectedTimeKey)) {
    selectedTimeKey = options[0].key;
  }

  const title = document.createElement('div');
  title.className = 'time-choice-title';
  title.textContent = '기록 시각';
  container.appendChild(title);

  options.forEach((option) => {
    const label = document.createElement('label');
    label.className = 'time-option';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'entry-time';
    radio.value = option.key;
    radio.checked = option.key === selectedTimeKey;
    const text = document.createElement('span');
    text.textContent = option.text;
    label.append(radio, text);
    container.appendChild(label);
  });
}

/** 지금 고른 기록 시각. 사진이 없으면 null. */
function selectedPhotoTime() {
  const option = timeOptions(pendingPhotos).find((it) => it.key === selectedTimeKey);
  return option ? option.at : null;
}

function formatPhotoTime(iso) {
  const at = new Date(iso);
  return `${at.getMonth() + 1}/${at.getDate()} `
    + `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

function localDate(iso) {
  const at = new Date(iso);
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

/** 기기 시간대 기준 오늘 날짜(YYYY-MM-DD). 날짜 입력의 상한으로 쓴다. */
function localToday() {
  return localDate(new Date().toISOString());
}

function localTime(iso) {
  const at = new Date(iso);
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}:00`;
}

/** 사진들을 순서대로 올리고, 올린 것과 실패한 것을 나눠 돌려준다. */
async function uploadPhotos(entryId, photos) {
  const uploaded = [];
  const failed = [];
  for (const photo of photos) {
    const form = new FormData();
    form.append('file', photo.blob, photo.name);
    form.append('thumb', photo.thumb, 'thumb.jpg');
    // 첨부에 남기는 시각은 EXIF 촬영 시각뿐이다. 파일 시각은 피커를 거치면 사본 시각이 된다.
    if (photo.shotAt) form.append('shotAt', photo.shotAt);
    try {
      uploaded.push(await apiRetry(`/api/entries/${entryId}/attachments`, {
        method: 'POST',
        body: form,
        headers: { 'Idempotency-Key': photo.uploadKey },
      }));
    } catch (error) {
      console.warn('사진 업로드 실패', error);
      failed.push(photo);
    }
  }
  return { uploaded, failed };
}

// --- 앱 안 카메라 -----------------------------------------------------------

/** 카메라 스트림을 끊는다. 미리보기 요소는 그대로 두고 srcObject 만 비운다. */
function stopCameraStream() {
  if (cameraStream) {
    cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = null;
  }
  const video = $('camera-video');
  if (video) video.srcObject = null;
}

/** 앱 안 카메라 미리보기를 닫고 스트림을 정리한다. */
function closeCamera() {
  cameraToken += 1;
  stopCameraStream();
  $('camera').hidden = true;
  $('camera-shutter').disabled = true;
}

/**
 * 촬영 버튼. 카메라를 앱 안 미리보기로 연다.
 *
 * Android Chrome 은 외부 카메라 앱을 다녀오는 동안 페이지를 리로드해 촬영 결과를 잃는 경우가
 * 있어, 기기 카메라 앱을 거치지 않는다. getUserMedia 를 쓸 수 없거나 권한이 거부되면 기존
 * 기기 카메라 입력으로 폴백한다.
 */
async function openCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $('photo-camera').click();
    return;
  }

  stopCameraStream();
  const token = ++cameraToken;
  const overlay = $('camera');
  const video = $('camera-video');
  const shutter = $('camera-shutter');
  shutter.disabled = true;
  overlay.hidden = false;

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 4032 },
        height: { ideal: 3024 },
      },
      audio: false,
    });
    // 여는 사이에 취소했거나 다시 열었으면 이 스트림은 버린다.
    if (token !== cameraToken) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    cameraStream = stream;
    video.srcObject = stream;
    await video.play();
    if (token !== cameraToken) return;
    shutter.disabled = false;
  } catch (error) {
    if (token !== cameraToken) return;
    closeCamera();
    console.debug('앱 안 카메라를 열지 못해 기기 카메라로 전환합니다', error);
    $('photo-camera').click();
  }
}

/**
 * 카메라에서 사진 한 장을 만든다.
 *
 * ImageCapture 로 원본 해상도 촬영을 먼저 시도하고, 지원하지 않거나 실패하면 미리보기
 * 프레임을 캔버스에 그려 JPEG 로 만든다.
 */
async function captureCameraPhoto(video, stream) {
  const track = stream?.getVideoTracks()[0];
  if (track && 'ImageCapture' in window) {
    try {
      const blob = await new ImageCapture(track).takePhoto();
      // 브라우저가 디코딩하기 어려운 형식(HEIC 등)이 오면 미리보기 프레임으로 대체한다.
      const type = (blob?.type || '').toLowerCase();
      if (blob && blob.size > 0
        && (!type || type === 'image/jpeg' || type === 'image/jpg' || type === 'image/png' || type === 'image/webp')) {
        return blob;
      }
    } catch (error) {
      console.debug('ImageCapture 실패, 미리보기 프레임을 씁니다', error);
    }
  }

  if (!video.videoWidth || !video.videoHeight) {
    throw new Error('카메라 화면이 준비되지 않았습니다');
  }
  const scale = Math.min(1, CAMERA_MAX_EDGE / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('캔버스를 만들지 못했습니다');
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('이미지를 만들지 못했습니다'))),
      'image/jpeg',
      0.92,
    );
  });
}

/** 미리보기에서 사진을 찍어 대기 목록에 붙인다. */
async function onCameraShutter() {
  const shutter = $('camera-shutter');
  if (shutter.disabled) return;

  const token = cameraToken;
  shutter.disabled = true;
  try {
    const capturedAt = new Date().toISOString();
    const blob = await captureCameraPhoto($('camera-video'), cameraStream);
    if (token !== cameraToken) return;
    if (!blob) {
      toast('사진을 저장하지 못했습니다');
      shutter.disabled = false;
      return;
    }
    const type = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg';
    const extension = type === 'image/png' ? 'png' : 'jpg';
    const file = new File([blob], `camera-${Date.now()}.${extension}`, { type });
    closeCamera();
    // 캔버스로 만든 사진은 EXIF 촬영 시각이 없으므로 지금 찍은 시각을 넘긴다.
    await addPhotos([file], { shotAt: capturedAt });
  } catch (error) {
    if (token !== cameraToken) return;
    toast(`사진을 처리하지 못했습니다: ${error.message}`);
    shutter.disabled = false;
  }
}

// --- 클립보드 이미지 --------------------------------------------------------

/**
 * 붙여넣기한 이미지를 골라낸다.
 *
 * PC 에서 스크린샷을 찍어 바로 붙이는 흐름을 위해 둔다. 텍스트가 함께 들어 있으면 글을
 * 붙여넣으려는 것이므로 가로채지 않고 브라우저에 맡긴다.
 */
function pastedImages(event) {
  const data = event.clipboardData;
  if (!data) return [];
  const files = [...data.items]
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean);
  return data.getData('text/plain') ? [] : files;
}

/**
 * 작성 중이거나 상세를 열어둔 상태에서 붙여넣은 이미지를 첨부로 받는다.
 *
 * 상세는 저장 버튼을 기다리지 않고 곧바로 서버에 붙이고, 작성 화면은 저장할 때 함께 올린다.
 */
async function onPaste(event) {
  const files = pastedImages(event);
  if (files.length === 0) return;

  if (!$('detail').hidden) {
    event.preventDefault();
    await addPhotosToDetail(files);
    return;
  }
  // 목록이나 임포트 화면에서 붙여넣는 것은 검색어나 원문 입력이다. 작성 화면에서만 받는다.
  if ($('view-write').hidden) return;

  event.preventDefault();
  const added = await addPhotos(files);
  if (added > 0) toast(`사진 ${added}장을 첨부했습니다`);
}

/**
 * 입력창에서 저장을 부르는 단축키인지 판정한다.
 *
 * Enter 는 줄바꿈으로 남기고 Ctrl+Enter(mac 은 Cmd+Enter)만 저장으로 쓴다.
 * 한글 조합 중이면 조합 확정 Enter 와 겹치므로 저장하지 않는다.
 */
function isSaveShortcut(event) {
  return event.key === 'Enter' && !event.isComposing && (event.ctrlKey || event.metaKey);
}

function onLineKeydown(event) {
  if (!isSaveShortcut(event)) return;
  // 저장으로 쓰는 조합이므로 브라우저 기본 동작(줄바꿈)을 막는다.
  event.preventDefault();
  save();
}

/**
 * 저장 본문에 대응하는 멱등 키.
 *
 * 같은 내용으로 다시 저장하면(응답 유실 후 재시도) 같은 키를 써서 서버가 중복 기록을 만들지
 * 않게 한다. 내용이 바뀌면 새 키를 쓴다.
 */
function createKeyFor(body) {
  const serialized = JSON.stringify(body);
  if (!pendingCreate || pendingCreate.body !== serialized) {
    pendingCreate = { body: serialized, key: newKey() };
  }
  return pendingCreate.key;
}

async function save() {
  // 단축키를 연달아 눌렀을 때 두 번 저장하지 않는다. 저장 버튼도 같은 상태를 쓴다.
  if (saving) return;
  if (processingPhotos > 0) {
    toast('사진 처리 중입니다. 잠시 후 다시 시도해 주세요');
    return;
  }

  const text = $('line').value.trim();
  if (!text && pendingPhotos.length === 0) {
    toast('한 줄 입력이나 사진 중 하나는 필요합니다');
    return;
  }

  saving = true;
  updateSaveButton();
  let created = null;
  try {
    const body = { rawText: text || null, attachmentOnly: !text };
    // 고른 사진 시각을 함께 보낸다. 원문에 적힌 날짜/시각이 있으면 서버가 그쪽을 쓰고,
    // 적히지 않은 부분만 이 값으로 채운다.
    const photoTime = selectedPhotoTime();
    if (photoTime) {
      body.occurredOn = localDate(photoTime);
      body.occurredAt = localTime(photoTime);
    }
    // 응답이 유실돼 다시 보내도 같은 기록이 돌아오도록 같은 키를 쓴다.
    created = await apiRetry('/api/entries', json('POST', body, { 'Idempotency-Key': createKeyFor(body) }));

    const failed = pendingPhotos.length > 0
      ? (await uploadPhotos(created.id, pendingPhotos)).failed
      : [];

    resetForm();
    if (failed.length > 0) {
      // 기록은 저장됐고 사진만 남았다. 폼을 비워 같은 내용으로 다시 저장해 중복 기록을
      // 만드는 일을 막고, 사진은 상세에서 추가하도록 안내한다.
      toast(`기록은 저장했습니다. 사진 ${failed.length}장을 올리지 못했습니다. 상세에서 추가해 주세요`, 5000);
    } else {
      toast('저장했습니다');
    }
    await refreshLists();
  } catch (error) {
    if (created) {
      resetForm();
      toast(`기록은 저장했습니다. 사진을 올리지 못했습니다. 상세에서 추가해 주세요`, 5000);
      await refreshLists();
    } else if (!navigator.onLine && text) {
      // 사진은 직렬화가 어려워 큐에 넣지 않는다. 텍스트만 보관하고 복귀 시 보낸다.
      enqueue(text);
      resetForm();
      toast('오프라인이라 대기열에 넣었습니다');
    } else {
      // 기록이 만들어졌는지 알 수 없는 실패다. 같은 키로 다시 보내면 서버가 중복을 만들지
      // 않으므로 입력을 남겨 두고 다시 시도하게 한다.
      toast(`저장 실패: ${error.message}`);
    }
  } finally {
    saving = false;
    updateSaveButton();
  }
}

function resetForm() {
  $('line').value = '';
  $('chips').innerHTML = '';
  $('journal-box').hidden = true;
  pendingPhotos = [];
  selectedTimeKey = null;
  pendingCreate = null;
  lastParsed = null;
  renderPendingThumbs();
}

// --- 오프라인 큐 ------------------------------------------------------------

function readQueue() {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
  } catch {
    return [];
  }
}

function writeQueue(queue) {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  renderQueueBadge();
}

function enqueue(text) {
  const queue = readQueue();
  // 응답이 유실돼 다시 보내도 중복이 생기지 않도록 항목마다 키를 붙인다.
  queue.push({ rawText: text, queuedAt: new Date().toISOString(), key: newKey() });
  writeQueue(queue);
}

function renderQueueBadge() {
  const count = readQueue().length;
  const el = $('queued');
  el.hidden = count === 0;
  el.textContent = count === 0 ? '' : `대기 중인 입력 ${count}건 (온라인 복귀 시 자동 전송)`;
}

/**
 * 큐를 순서대로 비운다. 실패하면 그 항목을 남기고 멈춘다 (순서를 지키기 위해).
 */
async function flushQueue() {
  let queue = readQueue();
  if (queue.length === 0 || !navigator.onLine) return;

  while (queue.length > 0) {
    try {
      // 예전에 쌓인 항목에는 키가 없으므로 처음 보낼 때 하나 만들어 저장한다.
      let item = queue[0];
      if (!item.key) {
        item = { ...item, key: newKey() };
        queue = [item, ...queue.slice(1)];
        writeQueue(queue);
      }
      await apiRetry('/api/entries', json('POST', { rawText: item.rawText }, { 'Idempotency-Key': item.key }));
      queue = queue.slice(1);
      writeQueue(queue);
    } catch (error) {
      console.debug('큐 전송 실패', error);
      return;
    }
  }
  toast('대기열을 전송했습니다');
  await refreshLists();
}

// --- 목록 -------------------------------------------------------------------

/** 메모가 있는 기록에 붙이는 아이콘. 접힌 모서리가 있는 쪽지 모양이다. */
const MEMO_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">'
  + '<path d="M3 2.5h7l3 3v8H3z M10 2.5v3h3 M5.5 8.5h5 M5.5 11h3.5"/></svg>';

function entryCard(entry, options = {}) {
  // 날짜 머리글 아래 놓이는 카드는 시각만 쓰고, 머리글이 없는 목록에서는 발생 날짜를 함께 쓴다.
  // 최근 저장처럼 저장 순서로 늘어놓는 목록에는 지난 날짜로 적은 기록이 섞인다.
  const occurred = [
    options.groupedByDate ? '' : formatDate(entry.occurredOn),
    entry.occurredAt ? entry.occurredAt.slice(0, 5) : '',
  ].filter(Boolean).join(' ');

  // 메모는 목록에 펼치지 않고 있다는 것만 알린다. 내용은 상세에서 보고, 데스크톱에서는 올려 보면 뜬다.
  const memo = (entry.memo || '').trim();
  const memoFlag = memo
    ? `<span class="memo-flag" role="img" aria-label="메모 있음" title="${escapeHtml(memo)}">${MEMO_ICON}</span>`
    : '';
  const actions = options.withActions
    ? `<div class="actions">
         <button class="done" data-done="${entry.id}">${entry.status === 'DONE' ? '되돌리기' : '완료'}</button>
         <button class="del" data-del="${entry.id}">삭제</button>
       </div>`
    : '';

  // 대표 썸네일을 바로 보여준다. 영수증이 무엇인지 목록에서 알아볼 수 있어야 한다.
  const photo = entry.firstAttachmentId
    ? `<img class="thumb" src="/api/attachments/${entry.firstAttachmentId}?thumb=true"
            alt="첨부 사진" data-view="${entry.firstAttachmentId}">
       ${entry.attachmentCount > 1 ? `<div class="more">사진 ${entry.attachmentCount}장 - 상세에서 모두 보기</div>` : ''}`
    : '';

  return `
    <div class="card${entry.status === 'DONE' ? ' done' : ''}" data-id="${entry.id}">
      <div class="top">
        <span class="place">${escapeHtml(entry.place || '(장소 없음)')}</span>
        <span class="amount">${formatAmount(entry.totalAmount)}</span>
      </div>
      ${entry.rawText ? `<div class="raw">${escapeHtml(entry.rawText)}</div>` : ''}
      <div class="meta">
        ${occurred ? `<span>${occurred}</span>` : ''}
        ${memoFlag}
        ${entry.uncertain ? '<span>불확실</span>' : ''}
        ${entry.status === 'DONE' ? '<span>완료</span>' : ''}
        <span class="input-time">입력 ${formatInputTime(entry.createdAt)}</span>
      </div>
      ${photo}
      ${actions}
    </div>`;
}

// --- 사진 원본 보기 ---------------------------------------------------------

/**
 * 원본을 전체화면으로 띄운다.
 *
 * 목록·상세 모두 썸네일(`?thumb=true`)을 쓰고, 크게 볼 때만 원본을 받는다. 원본은 캐시가
 * 오래 걸려 있어 두 번째부터는 네트워크를 타지 않는다.
 */
function openViewer(attachmentId) {
  $('viewer-img').src = `/api/attachments/${attachmentId}`;
  $('viewer').hidden = false;
}

function closeViewer() {
  $('viewer').hidden = true;
  // src 를 비워 다음에 열 때 이전 사진이 잠깐 보이지 않게 한다.
  $('viewer-img').removeAttribute('src');
}

/**
 * 썸네일 탭을 가로채 원본을 띄운다.
 *
 * 목록에서는 카드를 누르면 상세가 열리므로, 사진을 눌렀을 때는 그 동작을 막아야 한다.
 */
function handleThumbClick(event) {
  const thumb = event.target.closest('[data-view]');
  if (!thumb) return false;
  event.stopPropagation();
  openViewer(thumb.dataset.view);
  return true;
}

/**
 * 기록을 바꾼 뒤 두 목록을 함께 맞춘다.
 *
 * 상세는 바텀 시트라 닫아도 탭 전환이 일어나지 않는다. 한쪽만 갱신하면 다른 화면에 옛
 * 내용이 남는다 (최근 목록에서 카드를 열어 고치고 닫았을 때가 그렇다).
 */
async function refreshLists() {
  await Promise.all([loadRecent(), loadList()]);
}

async function loadRecent() {
  try {
    const entries = await api('/api/entries/recent');
    $('recent').innerHTML = entries.length
      ? entries.map((entry) => entryCard(entry)).join('')
      : '<div class="empty">아직 없습니다</div>';
  } catch (error) {
    console.debug('최근 목록 실패', error);
  }
}

/** 목록의 현재 페이지(0부터)와 정산에서 건너온 사람 필터. */
let listPage = 0;
let listPersonId = null;
/** 목록 요청 순번. 이전 응답이 나중에 도착해 현재 페이지를 덮지 않게 한다. */
let listRequest = 0;

async function loadList(page = listPage) {
  const status = $('status').value;
  const q = $('q').value.trim();
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (q) params.set('q', q);
  if (listPersonId != null) params.set('personId', listPersonId);
  params.set('page', String(Math.max(0, page)));

  const requestId = ++listRequest;
  try {
    const result = await api(`/api/entries?${params}`);
    if (requestId !== listRequest) return;

    const entries = result.content;
    const totalPages = result.totalPages ?? 0;
    // 삭제나 상태 변경으로 페이지가 비면 남은 마지막 페이지로 옮긴다.
    if (entries.length === 0 && page > 0) {
      return loadList(Math.max(0, totalPages - 1));
    }
    listPage = result.page ?? page;
    renderList(entries);
    renderPager(listPage, totalPages);
  } catch (error) {
    if (requestId !== listRequest) return;
    $('list').innerHTML = `<div class="empty">불러오지 못했습니다: ${escapeHtml(error.message)}</div>`;
    renderPager(0, 0);
  }
}

function renderList(entries) {
  if (entries.length === 0) {
    $('list').innerHTML = '<div class="empty">기록이 없습니다</div>';
    return;
  }

  // 날짜별로 묶어 보여준다. 서버가 이미 날짜 내림차순으로 준다.
  const groups = new Map();
  entries.forEach((entry) => {
    if (!groups.has(entry.occurredOn)) groups.set(entry.occurredOn, []);
    groups.get(entry.occurredOn).push(entry);
  });

  $('list').innerHTML = [...groups.entries()]
    .map(([date, items]) =>
      `<h2 class="date">${formatDate(date)}</h2>` +
      items.map((entry) => entryCard(entry, { withActions: true, groupedByDate: true })).join(''))
    .join('');
}

function renderPager(page, totalPages) {
  const pager = $('list-pager');
  if (totalPages <= 1) {
    pager.hidden = true;
    pager.innerHTML = '';
    return;
  }
  pager.hidden = false;
  pager.innerHTML = `
    <button type="button" data-page="${page - 1}"${page <= 0 ? ' disabled' : ''}>이전</button>
    <span class="pager-status">${page + 1} / ${totalPages}</span>
    <button type="button" data-page="${page + 1}"${page >= totalPages - 1 ? ' disabled' : ''}>다음</button>`;
}

function onPagerClick(event) {
  const button = event.target.closest('[data-page]');
  if (!button || button.disabled) return;
  listPage = Number(button.dataset.page);
  window.scrollTo(0, 0);
  loadList();
}

async function onListClick(event) {
  if (handleThumbClick(event)) return;

  const doneButton = event.target.closest('[data-done]');
  const delButton = event.target.closest('[data-del]');

  if (doneButton) {
    // 버튼 라벨이 곧 다음 상태다. '되돌리기'가 보이면 지금은 완료 상태다.
    const next = doneButton.textContent.trim() === '되돌리기' ? 'OPEN' : 'DONE';
    await api(`/api/entries/${doneButton.dataset.done}/status`, json('PUT', { status: next }));
    await refreshLists();
    return;
  }
  if (delButton) {
    if (!confirm('삭제할까요?')) return;
    await api(`/api/entries/${delButton.dataset.del}`, { method: 'DELETE' });
    await refreshLists();
    return;
  }

  const card = event.target.closest('.card');
  if (card) openDetail(card.dataset.id);
}

// --- 상세 / 보강 -------------------------------------------------------------

let detailEntry = null;
let detailJournal = null;

/**
 * 상세를 그린 시점의 입력값. 저장 요청 본문과 같은 모양으로 직렬화해 둔다.
 *
 * 입력 필드끼리가 아니라 "저장하면 보낼 값" 끼리 비교해야 저장해도 달라지지 않는 변화
 * (빈 품목 줄 추가, 앞뒤 공백)를 변경으로 보지 않는다.
 */
let detailSnapshot = null;

async function openDetail(id) {
  try {
    detailEntry = await api(`/api/entries/${id}`);
    renderDetail();
    $('detail').hidden = false;
  } catch (error) {
    toast(`상세를 불러오지 못했습니다: ${error.message}`);
  }
}

function closeDetail() {
  $('detail').hidden = true;
  detailEntry = null;
  detailJournal = null;
  detailSnapshot = null;
}

function isDetailDirty() {
  return detailSnapshot !== null && JSON.stringify(collectDetailBody()) !== detailSnapshot;
}

/**
 * 바깥 영역을 눌러 닫을 때 쓴다. 저장하지 않은 변경이 있으면 한 번 묻는다.
 *
 * 폰에서는 스크롤하다 시트 바깥을 건드리기 쉬워, 고친 내용이 소리 없이 사라지면 안 된다.
 */
function requestCloseDetail() {
  if (isDetailDirty() && !confirm('저장하지 않은 변경이 있습니다. 저장하지 않고 닫을까요?')) return;
  closeDetail();
}

function itemRow(item, index) {
  return `
    <div class="item-row" data-index="${index}">
      <input class="i-name" value="${escapeHtml(item.name)}" placeholder="품목">
      <input class="i-qty" value="${item.qty ?? ''}" inputmode="numeric" placeholder="수량">
      <input class="i-amount" value="${item.amount ?? ''}" inputmode="numeric" placeholder="금액">
      <button type="button" data-remove-item="${index}">×</button>
    </div>`;
}

function personRow(person) {
  const roles = [
    ['ATTENDEE', '동석'],
    ['DEBTOR', '받을 돈'],
    ['CREDITOR', '갚을 돈'],
  ];
  return `
    <div class="person-row" data-person="${person.id}">
      <span class="name">${escapeHtml(person.name)}</span>
      <select class="p-role">
        ${roles.map(([value, label]) =>
          `<option value="${value}"${person.role === value ? ' selected' : ''}>${label}</option>`).join('')}
      </select>
      <input class="share" type="number" inputmode="numeric" value="${person.shareAmount ?? ''}" placeholder="분담액">
      <label><input type="checkbox" class="p-settled"${person.settled ? ' checked' : ''}> 정산</label>
      <button type="button" class="icon" data-remove-person="${person.id}">삭제</button>
    </div>`;
}

function renderDetail() {
  const entry = detailEntry;
  $('detail-title').textContent = `${entry.occurredOn} ${entry.occurredAt ? entry.occurredAt.slice(0, 5) : ''}`;

  const photos = entry.attachments
    .map((a) => `<img src="/api/attachments/${a.id}?thumb=true" alt="첨부" data-view="${a.id}">`)
    .join('');

  $('detail-body').innerHTML = `
    ${entry.rawText ? `<div class="hint">원문: ${escapeHtml(entry.rawText)}</div>` : ''}

    <div class="grid2">
      <div class="field"><label>날짜</label><input type="date" id="d-date" max="${localToday()}" value="${entry.occurredOn}"></div>
      <div class="field"><label>시각</label><input type="time" id="d-time" value="${entry.occurredAt ? entry.occurredAt.slice(0, 5) : ''}"></div>
    </div>
    <div class="field"><label>장소</label><input id="d-place" value="${escapeHtml(entry.place || '')}"></div>

    <div class="field"><label>품목</label><div id="d-items">${entry.items.map(itemRow).join('')}</div>
      <button type="button" class="ghost" id="d-add-item">품목 추가</button>
    </div>

    <div class="grid2">
      <div class="field"><label>합계 (비우면 품목 합)</label><input id="d-total" inputmode="numeric" value="${entry.totalAmount ?? ''}"></div>
      <div class="field"><label>인원</label><input id="d-headcount" inputmode="numeric" value="${entry.headcount ?? ''}"></div>
    </div>
    <div class="grid2">
      <div class="field">
        <label>카테고리</label>
        <input id="d-category" list="dl-categories" value="${escapeHtml(entry.categoryHint || '')}" placeholder="식비, 교통 등">
      </div>
      <div class="field">
        <label>결제수단</label>
        <input id="d-payment" list="dl-payments" value="${escapeHtml(entry.paymentHint || '')}" placeholder="카드, 현금 등">
      </div>
    </div>
    <div class="field">
      <label>태그 (쉼표로 구분)</label>
      <input id="d-tags" value="${escapeHtml(entry.tags.join(', '))}" placeholder="회사, 가족">
      <div class="chips" id="d-tag-suggest"></div>
    </div>
    <div class="field"><label>메모</label><textarea id="d-memo" rows="2">${escapeHtml(entry.memo || '')}</textarea></div>

    <div class="field">
      <label>사람 / 정산</label>
      <div id="d-persons">${entry.persons.map(personRow).join('') || '<div class="hint">없음</div>'}</div>
      <div class="person-row">
        <select id="d-person-add" class="name"><option value="">사람 추가...</option></select>
      </div>
    </div>

    <div class="field">
      <label>사진</label>
      <div class="thumbs" id="d-photos">${photos || '<span class="hint">없음</span>'}</div>
      <button type="button" class="ghost" id="d-add-photo">사진 추가</button>
      <!-- 나중에 보강하는 화면이라 이미 찍어둔 사진을 넣는 경우가 많다. capture 를 걸지 않아
           기기의 선택 화면(촬영/갤러리)이 뜨게 한다. -->
      <input type="file" id="d-photo-input" accept="image/*" multiple hidden>
    </div>

    <div class="row">
      <button class="ghost" id="d-reparse">원문 재파싱</button>
      <button class="primary" id="d-save">저장</button>
    </div>

    <div id="d-journal-box">
      <div class="journal-head">
        <span class="journal-title">분개장 미리보기</span>
        <button type="button" class="icon" id="d-copy-journal">복사</button>
      </div>
      <div id="d-journal"></div>
    </div>`;

  // 뒤따르는 비동기 작업(사람 목록, 자동완성)은 입력값을 바꾸지 않으므로 여기서 찍어도 된다.
  detailSnapshot = JSON.stringify(collectDetailBody());

  loadPersonOptions();
  applyHints();
  bindDetailEvents();
  loadDetailJournal();
}

/**
 * 저장된 기록의 분개를 받아 그린다.
 *
 * 작성 화면과 달리 카테고리/결제수단이 채워져 있어 계정이 실제 값으로 나온다. 저장 직후에도
 * 다시 불러 방금 고친 내용이 반영되게 한다.
 */
async function loadDetailJournal() {
  try {
    detailJournal = await api(`/api/entries/${detailEntry.id}/journal`);
    renderJournal($('d-journal'), detailJournal);
  } catch (error) {
    console.debug('분개 미리보기 실패', error);
  }
}

/**
 * 자동완성 후보를 datalist 에 채운다.
 *
 * 지금까지 입력한 값이 그대로 사전이 된다 (카테고리/결제수단은 마스터 테이블이 없다).
 * 상세를 열 때마다 요청하지 않고 세션 동안 한 번만 받는다.
 */
let hintsCache = null;

async function applyHints() {
  if (!hintsCache) {
    try {
      hintsCache = await api('/api/hints');
    } catch (error) {
      console.debug('힌트 로드 실패', error);
      return;
    }
  }
  fillDatalist('dl-categories', hintsCache.categories);
  fillDatalist('dl-payments', hintsCache.payments);

  // 태그는 쉼표로 나열하는 필드라 datalist 가 매칭되지 않는다. 탭해서 넣는 칩으로 둔다.
  const suggest = $('d-tag-suggest');
  if (suggest) {
    suggest.innerHTML = hintsCache.tags
      .map((tag) => `<span class="chip" data-tag="${escapeHtml(tag)}">#${escapeHtml(tag)}</span>`)
      .join('');
  }
}

function fillDatalist(id, values) {
  const list = $(id);
  if (!list) return;
  list.innerHTML = values.map((value) => `<option value="${escapeHtml(value)}"></option>`).join('');
}

/** 추천 칩을 탭하면 태그 입력에 덧붙인다. 이미 있으면 무시한다. */
function onTagSuggestClick(event) {
  const chip = event.target.closest('[data-tag]');
  if (!chip) return;

  const input = $('d-tags');
  const current = input.value.split(',').map((tag) => tag.trim()).filter((tag) => tag !== '');
  if (current.includes(chip.dataset.tag)) return;

  input.value = [...current, chip.dataset.tag].join(', ');
}

async function loadPersonOptions() {
  try {
    const persons = await api('/api/persons');
    const used = new Set(detailEntry.persons.map((p) => p.personId));
    const select = $('d-person-add');
    persons.filter((p) => !used.has(p.id)).forEach((person) => {
      const option = document.createElement('option');
      option.value = person.id;
      option.textContent = person.name;
      select.appendChild(option);
    });
  } catch (error) {
    console.debug('사람 목록 실패', error);
  }
}

/**
 * 상세 화면에서 고른 사진과 붙여넣은 사진을 곧바로 서버에 붙인다.
 *
 * 저장 버튼을 기다리지 않는다. 상세는 이미 저장된 기록을 보강하는 화면이라 사진도 바로
 * 반영되는 편이 자연스럽다.
 */
async function addPhotosToDetail(files) {
  const photos = await preparePhotos(files);
  // 처리에 실패한 파일은 preparePhotos 가 이미 알렸다. 올릴 것이 없으면 안내를 겹치지 않는다.
  if (photos.length === 0) return;

  try {
    const hadPhotos = detailEntry.attachments.length > 0;
    const { uploaded, failed } = await uploadPhotos(detailEntry.id, photos);
    // 시트를 다시 그리면 저장하지 않은 입력이 사라진다. 방금 올린 첨부만 화면에 덧붙인다.
    if (uploaded.length > 0) {
      detailEntry.attachments.push(...uploaded);
      const container = $('d-photos');
      if (!hadPhotos) container.innerHTML = '';
      uploaded.forEach((attachment) => {
        const img = document.createElement('img');
        img.src = `/api/attachments/${attachment.id}?thumb=true`;
        img.alt = '첨부';
        img.dataset.view = attachment.id;
        container.appendChild(img);
      });
    }
    await refreshLists();
    if (failed.length > 0) {
      toast(`사진 ${failed.length}장을 올리지 못했습니다`, 4000);
    } else {
      toast('사진을 추가했습니다');
    }
  } catch (error) {
    toast(`사진 업로드 실패: ${error.message}`);
  }
}

function bindDetailEvents() {
  $('d-add-item').onclick = () => {
    const container = $('d-items');
    container.insertAdjacentHTML('beforeend', itemRow({ name: '', qty: null, amount: null }, container.children.length));
  };
  $('d-items').onclick = (event) => {
    const button = event.target.closest('[data-remove-item]');
    if (button) button.closest('.item-row').remove();
  };
  $('d-save').onclick = saveDetail;
  $('d-reparse').onclick = reparseDetail;
  $('d-tag-suggest').onclick = onTagSuggestClick;
  $('d-copy-journal').onclick = () => copyJournal(detailJournal);

  $('d-add-photo').onclick = () => $('d-photo-input').click();
  $('d-photo-input').onchange = async (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    await addPhotosToDetail(files);
  };

  $('d-photos').onclick = handleThumbClick;
  $('d-persons').onchange = onPersonChange;
  $('d-persons').onclick = async (event) => {
    const button = event.target.closest('[data-remove-person]');
    if (!button) return;
    await api(`/api/entry-persons/${button.dataset.removePerson}`, { method: 'DELETE' });
    await openDetail(detailEntry.id);
  };
  $('d-person-add').onchange = async (event) => {
    const personId = Number(event.target.value);
    if (!personId) return;
    await api(`/api/entries/${detailEntry.id}/persons`, json('POST', { personId }));
    await openDetail(detailEntry.id);
  };
}

async function onPersonChange(event) {
  const row = event.target.closest('.person-row');
  if (!row || !row.dataset.person) return;

  const share = row.querySelector('.share').value.trim();
  await api(`/api/entry-persons/${row.dataset.person}`, json('PATCH', {
    role: row.querySelector('.p-role').value,
    shareAmount: share === '' ? null : Number(share),
    settled: row.querySelector('.p-settled').checked,
  }));
  toast('정산 정보를 저장했습니다');
}

function collectItems() {
  return [...$('d-items').querySelectorAll('.item-row')]
    .map((row) => ({
      name: row.querySelector('.i-name').value.trim(),
      qty: numberOrNull(row.querySelector('.i-qty').value),
      amount: numberOrNull(row.querySelector('.i-amount').value),
    }))
    .filter((item) => item.name !== '');
}

function numberOrNull(value) {
  const text = String(value).trim();
  return text === '' ? null : Number(text);
}

/** 상세 입력값을 저장 요청 본문으로 모은다. 변경 여부 판단도 이 값으로 한다. */
function collectDetailBody() {
  // 문자열 필드는 빈 값도 그대로 보낸다. 서버가 ""를 "지움"으로 해석한다.
  return {
    occurredOn: $('d-date').value || null,
    occurredAt: $('d-time').value ? `${$('d-time').value}:00` : null,
    place: $('d-place').value.trim(),
    totalAmount: numberOrNull($('d-total').value),
    categoryHint: $('d-category').value.trim(),
    paymentHint: $('d-payment').value.trim(),
    headcount: numberOrNull($('d-headcount').value),
    memo: $('d-memo').value.trim(),
    items: collectItems(),
    tags: $('d-tags').value.split(',').map((tag) => tag.trim()).filter((tag) => tag !== ''),
  };
}

async function saveDetail() {
  const body = collectDetailBody();
  if (body.occurredOn && body.occurredOn > localToday()) {
    toast('미래 날짜는 저장할 수 없습니다');
    return;
  }

  try {
    await api(`/api/entries/${detailEntry.id}`, json('PATCH', body));
    closeDetail();
    toast('저장했습니다');
    // 새로 쓴 카테고리/태그가 다음 자동완성에 반영되도록 캐시를 버린다.
    hintsCache = null;
    await refreshLists();
  } catch (error) {
    toast(`저장 실패: ${error.message}`);
  }
}

async function reparseDetail() {
  if (!confirm('손으로 고친 값이 원문 파싱 결과로 덮어써집니다. 계속할까요?')) return;
  try {
    await api(`/api/entries/${detailEntry.id}/reparse`, { method: 'POST' });
    await openDetail(detailEntry.id);
    await refreshLists();
    toast('재파싱했습니다');
  } catch (error) {
    toast(`재파싱 실패: ${error.message}`);
  }
}

// --- 정산 -------------------------------------------------------------------

async function loadSettlements() {
  try {
    const rows = await api('/api/settlements');
    if (rows.length === 0) {
      $('settlements').innerHTML = '<div class="empty">미정산 내역이 없습니다</div>';
      return;
    }
    $('settlements').innerHTML = rows.map((row) => `
      <div class="card settle-card">
        <div>
          <div class="place">${escapeHtml(row.personName)}</div>
          <div class="meta"><span>${row.entryCount}건</span></div>
        </div>
        <div>
          <span class="amount">${formatAmount(row.totalAmount)}</span>
          <button class="icon" data-person-entries="${row.personId}">보기</button>
        </div>
      </div>`).join('');
  } catch (error) {
    $('settlements').innerHTML = `<div class="empty">불러오지 못했습니다: ${escapeHtml(error.message)}</div>`;
  }
}

function onSettlementClick(event) {
  const button = event.target.closest('[data-person-entries]');
  if (!button) return;
  // 그 사람이 낀 기록만 목록 탭에서 보여준다. 페이지 이동도 같은 목록 경로를 탄다.
  listPersonId = Number(button.dataset.personEntries);
  listPage = 0;
  $('status').value = '';
  $('q').value = '';
  showTab('list');
}

// --- 일괄 임포트 ------------------------------------------------------------

async function runImport() {
  const text = $('import-text').value.trim();
  if (!text) {
    toast('붙여넣은 내용이 없습니다');
    return;
  }

  $('btn-import').disabled = true;
  try {
    const result = await api('/api/entries/bulk', json('POST', { text }));
    const failed = result.failed
      .map((f) => `<div class="card failed"><div class="place">실패</div><div class="raw">${escapeHtml(f.text)}</div><div class="meta">${escapeHtml(f.reason)}</div></div>`)
      .join('');
    $('import-result').innerHTML =
      `<h2 class="date">${result.created.length}건 등록${result.failed.length ? `, ${result.failed.length}건 실패` : ''}</h2>` +
      result.created.map((entry) => entryCard(entry)).join('') + failed;

    // 성공분만 입력창에서 지운다. 실패한 줄은 남겨 다시 시도할 수 있게 한다.
    $('import-text').value = result.failed.map((f) => f.text).join('\n');
    await refreshLists();
  } catch (error) {
    toast(`임포트 실패: ${error.message}`);
  } finally {
    $('btn-import').disabled = false;
  }
}

// --- 초기화 -----------------------------------------------------------------

const TABS = ['write', 'list', 'settle', 'import'];

function showTab(name) {
  TABS.forEach((tab) => {
    $(`view-${tab}`).hidden = tab !== name;
    $(`tab-${tab}`).setAttribute('aria-selected', String(tab === name));
  });
  if (name === 'write') loadRecent();
  if (name === 'list') loadList();
  if (name === 'settle') loadSettlements();
}

/** 목록 검색용 debounce. 파싱 미리보기와 타이머를 공유하면 서로를 취소한다. */
let listTimer = null;

function init() {
  TABS.forEach((tab) => {
    $(`tab-${tab}`).onclick = () => {
      // 목록 탭을 직접 열면 정산에서 건너온 사람 필터를 풀고 첫 페이지부터 보여준다.
      if (tab === 'list') {
        listPersonId = null;
        listPage = 0;
      }
      showTab(tab);
    };
  });

  $('line').addEventListener('input', schedulePreview);
  $('line').addEventListener('keydown', onLineKeydown);
  // 사진 시각 후보는 하나만 고를 수 있다. 고른 후보를 저장할 때 쓴다.
  $('time-choice').addEventListener('change', (event) => {
    if (event.target.name === 'entry-time') selectedTimeKey = event.target.value;
  });
  $('btn-save').onclick = save;

  // 촬영은 앱 안 미리보기로 찍고, 갤러리는 기기의 선택 화면을 띄운다.
  $('btn-copy-journal').onclick = () => copyJournal(lastParsed && lastParsed.journal);
  $('btn-camera').onclick = openCamera;
  $('btn-gallery').onclick = () => $('photo-gallery').click();
  $('camera-cancel').onclick = closeCamera;
  $('camera-shutter').onclick = onCameraShutter;
  ['photo-camera', 'photo-gallery'].forEach((id) => {
    $(id).onchange = (event) => {
      const files = [...event.target.files];
      // 같은 파일을 다시 골라도 change 가 나도록 비운다.
      event.target.value = '';
      addPhotos(files);
    };
  });
  // 앱을 벗어나면 카메라 스트림을 정리한다.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !$('camera').hidden) closeCamera();
  });
  window.addEventListener('pagehide', () => {
    if (!$('camera').hidden) closeCamera();
  });
  // PC 에서 스크린샷을 찍어 바로 붙여넣을 수 있게 한다. 작성 화면과 상세에서만 받는다.
  document.addEventListener('paste', onPaste);

  $('list').addEventListener('click', onListClick);
  $('list-pager').addEventListener('click', onPagerClick);
  $('recent').addEventListener('click', (event) => {
    if (handleThumbClick(event)) return;
    const card = event.target.closest('.card');
    if (card) openDetail(card.dataset.id);
  });
  // 검색어나 상태를 바꾸면 범위가 달라지므로 첫 페이지와 전체 목록 기준으로 돌아간다.
  $('q').addEventListener('input', () => {
    listPersonId = null;
    listPage = 0;
    clearTimeout(listTimer);
    listTimer = setTimeout(loadList, PARSE_DEBOUNCE_MS);
  });
  $('status').onchange = () => {
    listPersonId = null;
    listPage = 0;
    loadList();
  };

  $('settlements').addEventListener('click', onSettlementClick);
  $('btn-import').onclick = runImport;

  $('viewer').onclick = closeViewer;
  // 폰에서 뒤로가기로 닫히길 기대하는 동작에 맞춘다.
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeViewer();
      if (!$('camera').hidden) closeCamera();
    }
  });

  $('detail-close').onclick = closeDetail;
  $('detail').addEventListener('click', (event) => {
    // 바깥 어두운 영역을 누르면 닫는다. 실수로 건드리기 쉬운 자리라 변경이 있으면 먼저 묻는다.
    if (event.target.id === 'detail') requestCloseDetail();
  });

  window.addEventListener('online', flushQueue);
  renderQueueBadge();
  flushQueue();
  loadRecent();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((error) => console.debug('sw 등록 실패', error));
  }
}

init();
