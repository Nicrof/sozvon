'use strict';

/* ============================================================================
   Созвон — клиент.

   Голос: микрофон → WebRTC-аудиотрек (P2P).
   Экран: getDisplayMedia → видеотрек + отдельный аудиотрек («звук системы»).
   Микрофон и звук экрана — независимые треки: мьют микрофона не глушит экран.

   Сигналинг — SSE + POST на наш сервер. После установления соединения всё
   (включая повторные пересогласования при включении/остановке шаринга)
   идёт через «perfect negotiation».
   ========================================================================= */

const els = {
  lobby: document.getElementById('lobby'),
  call: document.getElementById('call'),
  controls: document.getElementById('controls'),
  nameInput: document.getElementById('nameInput'),
  roomInput: document.getElementById('roomInput'),
  randomRoom: document.getElementById('randomRoom'),
  joinBtn: document.getElementById('joinBtn'),
  lobbyHint: document.getElementById('lobbyHint'),
  people: document.getElementById('people'),
  screenStage: document.getElementById('screenStage'),
  screenVideo: document.getElementById('screenVideo'),
  screenEmpty: document.getElementById('screenEmpty'),
  screenLabel: document.getElementById('screenLabel'),
  screenAudioNote: document.getElementById('screenAudioNote'),
  micBtn: document.getElementById('micBtn'),
  shareBtn: document.getElementById('shareBtn'),
  audioBtn: document.getElementById('audioBtn'),
  leaveBtn: document.getElementById('leaveBtn'),
  status: document.getElementById('status'),
  statusText: document.getElementById('statusText'),
  inviteBtn: document.getElementById('inviteBtn'),
  roomCode: document.getElementById('roomCode'),
  remoteAudio: document.getElementById('remoteAudio'),
  toast: document.getElementById('toast'),
  screenAudioBtn: document.getElementById('screenAudioBtn'),
  screenSources: document.getElementById('screenSources'),
  screenFsBtn: document.getElementById('screenFsBtn'),
  audioSheet: document.getElementById('audioSheet'),
  audioClose: document.getElementById('audioClose'),
  audioHint: document.getElementById('audioHint'),
  micSelect: document.getElementById('micSelect'),
  outSelect: document.getElementById('outSelect'),
  testOutputBtn: document.getElementById('testOutputBtn'),
  repairAudioBtn: document.getElementById('repairAudioBtn'),
  volPopover: document.getElementById('volPopover'),
  volName: document.getElementById('volName'),
  volRange: document.getElementById('volRange'),
  volValue: document.getElementById('volValue'),
  volReset: document.getElementById('volReset'),
  diag: document.getElementById('diag'),
};

/* Бесплатные STUN-серверы. TURN нужен только для «злых» NAT (мобильный интернет).
   Если свой TURN не нужен — просто удалите объекты turn: из списка. */
const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
  {
    urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443'],
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
];

const state = {
  id: null,
  name: '',
  room: '',
  role: null, // 'initiator' | 'responder'
  polite: true,
  trickle: true, // слать ICE по одному (свой сервер) или пачкой в SDP (без сервера)

  es: null,
  leaving: false,

  pc: null,
  dataChannel: null,
  remoteId: null,
  remoteName: '',
  remoteMuted: false,
  remoteSharing: false,

  micStream: null,
  micTrack: null,
  micSender: null,
  micId: '', // выбранное устройство ввода ('' — системное по умолчанию)
  outId: '', // выбранное устройство вывода
  devices: [],
  muted: false,

  remoteVolume: 1, // громкость собеседника: 0…2
  remoteGain: null,
  remoteSource: null,
  remoteDest: null,
  audioMode: 'plain', // plain — <audio> напрямую, boost — через GainNode
  outputSupported: true,

  screenStream: null,
  screenSenders: [],
  screenPick: 'remote', // чью демонстрацию смотреть, когда показывают оба
  sharing: false,
  shareWatch: 0,
  shareRetries: 0,

  remoteMicStream: null,
  remoteAudioStreams: [], // все принятые «голосовые» потоки: умеем выбрать живой
  remoteScreenStream: null,
  screenWaitTimer: 0,

  makingOffer: false,
  ignoreOffer: false,
  remoteDescriptionSet: false,
  pendingCandidates: [],
  negotiateTimer: 0,

  audioCtx: null,
  localMeter: null,
  remoteMeter: null,
  meterTimer: 0,
};

/* ------------------------------------------------------------------ helpers */

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCode(length = 6) {
  const buf = new Uint32Array(length);
  crypto.getRandomValues(buf);
  return [...buf].map((n) => ROOM_ALPHABET[n % ROOM_ALPHABET.length]).join('');
}

function normalizeRoom(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 12);
}

const AVATAR_HUES = [232, 265, 330, 200, 165, 25, 285, 150, 210, 300];

function hueFor(name) {
  let hash = 0;
  for (const char of String(name || '?')) hash = (hash * 31 + char.codePointAt(0)) % 100003;
  return AVATAR_HUES[hash % AVATAR_HUES.length];
}

function initial(name) {
  const clean = String(name || '').trim();
  return clean ? [...clean][0].toUpperCase() : '?';
}

function setStatus(kind, text) {
  els.status.dataset.kind = kind;
  els.statusText.textContent = text;
}

let toastTimer = 0;
function toast(message, kind = 'info', ms = 4200) {
  els.toast.textContent = message;
  els.toast.dataset.kind = kind;
  els.toast.hidden = false;
  els.toast.dataset.show = '1';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.dataset.show = '0';
    setTimeout(() => {
      if (els.toast.dataset.show === '0') els.toast.hidden = true;
    }, 220);
  }, ms);
}

/* ------------------------------------------------------------------- meters */

function makeMeter(stream) {
  if (!stream || stream.getAudioTracks().length === 0) return null;
  try {
    state.audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const ctx = state.audioCtx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.55;
    source.connect(analyser);
    return { analyser, source, buf: new Uint8Array(analyser.fftSize) };
  } catch {
    return null;
  }
}

function dropMeter(meter) {
  try {
    meter?.source.disconnect();
  } catch {}
}

function readLevel(meter) {
  if (!meter) return 0;
  meter.analyser.getByteTimeDomainData(meter.buf);
  let sum = 0;
  for (let i = 0; i < meter.buf.length; i++) {
    const v = (meter.buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / meter.buf.length);
}

function setSpeaking(id, on) {
  if (!id) return;
  const tile = els.people.querySelector(`.tile[data-id="${CSS.escape(id)}"]`);
  if (tile) tile.classList.toggle('speaking', on);
}

let audioUnlockBound = false;

function playRemoteAudio() {
  // В режиме усиления звук может идти мимо элемента (через AudioContext).
  if (!els.remoteAudio.srcObject) return;

  const attempt = els.remoteAudio.play();
  if (!attempt || typeof attempt.catch !== 'function') return;
  attempt.catch(() => {
    // Браузер требует «жест» пользователя для звука — просим кликнуть.
    toast('Нажмите в любом месте, чтобы включить звук собеседника', 'warn', 6000);
    if (audioUnlockBound) return;
    audioUnlockBound = true;
    const unlock = () => {
      audioUnlockBound = false;
      els.remoteAudio.play().catch(() => {});
    };
    document.addEventListener('click', unlock, { once: true });
  });
}

/* ------------------------------------------------ звук: устройства и громкость */

function loadAudioPrefs() {
  state.micId = localStorage.getItem('vc.mic') || '';
  state.outId = localStorage.getItem('vc.out') || '';

  const stored = localStorage.getItem('vc.vol');
  const volume = stored === null ? 1 : Number(stored);
  state.remoteVolume = Number.isFinite(volume) ? Math.min(2, Math.max(0, volume)) : 1;
}

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;

  let devices = [];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    return;
  }
  state.devices = devices;

  const fill = (select, kind, fallback, selected) => {
    const list = devices.filter((device) => device.kind === kind);
    const frag = document.createDocumentFragment();
    const def = document.createElement('option');
    def.value = '';
    def.textContent = fallback;
    frag.append(def);

    list.forEach((device, index) => {
      const option = document.createElement('option');
      option.value = device.deviceId;
      option.textContent = device.label || `${fallback.split(' ')[0]} ${index + 1}`;
      frag.append(option);
    });

    select.replaceChildren(frag);
    select.value = [...select.options].some((option) => option.value === selected) ? selected : '';
    select.disabled = list.length === 0;
  };

  fill(els.micSelect, 'audioinput', 'Микрофон по умолчанию', state.micId);
  fill(els.outSelect, 'audiooutput', 'Динамики по умолчанию', state.outId);

  const canRoute = typeof els.remoteAudio.setSinkId === 'function';
  if (!canRoute) {
    els.outSelect.disabled = true;
    els.audioHint.textContent =
      'Смена динамиков не поддерживается этим браузером — выберите устройство в настройках Windows.';
  }
}

async function switchOutputDevice(deviceId) {
  state.outId = deviceId;
  localStorage.setItem('vc.out', deviceId);
  await applyOutputDevice();
}

async function applyOutputDevice() {
  for (const element of [els.remoteAudio, els.screenVideo]) {
    if (typeof element.setSinkId !== 'function') continue;
    try {
      await element.setSinkId(state.outId || '');
    } catch (err) {
      console.warn('[audio] устройство вывода', String((err && err.message) || err));
    }
  }

}

// Короткий сигнал через тот же путь, что и голос собеседника: тот же
// AudioContext, тот же GainNode-режим и то же устройство вывода.
async function testOutput() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) {
    toast('Браузер не умеет проверять динамики', 'warn');
    return false;
  }

  try {
    state.audioCtx ||= new Ctx();
    const ctx = state.audioCtx;
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const dest = ctx.createMediaStreamDestination();
    const probe = new Audio();

    osc.frequency.value = 660;
    gain.gain.value = 0.2;
    osc.connect(gain).connect(dest);
    osc.start();

    probe.srcObject = dest.stream;
    probe.volume = 1;
    if (typeof probe.setSinkId === 'function') {
      try {
        await probe.setSinkId(state.outId || '');
      } catch (err) {
        console.warn('[audio] проверка на выбранном устройстве', String((err && err.message) || err));
      }
    }
    await probe.play().catch(() => {});

    setTimeout(() => {
      try {
        osc.stop();
        osc.disconnect();
        gain.disconnect();
      } catch {}
      probe.srcObject = null;
    }, 1300);

    const running = ctx.state === 'running';
    toast(
      running
        ? 'Проверка динамиков: должен прозвучать короткий сигнал'
        : 'Браузер придержал звук — нажмите в любом месте страницы и повторите',
      running ? 'info' : 'warn',
      4000,
    );
    return running;
  } catch (err) {
    console.warn('[audio] проверка динамиков', String((err && err.message) || err));
    toast('Не удалось проверить динамики', 'warn', 5000);
    return false;
  }
}

// Голос собеседника по умолчанию идёт напрямую в <audio>: это самый надёжный
// путь — без AudioContext, который браузер может держать в состоянии suspended
// (тогда звук молча пропадает). Усиление выше 100 % подключается через GainNode
// только когда оно реально нужно и контекст уже запущен.
function attachRemoteAudio(stream) {
  if (!stream) return;

  if (!state.remoteAudioStreams.some((item) => item.id === stream.id)) {
    state.remoteAudioStreams.push(stream);
    if (state.remoteAudioStreams.length > 5) state.remoteAudioStreams.shift();
  }

  releaseRemoteAudio();
  state.remoteMicStream = stream;

  els.remoteAudio.srcObject = stream;
  els.remoteAudio.volume = Math.min(1, state.remoteVolume);

  applyOutputDevice();
  playRemoteAudio();
  dropMeter(state.remoteMeter);
  state.remoteMeter = makeMeter(stream);

  // Если громкость уже выставлена выше 100 %, догоняем усилением.
  applyRemoteVolume();
}

function releaseRemoteAudio() {
  state.audioMode = 'plain';
  disconnectBoost();
}

// Из принятых потоков выбираем тот, где голос действительно живой: бывает,
// что первым приезжает звук демонстрации или уже остановленный трек.
function pickRemoteMicStream() {
  const live = state.remoteAudioStreams.filter((stream) =>
    stream.getAudioTracks().some((track) => track.readyState === 'live'),
  );
  const audible = live.filter((stream) => stream.getAudioTracks().some((track) => !track.muted));
  const pool = audible.length ? audible : live;
  return pool[pool.length - 1] || null;
}

// Если голос собеседника «потерялся» — элемент остался на старом треке,
// браузер придержал воспроизведение, сменилось устройство — эта кнопка заново
// вешает принятый поток на <audio> и запускает его. Без перезагрузки страницы.
async function repairAudio() {
  await refreshDevices();
  await applyOutputDevice();

  const best = pickRemoteMicStream() || state.remoteMicStream;
  if (!best) {
    toast('Собеседник ещё не подключился — звук появится, когда он зайдёт', 'warn', 5000);
    return false;
  }

  // Новый AudioContext не нужен: если усиление было включено, attachRemoteAudio
  // само пересоберёт его заново.
  attachRemoteAudio(best);
  playRemoteAudio();
  if (state.audioCtx?.state === 'suspended') await state.audioCtx.resume().catch(() => {});

  const level = Math.round(readLevel(state.remoteMeter) * 100);
  toast(
    level > 0
      ? `Звук обновлён, уровень собеседника ${level}%`
      : 'Звук обновлён. Если тихо — проверьте динамики кнопкой выше',
    'info',
    4000,
  );
  return true;
}

function disconnectBoost() {
  try {
    state.remoteSource?.disconnect();
  } catch {}
  try {
    state.remoteGain?.disconnect();
  } catch {}
  state.remoteSource = null;
  state.remoteGain = null;
  state.remoteDest = null;
}

function boostAudio(volume) {
  if (!state.remoteMicStream) return false;

  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return false;

  try {
    state.audioCtx ||= new Ctx();
    const ctx = state.audioCtx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    if (ctx.state !== 'running') return false;

    disconnectBoost();

    const source = ctx.createMediaStreamSource(state.remoteMicStream);
    const gain = ctx.createGain();
    gain.gain.value = volume;
    // Голос всегда возвращается в тот же <audio>, что играет и без усиления:
    // это ровно тот путь, которым идёт проверка динамиков, и он уже доказал,
    // что звук на устройстве слышен. Напрямую в ctx.destination не отправляем:
    // у браузера с «придержанным» контекстом это даёт молчание при живом уровне.
    const dest = ctx.createMediaStreamDestination();
    source.connect(gain).connect(dest);

    state.remoteSource = source;
    state.remoteGain = gain;
    state.remoteDest = dest;

    els.remoteAudio.srcObject = dest.stream;
    els.remoteAudio.volume = 1;
    playRemoteAudio();
    return true;
  } catch (err) {
    console.warn('[audio] усиление недоступно', String((err && err.message) || err));
    return false;
  }
}

function applyRemoteVolume() {
  const volume = state.remoteVolume;

  if (volume > 1 && state.remoteMicStream) {
    if (state.audioMode !== 'boost' && boostAudio(volume)) state.audioMode = 'boost';
    if (state.audioMode === 'boost' && state.remoteGain) state.remoteGain.gain.value = volume;
  } else {
    state.audioMode = 'plain';
  }

  if (state.audioMode === 'boost') {
    els.remoteAudio.volume = 1;
  } else {
    disconnectBoost();
    if (state.remoteMicStream && els.remoteAudio.srcObject !== state.remoteMicStream) {
      els.remoteAudio.srcObject = state.remoteMicStream;
    }
    els.remoteAudio.volume = Math.min(1, volume);
  }

  // Звук демонстрации идёт через <video> — громкость того же человека.
  els.screenVideo.volume = Math.min(1, state.remoteVolume);

  const percent = Math.round(state.remoteVolume * 100);
  els.volRange.value = String(percent);
  els.volRange.style.setProperty('--fill', `${(percent / 200) * 100}%`);
  els.volValue.textContent = `${percent}%`;
}

function setRemoteVolume(volume) {
  state.remoteVolume = Math.max(0, Math.min(2, volume));
  localStorage.setItem('vc.vol', String(state.remoteVolume));
  applyRemoteVolume();
}

function openVolumePopover(x, y) {
  if (!state.remoteId) return;
  els.volName.textContent = state.remoteName || 'Собеседник';
  els.volPopover.hidden = false;
  applyRemoteVolume();

  const width = els.volPopover.offsetWidth;
  const height = els.volPopover.offsetHeight;
  els.volPopover.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
  els.volPopover.style.top = `${Math.max(8, Math.min(y, window.innerHeight - height - 8))}px`;
}

function closeVolumePopover() {
  if (!els.volPopover.hidden) els.volPopover.hidden = true;
}

function startMeters() {
  stopMeters();
  let healAt = 0;
  state.meterTimer = setInterval(() => {
    if (!state.pc) return;
    setSpeaking(state.id, !state.muted && !!state.micTrack && readLevel(state.localMeter) > 0.03);
    setSpeaking(state.remoteId, !state.remoteMuted && readLevel(state.remoteMeter) > 0.03);

    // Страховка: звук собеседника не должен «отваливаться» молча — если
    // элемент остался без потока или на паузе, возвращаем его сами.
    const now = Date.now();
    if (now - healAt > 2000 && state.remoteMicStream) {
      healAt = now;
      const track = state.remoteMicStream.getAudioTracks()[0];
      const better = pickRemoteMicStream();
      if (better && better !== state.remoteMicStream && (!track || track.muted || track.readyState !== 'live')) {
        // Пришёл более живой поток — переключаемся на него.
        attachRemoteAudio(better);
      } else if (track && track.readyState === 'live') {
        if (!els.remoteAudio.srcObject) attachRemoteAudio(state.remoteMicStream);
        else if (els.remoteAudio.paused) playRemoteAudio();
      }
    }
  }, 110);
}

function stopMeters() {
  clearInterval(state.meterTimer);
  state.meterTimer = 0;
}

/* -------------------------------------------------------------------- tiles */

function makeTag(text, kind) {
  const tag = document.createElement('span');
  tag.className = 'tag' + (kind ? ` ${kind}` : '');
  tag.textContent = text;
  return tag;
}

function buildTile(person) {
  const tile = document.createElement('article');
  tile.className = 'tile';
  tile.style.setProperty('--hue', String(hueFor(person.name)));
  if (person.self) tile.classList.add('self');
  if (person.ghost) tile.classList.add('ghost');
  if (person.id) tile.dataset.id = person.id;
  if (person.id && !person.self) tile.title = 'Правый клик — громкость собеседника';

  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.textContent = person.ghost ? '…' : initial(person.name);

  const body = document.createElement('div');
  body.className = 'tile-body';

  const name = document.createElement('div');
  name.className = 'tile-name';
  name.append(document.createTextNode(person.ghost ? 'Ждём друга' : person.name));
  if (person.self) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = 'вы';
    name.append(badge);
  }

  const tags = document.createElement('div');
  tags.className = 'tile-tags';
  if (person.ghost) tags.append(makeTag('отправьте ссылку', 'dot'));
  if (person.muted) tags.append(makeTag('Микрофон выключен', 'muted'));
  if (person.sharing) tags.append(makeTag('Показывает экран', 'screen'));

  body.append(name, tags);
  tile.append(avatar, body);
  return tile;
}

function renderPeople() {
  const people = [
    { id: state.id, name: state.name, self: true, muted: state.muted || !state.micTrack, sharing: state.sharing },
  ];

  if (state.remoteId) {
    people.push({
      id: state.remoteId,
      name: state.remoteName || 'Друг',
      muted: state.remoteMuted,
      sharing: state.remoteSharing,
    });
  } else {
    people.push({ ghost: true });
  }

  const frag = document.createDocumentFragment();
  for (const person of people) frag.append(buildTile(person));
  els.people.replaceChildren(frag);
}

function updateControls() {
  els.micBtn.setAttribute('aria-pressed', String(state.muted || !state.micTrack));
  els.shareBtn.setAttribute('aria-pressed', String(state.sharing));
  els.micBtn.title = state.muted || !state.micTrack ? 'Включить микрофон (M)' : 'Выключить микрофон (M)';
}

/* ------------------------------------------------------------ screen sharing */

function addScreenTracks(pc) {
  const stream = state.screenStream;
  if (!pc || !stream) return;

  for (const track of stream.getTracks()) {
    if (state.screenSenders.some((sender) => sender.track === track)) continue;
    try {
      const sender = pc.addTrack(track, stream);
      state.screenSenders.push(sender);
      if (track.kind === 'video') {
        track.contentHint = 'detail';
        preferVideoCodec(pc, sender);
        tuneVideoSender(sender);
      }
    } catch (err) {
      console.warn('[screen] не удалось добавить трек', err);
    }
  }
}

// AV1 жмёт красиво, но на большинстве машин кодируется программно и на
// 1080p захлёбывается — отсюда рывки. Убираем его из согласования; остальные
// кодеки (VP8/VP9/H.264 и служебные RTX/FEC) оставляем как есть.
function preferVideoCodec(pc, sender) {
  const caps = window.RTCRtpSender?.getCapabilities?.('video');
  if (!caps || !Array.isArray(caps.codecs) || caps.codecs.length === 0) return;

  const ranked = caps.codecs.filter((codec) => codec.mimeType !== 'video/AV1');
  if (ranked.length === caps.codecs.length) return;

  const transceiver = pc.getTransceivers().find((item) => item.sender === sender);
  try {
    transceiver?.setCodecPreferences(ranked);
  } catch (err) {
    console.warn('[screen] кодеки не применились', String((err && err.message) || err));
  }
}

async function tuneVideoSender(sender) {
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];

    const encoding = params.encodings[0];
    encoding.maxBitrate = 4_000_000;
    encoding.maxFramerate = 30;
    encoding.priority = 'high';
    encoding.networkPriority = 'high';

    // 4K-экран не отдаём как есть: кодировщик захлёбывается, а приёмник всё
    // равно показывает в размере окна. Ограничиваем длинную сторону ~1440.
    const settings = sender.track?.getSettings?.() || {};
    const height = Number(settings.height) || 0;
    if (height > 1440) encoding.scaleResolutionDownBy = Math.round((height / 1440) * 100) / 100;

    // 'maintain-resolution' при нехватке канала роняет частоту кадров почти до
    // нуля — картинка «замирает». 'balanced' снижает и резкость, и частоту.
    params.degradationPreference = 'balanced';
    await sender.setParameters(params);
  } catch {
    /* браузер может не поддержать — не критично */
  }
}

async function startShare() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    toast('Этот браузер не умеет демонстрировать экран. Попробуйте Chrome, Edge или Firefox.', 'warn', 6000);
    return;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      // 30 кадров в секунду хватает для экрана: 60 вдвое дороже по каналу и
      // процессору, а разницы на презентации/видео почти не видно. Размер
      // ограничиваем заранее — пусть браузер отдаёт уже уменьшенную картинку,
      // а не гонит 4K в кодировщик.
      video: {
        frameRate: { ideal: 30, max: 30 },
        width: { max: 2560 },
        height: { max: 1440 },
      },
      // audio: true — именно так Chrome показывает галочку «Поделиться
      // системным звуком». Обработку (эхоподавление и т. п.) для звука экрана
      // не просим: с ней музыка превращается в «телефон».
      audio: true,
      // Подсказки Chrome: сразу предлагать звук системы и не предлагать «свой» экран.
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      monitorTypeSurfaces: 'include',
    });
  } catch (err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) return; // отменили выбор
    toast(`Не удалось начать демонстрацию: ${err?.message || err}`, 'warn', 6000);
    return;
  }

  state.screenStream = stream;
  state.sharing = true;

  for (const track of stream.getTracks()) {
    if (track.kind === 'video') track.addEventListener('ended', () => stopShare());
  }

  if (state.pc) addScreenTracks(state.pc);

  // Иногда браузер не присылает negotiationneeded после addTrack — подстрахуемся.
  scheduleNegotiate(400);
  watchShareDelivery();

  if (stream.getAudioTracks().length === 0) {
    const surface = String(stream.getVideoTracks()[0]?.label || '');
    toast(
      `Звук не передаётся${surface ? ` (источник: ${surface})` : ''}. ` +
        'Chrome отдаёт звук только у вкладки и у «Всего экрана» — и только с галочкой ' +
        '«Поделиться системным звуком» внизу окна выбора. У отдельного окна звука нет: ' +
        'это ограничение браузера. Нажмите «Включить звук» в плашке демонстрации, чтобы выбрать заново.',
      'warn',
      12000,
    );
  }

  sendState();
  renderPeople();
  updateControls();
  updateScreen();
}

// Если демонстрация включена, а видео у собеседника так и не появилось
// (например, пересогласование потерялось), повторяем оффер пару раз.
function watchShareDelivery() {
  clearInterval(state.shareWatch);
  state.shareRetries = 0;
  const started = Date.now();

  state.shareWatch = setInterval(async () => {
    const pc = state.pc;
    if (!state.sharing || !pc) {
      clearInterval(state.shareWatch);
      state.shareWatch = 0;
      return;
    }

    let sent = 0;
    try {
      const stats = await pc.getStats();
      stats.forEach((row) => {
        if (row.type === 'outbound-rtp' && row.kind === 'video') sent += row.bytesSent || 0;
      });
    } catch {}

    if (sent > 0) {
      clearInterval(state.shareWatch);
      state.shareWatch = 0;
      return;
    }

    if (Date.now() - started > 5000 && state.shareRetries < 2) {
      state.shareRetries += 1;
      scheduleNegotiate(0);
    }
  }, 2500);
}

// Перезапуск демонстрации ради звука: браузер спрашивает источник заново,
// и там можно включить передачу звука.
async function restartShareWithAudio() {
  if (state.sharing) stopShare();
  await startShare();
}

function stopShare() {
  if (!state.sharing && !state.screenStream) return;

  const stream = state.screenStream;
  state.sharing = false;
  state.screenStream = null;
  clearInterval(state.shareWatch);
  state.shareWatch = 0;
  state.shareRetries = 0;

  if (state.pc) {
    for (const sender of state.screenSenders) {
      try {
        state.pc.removeTrack(sender);
      } catch {}
    }
  }
  state.screenSenders = [];

  if (stream) {
    for (const track of stream.getTracks()) {
      track.onended = null;
      try {
        track.stop();
      } catch {}
    }
  }

  sendState();
  renderPeople();
  updateControls();
  updateScreen();
}

function hideScreen() {
  els.screenStage.hidden = true;
  els.screenVideo.srcObject = null;
  els.screenVideo.muted = false;
  els.call.dataset.screen = '0';
  els.screenAudioNote.hidden = true;
  els.screenAudioBtn.hidden = true;
  els.screenEmpty.hidden = true;
  els.screenSources.hidden = true;
  els.screenSources.replaceChildren();
  state.screenPick = 'remote';

  if (document.fullscreenElement === els.screenStage) {
    document.exitFullscreen().catch(() => {});
  }
}

// Кнопки «Мой экран / Экран друга» — когда демонстрацию ведут оба, видно
// только одну, и раньше это всегда был свой экран, а чужой посмотреть было
// нельзя. Теперь источник выбирается, выбор запоминается до конца звонка.
function renderScreenSources(both) {
  if (!both) {
    els.screenSources.hidden = true;
    els.screenSources.replaceChildren();
    return;
  }

  const remoteName = state.remoteName || 'Друг';
  const items = [
    { key: 'local', label: 'Мой экран' },
    { key: 'remote', label: `Экран: ${remoteName}` },
  ];

  if (els.screenSources.children.length !== items.length) {
    els.screenSources.replaceChildren(
      ...items.map((item) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.source = item.key;
        button.addEventListener('click', () => {
          state.screenPick = item.key;
          updateScreen();
        });
        return button;
      }),
    );
  }

  for (const [index, item] of items.entries()) {
    const button = els.screenSources.children[index];
    button.textContent = item.label;
    button.setAttribute('aria-pressed', String(state.screenPick === item.key));
  }

  els.screenSources.hidden = false;
}

function activeScreenStream() {
  const localStream = state.sharing ? state.screenStream : null;
  const remoteStream = state.remoteSharing ? state.remoteScreenStream : null;
  if (localStream && remoteStream) {
    return state.screenPick === 'local'
      ? { key: 'local', stream: localStream, both: true }
      : { key: 'remote', stream: remoteStream, both: true };
  }
  if (localStream) return { key: 'local', stream: localStream, both: false };
  if (remoteStream) return { key: 'remote', stream: remoteStream, both: false };
  return null;
}

function updateScreen() {
  const active = activeScreenStream();

  if (!active) {
    hideScreen();
    return;
  }

  els.screenStage.hidden = false;
  els.call.dataset.screen = '1';

  const { key, stream, both } = active;
  if (els.screenVideo.srcObject !== stream) {
    els.screenVideo.srcObject = stream;
    els.screenVideo.play().catch(() => {
      if (key === 'remote') toast('Нажмите на демонстрацию, чтобы включить звук', 'warn', 5000);
    });
  }
  // Свой звук слышать не нужно — будет эхо.
  els.screenVideo.muted = key === 'local';

  els.screenLabel.textContent =
    key === 'local' ? 'Вы показываете экран' : `${state.remoteName || 'Друг'} показывает экран`;
  els.screenEmpty.hidden = true;

  renderScreenSources(both);

  const hasAudio = stream.getAudioTracks().some((track) => track.readyState === 'live');
  els.screenAudioNote.hidden = !hasAudio;

  // Свой экран без звука — предлагаем перезапустить и включить передачу звука.
  els.screenAudioBtn.hidden = !(key === 'local' && !hasAudio);
}

function toggleScreenFullscreen() {
  if (els.screenStage.hidden) return;

  if (document.fullscreenElement === els.screenStage) {
    document.exitFullscreen().catch(() => {});
    return;
  }

  if (typeof els.screenStage.requestFullscreen !== 'function') {
    toast('Этот браузер не умеет полноэкранный режим', 'warn', 4000);
    return;
  }

  els.screenStage.requestFullscreen().catch(() => {
    toast('Браузер не дал развернуть — нажмите ещё раз или используйте F11', 'warn', 5000);
  });
}

/* ---------------------------------------------------------------------- mic */

function bindMicTrack(track) {
  track.enabled = !state.muted;
  track.addEventListener('ended', () => {
    if (state.micTrack !== track) return;
    state.micTrack = null;
    state.micStream = null;
    dropMeter(state.localMeter);
    state.localMeter = null;
    renderPeople();
    updateControls();
    sendState();
    toast('Микрофон отключён', 'warn');
  });
}

function setMicStream(stream) {
  state.micStream = stream;
  state.micTrack = stream.getAudioTracks()[0] || null;
  if (state.micTrack) bindMicTrack(state.micTrack);
  dropMeter(state.localMeter);
  state.localMeter = makeMeter(stream);
}

function micConstraints(deviceId) {
  return {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };
}

async function acquireMic(deviceId = state.micId) {
  if (state.micTrack) return true;

  if (!navigator.mediaDevices?.getUserMedia) {
    toast(
      'Браузер не даёт доступ к микрофону. Нужен https:// или localhost (обычный http по локальной сети не подойдёт).',
      'warn',
      8000,
    );
    return false;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(deviceId) });
    setMicStream(stream);
    refreshDevices();
    return true;
  } catch (err) {
    // Выбранное устройство исчезло — тихо откатываемся на системное.
    if (deviceId) {
      state.micId = '';
      localStorage.removeItem('vc.mic');
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints('') });
        setMicStream(stream);
        refreshDevices();
        toast('Выбранный микрофон недоступен — включил системный', 'warn', 5000);
        return true;
      } catch {
        /* ниже покажем исходную ошибку */
      }
    }

    const name = err?.name;
    let message = 'Не удалось включить микрофон.';
    if (name === 'NotAllowedError' || name === 'SecurityError') message = 'Доступ к микрофону запрещён. Разрешите его в адресной строке браузера.';
    else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') message = 'Микрофон не найден. Проверьте, что он подключён.';
    else if (name === 'NotReadableError') message = 'Микрофон занят другим приложением.';
    else if (name === 'OverconstrainedError') message = 'Выбранный микрофон недоступен — выберите другой в настройках звука.';
    toast(message, 'warn', 7000);
    return false;
  }
}

async function switchMic(deviceId) {
  state.micId = deviceId;
  localStorage.setItem('vc.mic', deviceId);

  if (!state.micTrack) {
    await refreshDevices();
    return; // применится при входе в комнату
  }

  const previous = state.micStream;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(deviceId) });
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('нет аудиодорожки');

    if (state.micSender) await state.micSender.replaceTrack(track);

    state.micStream = stream;
    state.micTrack = track;
    bindMicTrack(track);
    dropMeter(state.localMeter);
    state.localMeter = makeMeter(stream);

    if (previous) {
      for (const old of previous.getTracks()) {
        old.onended = null;
        try {
          old.stop();
        } catch {}
      }
    }
    toast('Микрофон переключён', 'info', 2200);
  } catch (err) {
    const reason = err?.name === 'NotAllowedError' ? 'нет доступа к микрофону' : err?.message || String(err);
    toast(`Не удалось переключить микрофон: ${reason}`, 'warn', 6000);
  }

  await refreshDevices();
  renderPeople();
  updateControls();
  sendState();
}

function releaseMic() {
  dropMeter(state.localMeter);
  state.localMeter = null;
  if (state.micStream) {
    for (const track of state.micStream.getTracks()) {
      track.onended = null;
      try {
        track.stop();
      } catch {}
    }
  }
  state.micStream = null;
  state.micTrack = null;
}

async function toggleMic() {
  if (!state.micTrack) {
    const ok = await acquireMic();
    if (!ok || !state.micTrack) return;
    state.muted = false;
    if (state.pc) {
      try {
        if (state.micSender) await state.micSender.replaceTrack(state.micTrack);
        else state.micSender = state.pc.addTrack(state.micTrack, state.micStream);
      } catch (err) {
        console.warn('[mic] addTrack', err);
      }
    }
  } else {
    state.muted = !state.muted;
    state.micTrack.enabled = !state.muted;
  }

  updateControls();
  renderPeople();
  sendState();
}

/* ----------------------------------------------------------------- signaling

   Два режима, выбираются автоматически:

   1) server — свой Node-сервер (start.bat). SSE /api/events + POST /api/signal.
      Нужен для локального запуска и по локальной сети.

   2) relay — постоянная ссылка на любом статическом хостинге (GitHub Pages).
      Сервера нет вообще: сообщения идут через публичный PubNub в канале,
      производном от кода комнаты. Через него проходит только сигналинг
      (SDP/ICE, единицы килобайт), голос и экран по-прежнему идут напрямую
      между браузерами.
   ========================================================================= */

// Сигналинг в режиме постоянной ссылки: публичный PubNub (демо-ключи demo).
// В России PubNub доступен, а ntfy и публичные MQTT-брокеры — нет. Через него
// идут только SDP/ICE и состояние — единицы килобайт; голос и экран по-прежнему
// напрямую между браузерами. Работаем без SDK: публикация — обычным fetch
// (publish), приём — длинным опросом (subscribe).
const PUBNUB_HOSTS = ['https://ps.pndsn.com', 'https://pubsub.pubnub.com'];
const RELAY_VERSION = 'sozvon2';
const RELAY_PREFIX = 'SZV1:';
const RELAY_CHUNK_CHARS = 1800;

const transport = {
  mode: null,
  send: () => Promise.resolve(),
  close() {},
  sayBye() {},
};

function sendSignal(payload) {
  if (!state.room || !state.id) return Promise.resolve();
  return transport.send({
    room: state.room,
    from: state.id,
    to: state.remoteId || undefined,
    ...payload,
  });
}

function sendState() {
  sendSignal({ type: 'state', state: { muted: state.muted || !state.micTrack, sharing: state.sharing } });
}

// Ждём, пока браузер соберёт все ICE-кандидаты, — тогда SDP уходит одним
// сообщением вместе с ними (важно для режима без сервера).
function waitForIceGathering(pc, timeoutMs = 3500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

async function sendLocalDescription(pc) {
  if (state.trickle) {
    await sendSignal({ type: 'description', description: pc.localDescription });
    return;
  }
  await waitForIceGathering(pc);
  if (pc !== state.pc) return;
  await sendSignal({ type: 'description', description: pc.localDescription });
}

function handleServerEvent(event) {
  let data;
  try {
    data = JSON.parse(event.data);
  } catch {
    return;
  }

  switch (event.type) {
    case 'welcome':
      onWelcome(data);
      break;
    case 'joined':
      onPeerJoined(data);
      break;
    case 'left':
      onPeerLeft(data);
      break;
    case 'signal':
      onSignal(data);
      break;
    case 'full':
      onRoomFull(data);
      break;
    default:
      break;
  }
}

async function pickTransport() {
  const forced = new URLSearchParams(location.search).get('relay');
  if (forced === '1') return 'relay';
  if (forced === '0') return 'server';

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch('/api/health', { cache: 'no-store', signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data && data.ok) return 'server';
    }
  } catch {
    /* нет своего сервера — значит, страница на статическом хостинге */
  }
  return 'relay';
}

/* --- режим 1: свой сервер ------------------------------------------------- */

function startServerTransport() {
  transport.mode = 'server';
  state.trickle = true;

  const url = new URL('/api/events', location.origin);
  url.searchParams.set('room', state.room);
  url.searchParams.set('id', state.id);
  url.searchParams.set('name', state.name);

  const es = new EventSource(url);
  state.es = es;

  for (const type of ['welcome', 'joined', 'left', 'signal', 'full']) {
    es.addEventListener(type, handleServerEvent);
  }

  es.addEventListener('open', () => {
    if (!state.remoteId) setStatus('connecting', 'Ждём друга…');
  });

  es.addEventListener('error', () => {
    if (state.leaving) return;
    if (es.readyState === EventSource.CLOSED) {
      setStatus('warn', 'Нет связи с сервером');
      toast('Соединение с сервером потеряно. Проверьте, что сервер запущен.', 'warn', 6000);
    }
  });

  transport.send = (message) => {
    const body = JSON.stringify(message);
    // запросы шлём строго по очереди, чтобы SDP и ICE не обгоняли друг друга
    state.sendQueue = (state.sendQueue || Promise.resolve()).then(() =>
      fetch('/api/signal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }).catch(() => {}),
    );
    return state.sendQueue;
  };

  transport.close = () => {};

  transport.sayBye = () => {
    if (!state.room || !state.id) return;
    try {
      navigator.sendBeacon?.(
        '/api/leave',
        new Blob([JSON.stringify({ room: state.room, id: state.id })], { type: 'application/json' }),
      );
    } catch {}
  };
}

/* --- режим 2: без сервера (постоянная ссылка) ------------------------------ */

async function relayTopicFor(room) {
  const bytes = new TextEncoder().encode(`${RELAY_VERSION}|${room}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const tail = [...new Uint8Array(digest).slice(0, 6)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  // Только латиница, цифры и дефис: это имя канала PubNub.
  return `szv-${tail}`;
}

async function startRelayTransport() {
  transport.mode = 'relay';
  // Кандидатов по одному не шлём: публичный канал ограничивает поток сообщений.
  state.trickle = false;

  // Имя канала — хэш комнаты: посторонний его не угадает.
  const channel = await relayTopicFor(state.room);
  const seen = new Set();
  const peers = new Map();
  let closed = false;
  let setupTimer = 0;
  let hostIndex = 0;
  const base = () => PUBNUB_HOSTS[hostIndex % PUBNUB_HOSTS.length];

  const helloMessage = () => ({
    v: 1,
    room: state.room,
    from: state.id,
    to: '*',
    type: 'hello',
    name: state.name,
  });

  // Один кусок — один запрос publish. Таймаут и повтор обязательны: без них
  // зависший запрос навсегда останавливал бы всю очередь сигналинга.
  const publishChunk = async (envelope) => {
    const url = `${base()}/publish/demo/demo/0/${channel}/0/${encodeURIComponent(JSON.stringify(envelope))}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
        await res.text().catch(() => {});
        if (res.ok) return true;
        if (res.status >= 400 && res.status < 500 && res.status !== 429) return false;
      } catch {
        /* сеть моргнула — повторим */
      } finally {
        clearTimeout(timer);
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
    return false;
  };

  // Сообщения уходят строго по очереди (порядок важен для SDP), а куски
  // одного длинного SDP — параллельно: их сборка на приёме не зависит от
  // порядка, зато задержка не растёт с каждым куском.
  let sendQueue = Promise.resolve();
  const publish = (message) => {
    const mid = Math.random().toString(36).slice(2, 10);
    const body = RELAY_PREFIX + JSON.stringify({ ...message, mid });
    const id = Math.random().toString(36).slice(2, 10);
    const parts = [];
    for (let i = 0; i < body.length; i += RELAY_CHUNK_CHARS) parts.push(body.slice(i, i + RELAY_CHUNK_CHARS));
    const envelopes = parts.map((part, index) => ({ t: 'szv', id, i: index, n: parts.length, p: part }));
    sendQueue = sendQueue.then(async () => {
      if (closed) return;
      await Promise.all(envelopes.map((envelope) => publishChunk(envelope)));
    });
    return sendQueue;
  };

  const liveOthers = () =>
    [...peers.values()].filter((peer) => Date.now() - peer.lastSeen < 20000 && peer.id !== state.id);

  // Отвечаем на hello своим hello. Без этого тот, кто зашёл вторым, мог
  // остаться «невидимым»: он видит друга, а друг его — нет, и звонок не
  // поднимается, пока кто-нибудь не обновит страницу.
  let lastHelloAt = 0;
  let helloReplies = 0;
  const replyHello = () => {
    const now = Date.now();
    if (now - lastHelloAt < 3000) return false;
    lastHelloAt = now;
    publish(helloMessage());
    return true;
  };

  const onRelayMessage = (message) => {
    if (!message || !message.from || message.from === state.id) return;
    if (message.room && message.room !== state.room) return;
    if (message.to && message.to !== '*' && message.to !== state.id) return;

    // Одно и то же сообщение приходит с нескольких серверов — берём первое.
    if (message.mid) {
      const key = `${message.from}:${message.mid}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (seen.size > 800) seen.clear();
    }

    const peer = peers.get(message.from) || { id: message.from, name: '' };
    peer.lastSeen = Date.now();
    if (message.name) peer.name = message.name;
    peers.set(peer.id, peer);

    if (message.type === 'bye') {
      peers.delete(peer.id);
      if (state.remoteId === peer.id) onPeerLeft({ id: peer.id });
      return;
    }

    if (message.type === 'hello') {
      if (!state.pc && !state.remoteId) {
        const others = liveOthers();
        if (others.length > 1) {
          // В комнате уже двое: уходит тот, кто пришёл последним.
          const ids = [state.id, ...others.map((p) => p.id)].sort();
          if (ids[ids.length - 1] === state.id) {
            transport.sayBye();
            onRoomFull();
          }
          return;
        }
        attachPeer({
          id: peer.id,
          name: peer.name || 'Друг',
          role: state.id < peer.id ? 'initiator' : 'responder',
        });
        // Даём знать о себе в ответ, чтобы знакомство было взаимным.
        replyHello();
        return;
      }

      // Собеседник повторяет hello — возможно, наш оффер потерялся.
      if (
        state.role === 'initiator' &&
        state.pc &&
        state.pc.localDescription &&
        !state.remoteDescriptionSet &&
        message.from === state.remoteId
      ) {
        publish({
          v: 1,
          room: state.room,
          from: state.id,
          to: peer.id,
          type: 'description',
          description: state.pc.localDescription,
        });
        return;
      }

      // Мы responder и ждём оффер, которого всё нет. Своим hello просим
      // собеседника повторить оффер — так же, как выше делает initiator.
      if (
        state.role === 'responder' &&
        state.pc &&
        !state.remoteDescriptionSet &&
        message.from === state.remoteId &&
        helloReplies < 4 &&
        replyHello()
      ) {
        helloReplies += 1;
      }
      return;
    }

    if (state.remoteId !== message.from) return;

    if (message.type === 'description') {
      clearTimeout(setupTimer);
      onRemoteDescription(message.description);
    } else if (message.type === 'candidate') onRemoteCandidate(message.candidate);
    else if (message.type === 'candidates') {
      for (const candidate of message.candidates || []) onRemoteCandidate(candidate);
    } else if (message.type === 'state') onRemoteState(message.state);
  };

  // Склейка кусков: {t:'szv', id, i, n, p}.
  const incoming = new Map();
  const takeChunk = (envelope) => {
    if (!envelope || envelope.t !== 'szv' || typeof envelope.p !== 'string') return null;
    const total = Number(envelope.n) || 0;
    if (total === 1) return envelope.p;
    const index = Number(envelope.i);
    if (!Number.isInteger(index) || index < 0 || index >= total || total > 80) return null;
    const now = Date.now();
    for (const [key, entry] of incoming) {
      if (now - entry.at > 60000) incoming.delete(key);
    }
    let entry = incoming.get(envelope.id);
    if (!entry || entry.total !== total) {
      entry = { total, parts: new Array(total).fill(null), got: 0, at: now };
      incoming.set(envelope.id, entry);
    }
    if (entry.parts[index] === null) {
      entry.parts[index] = envelope.p;
      entry.got++;
    }
    entry.at = now;
    if (entry.got < total) return null;
    incoming.delete(envelope.id);
    return entry.parts.join('');
  };

  const onEnvelope = (item) => {
    const body = takeChunk(item && item.d);
    if (!body || !body.startsWith(RELAY_PREFIX)) return;
    try {
      onRelayMessage(JSON.parse(body.slice(RELAY_PREFIX.length)));
    } catch {}
  };

  let online = false;
  let pollAbort = null;

  transport.send = (message) => {
    if (message.type === 'candidate') return Promise.resolve(); // едут внутри SDP
    if (message.type === 'description' && message.description && message.description.type === 'offer') {
      retryOffer();
    }
    return publish({ v: 1, ...message, name: state.name });
  };

  const closeStreams = () => {
    closed = true;
    clearInterval(announceTimer);
    clearTimeout(setupTimer);
    try {
      pollAbort?.abort();
    } catch {}
  };

  transport.close = closeStreams;

  transport.sayBye = () => {
    // Шлём мимо очереди и с keepalive: leave() сразу закрывает канал, а при
    // закрытии вкладки обычный fetch может не успеть уйти.
    const message = { v: 1, room: state.room, from: state.id, to: '*', type: 'bye', mid: Math.random().toString(36).slice(2, 10) };
    const body = RELAY_PREFIX + JSON.stringify(message);
    const envelope = { t: 'szv', id: Math.random().toString(36).slice(2, 10), i: 0, n: 1, p: body };
    const url = `${base()}/publish/demo/demo/0/${channel}/0/${encodeURIComponent(JSON.stringify(envelope))}`;
    try {
      fetch(url, { cache: 'no-store', keepalive: true }).catch(() => {});
    } catch {}
  };

  transport.onPeerGone = () => {
    if (closed) return;
    publish(helloMessage());
  };

  // Знакомство: одно сообщение + пара повторов, если канал не принял его.
  // Постоянно «звать» нельзя — публичный канал ограничивает поток сообщений.
  let announceTries = 0;
  const announceTimer = setInterval(() => {
    if (closed || state.remoteId || ++announceTries > 2) {
      clearInterval(announceTimer);
      return;
    }
    publish(helloMessage());
  }, 5000);

  // Оффер мог не дойти: повторяем его, пока собеседник не ответил.
  let retryTries = 0;
  function retryOffer() {
    clearTimeout(setupTimer);
    retryTries = 0;
    const tick = () => {
      if (closed || state.remoteDescriptionSet || !state.pc || !state.pc.localDescription) return;
      if (retryTries >= 4) return;
      retryTries++;
      publish({
        v: 1,
        room: state.room,
        from: state.id,
        to: state.remoteId || '*',
        type: 'description',
        name: state.name,
        description: state.pc.localDescription,
      });
      setupTimer = setTimeout(tick, 7000);
    };
    setupTimer = setTimeout(tick, 7000);
  }

  // Вернулись на вкладку без собеседника — знакомимся заново: пока вкладка
  // спала, канал мог не доставить hello.
  const rehello = () => {
    if (!closed && !state.remoteId) replyHello();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') rehello();
  });
  window.addEventListener('focus', rehello);

  // Длинный опрос PubNub. Первый запрос без tt сразу возвращает текущий
  // timetoken, дальше с ним ждём новые сообщения. Сервер держит запрос до
  // ~5 минут; мы переспрашиваем каждые 35 секунд, чтобы не висеть на мёртвом
  // соединении.
  let timetoken = '';
  const pollOnce = async () => {
    const controller = new AbortController();
    pollAbort = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 35000);
    try {
      const params = new URLSearchParams({ uuid: state.id, pnsdk: 'PubNub-JS-Web/7.0' });
      if (timetoken) params.set('tt', timetoken);
      const res = await fetch(`${base()}/v2/subscribe/demo/${channel}/0?${params}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data && data.t && data.t.t) timetoken = String(data.t.t);
      if (!online) {
        online = true;
        if (!state.remoteId) setStatus('connecting', 'Ждём друга…');
        // hello, отправленный до подписки, мог не дойти — повторяем.
        publish(helloMessage());
      }
      for (const item of (data && data.m) || []) onEnvelope(item);
      return true;
    } catch (err) {
      clearTimeout(timer);
      if (closed) return false;
      if (!timedOut) {
        // Сеть моргнула — переключаемся на запасной адрес и показываем статус.
        hostIndex++;
        if (online) {
          online = false;
          setTimeout(() => {
            if (!closed && !online) setStatus('connecting', 'Переподключаемся к каналу…');
          }, 1800);
        }
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      return true; // таймаут — просто повторяем с тем же timetoken
    } finally {
      if (pollAbort === controller) pollAbort = null;
    }
  };

  (async () => {
    while (!closed) {
      const ok = await pollOnce();
      if (!ok) break;
    }
  })();

  // closeSignaling закрывает state.es — опрос закрывает transport.close.
  state.es = { close: () => {} };

  // При закрытии вкладки сообщаем собеседнику, что мы ушли.
  window.addEventListener('pagehide', () => transport.sayBye(), { once: true });
}

/* --- запуск и остановка ---------------------------------------------------- */

async function startSignaling() {
  // id живёт в пределах вкладки: две вкладки в одном браузере — два участника.
  state.id = state.id || sessionStorage.getItem('vc.id') || crypto.randomUUID();
  sessionStorage.setItem('vc.id', state.id);

  showCall();
  setStatus('connecting', 'Ждём друга…');

  const mode = await pickTransport();
  if (mode === 'server') startServerTransport();
  else await startRelayTransport();
}

function closeSignaling() {
  transport.close();
  if (state.es) {
    try {
      state.es.close();
    } catch {}
    state.es = null;
  }
}

function attachPeer(peer) {
  if (state.pc) return;

  // peer.role — это наша роль в соединении.
  state.role = peer.role;
  state.polite = peer.role === 'responder';
  state.remoteId = peer.id;
  state.remoteName = peer.name || 'Друг';

  setStatus('connecting', 'Подключаемся…');
  createPeer();
  renderPeople();
  updateControls();
  toast(`${state.remoteName} в комнате`, 'info', 3000);
}

function onWelcome(data) {
  els.roomCode.textContent = state.room;
  els.inviteBtn.hidden = false;

  const peers = Array.isArray(data.peers) ? data.peers : [];

  if (!state.pc && peers.length > 0) {
    attachPeer({
      id: peers[0].id,
      name: peers[0].name || 'Друг',
      role: data.role,
    });
  } else {
    state.role = data.role;
    state.polite = data.role === 'responder';
    setStatus('connecting', 'Ждём друга…');
    renderPeople();
    updateControls();
  }
}

function onPeerJoined(data) {
  attachPeer({ id: data.id, name: data.name || 'Друг', role: 'initiator' });
}

function onPeerLeft(data) {
  if (!state.remoteId || data.id !== state.remoteId) return;

  teardownPeer();
  state.remoteId = null;
  state.remoteName = '';
  state.remoteMuted = false;
  state.remoteSharing = false;
  state.role = null;

  setStatus('connecting', 'Друг вышел');
  updateScreen();
  renderPeople();
  updateControls();
  toast('Друг вышел из комнаты', 'info', 3500);

  // В режиме без сервера снова начинаем «звать» собеседника.
  transport.onPeerGone?.();
}

function onRoomFull() {
  state.leaving = true;
  closeSignaling();
  teardownPeer();
  releaseMic();
  state.room = '';
  state.role = null;
  backToLobby();
  toast('В этой комнате уже двое. Создайте новую комнату или попросите друга выйти.', 'warn', 7000);
}

function onSignal(data) {
  if (data.type === 'description') onRemoteDescription(data.description);
  else if (data.type === 'candidate') onRemoteCandidate(data.candidate);
  else if (data.type === 'state') onRemoteState(data.state);
}

/* ------------------------------------------------------- perfect negotiation */

// Пересогласование запускается не «в лоб»: если соединение в этот момент занято,
// попытка повторяется. Иначе одно неудачное добавление трека (демонстрация)
// осталось бы без повтора — видео просто не пришло бы собеседнику.
function scheduleNegotiate(delay = 600) {
  clearTimeout(state.negotiateTimer);
  state.negotiateTimer = setTimeout(() => {
    state.negotiateTimer = 0;
    negotiate();
  }, delay);
}

async function negotiate() {
  const pc = state.pc;
  if (!pc) return;
  if (state.role === 'responder' && !state.remoteDescriptionSet) return;

  if (pc.signalingState !== 'stable') {
    scheduleNegotiate(900);
    return;
  }

  try {
    state.makingOffer = true;
    await pc.setLocalDescription();
    await sendLocalDescription(pc);
  } catch (err) {
    console.warn('[rtc] не удалось отправить offer', String((err && err.message) || err));
    scheduleNegotiate(1000);
  } finally {
    state.makingOffer = false;
  }
}

function createPeer() {
  if (!state.remoteId) return;

  teardownPeer();

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  state.pc = pc;
  state.makingOffer = false;
  state.ignoreOffer = false;
  state.remoteDescriptionSet = false;
  state.pendingCandidates = [];

  // data-канал — «якорь» соединения: связь поднимется, даже если микрофона нет.
  if (state.role === 'initiator') {
    try {
      state.dataChannel = pc.createDataChannel('state');
    } catch {}
  }
  pc.ondatachannel = (event) => {
    state.dataChannel = event.channel;
  };

  if (state.micTrack) {
    try {
      state.micSender = pc.addTrack(state.micTrack, state.micStream);
    } catch (err) {
      console.warn('[mic] addTrack', err);
    }
  }
  addScreenTracks(pc);

  pc.onnegotiationneeded = () => {
    if (pc !== state.pc) return;
    // Отвечающая сторона не предлагает первой — ждёт оффер, чтобы не было «столкновения».
    if (state.role === 'responder' && !state.remoteDescriptionSet) return;
    negotiate();
  };

  pc.onicecandidate = ({ candidate }) => {
    // В режиме без сервера ICE-кандидаты не шлём по одному: они уезжают
    // внутри SDP, иначе публичный канал быстро упирается в лимит сообщений.
    if (candidate && pc === state.pc && state.trickle) sendSignal({ type: 'candidate', candidate });
  };

  pc.ontrack = ({ track, streams, receiver }) => {
    const stream = streams && streams[0] ? streams[0] : new MediaStream([track]);

    if (track.kind === 'video') {
      // Плеер придерживает кадры в буфере для сглаживания — на демонстрации
      // это лишняя задержка. 100 мс — минимум, при котором рывки на неровной
      // сети ещё не появляются.
      try {
        if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 100;
        receiver.playoutDelayHint = 0.1;
      } catch {}

      state.remoteScreenStream = stream;
      state.remoteSharing = true;
      clearTimeout(state.screenWaitTimer);
      track.addEventListener('ended', () => {
        if (state.remoteScreenStream === stream) {
          state.remoteScreenStream = null;
          state.remoteSharing = false;
          updateScreen();
          renderPeople();
        }
      });
      updateScreen();
      renderPeople();
      return;
    }

    if (track.kind !== 'audio') return;

    // Поток с видео — это демонстрация экрана (там же лежит её звук).
    const belongsToScreen =
      stream.getVideoTracks().length > 0 ||
      (state.remoteScreenStream && stream.id === state.remoteScreenStream.id);

    if (belongsToScreen) {
      if (state.remoteScreenStream && !state.remoteScreenStream.getTracks().includes(track)) {
        state.remoteScreenStream.addTrack(track);
        updateScreen();
      } else if (!state.remoteScreenStream) {
        state.remoteScreenStream = stream;
        updateScreen();
      }
      return;
    }

    // Всё, что не относится к демонстрации, — голос собеседника. Если дорожка
    // пришла новая (после смены микрофона, выключения/включения микрофона или
    // пересогласования), перевешиваем её: иначе элемент остаётся на старом,
    // уже остановленном треке и голос молча пропадает.
    const mic = state.remoteMicStream;
    const current = mic ? mic.getAudioTracks()[0] : null;
    if (!mic || stream.id !== mic.id || (current && current !== track)) {
      attachRemoteAudio(stream);
      track.addEventListener('unmute', () => {
        if (state.remoteMicStream === stream) playRemoteAudio();
      });
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc !== state.pc) return;
    const cs = pc.connectionState;
    if (cs === 'connected') {
      setStatus('ok', 'На связи');
      sendState();
    } else if (cs === 'connecting') {
      setStatus('connecting', 'Подключаемся…');
    } else if (cs === 'disconnected') {
      setStatus('connecting', 'Связь нестабильна…');
    } else if (cs === 'failed') {
      setStatus('warn', 'Связь потеряна');
      if (state.role === 'initiator') {
        try {
          pc.restartIce();
        } catch {}
      }
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (pc !== state.pc) return;
    if (pc.iceConnectionState === 'failed' && state.role === 'initiator') {
      try {
        pc.restartIce();
      } catch {}
    }
  };

  renderPeople();
}

function teardownPeer() {
  const pc = state.pc;
  state.pc = null;
  state.dataChannel = null;

  if (pc) {
    pc.onnegotiationneeded = null;
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    pc.ondatachannel = null;
    try {
      pc.close();
    } catch {}
  }

  state.screenSenders = [];
  state.remoteMicStream = null;
  state.remoteAudioStreams = [];
  state.remoteScreenStream = null;
  state.remoteDescriptionSet = false;
  state.pendingCandidates = [];
  state.makingOffer = false;
  state.ignoreOffer = false;
  state.micSender = null;
  clearTimeout(state.negotiateTimer);
  clearTimeout(state.screenWaitTimer);
  clearInterval(state.shareWatch);
  state.negotiateTimer = 0;
  state.shareWatch = 0;

  dropMeter(state.remoteMeter);
  state.remoteMeter = null;
  releaseRemoteAudio();

  els.remoteAudio.srcObject = null;
  updateScreen();
}

async function onRemoteDescription(description) {
  const pc = state.pc;
  if (!pc || !description) return;

  try {
    if (description.type === 'offer') {
      const collision = state.makingOffer || pc.signalingState !== 'stable';
      state.ignoreOffer = !state.polite && collision;
      if (state.ignoreOffer) return;

      await pc.setRemoteDescription(description);
      state.remoteDescriptionSet = true;
      await flushCandidates();
      await pc.setLocalDescription();
      await sendLocalDescription(pc);
    } else if (description.type === 'answer') {
      if (pc.signalingState !== 'have-local-offer') return;
      await pc.setRemoteDescription(description);
      state.remoteDescriptionSet = true;
      await flushCandidates();
    }
  } catch (err) {
    console.warn('[rtc] ошибка при обработке SDP', String(err && err.message || err));
  }
}

async function onRemoteCandidate(candidate) {
  const pc = state.pc;
  if (!pc || !candidate) return;

  if (!state.remoteDescriptionSet) {
    state.pendingCandidates.push(candidate);
    return;
  }

  try {
    await pc.addIceCandidate(candidate);
  } catch (err) {
    if (!state.ignoreOffer) console.debug('[rtc] ICE-кандидат отклонён', err);
  }
}

async function flushCandidates() {
  const pc = state.pc;
  if (!pc) return;
  const pending = state.pendingCandidates;
  state.pendingCandidates = [];
  for (const candidate of pending) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (err) {
      console.debug('[rtc] ICE-кандидат отклонён', err);
    }
  }
}

function onRemoteState(remote) {
  if (!remote) return;

  state.remoteMuted = !!remote.muted;
  state.remoteSharing = !!remote.sharing;

  // Собеседник остановил демонстрацию — сразу убираем последний кадр.
  if (!state.remoteSharing) {
    const stale = state.remoteScreenStream;
    state.remoteScreenStream = null;
    if (stale && els.screenVideo.srcObject === stale) els.screenVideo.srcObject = null;
  }

  if (state.remoteSharing && !state.remoteScreenStream) startScreenWatch();
  else {
    clearTimeout(state.screenWaitTimer);
    state.screenWaitTimer = 0;
  }

  renderPeople();
  updateScreen();
}

// Собеседник говорит «показываю экран», а видео не приехало — пробуем оживить.
function startScreenWatch() {
  if (state.screenWaitTimer) return;

  state.screenWaitTimer = setTimeout(() => {
    state.screenWaitTimer = 0;
    if (!state.remoteSharing || state.remoteScreenStream || !state.pc) return;

    toast('Демонстрация не дошла — обновляю соединение', 'warn', 5000);
    if (state.role === 'initiator') {
      try {
        state.pc.restartIce();
      } catch {}
      scheduleNegotiate(0);
    } else {
      sendState();
    }
  }, 7000);
}

/* --------------------------------------------------------------- enter/leave */

function showCall() {
  els.lobby.hidden = true;
  els.call.hidden = false;
  els.controls.hidden = false;
  els.inviteBtn.hidden = false;
  els.roomCode.textContent = state.room;
  document.title = `Созвон · ${state.room}`;
  renderPeople();
  updateControls();
  startMeters();
}

function backToLobby() {
  els.lobby.hidden = false;
  els.call.hidden = true;
  els.controls.hidden = true;
  els.inviteBtn.hidden = true;
  els.joinBtn.disabled = false;
  els.joinBtn.textContent = 'Войти в комнату';
  document.title = 'Созвон';
  setStatus('idle', 'Не подключено');
  els.people.replaceChildren();
  stopMeters();
  hideScreen();
}

async function join() {
  if (state.room) return;

  const name = (els.nameInput.value || '').trim().slice(0, 24) || 'Гость';
  const room = normalizeRoom(els.roomInput.value);

  if (room.length < 4) {
    toast('Код комнаты — минимум 4 символа', 'warn');
    els.roomInput.focus();
    return;
  }

  state.name = name;
  state.room = room;
  state.leaving = false;
  state.muted = false;

  els.nameInput.value = name;
  els.roomInput.value = room;
  localStorage.setItem('vc.name', name);

  els.joinBtn.disabled = true;
  els.joinBtn.textContent = 'Подключаемся…';

  if (!state.micTrack) await acquireMic();

  await startSignaling();
}

function leave() {
  if (!state.room) return;

  state.leaving = true;

  // Сообщаем собеседнику, что вышли (свой сервер или публичный канал).
  transport.sayBye();

  closeSignaling();
  stopShare();
  teardownPeer();
  releaseMic();

  state.room = '';
  state.id = null;
  state.role = null;
  state.remoteId = null;
  state.remoteName = '';
  state.remoteMuted = false;
  state.remoteSharing = false;
  state.name = '';

  backToLobby();
}

function copyInvite() {
  const link = state.room ? `${location.origin}${location.pathname}?room=${state.room}` : '';
  if (!link) return;

  const done = () => toast('Ссылка скопирована — отправьте её другу', 'info', 3200);
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(link).then(done).catch(() => fallbackCopy(link, done));
  } else {
    fallbackCopy(link, done);
  }
}

function fallbackCopy(text, done) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  try {
    document.execCommand('copy');
    done();
  } catch {
    window.prompt('Скопируйте ссылку:', text);
  } finally {
    area.remove();
  }
}

/* --------------------------------------------------------------------- init */

function init() {
  loadAudioPrefs();

  const savedName = localStorage.getItem('vc.name') || '';
  if (savedName) els.nameInput.value = savedName;

  const invitedRoom = normalizeRoom(new URLSearchParams(location.search).get('room') || '');
  els.roomInput.value = invitedRoom || randomCode();
  if (invitedRoom) {
    els.lobbyHint.textContent = `Вас пригласили в комнату ${invitedRoom}. Нажмите «Войти» — и вы в голосовом канале.`;
  }

  els.joinBtn.addEventListener('click', join);
  els.randomRoom.addEventListener('click', () => {
    els.roomInput.value = randomCode();
    els.lobbyHint.textContent = 'Код готов. Отправьте другу ссылку после входа в комнату.';
  });

  for (const input of [els.nameInput, els.roomInput]) {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        join();
      }
    });
  }

  els.roomInput.addEventListener('input', () => {
    els.roomInput.value = normalizeRoom(els.roomInput.value);
  });

  els.micBtn.addEventListener('click', toggleMic);
  els.shareBtn.addEventListener('click', () => (state.sharing ? stopShare() : startShare()));
  els.leaveBtn.addEventListener('click', leave);
  els.inviteBtn.addEventListener('click', copyInvite);
  els.screenAudioBtn.addEventListener('click', restartShareWithAudio);
  els.screenFsBtn.addEventListener('click', toggleScreenFullscreen);
  els.screenStage.addEventListener('dblclick', toggleScreenFullscreen);

  /* --- микрофон и динамики --- */
  els.audioBtn.addEventListener('click', openAudioSheet);
  els.audioClose.addEventListener('click', closeAudioSheet);
  els.audioSheet.addEventListener('click', (event) => {
    if (event.target === els.audioSheet) closeAudioSheet();
  });

  els.micSelect.addEventListener('change', () => switchMic(els.micSelect.value));
  els.outSelect.addEventListener('change', () => switchOutputDevice(els.outSelect.value));
  els.testOutputBtn.addEventListener('click', () => testOutput());
  els.repairAudioBtn.addEventListener('click', () => repairAudio());

  navigator.mediaDevices?.addEventListener?.('devicechange', () => refreshDevices());

  /* --- громкость собеседника по правому клику --- */
  els.people.addEventListener('contextmenu', (event) => {
    const tile = event.target.closest('.tile');
    if (!tile || tile.classList.contains('self') || tile.classList.contains('ghost')) return;
    if (!state.remoteId) return;
    event.preventDefault();
    openVolumePopover(event.clientX, event.clientY);
  });

  els.volRange.addEventListener('input', () => setRemoteVolume(Number(els.volRange.value) / 100));
  els.volReset.addEventListener('click', () => setRemoteVolume(1));

  document.addEventListener('pointerdown', (event) => {
    if (!els.volPopover.hidden && !els.volPopover.contains(event.target)) closeVolumePopover();
  });

  // Клик по демонстрации — на случай, если браузер заблокировал автозапуск со звуком.
  els.screenStage.addEventListener('click', () => {
    if (els.screenVideo.srcObject && els.screenVideo.paused) els.screenVideo.play().catch(() => {});
  });

  // Любой жест «разблокирует» звук: браузеры держат воспроизведение и
  // AudioContext до первого клика/нажатия на странице.
  const unlockAudio = () => {
    if (state.audioCtx && state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().then(() => applyRemoteVolume()).catch(() => {});
    }
    if (state.remoteMicStream && els.remoteAudio.paused) els.remoteAudio.play().catch(() => {});
  };
  document.addEventListener('pointerdown', unlockAudio, { passive: true });
  document.addEventListener('keydown', unlockAudio, { passive: true });

  document.addEventListener('keydown', (event) => {
    if (!event.key) return;
    if (event.key === 'Escape') {
      closeVolumePopover();
      closeAudioSheet();
      return;
    }

    const typing =
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement ||
      event.target instanceof HTMLSelectElement;
    if (typing || event.ctrlKey || event.metaKey || event.altKey) return;

    const key = event.key.toLowerCase();
    if (!state.room) return;

    if (key === 'm') {
      event.preventDefault();
      toggleMic();
      return;
    }

    // F — развернуть/свернуть демонстрацию, как в плеерах.
    if (key === 'f' && !els.screenStage.hidden) {
      event.preventDefault();
      toggleScreenFullscreen();
    }
  });

  applyRemoteVolume();
  refreshDevices();

  if (new URLSearchParams(location.search).has('debug')) startDiagnostics();

  window.addEventListener('beforeunload', () => {
    if (!state.room || !state.id) return;
    transport.sayBye();
  });
}

/* ----------------------------------------------------------------- diagnostics */

function openAudioSheet() {
  els.audioSheet.hidden = false;
  refreshDevices();
}

function closeAudioSheet() {
  els.audioSheet.hidden = true;
}

function startDiagnostics() {
  els.diag.hidden = false;
  let prev = { at: Date.now(), audioIn: 0, videoIn: 0, audioOut: 0, videoOut: 0 };
  const tick = async () => {
    const pc = state.pc;
    let videoIn = 0;
    let videoOut = 0;
    let audioIn = 0;
    let audioOut = 0;
    let frame = '';
    let pair = '';
    if (pc) {
      try {
        const stats = await pc.getStats();
        let inboundVideo = null;
        let outboundVideo = null;
        let activePair = null;
        const candidates = new Map();

        stats.forEach((row) => {
          if (row.type === 'inbound-rtp' && row.kind === 'video') {
            videoIn += row.bytesReceived || 0;
            inboundVideo = row;
          }
          if (row.type === 'outbound-rtp' && row.kind === 'video') {
            videoOut += row.bytesSent || 0;
            outboundVideo = row;
          }
          if (row.type === 'inbound-rtp' && row.kind === 'audio') audioIn += row.bytesReceived || 0;
          if (row.type === 'outbound-rtp' && row.kind === 'audio') audioOut += row.bytesSent || 0;
          if (row.type === 'local-candidate' || row.type === 'remote-candidate') candidates.set(row.id, row);
          if (row.type === 'candidate-pair' && row.state === 'succeeded' && (row.nominated || !activePair)) {
            activePair = row;
          }
        });

        const shown = inboundVideo || outboundVideo;
        if (shown) {
          const width = shown.frameWidth || 0;
          const height = shown.frameHeight || 0;
          const fps = Math.round(shown.framesPerSecond || 0);
          const kbps = Math.round(((inboundVideo ? videoIn : videoOut) - (inboundVideo ? prev.videoIn : prev.videoOut)) * 8 / 1000);
          frame = `${width}×${height} @ ${fps} кадр/с · ${Math.max(0, kbps)} кбит/с`;
        }

        if (activePair) {
          const local = candidates.get(activePair.localCandidateId);
          const remote = candidates.get(activePair.remoteCandidateId);
          const types = [local?.candidateType, remote?.candidateType].filter(Boolean);
          const relayed = types.includes('relay');
          pair = relayed ? 'через TURN (медленнее)' : `напрямую (${types.join('/') || '?'})`;
        }
      } catch {}
    }

    const dt = Math.max(1, Date.now() - prev.at) / 1000;
    const audioKbps = Math.round(((audioIn - prev.audioIn) * 8) / 1000 / dt);
    const videoKbps = Math.round(((videoOut - prev.videoOut) * 8) / 1000 / dt);
    prev = { at: Date.now(), audioIn, videoIn, audioOut, videoOut };

    const rect = els.screenVideo.getBoundingClientRect();
    const sinkId = els.remoteAudio.sinkId || '';
    const remoteTrack = state.remoteMicStream?.getAudioTracks()[0] || null;
    const sinkLabel =
      (sinkId && state.devices.find((device) => device.deviceId === sinkId)?.label) || sinkId || 'по умолчанию';
    els.diag.textContent = [
      `режим ${transport.mode || '—'} · роль ${state.role || '—'}`,
      `pc ${pc ? pc.connectionState : '—'} · signaling ${pc ? pc.signalingState : '—'} · канал ${pair || '—'}`,
      `экран свой=${state.sharing ? 'да' : 'нет'} чужой=${state.remoteSharing ? 'да' : 'нет'} поток=${state.remoteScreenStream ? 'есть' : 'нет'}`,
      `видео in=${Math.round(videoIn / 1024)}КБ out=${Math.round(videoOut / 1024)}КБ · ${frame || '—'} · отдаём ${Math.max(0, videoKbps)} кбит/с`,
      `качество на экране ${Math.round(rect.width)}×${Math.round(rect.height)}`,
      `голос in=${Math.round(audioIn / 1024)}КБ out=${Math.round(audioOut / 1024)}КБ · ${Math.max(0, audioKbps)} кбит/с · уровень свой ${Math.round(readLevel(state.localMeter) * 100)} / чужой ${Math.round(readLevel(state.remoteMeter) * 100)}`,
      `ctx ${state.audioCtx ? state.audioCtx.state : '—'} · режим ${state.audioMode}${state.audioMode === 'boost' ? (state.remoteDest ? ' (элемент)' : ' (контекст)') : ''} · sender ${state.micSender ? 'да' : 'нет'}`,
      `дорожка ${remoteTrack ? `${remoteTrack.readyState}/${remoteTrack.muted ? 'mute' : 'live'}/${remoteTrack.enabled ? 'on' : 'off'}` : '—'} · звук в элементе ${els.remoteAudio.srcObject ? (els.remoteAudio.srcObject === state.remoteMicStream ? 'микрофон' : 'обработанный') : 'нет'}`,
      `динамик ${els.remoteAudio.paused ? 'пауза' : 'играет'} ${els.remoteAudio.volume.toFixed(2)} · muted ${els.remoteAudio.muted} · sink ${sinkLabel}`,
      `микрофон ${state.micTrack ? (state.muted ? 'muted' : 'on') : 'нет'} · громкость ${Math.round(state.remoteVolume * 100)}%`,
    ].join('\n');
    setTimeout(tick, 1000);
  };
  tick();
}

init();
