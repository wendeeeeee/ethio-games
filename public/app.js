// public/app.js

// Initialize or restore player ID
let userId = localStorage.getItem('conquer_user_id');
if (!userId) {
  userId = 'user_' + Math.floor(1000 + Math.random() * 9000);
  localStorage.setItem('conquer_user_id', userId);
}

function isGenericName(name) {
  if (!name) return true;
  const l = name.trim().toLowerCase();
  return l === 'player' || l.startsWith('player ') || l === 'player1' || l === 'player 1' ||
    l === 'ተጫዋች' || l.startsWith('ተጫዋች') || l.startsWith('user_');
}

let storedName = localStorage.getItem('conquer_user_name') || '';
let userPhone = localStorage.getItem('conquer_user_phone') || '';
let authToken = localStorage.getItem('conquer_auth_token') || '';
let isUserRegistered = localStorage.getItem('conquer_user_registered') === 'true' && Boolean(userPhone);
let playerName = storedName || (isUserRegistered ? 'ተጫዋች' : '');
let currentUserBalance = isUserRegistered ? (Number(localStorage.getItem('conquer_user_balance')) || 0) : 0;
let socket = io({ auth: { token: authToken } });

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function setClientAuthToken(tok) {
  authToken = tok || '';
  if (authToken) localStorage.setItem('conquer_auth_token', authToken);
  else localStorage.removeItem('conquer_auth_token');
  if (socket) socket.auth = { token: authToken };
}

async function authFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (authToken && !headers['Authorization']) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && isUserRegistered) {
    setClientAuthToken('');
  }
  return res;
}
let currentRoomId = null;
let currentGameState = null;
let selectedCardId = null;
let selectedCardsSet = new Set();
let playerOrderedCardIds = [];
let draggedCardId = null;
let dragJustEndedTime = 0;

// -------------------------------------------------------------
// TELEGRAM WEB APP (TMA) INTEGRATION (Zero breaking changes to Auth/System)
// -------------------------------------------------------------
const tgApp = (typeof window !== 'undefined' && window.Telegram && window.Telegram.WebApp) ? window.Telegram.WebApp : null;
if (tgApp) {
  try {
    tgApp.ready();
    tgApp.expand();
    if (typeof tgApp.enableClosingConfirmation === 'function') {
      tgApp.enableClosingConfirmation();
    }
  } catch (e) { }
}

function triggerTgHaptic(type = 'light') {
  if (tgApp && tgApp.HapticFeedback) {
    try {
      if (type === 'light') tgApp.HapticFeedback.impactOccurred('light');
      else if (type === 'medium') tgApp.HapticFeedback.impactOccurred('medium');
      else if (type === 'heavy') tgApp.HapticFeedback.impactOccurred('heavy');
      else if (type === 'success') tgApp.HapticFeedback.notificationOccurred('success');
    } catch (e) { }
  }
}

// -------------------------------------------------------------
// AUDIO ENGINE (Web Audio API - Realistic Card & Casino Sound Design)
// -------------------------------------------------------------
let soundEnabled = localStorage.getItem('conquer_sound_enabled') !== 'false';
let audioCtx = null;

function getAudioContext() {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume();
  }
  return audioCtx;
}

function updateSoundButtons() {
  const btns = [document.getElementById('soundToggleBtn')];
  btns.forEach(btn => {
    if (btn) {
      btn.textContent = soundEnabled ? '🔊' : '🔇';
      btn.setAttribute('title', soundEnabled ? 'Mute Sound (ድምፅ አጥፋ)' : 'Unmute Sound (ድምፅ አብራ)');
      btn.classList.toggle('muted', !soundEnabled);
    }
  });
}

function toggleSound() {
  soundEnabled = !soundEnabled;
  localStorage.setItem('conquer_sound_enabled', soundEnabled);
  updateSoundButtons();
  if (soundEnabled) {
    playCardSound();
  }
}

// 1. Realistic Tactile Card Snap / Placement on Felt Table
function playCardSound() {
  triggerTgHaptic('light');
  if (!soundEnabled) return;
  try {
    const ctx = getAudioContext();
    const now = ctx.currentTime;

    // Filtered noise burst for paper friction and snap
    const bufferSize = Math.floor(ctx.sampleRate * 0.045);
    const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (bufferSize * 0.25));
    }
    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1400, now);
    filter.Q.setValueAtTime(1.8, now);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(0.12, now);
    noiseGain.gain.exponentialRampToValueAtTime(0.001, now + 0.045);

    noise.connect(filter);
    filter.connect(noiseGain);
    noiseGain.connect(ctx.destination);
    noise.start(now);

    // Subtle table-thud body tone
    const osc = ctx.createOscillator();
    const oscGain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.exponentialRampToValueAtTime(50, now + 0.035);
    oscGain.gain.setValueAtTime(0.08, now);
    oscGain.gain.exponentialRampToValueAtTime(0.001, now + 0.035);

    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.035);
  } catch (e) { }
}

// 2. Card Draw / Slide Sound (Soft card sliding from deck)
function playDrawSound() {
  if (!soundEnabled) return;
  try {
    const ctx = getAudioContext();
    const now = ctx.currentTime;
    const dur = 0.07;
    const bufferSize = Math.floor(ctx.sampleRate * dur);
    const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.sin((i / bufferSize) * Math.PI);
    }
    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1600, now);
    filter.frequency.linearRampToValueAtTime(800, now + dur);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.1, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    noise.start(now);
  } catch (e) { }
}

// 3. Gentle Wooden Bell / Marimba Tap for Poke & Turn alert
function playPokeSound() {
  triggerTgHaptic('medium');
  if (!soundEnabled) return;
  try {
    const ctx = getAudioContext();
    const now = ctx.currentTime;

    // Double chime tap (warm 587Hz D5 and 880Hz A5)
    [
      { f: 587.33, t: 0, dur: 0.12, vol: 0.15 },
      { f: 880.00, t: 0.09, dur: 0.18, vol: 0.18 }
    ].forEach(note => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.f, now + note.t);
      gain.gain.setValueAtTime(note.vol, now + note.t);
      gain.gain.exponentialRampToValueAtTime(0.001, now + note.t + note.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + note.t);
      osc.stop(now + note.t + note.dur);
    });
  } catch (e) { }
}

// 4. Celebratory Triumphant Winner Chime (Warm C-Major chord cascade)
function playWinSound() {
  triggerTgHaptic('success');
  if (!soundEnabled) return;
  try {
    const ctx = getAudioContext();
    const now = ctx.currentTime;
    const notes = [
      { f: 523.25, t: 0, dur: 0.3, vol: 0.15 },     // C5
      { f: 659.25, t: 0.12, dur: 0.35, vol: 0.15 },  // E5
      { f: 783.99, t: 0.24, dur: 0.4, vol: 0.18 },   // G5
      { f: 1046.50, t: 0.36, dur: 0.6, vol: 0.22 }  // C6
    ];
    notes.forEach(note => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(note.f, now + note.t);
      gain.gain.setValueAtTime(note.vol, now + note.t);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + note.t + note.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + note.t);
      osc.stop(now + note.t + note.dur);
    });
  } catch (e) { }
}

const soundToggleBtn = document.getElementById('soundToggleBtn');
if (soundToggleBtn) soundToggleBtn.addEventListener('click', toggleSound);
updateSoundButtons();

// UI Elements
const lobbyView = document.getElementById('lobbyView');
const gameView = document.getElementById('gameView');
const playerNameInput = document.getElementById('playerNameInput');
const stakeSelect = document.getElementById('stakeSelect');
const createRoomBtn = document.getElementById('createRoomBtn');
const playBotBtn = document.getElementById('playBotBtn');
const roomsListContainer = document.getElementById('roomsListContainer');
const walletUserDisplay = document.getElementById('walletUserDisplay');
const walletBalanceDisplay = document.getElementById('walletBalanceDisplay');
const depositBtn = document.getElementById('depositBtn');

const tableIdDisplay = document.getElementById('tableIdDisplay');
const potDisplay = document.getElementById('potDisplay');
const pokeBtn = document.getElementById('pokeBtn');
const pokeTimerBanner = document.getElementById('pokeTimerBanner');
const pokeSecondsDisplay = document.getElementById('pokeSecondsDisplay');
const opponentNameDisplay = document.getElementById('opponentNameDisplay');
const opponentCardCount = document.getElementById('opponentCardCount');
const opponentCardsContainer = document.getElementById('opponentCardsContainer');

const stockDeckSlot = document.getElementById('stockDeckSlot');
const deckCount = document.getElementById('deckCount');
const drawDeckBtn = document.getElementById('drawDeckBtn');
const groundDiscardSlot = document.getElementById('groundDiscardSlot');
const groundCardContainer = document.getElementById('groundCardContainer');
const takeGroundBtn = document.getElementById('takeGroundBtn');
const baseJokerCardContainer = document.getElementById('baseJokerCardContainer');
const deckJokerCallBadge = document.getElementById('deckJokerCallBadge');
const gebiSlot = document.getElementById('gebiSlot');

const turnIndicator = document.getElementById('turnIndicator');
const pointsDisplay = document.getElementById('pointsDisplay');
const groundEligibilityBadge = document.getElementById('groundEligibilityBadge');
const playerCardsContainer = document.getElementById('playerCardsContainer');
const playerAreaEl = document.querySelector('.player-area');
if (playerAreaEl) {
  playerAreaEl.addEventListener('click', (e) => {
    if (e.target.closest('.card') || e.target.closest('button') || e.target.closest('.ground-meld-bar')) return;
    if (selectedCardsSet.size > 0 && currentGameState && currentGameState.myHand) {
      selectedCardsSet.clear();
      selectedCardId = null;
      playerAreaEl.querySelectorAll('.card.selected').forEach(el => el.classList.remove('selected'));
      updateTakeGroundButton();
      updateGroundMeldBar();
    }
  });
}
const discardBtn = document.getElementById('discardBtn');
const conquerBtn = document.getElementById('conquerBtn');
const smartSortBtn = document.getElementById('smartSortBtn');
const moveLeftBtn = document.getElementById('moveLeftBtn');
const moveRightBtn = document.getElementById('moveRightBtn');
const groupMeldsBtn = document.getElementById('groupMeldsBtn');
const meldGroupsContainer = document.getElementById('meldGroupsContainer');
const leaveGameBtn = document.getElementById('leaveGameBtn');

let isGroupViewActive = false;
let hasPlayedDealingAnim = false;
let isDealingInProgress = false;
let _dealingTimers = [];
let _dealingSeqId = 0;
let previousHandLength = 0;
let previousOpponentCardCount = 0;
let previousGroundCardId = null;

function clearDealingSequenceTimers() {
  _dealingSeqId += 1;
  if (_dealingTimers.length > 0) {
    _dealingTimers.forEach(t => clearTimeout(t));
    _dealingTimers = [];
  }
  isDealingInProgress = false;
}
const gameLogsContainer = document.getElementById('gameLogsContainer');

const cutJokerModal = document.getElementById('cutJokerModal');
const cutHighBtn = document.getElementById('cutHighBtn');
const cutLowBtn = document.getElementById('cutLowBtn');
const cutSameBtn = document.getElementById('cutSameBtn');
const cutGonBtn = document.getElementById('cutGonBtn');
const waitingJokerModal = document.getElementById('waitingJokerModal');
const revealedBaseCard = document.getElementById('revealedBaseCard');
const jokerPreviewInfo = document.getElementById('jokerPreviewInfo');
const jokerInfoBar = document.getElementById('jokerInfoBar');
const jokerInfoText = document.getElementById('jokerInfoText');
const tableMeldsArea = document.getElementById('tableMeldsArea');
const myMeldsContainer = document.getElementById('myMeldsContainer');
const opponentMeldsContainer = document.getElementById('opponentMeldsContainer');
const myMeldsLabel = document.getElementById('myMeldsLabel');
const opponentMeldsLabel = document.getElementById('opponentMeldsLabel');
const gameResultModal = document.getElementById('gameResultModal');
const resultModalTitle = document.getElementById('resultModalTitle');
const resultModalDesc = document.getElementById('resultModalDesc');
const returnToLobbyBtn = document.getElementById('returnToLobbyBtn');

// Ground 41 Meld Bar & Wered Elements
const groundMeldBar = document.getElementById('groundMeldBar');
const groundMeldTitle = document.getElementById('groundMeldTitle');
const groundTargetCardBadge = document.getElementById('groundTargetCardBadge');
const groundMeldPointsVal = document.getElementById('groundMeldPointsVal');
const groundMeldHintText = document.getElementById('groundMeldHintText');
const confirmGroundMeldBtn = document.getElementById('confirmGroundMeldBtn');
const forfeitGroundBtn = document.getElementById('forfeitGroundBtn');
const cancelGroundMeldBtn = document.getElementById('cancelGroundMeldBtn');
const weredBtn = document.getElementById('weredBtn');
const jokerTekaBtn = document.getElementById('jokerTekaBtn');
const gebiBtn = document.getElementById('gebiBtn');
let currentMeldBarMode = 'ground'; // 'ground' or 'wered'

// Leave Game & 1-Minute Return Window Elements
const activeGameReturnBanner = document.getElementById('activeGameReturnBanner');
const returnBannerTableId = document.getElementById('returnBannerTableId');
const returnBannerCountdown = document.getElementById('returnBannerCountdown');
const returnToGameBtn = document.getElementById('returnToGameBtn');
const turnTimerBadge = document.getElementById('turnTimerBadge');
const turnSecondsVal = document.getElementById('turnSecondsVal');
let activeGameReturnRoomId = null;
let returnBannerTimer = null;
let isTemporarilyOut = false;

function showActiveGameReturnBanner(roomId, deadline, gameType) {
  activeGameReturnRoomId = roomId;
  if (!activeGameReturnBanner) return;
  const returnBannerGameName = document.getElementById('returnBannerGameName');
  const isDama = gameType === 'DAMA' || (currentGameState && currentGameState.gameType === 'DAMA') || String(roomId || '').startsWith('dama_');
  const isSeka = !isDama && (gameType === 'SEKA' || (currentGameState && currentGameState.gameType === 'SEKA') || String(roomId || '').startsWith('seka_'));
  if (returnBannerGameName) {
    returnBannerGameName.textContent = isDama ? 'በዳማ ጨዋታ ላይ ነዎት' : (isSeka ? 'በሴካ ጨዋታ ላይ ነዎት' : 'በኮንከር ጨዋታ ላይ ነዎት');
  }
  activeGameReturnBanner.style.display = 'block';

  if (returnBannerTimer) clearInterval(returnBannerTimer);
  const targetEnd = deadline || (Date.now() + 60 * 1000);

  function update() {
    const left = Math.min(60, Math.max(0, Math.round((targetEnd - Date.now()) / 1000)));
    if (returnBannerCountdown) returnBannerCountdown.textContent = left + 's';
    if (left <= 0) {
      clearInterval(returnBannerTimer);
      returnBannerTimer = null;
    }
  }
  update();
  returnBannerTimer = setInterval(update, 1000);
}

function hideActiveGameReturnBanner() {
  if (returnBannerTimer) {
    clearInterval(returnBannerTimer);
    returnBannerTimer = null;
  }
  activeGameReturnRoomId = null;
  isTemporarilyOut = false;
  if (activeGameReturnBanner) activeGameReturnBanner.style.display = 'none';
}

if (leaveGameBtn) {
  leaveGameBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!currentRoomId || !currentGameState || currentGameState.status !== 'PLAYING') {
      switchToLobbyView();
      return;
    }

    const isFreeBotRoom = !!currentGameState.isFreeBot || String(currentRoomId || '').includes('bot');
    if (isFreeBotRoom) {
      socket.emit('end_free_bot_game', { roomId: currentRoomId, userId });
      hideActiveGameReturnBanner();
      localStorage.removeItem('conquer_active_room_id');
      currentRoomId = null;
      currentGameState = null;
      switchToLobbyView();
      playCardSound();
      return;
    }

    isTemporarilyOut = true;
    activeGameReturnRoomId = currentRoomId;
    socket.emit('leave_seka_table_temp', { roomId: currentRoomId, userId });
    showActiveGameReturnBanner(currentRoomId, Date.now() + 60 * 1000, currentGameState.gameType);
    switchToLobbyView();
    playCardSound();
    showSortToast('🚪 ከጠረጴዛው ወጥተዋል! በ 60s ውስጥ ካልተመለሱ በነባሪ ይሸነፋሉ');
  });
}

if (returnToGameBtn) {
  returnToGameBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (activeGameReturnRoomId) {
      isTemporarilyOut = false;
      socket.emit('return_to_seka_table', { roomId: activeGameReturnRoomId, userId });
      hideActiveGameReturnBanner();
      switchToGameView();
      playCardSound();
      showSortToast('👋 ወደ ጨዋታው ተመልሰዋል!');
    }
  });
}

let _lastZeroSyncedTurnKey = '';

function updateTurnDisplay(state) {
  const s = state || currentGameState;
  if (!s || !turnIndicator) return;
  if (s.status === 'WAITING') {
    const joined = Array.isArray(s.players) ? s.players.length : 1;
    const maxP = s.maxPlayers || 2;
    turnIndicator.textContent = `⏳ ${joined}/${maxP} ተጫዋቾች — ተጫዋች በመጠበቅ ላይ...`;
    turnIndicator.style.color = '#fef08a';
    if (turnTimerBadge) turnTimerBadge.style.display = 'none';
    return;
  }
  if (s.status !== 'PLAYING') {
    turnIndicator.textContent = s.status === 'FINISHED' ? 'የጨዋታ ውጤት' : 'ተራ...';
    if (turnTimerBadge) turnTimerBadge.style.display = 'none';
    return;
  }
  const iAmEliminated = Array.isArray(s.eliminatedPlayers) && s.eliminatedPlayers.includes(userId);
  const isMyTurn = !iAmEliminated && (s.isMyTurn !== undefined ? s.isMyTurn : (s.currentTurnPlayerId === userId));
  const turnPlayerObj = Array.isArray(s.players) ? s.players.find(p => p.id === s.currentTurnPlayerId) : null;
  const oppName = (turnPlayerObj && turnPlayerObj.name) || s.opponentName || (s.creator && s.creator.id !== userId ? s.creator.name : (s.joiner && s.joiner.id !== userId ? s.joiner.name : 'Opponent'));

  // Real-time second calculation immune to device clock skew (strictly capped at 60s)
  if (!s._clientReceivedAt || s._lastTurnPlayerId !== s.currentTurnPlayerId || s._lastTurnState !== s.turnState) {
    s._clientReceivedAt = Date.now();
    s._serverSecondsLeft = typeof s.turnSecondsLeft === 'number' ? Math.min(60, s.turnSecondsLeft) : 60;
    s._lastTurnPlayerId = s.currentTurnPlayerId;
    s._lastTurnState = s.turnState;
  }

  const elapsed = Math.floor((Date.now() - s._clientReceivedAt) / 1000);
  const baseLeft = typeof s._serverSecondsLeft === 'number' ? s._serverSecondsLeft : 60;
  let sec = Math.max(0, baseLeft - elapsed);
  sec = Math.min(60, Math.max(0, sec));

  const safeOppName = escapeHtml(oppName);
  if (iAmEliminated) {
    turnIndicator.innerHTML = `❌ ተሸንፈህ ከጨዋታው ወጥተሃል — የ${safeOppName} ተራ <span style="font-size: 13px; color: #cbd5e1; margin-left: 6px;">(⏳ ${sec}s)</span>`;
    turnIndicator.style.color = '#f87171';
  } else if (isMyTurn) {
    const actionHint = s.gameType === 'DAMA'
      ? ''
      : (s.turnState === 'AWAITING_DISCARD' ? '— 1 ካርታ ጣል' : '— ካርታ ሳብ / አንሳ');
    turnIndicator.innerHTML = `🔥 የአንተ ተራ${actionHint ? ` <span style="font-size: 13px; font-weight: 800; color: #fef08a;">${actionHint}</span>` : ''} <span style="font-size: 15px; font-weight: 900; color: ${sec <= 15 ? '#ef4444' : '#fef08a'}; margin-left: 6px;">(⏳ ${sec}s)</span>`;
    turnIndicator.style.color = '#4ade80';
  } else {
    turnIndicator.innerHTML = `👤 የ${safeOppName} ተራ <span style="font-size: 14px; font-weight: 800; color: ${sec <= 15 ? '#ef4444' : '#cbd5e1'}; margin-left: 6px;">(⏳ ${sec}s)</span>`;
    turnIndicator.style.color = '#f5b041';
  }

  if (turnTimerBadge && turnSecondsVal) {
    turnTimerBadge.style.display = 'inline-flex';
    turnSecondsVal.textContent = sec;
    if (sec <= 15) turnTimerBadge.classList.add('urgent');
    else turnTimerBadge.classList.remove('urgent');
  }

  const now = Date.now();
  const isBotRoom = !!s.isFreeBot || String(currentRoomId || '').includes('bot');
  // Periodic self-healing safety sync every 20s for PvP when waiting on opponent
  if (!s._lastSyncAt) {
    s._lastSyncAt = now;
  } else if (!isMyTurn && !isBotRoom && sec > 0 && currentRoomId && socket && socket.connected && now - s._lastSyncAt >= 20000) {
    s._lastSyncAt = now;
    socket.emit('sync_game_state', { roomId: currentRoomId, userId, authToken });
  }

  // Sync with server once per turn at sec === 0 before requesting timeout check
  if (sec <= 0 && currentRoomId) {
    const turnKey = `${s.roomId || currentRoomId}:${s.currentTurnPlayerId || ''}:${s.turnState || ''}`;
    if (_lastZeroSyncedTurnKey !== turnKey && socket && socket.connected) {
      _lastZeroSyncedTurnKey = turnKey;
      s._lastSyncAt = now;
      socket.emit('sync_game_state', { roomId: currentRoomId, userId, authToken });
      return;
    }
    if (!s._lastTimeoutPing || now - s._lastTimeoutPing >= 2000) {
      s._lastTimeoutPing = now;
      const timeoutEv = s.gameType === 'DAMA'
        ? 'check_dama_timeout'
        : (s.gameType === 'SEKA' ? 'check_seka_timeout' : 'check_conquer_timeout');
      socket.emit(timeoutEv, { roomId: currentRoomId });
    }
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && currentRoomId && currentGameState && (currentGameState.status === 'PLAYING' || currentGameState.status === 'CUTTING_JOKER')) {
    if (socket && socket.connected) {
      socket.emit('sync_game_state', { roomId: currentRoomId, userId, authToken });
    }
  }
});

// Local 1-second interval to keep the turn timer and countdown ticking down smoothly
setInterval(() => {
  if (currentGameState && currentGameState.status === 'PLAYING') {
    updateTurnDisplay(currentGameState);
  }
}, 1000);

// Initial setup
if (playerNameInput) playerNameInput.value = playerName;
if (walletUserDisplay) walletUserDisplay.textContent = playerName;
const sekaDisplayNameVal = document.getElementById('sekaPlayerNameDisplayVal');
if (sekaDisplayNameVal) sekaDisplayNameVal.textContent = playerName || 'ተጫዋች';

// Auth Header Elements (Login, Sign Up & Logout)
const headerLoginBtn = document.getElementById('headerLoginBtn');
const headerSignupBtn = document.getElementById('headerSignupBtn');
const headerLogoutBtn = document.getElementById('headerLogoutBtn');
const userLoggedInArea = document.getElementById('userLoggedInArea');
const userLoggedOutArea = document.getElementById('userLoggedOutArea');

function updateAuthUI() {
  const loggedOutArea = document.getElementById('userLoggedOutArea');
  const loggedArea = document.getElementById('userLoggedInArea');
  const dBtn = document.getElementById('depositBtn');
  if (isUserRegistered) {
    if (loggedOutArea) loggedOutArea.style.display = 'none';
    if (loggedArea) loggedArea.style.display = 'flex';
    if (dBtn) dBtn.style.display = 'inline-flex';
    if (walletUserDisplay) {
      walletUserDisplay.textContent = playerName;
      walletUserDisplay.title = playerName;
    }
  } else {
    if (loggedOutArea) loggedOutArea.style.display = 'flex';
    if (loggedArea) loggedArea.style.display = 'none';
    if (dBtn) dBtn.style.display = 'none';
  }
  if (playerNameInput) playerNameInput.value = playerName;
  const sNameDisp = document.getElementById('sekaPlayerNameDisplayVal');
  if (sNameDisp) sNameDisp.textContent = playerName || 'ተጫዋች';
}

function applyWalletUpdate(wallet) {
  if (!wallet) return;
  const w = (wallet.wallet && typeof wallet.wallet === 'object' && (wallet.wallet.id || wallet.wallet.phone)) ? wallet.wallet : wallet;
  if (w.balance !== undefined) {
    currentUserBalance = Number(w.balance) || 0;
    localStorage.setItem('conquer_user_balance', String(currentUserBalance));
    if (walletBalanceDisplay) {
      walletBalanceDisplay.textContent = `${currentUserBalance.toLocaleString()} ETB`;
    }
  }
  if (w.name) {
    playerName = w.name;
    localStorage.setItem('conquer_user_name', playerName);
  }
  if (w.phone) {
    userPhone = w.phone;
    localStorage.setItem('conquer_user_phone', userPhone);
  }
  if (w.id) {
    userId = w.id;
    localStorage.setItem('conquer_user_id', userId);
  }
  if (userPhone) {
    isUserRegistered = true;
    localStorage.setItem('conquer_user_registered', 'true');
    if (!playerName) {
      playerName = 'ተጫዋች';
      localStorage.setItem('conquer_user_name', playerName);
    }
  }
  const sNameDisp = document.getElementById('sekaPlayerNameDisplayVal');
  if (sNameDisp && playerName) sNameDisp.textContent = playerName;
  if (playerNameInput && playerName) playerNameInput.value = playerName;
  updateAuthUI();
}
if (walletBalanceDisplay) {
  walletBalanceDisplay.textContent = isUserRegistered ? `${currentUserBalance.toLocaleString()} ETB` : '0 ETB';
}
updateAuthUI();

if (headerSignupBtn) {
  headerSignupBtn.addEventListener('click', () => {
    openRegistrationModal();
  });
}

if (headerLogoutBtn) {
  headerLogoutBtn.addEventListener('click', () => {
    const ok = confirm('እርግጠኛ ኖት መውጣት (Logout ማድረግ) ይፈልጋሉ?');
    if (!ok) return;

    localStorage.removeItem('conquer_user_registered');
    localStorage.removeItem('conquer_user_name');
    localStorage.removeItem('conquer_user_phone');
    localStorage.removeItem('conquer_user_balance');
    setClientAuthToken('');

    userId = 'user_' + Math.floor(1000 + Math.random() * 9000);
    localStorage.setItem('conquer_user_id', userId);
    playerName = '';
    userPhone = '';
    isUserRegistered = false;

    currentUserBalance = 0;
    if (regNameInput) regNameInput.value = '';
    if (regPhoneInput) regPhoneInput.value = '';
    const sNameDisp = document.getElementById('sekaPlayerNameDisplayVal');
    if (sNameDisp) sNameDisp.textContent = 'ተጫዋች';
    if (walletUserDisplay) walletUserDisplay.textContent = '';
    if (walletBalanceDisplay) walletBalanceDisplay.textContent = '0 ETB';

    updateAuthUI();
    playCardSound();
    showSortToast('👋 በተሳካ ሁኔታ ወጥተዋል (Logged out)። ለመጫወት Sign Up ያድርጉ!');
  });
}

// -------------------------------------------------------------
// USER AUTH (LOGIN & REGISTRATION) MODAL LOGIC
// -------------------------------------------------------------
const registerModal = document.getElementById('registerModal');
const openProfileBtn = document.getElementById('openProfileBtn');
const closeRegModalBtn = document.getElementById('closeRegModalBtn');

const transactionHistoryModal = document.getElementById('transactionHistoryModal');
const closeHistoryModalBtn = document.getElementById('closeHistoryModalBtn');
const historyModalBalanceDisplay = document.getElementById('historyModalBalanceDisplay');
const txHistoryList = document.getElementById('txHistoryList');
let txHistoryFilter = 'all';
let txHistoryItems = [];

function renderTransactionHistory() {
  if (!txHistoryList) return;
  const filtered = txHistoryFilter === 'all'
    ? txHistoryItems
    : txHistoryItems.filter(item => item.kind === txHistoryFilter);

  if (!filtered.length) {
    txHistoryList.innerHTML = `<div style="text-align: center; color: #64748b; font-size: 13px; padding: 24px;">ምንም የ${txHistoryFilter === 'deposit' ? 'Deposit' : txHistoryFilter === 'withdraw' ? 'Withdraw' : 'ግብይት'} ታሪክ የለም።</div>`;
    return;
  }

  txHistoryList.innerHTML = filtered.map(item => {
    const status = String(item.status || 'PENDING').toUpperCase();
    let badgeBg = '#fef3c7';
    let badgeColor = '#b45309';
    let badgeText = '⏳ Pending';
    if (status === 'APPROVED') {
      badgeBg = '#dcfce7';
      badgeColor = '#15803d';
      badgeText = '✅ Approved';
    } else if (status === 'REJECTED') {
      badgeBg = '#fee2e2';
      badgeColor = '#b91c1c';
      badgeText = '❌ Rejected';
    }
    const isDeposit = item.kind === 'deposit';
    const amtText = `${isDeposit ? '+' : '-'}${Number(item.amount || 0).toLocaleString()} ETB`;
    const amtColor = isDeposit ? '#059669' : '#dc2626';
    const dateStr = item.createdAt
      ? new Date(item.createdAt).toLocaleString('am-ET', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      : '';
    const subInfo = isDeposit
      ? `${escapeHtml((item.method || 'telebirr').toUpperCase())}${item.transactionId ? ` • TXN: ${escapeHtml(item.transactionId)}` : ''}`
      : `${escapeHtml((item.method || 'telebirr').toUpperCase())}${item.accountNumber ? ` • ${escapeHtml(item.accountNumber)}` : ''}`;

    return `
      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 10px 12px; display: flex; justify-content: space-between; align-items: center; gap: 10px;">
        <div style="min-width: 0;">
          <div style="font-size: 13px; font-weight: 800; color: #0f172a;">
            ${isDeposit ? '💰 Deposit' : '💸 Withdraw'}
          </div>
          <div style="font-size: 11px; color: #64748b; margin-top: 2px; word-break: break-all;">${subInfo}</div>
          ${dateStr ? `<div style="font-size: 10px; color: #94a3b8; margin-top: 2px;">🕒 ${dateStr}</div>` : ''}
        </div>
        <div style="text-align: right; flex-shrink: 0;">
          <div style="font-size: 14px; font-weight: 900; color: ${amtColor};">${amtText}</div>
          <span style="display: inline-block; margin-top: 4px; font-size: 10px; font-weight: 800; padding: 2px 8px; border-radius: 10px; background: ${badgeBg}; color: ${badgeColor};">${badgeText}</span>
        </div>
      </div>
    `;
  }).join('');
}

async function saveNewUsername(rawName) {
  const cleanName = String(rawName || '').replace(/\s+/g, ' ').trim();
  if (!cleanName || cleanName.length < 2) {
    throw new Error('እባክዎ ስምዎን ያስገቡ (ቢያንስ 2 ፊደል)');
  }
  if (cleanName.length > 30) {
    throw new Error('ስም ከ 30 ፊደል መብለጥ የለበትም');
  }
  if (isGenericName(cleanName)) {
    throw new Error('እባክዎ ትክክለኛ የራስዎን ስም ያስገቡ (Player ወይም ተጫዋች መጠቀም አይቻልም)');
  }
  const res = await authFetch('/api/user/profile/name', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, name: cleanName })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data || !data.success) {
    throw new Error((data && data.message) || 'ስም መቀየር አልተቻለም');
  }
  playerName = data.name || cleanName;
  localStorage.setItem('conquer_user_name', playerName);
  if (data.wallet) {
    applyWalletUpdate(data.wallet);
  } else {
    if (walletUserDisplay) {
      walletUserDisplay.textContent = playerName;
      walletUserDisplay.title = playerName;
    }
    const sNameDisp = document.getElementById('sekaPlayerNameDisplayVal');
    if (sNameDisp) sNameDisp.textContent = playerName;
  }
  if (socket && socket.connected && userPhone) {
    socket.emit('register_user', { userId, name: playerName, phone: userPhone, authToken });
  }
  return data;
}

const historyRenameInput = document.getElementById('historyRenameInput');
const historyRenameSaveBtn = document.getElementById('historyRenameSaveBtn');
const historyRenameMsg = document.getElementById('historyRenameMsg');

if (historyRenameSaveBtn) {
  historyRenameSaveBtn.addEventListener('click', async () => {
    if (!historyRenameInput) return;
    if (historyRenameMsg) historyRenameMsg.style.display = 'none';
    historyRenameSaveBtn.disabled = true;
    historyRenameSaveBtn.textContent = '⏳...';
    try {
      const data = await saveNewUsername(historyRenameInput.value);
      if (userId) localStorage.setItem(`${RENAME_PROMPT_KEY_PREFIX}${userId}`, '1');
      if (historyRenameMsg) {
        historyRenameMsg.style.color = '#059669';
        historyRenameMsg.textContent = data.message || `✅ ስምዎ ወደ «${playerName}» ተቀይሯል!`;
        historyRenameMsg.style.display = 'block';
      }
      playWinSound();
      showSortToast(`✅ ስምዎ ወደ «${playerName}» ተቀይሯል!`);
    } catch (err) {
      if (historyRenameMsg) {
        historyRenameMsg.style.color = '#dc2626';
        historyRenameMsg.textContent = err.message || 'ስም መቀየር አልተቻለም';
        historyRenameMsg.style.display = 'block';
      }
    } finally {
      historyRenameSaveBtn.disabled = false;
      historyRenameSaveBtn.textContent = '💾 አስቀምጥ';
    }
  });
}

async function openTransactionHistoryModal() {
  if (!userId || !transactionHistoryModal) return;
  if (historyModalBalanceDisplay) {
    historyModalBalanceDisplay.textContent = `${Number(currentUserBalance || 0).toLocaleString()} ETB`;
  }
  if (historyRenameInput) historyRenameInput.value = playerName || '';
  if (historyRenameMsg) {
    historyRenameMsg.style.display = 'none';
    historyRenameMsg.textContent = '';
  }
  transactionHistoryModal.style.display = 'flex';
  if (txHistoryList) {
    txHistoryList.innerHTML = `<div style="text-align: center; color: #64748b; font-size: 13px; padding: 20px;">⏳ በመጫን ላይ...</div>`;
  }
  try {
    const [depRes, wdRes] = await Promise.all([
      authFetch(`/api/wallet/deposits/${encodeURIComponent(userId)}`),
      authFetch(`/api/wallet/withdrawals/${encodeURIComponent(userId)}`)
    ]);
    const depData = await depRes.json();
    const wdData = await wdRes.json();
    const deps = (depData.deposits || []).map(d => ({
      kind: 'deposit',
      amount: d.amount,
      status: d.status,
      method: d.method,
      transactionId: d.transaction_id || d.transactionId,
      createdAt: d.created_at || d.createdAt || d.updatedAt
    }));
    const wds = (wdData.withdrawals || []).map(w => ({
      kind: 'withdraw',
      amount: w.amount,
      status: w.status,
      method: w.method,
      accountNumber: w.accountNumber || w.account_number,
      createdAt: w.createdAt || w.created_at || w.updatedAt
    }));
    txHistoryItems = [...deps, ...wds].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    renderTransactionHistory();
  } catch (e) {
    if (txHistoryList) {
      txHistoryList.innerHTML = `<div style="text-align: center; color: #dc2626; font-size: 13px; padding: 20px;">⚠️ ታሪኩን ማምጣት አልተቻለም።</div>`;
    }
  }
}

if (openProfileBtn) {
  openProfileBtn.addEventListener('click', openTransactionHistoryModal);
}
if (closeHistoryModalBtn && transactionHistoryModal) {
  closeHistoryModalBtn.addEventListener('click', () => {
    transactionHistoryModal.style.display = 'none';
  });
  transactionHistoryModal.addEventListener('click', (e) => {
    if (e.target === transactionHistoryModal) transactionHistoryModal.style.display = 'none';
  });
}
document.querySelectorAll('[data-hist-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    txHistoryFilter = btn.dataset.histTab || 'all';
    document.querySelectorAll('[data-hist-tab]').forEach(b => b.classList.toggle('active', b === btn));
    renderTransactionHistory();
  });
});

const tabBtnLogin = document.getElementById('tabBtnLogin');
const tabBtnRegister = document.getElementById('tabBtnRegister');
const loginForm = document.getElementById('loginForm');
const registerForm = document.getElementById('registerForm');

const loginPhoneInput = document.getElementById('loginPhoneInput');
const loginPassInput = document.getElementById('loginPassInput');
const loginErrorMsg = document.getElementById('loginErrorMsg');
const submitLoginBtn = document.getElementById('submitLoginBtn');
const switchToRegisterLink = document.getElementById('switchToRegisterLink');

const regNameInput = document.getElementById('regNameInput');
const regPhoneInput = document.getElementById('regPhoneInput');
const regPassInput = document.getElementById('regPassInput');
const regConfirmPassInput = document.getElementById('regConfirmPassInput');
const regErrorMsg = document.getElementById('regErrorMsg');
const submitRegBtn = document.getElementById('submitRegBtn');
const switchToLoginLink = document.getElementById('switchToLoginLink');

const forgotPasswordLink = document.getElementById('forgotPasswordLink');
const forgotPasswordForm = document.getElementById('forgotPasswordForm');
const forgotPhoneInput = document.getElementById('forgotPhoneInput');
const sendForgotOtpBtn = document.getElementById('sendForgotOtpBtn');
const forgotTelegramLinkWrap = document.getElementById('forgotTelegramLinkWrap');
const openTelegramBotLink = document.getElementById('openTelegramBotLink');
const forgotStepVerify = document.getElementById('forgotStepVerify');
const forgotOtpInput = document.getElementById('forgotOtpInput');
const forgotNewPassInput = document.getElementById('forgotNewPassInput');
const forgotConfirmPassInput = document.getElementById('forgotConfirmPassInput');
const submitForgotResetBtn = document.getElementById('submitForgotResetBtn');
const forgotStatusMsg = document.getElementById('forgotStatusMsg');
const forgotErrorMsg = document.getElementById('forgotErrorMsg');
const backToLoginFromForgotLink = document.getElementById('backToLoginFromForgotLink');
let _forgotPollTimer = null;

function stopForgotOtpPolling() {
  if (_forgotPollTimer) {
    clearInterval(_forgotPollTimer);
    _forgotPollTimer = null;
  }
}

function setAuthMode(mode) {
  stopForgotOtpPolling();
  if (loginErrorMsg) loginErrorMsg.style.display = 'none';
  if (regErrorMsg) regErrorMsg.style.display = 'none';
  if (forgotErrorMsg) forgotErrorMsg.style.display = 'none';
  if (forgotStatusMsg) forgotStatusMsg.style.display = 'none';

  const authTabs = document.querySelector('#registerModal .auth-tabs');
  if (mode === 'forgot') {
    if (authTabs) authTabs.style.display = 'none';
    if (loginForm) loginForm.style.display = 'none';
    if (registerForm) registerForm.style.display = 'none';
    if (forgotPasswordForm) forgotPasswordForm.style.display = 'flex';
    if (forgotTelegramLinkWrap) forgotTelegramLinkWrap.style.display = 'none';
    if (forgotStepVerify) forgotStepVerify.style.display = 'none';
    if (forgotOtpInput) forgotOtpInput.value = '';
    if (forgotNewPassInput) forgotNewPassInput.value = '';
    if (forgotConfirmPassInput) forgotConfirmPassInput.value = '';
    if (forgotPhoneInput) {
      const prefill = (loginPhoneInput && loginPhoneInput.value.trim()) || userPhone || '';
      if (prefill) forgotPhoneInput.value = prefill;
      setTimeout(() => forgotPhoneInput.focus(), 100);
    }
    return;
  }

  if (authTabs) authTabs.style.display = 'flex';
  if (forgotPasswordForm) forgotPasswordForm.style.display = 'none';

  if (mode === 'login') {
    if (tabBtnLogin) {
      tabBtnLogin.style.background = '#fff';
      tabBtnLogin.style.color = '#0f172a';
      tabBtnLogin.style.boxShadow = '0 2px 6px rgba(0,0,0,0.06)';
    }
    if (tabBtnRegister) {
      tabBtnRegister.style.background = 'transparent';
      tabBtnRegister.style.color = '#64748b';
      tabBtnRegister.style.boxShadow = 'none';
    }
    if (loginForm) loginForm.style.display = 'flex';
    if (registerForm) registerForm.style.display = 'none';
    setTimeout(() => { if (loginPhoneInput) loginPhoneInput.focus(); }, 100);
  } else {
    if (tabBtnRegister) {
      tabBtnRegister.style.background = '#fff';
      tabBtnRegister.style.color = '#0f172a';
      tabBtnRegister.style.boxShadow = '0 2px 6px rgba(0,0,0,0.06)';
    }
    if (tabBtnLogin) {
      tabBtnLogin.style.background = 'transparent';
      tabBtnLogin.style.color = '#64748b';
      tabBtnLogin.style.boxShadow = 'none';
    }
    if (registerForm) registerForm.style.display = 'flex';
    if (loginForm) loginForm.style.display = 'none';
    setTimeout(() => { if (regNameInput) regNameInput.focus(); }, 100);
  }
}

function openLoginModal() {
  if (!registerModal) return;
  setAuthMode('login');
  if (loginPhoneInput && userPhone) loginPhoneInput.value = userPhone;
  if (loginPassInput) loginPassInput.value = '';
  registerModal.style.display = 'flex';
}

function openRegistrationModal() {
  if (!registerModal) return;
  setAuthMode('register');
  if (regNameInput) regNameInput.value = '';
  if (regPhoneInput) regPhoneInput.value = '';
  if (regPassInput) regPassInput.value = '';
  if (regConfirmPassInput) regConfirmPassInput.value = '';
  registerModal.style.display = 'flex';
}

function closeRegistrationModal() {
  stopForgotOtpPolling();
  if (!registerModal) return;
  registerModal.style.display = 'none';
}

function requireAuth(actionMessage) {
  if (isUserRegistered && userPhone && authToken) {
    if (!playerName) {
      playerName = 'ተጫዋች';
      localStorage.setItem('conquer_user_name', playerName);
    }
    return true;
  }
  if (actionMessage) showSortToast(actionMessage);
  if (userPhone) {
    openLoginModal();
  } else {
    openRegistrationModal();
  }
  return false;
}

if (tabBtnLogin) {
  tabBtnLogin.addEventListener('click', () => setAuthMode('login'));
}
if (tabBtnRegister) {
  tabBtnRegister.addEventListener('click', () => setAuthMode('register'));
}
if (switchToRegisterLink) {
  switchToRegisterLink.addEventListener('click', (e) => {
    e.preventDefault();
    setAuthMode('register');
  });
}
if (switchToLoginLink) {
  switchToLoginLink.addEventListener('click', (e) => {
    e.preventDefault();
    setAuthMode('login');
  });
}
if (forgotPasswordLink) {
  forgotPasswordLink.addEventListener('click', (e) => {
    e.preventDefault();
    setAuthMode('forgot');
  });
}
if (backToLoginFromForgotLink) {
  backToLoginFromForgotLink.addEventListener('click', (e) => {
    e.preventDefault();
    setAuthMode('login');
  });
}

function showForgotError(msg) {
  if (forgotStatusMsg) forgotStatusMsg.style.display = 'none';
  if (forgotErrorMsg) {
    forgotErrorMsg.textContent = msg;
    forgotErrorMsg.style.display = 'block';
  }
}

function showForgotStatus(msg) {
  if (forgotErrorMsg) forgotErrorMsg.style.display = 'none';
  if (forgotStatusMsg) {
    forgotStatusMsg.textContent = msg;
    forgotStatusMsg.style.display = 'block';
  }
}

if (sendForgotOtpBtn) {
  sendForgotOtpBtn.addEventListener('click', async () => {
    stopForgotOtpPolling();
    const rawPhone = (forgotPhoneInput ? forgotPhoneInput.value : '').trim();
    const cleanPhone = normalizeEthPhone(rawPhone);
    if (!/^0(9|7)\d{8}$/.test(cleanPhone)) {
      return showForgotError('እባክዎ ትክክለኛ የኢትዮጵያ ስልክ ቁጥር ያስገቡ (ምሳሌ፡ 0912345678)');
    }
    if (forgotPhoneInput) forgotPhoneInput.value = cleanPhone;

    sendForgotOtpBtn.disabled = true;
    sendForgotOtpBtn.textContent = '⏳ በመላክ ላይ...';
    if (forgotErrorMsg) forgotErrorMsg.style.display = 'none';
    if (forgotStatusMsg) forgotStatusMsg.style.display = 'none';

    try {
      const res = await fetch('/api/auth/forgot-password/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: cleanPhone })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return showForgotError((data && data.message) || 'OTP መላክ አልተሳካም');
      }

      if (forgotStepVerify) forgotStepVerify.style.display = 'flex';
      if (data.otpSent) {
        if (forgotTelegramLinkWrap) forgotTelegramLinkWrap.style.display = 'none';
        showForgotStatus(data.message || '✅ OTP ኮድ ወደ Telegram ተልኳል! ኮዱን ከታች ያስገቡ።');
        setTimeout(() => { if (forgotOtpInput) forgotOtpInput.focus(); }, 100);
      } else if (data.needsTelegramContact && data.botUrl) {
        if (openTelegramBotLink) openTelegramBotLink.href = data.botUrl;
        if (forgotTelegramLinkWrap) forgotTelegramLinkWrap.style.display = 'block';
        showForgotStatus(data.message || '🤖 Telegram Bot ክፍተው «Share Phone» ሲጫኑ OTP ወዲያውኑ ይመጣልዎታል።');

        const tok = data.token;
        _forgotPollTimer = setInterval(async () => {
          try {
            const stRes = await fetch(`/api/auth/forgot-password/status?token=${encodeURIComponent(tok)}&phone=${encodeURIComponent(cleanPhone)}`);
            const stData = await stRes.json();
            if (stData && stData.status === 'OTP_SENT') {
              stopForgotOtpPolling();
              if (forgotTelegramLinkWrap) forgotTelegramLinkWrap.style.display = 'none';
              showForgotStatus('✅ ስልክ ቁጥርዎ ተረጋግጦ OTP ኮድ በ Telegram ተልኳል! ኮዱን ከታች ያስገቡ።');
              if (forgotOtpInput) forgotOtpInput.focus();
            } else if (stData && stData.status === 'PHONE_MISMATCH') {
              stopForgotOtpPolling();
              showForgotError('⚠️ በ Telegram ያጋሩት ስልክ ቁጥር ካስገቡት ጋር አይመሳሰልም! እባክዎ በትክክለኛው ስልክ ይሞክሩ።');
            } else if (stData && stData.status === 'EXPIRED') {
              stopForgotOtpPolling();
            }
          } catch (e) { }
        }, 2000);
      }
    } catch (e) {
      showForgotError('የኔትወርክ ስህተት ተከስቷል፤ እባክዎ እንደገና ይሞክሩ');
    } finally {
      sendForgotOtpBtn.disabled = false;
      sendForgotOtpBtn.textContent = '📲 OTP ኮድ በ Telegram ላክ';
    }
  });
}

if (forgotPasswordForm) {
  forgotPasswordForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (forgotStepVerify && forgotStepVerify.style.display === 'none') {
      if (sendForgotOtpBtn) sendForgotOtpBtn.click();
      return;
    }
    const cleanPhone = normalizeEthPhone((forgotPhoneInput ? forgotPhoneInput.value : '').trim());
    const otp = (forgotOtpInput ? forgotOtpInput.value : '').trim();
    const newPass = (forgotNewPassInput ? forgotNewPassInput.value : '').trim();
    const confirmPass = (forgotConfirmPassInput ? forgotConfirmPassInput.value : '').trim();

    if (!/^0(9|7)\d{8}$/.test(cleanPhone)) {
      return showForgotError('እባክዎ ትክክለኛ የኢትዮጵያ ስልክ ቁጥር ያስገቡ');
    }
    if (!/^\d{6}$/.test(otp)) {
      return showForgotError('እባክዎ Telegram ላይ የመጣውን ባለ 6-አሃዝ OTP ኮድ ያስገቡ');
    }
    if (newPass.length < 4) {
      return showForgotError('አዲሱ የይለፍ ቃል ቢያንስ 4 ፊደል ወይም ቁጥር መሆን አለበት');
    }
    if (newPass !== confirmPass) {
      return showForgotError('አዲሱ የይለፍ ቃል እና ማረጋገጫው አይመሳሰሉም!');
    }

    if (submitForgotResetBtn) {
      submitForgotResetBtn.disabled = true;
      submitForgotResetBtn.textContent = '⏳ በመቀየር ላይ...';
    }

    try {
      const res = await fetch('/api/auth/forgot-password/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: cleanPhone, otp, newPassword: newPass })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return showForgotError((data && data.message) || 'የይለፍ ቃል መቀየር አልተሳካም');
      }

      stopForgotOtpPolling();
      setAuthMode('login');
      if (loginPhoneInput) loginPhoneInput.value = cleanPhone;
      if (loginPassInput) {
        loginPassInput.value = '';
        setTimeout(() => loginPassInput.focus(), 120);
      }
      playWinSound();
      showSortToast('✅ የይለፍ ቃልዎ ተቀይሯል! አሁን በአዲሱ የይለፍ ቃል ይግቡ።');
    } catch (err) {
      showForgotError('የኔትወርክ ስህተት ተከስቷል');
    } finally {
      if (submitForgotResetBtn) {
        submitForgotResetBtn.disabled = false;
        submitForgotResetBtn.textContent = '✅ የይለፍ ቃል ቀይር (Reset Password)';
      }
    }
  });
}

if (headerLoginBtn) {
  headerLoginBtn.addEventListener('click', openLoginModal);
}
if (headerSignupBtn) {
  headerSignupBtn.addEventListener('click', openRegistrationModal);
}
if (closeRegModalBtn) {
  closeRegModalBtn.addEventListener('click', closeRegistrationModal);
}

if (registerModal) {
  registerModal.addEventListener('click', (e) => {
    if (e.target === registerModal && isUserRegistered) {
      closeRegistrationModal();
    }
  });
}

function normalizeEthPhone(phoneStr) {
  if (!phoneStr) return '';
  let cleaned = phoneStr.replace(/[\s\-\(\)]/g, '');
  if (cleaned.startsWith('+251')) {
    cleaned = cleaned.slice(4);
    if (!cleaned.startsWith('0')) cleaned = '0' + cleaned;
  } else if (cleaned.startsWith('251')) {
    cleaned = cleaned.slice(3);
    if (!cleaned.startsWith('0')) cleaned = '0' + cleaned;
  } else if (/^(9|7)\d{8}$/.test(cleaned)) {
    cleaned = '0' + cleaned;
  }
  return cleaned;
}

// -------------------------------------------------------------
// 1. LOGIN SUBMIT HANDLER
// -------------------------------------------------------------
if (loginForm) {
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (loginErrorMsg) loginErrorMsg.style.display = 'none';
    const rawPhone = (loginPhoneInput ? loginPhoneInput.value : '').trim();
    const rawPass = (loginPassInput ? loginPassInput.value : '').trim();

    if (!rawPhone) {
      if (loginErrorMsg) {
        loginErrorMsg.textContent = 'እባክዎ ስልክ ቁጥር ያስገቡ';
        loginErrorMsg.style.display = 'block';
      }
      return;
    }

    const looksLikeUsername = /^[a-zA-Z][a-zA-Z0-9_.-]{3,}$/.test(rawPhone);
    const cleanPhone = looksLikeUsername ? rawPhone : normalizeEthPhone(rawPhone);
    const ethRegex = /^0(9|7)\d{8}$/;
    if (!looksLikeUsername && !ethRegex.test(cleanPhone)) {
      if (loginErrorMsg) {
        loginErrorMsg.textContent = 'እባክዎ ትክክለኛ የኢትዮጵያ ስልክ ቁጥር ያስገቡ (ምሳሌ፡ 0912345678)';
        loginErrorMsg.style.display = 'block';
      }
      return;
    }

    if (!rawPass) {
      if (loginErrorMsg) {
        loginErrorMsg.textContent = 'እባክዎ የይለፍ ቃል ያስገቡ';
        loginErrorMsg.style.display = 'block';
      }
      return;
    }

    if (submitLoginBtn) {
      submitLoginBtn.disabled = true;
      submitLoginBtn.textContent = '⏳ በመግባት ላይ...';
    }

    try {
      const res = await fetch('/api/user/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: cleanPhone, password: rawPass })
      });
      const data = await res.json();
      if (data && data.success && data.isAdmin) {
        localStorage.setItem('conquer_admin_key', data.adminKey);
        window.location.href = data.redirectTo || '/admin.html';
        return;
      }
      if (data && data.success) {
        const w = (data.wallet && (data.wallet.id || data.wallet.phone)) ? data.wallet : (data.wallet?.wallet || data.user || data.wallet || {});
        const wId = w.id || data.user?.id;
        const wName = w.name || data.user?.name || 'ተጫዋች';
        const wPhone = w.phone || data.user?.phone || cleanPhone;
        const wBal = w.balance !== undefined ? w.balance : (data.user?.balance !== undefined ? data.user.balance : 1000);

        if (data.token) {
          setClientAuthToken(data.token);
        }
        if (wId) {
          userId = wId;
          localStorage.setItem('conquer_user_id', userId);
        }
        playerName = wName;
        userPhone = wPhone;
        isUserRegistered = true;
        localStorage.setItem('conquer_user_name', playerName);
        localStorage.setItem('conquer_user_phone', userPhone);
        localStorage.setItem('conquer_user_registered', 'true');

        applyWalletUpdate({
          id: userId,
          name: playerName,
          phone: userPhone,
          balance: wBal
        });

        bindUserSocketListeners();
        socket.emit('register_user', { userId, name: playerName, phone: userPhone, authToken });
        closeRegistrationModal();
        maybeShowRenamePromptModal();
        playWinSound();
        showSortToast(`🎉 እንኳን ደህና መጡ ${playerName}!`);
      } else {
        if (loginErrorMsg) {
          loginErrorMsg.textContent = data.message || 'የመግቢያ ስህተት፤ እባክዎ እንደገና ይሞክሩ';
          loginErrorMsg.style.display = 'block';
        }
      }
    } catch (err) {
      if (loginErrorMsg) {
        loginErrorMsg.textContent = 'የኔትወርክ ስህተት ተከስቷል';
        loginErrorMsg.style.display = 'block';
      }
    } finally {
      if (submitLoginBtn) {
        submitLoginBtn.disabled = false;
        submitLoginBtn.textContent = '🔑 ይግቡ (Login)';
      }
    }
  });
}

// -------------------------------------------------------------
// 2. REGISTRATION SUBMIT HANDLER
// -------------------------------------------------------------
if (registerForm) {
  registerForm.addEventListener('submit', async (e) => {
    e.preventDefault();

    const rawName = (regNameInput ? regNameInput.value : '').trim();
    const rawPhone = (regPhoneInput ? regPhoneInput.value : '').trim();
    const pass = (regPassInput ? regPassInput.value : '').trim();
    const confirmPass = (regConfirmPassInput ? regConfirmPassInput.value : '').trim();

    // Validation
    if (!rawName || rawName.length < 2) {
      if (regErrorMsg) {
        regErrorMsg.textContent = 'እባክዎ ስምዎን ያስገቡ (ቢያንስ 2 ፊደል)';
        regErrorMsg.style.display = 'block';
      }
      return;
    }
    if (isGenericName(rawName)) {
      if (regErrorMsg) {
        regErrorMsg.textContent = 'እባክዎ ትክክለኛ የራስዎን ስም ያስገቡ (Player ወይም ተጫዋች መጠቀም አይቻልም)';
        regErrorMsg.style.display = 'block';
      }
      return;
    }

    const cleanPhone = normalizeEthPhone(rawPhone);
    const ethRegex = /^0(9|7)\d{8}$/;
    if (!ethRegex.test(cleanPhone)) {
      if (regErrorMsg) {
        regErrorMsg.textContent = 'እባክዎ ትክክለኛ የኢትዮጵያ ስልክ ቁጥር ያስገቡ (ምሳሌ፡ 0912345678)';
        regErrorMsg.style.display = 'block';
      }
      return;
    }

    if (!pass || pass.length < 4) {
      if (regErrorMsg) {
        regErrorMsg.textContent = 'የይለፍ ቃል ቢያንስ 4 ፊደል ወይም ቁጥር መሆን አለበት';
        regErrorMsg.style.display = 'block';
      }
      return;
    }

    if (pass !== confirmPass) {
      if (regErrorMsg) {
        regErrorMsg.textContent = 'የይለፍ ቃሎቹ አይመሳሰሉም (Passwords do not match)!';
        regErrorMsg.style.display = 'block';
      }
      return;
    }

    if (submitRegBtn) {
      submitRegBtn.disabled = true;
      submitRegBtn.textContent = '⏳ በመመዝገብ ላይ...';
    }

    try {
      const res = await fetch('/api/user/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, name: rawName, phone: cleanPhone, password: pass })
      });
      const data = await res.json();
      if (data && data.success && data.wallet) {
        const w = (data.wallet && (data.wallet.id || data.wallet.phone)) ? data.wallet : (data.wallet?.wallet || data.user || data.wallet || {});
        const wId = w.id || userId;
        const wName = w.name || rawName;
        const wPhone = w.phone || cleanPhone;
        const wBal = w.balance !== undefined ? w.balance : 1000;

        if (data.token) {
          setClientAuthToken(data.token);
        }
        userId = wId;
        playerName = wName;
        userPhone = wPhone;
        isUserRegistered = true;
        localStorage.setItem('conquer_user_id', userId);
        localStorage.setItem('conquer_user_name', playerName);
        localStorage.setItem('conquer_user_phone', userPhone);
        localStorage.setItem('conquer_user_registered', 'true');
        localStorage.setItem(`${RENAME_PROMPT_KEY_PREFIX}${userId}`, '1');

        applyWalletUpdate({
          id: userId,
          name: playerName,
          phone: userPhone,
          balance: wBal
        });

        bindUserSocketListeners();
        socket.emit('register_user', { userId, name: playerName, phone: userPhone, authToken });
        closeRegistrationModal();
        playWinSound();
        showSortToast(`🎉 ምዝገባዎ ተሳክቷል! እንኳን ደህና መጡ ${rawName}!`);
      } else {
        if (regErrorMsg) {
          regErrorMsg.textContent = data.message || 'የምዝገባ ስህተት፤ እባክዎ እንደገና ይሞክሩ';
          regErrorMsg.style.display = 'block';
        }
      }
    } catch (err) {
      if (regErrorMsg) {
        regErrorMsg.textContent = 'የኔትወርክ ስህተት ተከስቷል';
        regErrorMsg.style.display = 'block';
      }
    } finally {
      if (submitRegBtn) {
        submitRegBtn.disabled = false;
        submitRegBtn.textContent = '✅ ተመዝገብ (Sign Up)';
      }
    }
  });
}

// Maintenance Mode Overlay & Registered-User Rename Prompt
let isMaintenanceActive = false;

function applyMaintenanceState(state) {
  const overlay = document.getElementById('maintenanceBlockOverlay');
  const iconEl = document.getElementById('maintenanceOverlayIcon');
  const titleEl = document.getElementById('maintenanceOverlayTitle');
  const msgEl = document.getElementById('maintenanceOverlayMessage');
  if (!state || !state.enabled) {
    isMaintenanceActive = false;
    if (overlay) overlay.style.display = 'none';
    maybeShowRenamePromptModal();
    return;
  }
  isMaintenanceActive = true;
  if (iconEl) iconEl.textContent = state.mode === 'update' ? '🔄' : '🛠️';
  if (titleEl && state.title) titleEl.textContent = state.title;
  if (msgEl && state.message) msgEl.textContent = state.message;
  if (overlay) overlay.style.display = 'flex';
  const renModal = document.getElementById('renamePromptModal');
  if (renModal) renModal.style.display = 'none';
}

const RENAME_PROMPT_KEY_PREFIX = 'ethio_rename_prompt_2026_12_14_';

function maybeShowRenamePromptModal() {
  if (isMaintenanceActive) return;
  if (!isUserRegistered || !userPhone || !userId || !authToken) return;
  if (localStorage.getItem(`${RENAME_PROMPT_KEY_PREFIX}${userId}`) === '1') return;
  const regModal = document.getElementById('registerModal');
  if (regModal && regModal.style.display === 'flex') return;
  const inGameView = gameView && gameView.style.display !== 'none';
  if (inGameView) return;
  const modal = document.getElementById('renamePromptModal');
  if (!modal || modal.style.display === 'flex') return;
  const curEl = document.getElementById('renamePromptCurrentName');
  const inpEl = document.getElementById('renamePromptInput');
  const errEl = document.getElementById('renamePromptErr');
  if (curEl) curEl.textContent = playerName || 'ተጫዋች';
  if (inpEl) inpEl.value = '';
  if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
  modal.style.display = 'flex';
}

function dismissRenamePromptModal() {
  if (userId) localStorage.setItem(`${RENAME_PROMPT_KEY_PREFIX}${userId}`, '1');
  const modal = document.getElementById('renamePromptModal');
  if (modal) modal.style.display = 'none';
}

const renamePromptSkipBtn = document.getElementById('renamePromptSkipBtn');
const closeRenamePromptBtn = document.getElementById('closeRenamePromptBtn');
const renamePromptSaveBtn = document.getElementById('renamePromptSaveBtn');
if (renamePromptSkipBtn) renamePromptSkipBtn.addEventListener('click', dismissRenamePromptModal);
if (closeRenamePromptBtn) closeRenamePromptBtn.addEventListener('click', dismissRenamePromptModal);
if (renamePromptSaveBtn) {
  renamePromptSaveBtn.addEventListener('click', async () => {
    const inpEl = document.getElementById('renamePromptInput');
    const errEl = document.getElementById('renamePromptErr');
    if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
    renamePromptSaveBtn.disabled = true;
    renamePromptSaveBtn.textContent = '⏳...';
    try {
      await saveNewUsername(inpEl ? inpEl.value : '');
      dismissRenamePromptModal();
      playWinSound();
      showSortToast(`✅ ስምዎ ወደ «${playerName}» ተቀይሯል!`);
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message || 'ስም መቀየር አልተቻለም';
        errEl.style.display = 'block';
      }
    } finally {
      renamePromptSaveBtn.disabled = false;
      renamePromptSaveBtn.textContent = '✅ ስም ቀይር';
    }
  });
}

const maintenanceRecheckBtn = document.getElementById('maintenanceRecheckBtn');
if (maintenanceRecheckBtn) {
  maintenanceRecheckBtn.addEventListener('click', () => {
    fetch('/api/maintenance/status')
      .then(r => r.json())
      .then(s => applyMaintenanceState(s))
      .catch(() => {});
  });
}

fetch('/api/maintenance/status')
  .then(r => r.json())
  .then(s => applyMaintenanceState(s))
  .catch(() => {});

socket.on('maintenance_status', (state) => {
  applyMaintenanceState(state);
});

// Auto-prompt registration or login if not registered
if (!isUserRegistered || !userPhone) {
  setTimeout(() => {
    if (isMaintenanceActive) return;
    if (userPhone) {
      openLoginModal();
    } else {
      openRegistrationModal();
    }
  }, 500);
}

if (playerNameInput) {
  playerNameInput.addEventListener('change', () => {
    const val = playerNameInput.value.trim();
    if (val && val.toLowerCase() !== 'player' && !val.toLowerCase().startsWith('player ')) {
      playerName = val;
      localStorage.setItem('conquer_user_name', playerName);
      if (walletUserDisplay) walletUserDisplay.textContent = playerName;
      const sNameDisp = document.getElementById('sekaPlayerNameDisplayVal');
      if (sNameDisp) sNameDisp.textContent = playerName;
      if (userPhone) socket.emit('register_user', { userId, name: playerName, phone: userPhone, authToken });
    }
  });
}

// Socket connection
socket.on('connect', () => {
  socket.emit('register_user', { userId, name: playerName, phone: userPhone, authToken });
  refreshVisibleLobbyRooms();
  const inGameView = gameView && gameView.style.display !== 'none';
  if (inGameView && currentGameState && currentGameState.status === 'FINISHED') {
    return;
  }
  const isActivelyInRoom = inGameView && currentRoomId && currentGameState &&
    (currentGameState.status === 'PLAYING' || currentGameState.status === 'CUTTING_JOKER');
  const savedActiveRoom = isActivelyInRoom
    ? currentRoomId
    : localStorage.getItem('conquer_active_room_id');
  if (savedActiveRoom && userId && authToken) {
    socket.emit('reconnect_active_game', { roomId: savedActiveRoom, userId, authToken });
  }
});

socket.on('auth_required', ({ message } = {}) => {
  setClientAuthToken('');
  if (message) showSortToast(message);
  if (userPhone) {
    openLoginModal();
  } else {
    openRegistrationModal();
  }
});

// Auto-reconnect response listeners on page refresh
socket.on('seka_reconnect_success', ({ roomId, status }) => {
  const alreadyInSameGame = gameView && gameView.style.display !== 'none' &&
    currentRoomId === roomId && currentGameState && currentGameState.roomId === roomId;
  currentRoomId = roomId;
  localStorage.setItem('conquer_active_room_id', roomId);
  if (status === 'WAITING') {
    currentWaitingRoomId = roomId;
    lastLobbyGameType = 'SEKA';
    localStorage.setItem('conquer_last_game_type', 'SEKA');
    if (gameView) gameView.style.display = 'none';
    if (lobbyView) lobbyView.style.display = 'block';
    if (homeGameSelectView) homeGameSelectView.style.display = 'none';
    if (conquerLobbySection) conquerLobbySection.style.display = 'none';
    if (sekaLobbySection) sekaLobbySection.style.display = 'block';
    refreshSekaRoomsList();
    return;
  }
  isTemporarilyOut = false;
  activeGameReturnRoomId = null;
  hideActiveGameReturnBanner();
  if (homeGameSelectView) homeGameSelectView.style.display = 'none';
  if (sekaLobbySection) sekaLobbySection.style.display = 'none';
  if (conquerLobbySection) conquerLobbySection.style.display = 'none';
  if (lobbyView) lobbyView.style.display = 'none';
  if (!alreadyInSameGame) {
    switchToGameView();
  }
});

socket.on('conquer_reconnect_success', ({ roomId, status }) => {
  const alreadyInSameGame = gameView && gameView.style.display !== 'none' &&
    currentRoomId === roomId && currentGameState && currentGameState.roomId === roomId;
  currentRoomId = roomId;
  localStorage.setItem('conquer_active_room_id', roomId);
  if (status === 'WAITING') {
    currentWaitingRoomId = roomId;
    lastLobbyGameType = 'CONQUER';
    localStorage.setItem('conquer_last_game_type', 'CONQUER');
    if (gameView) gameView.style.display = 'none';
    if (lobbyView) lobbyView.style.display = 'block';
    if (homeGameSelectView) homeGameSelectView.style.display = 'none';
    if (sekaLobbySection) sekaLobbySection.style.display = 'none';
    if (conquerLobbySection) conquerLobbySection.style.display = 'block';
    refreshRoomsList();
    return;
  }
  isTemporarilyOut = false;
  activeGameReturnRoomId = null;
  hideActiveGameReturnBanner();
  if (homeGameSelectView) homeGameSelectView.style.display = 'none';
  if (sekaLobbySection) sekaLobbySection.style.display = 'none';
  if (conquerLobbySection) conquerLobbySection.style.display = 'none';
  if (lobbyView) lobbyView.style.display = 'none';
  if (!alreadyInSameGame) {
    switchToGameView();
  }
});

socket.on('active_room_expired', ({ roomId } = {}) => {
  const savedId = localStorage.getItem('conquer_active_room_id');
  if (!roomId || savedId === roomId) {
    localStorage.removeItem('conquer_active_room_id');
  }
  const inGameView = gameView && gameView.style.display !== 'none';
  if (inGameView) {
    if (roomId && currentRoomId && roomId !== currentRoomId) {
      return;
    }
    if (currentGameState && currentGameState.status === 'FINISHED') {
      return;
    }
    if (currentGameState && currentGameState.roomId && (!roomId || currentGameState.roomId !== roomId) &&
        (currentGameState.status === 'PLAYING' || currentGameState.status === 'CUTTING_JOKER')) {
      return;
    }
  }
  const wasWaitingOnStartupSplash = lobbyView && lobbyView.style.display === 'none' && !inGameView;
  currentRoomId = null;
  currentGameState = null;
  if (inGameView) {
    switchToLobbyView();
    return;
  }
  if (wasWaitingOnStartupSplash) {
    if (lobbyView) lobbyView.style.display = 'block';
    if (gameView) gameView.style.display = 'none';
    if (homeGameSelectView) homeGameSelectView.style.display = 'flex';
    if (sekaLobbySection) sekaLobbySection.style.display = 'none';
    if (conquerLobbySection) conquerLobbySection.style.display = 'none';
    document.documentElement.classList.remove('in-game');
    document.body.classList.remove('in-game');
  }
});

socket.on('wallet_update', (wallet) => {
  applyWalletUpdate(wallet);
  maybeShowRenamePromptModal();
});

socket.on('user_not_registered', () => {
  localStorage.removeItem('conquer_user_registered');
  localStorage.removeItem('conquer_user_name');
  localStorage.removeItem('conquer_user_phone');
  isUserRegistered = false;
  playerName = '';
  userPhone = '';
  currentUserBalance = 0;
  if (walletUserDisplay) walletUserDisplay.textContent = '';
  if (walletBalanceDisplay) walletBalanceDisplay.textContent = '0 ETB';
  const sNameDisp = document.getElementById('sekaPlayerNameDisplayVal');
  if (sNameDisp) sNameDisp.textContent = 'ተጫዋች';
  updateAuthUI();
  openRegistrationModal();
});

let boundSocketUserId = null;
let pendingJoinRoomId = null;
let lastConquerRoomsSig = '';
let lastSekaRoomsSig = '';
let lastDamaRoomsSig = '';
let isCreatingConquerRoom = false;
let isCreatingSekaRoom = false;
let isCreatingDamaRoom = false;

function bindUserSocketListeners() {
  if (!userId) return;
  if (boundSocketUserId && boundSocketUserId !== userId) {
    socket.off(`wallet_${boundSocketUserId}`);
    socket.off(`deposit_approved_${boundSocketUserId}`);
    socket.off(`deposit_rejected_${boundSocketUserId}`);
    socket.off(`withdraw_approved_${boundSocketUserId}`);
    socket.off(`withdraw_rejected_${boundSocketUserId}`);
  } else if (boundSocketUserId === userId) {
    return;
  }
  boundSocketUserId = userId;

  socket.on(`wallet_${userId}`, (wallet) => {
    applyWalletUpdate(wallet);
  });

  // Deposit approved notification
  socket.on(`deposit_approved_${userId}`, (data) => {
    showSortToast(`🎉 ${data.amount.toLocaleString()} ETB deposit ተረጋግጧል! ወደ balance ገብቷል!`);
    playWinSound();
    loadPendingDeposits();
  });

  // Deposit rejected notification
  socket.on(`deposit_rejected_${userId}`, (data) => {
    showSortToast(`❌ Deposit ተቀባይነት አላገኘም: ${data.reason || 'ምክንያት አልተገለጸም'}`);
    loadPendingDeposits();
  });

  // Withdraw approved notification
  socket.on(`withdraw_approved_${userId}`, (data) => {
    showSortToast(`💸 ${Number(data.amount).toLocaleString()} ETB Withdraw ተልኳል! (${data.method === 'cbe' ? 'CBE' : 'Telebirr'}: ${data.accountNumber})`);
    playWinSound();
    loadPendingWithdrawals();
  });

  // Withdraw rejected notification (refunded)
  socket.on(`withdraw_rejected_${userId}`, (data) => {
    showSortToast(`❌ Withdraw ውድቅ ተደርጓል (${Number(data.amount).toLocaleString()} ETB ወደ balance ተመልሷል): ${data.reason || ''}`);
    loadPendingWithdrawals();
  });
}
bindUserSocketListeners();

socket.on('error_msg', (msg) => {
  isDamaMovePending = false;
  isCreatingConquerRoom = false;
  isCreatingSekaRoom = false;
  isCreatingDamaRoom = false;
  if (pendingJoinRoomId) {
    if (currentRoomId === pendingJoinRoomId) currentRoomId = null;
    if (localStorage.getItem('conquer_active_room_id') === pendingJoinRoomId) {
      localStorage.removeItem('conquer_active_room_id');
    }
    pendingJoinRoomId = null;
    lastConquerRoomsSig = '';
    lastSekaRoomsSig = '';
    lastDamaRoomsSig = '';
    refreshVisibleLobbyRooms();
  }
  showSortToast(`⚠️ ${msg}`);
});

socket.on('room_expired', ({ roomId, message }) => {
  closeWaitingForOpponentModal();
  if (currentWaitingRoomId === roomId) currentWaitingRoomId = null;
  if (localStorage.getItem('conquer_active_room_id') === roomId) {
    localStorage.removeItem('conquer_active_room_id');
  }
  const inGameView = gameView && gameView.style.display !== 'none';
  const playingDifferentRoom = currentGameState && currentGameState.status === 'PLAYING' &&
    currentGameState.roomId && currentGameState.roomId !== roomId;
  // Only switch to lobby if the expired room is genuinely our current room (never hijack another game or free-bot launch)
  if (!playingDifferentRoom && (currentRoomId === roomId || (!currentRoomId && !inGameView))) {
    currentRoomId = null;
    showSortToast(message || '⏳ በ 60 ሰከንድ ውስጥ ተጋጣሚ ስላልገባ ጨዋታው ተሰርዟል! አሁን አዲስ ጨዋታ መፍጠር ይችላሉ።');
    switchToLobbyView();
  }
  refreshVisibleLobbyRooms();
});

let _lobbyRefreshDebounce = null;
function scheduleVisibleLobbyRefresh() {
  if (_lobbyRefreshDebounce) return;
  _lobbyRefreshDebounce = setTimeout(() => {
    _lobbyRefreshDebounce = null;
    refreshVisibleLobbyRooms();
  }, 250);
}

socket.on('rooms_updated', () => {
  scheduleVisibleLobbyRefresh();
});

function renderRecentWinners(list) {
  const arr = Array.isArray(list) ? list : [];
  const sekaEl = document.getElementById('sekaRecentWinnersList');
  const conquerEl = document.getElementById('conquerRecentWinnersList');
  const damaEl = document.getElementById('damaRecentWinnersList');

  const formatRows = (items) => {
    if (!items || items.length === 0) return '<div style="color: #64748b; font-size: 13px;">እስካሁን ያሸነፈ የለም</div>';
    return items.slice(0, 8).map(w => `
      <div style="display: flex; justify-content: space-between; align-items: center; padding: 7px 10px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; margin-bottom: 6px;">
        <span style="font-weight: 700; color: #0f172a;">🏆 ${escapeHtml(w.winnerName)}${w.isDouble ? ' <span style="display:inline-block;margin-left:4px;padding:1px 6px;font-size:11px;font-weight:800;border-radius:999px;background:#fef3c7;color:#b45309;border:1px solid #f59e0b;">🔥 2×</span>' : ''}</span>
        <span style="font-weight: 800; color: #059669;">+${(Number(w.netWin) || 0).toLocaleString()} ETB</span>
      </div>
    `).join('');
  };

  if (sekaEl) sekaEl.innerHTML = formatRows(arr.filter(w => w.gameType === 'SEKA'));
  if (conquerEl) conquerEl.innerHTML = formatRows(arr.filter(w => w.gameType === 'CONQUER'));
  if (damaEl) damaEl.innerHTML = formatRows(arr.filter(w => w.gameType === 'DAMA'));
}

async function loadRecentWinners() {
  try {
    const res = await fetch('/api/recent-winners');
    if (res.ok) {
      const data = await res.json();
      renderRecentWinners(data);
    }
  } catch (e) { }
}
loadRecentWinners();

socket.on('recent_winners_updated', (list) => {
  renderRecentWinners(list);
});

const LOBBY_STAKE_CHIPS_CONFIG = {
  seka: { key: 'sekaByStake', inputId: 'sekaStakeInput' },
  conquer: { key: 'conquerByStake', inputId: 'stakeInput' },
  dama: { key: 'damaByStake', inputId: 'damaStakeInput' }
};

function renderOnlinePlayers(data) {
  if (!data) return;

  // Clear previously injected dynamic custom-stake chips before reconciling
  document.querySelectorAll('.stake-chip[data-dynamic-stake="1"]').forEach(el => el.remove());

  for (const [game, cfg] of Object.entries(LOBBY_STAKE_CHIPS_CONFIG)) {
    const map = data[cfg.key] || {};
    const staticChips = Array.from(document.querySelectorAll(`.stake-chip[data-game="${game}"][data-stake]`));
    const staticStakes = new Set();

    for (const chip of staticChips) {
      const stake = chip.getAttribute('data-stake');
      staticStakes.add(String(stake));
      const badge = chip.querySelector('.stake-live-badge');
      if (!badge) continue;

      const count = Number(map[stake] || 0);
      if (count > 0) {
        badge.textContent = `🟢 ${count}`;
        badge.style.display = 'inline-block';
      } else {
        badge.textContent = '';
        badge.style.display = 'none';
      }
    }

    // Dynamically render active non-preset stakes (e.g. 30, 75, 200 ETB) alongside preset chips
    const container = staticChips[0] ? staticChips[0].parentElement : null;
    if (!container) continue;

    const customStakes = Object.keys(map)
      .filter(s => Number(map[s]) > 0 && Number(s) > 0 && !staticStakes.has(String(Number(s))))
      .sort((a, b) => Number(a) - Number(b));

    for (const stakeKey of customStakes) {
      const stakeNum = Number(stakeKey);
      const count = Number(map[stakeKey] || 0);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'stake-chip';
      btn.setAttribute('data-game', game);
      btn.setAttribute('data-stake', String(stakeNum));
      btn.setAttribute('data-dynamic-stake', '1');
      btn.textContent = `${stakeNum.toLocaleString()} ETB`;

      const badge = document.createElement('span');
      badge.className = 'stake-live-badge';
      badge.textContent = `🟢 ${count}`;
      badge.style.display = 'inline-block';
      btn.appendChild(badge);

      btn.addEventListener('click', () => {
        const input = document.getElementById(cfg.inputId);
        if (input) input.value = stakeNum;
      });
      container.appendChild(btn);
    }
  }
}

async function loadOnlinePlayers() {
  try {
    const res = await fetch('/api/online-players');
    if (res.ok) {
      const data = await res.json();
      renderOnlinePlayers(data);
    }
  } catch (e) { }
}
loadOnlinePlayers();

socket.on('online_players_updated', (data) => {
  renderOnlinePlayers(data);
});

socket.on('player_timed_out', ({ roomId, winnerName, loserName, message }) => {
  if (roomId && currentRoomId && roomId !== currentRoomId) return;
  hideActiveGameReturnBanner();
  const isDamaGame = (currentGameState && currentGameState.gameType === 'DAMA') || (message && message.includes('ጠጠር'));
  if (isDamaGame) {
    if (loserName && playerName && loserName === playerName) {
      showSortToast(`❌ በ 60 ሰከንድ ውስጥ ጠጠር ስላላንቀሳቀስክ ተሸንፈሃል! (${winnerName || 'ተጋጣሚ'} አሸነፈ)`);
    } else if (winnerName && playerName && winnerName === playerName) {
      showSortToast(`🏆 አሸንፈሃል! ${loserName || 'ተጋጣሚ'} በ 60 ሰከንድ ውስጥ ጠጠር ስላላንቀሳቀሰ አሸነፍክ!`);
    } else {
      showSortToast(message || '⏰ ተጫዋች በ 1 ደቂቃ ውስጥ ጠጠር ስላላንቀሳቀሰ ተሸንፏል!');
    }
    return;
  }
  if (loserName && playerName && loserName === playerName) {
    showSortToast(`❌ በ 60 ሰከንድ ውስጥ ካርታ ስላልጣልክ ተሸንፈሃል! (${winnerName || 'ተጋጣሚ'} አሸነፈ)`);
  } else if (winnerName && playerName && winnerName === playerName) {
    showSortToast(`🏆 አሸንፈሃል! ${loserName || 'ተጋጣሚ'} በ 60 ሰከንድ ውስጥ ካርታ ስላልጣለ አሸነፍክ!`);
  } else {
    showSortToast(message || '⏰ ተጫዋች በ 1 ደቂቃ ውስጥ ካርታ ስላልጣለ ተሸንፏል!');
  }
});

socket.on('player_abandoned', ({ roomId, winnerName, loserName, message }) => {
  if (roomId && currentRoomId && roomId !== currentRoomId) return;
  hideActiveGameReturnBanner();
  if (loserName && playerName && loserName === playerName) {
    showSortToast(`❌ በ 60 ሰከንድ ውስጥ ስላልተመለስክ ተሸንፈሃል! (${winnerName || 'ተጋጣሚ'} አሸነፈ)`);
  } else if (winnerName && playerName && winnerName === playerName) {
    showSortToast(`🏆 አሸንፈሃል! ${loserName || 'ተጋጣሚ'} በ 60 ሰከንድ ውስጥ ስላልተመለሰ አሸነፍክ!`);
  } else {
    showSortToast(message || '❌ ተጫዋች በ 1 ደቂቃ ውስጥ ስላልተመለሰ ተሸንፏል!');
  }
});

socket.on('deck_reshuffled', ({ message }) => {
  showSortToast(message || '🔄 ዴኩ አልቋል! መሬት ላይ ያሉት ካርታዎች እየተበወዙ ነው...');
  playDrawSound();
  const stockTop = document.getElementById('stockDeckTopCard');
  if (stockTop) {
    stockTop.classList.remove('reshuffling');
    void stockTop.offsetWidth;
    stockTop.classList.add('reshuffling');
    setTimeout(() => stockTop.classList.remove('reshuffling'), 1600);
  }
});

socket.on('player_eliminated', ({ roomId, loserId, loserName, message }) => {
  if (roomId && currentRoomId && roomId !== currentRoomId) return;
  const isMe = (loserId && loserId === userId) || (!loserId && loserName && playerName && loserName === playerName);
  if (isMe) {
    localStorage.removeItem('conquer_active_room_id');
    isTemporarilyOut = false;
    activeGameReturnRoomId = null;
    hideActiveGameReturnBanner();
    showSortToast('❌ ከጨዋታው ተሸንፈህ ወጥተሃል! ቀሪዎቹ ተጫዋቾች ይቀጥላሉ!');
  } else {
    showSortToast(message || `❌ ${loserName || 'ተጫዋች'} ተሸንፎ ወጥቷል! ቀሪዎቹ ተጫዋቾች ይቀጥላሉ!`);
  }
});

socket.on('room_created', ({ roomId }) => {
  isCreatingConquerRoom = false;
  hideActiveGameReturnBanner();
  currentRoomId = roomId;
  currentWaitingRoomId = roomId;
  localStorage.setItem('conquer_active_room_id', roomId);
  playCardSound();
  showSortToast('⏳ ጨዋታ ተፈጥሯል! ተጋጣሚ እየተጠበቀ ነው...');
  refreshRoomsList();
});

// Real-Time Game State Sync (Conquer)
socket.on('game_state', (state) => {
  if (!state || state.status === 'EXPIRED') return;
  if (String(state.roomId || '').includes('bot') && currentRoomId && state.roomId !== currentRoomId && !String(currentRoomId).includes('bot')) return;
  if (state.roomId !== currentRoomId) {
    playerOrderedCardIds = [];
    currentRoomId = state.roomId;
    // New room → reset any stale leave-state from previous game
    isTemporarilyOut = false;
    activeGameReturnRoomId = null;
    hideActiveGameReturnBanner();
  }
  if (pendingJoinRoomId === state.roomId) pendingJoinRoomId = null;
  if (state.status === 'PLAYING' || state.status === 'CUTTING_JOKER') {
    closeWaitingForOpponentModal();
  }

  if (state.status === 'WAITING') {
    localStorage.setItem('conquer_active_room_id', state.roomId);
    refreshRoomsList();
    return;
  }

  const iAmEliminated = Array.isArray(state.eliminatedPlayers) && state.eliminatedPlayers.includes(userId);
  const isBotRoom = String(state.roomId || '').includes('bot');
  if ((state.status === 'PLAYING' || state.status === 'CUTTING_JOKER') && !iAmEliminated && !isBotRoom) {
    localStorage.setItem('conquer_active_room_id', state.roomId);
  } else if (state.status === 'FINISHED' || state.status === 'EXPIRED' || iAmEliminated) {
    localStorage.removeItem('conquer_active_room_id');
  }

  // Check if player intentionally left the table temporarily via leave button
  const userIsTemporarilyAway = isTemporarilyOut || (activeGameReturnRoomId === state.roomId);

  if (state.status === 'PLAYING' || state.status === 'CUTTING_JOKER') {
    if (userIsTemporarilyAway) {
      // Player is away — show/update return banner, don't switch to game view
      const deadline = state.temporarilyLeft && state.temporarilyLeft[userId]
        ? state.temporarilyLeft[userId].deadline
        : (Date.now() + 60 * 1000);
      showActiveGameReturnBanner(state.roomId, deadline, 'CONQUER');
    } else {
      hideActiveGameReturnBanner();
      if (homeGameSelectView) homeGameSelectView.style.display = 'none';
      if (sekaLobbySection) sekaLobbySection.style.display = 'none';
      if (conquerLobbySection) conquerLobbySection.style.display = 'none';
      if (damaLobbySection) damaLobbySection.style.display = 'none';
      if (lobbyView) lobbyView.style.display = 'none';
      if (gameView && gameView.style.display === 'none') {
        switchToGameView();
      }
    }
  }

  if (state.status === 'FINISHED') {
    isTemporarilyOut = false;
    activeGameReturnRoomId = null;
    hideActiveGameReturnBanner();
  }

  if (state.status === 'PLAYING' && state.myHand) {
    state.myHand = syncHandPreservingOrder(state.myHand);
  }
  currentGameState = state;
  renderGame(state);
});

// -------------------------------------------------------------
// WAITING FOR OPPONENT / SEARCHING FOR PLAYERS MODAL LOGIC
// -------------------------------------------------------------
let waitingCountdownTimer = null;
let currentWaitingRoomId = null;

function showWaitingForOpponentModal(roomId, expiresAt, stakeAmount, expiresIn) {
  currentWaitingRoomId = roomId;
  localStorage.setItem('conquer_active_room_id', roomId);
  const modal = document.getElementById('waitingForOpponentModal');
  const tableIdEl = document.getElementById('waitingTableId');
  const stakeEl = document.getElementById('waitingTableStake');
  const countdownEl = document.getElementById('waitingCountdownText');

  if (tableIdEl) tableIdEl.textContent = '#' + roomId.replace(/^seka_/, '');
  if (stakeEl && stakeAmount) stakeEl.textContent = stakeAmount + ' ETB';
  if (modal) modal.style.display = 'flex';

  if (waitingCountdownTimer) clearInterval(waitingCountdownTimer);
  const durationMs = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn * 1000 : 60 * 1000;
  const targetEnd = Date.now() + durationMs;

  function updateTimer() {
    const remaining = Math.max(0, Math.round((targetEnd - Date.now()) / 1000));
    if (countdownEl) countdownEl.textContent = `⏳ ${remaining}s ይቀራል`;
    if (remaining <= 0) {
      clearInterval(waitingCountdownTimer);
      waitingCountdownTimer = null;
      const expiredRoomId = currentWaitingRoomId;
      closeWaitingForOpponentModal();
      localStorage.removeItem('conquer_active_room_id');
      showSortToast('⏳ በ 60 ሰከንድ ውስጥ ተጋጣሚ ስላልገባ የሴካ ጨዋታው ተሰርዟል! አሁን አዲስ ጨዋታ መፍጠር ይችላሉ።');
      if (expiredRoomId) {
        socket.emit('leave_seka_room', { roomId: expiredRoomId, userId });
      }
      refreshSekaRoomsList();
    }
  }
  updateTimer();
  waitingCountdownTimer = setInterval(updateTimer, 1000);
}

function closeWaitingForOpponentModal() {
  if (waitingCountdownTimer) {
    clearInterval(waitingCountdownTimer);
    waitingCountdownTimer = null;
  }
  currentWaitingRoomId = null;
  const modal = document.getElementById('waitingForOpponentModal');
  if (modal) modal.style.display = 'none';
}

const cancelWaitingRoomBtn = document.getElementById('cancelWaitingRoomBtn');
if (cancelWaitingRoomBtn) {
  cancelWaitingRoomBtn.addEventListener('click', () => {
    if (currentWaitingRoomId) {
      socket.emit('leave_seka_room', { roomId: currentWaitingRoomId, userId });
      socket.emit('leave_room', { roomId: currentWaitingRoomId, userId });
    }
    closeWaitingForOpponentModal();
    localStorage.removeItem('conquer_active_room_id');
    currentWaitingRoomId = null;
    currentRoomId = null;
    playCardSound();
    showSortToast('ጠረጴዛው ተሰርዟል፤ አዲስ ጨዋታ መፍጠር ይችላሉ');
    refreshSekaRoomsList();
    refreshRoomsList();
  });
}

// Real-Time Game State Sync (Seka)
socket.on('seka_room_created', ({ roomId, expiresAt, isBot, stakeAmount }) => {
  isCreatingSekaRoom = false;
  hideActiveGameReturnBanner();
  currentRoomId = roomId;
  if (!isBot && !String(roomId || '').includes('bot')) {
    localStorage.setItem('conquer_active_room_id', roomId);
  } else {
    localStorage.removeItem('conquer_active_room_id');
  }
  if (isBot) {
    switchToGameView();
  } else {
    currentWaitingRoomId = roomId;
    playCardSound();
    showSortToast('⏳ ጨዋታ ተፈጥሯል! ተጋጣሚ እየተጠበቀ ነው...');
    refreshSekaRoomsList();
  }
});

socket.on('seka_game_state', (state) => {
  if (!state || state.status === 'EXPIRED') return;
  if (String(state.roomId || '').includes('bot') && currentRoomId && state.roomId !== currentRoomId && !String(currentRoomId).includes('bot')) return;
  if (state.roomId !== currentRoomId) {
    playerOrderedCardIds = [];
    currentRoomId = state.roomId;
    isTemporarilyOut = false;
    activeGameReturnRoomId = null;
    hideActiveGameReturnBanner();
  }
  if (pendingJoinRoomId === state.roomId) pendingJoinRoomId = null;
  if (state.status === 'WAITING') {
    localStorage.setItem('conquer_active_room_id', state.roomId);
    refreshSekaRoomsList();
    return;
  }
  const iAmEliminated = Array.isArray(state.eliminatedPlayers) && state.eliminatedPlayers.includes(userId);
  const isBotRoom = String(state.roomId || '').includes('bot');
  if (state.status === 'PLAYING' && !iAmEliminated && !isBotRoom) {
    localStorage.setItem('conquer_active_room_id', state.roomId);
  } else if (state.status === 'FINISHED' || state.status === 'EXPIRED' || iAmEliminated) {
    localStorage.removeItem('conquer_active_room_id');
  }

  // Check if player intentionally left the table temporarily via leave button
  const userIsTemporarilyAway = isTemporarilyOut || (activeGameReturnRoomId === state.roomId);

  // The game ONLY starts when status becomes PLAYING!
  if (state.status === 'PLAYING') {
    closeWaitingForOpponentModal();
    if (userIsTemporarilyAway) {
      const deadline = state.temporarilyLeft && state.temporarilyLeft[userId]
        ? state.temporarilyLeft[userId].deadline
        : (Date.now() + 60 * 1000);
      showActiveGameReturnBanner(state.roomId, deadline, 'SEKA');
    } else {
      hideActiveGameReturnBanner();
      if (homeGameSelectView) homeGameSelectView.style.display = 'none';
      if (sekaLobbySection) sekaLobbySection.style.display = 'none';
      if (lobbyView) lobbyView.style.display = 'none';
      if (gameView.style.display === 'none') {
        switchToGameView();
      }
    }
  }

  if (state.status === 'FINISHED') {
    isTemporarilyOut = false;
    hideActiveGameReturnBanner();
  }

  if (state.status === 'PLAYING' && state.myHand) {
    state.myHand = syncHandPreservingOrder(state.myHand);
  }
  currentGameState = state;
  renderGame(state);
});

// Real-Time Game State Sync (Dama)
let selectedDamaSquare = null;
let isDamaEfetaMode = false;
let isDamaMovePending = false;
let damaDragStartSq = null;
let damaSuppressNextClick = false;
let pendingDamaAnimMove = null;

const damaEfetaBtn = document.getElementById('damaEfetaBtn');
if (damaEfetaBtn) {
  damaEfetaBtn.addEventListener('click', () => {
    if (!currentGameState || currentGameState.gameType !== 'DAMA' || currentGameState.status !== 'PLAYING' || !currentGameState.isMyTurn) return;
    isDamaEfetaMode = !isDamaEfetaMode;
    selectedDamaSquare = null;
    playCardSound();
    renderDamaBoard(currentGameState);
  });
}

socket.on('dama_room_created', ({ roomId, isBot }) => {
  isCreatingDamaRoom = false;
  hideActiveGameReturnBanner();
  currentRoomId = roomId;
  selectedDamaSquare = null;
  isDamaEfetaMode = false;
  if (!isBot && !String(roomId || '').includes('bot')) {
    localStorage.setItem('conquer_active_room_id', roomId);
  } else {
    localStorage.removeItem('conquer_active_room_id');
  }
  if (isBot) {
    switchToGameView();
  } else {
    currentWaitingRoomId = roomId;
    playCardSound();
    showSortToast('⏳ የዳማ ጨዋታ ተፈጥሯል! ተጋጣሚ እየተጠበቀ ነው...');
    refreshDamaRoomsList();
  }
});

socket.on('dama_efeta_hit', ({ message }) => {
  showSortToast(message || '🖐️ እፈታ! ጠጠር ተነስቷል!');
  playCardSound();
});

socket.on('dama_reconnect_success', ({ roomId, status }) => {
  const alreadyInSameGame = gameView && gameView.style.display !== 'none' &&
    currentRoomId === roomId && currentGameState && currentGameState.roomId === roomId;
  currentRoomId = roomId;
  localStorage.setItem('conquer_active_room_id', roomId);
  if (status === 'WAITING') {
    currentWaitingRoomId = roomId;
    lastLobbyGameType = 'DAMA';
    localStorage.setItem('conquer_last_game_type', 'DAMA');
    if (gameView) gameView.style.display = 'none';
    if (lobbyView) lobbyView.style.display = 'block';
    if (homeGameSelectView) homeGameSelectView.style.display = 'none';
    if (sekaLobbySection) sekaLobbySection.style.display = 'none';
    if (conquerLobbySection) conquerLobbySection.style.display = 'none';
    if (damaLobbySection) damaLobbySection.style.display = 'block';
    refreshDamaRoomsList();
    return;
  }
  isTemporarilyOut = false;
  activeGameReturnRoomId = null;
  hideActiveGameReturnBanner();
  if (homeGameSelectView) homeGameSelectView.style.display = 'none';
  if (sekaLobbySection) sekaLobbySection.style.display = 'none';
  if (conquerLobbySection) conquerLobbySection.style.display = 'none';
  if (damaLobbySection) damaLobbySection.style.display = 'none';
  if (lobbyView) lobbyView.style.display = 'none';
  if (!alreadyInSameGame) {
    switchToGameView();
  }
});

socket.on('dama_game_state', (state) => {
  if (!state || state.status === 'EXPIRED') return;
  if (String(state.roomId || '').includes('bot') && currentRoomId && state.roomId !== currentRoomId && !String(currentRoomId).includes('bot')) return;
  if (state.roomId !== currentRoomId) {
    selectedDamaSquare = null;
    isDamaEfetaMode = false;
    currentRoomId = state.roomId;
    isTemporarilyOut = false;
    activeGameReturnRoomId = null;
    hideActiveGameReturnBanner();
  }
  if (pendingJoinRoomId === state.roomId) pendingJoinRoomId = null;
  if (state.status === 'WAITING') {
    localStorage.setItem('conquer_active_room_id', state.roomId);
    refreshDamaRoomsList();
    return;
  }
  const iAmEliminated = Array.isArray(state.eliminatedPlayers) && state.eliminatedPlayers.includes(userId);
  const isBotRoom = String(state.roomId || '').includes('bot');
  if (state.status === 'PLAYING' && !iAmEliminated && !isBotRoom) {
    localStorage.setItem('conquer_active_room_id', state.roomId);
  } else if (state.status === 'FINISHED' || state.status === 'EXPIRED' || iAmEliminated) {
    localStorage.removeItem('conquer_active_room_id');
  }

  const userIsTemporarilyAway = isTemporarilyOut || (activeGameReturnRoomId === state.roomId);
  if (state.status === 'PLAYING') {
    closeWaitingForOpponentModal();
    if (userIsTemporarilyAway) {
      const deadline = state.temporarilyLeft && state.temporarilyLeft[userId]
        ? state.temporarilyLeft[userId].deadline
        : (Date.now() + 60 * 1000);
      showActiveGameReturnBanner(state.roomId, deadline, 'DAMA');
    } else {
      hideActiveGameReturnBanner();
      if (homeGameSelectView) homeGameSelectView.style.display = 'none';
      if (sekaLobbySection) sekaLobbySection.style.display = 'none';
      if (conquerLobbySection) conquerLobbySection.style.display = 'none';
      if (damaLobbySection) damaLobbySection.style.display = 'none';
      if (lobbyView) lobbyView.style.display = 'none';
      if (gameView.style.display === 'none') {
        switchToGameView();
      }
    }
  }

  isDamaMovePending = false;
  if (state.status === 'FINISHED') {
    isTemporarilyOut = false;
    selectedDamaSquare = null;
    isDamaEfetaMode = false;
    hideActiveGameReturnBanner();
  }

  const prevLast = currentGameState && currentGameState.lastMove;
  const nextLast = state.lastMove;
  const moveChanged = nextLast && (!prevLast ||
    prevLast.from?.r !== nextLast.from?.r ||
    prevLast.from?.c !== nextLast.from?.c ||
    prevLast.to?.r !== nextLast.to?.r ||
    prevLast.to?.c !== nextLast.to?.c ||
    prevLast.by !== nextLast.by);

  if (!state.isMyTurn || moveChanged) {
    selectedDamaSquare = null;
    isDamaEfetaMode = false;
  }
  if (moveChanged) {
    pendingDamaAnimMove = nextLast;
  }

  currentGameState = state;
  renderGame(state);
});

// Game Selector (Home Page: Conquer vs Seka vs Dama)
let lastLobbyGameType = localStorage.getItem('conquer_last_game_type') || 'SEKA';
const homeGameSelectView = document.getElementById('homeGameSelectView');
const homeConquerBtn = document.getElementById('homeConquerBtn');
const homeSekaBtn = document.getElementById('homeSekaBtn');
const homeDamaBtn = document.getElementById('homeDamaBtn');
const backToHomeBtn = document.getElementById('backToHomeBtn');
const backFromConquerBtn = document.getElementById('backFromConquerBtn');
const backFromDamaBtn = document.getElementById('backFromDamaBtn');
const sekaLobbySection = document.getElementById('sekaLobbySection');
const conquerLobbySection = document.getElementById('conquerLobbySection');
const damaLobbySection = document.getElementById('damaLobbySection');
const createSekaRoomBtn = document.getElementById('createSekaRoomBtn');
const playSekaBotBtn = document.getElementById('playSekaBotBtn');
const createDamaRoomBtn = document.getElementById('createDamaRoomBtn');
const playDamaBotBtn = document.getElementById('playDamaBotBtn');
const conquerComingSoonModal = document.getElementById('conquerComingSoonModal');
const goToSekaFromModalBtn = document.getElementById('goToSekaFromModalBtn');
const closeConquerModalBtn = document.getElementById('closeConquerModalBtn');

// If there's an active room saved in localStorage, suppress home view to prevent flicker while reconnecting
if (localStorage.getItem('conquer_active_room_id')) {
  if (homeGameSelectView) homeGameSelectView.style.display = 'none';
  if (sekaLobbySection) sekaLobbySection.style.display = 'none';
  if (conquerLobbySection) conquerLobbySection.style.display = 'none';
  if (damaLobbySection) damaLobbySection.style.display = 'none';
  if (lobbyView) lobbyView.style.display = 'none';

  // Safety fallback: if reconnect doesn't respond within 10 seconds, restore lobby
  setTimeout(() => {
    if (lobbyView && lobbyView.style.display === 'none' && (!gameView || gameView.style.display === 'none')) {
      localStorage.removeItem('conquer_active_room_id');
      currentRoomId = null;
      lobbyView.style.display = 'block';
      if (homeGameSelectView) homeGameSelectView.style.display = 'flex';
      document.documentElement.classList.remove('in-game');
      document.body.classList.remove('in-game');
      if (socket && socket.connected && userId) {
        socket.emit('reconnect_active_game', { roomId: null, userId });
      }
    }
  }, 10000);
}

if (homeSekaBtn) {
  homeSekaBtn.addEventListener('click', () => {
    playCardSound();
    if (!requireAuth('⚠️ ሴካ ለመጫወት እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
      return;
    }
    lastLobbyGameType = 'SEKA';
    localStorage.setItem('conquer_last_game_type', 'SEKA');
    if (homeGameSelectView) homeGameSelectView.style.display = 'none';
    if (conquerLobbySection) conquerLobbySection.style.display = 'none';
    if (damaLobbySection) damaLobbySection.style.display = 'none';
    if (sekaLobbySection) sekaLobbySection.style.display = 'block';
    refreshSekaRoomsList();
  });
}

if (homeConquerBtn) {
  homeConquerBtn.addEventListener('click', () => {
    playCardSound();
    if (!requireAuth('⚠️ ኮንከር ለመጫወት እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
      return;
    }
    lastLobbyGameType = 'CONQUER';
    localStorage.setItem('conquer_last_game_type', 'CONQUER');
    const cNameDisplay = document.getElementById('conquerPlayerNameDisplayVal');
    if (cNameDisplay) cNameDisplay.textContent = playerName || 'ተጫዋች';
    if (homeGameSelectView) homeGameSelectView.style.display = 'none';
    if (sekaLobbySection) sekaLobbySection.style.display = 'none';
    if (damaLobbySection) damaLobbySection.style.display = 'none';
    if (conquerLobbySection) conquerLobbySection.style.display = 'block';
    refreshRoomsList();
  });
}

if (homeDamaBtn) {
  homeDamaBtn.addEventListener('click', () => {
    playCardSound();
    if (!requireAuth('⚠️ ዳማ ለመጫወት እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
      return;
    }
    lastLobbyGameType = 'DAMA';
    localStorage.setItem('conquer_last_game_type', 'DAMA');
    if (homeGameSelectView) homeGameSelectView.style.display = 'none';
    if (sekaLobbySection) sekaLobbySection.style.display = 'none';
    if (conquerLobbySection) conquerLobbySection.style.display = 'none';
    if (damaLobbySection) damaLobbySection.style.display = 'block';
    refreshDamaRoomsList();
  });
}

if (backFromConquerBtn) {
  backFromConquerBtn.addEventListener('click', () => {
    playCardSound();
    if (conquerLobbySection) conquerLobbySection.style.display = 'none';
    if (homeGameSelectView) homeGameSelectView.style.display = 'flex';
  });
}

if (backFromDamaBtn) {
  backFromDamaBtn.addEventListener('click', () => {
    playCardSound();
    if (damaLobbySection) damaLobbySection.style.display = 'none';
    if (homeGameSelectView) homeGameSelectView.style.display = 'flex';
  });
}

if (createDamaRoomBtn) {
  createDamaRoomBtn.addEventListener('click', () => {
    if (isCreatingDamaRoom) return;
    if (!requireAuth('⚠️ ጨዋታ ለመፍጠር እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) return;
    const dStakeInput = document.getElementById('damaStakeInput');
    const stakeAmount = dStakeInput ? Math.floor(Number(dStakeInput.value) || 0) : 10;
    if (stakeAmount < 10) {
      showSortToast('⚠️ ዝቅተኛው የውርርድ መጠን 10 ብር ነው!');
      if (dStakeInput) dStakeInput.focus();
      return;
    }
    if (currentUserBalance < stakeAmount) {
      showSortToast(`⚠️ በቂ balance የለዎትም! ያለዎት ሂሳብ ${currentUserBalance.toLocaleString()} ETB ሲሆን የውርርድ መጠኑ ${stakeAmount.toLocaleString()} ETB ነው።`);
      openDepositModal();
      return;
    }
    lastLobbyGameType = 'DAMA';
    localStorage.setItem('conquer_last_game_type', 'DAMA');
    const dModeEl = document.getElementById('damaModeSelect');
    const damaMode = dModeEl ? dModeEl.value : 'egregna';
    isCreatingDamaRoom = true;
    setTimeout(() => { isCreatingDamaRoom = false; }, 2000);
    playCardSound();
    socket.emit('create_dama_room', { userId, name: playerName || 'ተጫዋች', stakeAmount, damaMode });
  });
}

if (playDamaBotBtn) {
  playDamaBotBtn.addEventListener('click', () => {
    lastLobbyGameType = 'DAMA';
    localStorage.setItem('conquer_last_game_type', 'DAMA');
    localStorage.removeItem('conquer_active_room_id');
    currentRoomId = null;
    const dModeEl = document.getElementById('damaModeSelect');
    const damaMode = dModeEl ? dModeEl.value : 'egregna';
    playCardSound();
    socket.emit('play_dama_bot', { userId, name: playerName || 'ተጫዋች', damaMode });
    switchToGameView();
  });
}

if (closeConquerModalBtn && conquerComingSoonModal) {
  closeConquerModalBtn.addEventListener('click', () => {
    conquerComingSoonModal.style.display = 'none';
  });
}

if (goToSekaFromModalBtn && conquerComingSoonModal) {
  goToSekaFromModalBtn.addEventListener('click', () => {
    conquerComingSoonModal.style.display = 'none';
    if (!requireAuth('⚠️ ሴካ ለመጫወት እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
      return;
    }
    if (homeGameSelectView) homeGameSelectView.style.display = 'none';
    if (sekaLobbySection) sekaLobbySection.style.display = 'block';
    refreshSekaRoomsList();
  });
}

if (backToHomeBtn) {
  backToHomeBtn.addEventListener('click', () => {
    playCardSound();
    if (sekaLobbySection) sekaLobbySection.style.display = 'none';
    if (homeGameSelectView) homeGameSelectView.style.display = 'flex';
  });
}

function getSekaStakeAmount() {
  const inputEl = document.getElementById('sekaStakeInput');
  const selectEl = document.getElementById('sekaStakeSelect');
  let val = 10;
  if (inputEl && inputEl.value !== '') {
    val = Number(inputEl.value);
  } else if (selectEl && selectEl.value !== '') {
    val = Number(selectEl.value);
  }
  return isNaN(val) ? 0 : Math.floor(val);
}

// Create Seka Room
if (createSekaRoomBtn) {
  createSekaRoomBtn.addEventListener('click', () => {
    if (isCreatingSekaRoom) return;
    if (!requireAuth('⚠️ ጨዋታ ለመፍጠር እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
      return;
    }
    const stakeAmount = getSekaStakeAmount();
    if (stakeAmount < 10) {
      showSortToast('⚠️ ዝቅተኛው የውርርድ መጠን 10 ብር ነው!');
      const inputEl = document.getElementById('sekaStakeInput');
      if (inputEl) inputEl.focus();
      return;
    }
    const sekaPlayersSelect = document.getElementById('sekaPlayersSelect');
    const sekaJokerDoubleToggle = document.getElementById('sekaJokerDoubleToggle');
    const jokerDouble = !!(sekaJokerDoubleToggle && sekaJokerDoubleToggle.checked);
    const requiredBalance = jokerDouble ? stakeAmount * 2 : stakeAmount;

    // Check balance (2x required if Joker Double is ON)
    if (currentUserBalance < requiredBalance) {
      showSortToast(jokerDouble
        ? `⚠️ በቂ balance የለዎትም! ጆከር ለመሬት ON ስለሆነ ቢያንስ 2× (${requiredBalance.toLocaleString()} ETB) ያስፈልጋል፤ ያለዎት ሂሳብ ${currentUserBalance.toLocaleString()} ETB ነው።`
        : `⚠️ በቂ balance የለዎትም! ያለዎት ሂሳብ ${currentUserBalance.toLocaleString()} ETB ሲሆን የውርርድ መጠኑ ${stakeAmount.toLocaleString()} ETB ነው። እባክዎ መጀመሪያ Deposit ያድርጉ ወይም አነስ ያለ ውርርድ ይምረጡ።`);
      openDepositModal();
      return;
    }

    const sName = playerName || 'ተጫዋች';
    const maxPlayers = sekaPlayersSelect ? (Number(sekaPlayersSelect.value) === 3 ? 3 : 2) : 2;
    isCreatingSekaRoom = true;
    setTimeout(() => { isCreatingSekaRoom = false; }, 2000);
    playCardSound();
    socket.emit('create_seka_room', { userId, name: sName, stakeAmount, maxPlayers, jokerDouble });
  });
}

// Play Seka vs Bot (Free Practice - no balance deducted or added)
if (playSekaBotBtn) {
  playSekaBotBtn.addEventListener('click', () => {
    const sName = playerName || 'ተጫዋች';
    localStorage.removeItem('conquer_active_room_id');
    currentRoomId = null;
    playCardSound();
    socket.emit('play_seka_bot', { userId, name: sName, stakeAmount: 0 });
  });
}

// -------------------------------------------------------------
// DEPOSIT MODAL LOGIC
// -------------------------------------------------------------
const depositModal = document.getElementById('depositModal');
const closeDepositModalBtn = document.getElementById('closeDepositModalBtn');
const headerBalanceClick = document.getElementById('headerBalanceClick');
const depositModalBalanceDisplay = document.getElementById('depositModalBalanceDisplay');
const confirmDepositBtn = document.getElementById('confirmDepositBtn');
const depositBtnText = document.getElementById('depositBtnText');
const depositPhoneVal = document.getElementById('depositPhoneVal');
const depositAccountNameVal = document.getElementById('depositAccountNameVal');
const depositInstructions = document.getElementById('depositInstructions');
const depositErrorMsg = document.getElementById('depositErrorMsg');
const depositSmsInput = document.getElementById('depositSmsInput');
const depositParsedPreview = document.getElementById('depositParsedPreview');
const parsedAmountDisplay = document.getElementById('parsedAmountDisplay');
const parsedTxnDisplay = document.getElementById('parsedTxnDisplay');
const depositPendingList = document.getElementById('depositPendingList');
const depositPendingItems = document.getElementById('depositPendingItems');

let selectedDepositMethod = 'telebirr';
let parsedDepositAmount = 0;
let parsedDepositTxnId = '';

const DEPOSIT_METHODS = {
  telebirr: {
    name: 'Telebirr',
    phone: '0960995213',
    accountName: 'Wendosen',
    instruction: '<div style="font-weight: 800; color: #166534; margin-bottom: 4px;">📌 እንዴት ዲፖዚት ማድረግ ይቻላል?</div><div>1️⃣ <strong>0960995213</strong>-ን ኮፒ አድርገው በቴሌብር የፈለጉትን ብር (ቢያንስ 10 ETB) ይላኩ።</div><div>2️⃣ ቴሌብር የላከልዎትን <strong>ሙሉ SMS መልዕክት</strong> Copy አድርገው ከታች <strong>«📋 ለጥፍ»</strong> ይጫኑ — ሲስተሙ ብሩን እና Transaction ID-ውን በራሱ ያወጣዋል።</div><div>3️⃣ <strong>«አስገባ»</strong> ይጫኑ — Admin ሲያረጋግጥ Balance-ዎ ወዲያው ይጨመራል።</div>'
  }
};

function parseTelebirrSms(rawText) {
  const text = (rawText || '').trim();
  if (!text) return { amount: 0, transactionId: '' };

  let amount = 0;
  let transactionId = '';

  // Remove balance portion so we never accidentally grab the remaining balance instead of transferred amount
  const beforeBalance = text.split(/(?:your\s+current|current\s+e-?money|account\s+balance|ቀሪ\s*ሂሳብ)/i)[0] || text;

  // 1) Extract Amount
  const amountPatterns = [
    /(?:transferred|paid|sent|deposited)\s+(?:ETB|Birr)\s*([\d,]+(?:\.\d{1,2})?)/i,
    /(?:transferred|paid|sent|deposited)\s+([\d,]+(?:\.\d{1,2})?)\s*(?:ETB|Birr)/i,
    /([\d,]+(?:\.\d{1,2})?)\s*ብር\s*(?:በተሳካ|ልከዋል|ከፍለዋል|ተልኳል)/i,
    /(?:ETB|Birr)\s*([\d,]+(?:\.\d{1,2})?)/i,
    /([\d,]+(?:\.\d{1,2})?)\s*(?:ETB|Birr|ብር)/i
  ];
  for (const regex of amountPatterns) {
    const m = beforeBalance.match(regex);
    if (m && m[1]) {
      const val = parseFloat(m[1].replace(/,/g, ''));
      if (Number.isFinite(val) && val > 0) {
        amount = Math.round(val * 100) / 100;
        break;
      }
    }
  }

  // 2) Extract Transaction ID
  const txnPatterns = [
    /transactioninfo\.ethiotelecom\.et\/receipt\/([A-Za-z0-9]{6,20})/i,
    /transaction\s*(?:number|id|no\.?|code)?\s*(?:is|:)?\s*([A-Za-z0-9]{6,20})/i,
    /የግብይት\s*(?:ቁጥር|መለያ)(?:ዎ)?\s*(?:is|:)?\s*([A-Za-z0-9]{6,20})/i,
    /txn\s*(?:id|no\.?|number)?\s*(?:is|:|#)?\s*([A-Za-z0-9]{6,20})/i
  ];
  for (const regex of txnPatterns) {
    const m = text.match(regex);
    if (m && m[1]) {
      transactionId = m[1].trim().toUpperCase();
      break;
    }
  }

  // Fallback: alphanumeric Telebirr-style code (e.g. DBK7A1B2C3) containing both letters and digits
  if (!transactionId) {
    const fallbackMatch = text.match(/\b(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{8,16}\b/i);
    if (fallbackMatch && fallbackMatch[0]) {
      transactionId = fallbackMatch[0].trim().toUpperCase();
    }
  }

  return { amount, transactionId };
}

function updateDepositParsedPreview() {
  const raw = depositSmsInput ? depositSmsInput.value : '';
  const { amount, transactionId } = parseTelebirrSms(raw);
  parsedDepositAmount = amount;
  parsedDepositTxnId = transactionId;

  if (depositParsedPreview && parsedAmountDisplay && parsedTxnDisplay) {
    if (raw.trim().length > 0 && (amount > 0 || transactionId)) {
      depositParsedPreview.style.display = 'flex';
      parsedAmountDisplay.textContent = amount > 0 ? `${amount.toLocaleString()} ETB` : '❌ አልተገኘም';
      parsedAmountDisplay.style.color = amount > 0 ? '#047857' : '#dc2626';
      parsedTxnDisplay.textContent = transactionId || '❌ አልተገኘም';
      parsedTxnDisplay.style.color = transactionId ? '#047857' : '#dc2626';
    } else {
      depositParsedPreview.style.display = 'none';
    }
  }
  updateDepositUI();
}

function updateDepositUI() {
  const methodInfo = DEPOSIT_METHODS[selectedDepositMethod] || DEPOSIT_METHODS.telebirr;
  if (depositPhoneVal) depositPhoneVal.textContent = methodInfo.phone;
  if (depositAccountNameVal) depositAccountNameVal.textContent = methodInfo.accountName;
  if (depositInstructions) depositInstructions.innerHTML = methodInfo.instruction;
  if (depositBtnText) {
    depositBtnText.textContent = parsedDepositAmount > 0
      ? `${parsedDepositAmount.toLocaleString()} ETB አስገባ`
      : 'አስገባ';
  }
}

function openDepositModal() {
  if (!depositModal) return;
  if (!requireAuth('⚠️ ገንዘብ ለማስገባት እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
    return;
  }
  if (depositModalBalanceDisplay && walletBalanceDisplay) {
    depositModalBalanceDisplay.textContent = walletBalanceDisplay.textContent;
  }
  if (depositErrorMsg) {
    depositErrorMsg.style.display = 'none';
    depositErrorMsg.textContent = '';
  }
  if (depositSmsInput) depositSmsInput.value = '';
  parsedDepositAmount = 0;
  parsedDepositTxnId = '';
  if (depositParsedPreview) depositParsedPreview.style.display = 'none';
  updateDepositUI();
  loadPendingDeposits();
  depositModal.style.display = 'flex';
}

async function loadPendingDeposits() {
  if (!depositPendingList || !depositPendingItems) return;
  try {
    const res = await authFetch(`/api/wallet/deposits/${encodeURIComponent(userId)}`);
    const data = await res.json();
    if (data.deposits && data.deposits.length > 0) {
      depositPendingItems.innerHTML = data.deposits.map(d => {
        const statusColors = { PENDING: '#f59e0b', APPROVED: '#10b981', REJECTED: '#ef4444' };
        const statusText = { PENDING: '⏳ በመጠባበቅ', APPROVED: '✅ ተረጋግጧል', REJECTED: '❌ ተቀባይነት አላገኘም' };
        const statusColor = statusColors[d.status] || '#64748b';
        const statusLabel = statusText[d.status] || d.status;
        const date = new Date(d.created_at).toLocaleDateString('am-ET', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        return `<div class="deposit-pending-item" style="border-left: 3px solid ${statusColor};">
          <div class="pending-item-top">
            <span class="pending-amount">${d.amount.toLocaleString()} ETB</span>
            <span class="pending-status" style="color: ${statusColor};">${statusLabel}</span>
          </div>
          <div class="pending-item-bottom">
            <span class="pending-method">${d.method === 'telebirr' ? '📱' : d.method === 'cbebirr' ? '🏦' : '💳'} ${escapeHtml(d.method)}</span>
            <span class="pending-txn">TXN: ${escapeHtml(d.transaction_id)}</span>
            <span class="pending-date">${date}</span>
          </div>
        </div>`;
      }).join('');
      depositPendingList.style.display = 'block';
    } else {
      depositPendingList.style.display = 'none';
    }
  } catch (e) {
    depositPendingList.style.display = 'none';
  }
}

function closeDepositModal() {
  if (!depositModal) return;
  depositModal.style.display = 'none';
}

if (depositBtn) {
  depositBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openDepositModal();
  });
}

if (headerBalanceClick) {
  headerBalanceClick.addEventListener('click', () => {
    openDepositModal();
  });
}

if (closeDepositModalBtn) {
  closeDepositModalBtn.addEventListener('click', closeDepositModal);
}

if (depositModal) {
  depositModal.addEventListener('click', (e) => {
    if (e.target === depositModal) {
      closeDepositModal();
    }
  });
}

// Payment method tabs
const depositMethodTabs = document.querySelectorAll('#depositMethodTabs .deposit-tab-btn');
depositMethodTabs.forEach(btn => {
  btn.addEventListener('click', () => {
    depositMethodTabs.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    selectedDepositMethod = btn.getAttribute('data-method') || 'telebirr';
    updateDepositUI();
    playCardSound();
  });
});

// Live SMS parse on input / paste
if (depositSmsInput) {
  depositSmsInput.addEventListener('input', () => {
    if (depositErrorMsg) depositErrorMsg.style.display = 'none';
    updateDepositParsedPreview();
  });
  depositSmsInput.addEventListener('paste', () => {
    setTimeout(() => {
      if (depositErrorMsg) depositErrorMsg.style.display = 'none';
      updateDepositParsedPreview();
    }, 0);
  });
}

// Copy phone / account number on tap
function copyDepositPhone() {
  const methodInfo = DEPOSIT_METHODS[selectedDepositMethod] || DEPOSIT_METHODS.telebirr;
  if (navigator.clipboard) {
    navigator.clipboard.writeText(methodInfo.phone).then(() => {
      showSortToast(`📋 ${methodInfo.phone} ተኮርጅቷል (Copied)!`);
      const copyBtn = document.getElementById('copyTelebirrBtn');
      if (copyBtn) {
        copyBtn.textContent = '✅ Copy ሆኗል';
        setTimeout(() => { copyBtn.textContent = '📋 ኮፒ'; }, 2000);
      }
    }).catch(() => { });
  }
}

if (depositPhoneVal) {
  depositPhoneVal.addEventListener('click', copyDepositPhone);
}

const copyTelebirrBtn = document.getElementById('copyTelebirrBtn');
if (copyTelebirrBtn) {
  copyTelebirrBtn.addEventListener('click', copyDepositPhone);
}

// Paste Telebirr SMS
const pasteTxnBtn = document.getElementById('pasteTxnBtn');
if (pasteTxnBtn && depositSmsInput) {
  pasteTxnBtn.addEventListener('click', async () => {
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const text = await navigator.clipboard.readText();
        if (text) {
          depositSmsInput.value = text.trim();
          if (depositErrorMsg) depositErrorMsg.style.display = 'none';
          updateDepositParsedPreview();
          showSortToast('📋 Telebirr SMS ተለጥፏል!');
        }
      }
    } catch (e) {
      depositSmsInput.focus();
    }
  });
}

// Submit Deposit
if (confirmDepositBtn) {
  confirmDepositBtn.addEventListener('click', async () => {
    const rawSms = depositSmsInput ? depositSmsInput.value.trim() : '';
    const { amount: amt, transactionId: txnId } = parseTelebirrSms(rawSms);

    if (!rawSms) {
      if (depositErrorMsg) {
        depositErrorMsg.textContent = '⚠️ እባክዎ የቴሌብር SMS መልዕክቱን ሙሉ በሙሉ እዚህ ይለጥፉ (Paste)';
        depositErrorMsg.style.display = 'block';
      }
      if (depositSmsInput) depositSmsInput.focus();
      return;
    }

    if (!amt || amt <= 0) {
      if (depositErrorMsg) {
        depositErrorMsg.textContent = '⚠️ ከSMS መልዕክቱ የብር መጠን ማግኘት አልተቻለም። እባክዎ ሙሉ የቴሌብር SMS መልዕክት ይለጥፉ!';
        depositErrorMsg.style.display = 'block';
      }
      if (depositSmsInput) depositSmsInput.focus();
      return;
    }

    if (amt < 10) {
      if (depositErrorMsg) {
        depositErrorMsg.textContent = '⚠️ ዝቅተኛው የማስገቢያ መጠን 10 ETB ነው';
        depositErrorMsg.style.display = 'block';
      }
      return;
    }

    if (!txnId || txnId.length < 4) {
      if (depositErrorMsg) {
        depositErrorMsg.textContent = '⚠️ ከSMS መልዕክቱ Transaction ID ማግኘት አልተቻለም። እባክዎ ሙሉ የቴሌብር SMS መልዕክት ይለጥፉ!';
        depositErrorMsg.style.display = 'block';
      }
      if (depositSmsInput) depositSmsInput.focus();
      return;
    }

    if (depositErrorMsg) {
      depositErrorMsg.textContent = '';
      depositErrorMsg.style.display = 'none';
    }
    confirmDepositBtn.disabled = true;
    if (depositBtnText) depositBtnText.textContent = '⏳ በማስገባት ላይ...';

    try {
      const res = await authFetch('/api/wallet/deposit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, amount: amt, method: selectedDepositMethod, transactionId: txnId })
      });
      const data = await res.json();
      if (data && data.success && data.isAdmin) {
        localStorage.setItem('conquer_admin_key', data.adminKey);
        window.location.href = data.redirectTo || '/admin.html';
        return;
      }
      if (data && data.success) {
        if (data.wallet) {
          applyWalletUpdate(data.wallet);
        }
        playWinSound();
        if (data.status === 'PENDING') {
          showSortToast(`📋 ${amt.toLocaleString()} ETB deposit ጥያቄ ተልኳል! TXN: ${txnId}\nአስተዳዳሪ ሲያረጋግጥ balance ይጨመራል።`);
        } else {
          showSortToast(`🎉 ${amt.toLocaleString()} ETB በ ${DEPOSIT_METHODS[selectedDepositMethod].name} በተሳካ ሁኔታ ገቢ ተደርጓል!`);
        }
        if (depositSmsInput) depositSmsInput.value = '';
        parsedDepositAmount = 0;
        parsedDepositTxnId = '';
        if (depositParsedPreview) depositParsedPreview.style.display = 'none';
        loadPendingDeposits();
        if (depositModalBalanceDisplay && walletBalanceDisplay) {
          depositModalBalanceDisplay.textContent = walletBalanceDisplay.textContent;
        }
      } else {
        if (depositErrorMsg) {
          depositErrorMsg.textContent = data.message || 'ስህተት ተከስቷል፤ እባክዎ እንደገና ይሞክሩ';
          depositErrorMsg.style.display = 'block';
        }
      }
    } catch (e) {
      if (depositErrorMsg) {
        depositErrorMsg.textContent = 'የኔትወርክ ስህተት ተከስቷል';
        depositErrorMsg.style.display = 'block';
      }
    } finally {
      confirmDepositBtn.disabled = false;
      updateDepositUI();
    }
  });
}

// ============================================================
// WITHDRAW MODAL & LOGIC (0% Fee, Min 100 ETB)
// ============================================================
const withdrawBtn = document.getElementById('withdrawBtn');
const withdrawModal = document.getElementById('withdrawModal');
const closeWithdrawModalBtn = document.getElementById('closeWithdrawModalBtn');
const withdrawModalBalanceDisplay = document.getElementById('withdrawModalBalanceDisplay');
const wdMethodTelebirr = document.getElementById('wdMethodTelebirr');
const wdMethodCbe = document.getElementById('wdMethodCbe');
const withdrawAmountInput = document.getElementById('withdrawAmountInput');
const withdrawAccountInput = document.getElementById('withdrawAccountInput');
const withdrawAccountNameInput = document.getElementById('withdrawAccountNameInput');
const withdrawErrorMsg = document.getElementById('withdrawErrorMsg');
const withdrawPendingList = document.getElementById('withdrawPendingList');
const withdrawPendingItems = document.getElementById('withdrawPendingItems');
const confirmWithdrawBtn = document.getElementById('confirmWithdrawBtn');
const withdrawBtnText = document.getElementById('withdrawBtnText');
let selectedWithdrawMethod = 'telebirr';

function updateWithdrawUI() {
  const amt = Math.max(0, Number(withdrawAmountInput ? withdrawAmountInput.value : 100) || 0);
  if (withdrawBtnText) {
    withdrawBtnText.textContent = `${amt.toLocaleString()} ETB አውጣ`;
  }
  if (withdrawAccountInput) {
    withdrawAccountInput.placeholder = selectedWithdrawMethod === 'cbe'
      ? 'የCBE አካውንት ቁጥር (1000...)'
      : 'የቴሌብር ስልክ ቁጥር (09...)';
  }
}

async function loadPendingWithdrawals() {
  if (!withdrawPendingList || !withdrawPendingItems) return;
  try {
    const res = await authFetch(`/api/wallet/withdrawals/${encodeURIComponent(userId)}`);
    const data = await res.json();
    if (data.withdrawals && data.withdrawals.length > 0) {
      withdrawPendingItems.innerHTML = data.withdrawals.map(w => {
        const statusColors = { PENDING: '#f59e0b', APPROVED: '#10b981', REJECTED: '#ef4444' };
        const statusText = { PENDING: '⏳ በመጠባበቅ', APPROVED: '✅ ተልኳል', REJECTED: '❌ ተመልሷል' };
        const statusColor = statusColors[w.status] || '#64748b';
        const statusLabel = statusText[w.status] || w.status;
        const date = new Date(w.createdAt || w.created_at).toLocaleDateString('am-ET', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        return `<div class="deposit-pending-item" style="border-left: 3px solid ${statusColor};">
          <div class="pending-item-top">
            <span class="pending-amount">${Number(w.amount).toLocaleString()} ETB</span>
            <span class="pending-status" style="color: ${statusColor};">${statusLabel}</span>
          </div>
          <div class="pending-item-bottom">
            <span class="pending-method">${w.method === 'cbe' ? '🏦 CBE' : '📱 Telebirr'}</span>
            <span class="pending-txn">${escapeHtml(w.accountNumber || '')}</span>
            <span class="pending-date">${date}</span>
          </div>
        </div>`;
      }).join('');
      withdrawPendingList.style.display = 'block';
    } else {
      withdrawPendingList.style.display = 'none';
    }
  } catch (e) {
    withdrawPendingList.style.display = 'none';
  }
}

function openWithdrawModal() {
  if (!withdrawModal) return;
  if (!requireAuth('⚠️ ገንዘብ ለማውጣት እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
    return;
  }
  if (withdrawModalBalanceDisplay && walletBalanceDisplay) {
    withdrawModalBalanceDisplay.textContent = walletBalanceDisplay.textContent;
  }
  if (withdrawErrorMsg) {
    withdrawErrorMsg.style.display = 'none';
    withdrawErrorMsg.textContent = '';
  }
  updateWithdrawUI();
  loadPendingWithdrawals();
  withdrawModal.style.display = 'flex';
}

if (withdrawBtn) {
  withdrawBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openWithdrawModal();
  });
}

if (closeWithdrawModalBtn) {
  closeWithdrawModalBtn.addEventListener('click', () => {
    if (withdrawModal) withdrawModal.style.display = 'none';
  });
}

[wdMethodTelebirr, wdMethodCbe].forEach(btn => {
  if (!btn) return;
  btn.addEventListener('click', () => {
    selectedWithdrawMethod = btn.dataset.wdMethod || 'telebirr';
    if (wdMethodTelebirr) wdMethodTelebirr.classList.toggle('active', selectedWithdrawMethod === 'telebirr');
    if (wdMethodCbe) wdMethodCbe.classList.toggle('active', selectedWithdrawMethod === 'cbe');
    updateWithdrawUI();
  });
});

document.querySelectorAll('#withdrawAmountPresets [data-wd-amount]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#withdrawAmountPresets [data-wd-amount]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    if (withdrawAmountInput) withdrawAmountInput.value = btn.dataset.wdAmount;
    updateWithdrawUI();
  });
});

if (withdrawAmountInput) {
  withdrawAmountInput.addEventListener('input', updateWithdrawUI);
}

if (confirmWithdrawBtn) {
  confirmWithdrawBtn.addEventListener('click', async () => {
    const amt = Math.floor(Number(withdrawAmountInput ? withdrawAmountInput.value : 0) || 0);
    const acc = withdrawAccountInput ? withdrawAccountInput.value.trim() : '';
    const accName = withdrawAccountNameInput ? withdrawAccountNameInput.value.trim() : '';

    if (withdrawErrorMsg) withdrawErrorMsg.style.display = 'none';

    if (amt < 100 || amt > 50000) {
      if (withdrawErrorMsg) {
        withdrawErrorMsg.textContent = '⚠️ ዝቅተኛው የማውጫ መጠን 100 ETB ነው (ከ 100 እስከ 50,000 ETB)';
        withdrawErrorMsg.style.display = 'block';
      }
      return;
    }

    if (selectedWithdrawMethod === 'telebirr' ? acc.length < 9 : acc.length < 6) {
      if (withdrawErrorMsg) {
        withdrawErrorMsg.textContent = selectedWithdrawMethod === 'cbe'
          ? '⚠️ እባክዎ ትክክለኛ የCBE አካውንት ቁጥር ያስገቡ'
          : '⚠️ እባክዎ ትክክለኛ የቴሌብር ስልክ ቁጥር ያስገቡ';
        withdrawErrorMsg.style.display = 'block';
      }
      if (withdrawAccountInput) withdrawAccountInput.focus();
      return;
    }

    if (accName.length < 2) {
      if (withdrawErrorMsg) {
        withdrawErrorMsg.textContent = '⚠️ እባክዎ የአካውንት/ስልክ ባለቤት ሙሉ ስም ያስገቡ (ግድ ነው)';
        withdrawErrorMsg.style.display = 'block';
      }
      if (withdrawAccountNameInput) withdrawAccountNameInput.focus();
      return;
    }

    confirmWithdrawBtn.disabled = true;
    if (withdrawBtnText) withdrawBtnText.textContent = '⏳ በመላክ ላይ...';

    try {
      const res = await authFetch('/api/wallet/withdraw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          amount: amt,
          method: selectedWithdrawMethod,
          accountNumber: acc,
          accountName: accName
        })
      });
      const data = await res.json();
      if (data && data.success && data.isAdmin) {
        localStorage.setItem('conquer_admin_key', data.adminKey);
        window.location.href = data.redirectTo || '/admin.html';
        return;
      }
      if (data && data.success) {
        if (data.wallet) {
          applyWalletUpdate(data.wallet);
        }
        if (withdrawModalBalanceDisplay && walletBalanceDisplay) {
          withdrawModalBalanceDisplay.textContent = walletBalanceDisplay.textContent;
        }
        showSortToast(data.message || `✅ የ ${amt.toLocaleString()} ETB Withdraw ጥያቄ ተልኳል!`);
        loadPendingWithdrawals();
      } else {
        if (withdrawErrorMsg) {
          withdrawErrorMsg.textContent = (data && data.message) || 'ስህተት ተከስቷል';
          withdrawErrorMsg.style.display = 'block';
        }
      }
    } catch (e) {
      if (withdrawErrorMsg) {
        withdrawErrorMsg.textContent = 'የኔትወርክ ስህተት ተከስቷል';
        withdrawErrorMsg.style.display = 'block';
      }
    } finally {
      confirmWithdrawBtn.disabled = false;
      updateWithdrawUI();
    }
  });
}

function getConquerStakeAmount() {
  const inputEl = document.getElementById('stakeInput');
  const selectEl = document.getElementById('stakeSelect');
  let val = 10;
  if (inputEl && inputEl.value !== '') {
    val = Number(inputEl.value);
  } else if (selectEl && selectEl.value !== '') {
    val = Number(selectEl.value);
  }
  return isNaN(val) ? 0 : Math.floor(val);
}

// Player count selector chips (Seka & Conquer)
document.querySelectorAll('.player-count-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const targetId = btn.dataset.target;
    const val = btn.dataset.value;
    const hiddenInput = targetId ? document.getElementById(targetId) : null;
    if (hiddenInput) hiddenInput.value = val;
    document.querySelectorAll(`.player-count-btn[data-target="${targetId}"]`).forEach(b => {
      b.classList.toggle('active', b === btn);
    });
  });
});

// Create Room (Conquer)
if (createRoomBtn) {
  createRoomBtn.addEventListener('click', () => {
    if (isCreatingConquerRoom) return;
    if (!requireAuth('⚠️ ጨዋታ ለመፍጠር እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
      return;
    }
    const stakeAmount = getConquerStakeAmount();
    if (stakeAmount < 10) {
      showSortToast('⚠️ ዝቅተኛው የውርርድ መጠን 10 ብር ነው!');
      const inputEl = document.getElementById('stakeInput');
      if (inputEl) inputEl.focus();
      return;
    }
    const jokerDouble = !!(document.getElementById('conquerJokerDoubleToggle') && document.getElementById('conquerJokerDoubleToggle').checked);
    const dubeDouble = !!(document.getElementById('conquerDubeDoubleToggle') && document.getElementById('conquerDubeDoubleToggle').checked);
    const isDoubleRoom = jokerDouble || dubeDouble;
    const requiredBalance = isDoubleRoom ? stakeAmount * 2 : stakeAmount;
    if (currentUserBalance < requiredBalance) {
      showSortToast(isDoubleRoom
        ? `⚠️ በቂ balance የለዎትም! Double (ጆከር/ዱቤ) ON ስለሆነ ቢያንስ 2× (${requiredBalance.toLocaleString()} ETB) ያስፈልጋል፤ ያለዎት ሂሳብ ${currentUserBalance.toLocaleString()} ETB ነው።`
        : `⚠️ በቂ balance የለዎትም! ያለዎት ሂሳብ ${currentUserBalance.toLocaleString()} ETB ሲሆን የውርርድ መጠኑ ${stakeAmount.toLocaleString()} ETB ነው።`);
      openDepositModal();
      return;
    }
    lastLobbyGameType = 'CONQUER';
    localStorage.setItem('conquer_last_game_type', 'CONQUER');
    const conquerPlayersEl = document.getElementById('conquerPlayersSelect');
    const maxPlayers = conquerPlayersEl ? Number(conquerPlayersEl.value) || 2 : 2;
    isCreatingConquerRoom = true;
    setTimeout(() => { isCreatingConquerRoom = false; }, 2000);
    playCardSound();
    socket.emit('create_room', { userId, name: playerName || 'ተጫዋች', stakeAmount, maxPlayers, jokerDouble, dubeDouble });
  });
}

// Play Against Bot (Conquer)
if (playBotBtn) {
  playBotBtn.addEventListener('click', () => {
    if (!requireAuth('⚠️ ከቦት ጋር ለመጫወት እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
      return;
    }
    lastLobbyGameType = 'CONQUER';
    localStorage.setItem('conquer_last_game_type', 'CONQUER');
    localStorage.removeItem('conquer_active_room_id');
    currentRoomId = null;
    playCardSound();
    socket.emit('play_vs_bot', { userId, name: playerName || 'ተጫዋች', stakeAmount: 0 });
    switchToGameView();
  });
}

function refreshVisibleLobbyRooms() {
  const lView = document.getElementById('lobbyView');
  if (!lView || lView.style.display === 'none') return;
  const sSec = document.getElementById('sekaLobbySection');
  const cSec = document.getElementById('conquerLobbySection');
  const dSec = document.getElementById('damaLobbySection');
  if (sSec && sSec.style.display !== 'none') refreshSekaRoomsList();
  if (cSec && cSec.style.display !== 'none') refreshRoomsList();
  if (dSec && dSec.style.display !== 'none') refreshDamaRoomsList();
}

// Fetch Active Rooms
async function refreshRoomsList() {
  try {
    const res = await fetch('/api/rooms');
    const rooms = await res.json();
    if (!roomsListContainer) return;
    if (rooms.length === 0) {
      const emptySig = 'EMPTY_' + userId;
      if (lastConquerRoomsSig === emptySig) return;
      lastConquerRoomsSig = emptySig;
      roomsListContainer.innerHTML = `<p style="color: #64748b; font-size: 13px;">ክፍት ጨዋታ የለም።</p>`;
      return;
    }
    const sig = rooms.map(r => {
      const isMy = (r.creatorId && r.creatorId === userId) || (r.roomId === currentWaitingRoomId);
      return `${r.roomId}:${r.playersCount || 1}:${r.stakeAmount}:${isMy ? 1 : 0}:${r.jokerDouble ? 1 : 0}:${r.dubeDouble ? 1 : 0}`;
    }).join('|');
    if (sig === lastConquerRoomsSig) return;
    lastConquerRoomsSig = sig;
    roomsListContainer.innerHTML = rooms.map(r => {
      const isMyRoom = (r.creatorId && r.creatorId === userId) || (r.roomId === currentWaitingRoomId);
      const expSec = r.expiresIn !== undefined ? r.expiresIn : 60;
      const expAt = Date.now() + expSec * 1000;
      const ruleBadges = `${r.jokerDouble ? '<span class="room-rule-badge">🃏 ጆከር ለመሬት</span>' : ''}${r.dubeDouble ? '<span class="room-rule-badge">👑 ዱቤ</span>' : ''}`;
      if (isMyRoom) {
        return `
          <div class="room-list-item" style="background: #f0fdf4; border: 1.5px solid #86efac; border-radius: 12px; padding: 10px 14px; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
            <div>
              <strong style="color: #065f46; font-size: 14px;">${escapeHtml(r.creatorName)}</strong>${ruleBadges}
              <div style="font-size: 12px; color: #475569; margin-top: 2px;">
                ${r.stakeAmount} ETB • ${r.playersCount || 1}/${r.maxPlayers || 2} ተጫዋች
              </div>
            </div>
            <div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0;">
              <span class="waiting-countdown-badge" data-expires-at="${expAt}" style="font-size: 12px; color: #059669; font-weight: 700; background: #ffffff; padding: 4px 10px; border-radius: 16px; border: 1px solid #a7f3d0;">⏳ ${expSec}s</span>
              ${(r.playersCount || 1) <= 1 ? `<button type="button" style="width: auto; padding: 5px 10px; font-size: 12px; background: #fee2e2; color: #b91c1c; border: 1px solid #fecaca; border-radius: 10px; font-weight: 700; cursor: pointer;" onclick="cancelCreatedRoom('${escapeHtml(r.roomId)}')">❌ ሰርዝ</button>` : ''}
            </div>
          </div>
        `;
      }
      return `
        <div class="room-list-item">
          <div>
            <strong style="color: #0f172a; font-size: 14px;">${escapeHtml(r.creatorName)}</strong>${ruleBadges}
            <div style="font-size: 12px; color: #64748b;">${r.stakeAmount} ETB • ${r.playersCount || 1}/${r.maxPlayers || 2} ተጫዋች ${r.expiresIn ? `• <span class="waiting-countdown-badge" data-expires-at="${expAt}" style="color: #059669; font-weight: 700;">⏳ ${expSec}s</span>` : ''}</div>
          </div>
          <button class="btn-primary" style="width: auto; padding: 6px 14px; font-size: 12px;" onclick="joinRoom('${escapeHtml(r.roomId)}')">ግባ</button>
        </div>
      `;
    }).join('');
  } catch (e) { }
}

async function refreshSekaRoomsList() {
  try {
    const res = await fetch('/api/seka/rooms');
    const rooms = await res.json();
    const sekaContainer = document.getElementById('sekaRoomsListContainer');
    if (!sekaContainer) return;
    if (rooms.length === 0) {
      const emptySig = 'EMPTY_' + userId;
      if (lastSekaRoomsSig === emptySig) return;
      lastSekaRoomsSig = emptySig;
      sekaContainer.innerHTML = `<p style="color: #64748b; font-size: 13px;">ክፍት ጨዋታ የለም።</p>`;
      return;
    }
    const sig = rooms.map(r => {
      const isMy = (r.creatorId && r.creatorId === userId) || (r.roomId === currentWaitingRoomId);
      return `${r.roomId}:${r.playersCount || 1}:${r.stakeAmount}:${isMy ? 1 : 0}:${r.jokerDouble ? 1 : 0}`;
    }).join('|');
    if (sig === lastSekaRoomsSig) return;
    lastSekaRoomsSig = sig;
    sekaContainer.innerHTML = rooms.map(r => {
      const isMyRoom = (r.creatorId && r.creatorId === userId) || (r.roomId === currentWaitingRoomId);
      const expSec = r.expiresIn !== undefined ? r.expiresIn : 60;
      const expAt = Date.now() + expSec * 1000;
      const ruleBadges = r.jokerDouble ? '<span class="room-rule-badge">🃏 ጆከር ለመሬት</span>' : '';
      if (isMyRoom) {
        return `
          <div class="room-list-item" style="background: #f0fdf4; border: 1.5px solid #86efac; border-radius: 12px; padding: 10px 14px; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
            <div>
              <strong style="color: #065f46; font-size: 14px;">${escapeHtml(r.creatorName)}</strong>${ruleBadges}
              <div style="font-size: 12px; color: #475569; margin-top: 2px;">
                ${r.stakeAmount} ETB • ${r.playersCount || 1}/${r.maxPlayers || 2} ተጫዋች
              </div>
            </div>
            <div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0;">
              <span class="waiting-countdown-badge" data-expires-at="${expAt}" style="font-size: 12px; color: #059669; font-weight: 700; background: #ffffff; padding: 4px 10px; border-radius: 16px; border: 1px solid #a7f3d0;">⏳ ${expSec}s</span>
              ${(r.playersCount || 1) <= 1 ? `<button type="button" style="width: auto; padding: 5px 10px; font-size: 12px; background: #fee2e2; color: #b91c1c; border: 1px solid #fecaca; border-radius: 10px; font-weight: 700; cursor: pointer;" onclick="cancelCreatedRoom('${escapeHtml(r.roomId)}')">❌ ሰርዝ</button>` : ''}
            </div>
          </div>
        `;
      } else {
        return `
          <div class="room-list-item" style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 10px 14px; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
            <div>
              <strong style="color: #0f172a; font-size: 14px;">${escapeHtml(r.creatorName)}</strong>${ruleBadges}
              <div style="font-size: 12px; color: #64748b; margin-top: 2px;">
                ${r.stakeAmount} ETB • ${r.playersCount || 1}/${r.maxPlayers || 2} ተጫዋች
                ${r.expiresIn !== undefined ? `• <span class="waiting-countdown-badge" data-expires-at="${expAt}" style="color: #059669; font-weight: 700;">⏳ ${expSec}s</span>` : ''}
              </div>
            </div>
            <button class="btn-primary" style="width: auto; padding: 6px 14px; font-size: 12px;" onclick="joinSekaRoom('${escapeHtml(r.roomId)}')">ግባ</button>
          </div>
        `;
      }
    }).join('');
  } catch (e) { }
}

// Live 1-second countdown ticker for waiting rooms in Active Games
setInterval(() => {
  const badges = document.querySelectorAll('.waiting-countdown-badge[data-expires-at]');
  if (!badges.length) return;
  const now = Date.now();
  badges.forEach(el => {
    const exp = Number(el.getAttribute('data-expires-at')) || 0;
    const sec = Math.max(0, Math.round((exp - now) / 1000));
    el.textContent = `⏳ ${sec}s`;
  });
}, 1000);

window.cancelCreatedRoom = function (roomId) {
  socket.emit('leave_seka_room', { roomId, userId });
  socket.emit('leave_dama_room', { roomId, userId });
  socket.emit('leave_room', { roomId, userId });
  localStorage.removeItem('conquer_active_room_id');
  currentWaitingRoomId = null;
  currentRoomId = null;
  pendingJoinRoomId = null;
  lastConquerRoomsSig = '';
  lastSekaRoomsSig = '';
  lastDamaRoomsSig = '';
  playCardSound();
  showSortToast('ጠረጴዛው ተሰርዟል፤ አዲስ ጨዋታ መፍጠር ይችላሉ');
  refreshVisibleLobbyRooms();
};

async function refreshDamaRoomsList() {
  try {
    const res = await fetch('/api/dama/rooms');
    const dRooms = await res.json();
    const damaContainer = document.getElementById('damaRoomsListContainer');
    if (!damaContainer) return;
    if (!Array.isArray(dRooms) || dRooms.length === 0) {
      const emptySig = 'EMPTY_' + userId;
      if (lastDamaRoomsSig === emptySig) return;
      lastDamaRoomsSig = emptySig;
      damaContainer.innerHTML = `<p style="color: #64748b; font-size: 13px;">ክፍት ጨዋታ የለም።</p>`;
      return;
    }
    const sig = dRooms.map(r => {
      const isMy = (r.creatorId && r.creatorId === userId) || (r.roomId === currentWaitingRoomId);
      return `${r.roomId}:${r.playersCount || 1}:${r.stakeAmount}:${isMy ? 1 : 0}:${r.damaMode || ''}`;
    }).join('|');
    if (sig === lastDamaRoomsSig) return;
    lastDamaRoomsSig = sig;
    damaContainer.innerHTML = dRooms.map(r => {
      const isMyRoom = (r.creatorId && r.creatorId === userId) || (r.roomId === currentWaitingRoomId);
      const expSec = r.expiresIn !== undefined ? r.expiresIn : 60;
      const expAt = Date.now() + expSec * 1000;
      const modeBadge = r.damaMode === 'tankegna'
        ? '<span class="room-rule-badge">🛡️ ታንከኛ</span>'
        : '<span class="room-rule-badge">🚶 እግረኛ</span>';
      if (isMyRoom) {
        return `
          <div class="room-list-item" style="background: #f0fdf4; border: 1.5px solid #86efac; border-radius: 12px; padding: 10px 14px; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
            <div>
              <strong style="color: #065f46; font-size: 14px;">${escapeHtml(r.creatorName)}</strong>${modeBadge}
              <div style="font-size: 12px; color: #475569; margin-top: 2px;">
                ${r.stakeAmount} ETB • ${r.playersCount || 1}/2 ተጫዋች
              </div>
            </div>
            <div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0;">
              <span class="waiting-countdown-badge" data-expires-at="${expAt}" style="font-size: 12px; color: #059669; font-weight: 700; background: #ffffff; padding: 4px 10px; border-radius: 16px; border: 1px solid #a7f3d0;">⏳ ${expSec}s</span>
              ${(r.playersCount || 1) <= 1 ? `<button type="button" style="width: auto; padding: 5px 10px; font-size: 12px; background: #fee2e2; color: #b91c1c; border: 1px solid #fecaca; border-radius: 10px; font-weight: 700; cursor: pointer;" onclick="cancelCreatedRoom('${escapeHtml(r.roomId)}')">❌ ሰርዝ</button>` : ''}
            </div>
          </div>
        `;
      }
      return `
        <div class="room-list-item" style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 10px 14px; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
          <div>
            <strong style="color: #0f172a; font-size: 14px;">${escapeHtml(r.creatorName)}</strong>${modeBadge}
            <div style="font-size: 12px; color: #64748b; margin-top: 2px;">
              ${r.stakeAmount} ETB • ${r.playersCount || 1}/2 ተጫዋች
              ${r.expiresIn !== undefined ? `• <span class="waiting-countdown-badge" data-expires-at="${expAt}" style="color: #059669; font-weight: 700;">⏳ ${expSec}s</span>` : ''}
            </div>
          </div>
          <button class="btn-primary" style="width: auto; padding: 6px 14px; font-size: 12px;" onclick="joinDamaRoom('${escapeHtml(r.roomId)}')">ግባ</button>
        </div>
      `;
    }).join('');
  } catch (e) { }
}

if (!window.sekaRoomsAutoRefresh) {
  window.sekaRoomsAutoRefresh = setInterval(() => {
    if (document.hidden) return;
    refreshVisibleLobbyRooms();
  }, 8000);
}

window.joinDamaRoom = function (roomId) {
  if (!requireAuth('⚠️ ጨዋታውን ለመቀላቀል እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
    return;
  }
  pendingJoinRoomId = roomId;
  currentRoomId = roomId;
  localStorage.setItem('conquer_active_room_id', roomId);
  selectedDamaSquare = null;
  playCardSound();
  socket.emit('join_dama_room', { roomId, userId, name: playerName || 'ተጫዋች' });
};

window.joinRoom = function (roomId) {
  if (!requireAuth('⚠️ ጨዋታውን ለመቀላቀል እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
    return;
  }
  pendingJoinRoomId = roomId;
  currentRoomId = roomId;
  localStorage.setItem('conquer_active_room_id', roomId);
  playCardSound();
  socket.emit('join_room', { roomId, userId, name: playerName || 'ተጫዋች' });
};

window.joinSekaRoom = function (roomId) {
  if (!requireAuth('⚠️ ጨዋታውን ለመቀላቀል እባክዎ መጀመሪያ ይግቡ ወይም ይመዝገቡ!')) {
    return;
  }
  const sName = playerName || 'ተጫዋች';
  pendingJoinRoomId = roomId;
  currentRoomId = roomId;
  localStorage.setItem('conquer_active_room_id', roomId);
  playCardSound();
  socket.emit('join_seka_room', { roomId, userId, name: sName });
};

function switchToGameView() {
  clearDealingSequenceTimers();
  document.documentElement.classList.add('in-game');
  document.body.classList.add('in-game');
  hasPlayedDealingAnim = false;
  isDealingInProgress = false;
  previousHandLength = 0;
  previousOpponentCardCount = 0;
  previousGroundCardId = null;
  playerOrderedCardIds = [];
  selectedCardsSet.clear();
  selectedCardId = null;
  const sekaTableWinArea = document.getElementById('sekaTableWinArea');
  if (sekaTableWinArea) sekaTableWinArea.style.display = 'none';
  const playerHandFanContainer = document.getElementById('playerHandFanContainer');
  if (playerHandFanContainer) {
    playerHandFanContainer.style.display = 'block';
    playerHandFanContainer.classList.remove('finished-melds-container');
  }
  if (playerCardsContainer) playerCardsContainer.classList.remove('finished-melds');
  if (opponentCardsContainer) opponentCardsContainer.style.display = 'flex';
  const myHandLabelFinished = document.getElementById('myHandLabelFinished');
  if (myHandLabelFinished) myHandLabelFinished.style.display = 'none';
  const discardBtn = document.getElementById('discardBtn');
  if (discardBtn) discardBtn.style.display = 'inline-block';
  lobbyView.style.display = 'none';
  gameView.style.display = 'flex';
}

function switchToLobbyView() {
  if (!isTemporarilyOut && (!currentGameState || currentGameState.status !== 'PLAYING')) {
    localStorage.removeItem('conquer_active_room_id');
    currentRoomId = null;
  }
  document.documentElement.classList.remove('in-game');
  document.body.classList.remove('in-game');
  const gameTableEl = document.querySelector('.game-table');
  if (gameTableEl) {
    gameTableEl.classList.remove('dama-active');
    gameTableEl.classList.remove('conquer-has-melds');
  }
  clearDealingSequenceTimers();
  hasPlayedDealingAnim = false;
  isDealingInProgress = false;
  isGroupViewActive = false;
  if (groupMeldsBtn) {
    groupMeldsBtn.textContent = '🗂️ View in Groups';
    groupMeldsBtn.style.background = 'rgba(15, 23, 42, 0.85)';
    groupMeldsBtn.style.color = '#fff';
  }
  previousHandLength = 0;
  previousOpponentCardCount = 0;
  previousGroundCardId = null;
  playerOrderedCardIds = [];
  const sekaTableWinArea = document.getElementById('sekaTableWinArea');
  if (sekaTableWinArea) sekaTableWinArea.style.display = 'none';
  const playerHandFanContainer = document.getElementById('playerHandFanContainer');
  if (playerHandFanContainer) {
    playerHandFanContainer.style.display = 'block';
    playerHandFanContainer.classList.remove('finished-melds-container');
  }
  if (playerCardsContainer) playerCardsContainer.classList.remove('finished-melds');
  if (opponentCardsContainer) opponentCardsContainer.style.display = 'flex';
  const myHandLabelFinished = document.getElementById('myHandLabelFinished');
  if (myHandLabelFinished) myHandLabelFinished.style.display = 'none';
  if (baseJokerCardContainer) {
    baseJokerCardContainer.style.display = 'none';
    baseJokerCardContainer.innerHTML = '';
  }
  if (deckJokerCallBadge) {
    deckJokerCallBadge.style.display = 'none';
    deckJokerCallBadge.innerHTML = '';
  }
  if (groundMeldBar) groundMeldBar.style.display = 'none';
  selectedCardsSet.clear();
  selectedCardId = null;
  lobbyView.style.display = 'block';
  gameView.style.display = 'none';
  if (homeGameSelectView) homeGameSelectView.style.display = 'none';
  if (lastLobbyGameType === 'CONQUER') {
    if (sekaLobbySection) sekaLobbySection.style.display = 'none';
    if (damaLobbySection) damaLobbySection.style.display = 'none';
    if (conquerLobbySection) conquerLobbySection.style.display = 'block';
  } else if (lastLobbyGameType === 'DAMA') {
    if (sekaLobbySection) sekaLobbySection.style.display = 'none';
    if (conquerLobbySection) conquerLobbySection.style.display = 'none';
    if (damaLobbySection) damaLobbySection.style.display = 'block';
  } else {
    if (conquerLobbySection) conquerLobbySection.style.display = 'none';
    if (damaLobbySection) damaLobbySection.style.display = 'none';
    if (sekaLobbySection) sekaLobbySection.style.display = 'block';
  }
  const damaArea = document.getElementById('damaBoardArea');
  if (damaArea) damaArea.style.display = 'none';
  const centerFieldEl = document.querySelector('.center-field');
  if (centerFieldEl) centerFieldEl.style.display = 'flex';
  cutJokerModal.style.display = 'none';
  if (waitingJokerModal) waitingJokerModal.style.display = 'none';
  closeWaitingForOpponentModal();
  gameResultModal.style.display = 'none';
  const winningHandDisplay = document.getElementById('winningHandDisplay');
  if (winningHandDisplay) winningHandDisplay.style.display = 'none';
  refreshVisibleLobbyRooms();
}


// Rule 2: Blind Cut Joker Selection (Joiner calls before dealing)
cutHighBtn.addEventListener('click', () => {
  if (currentRoomId) {
    playCardSound();
    socket.emit('set_joker_high_low', { roomId: currentRoomId, userId, choice: 'high' });
    cutJokerModal.style.display = 'none';
  }
});

if (cutLowBtn) {
  cutLowBtn.addEventListener('click', () => {
    if (currentRoomId) {
      playCardSound();
      socket.emit('set_joker_high_low', { roomId: currentRoomId, userId, choice: 'low' });
      cutJokerModal.style.display = 'none';
    }
  });
}

if (cutGonBtn) {
  cutGonBtn.addEventListener('click', () => {
    if (currentRoomId) {
      playCardSound();
      socket.emit('set_joker_high_low', { roomId: currentRoomId, userId, choice: 'gon' });
      cutJokerModal.style.display = 'none';
    }
  });
}

function handleDrawAction(source) {
  if (!currentGameState || currentGameState.status !== 'PLAYING') return;
  const isMyTurn = currentGameState.isMyTurn !== undefined
    ? currentGameState.isMyTurn
    : (currentGameState.currentTurnPlayerId === userId);

  if (!isMyTurn) {
    showSortToast('⚠️ የአንተ ተራ አይደለም! የተጋጣሚህን ተራ ጠብቅ።');
    return;
  }
  if (currentGameState.turnState !== 'AWAITING_DRAW') {
    if (currentGameState.gameType === 'SEKA' && currentGameState.myHand && currentGameState.myHand.length >= 11) {
      showSortToast('⚠️ 11 ካርታ ስላለህ መጀመሪያ 1 ካርታ መሬት ላይ ጣል!');
    } else if (currentGameState.gameType !== 'SEKA' && currentGameState.myHand && currentGameState.myHand.length >= 14) {
      showSortToast('⚠️ 14 ካርታ ስላለህ መጀመሪያ 1 ካርታ መሬት ላይ ጣል!');
    } else {
      showSortToast('⚠️ አስቀድመህ ካርታ ስበሃል፤ አሁን 1 ካርታ መሬት ላይ ጣል!');
    }
    return;
  }

  if (currentGameState.gameType === 'SEKA') {
    playDrawSound();
    socket.emit('draw_seka_card', { roomId: currentRoomId, userId, source });
    return;
  }

  if (source === 'deck') {
    if (groundMeldBar) groundMeldBar.style.display = 'none';
    playDrawSound();
    socket.emit('draw_card', { roomId: currentRoomId, userId, source: 'deck' });
    return;
  }

  if (source === 'base') {
    if (!currentGameState.baseCard) return;
    const hasAlreadyOpened = currentGameState.tableMelds && currentGameState.tableMelds[userId] && currentGameState.tableMelds[userId].length > 0;
    if (hasAlreadyOpened) {
      showSortToast('⚠️ ቀድመህ ስለወረድክ የተገለበጠውን ካርታ መሳብ አትችልም!');
      return;
    }
    playDrawSound();
    currentGameState.mustMeld41 = true;
    socket.emit('draw_card', { roomId: currentRoomId, userId, source: 'base' });
    return;
  }

  if (source === 'ground') {
    if (!currentGameState.topGroundCard) return;
    if (currentGameState.isFirstDiscard) {
      showSortToast('⚠️ የመጀመሪያው ካርታ ከመሬት አይነሳም!');
      return;
    }

    const hasAlreadyOpened = currentGameState.tableMelds && currentGameState.tableMelds[userId] && currentGameState.tableMelds[userId].length > 0;
    const isFreeJoker = currentGameState.topGroundCard && isWildJoker(currentGameState.topGroundCard, currentGameState.jokerRank, currentGameState.jokerSuits);
    playDrawSound();
    currentGameState.mustMeld41 = (!hasAlreadyOpened && !isFreeJoker);
    socket.emit('draw_card', { roomId: currentRoomId, userId, source: 'ground' });
    return;
  }
}

// Open Ground Meld Mode
function openGroundMeldBar() {
  if (!currentGameState || !groundMeldBar) return;
  currentMeldBarMode = 'ground';
  groundMeldBar.style.display = 'flex';
  const topGround = currentGameState.topGroundCard;
  if (groundMeldTitle) {
    groundMeldTitle.textContent = '📥 ከመሬት ለማንሳት 41 ማውረድ አለብህ';
  }
  if (topGround && groundTargetCardBadge) {
    groundTargetCardBadge.textContent = `ካርታ: [ ${topGround.rank}${topGround.suit} ]`;
  }
  if (forfeitGroundBtn) {
    forfeitGroundBtn.style.display = 'inline-block';
  }
  updateGroundMeldBar();
}

// Open Wered (Meld to table) Mode
function openWeredMeldBar() {
  if (!currentGameState || !groundMeldBar) return;
  currentMeldBarMode = 'wered';
  groundMeldBar.style.display = 'flex';
  const hasAlreadyOpened = currentGameState.tableMelds && currentGameState.tableMelds[userId] && currentGameState.tableMelds[userId].length > 0;

  if (groundMeldTitle) {
    groundMeldTitle.textContent = hasAlreadyOpened ? '📥 ካርታዎችን ወደ ጠረጴዛ አውርድ' : '📥 ለመውረድ ቢያንስ 41 ነጥብ ትሪስ ምረጥ';
  }
  if (groundTargetCardBadge) {
    groundTargetCardBadge.textContent = hasAlreadyOpened ? 'መውረድ' : 'መጀመሪያ ማውረድ (41+)';
  }
  if (forfeitGroundBtn) {
    forfeitGroundBtn.style.display = 'none'; // Only applies when taking from ground
  }
  updateGroundMeldBar();
}

function handleWeredAction() {
  if (!currentGameState || currentGameState.status !== 'PLAYING') return;
  if (currentGameState.currentTurnPlayerId !== userId) {
    return alert('የአንተ ተራ አይደለም!');
  }

  const selectedCards = (currentGameState.myHand || []).filter(c =>
    selectedCardsSet.has(String(c.id)) || selectedCardsSet.has(c.id)
  );

  // Allow laying down a 2-card Dube pair (ጥንድ)
  if (selectedCards.length === 2) {
    const [c1, c2] = selectedCards;
    const jk1 = isWildJoker(c1, currentGameState.jokerRank, currentGameState.jokerSuits);
    const jk2 = isWildJoker(c2, currentGameState.jokerRank, currentGameState.jokerSuits);
    const r1 = c1.isFalseJoker ? currentGameState.jokerRank : c1.rank;
    const r2 = c2.isFalseJoker ? currentGameState.jokerRank : c2.rank;
    const validPair = jk1 || jk2 || (r1 === r2 && c1.suit === c2.suit);
    if (!validPair) {
      showSortToast('⚠️ የተመረጠው ጥንድ (ዱቤ) ትክክል አይደለም! ተመሳሳይ ቁጥር እና ተመሳሳይ ምልክት መሆን አለበት (ወይም ጆከር)።');
      return;
    }
    const pts = getMeldPointsClient(selectedCards, currentGameState.jokerRank, currentGameState.jokerSuits);
    executeMeldDown([selectedCards], pts);
    return;
  }

  // If cards are already selected, try to meld them directly
  if (selectedCards.length >= 3) {
    let validPartition = partitionIntoValidMelds(
      selectedCards,
      currentGameState.jokerRank,
      currentGameState.jokerSuits
    );
    if (!validPartition && selectedCards.length === 13) {
      const dube = findDubeWinClient(selectedCards, currentGameState.jokerRank, currentGameState.jokerSuits);
      if (dube) {
        validPartition = [dube.tris, ...dube.pairs];
      }
    }
    if (!validPartition) {
      showSortToast('⚠️ የተመረጠው ትሪስ ትክክል አይደለም!');
      return;
    }

    let totalPts = 0;
    validPartition.forEach(g => { totalPts += getMeldPointsClient(g, currentGameState.jokerRank, currentGameState.jokerSuits); });

    // Direct meld execution!
    executeMeldDown(validPartition, totalPts);
    return;
  }

  showSortToast('👉 ለማውረድ ትሪስ (3+ ካርታ) ወይም የዱቤ ጥንድ (2 ተመሳሳይ ካርታ) መርጠህ "ውረድ" ን ተጫን!');
}

function getRankPointClient(rank) {
  if (!rank) return 0;
  if (rank === 'A') return 11;
  if (['K', 'Q', 'J', '10'].includes(rank)) return 10;
  return parseInt(rank, 10) || 0;
}

function getMeldPointsClient(meld, jokerRank, jokerSuits) {
  if (!meld || meld.length === 0) return 0;
  const isJk = (c) => isWildJoker(c, jokerRank, jokerSuits);

  // Conquer Exceptional Rule: 4 of a kind of A, K, Q, or J laid down together = 41 points! (3-card J-Q-K tris = 30)
  if (meld.length === 4) {
    const naturals = meld.filter(c => !isJk(c));
    const getEffRank = (c) => (c.isFalseJoker ? jokerRank : c.rank);
    const firstRank = naturals.length > 0 ? getEffRank(naturals[0]) : null;
    if (firstRank && ['A', 'K', 'Q', 'J'].includes(firstRank) && naturals.every(c => getEffRank(c) === firstRank)) {
      const jokers = meld.filter(isJk);
      if (jokers.every(jk => !jk.assignedCard || !jk.assignedCard.rank || jk.assignedCard.rank === firstRank)) {
        return 41;
      }
    }
  }

  const jkOpts = getJokerReplacementOptionsClient(meld, jokerRank, jokerSuits);
  let total = 0;
  for (const c of meld) {
    if (c.isFalseJoker) {
      total += jokerRank ? getRankPointClient(jokerRank) : (c.pointValue || 0);
    } else if (isJk(c)) {
      if (c.assignedCard && c.assignedCard.rank) {
        total += getRankPointClient(c.assignedCard.rank);
      } else if (jkOpts.length > 0) {
        total += Math.max(...jkOpts.map(o => getRankPointClient(o.rank)));
      } else {
        total += c.pointValue || 0;
      }
    } else {
      total += c.pointValue || getRankPointClient(c.rank);
    }
  }
  return total;
}

function getJokerReplacementOptionsClient(meld, jokerRank, jokerSuits) {
  if (!meld || meld.length < 3) return [];
  const isJk = (c) => isWildJoker(c, jokerRank, jokerSuits);
  const jokers = meld.filter(isJk);
  if (jokers.length !== 1) return [];
  const naturals = meld.filter(c => !isJk(c));
  if (naturals.length < 2) return [];
  const getRank = (c) => (c.isFalseJoker ? jokerRank : c.rank);
  const RANK_ORD = { 'A': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13 };

  const firstRank = getRank(naturals[0]);
  if (firstRank && naturals.every(c => getRank(c) === firstRank)) {
    const usedSuits = new Set(naturals.map(c => c.suit));
    return ['♠', '♥', '♦', '♣'].filter(s => !usedSuits.has(s)).map(suit => ({ rank: firstRank, suit }));
  }

  const nonFalse = naturals.filter(c => !c.isFalseJoker);
  const suit = nonFalse.length > 0 ? nonFalse[0].suit : naturals[0].suit;
  if (!nonFalse.every(c => c.suit === suit)) return [];
  if (naturals.some(c => c.isFalseJoker) && jokerSuits && !jokerSuits.includes(suit)) return [];
  const numToRank = (n) => (n === 1 || n === 14 ? 'A' : n === 11 ? 'J' : n === 12 ? 'Q' : n === 13 ? 'K' : String(n));
  const options = [];
  const seen = new Set();
  const addOpt = (rank) => {
    const key = `${rank}${suit}`;
    if (!seen.has(key)) { seen.add(key); options.push({ rank, suit }); }
  };

  const checkOrder = (orderFn) => {
    const nums = naturals.map(c => orderFn(getRank(c))).sort((a, b) => a - b);
    for (let i = 0; i < nums.length - 1; i++) { if (nums[i] === nums[i + 1]) return; }
    const min = nums[0], max = nums[nums.length - 1], span = max - min + 1;
    const missing = [];
    for (let n = min; n <= max; n++) { if (!nums.includes(n)) missing.push(n); }
    if (missing.length === 1 && span === meld.length) {
      addOpt(numToRank(missing[0]));
    } else if (missing.length === 0 && span === meld.length - 1) {
      if (min - 1 >= 1) addOpt(numToRank(min - 1));
      if (max + 1 <= 14) addOpt(numToRank(max + 1));
    }
  };
  checkOrder(r => RANK_ORD[r]);
  checkOrder(r => (r === 'A' ? 14 : RANK_ORD[r]));
  return options;
}

function promptJokerDesignations(melds, onDone) {
  const jRank = currentGameState ? currentGameState.jokerRank : null;
  const jSuits = currentGameState ? currentGameState.jokerSuits : null;
  const pending = [];

  for (const group of melds) {
    const jk = group.find(c => isWildJoker(c, jRank, jSuits));
    if (jk && !jk.assignedCard) {
      const opts = getJokerReplacementOptionsClient(group, jRank, jSuits);
      if (opts.length === 1) {
        jk.assignedCard = opts[0];
      } else if (opts.length > 1) {
        pending.push({ group, joker: jk, options: opts });
      }
    }
  }

  if (pending.length === 0) {
    onDone(melds);
    return;
  }

  const modal = document.getElementById('jokerAssignModal');
  const optionsEl = document.getElementById('jokerAssignOptions');
  const promptEl = document.getElementById('jokerAssignPrompt');
  const cancelBtn = document.getElementById('cancelJokerAssignBtn');
  if (!modal || !optionsEl) {
    pending.forEach(p => { p.joker.assignedCard = p.options[0]; });
    onDone(melds);
    return;
  }

  let idx = 0;
  function showNext() {
    if (idx >= pending.length) {
      modal.style.display = 'none';
      onDone(melds);
      return;
    }
    const item = pending[idx];
    const groupDesc = item.group.filter(c => c !== item.joker).map(c => `${c.rank}${c.suit}`).join(' ');
    if (promptEl) {
      promptEl.textContent = `[ ${groupDesc} + ጆከር ] ውስጥ ጆከሩ እንደ ስንት እንደሚቆጠር ምረጥ፦`;
    }
    optionsEl.innerHTML = item.options.map((opt, oIdx) => {
      const isRed = opt.suit === '♥' || opt.suit === '♦';
      return `<button type="button" class="btn-primary joker-opt-btn" data-opt-idx="${oIdx}" style="width: auto; padding: 10px 18px; font-size: 16px; font-weight: 900; background: #f8fafc; color: ${isRed ? '#dc2626' : '#0f172a'}; border: 2px solid #cbd5e1; border-radius: 10px; cursor: pointer;">${opt.rank}${opt.suit}</button>`;
    }).join('');

    optionsEl.querySelectorAll('.joker-opt-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const chosen = item.options[Number(btn.getAttribute('data-opt-idx'))];
        item.joker.assignedCard = chosen;
        idx++;
        showNext();
      });
    });

    modal.style.display = 'flex';
  }

  if (cancelBtn) {
    cancelBtn.onclick = () => { modal.style.display = 'none'; };
  }
  showNext();
}

function executeMeldDown(melds, totalPts) {
  promptJokerDesignations(melds, (assignedMelds) => {
    playCardSound();
    const meldedCardIds = new Set(assignedMelds.flat().map(c => String(c.id)));

    // Optimistically remove melded cards so hand does not scramble
    playerOrderedCardIds = playerOrderedCardIds.filter(id => !meldedCardIds.has(String(id)));
    if (currentGameState && currentGameState.myHand) {
      currentGameState.myHand = currentGameState.myHand.filter(c => !meldedCardIds.has(String(c.id)));
      renderPlayerHand(currentGameState.myHand);
    }

    socket.emit('lay_down_melds', {
      roomId: currentRoomId,
      userId,
      melds: assignedMelds
    });

    selectedCardsSet.clear();
    selectedCardId = null;
    if (groundMeldBar) groundMeldBar.style.display = 'none';
  });
}

if (weredBtn) {
  weredBtn.addEventListener('click', handleWeredAction);
}

function handleGebiAction() {
  if (!currentGameState || currentGameState.status !== 'PLAYING') return;
  if (currentGameState.currentTurnPlayerId !== userId) {
    return showSortToast('⚠️ የአንተ ተራ አይደለም!');
  }

  if (currentGameState.turnState !== 'AWAITING_DISCARD') {
    return showSortToast('⚠️ ገቢ (GEBI) ለማድረግ መጀመሪያ ካርታ አንሳ!');
  }

  if (currentGameState.drewFromBase) {
    return showSortToast('⚠️ የተገለበጠውን (የቂጡን) ካርታ ስትስብ ገቢ (GEBI) ማድረግ አይቻልም!');
  }

  const selectedCards = (currentGameState.myHand || []).filter(c =>
    selectedCardsSet.has(String(c.id)) || selectedCardsSet.has(c.id)
  );

  if (selectedCards.length !== 1) {
    return showSortToast('👉 ገቢ ለማድረግ ከእጅህ 1 ካርታ ብቻ ምረጥ!');
  }

  const card = selectedCards[0];
  const tableMelds = currentGameState.tableMelds || {};
  let foundTarget = null;

  for (const ownerId of Object.keys(tableMelds)) {
    const meldsList = tableMelds[ownerId] || [];
    for (let mIdx = 0; mIdx < meldsList.length; mIdx++) {
      if (isCardGebiToMeld(card, meldsList[mIdx], currentGameState.jokerRank, currentGameState.jokerSuits)) {
        foundTarget = { ownerId, meldIndex: mIdx };
        break;
      }
    }
    if (foundTarget) break;
  }

  if (!foundTarget) {
    return showSortToast(`⚠️ [ ${card.rank}${card.suit} ] ጠረጴዛው ላይ ካሉት ቡድኖች ጋር ገቢ መሆን አይችልም!`);
  }

  playCardSound();
  playerOrderedCardIds = playerOrderedCardIds.filter(id => id !== card.id);
  currentGameState.myHand = currentGameState.myHand.filter(c => c.id !== card.id);
  selectedCardsSet.clear();
  selectedCardId = null;
  renderPlayerHand(currentGameState.myHand);

  socket.emit('attach_gebi_card', {
    roomId: currentRoomId,
    userId,
    targetOwnerId: foundTarget.ownerId,
    meldIndex: foundTarget.meldIndex,
    cardId: card.id
  });
  lastGebiFlashTarget = { ownerId: foundTarget.ownerId, meldIndex: foundTarget.meldIndex, at: Date.now() };
  showSortToast(`📥 [ ${card.rank}${card.suit} ] ገቢ ተደረገ!`);
}

if (gebiBtn) {
  gebiBtn.addEventListener('click', handleGebiAction);
}

function handleJokerTekaAction() {
  if (!currentGameState || currentGameState.status !== 'PLAYING') return;
  if (currentGameState.currentTurnPlayerId !== userId) {
    return showSortToast('⚠️ የአንተ ተራ አይደለም!');
  }

  const selectedCards = (currentGameState.myHand || []).filter(c =>
    selectedCardsSet.has(String(c.id)) || selectedCardsSet.has(c.id)
  );
  if (selectedCards.length !== 1) {
    return showSortToast('👉 ጆከር ለመተካት ከእጅህ 1 ትክክለኛ መተኪያ ካርታ ምረጥ!');
  }

  const card = selectedCards[0];
  if (isWildJoker(card, currentGameState.jokerRank, currentGameState.jokerSuits)) {
    return showSortToast('⚠️ ጆከርን በጆከር መተካት አይቻልም!');
  }

  const tableMelds = currentGameState.tableMelds || {};
  let foundTarget = null;
  for (const ownerId of Object.keys(tableMelds)) {
    const meldsList = tableMelds[ownerId] || [];
    for (let mIdx = 0; mIdx < meldsList.length; mIdx++) {
      const group = meldsList[mIdx];
      const jk = group.find(c => c.isJoker || c.rank === currentGameState.jokerRank);
      if (!jk) continue;
      if (jk.assignedCard) {
        if (jk.assignedCard.rank === card.rank && jk.assignedCard.suit === card.suit) {
          foundTarget = { ownerId, meldIndex: mIdx };
          break;
        }
      } else {
        const opts = getJokerReplacementOptionsClient(group, currentGameState.jokerRank, currentGameState.jokerSuits);
        if (opts.some(o => o.rank === card.rank && o.suit === card.suit)) {
          foundTarget = { ownerId, meldIndex: mIdx };
          break;
        }
      }
    }
    if (foundTarget) break;
  }

  if (!foundTarget) {
    return showSortToast(`⚠️ [ ${card.rank}${card.suit} ] ጠረጴዛው ላይ ያለውን ጆከር መተካት አይችልም!`);
  }

  playCardSound();
  selectedCardsSet.clear();
  selectedCardId = null;

  socket.emit('swap_joker', {
    roomId: currentRoomId,
    userId,
    targetOwnerId: foundTarget.ownerId,
    meldIndex: foundTarget.meldIndex,
    naturalCardId: card.id
  });
  showSortToast(`🔄 ጆከሩን በ [ ${card.rank}${card.suit} ] ተክተህ ጆከሩን ወደ እጅህ ወስደሃል!`);
}

if (jokerTekaBtn) {
  jokerTekaBtn.addEventListener('click', handleJokerTekaAction);
}

// Live update points and hint in Ground Meld Bar as cards are selected
function updateGroundMeldBar() {
  refreshGebiEligibleHighlights();
  if (!groundMeldBar || groundMeldBar.style.display === 'none') return;
  if (!currentGameState || !currentGameState.myHand) return;

  const selectedCards = currentGameState.myHand.filter(c => selectedCardsSet.has(c.id) || selectedCardsSet.has(String(c.id)));
  const jokerRank = currentGameState.jokerRank;
  const hasAlreadyOpened = currentGameState.tableMelds && currentGameState.tableMelds[userId] && currentGameState.tableMelds[userId].length > 0;

  // Attempt to partition selected cards into valid melds
  const validPartition = partitionIntoValidMelds(selectedCards, jokerRank);

  let totalPts = 0;
  if (validPartition) {
    validPartition.forEach(g => { totalPts += getMeldPointsClient(g, jokerRank, currentGameState.jokerSuits); });
  } else {
    selectedCards.forEach(c => { totalPts += c.isFalseJoker ? getRankPointClient(jokerRank) : (c.pointValue || 0); });
  }

  groundMeldPointsVal.textContent = totalPts;

  if (selectedCards.length === 0) {
    if (currentMeldBarMode === 'wered') {
      groundMeldHintText.textContent = hasAlreadyOpened
        ? '👉 ወደ ጠረጴዛ ለማውረድ የሚሆኑ ትሪሶችን ከእጅህ ምረጥ!'
        : '👉 ለመጀመሪያ ጊዜ ለመውረድ 41 የሚሞሉትን ካርታዎች ከእጅህ ምረጥ!';
    } else {
      groundMeldHintText.textContent = '👉 ከመሬት ለማንሳት 41 የሚሞሉትን ካርታዎች ከእጅህ ምረጥ!';
    }
    groundMeldHintText.style.color = '#f5b041';
    confirmGroundMeldBtn.disabled = true;
    confirmGroundMeldBtn.style.opacity = '0.5';
    confirmGroundMeldBtn.textContent = currentMeldBarMode === 'wered' ? '✅ አውርድ' : '✅ 41 ሞልቷል - አውርድና አንሳ';
  } else if (!validPartition) {
    const isMultipleJokers = selectedCards.filter(c => isWildJoker(c, currentGameState.jokerRank, currentGameState.jokerSuits) || isSekaWildJoker(c)).length > 1;
    if (isMultipleJokers) {
      groundMeldHintText.textContent = `⚠️ ተከታታይ ጆከር ማድረግ አይቻልም! በአንድ ቡድን ውስጥ ከአንድ ጆከር በላይ መጠቀም አይቻልም!`;
    } else {
      groundMeldHintText.textContent = `⚠️ የተመረጡት ካርታዎች (${selectedCards.length}) ትክክለኛ ትሪስ አልሰሩም! 3 ወይም 4 የሚሆኑ ተመሳሳይ ወይም ተከታታይ ካርታዎችን ምረጥ!`;
    }
    groundMeldHintText.style.color = '#f87171';
    confirmGroundMeldBtn.disabled = true;
    confirmGroundMeldBtn.style.opacity = '0.5';
    confirmGroundMeldBtn.textContent = currentMeldBarMode === 'wered' ? '✅ አውርድ' : '✅ 41 ሞልቷል - አውርድና አንሳ';
  } else if (!hasAlreadyOpened && totalPts < 41) {
    const meldNames = validPartition.map(m => m.map(c => c.rank + c.suit).join('-')).join(' + ');
    if (currentMeldBarMode === 'wered') {
      groundMeldHintText.textContent = `⚠️ ${totalPts} ነጥብ (${meldNames}) — ከገቢ ጋር ተደምሮ 41 እንዲሞላ አውርደህ ገቢ አድርግ!`;
      groundMeldHintText.style.color = '#fbbf24';
      confirmGroundMeldBtn.disabled = false;
      confirmGroundMeldBtn.style.opacity = '1';
      confirmGroundMeldBtn.textContent = '✅ አውርድ (ከገቢ ጋር 41+)';
    } else {
      groundMeldHintText.textContent = `⚠️ ${totalPts} ነጥብ ብቻ ነው (${meldNames})! 41 አልሞላም — እባክህ ሌላ ትሪስ ጨምር!`;
      groundMeldHintText.style.color = '#f87171';
      confirmGroundMeldBtn.disabled = true;
      confirmGroundMeldBtn.style.opacity = '0.5';
      confirmGroundMeldBtn.textContent = '✅ 41 ሞልቷል - አውርድና አንሳ';
    }
  } else {
    // Reached 41 or has already opened!
    const meldNames = validPartition.map(m => m.map(c => c.rank + c.suit).join('-')).join(' + ');
    if (currentMeldBarMode === 'wered') {
      groundMeldHintText.textContent = `✅ ${totalPts} ነጥብ (${meldNames})! አሁን ወደ ጠረጴዛ ማውረድ ትችላለህ!`;
      confirmGroundMeldBtn.textContent = '✅ አውርድ (ወደ ጠረጴዛ)';
    } else {
      groundMeldHintText.textContent = `✅ ${totalPts} ነጥብ ሞልቷል (${meldNames})! አውርደህ ከመሬት ማንሳት ትችላለህ!`;
      confirmGroundMeldBtn.textContent = '✅ 41 ሞልቷል - አውርድና አንሳ';
    }
    groundMeldHintText.style.color = '#4ade80';
    confirmGroundMeldBtn.disabled = false;
    confirmGroundMeldBtn.style.opacity = '1';
  }
}

// Confirm Ground Meld or Wered Lay Down
confirmGroundMeldBtn.addEventListener('click', () => {
  if (!currentGameState || !currentGameState.myHand) return;
  const selectedCards = currentGameState.myHand.filter(c => selectedCardsSet.has(c.id) || selectedCardsSet.has(String(c.id)));
  const validPartition = partitionIntoValidMelds(selectedCards, currentGameState.jokerRank, currentGameState.jokerSuits);

  let totalPts = 0;
  if (validPartition) {
    validPartition.forEach(g => { totalPts += getMeldPointsClient(g, currentGameState.jokerRank, currentGameState.jokerSuits); });
  } else {
    selectedCards.forEach(c => { totalPts += c.isFalseJoker ? getRankPointClient(currentGameState.jokerRank) : (c.pointValue || 0); });
  }

  const hasAlreadyOpened = currentGameState.tableMelds && currentGameState.tableMelds[userId] && currentGameState.tableMelds[userId].length > 0;

  if (currentMeldBarMode === 'wered') {
    if (!validPartition) {
      return alert('ያልተሟላ ወይም የተሳሳተ ትሪስ ነው!');
    }
    executeMeldDown(validPartition, totalPts);
    return;
  }

  if (!validPartition || totalPts < 41) {
    // If player insists on confirming with < 41 when drawing from ground: they forfeit (kelelw gin yeshenefal)
    socket.emit('forfeit_ground_fail', { roomId: currentRoomId, userId });
    groundMeldBar.style.display = 'none';
    selectedCardsSet.clear();
    selectedCardId = null;
    return;
  }

  playCardSound();
  socket.emit('draw_ground_with_melds', {
    roomId: currentRoomId,
    userId,
    melds: validPartition
  });

  groundMeldBar.style.display = 'none';
  selectedCardsSet.clear();
  selectedCardId = null;
  renderPlayerHand(currentGameState.myHand);
});

// Forfeit Ground Draw (kelelw gin yeshenefal)
forfeitGroundBtn.addEventListener('click', () => {
  if (!currentRoomId) return;
  if (confirm('⚠️ ከመሬት ስላነሳህ 41 የሚሞላ መውረድ አለብህ! እጅ መስጠት ትፈልጋለህ?')) {
    socket.emit('forfeit_ground_fail', { roomId: currentRoomId, userId });
    groundMeldBar.style.display = 'none';
    selectedCardsSet.clear();
    selectedCardId = null;
  }
});

// Cancel Ground Draw
cancelGroundMeldBtn.addEventListener('click', () => {
  if (groundMeldBar) groundMeldBar.style.display = 'none';
  selectedCardsSet.clear();
  selectedCardId = null;
  if (currentGameState && currentGameState.myHand) {
    renderPlayerHand(currentGameState.myHand);
  }
});

// Draw Card (Flipped Base Card underneath deck)
if (baseJokerCardContainer) {
  baseJokerCardContainer.addEventListener('click', (e) => {
    e.stopPropagation();
    handleDrawAction('base');
  });
}

// Draw Card (Stock deck) - Both Slot & Button
stockDeckSlot.addEventListener('click', (e) => {
  if (currentGameState && currentGameState.status === 'FINISHED' && currentGameState.remainingDeckCards && currentGameState.remainingDeckCards.length > 0) {
    e.stopPropagation();
    openRemainingDeckModal(currentGameState.remainingDeckCards);
    return;
  }
  if (e.target !== drawDeckBtn) handleDrawAction('deck');
});
drawDeckBtn.addEventListener('click', () => handleDrawAction('deck'));

// Draw Card (Ground / Meret) - Both Slot & Button
groundDiscardSlot.addEventListener('click', (e) => {
  if (e.target !== takeGroundBtn) handleDrawAction('ground');
});
takeGroundBtn.addEventListener('click', () => handleDrawAction('ground'));

// Discard Selected Card to Ground (መሬት ጣል)
discardBtn.addEventListener('click', () => {
  if (!selectedCardId && selectedCardsSet.size === 0) return alert('ከእጅህ አንድ የሚጣል ካርታ ምረጥ!');
  if (!currentGameState || currentGameState.turnState !== 'AWAITING_DISCARD') {
    return alert('ካርታ ከመጣልህ በፊት መጀመሪያ ካርታ መሳብ አለብህ!');
  }

  // Handle Seka Discard
  if (currentGameState.gameType === 'SEKA') {
    const cardToDiscard = selectedCardId || Array.from(selectedCardsSet)[0];
    if (!cardToDiscard) return alert('ከእጅህ አንድ የሚጣል ካርታ ምረጥ!');
    playCardSound();

    if (cardToDiscard) {
      playerOrderedCardIds = playerOrderedCardIds.filter(id => id !== cardToDiscard);
      selectedCardsSet.delete(cardToDiscard);
      if (selectedCardId === cardToDiscard) selectedCardId = null;
      if (currentGameState && currentGameState.myHand) {
        currentGameState.myHand = currentGameState.myHand.filter(c => c.id !== cardToDiscard);
        renderPlayerHand(currentGameState.myHand);
      }
    }

    socket.emit('discard_seka_card', {
      roomId: currentRoomId,
      userId,
      cardId: cardToDiscard
    });
    return;
  }

  const cardToDiscard = selectedCardId || Array.from(selectedCardsSet)[0];
  if (selectedCardsSet.size > 1) {
    showSortToast('⚠️ መሬት ለመጣል 1 ካርታ ብቻ ይምረጡ!');
    return;
  }
  const cardObj = currentGameState.myHand?.find(c => c.id === cardToDiscard);
  const remainingAfterDiscard = (currentGameState.myHand || []).filter(c => c.id !== cardToDiscard);
  const isLastCardWin = remainingAfterDiscard.length === 0;

  const isWinningHand = isLastCardWin;

  // If user drew from ground without having opened, they must close & win (or reach 41)
  if (currentGameState.mustMeld41 && !isWinningHand) {
    showSortToast('⚠️ ከመሬት ስላነሳህ 41 የሚሞላ መውረድ አለብህ!');
    return;
  }

  // Rule: GEBI (ገቢ) Restriction on Discarding (exempt final winning discard!)
  if (!isWinningHand && cardObj && isCardGebiToTable(cardObj, currentGameState.tableMelds, currentGameState.jokerRank, currentGameState.jokerSuits)) {
    showSortToast(`⚠️ [ ${cardObj.rank}${cardObj.suit} ] ወደ ጠረጴዛው የወረደ ካርታ ገቢ (GEBI) ስለሚሆን ወደ መሬት መጣል አትችልም! ጠረጴዛው ላይ ገቢ አድርግ ወይም ሌላ ካርታ ጣል!`);
    return;
  }

  playCardSound();

  // Optimistically remove the discarded card from player's hand immediately so remaining cards never scramble!
  if (cardToDiscard) {
    playerOrderedCardIds = playerOrderedCardIds.filter(id => id !== cardToDiscard);
    if (currentGameState && currentGameState.myHand) {
      currentGameState.myHand = currentGameState.myHand.filter(c => c.id !== cardToDiscard);
      renderPlayerHand(currentGameState.myHand);
    }
  }

  socket.emit('discard_card', {
    roomId: currentRoomId,
    userId,
    cardId: cardToDiscard,
    toGebi: false,
    melds: null
  });
  selectedCardsSet.clear();
  selectedCardId = null;
  updateTakeGroundButton();
});

// Seka Win Button (ሴካ አሸንፍ)
const sekaWinBtn = document.getElementById('sekaWinBtn');
if (sekaWinBtn) {
  sekaWinBtn.addEventListener('click', () => {
    if (!currentGameState || currentGameState.gameType !== 'SEKA') return;
    if (currentGameState.currentTurnPlayerId !== userId) {
      showSortToast('⚠️ የአንተ ተራ አይደለም!');
      return;
    }
    if (currentGameState.turnState !== 'AWAITING_DISCARD') {
      showSortToast('⚠️ ለማሸነፍ መጀመሪያ 1 ካርታ አንሳ!');
      return;
    }

    if (selectedCardsSet.size > 1) {
      showSortToast('⚠️ ለመዝጋት 1 ተጣይ ካርታ ብቻ ይምረጡ (ወይም ምንም ሳይመርጡ ይጫኑ)!');
      return;
    }
    const discardCard = selectedCardId || (selectedCardsSet.size === 1 ? Array.from(selectedCardsSet)[0] : null);
    playCardSound();
    socket.emit('claim_seka_win', {
      roomId: currentRoomId,
      userId,
      discardCardId: discardCard
    });
  });
}

// Conquer Button (ኮንከር!)
if (conquerBtn) {
  conquerBtn.addEventListener('click', () => {
    triggerConquer();
  });
}

function triggerConquer() {
  if (!currentGameState || currentGameState.currentTurnPlayerId !== userId) return alert('Not your turn!');
  if (currentGameState.turnState !== 'AWAITING_DISCARD') {
    return alert('ካርታ ከመጣልህ በፊት መጀመሪያ ካርታ መሳብ አለብህ!');
  }

  const cardToDiscard = selectedCardId || currentGameState._tetayCardId || (currentGameState.myHand && currentGameState.myHand[currentGameState.myHand.length - 1]?.id);
  if (!cardToDiscard) return alert('መሬት ላይ የሚጣለውን የመጨረሻ ተጣይ ካርታ ምረጥ!');

  const remainingHand = currentGameState.myHand.filter(c => c.id !== cardToDiscard);
  const melds = currentGameState._winningMelds || autoGroupHandIntoMelds(remainingHand);

  socket.emit('discard_card', {
    roomId: currentRoomId,
    userId,
    cardId: cardToDiscard,
    toGebi: true,
    melds
  });
}

// Rule 8: Poke Button
pokeBtn.addEventListener('click', () => {
  if (!currentRoomId) return;
  playPokeSound();
  socket.emit('poke_player', { roomId: currentRoomId, userId });
});

function moveSelectedCard(dir) {
  if (!selectedCardId || !currentGameState || !currentGameState.myHand) return;
  const idx = currentGameState.myHand.findIndex(c => c.id === selectedCardId);
  const targetIdx = idx + dir;
  if (idx !== -1 && targetIdx >= 0 && targetIdx < currentGameState.myHand.length) {
    const temp = currentGameState.myHand[idx];
    currentGameState.myHand[idx] = currentGameState.myHand[targetIdx];
    currentGameState.myHand[targetIdx] = temp;
    playerOrderedCardIds = currentGameState.myHand.map(c => c.id);
    playCardSound();
    renderPlayerHand(currentGameState.myHand);
  }
}

// Keyboard Left/Right Arrow keys to manually shift cards smoothly
window.addEventListener('keydown', (e) => {
  if (!selectedCardId || !currentGameState || !currentGameState.myHand) return;
  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    moveSelectedCard(-1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    moveSelectedCard(1);
  }
});

// Toggle Groups View
if (groupMeldsBtn) {
  groupMeldsBtn.addEventListener('click', () => {
    isGroupViewActive = !isGroupViewActive;
    groupMeldsBtn.textContent = isGroupViewActive ? '🃏 View in Single Line' : '🗂️ View in Groups';
    groupMeldsBtn.style.background = isGroupViewActive ? '#38bdf8' : 'rgba(15, 23, 42, 0.85)';
    groupMeldsBtn.style.color = isGroupViewActive ? '#000' : '#fff';
    renderPlayerHand(currentGameState.myHand);
  });
}

// Rank ordering maps
const RANK_VALUES = {
  'A': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6,
  '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13
};

const RANK_ORDER = {
  'A': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6,
  '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13
};

function isSequenceSameSuit(cards) {
  if (!cards || cards.length < 3) return false;
  const suit = cards[0].suit;
  if (!cards.every(c => c.suit === suit)) return false;

  const isConsecutive = (numbers) => {
    for (let i = 0; i < numbers.length - 1; i++) {
      if (numbers[i + 1] - numbers[i] !== 1) return false;
    }
    return true;
  };

  const orderAAs1 = cards.map(c => RANK_ORDER[c.rank]).sort((a, b) => a - b);
  if (isConsecutive(orderAAs1)) return true;

  const orderAAs14 = cards.map(c => (c.rank === 'A' ? 14 : RANK_ORDER[c.rank])).sort((a, b) => a - b);
  if (isConsecutive(orderAAs14)) return true;

  return false;
}

function canFormSequenceWithJoker(naturalCards, jokerCount, targetLength) {
  const suit = naturalCards[0].suit;
  if (!naturalCards.every(c => c.suit === suit)) return false;

  const testSequence = (orderMap) => {
    const nums = naturalCards.map(c => orderMap(c.rank)).sort((a, b) => a - b);
    for (let i = 0; i < nums.length - 1; i++) {
      if (nums[i] === nums[i + 1]) return false;
    }
    const span = nums[nums.length - 1] - nums[0] + 1;
    const missing = span - nums.length;
    return span <= targetLength && missing <= jokerCount;
  };

  const as1 = testSequence(r => RANK_ORDER[r]);
  const as14 = testSequence(r => (r === 'A' ? 14 : RANK_ORDER[r]));
  return as1 || as14;
}

function isNaturalMeld(cards) {
  if (!cards || (cards.length !== 3 && cards.length !== 4)) return false;
  if (cards.some(c => c.isJoker || c.isMainJoker || c.isFalseJoker)) return false;
  if (isSequenceSameSuit(cards)) return true;
  if (cards.every(c => c.rank === cards[0].rank)) {
    const suits = new Set(cards.map(c => c.suit));
    return suits.size === cards.length;
  }
  return false;
}

function isWildJoker(c, jokerRank, jokerSuits) {
  if (!c) return false;
  if (c.isFalseJoker) return false; // False joker is NEVER wild!
  if (c.isJoker && !c.isFalseJoker) return true;
  if (jokerRank && c.rank === jokerRank) {
    if (!jokerSuits || jokerSuits.includes(c.suit)) return true;
  }
  return false;
}

function isValidTris(cards, jokerRank, jokerSuits) {
  if (!cards || cards.length !== 3) return false;
  if (isNaturalMeld(cards)) return true;

  const isJk = (c) => isWildJoker(c, jokerRank, jokerSuits);
  const jokerCount = cards.filter(isJk).length;
  if (jokerCount > 1) return false;

  const naturalCards = cards.filter(c => !isJk(c));
  const getRank = (c) => (c.isFalseJoker ? jokerRank : c.rank);

  // Case 1: Pure Tris (Set of 3 same rank, or False Joker substituting designated rank)
  if (jokerCount === 0) {
    const r0 = getRank(naturalCards[0]);
    if (r0 && getRank(naturalCards[1]) === r0 && getRank(naturalCards[2]) === r0) {
      const nonFalse = naturalCards.filter(c => !c.isFalseJoker);
      const nonFalseSuits = new Set(nonFalse.map(c => c.suit));
      if (nonFalseSuits.size !== nonFalse.length) return false;
      const falseCount = naturalCards.length - nonFalse.length;
      if (falseCount === 0) return nonFalseSuits.size === 3;
      const availForFalse = (jokerSuits || ['♠', '♥', '♦', '♣']).filter(s => !nonFalseSuits.has(s));
      return availForFalse.length >= falseCount;
    }
    const nonFalse = naturalCards.filter(c => !c.isFalseJoker);
    const hasFalse = naturalCards.some(c => c.isFalseJoker);
    const seqSuit = nonFalse.length > 0 ? nonFalse[0].suit : naturalCards[0].suit;
    if (!hasFalse || !jokerSuits || jokerSuits.includes(seqSuit)) {
      const cardsWithRanks = naturalCards.map(c => ({ rank: getRank(c), suit: c.isFalseJoker ? seqSuit : c.suit }));
      if (isSequenceSameSuit(cardsWithRanks)) return true;
    }
  }

  // Case 2: Tris with 1 Joker
  if (jokerCount === 1) {
    const r0 = getRank(naturalCards[0]);
    const r1 = getRank(naturalCards[1]);
    if (r0 && r0 === r1) {
      const nonFalse = naturalCards.filter(c => !c.isFalseJoker);
      const nonFalseSuits = new Set(nonFalse.map(c => c.suit));
      if (nonFalseSuits.size === nonFalse.length) return true;
    }
    const nonFalse = naturalCards.filter(c => !c.isFalseJoker);
    const hasFalse = naturalCards.some(c => c.isFalseJoker);
    const seqSuit = nonFalse.length > 0 ? nonFalse[0].suit : naturalCards[0].suit;
    if (!hasFalse || !jokerSuits || jokerSuits.includes(seqSuit)) {
      const s0 = naturalCards[0].isFalseJoker ? seqSuit : naturalCards[0].suit;
      const s1 = naturalCards[1].isFalseJoker ? seqSuit : naturalCards[1].suit;
      if (s0 === s1) {
        if (canFormSequenceWithJoker([
          { rank: r0, suit: s0 },
          { rank: r1, suit: s1 }
        ], 1, 3)) return true;
      }
    }
  }
  return false;
}

function isValidQuatris(cards, jokerRank, jokerSuits) {
  if (!cards || cards.length !== 4) return false;
  if (isNaturalMeld(cards)) return true;

  const isJk = (c) => isWildJoker(c, jokerRank, jokerSuits);
  const jokerCount = cards.filter(isJk).length;
  if (jokerCount > 1) return false;

  const naturalCards = cards.filter(c => !isJk(c));
  const getRank = (c) => (c.isFalseJoker ? jokerRank : c.rank);

  // Case 1: Pure Quatris (4 same rank or 4 sequence same suit)
  if (jokerCount === 0) {
    const r0 = getRank(naturalCards[0]);
    if (r0 && naturalCards.every(c => getRank(c) === r0)) {
      const nonFalse = naturalCards.filter(c => !c.isFalseJoker);
      const nonFalseSuits = new Set(nonFalse.map(c => c.suit));
      if (nonFalseSuits.size !== nonFalse.length) return false;
      const falseCount = naturalCards.length - nonFalse.length;
      if (falseCount === 0) return nonFalseSuits.size === 4;
      const availForFalse = (jokerSuits || ['♠', '♥', '♦', '♣']).filter(s => !nonFalseSuits.has(s));
      return availForFalse.length >= falseCount;
    }
    const nonFalse = naturalCards.filter(c => !c.isFalseJoker);
    const hasFalse = naturalCards.some(c => c.isFalseJoker);
    const seqSuit = nonFalse.length > 0 ? nonFalse[0].suit : naturalCards[0].suit;
    if (!hasFalse || !jokerSuits || jokerSuits.includes(seqSuit)) {
      const cardsWithRanks = naturalCards.map(c => ({ rank: getRank(c), suit: c.isFalseJoker ? seqSuit : c.suit }));
      if (isSequenceSameSuit(cardsWithRanks)) return true;
    }
  }

  // Case 2: Quatris with 1 Joker
  if (jokerCount === 1) {
    const r0 = getRank(naturalCards[0]);
    if (r0 && naturalCards.every(c => getRank(c) === r0)) {
      const nonFalse = naturalCards.filter(c => !c.isFalseJoker);
      const nonFalseSuits = new Set(nonFalse.map(c => c.suit));
      if (nonFalseSuits.size === nonFalse.length) return true;
    }
    const nonFalse = naturalCards.filter(c => !c.isFalseJoker);
    const hasFalse = naturalCards.some(c => c.isFalseJoker);
    const seqSuit = nonFalse.length > 0 ? nonFalse[0].suit : naturalCards[0].suit;
    if (!hasFalse || !jokerSuits || jokerSuits.includes(seqSuit)) {
      const mapped = naturalCards.map(c => ({ rank: getRank(c), suit: c.isFalseJoker ? seqSuit : c.suit }));
      if (mapped.every(c => c.suit === seqSuit)) {
        if (canFormSequenceWithJoker(mapped, 1, 4)) return true;
      }
    }
  }
  return false;
}

function isValidSequenceMeld(cards, jokerRank, jokerSuits) {
  if (!cards || cards.length < 3 || cards.length > 13) return false;
  const isJk = (c) => isWildJoker(c, jokerRank, jokerSuits);
  const jokerCount = cards.filter(isJk).length;
  if (jokerCount > 1) return false;

  const naturalCards = cards.filter(c => !isJk(c));
  const getRank = (c) => (c.isFalseJoker ? jokerRank : c.rank);
  const nonFalse = naturalCards.filter(c => !c.isFalseJoker);
  const hasFalse = naturalCards.some(c => c.isFalseJoker);
  const seqSuit = nonFalse.length > 0 ? nonFalse[0].suit : naturalCards[0].suit;
  if (hasFalse && jokerSuits && !jokerSuits.includes(seqSuit)) return false;

  const mapped = naturalCards.map(c => ({ rank: getRank(c), suit: c.isFalseJoker ? seqSuit : c.suit }));
  if (!mapped.every(c => c.suit === seqSuit)) return false;
  if (jokerCount === 0) return isSequenceSameSuit(mapped);
  return canFormSequenceWithJoker(mapped, 1, cards.length);
}

function isValidConquerMeld(cards, jokerRank, jokerSuits) {
  if (!cards || cards.length < 3) return false;
  if (cards.length === 3) return isValidTris(cards, jokerRank, jokerSuits);
  if (cards.length === 4) return isValidQuatris(cards, jokerRank, jokerSuits);
  return isValidSequenceMeld(cards, jokerRank, jokerSuits);
}

// Partitions a set of selected cards into valid disjoint Conquer melds (any mix of 3, 4, 5+ sequences)
function partitionIntoValidMelds(cards, jokerRank, jokerSuits) {
  if (!cards || cards.length < 3 || cards.length > 14) return null;
  if (isValidConquerMeld(cards, jokerRank, jokerSuits)) return [cards];

  function solve(rem) {
    if (rem.length === 0) return [];
    if (rem.length < 3) return null;
    if (isValidConquerMeld(rem, jokerRank, jokerSuits)) return [rem];

    const pivot = rem[0];
    const rest = rem.slice(1);

    // Try forming a valid meld of size `len` containing `pivot` (prefer 3, 4, 5+ melds)
    const maxLen = Math.min(rem.length - 3, 10); // leave at least 3 cards if not full
    const tryLen = (len, startIdx, chosenIndices) => {
      if (chosenIndices.length === len - 1) {
        const group = [pivot, ...chosenIndices.map(idx => rest[idx])];
        if (!isValidConquerMeld(group, jokerRank, jokerSuits)) return null;
        const chosenSet = new Set(chosenIndices);
        const nextRem = rest.filter((_, idx) => !chosenSet.has(idx));
        const sub = solve(nextRem);
        if (sub) return [group, ...sub];
        return null;
      }
      for (let i = startIdx; i < rest.length; i++) {
        chosenIndices.push(i);
        const found = tryLen(len, i + 1, chosenIndices);
        if (found) return found;
        chosenIndices.pop();
      }
      return null;
    };

    for (let len = 3; len <= maxLen; len++) {
      const res = tryLen(len, 0, []);
      if (res) return res;
    }
    return null;
  }

  return solve(cards);
}

function getRankNum(rank, aceHigh = false) {
  if (rank === 'A' && aceHigh) return 14;
  return RANK_VALUES[rank] || 0;
}

// Rule: In same-rank sets, sandwich colors:
// 2 Reds + 1 Black -> [Red, Black, Red] (e.g. 5♦ 5♠ 5♥)
// 2 Blacks + 1 Red -> [Black, Red, Black] (e.g. 5♠ 5♦ 5♣)
// 2 Reds + 2 Blacks -> [Red, Black, Red, Black]
function orderSameRankSet(cards) {
  if (!cards || cards.length < 3) return cards;

  const isRed = (c) => {
    if (c.suit === '♥' || c.suit === '♦') return true;
    if (c.suit === '♠' || c.suit === '♣') return false;
    return c.color === 'red';
  };
  const reds = cards.filter(isRed);
  const blacks = cards.filter(c => !isRed(c));

  if (cards.length === 3) {
    if (reds.length === 2 && blacks.length === 1) {
      return [reds[0], blacks[0], reds[1]];
    }
    if (blacks.length === 2 && reds.length === 1) {
      return [blacks[0], reds[0], blacks[1]];
    }
  } else if (cards.length === 4) {
    if (reds.length === 2 && blacks.length === 2) {
      return [reds[0], blacks[0], reds[1], blacks[1]];
    }
    if (reds.length === 3 && blacks.length === 1) {
      return [reds[0], blacks[0], reds[1], reds[2]];
    }
    if (blacks.length === 3 && reds.length === 1) {
      return [blacks[0], reds[0], blacks[1], blacks[2]];
    }
  }

  return cards;
}

// Distance in rank between two cards of same suit (1 = consecutive, 2 = 1-gap)
function getCardRankDistance(c1, c2) {
  if (!c1 || !c2 || c1.suit !== c2.suit) return 999;
  const r1 = getRankNum(c1.rank);
  const r2 = getRankNum(c2.rank);
  let dist = Math.abs(r1 - r2);
  // Ace high check: A(1) and K(13) -> dist 1; A(1) and Q(12) -> dist 2
  if ((c1.rank === 'A' && c2.rank === 'K') || (c2.rank === 'A' && c1.rank === 'K')) dist = 1;
  if ((c1.rank === 'A' && c2.rank === 'Q') || (c2.rank === 'A' && c1.rank === 'Q')) dist = 2;
  return dist;
}

// Compare rank for natural sequential ordering
function isCardHigherRank(a, b) {
  if (a.rank === 'A' && (b.rank === 'K' || b.rank === 'Q')) return true;
  if (b.rank === 'A' && (a.rank === 'K' || a.rank === 'Q')) return false;
  if (a.rank === 'A' && (b.rank === '2' || b.rank === '3')) return false;
  if (b.rank === 'A' && (a.rank === '2' || a.rank === '3')) return true;
  return getRankNum(a.rank) > getRankNum(b.rank);
}

// Rule: GEBI (ገቢ) Detection
// Checks if a card can attach to an existing table meld (extends sequence or completes 4-set).
function isCardGebiToMeld(card, meld, jokerRank, jokerSuits, options = { allowWildJoker: true }) {
  if (!card || !meld || meld.length < 3) return false;

  // False Joker CANNOT be used for Gebi (ገቢ) — it may only be part of a meld when laying down!
  if (card.isFalseJoker) return false;

  const isJk = (c) => isWildJoker(c, jokerRank, jokerSuits);
  const naturals = meld.filter(c => !isJk(c));
  if (naturals.length === 0) return false;

  const isSet = naturals.every(c => (c.isFalseJoker ? jokerRank : c.rank) === (naturals[0].isFalseJoker ? jokerRank : naturals[0].rank));
  const nonFalseNaturals = naturals.filter(c => !c.isFalseJoker);
  const suit = nonFalseNaturals.length > 0 ? nonFalseNaturals[0].suit : naturals[0].suit;
  const isSeq = nonFalseNaturals.every(c => c.suit === suit) &&
    (!naturals.some(c => c.isFalseJoker) || !jokerSuits || jokerSuits.includes(suit));

  // Designated Main Joker (ስያሜ ጆከር) can attach via Gebi to any table meld that doesn't already have a wild Joker
  if (isJk(card)) {
    if (options && options.allowWildJoker === false) return false;
    if (meld.some(isJk)) return false; // Rule 14: max 1 wild Joker per meld
    if (isSet && meld.length === 3) return true;
    if (isSeq && meld.length < 13) return true;
    return false;
  }

  // 1. Same-rank set of 3 cards (can take 4th card of same rank)
  if (isSet && meld.length === 3) {
    const setRank = naturals[0].isFalseJoker ? jokerRank : naturals[0].rank;
    const cardRank = card.isFalseJoker ? jokerRank : card.rank;
    const usedSuits = new Set(
      meld
        .map(c => (isJk(c) ? (c.assignedCard && c.assignedCard.suit ? c.assignedCard.suit : null) : c.suit))
        .filter(Boolean)
    );
    if (cardRank === setRank && !usedSuits.has(card.suit)) {
      return true;
    }
  }

  // 2. Same-suit sequence (can extend on either end, including assigned/placed Joker positions and False Joker)
  if (isSeq) {
    if (card.suit !== suit && !(card.isFalseJoker && (!jokerSuits || jokerSuits.includes(suit)))) return false;

    const cardRankEff = card.isFalseJoker ? jokerRank : card.rank;
    const cardNum1 = RANK_ORDER[cardRankEff];
    const cardNum14 = cardRankEff === 'A' ? 14 : RANK_ORDER[cardRankEff];

    const jokersInMeld = meld.filter(isJk);
    const baseRanks = naturals.map(c => (c.isFalseJoker ? jokerRank : c.rank));

    const checkWithExtraRanks = (ranksList) => {
      const numsAs1 = ranksList.map(r => RANK_ORDER[r]).filter(Boolean).sort((a, b) => a - b);
      if (numsAs1.length > 0 && !numsAs1.includes(cardNum1)) {
        if (cardNum1 === numsAs1[0] - 1 || cardNum1 === numsAs1[numsAs1.length - 1] + 1) return true;
      }
      const numsAs14 = ranksList.map(r => (r === 'A' ? 14 : RANK_ORDER[r])).filter(Boolean).sort((a, b) => a - b);
      if (numsAs14.length > 0 && !numsAs14.includes(cardNum14)) {
        if (cardNum14 === numsAs14[0] - 1 || cardNum14 === numsAs14[numsAs14.length - 1] + 1) return true;
      }
      return false;
    };

    const assignedJokers = jokersInMeld.filter(jk => jk.assignedCard && jk.assignedCard.rank);
    if (assignedJokers.length === jokersInMeld.length) {
      return checkWithExtraRanks([...baseRanks, ...assignedJokers.map(jk => jk.assignedCard.rank)]);
    }

    const jkOpts = getJokerReplacementOptionsClient(meld, jokerRank, jokerSuits);
    if (jkOpts.length > 0) {
      return jkOpts.some(opt => checkWithExtraRanks([...baseRanks, opt.rank]));
    }
    return checkWithExtraRanks(baseRanks);
  }

  return false;
}

function isCardGebiToTable(card, tableMelds, jokerRank, jokerSuits) {
  if (!card || !tableMelds) return false;
  const allGroups = [];
  if (Array.isArray(tableMelds)) {
    allGroups.push(...tableMelds);
  } else {
    for (const key of Object.keys(tableMelds)) {
      if (Array.isArray(tableMelds[key])) {
        allGroups.push(...tableMelds[key]);
      }
    }
  }

  for (const group of allGroups) {
    if (isCardGebiToMeld(card, group, jokerRank, jokerSuits, { allowWildJoker: false })) {
      return true;
    }
  }
  return false;
}

function isFalseJokerCard(c) {
  return Boolean(c && (c.isFalseJoker || c.rank === 'FALSE' || c.rank === 'JK'));
}

// Connection score between two cards (Rank pair = 100, Suited consecutive = 80, Suited 1-gap = 50)
function getCardConnectionScore(a, b) {
  if (!a || !b) return 0;
  const jRank = (typeof currentGameState !== 'undefined' && currentGameState) ? currentGameState.jokerRank : null;
  const jSuits = (typeof currentGameState !== 'undefined' && currentGameState) ? currentGameState.jokerSuits : null;
  const aFalse = isFalseJokerCard(a);
  const bFalse = isFalseJokerCard(b);
  const rA = (aFalse && jRank) ? jRank : a.rank;
  const rB = (bFalse && jRank) ? jRank : b.rank;
  if (rA && rA === rB) return 100;

  const isFalseSeqMatch =
    (aFalse && (!jSuits || jSuits.includes(b.suit))) ||
    (bFalse && (!jSuits || jSuits.includes(a.suit)));

  if (a.suit === b.suit || isFalseSeqMatch) {
    const cardA = aFalse && jRank ? { ...a, rank: jRank } : a;
    const cardB = bFalse && jRank ? { ...b, rank: jRank } : b;
    const d = getCardRankDistance(cardA, cardB);
    if (d === 1) return (aFalse || bFalse) ? 75 : 80;
    if (d === 2) return (aFalse || bFalse) ? 45 : 50;
  }
  return 0;
}

// General Chaining Algorithm: links pairs and suited sequences into seamless unbroken chains
function buildChainsFromCards(cards) {
  const remaining = new Map(cards.map(c => [c.id, c]));
  const chains = [];

  while (remaining.size > 0) {
    let bestPair = null;
    let bestScore = 0;

    const remList = Array.from(remaining.values());
    for (let i = 0; i < remList.length - 1; i++) {
      for (let j = i + 1; j < remList.length; j++) {
        const s = getCardConnectionScore(remList[i], remList[j]);
        if (s > bestScore) {
          bestScore = s;
          bestPair = [remList[i], remList[j]];
        }
      }
    }

    if (!bestPair || bestScore === 0) {
      break;
    }

    let c1 = bestPair[0];
    let c2 = bestPair[1];
    let currentChain;
    const jRankChain = (typeof currentGameState !== 'undefined' && currentGameState) ? currentGameState.jokerRank : null;
    if (c1.suit === c2.suit || isFalseJokerCard(c1) || isFalseJokerCard(c2)) {
      const n1 = isFalseJokerCard(c1) && jRankChain ? { ...c1, rank: jRankChain } : c1;
      const n2 = isFalseJokerCard(c2) && jRankChain ? { ...c2, rank: jRankChain } : c2;
      currentChain = isCardHigherRank(n2, n1) ? [c1, c2] : [c2, c1];
    } else {
      currentChain = [c1, c2];
    }

    remaining.delete(c1.id);
    remaining.delete(c2.id);

    let extended = true;
    while (extended && remaining.size > 0) {
      extended = false;
      const head = currentChain[0];
      const tail = currentChain[currentChain.length - 1];

      let bestHeadCandidate = null;
      let bestHeadScore = 0;
      let bestTailCandidate = null;
      let bestTailScore = 0;

      for (const cand of remaining.values()) {
        const sHead = getCardConnectionScore(cand, head);
        if (sHead > bestHeadScore) {
          bestHeadScore = sHead;
          bestHeadCandidate = cand;
        }
        const sTail = getCardConnectionScore(tail, cand);
        if (sTail > bestTailScore) {
          bestTailScore = sTail;
          bestTailCandidate = cand;
        }
      }

      if (bestHeadScore > 0 && bestHeadScore >= bestTailScore) {
        currentChain.unshift(bestHeadCandidate);
        remaining.delete(bestHeadCandidate.id);
        extended = true;
      } else if (bestTailScore > 0) {
        currentChain.push(bestTailCandidate);
        remaining.delete(bestTailCandidate.id);
        extended = true;
      }
    }

    // Apply color sandwich if chain is same rank of 3 or 4 cards (including False Joker)
    const jRankSet = (typeof currentGameState !== 'undefined' && currentGameState) ? currentGameState.jokerRank : null;
    const effRankOf = (c) => (isFalseJokerCard(c) && jRankSet ? jRankSet : c.rank);
    if (currentChain.length >= 3 && currentChain.every(c => effRankOf(c) === effRankOf(currentChain[0]))) {
      currentChain = orderSameRankSet(currentChain);
    } else {
      const nonFalseChain = currentChain.filter(c => !isFalseJokerCard(c));
      if (nonFalseChain.length > 0 && nonFalseChain.every(c => c.suit === nonFalseChain[0].suit)) {
        const hasA = currentChain.some(c => effRankOf(c) === 'A');
        const hasHigh = currentChain.some(c => ['K', 'Q', 'J', '10'].includes(effRankOf(c)));
        const hasLow = currentChain.some(c => ['2', '3'].includes(effRankOf(c)));
        const aceHigh = hasA && hasHigh && !hasLow;
        currentChain.sort((a, b) => getRankNum(effRankOf(a), aceHigh) - getRankNum(effRankOf(b), aceHigh));
      }
    }

    chains.push(currentChain);
  }

  // Attach any remaining card that connects to an interior card of an existing chain (e.g. 10♥ to Q♥ inside [A♦, Q♦, Q♥, K♥])
  for (const cand of Array.from(remaining.values())) {
    let bestChain = null;
    let bestIdx = -1;
    let bestConn = 0;
    for (const chain of chains) {
      for (let i = 0; i < chain.length; i++) {
        const s = getCardConnectionScore(cand, chain[i]);
        if (s > bestConn) {
          bestConn = s;
          bestChain = chain;
          bestIdx = i;
        }
      }
    }
    if (bestChain && bestConn > 0) {
      const jRankAttach = (typeof currentGameState !== 'undefined' && currentGameState) ? currentGameState.jokerRank : null;
      const effRankAttach = (c) => (isFalseJokerCard(c) && jRankAttach ? jRankAttach : c.rank);
      if (bestIdx === 0) {
        bestChain.unshift(cand);
      } else if (bestIdx === bestChain.length - 1) {
        bestChain.push(cand);
      } else {
        // Target card is interior in a same-rank set: move it to the edge so cand (e.g. False Joker) sits right beside it!
        const allSameRank = bestChain.every(c => effRankAttach(c) === effRankAttach(bestChain[0]));
        if (allSameRank) {
          const [targetCard] = bestChain.splice(bestIdx, 1);
          bestChain.push(targetCard, cand);
        } else if (bestIdx < bestChain.length / 2) {
          bestChain.unshift(cand);
        } else {
          bestChain.push(cand);
        }
      }
      if (bestChain.length >= 3 && bestChain.every(c => effRankAttach(c) === effRankAttach(bestChain[0]))) {
        const reordered = orderSameRankSet(bestChain);
        bestChain.splice(0, bestChain.length, ...reordered);
      } else {
        const nonFalseAttach = bestChain.filter(c => !isFalseJokerCard(c));
        if (nonFalseAttach.length > 0 && nonFalseAttach.every(c => c.suit === nonFalseAttach[0].suit)) {
          const hasA = bestChain.some(c => effRankAttach(c) === 'A');
          const hasHigh = bestChain.some(c => ['K', 'Q', 'J', '10'].includes(effRankAttach(c)));
          const hasLow = bestChain.some(c => ['2', '3'].includes(effRankAttach(c)));
          const aceHigh = hasA && hasHigh && !hasLow;
          bestChain.sort((a, b) => getRankNum(effRankAttach(a), aceHigh) - getRankNum(effRankAttach(b), aceHigh));
        }
      }
      remaining.delete(cand.id);
    }
  }

  const singles = Array.from(remaining.values());
  singles.sort((a, b) => (a.pointValue || 0) - (b.pointValue || 0));

  return { chains, singles };
}

// Check if a card acts as a Joker (Wild Joker)
function isCardJoker(card, state) {
  if (!card) return false;
  if (card.isFalseJoker) return false; // False joker is NEVER wild! Only substitutes designated rank
  if (card.isJoker && !card.isFalseJoker) return true;
  if (state && state.jokerRank && card.rank === state.jokerRank) {
    if (!state.jokerSuits || state.jokerSuits.includes(card.suit)) return true;
  }
  return false;
}

// -------------------------------------------------------------------------
// PLAYER-CONTROLLED HAND ARRANGEMENT (ተጫዋቹ ራሱ እንዲደርድር)
// 1. Player has full manual control to arrange cards via Drag & Drop or Move Buttons
// 2. Preserves the player's exact manual card order across all server updates
// 3. Optional "✨ ደርድር" button finds and applies the single BEST arrangement
// 4. Any valid Tris (e.g. 5♥ 6♥ 7♥) is kept strictly intact in ascending order
// 5. Seamless visual presentation with NO space between cards (as in reference photo)
// -------------------------------------------------------------------------

let sortToastTimer = null;

function showSortToast(text) {
  let toast = document.getElementById('sortToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'sortToast';
    toast.className = 'sort-toast';
    document.body.appendChild(toast);
  } else if (lobbyView && lobbyView.style.display !== 'none' && !document.body.contains(toast)) {
    document.body.appendChild(toast);
  }
  toast.textContent = text;
  toast.classList.add('show');
  if (sortToastTimer) clearTimeout(sortToastTimer);
  sortToastTimer = setTimeout(() => {
    toast.classList.remove('show');
  }, 2500);
}

// Preserve the player's manual card order across server state updates
function syncHandPreservingOrder(newHand) {
  if (!newHand || newHand.length === 0) {
    playerOrderedCardIds = [];
    return [];
  }
  if (!playerOrderedCardIds || playerOrderedCardIds.length === 0) {
    // Keep cards in their natural dealt order (scattered / unorganized)
    // The player uses "✨ ደርድር" to sort them when desired!
    playerOrderedCardIds = newHand.map(c => c.id);
    return newHand;
  }

  const newMap = new Map(newHand.map(c => [c.id, c]));
  const preserved = [];

  // 1. Keep existing cards in the player's exact custom arranged order
  for (const id of playerOrderedCardIds) {
    if (newMap.has(id)) {
      preserved.push(newMap.get(id));
      newMap.delete(id);
    }
  }

  // 2. Newly drawn cards append to the end so the player can arrange them
  for (const remaining of newMap.values()) {
    preserved.push(remaining);
  }

  playerOrderedCardIds = preserved.map(c => c.id);
  return preserved;
}

// Seka Hand & Joker Placement Helpers
function isSekaWildJoker(c) {
  if (!c) return false;
  return c.isJoker === true || c.rank === 'JOKER' || c.suit === '🃏';
}

function arrangeSekaMeld(cards) {
  if (!cards || cards.length <= 1) return cards || [];
  const jokers = cards.filter(isSekaWildJoker);
  const natural = cards.filter(c => !isSekaWildJoker(c));
  const rankOrderMap = { 'A': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13 };

  const hasA = natural.some(c => c.rank === 'A');
  const hasHigh = natural.some(c => ['K', 'Q', 'J'].includes(c.rank));
  const hasLow = natural.some(c => ['2', '3', '4', '5'].includes(c.rank));

  if (jokers.length === 0) {
    // Ace-bridge: both high (10/J/Q/K) and low (2/3/4/5) exist with Ace -> natural run [10, J, Q, K, A, 2, 3]
    if (hasA && hasHigh && hasLow) {
      const highCards = natural.filter(c => ['10', 'J', 'Q', 'K'].includes(c.rank)).sort((a, b) => (rankOrderMap[a.rank] || 0) - (rankOrderMap[b.rank] || 0));
      const aCards = natural.filter(c => c.rank === 'A');
      const lowCards = natural.filter(c => !['10', 'J', 'Q', 'K', 'A'].includes(c.rank)).sort((a, b) => (rankOrderMap[a.rank] || 0) - (rankOrderMap[b.rank] || 0));
      return [...highCards, ...aCards, ...lowCards];
    }

    const isAceHigh = hasA && hasHigh && !hasLow;
    const rankFn = (c) => (isAceHigh && c.rank === 'A' ? 14 : (rankOrderMap[c.rank] || 0));
    return [...natural].sort((a, b) => rankFn(a) - rankFn(b));
  }

  const joker = jokers[0];
  if (hasA && hasHigh && hasLow) {
    const highCards = natural.filter(c => ['10', 'J', 'Q', 'K'].includes(c.rank)).sort((a, b) => (rankOrderMap[a.rank] || 0) - (rankOrderMap[b.rank] || 0));
    const aCards = natural.filter(c => c.rank === 'A');
    const lowCards = natural.filter(c => !['10', 'J', 'Q', 'K', 'A'].includes(c.rank)).sort((a, b) => (rankOrderMap[a.rank] || 0) - (rankOrderMap[b.rank] || 0));
    const baseSeq = [...highCards, ...aCards, ...lowCards];
    const getDist = (r1, r2) => {
      const n1 = rankOrderMap[r1] || 0;
      const n2 = rankOrderMap[r2] || 0;
      const direct = Math.abs(n1 - n2);
      const c1 = Math.abs((n1 === 1 ? 14 : n1) - (n2 === 1 ? 14 : n2));
      return Math.min(direct, c1);
    };
    let gapIdx = -1;
    for (let i = 0; i < baseSeq.length - 1; i++) {
      if (getDist(baseSeq[i].rank, baseSeq[i + 1].rank) === 2) {
        gapIdx = i;
        break;
      }
    }
    if (gapIdx !== -1) {
      const res = [...baseSeq];
      res.splice(gapIdx + 1, 0, joker);
      return res;
    }
    return [...baseSeq, joker];
  }

  const isAceHigh = hasA && hasHigh && !hasLow;
  const rankFn = (c) => (isAceHigh && c.rank === 'A' ? 14 : (rankOrderMap[c.rank] || 0));
  const sortedNatural = [...natural].sort((a, b) => rankFn(a) - rankFn(b));

  let gapIndex = -1;
  for (let i = 0; i < sortedNatural.length - 1; i++) {
    const diff = rankFn(sortedNatural[i + 1]) - rankFn(sortedNatural[i]);
    if (diff === 2) {
      gapIndex = i;
      break;
    }
  }

  if (gapIndex !== -1) {
    const result = [...sortedNatural];
    result.splice(gapIndex + 1, 0, joker);
    return result;
  }

  const highest = rankFn(sortedNatural[sortedNatural.length - 1]);
  if (highest >= 13) {
    return [joker, ...sortedNatural];
  }

  return [...sortedNatural, joker];
}

function checkValidSekaTris(cards) {
  if (!cards || cards.length !== 3) return false;
  const jokers = cards.filter(isSekaWildJoker);
  const natural = cards.filter(c => !isSekaWildJoker(c));
  if (jokers.length > 1) return false;
  if (natural.length === 0) return false;

  const suit = natural[0].suit;
  if (!natural.every(c => c.suit === suit)) return false;

  const rankOrderMap = { 'A': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13 };
  const testSeq = (orderMap) => {
    const nums = natural.map(c => orderMap(c.rank)).sort((a, b) => a - b);
    for (let i = 0; i < nums.length - 1; i++) {
      if (nums[i] === nums[i + 1]) return false;
    }
    const span = nums[nums.length - 1] - nums[0] + 1;
    const missing = span - nums.length;
    return span <= 3 && missing <= jokers.length;
  };
  return testSeq(r => rankOrderMap[r]) || testSeq(r => r === 'A' ? 14 : rankOrderMap[r]);
}

function checkValidSekaQuatris(cards) {
  if (!cards || cards.length !== 4) return false;
  const jokers = cards.filter(isSekaWildJoker);
  const natural = cards.filter(c => !isSekaWildJoker(c));
  if (jokers.length > 1) return false;
  if (natural.length === 0) return false;

  const suit = natural[0].suit;
  if (!natural.every(c => c.suit === suit)) return false;

  const rankOrderMap = { 'A': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13 };
  const testSeq = (orderMap) => {
    const nums = natural.map(c => orderMap(c.rank)).sort((a, b) => a - b);
    for (let i = 0; i < nums.length - 1; i++) {
      if (nums[i] === nums[i + 1]) return false;
    }
    const span = nums[nums.length - 1] - nums[0] + 1;
    const missing = span - nums.length;
    return span <= 4 && missing <= jokers.length;
  };
  return testSeq(r => rankOrderMap[r]) || testSeq(r => r === 'A' ? 14 : rankOrderMap[r]);
}

function partition10CardsIntoSekaMeldsClient(cards) {
  if (!cards || cards.length !== 10) return { valid: false };

  function getCombinations(arr, k) {
    const result = [];
    function backtrack(start, current) {
      if (current.length === k) {
        result.push([...current]);
        return;
      }
      for (let i = start; i < arr.length; i++) {
        current.push(arr[i]);
        backtrack(i + 1, current);
        current.pop();
      }
    }
    backtrack(0, []);
    return result;
  }

  const indices = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  const quatrisCombos = getCombinations(indices, 4);

  for (const qIdx of quatrisCombos) {
    const qSet = new Set(qIdx);
    const quatrisCards = qIdx.map(i => cards[i]);
    if (!checkValidSekaQuatris(quatrisCards)) continue;

    const remIndices = indices.filter(i => !qSet.has(i));
    const trisCombos = getCombinations(remIndices, 3);

    for (const t1Idx of trisCombos) {
      const t1Set = new Set(t1Idx);
      const t2Idx = remIndices.filter(i => !t1Set.has(i));

      const tris1Cards = t1Idx.map(i => cards[i]);
      const tris2Cards = t2Idx.map(i => cards[i]);

      if (checkValidSekaTris(tris1Cards) && checkValidSekaTris(tris2Cards)) {
        return {
          valid: true,
          quatris: arrangeSekaMeld(quatrisCards),
          tris1: arrangeSekaMeld(tris1Cards),
          tris2: arrangeSekaMeld(tris2Cards)
        };
      }
    }
  }
  return { valid: false };
}

function arrangeSekaHandOptimal(hand, preferJokerDiscard = false) {
  if (!hand || hand.length <= 1) return { arrangedCards: hand || [], isWin: false };

  const shouldPreferJoker = preferJokerDiscard || (typeof currentGameState !== 'undefined' && currentGameState && !!currentGameState.jokerDouble);

  // 1. Check if winning 10-card or 11-card hand
  if (hand.length === 10) {
    const p10 = partition10CardsIntoSekaMeldsClient(hand);
    if (p10.valid) {
      return {
        arrangedCards: [...p10.quatris, ...p10.tris1, ...p10.tris2],
        isWin: true
      };
    }
  } else if (hand.length === 11) {
    const indices = hand.map((_, i) => i);
    if (shouldPreferJoker) {
      indices.sort((a, b) => (isSekaWildJoker(hand[b]) ? 1 : 0) - (isSekaWildJoker(hand[a]) ? 1 : 0));
    }
    for (const i of indices) {
      const candidateDiscard = hand[i];
      const remaining10 = hand.filter((_, idx) => idx !== i);
      const p10 = partition10CardsIntoSekaMeldsClient(remaining10);
      if (p10.valid) {
        return {
          arrangedCards: [...p10.quatris, ...p10.tris1, ...p10.tris2, candidateDiscard],
          isWin: true,
          tetayCard: candidateDiscard
        };
      }
    }
  }

  // 2. Arrangement during gameplay (melds -> connected pairs -> same suit -> lone singles at far right)
  const jokers = hand.filter(isSekaWildJoker);
  let availableJokers = [...jokers];
  const natural = hand.filter(c => !isSekaWildJoker(c));
  const rankOrderMap = { 'A': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13 };

  const suits = ['♠', '♥', '♦', '♣'];
  const bySuit = {};
  suits.forEach(s => bySuit[s] = []);
  natural.forEach(c => {
    if (bySuit[c.suit]) bySuit[c.suit].push(c);
  });

  const quatrisGroups = [];
  const trisGroups = [];
  const pairGroups = [];
  const sameSuitGroups = [];
  const singleCards = [];
  const usedIds = new Set();
  const suitCardsMap = {};

  function getSekaRankDistLocal(r1, r2) {
    const n1 = rankOrderMap[r1] || 0;
    const n2 = rankOrderMap[r2] || 0;
    const direct = Math.abs(n1 - n2);
    const circular1 = Math.abs((n1 === 1 ? 14 : n1) - (n2 === 1 ? 14 : n2));
    const circular2 = Math.abs(n1 - (n2 === 1 ? 14 : n2));
    const circular3 = Math.abs((n1 === 1 ? 14 : n1) - n2);
    return Math.min(direct, circular1, circular2, circular3);
  }

  // Phase 1: Check natural runs & melds in each suit
  for (const s of suits) {
    const suitNatural = bySuit[s];
    if (suitNatural.length === 0) continue;

    // Standard ascending order for natural meld checks
    const rankFn = (c) => (c.rank === 'A' ? 1 : (rankOrderMap[c.rank] || 0));
    let suitCards = [...suitNatural].sort((a, b) => rankFn(a) - rankFn(b));

    // 0a. Check 6-card natural run FIRST: produces TWO TRIS! (e.g. 1-2-3-4-5-6 or 3-4-5-6-7-8)
    for (let i = 0; i <= suitCards.length - 6; i++) {
      const run6 = suitCards.slice(i, i + 6);
      const trio1 = run6.slice(0, 3);
      const trio2 = run6.slice(3, 6);
      if (checkValidSekaTris(trio1) && checkValidSekaTris(trio2) && !run6.some(c => usedIds.has(c.id))) {
        trisGroups.push(arrangeSekaMeld(trio1));
        trisGroups.push(arrangeSekaMeld(trio2));
        run6.forEach(c => usedIds.add(c.id));
      }
    }

    // 0b. Check natural complete 4-card Quatris sequence (e.g. J-Q-K-A, 7-8-9-10)
    const remForQuat = suitCards.filter(c => !usedIds.has(c.id));
    for (let i = 0; i <= remForQuat.length - 4; i++) {
      const quad = remForQuat.slice(i, i + 4);
      if (checkValidSekaQuatris(quad) && !quad.some(c => usedIds.has(c.id))) {
        quatrisGroups.push(arrangeSekaMeld(quad));
        quad.forEach(c => usedIds.add(c.id));
      }
    }
    // Also check Ace-high Quatris wrapping (J-Q-K then A at start of sorted array)
    const remAceHighQuat = suitCards.filter(c => !usedIds.has(c.id));
    if (remAceHighQuat.length >= 4) {
      const aceCard = remAceHighQuat.find(c => c.rank === 'A' && !usedIds.has(c.id));
      if (aceCard) {
        const highCards = remAceHighQuat.filter(c => !usedIds.has(c.id) && ['J', 'Q', 'K'].includes(c.rank));
        if (highCards.length >= 3) {
          const quad = [...highCards.slice(0, 3), aceCard];
          if (checkValidSekaQuatris(quad)) {
            quatrisGroups.push(arrangeSekaMeld(quad));
            quad.forEach(c => usedIds.add(c.id));
          }
        }
      }
    }

    // 1. Check natural complete 3-card Tris in this suit
    const remForTris = suitCards.filter(c => !usedIds.has(c.id));
    for (let i = 0; i <= remForTris.length - 3; i++) {
      const trio = remForTris.slice(i, i + 3);
      if (checkValidSekaTris(trio) && !trio.some(c => usedIds.has(c.id))) {
        trisGroups.push(arrangeSekaMeld(trio));
        trio.forEach(c => usedIds.add(c.id));
      }
    }
    // 1b. Check Ace-high Tris (Q-K-A)
    const remAceHigh = suitCards.filter(c => !usedIds.has(c.id));
    if (remAceHigh.length >= 3) {
      const aceCard = remAceHigh.find(c => c.rank === 'A');
      const kCard = remAceHigh.find(c => c.rank === 'K');
      const qCard = remAceHigh.find(c => c.rank === 'Q');
      if (aceCard && kCard && qCard) {
        const aceHighTrio = [qCard, kCard, aceCard];
        if (checkValidSekaTris(aceHighTrio)) {
          trisGroups.push(arrangeSekaMeld(aceHighTrio));
          aceHighTrio.forEach(c => usedIds.add(c.id));
        }
      }
    }

    // Now re-sort remaining unmelded cards with Ace-bridge or Ace-High
    const remAfterNatural = suitCards.filter(c => !usedIds.has(c.id));
    const hasA = remAfterNatural.some(c => c.rank === 'A');
    const hasHighToAce = remAfterNatural.some(c => ['Q', 'K'].includes(c.rank));
    const hasLowFromAce = remAfterNatural.some(c => ['2', '3', '4'].includes(c.rank));
    if (hasA && hasHighToAce && hasLowFromAce) {
      // Ace-bridge: High -> Ace -> Low -> other mid
      const highCards = remAfterNatural.filter(c => ['10', 'J', 'Q', 'K'].includes(c.rank)).sort((a, b) => (rankOrderMap[a.rank] - rankOrderMap[b.rank]));
      const aCards = remAfterNatural.filter(c => c.rank === 'A');
      const lowCards = remAfterNatural.filter(c => ['2', '3', '4'].includes(c.rank)).sort((a, b) => (rankOrderMap[a.rank] - rankOrderMap[b.rank]));
      const otherMidCards = remAfterNatural.filter(c => !['10', 'J', 'Q', 'K', 'A', '2', '3', '4'].includes(c.rank)).sort((a, b) => (rankOrderMap[a.rank] - rankOrderMap[b.rank]));
      suitCardsMap[s] = [...highCards, ...aCards, ...lowCards, ...otherMidCards];
    } else if (hasA && hasHighToAce && !hasLowFromAce) {
      // Ace-High: sort with Ace as 14 so it stays adjacent to high cards (e.g. J, Q, A or 10, J, Q, A)
      const rankHighFn = (c) => (c.rank === 'A' ? 14 : (rankOrderMap[c.rank] || 0));
      suitCardsMap[s] = [...remAfterNatural].sort((a, b) => rankHighFn(a) - rankHighFn(b));
    } else {
      suitCardsMap[s] = remAfterNatural;
    }
  }

  // Phase 2: Check 3-card gap with Joker forming Quatris across ALL suits FIRST!
  // (Takes absolute priority over using Joker for 2-card Tris in any suit, e.g. 1♦, 3♦, 4♦ + JK)
  if (availableJokers.length > 0) {
    for (const s of suits) {
      const suitCards = suitCardsMap[s] || [];
      const remForQuatrisJk = suitCards.filter(c => !usedIds.has(c.id));
      for (let i = 0; i < remForQuatrisJk.length - 2; i++) {
        for (let j = i + 1; j < remForQuatrisJk.length - 1; j++) {
          for (let k = j + 1; k < remForQuatrisJk.length; k++) {
            if (availableJokers.length === 0) break;
            const c1 = remForQuatrisJk[i], c2 = remForQuatrisJk[j], c3 = remForQuatrisJk[k];
            if (usedIds.has(c1.id) || usedIds.has(c2.id) || usedIds.has(c3.id)) continue;
            const jk = availableJokers[0];
            if (checkValidSekaQuatris([c1, c2, c3, jk])) {
              quatrisGroups.push(arrangeSekaMeld([c1, c2, c3, jk]));
              usedIds.add(c1.id); usedIds.add(c2.id); usedIds.add(c3.id);
              availableJokers.shift();
            }
          }
        }
      }
    }
  }

  // Phase 3: Check 2-card gap pairs with Joker for Tris across ALL suits
  if (availableJokers.length > 0) {
    for (const s of suits) {
      const suitCards = suitCardsMap[s] || [];
      const remSuitCards = suitCards.filter(c => !usedIds.has(c.id));
      for (let i = 0; i < remSuitCards.length; i++) {
        for (let j = i + 1; j < remSuitCards.length; j++) {
          if (availableJokers.length === 0) break;
          const c1 = remSuitCards[i];
          const c2 = remSuitCards[j];
          if (usedIds.has(c1.id) || usedIds.has(c2.id)) continue;

          const jk = availableJokers[0];
          if (checkValidSekaTris([c1, c2, jk])) {
            const arrangedTrio = arrangeSekaMeld([c1, c2, jk]);
            trisGroups.push(arrangedTrio);
            usedIds.add(c1.id); usedIds.add(c2.id);
            availableJokers.shift();
          }
        }
      }
    }
  }

  // Phase 4: Promote Tris to Quatris ONLY if 4th card forms a valid Seka Quatris!
  for (const s of suits) {
    const suitCards = suitCardsMap[s] || [];
    const remForQuatPromote = suitCards.filter(c => !usedIds.has(c.id));
    const suitTris = trisGroups.filter(m => m.some(c => c.suit === s && !isSekaWildJoker(c)));
    for (const remCard of remForQuatPromote) {
      if (usedIds.has(remCard.id)) continue;
      for (let t = 0; t < suitTris.length; t++) {
        const meld = suitTris[t];
        if (meld.length === 3 && checkValidSekaQuatris([...meld, remCard])) {
          const quat = arrangeSekaMeld([...meld, remCard]);
          quatrisGroups.push(quat);
          const idx = trisGroups.indexOf(meld);
          if (idx !== -1) trisGroups.splice(idx, 1);
          suitTris.splice(t, 1);
          usedIds.add(remCard.id);
          break;
        }
      }
    }
  }

  // Phase 5: Cluster remaining cards per suit using circular proximity (dist <= 2)
  for (const s of suits) {
    const suitCards = suitCardsMap[s] || [];
    const remSuit = suitCards.filter(c => !usedIds.has(c.id));
    if (remSuit.length > 0) {
      let currentCluster = [remSuit[0]];
      for (let i = 1; i < remSuit.length; i++) {
        const prev = remSuit[i - 1];
        const curr = remSuit[i];
        const dist = getSekaRankDistLocal(prev.rank, curr.rank);
        if (dist <= 2) {
          currentCluster.push(curr);
        } else {
          if (currentCluster.length >= 2) {
            sameSuitGroups.push(currentCluster);
          } else {
            singleCards.push(currentCluster[0]);
          }
          currentCluster = [curr];
        }
      }
      if (currentCluster.length >= 2) {
        sameSuitGroups.push(currentCluster);
      } else {
        singleCards.push(currentCluster[0]);
      }
      remSuit.forEach(c => usedIds.add(c.id));
    }
  }

  const SUIT_ORDER = { '♠': 1, '♥': 2, '♦': 3, '♣': 4 };

  // Sort Quatris groups deterministically by suit order
  quatrisGroups.sort((a, b) => {
    const sA = (a.find(c => !isSekaWildJoker(c)) || {}).suit;
    const sB = (b.find(c => !isSekaWildJoker(c)) || {}).suit;
    return (SUIT_ORDER[sA] || 99) - (SUIT_ORDER[sB] || 99);
  });

  // Sort Tris groups deterministically by suit order
  trisGroups.sort((a, b) => {
    const sA = (a.find(c => !isSekaWildJoker(c)) || {}).suit;
    const sB = (b.find(c => !isSekaWildJoker(c)) || {}).suit;
    return (SUIT_ORDER[sA] || 99) - (SUIT_ORDER[sB] || 99);
  });

  // Prioritize same-suit close clusters deterministically:
  // 1. Larger clusters first (e.g. 3 cards before 2 cards)
  // 2. Fixed suit order (♠ -> ♥ -> ♦ -> ♣)
  // 3. Lowest rank in cluster
  sameSuitGroups.sort((a, b) => {
    if (b.length !== a.length) return b.length - a.length;
    const sA = a[0] ? a[0].suit : '';
    const sB = b[0] ? b[0].suit : '';
    const suitDiff = (SUIT_ORDER[sA] || 99) - (SUIT_ORDER[sB] || 99);
    if (suitDiff !== 0) return suitDiff;
    const rA = rankOrderMap[a[0].rank] || 0;
    const rB = rankOrderMap[b[0].rank] || 0;
    return rA - rB;
  });

  // Sort singles deterministically by suit order, then rank
  singleCards.sort((a, b) => {
    const suitDiff = (SUIT_ORDER[a.suit] || 99) - (SUIT_ORDER[b.suit] || 99);
    if (suitDiff !== 0) return suitDiff;
    return (rankOrderMap[a.rank] || 0) - (rankOrderMap[b.rank] || 0);
  });

  // Assemble arranged cards:
  // Melds come FIRST (Quatris then Tris).
  // Any same-suit neighbor cards/clusters stay immediately adjacent to that suit's melds!
  const arrangedCards = [];
  const meldsToPlace = [...quatrisGroups, ...trisGroups];
  const placedClusterIdxs = new Set();
  const placedSingleIds = new Set();

  for (const meld of meldsToPlace) {
    let meldCards = [...meld];
    const meldNat = meld.find(c => !isSekaWildJoker(c));
    if (meldNat) {
      const meldSuit = meldNat.suit;
      // Check if any close single of this same suit connects directly (dist <= 1, e.g. K connects to A)
      for (let i = 0; i < singleCards.length; i++) {
        const sc = singleCards[i];
        if (!placedSingleIds.has(sc.id) && sc.suit === meldSuit) {
          const meldNats = meldCards.filter(c => !isSekaWildJoker(c));
          if (meldNats.some(c => getSekaRankDistLocal(c.rank, sc.rank) <= 2)) {
            meldCards = arrangeSekaMeld([...meldCards, sc]);
            placedSingleIds.add(sc.id);
          }
        }
      }
      arrangedCards.push(...meldCards);

      // Place any same-suit cluster (e.g. 5♠ 6♠ or 8♠ 9♠ pair) right next to this meld
      for (let i = 0; i < sameSuitGroups.length; i++) {
        if (!placedClusterIdxs.has(i) && sameSuitGroups[i].some(c => c.suit === meldSuit)) {
          arrangedCards.push(...sameSuitGroups[i]);
          placedClusterIdxs.add(i);
        }
      }
    } else {
      arrangedCards.push(...meldCards);
    }
  }

  // Append remaining same-suit clusters that don't belong to an existing meld
  for (let i = 0; i < sameSuitGroups.length; i++) {
    if (!placedClusterIdxs.has(i)) {
      arrangedCards.push(...sameSuitGroups[i]);
    }
  }

  // Any unused Jokers
  const unusedJokers = [...availableJokers];
  arrangedCards.push(...unusedJokers);

  // Append remaining isolated distant singles
  for (const sc of singleCards) {
    if (!placedSingleIds.has(sc.id)) {
      arrangedCards.push(sc);
    }
  }

  return {
    arrangedCards,
    isWin: false
  };
}

function clearCardSelection() {
  selectedCardsSet.clear();
  selectedCardId = null;
  document.querySelectorAll('#playerCardsContainer .card.selected, #meldGroupsContainer .card.selected').forEach(el => {
    el.classList.remove('selected');
  });
  updateTakeGroundButton();
  updateGroundMeldBar();
}

// Single "✨ ደርድር" button: finds and applies the ONE single best arrangement and resets card selection
smartSortBtn.addEventListener('click', () => {
  if (!currentGameState || !currentGameState.myHand || currentGameState.myHand.length === 0) return;
  playCardSound();
  clearCardSelection();

  // If Seka game: sort by suited sequences placing Jokers in exact spots (ኳትሪስ ➔ ትሪስ 1 ➔ ትሪስ 2)
  if (currentGameState.gameType === 'SEKA') {
    const sekaArranged = arrangeSekaHandOptimal(currentGameState.myHand);
    currentGameState.myHand = sekaArranged.arrangedCards;
    playerOrderedCardIds = sekaArranged.arrangedCards.map(c => c.id);
    renderPlayerHand(currentGameState.myHand);
    return;
  }

  const best = findSingleBestArrangement(currentGameState.myHand, currentGameState);
  currentGameState.myHand = best.arrangedCards;
  playerOrderedCardIds = currentGameState.myHand.map(c => c.id);
  currentGameState._winningMelds = null;
  currentGameState._tetayCardId = null;

  smartSortBtn.textContent = '✨ ደርድር';
  renderPlayerHand(currentGameState.myHand);
});

// -------------------------------------------------------------
// BEST CONQUER HAND ARRANGER
// Exhaustively searches to find the ONE single best combination:
// - Keeps valid Tris (e.g. 5♥ 6♥ 7♥) 100% intact and sorted in ascending order
// - Maximizes complete melds (13 cards = conquer)
// - Places the worst/highest card at the end as "ተጣይ"
// -------------------------------------------------------------
function findSingleBestArrangement(hand, state) {
  if (!hand || hand.length <= 1) {
    return { arrangedCards: hand || [], meldsCards: [], tetayCard: hand ? hand[0] : null, isConquer: false, meldedCount: 0 };
  }

  const n = hand.length;
  const jokerRank = state ? state.jokerRank : null;
  const jokerSuits = state ? state.jokerSuits : null;
  const candidates = [];

  // 1. All valid Tris (3 cards)
  for (let i = 0; i < n - 2; i++) {
    for (let j = i + 1; j < n - 1; j++) {
      for (let k = j + 1; k < n; k++) {
        const trio = [hand[i], hand[j], hand[k]];
        if (isValidTris(trio, jokerRank, jokerSuits)) {
          let pts = 0;
          trio.forEach(c => { pts += c.pointValue || 0; });
          const isPure = isNaturalMeld(trio);
          candidates.push({
            cards: trio,
            len: 3,
            points: pts,
            isPure,
            key: trio.map(c => c.id).sort().join(',')
          });
        }
      }
    }
  }

  // 2. All valid Quatris (4 cards)
  for (let i = 0; i < n - 3; i++) {
    for (let j = i + 1; j < n - 2; j++) {
      for (let k = j + 1; k < n - 1; k++) {
        for (let l = k + 1; l < n; l++) {
          const quad = [hand[i], hand[j], hand[k], hand[l]];
          if (isValidQuatris(quad, jokerRank, jokerSuits)) {
            let pts = 0;
            quad.forEach(c => { pts += c.pointValue || 0; });
            const isPure = isNaturalMeld(quad);
            candidates.push({
              cards: quad,
              len: 4,
              points: pts,
              isPure,
              key: quad.map(c => c.id).sort().join(',')
            });
          }
        }
      }
    }
  }

  // Backtrack to find the single best disjoint combination of melds
  let bestMelds = [];
  let bestScore = -1;
  let maxMeldedCards = 0;

  function evaluateCombination(currentMelds, usedIds) {
    let totalCards = 0;
    let pureCount = 0;
    let meldPoints = 0;

    for (const m of currentMelds) {
      totalCards += m.len;
      if (m.isPure) pureCount++;
      meldPoints += m.points;
    }

    if (totalCards >= 13) return 1000000 + meldPoints;

    // Heavily reward complete melded cards: 10,000 per card
    let score = totalCards * 10000;

    // Heavily reward pure melds: 50,000 per pure meld!
    // This strictly prioritizes keeping natural runs/sets intact instead of stealing cards for wild jokers!
    score += pureCount * 50000;

    const unmelded = hand.filter(c => !usedIds.has(c.id));

    // Penalty check: Only penalize when a wild card is used in a 3-of-a-kind SET (same rank)
    // and breaks an open-ended suited run, stranding the neighbor alone.
    // NEVER penalize completing a sequence or Quatris (e.g. 1♥ 2♥ [Joker] 4♥)!
    if (totalCards < 13) {
      for (const m of currentMelds) {
        if (!m.isPure && m.len === 3) {
          const nats = m.cards.filter(c => !isCardJoker(c, state));
          const isSetMeld = nats.length >= 2 && nats.every(c => c.rank === nats[0].rank);
          if (isSetMeld) {
            for (const card of m.cards) {
              if (isCardJoker(card, state)) {
                const suitedNeighbor = unmelded.find(u => u.suit === card.suit && getCardRankDistance(u, card) === 1);
                if (suitedNeighbor) {
                  const neighborHasOther = unmelded.some(u => u.id !== suitedNeighbor.id && (u.rank === suitedNeighbor.rank || (u.suit === suitedNeighbor.suit && getCardRankDistance(u, suitedNeighbor) <= 2)));
                  if (!neighborHasOther) {
                    score -= 40000;
                  }
                }
              }
            }
          }
        }
      }
    }

    // Evaluate unmelded opportunities among remaining cards:
    const rankMap = new Map();
    for (const c of unmelded) {
      if (!rankMap.has(c.rank)) rankMap.set(c.rank, []);
      rankMap.get(c.rank).push(c);
    }
    for (const [r, cards] of rankMap.entries()) {
      if (cards.length >= 2) score += 600; // Strong Tris opportunity (Pair of same rank)!
    }

    const suitMap = new Map();
    for (const c of unmelded) {
      if (!suitMap.has(c.suit)) suitMap.set(c.suit, []);
      suitMap.get(c.suit).push(getRankNum(c.rank));
    }
    for (const [s, nums] of suitMap.entries()) {
      nums.sort((a, b) => a - b);
      for (let i = 0; i < nums.length - 1; i++) {
        if (nums[i + 1] === nums[i] + 1) score += 500; // Open-ended consecutive run opportunity!
        else if (nums[i + 1] === nums[i] + 2) score += 250; // Inside straight opportunity!
      }
    }

    score += meldPoints;
    return score;
  }

  function backtrack(startIdx, currentMelds, usedIds, totalCards) {
    const score = evaluateCombination(currentMelds, usedIds);
    if (score > bestScore) {
      bestScore = score;
      maxMeldedCards = totalCards;
      bestMelds = [...currentMelds];
    }

    if (totalCards >= 13) return;

    for (let i = startIdx; i < candidates.length; i++) {
      const cand = candidates[i];
      let overlaps = false;
      for (const c of cand.cards) {
        if (usedIds.has(c.id)) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;

      for (const c of cand.cards) usedIds.add(c.id);
      currentMelds.push(cand);

      backtrack(i + 1, currentMelds, usedIds, totalCards + cand.len);

      currentMelds.pop();
      for (const c of cand.cards) usedIds.delete(c.id);
    }
  }

  backtrack(0, [], new Set(), 0);

  // Format best melds: ensure sequences (like 5♥ 6♥ 7♥) are ordered strictly ascending!
  const usedIds = new Set();
  const meldsCards = [];

  for (const meld of bestMelds) {
    const cards = [...meld.cards];
    if (isNaturalMeld(cards)) {
      if (isSequenceSameSuit(cards)) {
        const hasA = cards.some(c => c.rank === 'A');
        const hasK = cards.some(c => c.rank === 'K');
        const has2 = cards.some(c => c.rank === '2');
        const aceHigh = hasA && hasK && !has2;
        cards.sort((a, b) => getRankNum(a.rank, aceHigh) - getRankNum(b.rank, aceHigh));
      } else {
        const ordered = orderSameRankSet(cards);
        cards.length = 0;
        cards.push(...ordered);
      }
    } else {
      const getEffRank = (c) => (c.isFalseJoker && jokerRank) ? jokerRank : c.rank;
      const naturals = cards.filter(c => !isCardJoker(c, state));
      const jokers = cards.filter(c => isCardJoker(c, state));
      const nonFalse = naturals.filter(c => !c.isFalseJoker);
      const seqSuit = nonFalse.length > 0 ? nonFalse[0].suit : (naturals[0] ? naturals[0].suit : '');
      const isSeq = nonFalse.length > 0 && nonFalse.every(c => c.suit === seqSuit);
      const isSet = naturals.length > 0 && naturals.every(c => getEffRank(c) === getEffRank(naturals[0]));

      if (isSeq) {
        const hasA = cards.some(c => getEffRank(c) === 'A');
        const hasHighFace = naturals.some(c => ['10', 'J', 'Q', 'K'].includes(getEffRank(c)));
        const has2 = naturals.some(c => getEffRank(c) === '2');
        const aceHigh = hasA && hasHighFace && !has2;
        naturals.sort((a, b) => getRankNum(getEffRank(a), aceHigh) - getRankNum(getEffRank(b), aceHigh));

        if (jokers.length === 1 && naturals.length >= 2) {
          // Find if there is any inside gap between adjacent natural cards (e.g. 9 and J -> missing 10!):
          const natNums = naturals.map(c => getRankNum(getEffRank(c), aceHigh));
          let insertIdx = -1;
          for (let i = 0; i < natNums.length - 1; i++) {
            if (natNums[i + 1] === natNums[i] + 2) {
              insertIdx = i + 1;
              break;
            }
          }

          cards.length = 0;
          if (insertIdx !== -1) {
            // Put the Joker exactly in the middle! (e.g. 9, Joker, J, Q)
            cards.push(...naturals.slice(0, insertIdx), jokers[0], ...naturals.slice(insertIdx));
          } else {
            // If no gap, place at end or beginning
            const lastNum = natNums[natNums.length - 1];
            if (lastNum >= 14 || (lastNum === 13 && !aceHigh)) {
              cards.push(jokers[0], ...naturals);
            } else {
              cards.push(...naturals, jokers[0]);
            }
          }
        } else {
          cards.length = 0;
          cards.push(...naturals, ...jokers);
        }
      } else if (isSet) {
        cards.length = 0;
        cards.push(...orderSameRankSet([...naturals, ...jokers]));
      }
    }
    cards.forEach(c => usedIds.add(c.id));
    meldsCards.push(cards);
  }

  let unmelded = hand.filter(c => !usedIds.has(c.id));

  // Connect any unmelded card that extends an existing meld!
  let attachedAny = true;
  while (attachedAny) {
    attachedAny = false;
    for (const group of meldsCards) {
      const naturals = group.filter(c => !isCardJoker(c, state));
      if (naturals.length === 0) continue;

      const isSet = naturals.every(c => c.rank === naturals[0].rank);
      const isSeq = naturals.every(c => c.suit === naturals[0].suit);

      if (isSet) {
        const setRank = naturals[0].rank;
        for (let idx = 0; idx < unmelded.length; idx++) {
          const s = unmelded[idx];
          if (s.rank === setRank) {
            group.push(s);
            const reordered = orderSameRankSet(group);
            group.length = 0;
            group.push(...reordered);
            unmelded.splice(idx, 1);
            attachedAny = true;
            break;
          }
        }
      } else if (isSeq) {
        const suit = naturals[0].suit;
        const hasA = group.some(c => c.rank === 'A');
        const hasK = group.some(c => c.rank === 'K');
        const has2 = group.some(c => c.rank === '2');
        const aceHigh = hasA && hasK && !has2;

        const firstCard = group[0];
        const lastCard = group[group.length - 1];
        const firstNum = getRankNum(firstCard.rank, aceHigh);
        const lastNum = getRankNum(lastCard.rank, aceHigh);

        for (let idx = 0; idx < unmelded.length; idx++) {
          const s = unmelded[idx];
          if (s.suit !== suit) continue;
          const sNum = getRankNum(s.rank, aceHigh);

          if (sNum === lastNum + 1) {
            group.push(s);
            unmelded.splice(idx, 1);
            attachedAny = true;
            break;
          } else if (sNum === firstNum - 1) {
            group.unshift(s);
            unmelded.splice(idx, 1);
            attachedAny = true;
            break;
          } else if (s.rank === 'A' && lastCard.rank === 'K') {
            group.push(s);
            unmelded.splice(idx, 1);
            attachedAny = true;
            break;
          } else if (s.rank === 'A' && firstCard.rank === '2') {
            group.unshift(s);
            unmelded.splice(idx, 1);
            attachedAny = true;
            break;
          }
        }
      }
    }
  }

  // -------------------------------------------------------------
  // GROUPING UNMELDED CARDS (General Chaining / Bridge Graph Algorithm)
  // Seamlessly links pairs and suited sequences into continuous unbroken chains
  // -------------------------------------------------------------
  const { chains, singles } = buildChainsFromCards(unmelded);

  // Unused Jokers placement:
  const unmeldedJokers = [];
  for (let i = singles.length - 1; i >= 0; i--) {
    if (isCardJoker(singles[i], state)) {
      unmeldedJokers.push(singles.splice(i, 1)[0]);
    }
  }

  if (unmeldedJokers.length > 0) {
    if (chains.length > 0) {
      // Put Joker with the highest chain opportunity!
      chains[0].push(...unmeldedJokers);
    } else {
      singles.unshift(...unmeldedJokers);
    }
  }

  // Flatten the arranged cards
  const resultCards = [];
  for (const group of meldsCards) {
    resultCards.push(...group.map(c => ({ ...c, isTetay: false })));
  }
  for (const group of chains) {
    resultCards.push(...group.map(c => ({ ...c, isTetay: false })));
  }
  for (const s of singles) {
    resultCards.push({ ...s, isTetay: false });
  }

  const isConquer = (maxMeldedCards === 13);
  const tetayCard = resultCards[resultCards.length - 1];

  return {
    arrangedCards: resultCards,
    meldsCards,
    tetayCard,
    isConquer,
    meldedCount: maxMeldedCards
  };
}

// Backward compatibility alias: Optimal Conquer Hand Arranger
function arrangeHandOptimal(hand, state) {
  const best = findSingleBestArrangement(hand, state);
  return best ? best.arrangedCards : (hand || []);
}

function getDamaKorkiSVG(side, isKing) {
  const imgSrc = side === 'W' ? 'images/korki-coca.webp?v=1' : 'images/korki-pepsi.webp?v=2';
  const crown = isKing ? '<span class="dama-king-crown">👑</span>' : '';
  return `<img src="${imgSrc}" class="korki-img" alt="" draggable="false">${crown}`;
}

function renderDamaBoard(state) {
  const damaArea = document.getElementById('damaBoardArea');
  const grid = document.getElementById('damaBoardGrid');
  const efetaBtn = document.getElementById('damaEfetaBtn');
  if (!damaArea || !grid || !state || !Array.isArray(state.board)) return;

  const mySide = state.mySide || 'W';

  const canUseEfeta = state.status === 'PLAYING' && !!state.isMyTurn;
  if (!canUseEfeta) isDamaEfetaMode = false;
  if (efetaBtn) {
    efetaBtn.disabled = !canUseEfeta;
    efetaBtn.classList.toggle('active', canUseEfeta && isDamaEfetaMode);
  }

  const lastFromKey = state.lastMove && state.lastMove.from ? `${state.lastMove.from.r},${state.lastMove.from.c}` : '';
  const lastToKey = state.lastMove && state.lastMove.to ? `${state.lastMove.to.r},${state.lastMove.to.c}` : '';

  const rowOrder = mySide === 'B' ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
  const colOrder = mySide === 'B' ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];

  function sendDamaMove(from, toR, toC) {
    if (!from || isDamaMovePending) return;
    if (!socket.connected) {
      socket.connect();
      showSortToast('🔄 ከሰርቨር ጋር በመገናኘት ላይ ነው... እንደገና ይንኩ');
      return;
    }
    isDamaMovePending = true;
    setTimeout(() => { isDamaMovePending = false; }, 600);
    isDamaEfetaMode = false;
    playCardSound();
    socket.emit('dama_move', {
      roomId: currentRoomId,
      userId,
      fromR: from.r,
      fromC: from.c,
      toR,
      toC
    });
  }

  damaDragStartSq = null;
  grid.onpointerup = (e) => {
    if (!damaDragStartSq) return;
    const start = damaDragStartSq;
    damaDragStartSq = null;
    if (!state.isMyTurn || state.status !== 'PLAYING') return;
    const targetEl = document.elementFromPoint(e.clientX, e.clientY);
    const targetSq = targetEl ? targetEl.closest('.dama-square') : null;
    if (!targetSq) return;
    const tr = Number(targetSq.dataset.r);
    const tc = Number(targetSq.dataset.c);
    if (!Number.isFinite(tr) || !Number.isFinite(tc)) return;
    if (tr === start.r && tc === start.c) return;
    if ((tr + tc) % 2 === 1 && !(state.board[tr] && state.board[tr][tc])) {
      damaSuppressNextClick = true;
      setTimeout(() => { damaSuppressNextClick = false; }, 120);
      selectedDamaSquare = { r: start.r, c: start.c };
      sendDamaMove(start, tr, tc);
    }
  };

  const animMove = pendingDamaAnimMove;
  pendingDamaAnimMove = null;
  const visRow = (r) => (mySide === 'B' ? 7 - r : r);
  const visCol = (c) => (mySide === 'B' ? 7 - c : c);

  grid.innerHTML = '';
  for (const r of rowOrder) {
    for (const c of colOrder) {
      const sq = document.createElement('div');
      const isDark = (r + c) % 2 === 1;
      const key = `${r},${c}`;
      sq.className = `dama-square ${isDark ? 'dark' : 'light'}`;
      sq.dataset.r = String(r);
      sq.dataset.c = String(c);
      if (key === lastFromKey || key === lastToKey) {
        sq.classList.add('last-move');
      }

      const piece = state.board[r] && state.board[r][c];
      const canAct = state.status === 'PLAYING' && !!state.isMyTurn;
      const isMine = canAct && piece && piece.side === mySide;
      const isOppClickableForEfeta = canAct && isDamaEfetaMode && piece && piece.side !== mySide;
      const isEmptyDarkDest = canAct && !piece && isDark;

      if (isMine || isOppClickableForEfeta || (isEmptyDarkDest && selectedDamaSquare)) {
        sq.classList.add('clickable-sq');
      }

      if (piece) {
        const pEl = document.createElement('div');
        pEl.className = `dama-piece ${piece.side === 'W' ? 'side-w' : 'side-b'}${piece.isKing ? ' is-king' : ''}`;
        pEl.innerHTML = getDamaKorkiSVG(piece.side, piece.isKing);
        if (isMine && selectedDamaSquare && selectedDamaSquare.r === r && selectedDamaSquare.c === c) {
          pEl.classList.add('selected');
        }
        if (animMove && animMove.from && animMove.to && animMove.to.r === r && animMove.to.c === c) {
          const dxPct = ((visCol(animMove.from.c) - visCol(r === animMove.to.r ? animMove.to.c : c)) * 116.28).toFixed(1);
          const dyPct = ((visRow(animMove.from.r) - visRow(animMove.to.r)) * 116.28).toFixed(1);
          const scaleStart = animMove.isCapture ? 1.15 : 1.05;
          const durMs = animMove.isCapture ? 460 : 300;
          pEl.classList.add('dama-moving');
          pEl.style.transition = 'none';
          pEl.style.transform = `translate(${dxPct}%, ${dyPct}%) scale(${scaleStart})`;
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              pEl.style.transition = `transform ${durMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
              pEl.style.transform = '';
              setTimeout(() => pEl.classList.remove('dama-moving'), durMs + 30);
            });
          });
        }
        sq.appendChild(pEl);
      } else if (
        animMove &&
        animMove.isCapture &&
        animMove.capturedPiece &&
        animMove.capturedPiece.r === r &&
        animMove.capturedPiece.c === c
      ) {
        const cp = animMove.capturedPiece;
        const ghostEl = document.createElement('div');
        ghostEl.className = `dama-piece dama-captured-ghost ${cp.side === 'W' ? 'side-w' : 'side-b'}${cp.isKing ? ' is-king' : ''}`;
        ghostEl.innerHTML = getDamaKorkiSVG(cp.side, cp.isKing);
        sq.appendChild(ghostEl);
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            ghostEl.classList.add('fading');
            setTimeout(() => ghostEl.remove(), 440);
          });
        });
      }

      if (isDark && canAct) {
        if (isMine) {
          sq.addEventListener('pointerdown', (e) => {
            if (e.button !== undefined && e.button !== 0) return;
            damaDragStartSq = { r, c };
          });
        }

        sq.addEventListener('click', () => {
          if (damaSuppressNextClick) {
            damaSuppressNextClick = false;
            return;
          }
          if (!state.isMyTurn || state.status !== 'PLAYING') return;

          if (piece && piece.side === mySide) {
            isDamaEfetaMode = false;
            selectedDamaSquare = (selectedDamaSquare && selectedDamaSquare.r === r && selectedDamaSquare.c === c)
              ? null
              : { r, c };
            playCardSound();
            renderDamaBoard(state);
          } else if (piece && piece.side !== mySide && isDamaEfetaMode) {
            isDamaEfetaMode = false;
            playCardSound();
            renderDamaBoard(state);
            socket.emit('dama_efeta', {
              roomId: currentRoomId,
              userId,
              targetR: r,
              targetC: c
            });
          } else if (!piece && selectedDamaSquare) {
            sendDamaMove(selectedDamaSquare, r, c);
          }
        });
      }

      grid.appendChild(sq);
    }
  }
}

// Main Game Renderer
function renderGame(state) {
  const isSeka = state.gameType === 'SEKA';
  const isDama = state.gameType === 'DAMA';
  const iAmEliminated = Array.isArray(state.eliminatedPlayers) && state.eliminatedPlayers.includes(userId);
  const isMyTurn = !iAmEliminated && (state.isMyTurn !== undefined ? state.isMyTurn : (state.currentTurnPlayerId === userId));
  const gameTableEl = document.querySelector('.game-table');
  if (gameTableEl) gameTableEl.classList.toggle('dama-active', isDama);
  const damaArea = document.getElementById('damaBoardArea');
  const centerFieldEl = document.querySelector('.center-field');
  const handFanEl = document.getElementById('playerHandFanContainer');
  const smartSortEl = document.getElementById('smartSortBtn');
  if (damaArea) damaArea.style.display = isDama ? 'flex' : 'none';
  if (centerFieldEl) centerFieldEl.style.display = isDama ? 'none' : 'flex';
  if (handFanEl) handFanEl.style.display = isDama ? 'none' : 'block';
  if (smartSortEl) smartSortEl.style.display = isDama ? 'none' : 'inline-block';
  const gameModeBadge = document.getElementById('gameModeBadge');
  if (gameModeBadge) {
    if (isDama) {
      gameModeBadge.textContent = state.damaMode === 'tankegna' ? '🛡️ ታንከኛ' : '🚶 እግረኛ';
      gameModeBadge.style.display = 'inline-flex';
    } else {
      gameModeBadge.textContent = '';
      gameModeBadge.style.display = 'none';
    }
  }

  tableIdDisplay.textContent = '';
  if (potDisplay) {
    const potVal = Number(state.pot) || 0;
    const ruleTags = [];
    if (!isDama) {
      if (state.jokerDouble) ruleTags.push('🃏 ጆከር ለመሬት');
      if (state.dubeDouble) ruleTags.push('👑 ዱቤ');
    }
    const ruleSuffix = ruleTags.length > 0 ? ` • ${ruleTags.join(' • ')}` : '';
    if (potVal > 0 || ruleTags.length > 0) {
      potDisplay.textContent = potVal > 0
        ? `💰 ደራሽ: ${potVal.toLocaleString()} ETB${ruleSuffix}`
        : ruleTags.join(' • ');
      potDisplay.style.display = 'inline-flex';
    } else {
      potDisplay.textContent = '';
      potDisplay.style.display = 'none';
    }
  }
  const deckCnt = state.deckCount !== undefined ? state.deckCount : (state.deckCardCount !== undefined ? state.deckCardCount : 0);
  if (deckCount) {
    deckCount.textContent = deckCnt;
  }
  const remainingDeckDisplay = document.getElementById('remainingDeckDisplay');
  const stockDeckTopCard = document.getElementById('stockDeckTopCard');
  const stockDeckSlotLabel = document.getElementById('stockDeckSlotLabel');
  if (state.status !== 'FINISHED') {
    if (remainingDeckDisplay) remainingDeckDisplay.style.display = 'none';
    if (stockDeckTopCard) stockDeckTopCard.style.display = 'flex';
    if (stockDeckSlotLabel) stockDeckSlotLabel.textContent = 'ዴክ (Deck)';
  }

  // Turn status with live countdown
  updateTurnDisplay(state);

  // Rule 2: Blind Cut Joker modal for Joiner; Waiting modal for Creator (Conquer only)
  if (state.status === 'CUTTING_JOKER' && !isSeka && !isDama) {
    if (state.joiner && state.joiner.id === userId) {
      cutJokerModal.style.display = 'flex';
      if (waitingJokerModal) waitingJokerModal.style.display = 'none';
    } else {
      cutJokerModal.style.display = 'none';
      if (waitingJokerModal) waitingJokerModal.style.display = 'flex';
    }
  } else {
    cutJokerModal.style.display = 'none';
    if (waitingJokerModal) waitingJokerModal.style.display = 'none';
  }

  // Joker Info Bar (Conquer only)
  if (jokerInfoBar) {
    if (!isSeka && !isDama && state.jokerRank && state.jokerSuits && state.status === 'PLAYING') {
      jokerInfoBar.style.display = 'flex';
      jokerInfoText.innerHTML = `${state.jokerRank}${state.jokerSuits[0]} & ${state.jokerRank}${state.jokerSuits[1]} ⭐`;
    } else {
      jokerInfoBar.style.display = 'none';
    }
  }

  // Opponent display (supports 2, 3, or 4 players)
  const opponentCountWrap = document.getElementById('opponentCountWrap');
  const hasMultipleOpponents = Array.isArray(state.opponents) && state.opponents.length > 1;
  let oppCount = isDama
    ? (state.counts ? (state.counts[state.mySide === 'W' ? 'B' : 'W'] ?? 12) : 12)
    : (state.opponentCardCount !== undefined
      ? state.opponentCardCount
      : (state.opponentHandCount !== undefined ? state.opponentHandCount : 10));
  if (hasMultipleOpponents) {
    if (opponentCountWrap) opponentCountWrap.style.display = 'none';
    opponentNameDisplay.innerHTML = state.opponents.map(o => {
      const isTurn = !o.eliminated && state.status === 'PLAYING' && state.currentTurnPlayerId === o.id;
      const style = o.eliminated
        ? 'text-decoration: line-through; color: #f87171;'
        : (isTurn ? 'color: #fef08a; font-weight: 900; background: rgba(245, 158, 11, 0.2); padding: 2px 6px; border-radius: 6px;' : '');
      const statusText = o.eliminated ? '❌ ተሸንፏል' : `${isTurn ? '🔥 ተራ • ' : ''}${o.handCount ?? o.cardCount ?? 0} ካርታ`;
      return `<span style="margin-right: 8px; ${style}">${escapeHtml(o.name)} (${statusText})</span>`;
    }).join(' • ');
    const activeOpp = state.opponents.find(o => !o.eliminated && o.id === state.currentTurnPlayerId)
      || state.opponents.find(o => !o.eliminated)
      || state.opponents[0];
    oppCount = activeOpp ? (activeOpp.handCount ?? activeOpp.cardCount ?? 0) : 0;
  } else {
    if (opponentCountWrap) opponentCountWrap.style.display = 'inline';
    const oppName = state.opponentName || (state.creator && state.creator.id !== userId ? state.creator.name : (state.joiner && state.joiner.id !== userId ? state.joiner.name : 'Opponent'));
    opponentNameDisplay.textContent = oppName;
  }
  opponentCardCount.textContent = oppCount;
  const oppUnitEl = document.getElementById('opponentUnitLabel');
  if (oppUnitEl) oppUnitEl.textContent = isDama ? 'ጠጠር' : 'ካርታ';
  const isInitialDeal = !hasPlayedDealingAnim && state.status === 'PLAYING';
  const isFinished = state.status === 'FINISHED';
  if (!isSeka) {
    if (opponentCardsContainer) {
      opponentCardsContainer.innerHTML = '';
      opponentCardsContainer.style.display = 'none';
    }
  } else {
    if (opponentCardsContainer) opponentCardsContainer.style.display = 'flex';
    renderOpponentCards(oppCount, isInitialDeal);
  }

  // Center Field: Base Joker Card (Conquer only — hidden once picked up)
  const canShowJokerCard = !isSeka && state.status === 'PLAYING' && !!state.baseCard;
  const hasJokerRuleInfo = !isSeka && state.status === 'PLAYING' && (state.baseCard || state.jokerCard);
  if (canShowJokerCard) {
    baseJokerCardContainer.style.display = 'block';
    baseJokerCardContainer.innerHTML = createCardHTML(state.baseCard, false, true);
  } else {
    baseJokerCardContainer.style.display = 'none';
    baseJokerCardContainer.innerHTML = '';
  }

  // Update Chosen Joker Badge at the "ሳብ" (Deck) location (Conquer only)
  if (deckJokerCallBadge) {
    if (!isSeka && hasJokerRuleInfo && state.jokerRank && state.jokerSuits && state.jokerSuits.length > 0) {
      const choiceMap = {
        'high': 'ከፍ',
        'low': 'ዝቅ',
        'tach': 'ዝቅ',
        'same': 'አንድ ላይ',
        'and_lay': 'አንድ ላይ',
        'gon': 'ጎን',
        'opposite': 'ጎን'
      };
      const choiceLabel = choiceMap[state.jokerChoice] || 'ከፍ';
      const isPrintedWildMode = state.jokerRank === 'JOKER';
      const isRed = !isPrintedWildMode && (state.jokerSuits.includes('♥') || state.jokerSuits.includes('♦'));
      const suitColor = isRed ? '#dc2626' : '#0f172a';
      const jokersText = isPrintedWildMode ? '🃏 እራሱ' : `${state.jokerRank}${state.jokerSuits[0]} ${state.jokerRank}${state.jokerSuits[1]}`;

      deckJokerCallBadge.style.display = 'block';
      deckJokerCallBadge.innerHTML = isPrintedWildMode
        ? `⭐ <strong>ጆከር:</strong> <span style="color: #0f172a; font-weight: 900; background: #ffffff; padding: 1px 6px; border-radius: 6px; margin: 0 3px;">${jokersText}</span>`
        : `⭐ <strong>ጆከር:</strong> <span style="color: ${suitColor}; font-weight: 900; background: #ffffff; padding: 1px 6px; border-radius: 6px; margin: 0 3px;">${jokersText}</span> <span style="color: #fef08a; font-weight: 700;">(${choiceLabel})</span>`;
    } else {
      deckJokerCallBadge.style.display = 'none';
      deckJokerCallBadge.innerHTML = '';
    }
  }

  // Discard Pile (Meret / Ground)
  const topGroundCard = state.topDiscard || state.topGroundCard;
  if (topGroundCard) {
    const isNewGround = previousGroundCardId !== topGroundCard.id;
    previousGroundCardId = topGroundCard.id;
    const arrivalClass = isNewGround ? 'discard-arrival' : '';
    groundCardContainer.innerHTML = createCardHTML(topGroundCard, false, false, 1, arrivalClass);
  } else {
    groundCardContainer.innerHTML = `<div class="card" style="border: 2px dashed #94a3b8; display: flex; align-items: center; justify-content: center; color: #94a3b8; font-size: 12px;">Empty</div>`;
  }

  // Ground Draw button status: Always clickable on your turn if ground has a card
  const hasGroundCard = !!topGroundCard;
  const canDrawNow = isMyTurn && state.turnState === 'AWAITING_DRAW';
  if (takeGroundBtn) {
    takeGroundBtn.style.display = 'none';
    takeGroundBtn.disabled = !canDrawNow || !hasGroundCard;
  }
  if (canDrawNow && hasGroundCard) {
    groundCardContainer.querySelector('.card')?.classList.add('ground-unlocked-glow');
  } else {
    groundCardContainer.querySelector('.card')?.classList.remove('ground-unlocked-glow');
  }

  // Draw Deck button status
  drawDeckBtn.disabled = !isMyTurn || state.turnState !== 'AWAITING_DRAW';

  // Rule 8: Poke Status & Timer (Conquer only)
  if (isDama) {
    pokeTimerBanner.style.display = 'none';
    if (pokeBtn) pokeBtn.style.display = 'none';
    if (weredBtn) weredBtn.style.display = 'none';
    if (gebiBtn) gebiBtn.style.display = 'none';
    if (jokerTekaBtn) jokerTekaBtn.style.display = 'none';
    const dBtn = document.getElementById('discardBtn');
    if (dBtn) dBtn.style.display = 'none';
    const sWinBtn = document.getElementById('sekaWinBtn');
    if (sWinBtn) sWinBtn.style.display = 'none';
  } else if (isSeka) {
    pokeTimerBanner.style.display = 'none';
    if (pokeBtn) pokeBtn.style.display = 'none';
    if (weredBtn) weredBtn.style.display = 'none';
    if (gebiBtn) gebiBtn.style.display = 'none';
    if (jokerTekaBtn) jokerTekaBtn.style.display = 'none';
    const dBtn = document.getElementById('discardBtn');
    if (dBtn) dBtn.style.display = 'inline-block';
    const sWinBtn = document.getElementById('sekaWinBtn');
    if (sWinBtn) {
      sWinBtn.style.display = 'inline-block';
      sWinBtn.disabled = !isMyTurn || state.turnState !== 'AWAITING_DISCARD';
    }
  } else {
    const sWinBtn = document.getElementById('sekaWinBtn');
    if (sWinBtn) sWinBtn.style.display = 'none';
    const dBtn = document.getElementById('discardBtn');
    if (dBtn) dBtn.style.display = 'inline-block';
    if (weredBtn) weredBtn.style.display = 'inline-block';
    if (gebiBtn) gebiBtn.style.display = 'inline-block';
    if (jokerTekaBtn) jokerTekaBtn.style.display = 'inline-block';
    if (pokeBtn) pokeBtn.style.display = 'none';

    if (pokeTimerBanner) pokeTimerBanner.style.display = 'none';
  }

  // Hand Points Display (Removed from table per authentic game rules)
  if (pointsDisplay) {
    pointsDisplay.textContent = state.points || 0;
  }
  if (groundEligibilityBadge) {
    groundEligibilityBadge.style.display = 'none';
  }

  if (isDama) {
    renderDamaBoard(state);
  } else {
    // Preserve the player's manual card arrangement across state updates
    if (state.status === 'PLAYING' && state.myHand) {
      state.myHand = syncHandPreservingOrder(state.myHand);
      currentGameState.myHand = state.myHand;
    }

    // Render player cards
    renderPlayerHand(state.myHand);
  }

  // Render logs
  if (gameLogsContainer && state.logs && state.logs.length > 0) {
    gameLogsContainer.innerHTML = state.logs.map(l => `<div class="log-entry">${l}</div>`).join('');
  }

  // Render Table Melds (Conquer only)
  if (tableMeldsArea) {
    if (isSeka || isDama) {
      tableMeldsArea.style.display = 'none';
      if (gameTableEl) gameTableEl.classList.remove('conquer-has-melds');
    } else {
      renderTableMelds(state);
    }
  }

  // Turn Timer Badge
  if (turnTimerBadge && turnSecondsVal) {
    if (state.status === 'PLAYING') {
      turnTimerBadge.style.display = 'inline-flex';
      const sLeft = state.turnSecondsLeft !== undefined ? state.turnSecondsLeft : 60;
      turnSecondsVal.textContent = sLeft;
      if (sLeft <= 15) {
        turnTimerBadge.classList.add('urgent');
      } else {
        turnTimerBadge.classList.remove('urgent');
      }
    } else {
      turnTimerBadge.style.display = 'none';
    }
  }

  const statusLobbyBtn = document.getElementById('statusLobbyBtn');
  if (statusLobbyBtn && state.status !== 'FINISHED') {
    if (iAmEliminated) {
      statusLobbyBtn.style.display = 'inline-block';
      statusLobbyBtn.onclick = () => switchToLobbyView();
    } else {
      statusLobbyBtn.style.display = 'none';
    }
  }
  const myHandLabelFinished = document.getElementById('myHandLabelFinished');
  if (myHandLabelFinished && state.status !== 'FINISHED') {
    myHandLabelFinished.style.display = 'none';
  }

  // Manage return banner
  if (state.status === 'FINISHED') {
    hideActiveGameReturnBanner();
  } else if (state.status === 'PLAYING' && gameView && gameView.style.display !== 'none') {
    hideActiveGameReturnBanner();
  }

  // Game Result Handling
  if (state.status === 'FINISHED') {
    if (turnTimerBadge) turnTimerBadge.style.display = 'none';
    if (groundMeldBar) groundMeldBar.style.display = 'none';
    const iWon = state.winner === userId || (state.winner && state.winner.id === userId);

    // NEVER show pop-up modal!
    if (gameResultModal) gameResultModal.style.display = 'none';

    // Show result clearly in status bar without blocking the table
    if (turnIndicator) {
      let winnerName = iWon ? (playerName || 'ተጫዋች') : 'ተጋጣሚ';
      if (state.winner && typeof state.winner === 'object' && state.winner.name) {
        winnerName = state.winner.name;
      } else if (typeof state.winner === 'string') {
        if (state.creator && state.creator.id === state.winner) winnerName = state.creator.name;
        else if (state.joiner && state.joiner.id === state.winner) winnerName = state.joiner.name;
        else if (state.opponent && state.opponent.id === state.winner) winnerName = state.opponent.name;
        else if (Array.isArray(state.players)) {
          const wp = state.players.find(p => p.id === state.winner);
          if (wp && wp.name) winnerName = wp.name;
        }
      }
      const potVal = Number(state.pot) || 0;
      const stakeVal = Number(state.stakeAmount) || 0;
      const effectivePotVal = state.doubleWin ? (Number(state.effectivePot) || potVal * 2) : (Number(state.effectivePot) || potVal);
      const effectiveStakeVal = state.doubleWin ? stakeVal * 2 : stakeVal;
      const netWinVal = effectivePotVal - Math.floor(Math.max(0, effectivePotVal - effectiveStakeVal) * 0.13);
      if (state.winReason === 'MONTE' || state.winner === 'MONTE') {
        turnIndicator.textContent = `🃏 ሞንቴ (MONTE)! ካርታው ለ2ኛ ጊዜ ስላለቀ ጨዋታው አልቋል (5% ተቀንሶ 95% ተመልሷል)`;
        turnIndicator.style.color = '#fbbf24';
      } else if (state.winReason === 'DRAW' || state.winner === 'DRAW') {
        turnIndicator.textContent = (isDama && potVal <= 0)
          ? `🤝 አቻ (DRAW)! ጨዋታው ስለማያልቅ በአቻ ተጠናቋል`
          : `🤝 አቻ (DRAW)! ጨዋታው ስለማያልቅ በአቻ ተጠናቋል (5% ተቀንሶ 95% ተመልሷል)`;
        turnIndicator.style.color = '#fbbf24';
      } else if (state.winReason === 'TIMEOUT_FORFEIT') {
        if (isDama) {
          turnIndicator.textContent = iWon
            ? (potVal > 0 ? `🏆 አሸንፈሃል! +${netWinVal.toLocaleString()} ETB (ተጋጣሚ 60s ጠጠር አላንቀሳቀሰም)` : `🏆 አሸንፈሃል! (ተጋጣሚ በ60s ጠጠር አላንቀሳቀሰም)`)
            : `❌ በ 60 ሰከንድ ውስጥ ጠጠር ስላላንቀሳቀስክ ተሸንፈሃል! (አሸናፊ፦ ${winnerName})`;
        } else {
          turnIndicator.textContent = iWon
            ? `🏆 አሸንፈሃል! +${netWinVal.toLocaleString()} ETB (ተጋጣሚ 60s አልጣለም)`
            : `❌ በ 60 ሰከንድ ውስጥ ካርታ ስላልጣልክ ተሸንፈሃል! (አሸናፊ፦ ${winnerName})`;
        }
        turnIndicator.style.color = iWon ? '#4ade80' : '#ef4444';
      } else if (state.winReason === 'ABANDON_FORFEIT') {
        turnIndicator.textContent = iWon
          ? `🏆 አሸንፈሃል! +${netWinVal.toLocaleString()} ETB (ተጋጣሚ አልተመለሰም)`
          : `❌ በ 60 ሰከንድ ውስጥ ስላልተመለስክ ተሸንፈሃል! (አሸናፊ፦ ${winnerName})`;
        turnIndicator.style.color = iWon ? '#4ade80' : '#ef4444';
      } else if (state.doubleWin) {
        turnIndicator.textContent = iWon
          ? `🔥 DOUBLE 2× (ጆከር ለመሬት)! +${netWinVal.toLocaleString()} ETB አሸንፈሃል!`
          : `🔥 DOUBLE 2× (ጆከር ለመሬት)! ተሸንፈሃል — አሸናፊ፦ ${winnerName}`;
        turnIndicator.style.color = iWon ? '#fbbf24' : '#ef4444';
      } else {
        const prizeSuffix = (isDama && potVal <= 0) ? '' : ` +${netWinVal.toLocaleString()} ETB`;
        turnIndicator.textContent = iWon ? `🏆 አሸንፈሃል!${prizeSuffix}` : `❌ ተሸንፈሃል! አሸናፊ፦ ${winnerName}`;
        turnIndicator.style.color = iWon ? '#4ade80' : '#ef4444';
      }
    }

    // Show Back to Lobby button on status bar when game is finished
    const statusLobbyBtn = document.getElementById('statusLobbyBtn');
    if (statusLobbyBtn) {
      statusLobbyBtn.style.display = 'inline-block';
      statusLobbyBtn.onclick = () => switchToLobbyView();
    }

    // Hide middle table win area completely (Option 2: cards shown only in player/opponent positions)
    const sekaTableWinArea = document.getElementById('sekaTableWinArea');
    if (sekaTableWinArea) sekaTableWinArea.style.display = 'none';

    const isTimeoutForfeit = state.winReason === 'TIMEOUT_FORFEIT' || state.winReason === 'ABANDON_FORFEIT';

    if (isDama) {
      renderDamaBoard(state);
      if (playerCardsContainer) playerCardsContainer.innerHTML = '';
      if (opponentCardsContainer) {
        opponentCardsContainer.innerHTML = '';
        opponentCardsContainer.style.display = 'none';
      }
    } else if (isTimeoutForfeit) {
      // In timeout/abandon forfeit, NO cards are revealed (forfeited cards stay hidden face-down)
      if (opponentCardsContainer) {
        renderOpponentCards(oppCount);
      }
      if (playerHandFanContainer) playerHandFanContainer.style.display = 'block';
      if (state.myHand && state.myHand.length > 0) {
        playerCardsContainer.className = 'fan';
        const opt = arrangeSekaHandOptimal(state.myHand);
        const arranged = (opt && opt.arrangedCards && opt.arrangedCards.length > 0) ? opt.arrangedCards : state.myHand;
        renderPlayerHand(arranged);
      }
    } else if (state.gameType !== 'SEKA') {
      // Conquer finished: winner has no cards left in hand; loser keeps their remaining hand
      if (playerCardsContainer) {
        if (!iWon && state.myHand && state.myHand.length > 0) {
          playerCardsContainer.className = 'fan player-cards';
          renderPlayerHand(state.myHand);
        } else {
          playerCardsContainer.innerHTML = '';
        }
      }
      if (opponentCardsContainer) {
        opponentCardsContainer.innerHTML = '';
        opponentCardsContainer.style.display = 'none';
      }
    } else {
      let winMelds = state.winningMelds;
      let winDiscard = state.winningDiscard;

      if ((!winMelds || winMelds.length === 0) && iWon && state.myHand && state.myHand.length >= 10) {
        const opt = arrangeSekaHandOptimal(state.myHand);
        if (opt && opt.arrangedCards && opt.arrangedCards.length >= 10) {
          winMelds = [
            { type: 'QUATRIS', cards: opt.arrangedCards.slice(0, 4) },
            { type: 'TRIS', cards: opt.arrangedCards.slice(4, 7) },
            { type: 'TRIS', cards: opt.arrangedCards.slice(7, 10) }
          ];
          winDiscard = opt.arrangedCards[10] || opt.tetayCard || opt.discardedCard;
        }
      }

      if (winMelds && winMelds.length > 0) {
        // Sort melds so QUATRIS is first!
        winMelds.sort((a, b) => {
          const lenA = Array.isArray(a) ? a.length : (a && a.cards ? a.cards.length : 0);
          const lenB = Array.isArray(b) ? b.length : (b && b.cards ? b.cards.length : 0);
          return lenB - lenA;
        });
      }

      const playerHandFanContainer = document.getElementById('playerHandFanContainer');
      if (playerHandFanContainer) playerHandFanContainer.style.display = 'block';

      // Ensure the tetay discarded card is displayed ONLY on the ground discard pile (never duplicated in hand)
      if (winDiscard && groundCardContainer) {
        groundCardContainer.innerHTML = createCardHTML(winDiscard, false, false);
        groundCardContainer.style.display = 'block';
      }

      if (iWon) {
        // When I win: render winning meld clusters in normal card size (76x110px) with clean spacing (Option 2)
        let myMelds = winMelds;
        if (!myMelds || myMelds.length === 0) {
          const hand10 = (state.myHand && state.myHand.length === 11 && winDiscard)
            ? state.myHand.filter(c => c.id !== winDiscard.id)
            : (state.myHand || []);
          const opt = arrangeSekaHandOptimal(hand10);
          if (opt && opt.arrangedCards && opt.arrangedCards.length >= 10) {
            myMelds = [
              { type: 'QUATRIS', cards: opt.arrangedCards.slice(0, 4) },
              { type: 'TRIS', cards: opt.arrangedCards.slice(4, 7) },
              { type: 'TRIS', cards: opt.arrangedCards.slice(7, 10) }
            ];
          }
        }
        if (myMelds && myMelds.length > 0) {
          if (playerHandFanContainer) {
            playerHandFanContainer.style.display = 'flex';
            playerHandFanContainer.style.justifyContent = 'center';
            playerHandFanContainer.style.alignItems = 'center';
            playerHandFanContainer.style.height = 'auto';
            playerHandFanContainer.style.minHeight = '130px';
            playerHandFanContainer.style.pointerEvents = 'auto';
          }
          if (playerCardsContainer) {
            playerCardsContainer.className = 'finished-player-melds';
            playerCardsContainer.innerHTML = renderMeldClustersHTML(myMelds);
            playerCardsContainer.style.display = 'flex';
            playerCardsContainer.style.position = 'relative';
            playerCardsContainer.style.left = 'auto';
            playerCardsContainer.style.bottom = 'auto';
            playerCardsContainer.style.transform = 'none';
            playerCardsContainer.style.width = '100%';
            playerCardsContainer.style.justifyContent = 'center';
            playerCardsContainer.style.alignItems = 'center';
          }
        } else if (state.myHand && state.myHand.length > 0) {
          playerCardsContainer.className = 'fan';
          const opt = arrangeSekaHandOptimal(state.myHand);
          const arranged = (opt && opt.arrangedCards && opt.arrangedCards.length > 0) ? opt.arrangedCards : state.myHand;
          renderPlayerHand(arranged);
        }
      } else {
        // When opponent wins via "ሴካ አሸንፍ", show only the winner's winning melds (never losers' hands)
        if (opponentCardsContainer) {
          if (winMelds && winMelds.length > 0) {
            opponentCardsContainer.innerHTML = renderMeldClustersHTML(winMelds);
            opponentCardsContainer.style.display = 'flex';
            opponentCardsContainer.style.justifyContent = 'center';
          } else {
            opponentCardsContainer.style.display = 'flex';
            renderOpponentCards(oppCount);
          }
        }
        // Render player's own hand spread out in full clarity so the player sees all their cards clearly!
        if (state.myHand && state.myHand.length > 0) {
          const opt = arrangeSekaHandOptimal(state.myHand);
          const arranged = (opt && opt.arrangedCards && opt.arrangedCards.length > 0) ? opt.arrangedCards : state.myHand;
          renderPlayerHand(arranged);
        }
      }
    }

    // Hide in-game action buttons
    const sekaWinBtn = document.getElementById('sekaWinBtn');
    const discardBtn = document.getElementById('discardBtn');
    if (sekaWinBtn) sekaWinBtn.style.display = 'none';
    if (discardBtn) discardBtn.style.display = 'none';
    if (weredBtn) weredBtn.style.display = 'none';
    if (gebiBtn) gebiBtn.style.display = 'none';
    if (jokerTekaBtn) jokerTekaBtn.style.display = 'none';
    if (pokeBtn) pokeBtn.style.display = 'none';

    // Reveal remaining deck cards on the deck slot when game finishes!
    const remainingDeckDisplay = document.getElementById('remainingDeckDisplay');
    const stockDeckTopCard = document.getElementById('stockDeckTopCard');
    const stockDeckSlotLabel = document.getElementById('stockDeckSlotLabel');
    const remCards = state.remainingDeckCards;

    if (remCards && remCards.length > 0 && remainingDeckDisplay) {
      if (stockDeckTopCard) stockDeckTopCard.style.display = 'none';
      remainingDeckDisplay.style.display = 'flex';

      const topSlice = remCards.slice(-3); // top 3 cascading cards
      let html = '<div class="remaining-deck-cascade" title="የቀሩ ካርታዎችን ለማየት ይጫኑ (Click to see all)">';
      topSlice.forEach((c, idx) => {
        const offsetX = (idx - (topSlice.length - 1)) * 10;
        const offsetY = (idx - (topSlice.length - 1)) * 4;
        const rot = (idx - (topSlice.length - 1)) * 6;
        html += `<div style="position: absolute; transform: translate(${offsetX}px, ${offsetY}px) rotate(${rot}deg); z-index: ${idx + 1}; pointer-events: none;">
          ${createCardHTML(c, false, false)}
        </div>`;
      });
      html += `<div class="remaining-deck-badge-chip">የቀረ: ${remCards.length} ካርታ 🔍</div>`;
      html += '</div>';
      remainingDeckDisplay.innerHTML = html;

      if (stockDeckSlotLabel) {
        stockDeckSlotLabel.innerHTML = `የቀረ (${remCards.length}) <span style="font-size: 10px; color: #38bdf8;">(እይ)</span>`;
      }
    }

    if (iWon) playWinSound();
    return;
  }
}

// Helper: renders meld clusters directly in hand or opponent space with pure spacing (Option 2: No labels, pure cards, 10-card melds only)
function renderMeldClustersHTML(melds) {
  let html = '<div class="hand-meld-clusters">';
  if (melds && melds.length > 0) {
    melds.forEach(m => {
      const cards = Array.isArray(m) ? m : (m && m.cards ? m.cards : []);
      if (cards && cards.length > 0) {
        html += `
          <div class="hand-meld-cluster">
            ${cards.map(c => createCardHTML(c, false, false)).join('')}
          </div>
        `;
      }
    });
  }
  html += '</div>';
  return html;
}

// Helper: renders winning melds face-up with clean visual grouping
function renderWinningMeldsHTML(melds, tetayCard) {
  let html = '';
  if (melds && melds.length > 0) {
    melds.forEach((m, idx) => {
      const typeLabel = m.type === 'QUATRIS' ? `ኳትሪስ (${m.cards.length} ካርታ)` : `ትሪስ ${idx + 1} (${m.cards.length} ካርታ)`;
      html += `
        <div style="background: rgba(30, 41, 59, 0.85); border: 1px solid #475569; border-radius: 8px; padding: 8px 12px; width: 100%;">
          <div style="font-size: 12px; color: #38bdf8; font-weight: bold; margin-bottom: 6px;">${typeLabel}</div>
          <div style="display: flex; gap: 8px; justify-content: center; flex-wrap: wrap;">
            ${m.cards.map(c => createCardHTML(c, false, false)).join('')}
          </div>
        </div>
      `;
    });
  }
  if (tetayCard) {
    html += `
      <div style="background: rgba(30, 41, 59, 0.85); border: 1px solid #dc2626; border-radius: 8px; padding: 8px 12px; width: 100%;">
        <div style="font-size: 12px; color: #ef4444; font-weight: bold; margin-bottom: 6px;">ተጣይ (11ኛ ካርታ ወደ መሬት የወረደ)</div>
        <div style="display: flex; gap: 8px; justify-content: center;">
          ${createCardHTML(tetayCard, false, false)}
        </div>
      </div>
    `;
  }
  return html;
}


function openRemainingDeckModal(cards) {
  const modal = document.getElementById('remainingDeckModal');
  const grid = document.getElementById('remainingDeckModalGrid');
  const title = document.getElementById('remainingDeckModalTitle');
  if (!modal || !grid) return;
  if (title) title.innerHTML = `🃏 በዴኩ ውስጥ ሳይሳቡ የቀሩ ካርታዎች (${cards.length} ካርታዎች)`;
  grid.innerHTML = cards.map(c => `
    <div style="margin: 3px;">
      ${createCardHTML(c, false, false)}
    </div>
  `).join('');
  modal.style.display = 'flex';
}

const closeRemainingDeckModalBtn = document.getElementById('closeRemainingDeckModalBtn');
if (closeRemainingDeckModalBtn) {
  closeRemainingDeckModalBtn.addEventListener('click', () => {
    const modal = document.getElementById('remainingDeckModal');
    if (modal) modal.style.display = 'none';
  });
}

const closeRemainingDeckModalBottomBtn = document.getElementById('closeRemainingDeckModalBottomBtn');
if (closeRemainingDeckModalBottomBtn) {
  closeRemainingDeckModalBottomBtn.addEventListener('click', () => {
    const modal = document.getElementById('remainingDeckModal');
    if (modal) modal.style.display = 'none';
  });
}

const sekaWinLobbyBtn = document.getElementById('sekaWinLobbyBtn');
if (sekaWinLobbyBtn) {
  sekaWinLobbyBtn.addEventListener('click', () => {
    switchToLobbyView();
  });
}

returnToLobbyBtn.addEventListener('click', () => {
  switchToLobbyView();
});

const closeResultModalBtn = document.getElementById('closeResultModalBtn');
if (closeResultModalBtn) {
  closeResultModalBtn.addEventListener('click', () => {
    gameResultModal.style.display = 'none';
  });
}

function renderOpponentCards(count, isInitialDeal = false) {
  // Opponent cards ALWAYS remain face-down (never reveal opponent cards face-up)
  const isSingleDraw = count === previousOpponentCardCount + 1 && previousOpponentCardCount > 0;
  previousOpponentCardCount = count;

  let html = '';
  for (let i = 0; i < Math.min(count, 14); i++) {
    let animClass = '';
    let delayStyle = '';

    if (isInitialDeal) {
      animClass = 'deal-anim';
      delayStyle = `style="animation-delay: ${i * 75}ms;"`;
    } else if (isSingleDraw && i === count - 1) {
      animClass = 'draw-anim';
    }

    html += `<div class="card-back ${animClass}" ${delayStyle}></div>`;
  }
  opponentCardsContainer.innerHTML = html;
}

function getResponsiveFanGeometry(totalCards) {
  const w = window.innerWidth || document.documentElement.clientWidth || 375;
  const count = Math.max(totalCards - 1, 1);
  let maxAngle = 36;
  let spacing = 28;

  if (w <= 375) {
    maxAngle = 14;
    spacing = Math.min(22, Math.max(16, Math.floor(245 / count)));
  } else if (w <= 480) {
    // Standard Mobile (376px - 480px)
    maxAngle = 18;
    spacing = Math.min(26, Math.max(18, Math.floor(285 / count)));
  } else if (w <= 768) {
    // Tablets / Large Phones (481px - 768px)
    maxAngle = 28;
    spacing = Math.min(28, Math.max(19, Math.floor(340 / count)));
  } else if (w <= 1400) {
    // Standard Desktop / Laptops (769px - 1400px)
    maxAngle = 28;
    spacing = Math.min(42, Math.max(28, Math.floor(520 / count)));
  } else {
    // Large Desktop Screens (1401px+)
    maxAngle = 28;
    spacing = Math.min(46, Math.max(30, Math.floor(580 / count)));
  }

  // Gently scale fan angle when very few cards remain
  if (totalCards <= 1) {
    maxAngle = 0;
  } else {
    maxAngle = Math.max(6, Math.round(maxAngle * Math.min(1, count / 6)));
  }

  return { maxAngle, spacing };
}

function renderPlayerHand(hand) {
  if (!hand) return;

  const isInitialDeal = !hasPlayedDealingAnim && hand.length > 0 && currentGameState && currentGameState.status === 'PLAYING';
  if (isInitialDeal) {
    hasPlayedDealingAnim = true;
    runDealingSequence(hand);
    return;
  }

  if (isDealingInProgress) {
    if (currentGameState) currentGameState.myHand = hand;
    return;
  }

  // Prune any stale IDs that are no longer in the player's hand
  const handIdSet = new Set(hand.map(c => String(c.id)));
  for (const selId of Array.from(selectedCardsSet)) {
    if (!handIdSet.has(String(selId))) selectedCardsSet.delete(selId);
  }
  if (selectedCardId && !handIdSet.has(String(selectedCardId))) {
    selectedCardId = selectedCardsSet.size > 0 ? Array.from(selectedCardsSet)[selectedCardsSet.size - 1] : null;
  }

  // When a card arrives, keep player's manual arrangement and preserve their order
  if (currentGameState) currentGameState.myHand = hand;

  if (isGroupViewActive) {
    playerCardsContainer.style.display = 'none';
    meldGroupsContainer.style.display = 'flex';

    const groups = (currentGameState && currentGameState._lastLogicalGroups && currentGameState._lastLogicalGroups.length > 0)
      ? currentGameState._lastLogicalGroups
      : [
        { name: 'Group 1', cards: hand.slice(0, 4) },
        { name: 'Group 2', cards: hand.slice(4, 7) },
        { name: 'Group 3', cards: hand.slice(7, 10) },
        { name: 'Group 4', cards: hand.slice(10, 14) }
      ];

    meldGroupsContainer.innerHTML = groups.map((g, gIdx) => `
      <div class="meld-group-box">
        <div class="meld-group-label">${g.name}</div>
        <div style="display: flex; gap: 4px;">
          ${g.cards.map(c => createCardHTML(c, selectedCardsSet.has(c.id) || c.id === selectedCardId, false)).join('')}
        </div>
      </div>
    `).join('');

  } else {
    meldGroupsContainer.style.display = 'none';
    playerCardsContainer.removeAttribute('style');
    playerCardsContainer.style.display = 'block';
    playerCardsContainer.className = 'fan player-cards';
    const playerHandFanContainer = document.getElementById('playerHandFanContainer');
    if (playerHandFanContainer) {
      playerHandFanContainer.removeAttribute('style');
    }

    const total = hand.length;
    const middle = (total - 1) / 2;
    const { maxAngle, spacing } = getResponsiveFanGeometry(total);

    playerCardsContainer.innerHTML = hand.map((card, idx) => {
      const isSelected = selectedCardsSet.has(card.id) || selectedCardsSet.has(String(card.id)) || String(card.id) === String(selectedCardId);
      const angle = middle > 0 ? ((idx - middle) / middle) * maxAngle : 0;
      const offset = (idx - middle) * spacing;
      const fanStyle = `--angle: ${angle.toFixed(1)}deg; --offset: ${offset.toFixed(0)}px;`;

      return createCardHTML(card, isSelected, false, idx + 1, '', '', fanStyle);
    }).join('');
  }

  updateTakeGroundButton();
  bindCardInteractions(hand);
}

// Dealing animation: Cards fly in one by one from deck face-down, then flip face-up in front of player
function runDealingSequence(hand) {
  if (!hand || hand.length === 0) return;
  clearDealingSequenceTimers();
  const seqId = _dealingSeqId;
  isDealingInProgress = true;
  playerCardsContainer.innerHTML = '';
  playerCardsContainer.style.display = 'block';
  if (meldGroupsContainer) meldGroupsContainer.style.display = 'none';

  const total = hand.length;
  const middle = (total - 1) / 2;
  const { maxAngle, spacing } = getResponsiveFanGeometry(total);

  hand.forEach((card, idx) => {
    const tDeal = setTimeout(() => {
      if (seqId !== _dealingSeqId) return;
      const angle = middle > 0 ? ((idx - middle) / middle) * maxAngle : 0;
      const offset = (idx - middle) * spacing;
      const fanStyle = `--angle: ${angle.toFixed(1)}deg; --offset: ${offset.toFixed(0)}px;`;

      const cardHtml = createCardHTML(card, false, false, idx + 1, 'face-down dealing-anim', '', fanStyle);
      const tempDiv = document.createElement('div');
      tempDiv.innerHTML = cardHtml.trim();
      const cardEl = tempDiv.firstElementChild;
      playerCardsContainer.appendChild(cardEl);
      playCardSound();

      // Card lands and flips face-up to reveal rank & suit!
      const tFlip = setTimeout(() => {
        if (seqId !== _dealingSeqId) return;
        if (cardEl && cardEl.parentNode) {
          cardEl.classList.remove('face-down');
          cardEl.classList.remove('dealing-anim');
          cardEl.classList.add('flip-reveal');
          playCardSound();
        }
      }, 240);
      _dealingTimers.push(tFlip);

      // Once all cards have been dealt and flipped, finalize interactive hand!
      if (idx === hand.length - 1) {
        const tDone = setTimeout(() => {
          if (seqId !== _dealingSeqId) return;
          isDealingInProgress = false;
          hasPlayedDealingAnim = true;
          const latestHand = (currentGameState && Array.isArray(currentGameState.myHand) && currentGameState.myHand.length > 0)
            ? currentGameState.myHand
            : hand;
          renderPlayerHand(latestHand);
        }, 550);
        _dealingTimers.push(tDone);
      }
    }, idx * 75);
    _dealingTimers.push(tDeal);
  });
}

function updateTakeGroundButton() {
  if (!takeGroundBtn || !currentGameState) return;
  const selectedCards = (currentGameState.myHand || []).filter(c => selectedCardsSet.has(c.id) || selectedCardsSet.has(String(c.id)));

  if (selectedCards.length > 0) {
    takeGroundBtn.textContent = '📥 አውርድና አንሳ';
  } else {
    takeGroundBtn.textContent = '📥 ከመሬት አንሳ';
  }
}



let touchDraggedId = null;
let currentTouchOverEl = null;
let touchStartX = 0;
let touchStartY = 0;
let isTouchDragging = false;

function bindCardInteractions(hand) {
  const activeContainer = isGroupViewActive ? meldGroupsContainer : playerCardsContainer;
  const cardElements = activeContainer.querySelectorAll('.card');
  const canUseHtmlDrag = typeof window !== 'undefined' && (!window.matchMedia || window.matchMedia('(hover: hover) and (pointer: fine)').matches);

  cardElements.forEach(cardEl => {
    cardEl.draggable = canUseHtmlDrag;

    // --- Click / Tap Handler (Selection & Instant Tap-to-Place) ---
    cardEl.addEventListener('click', (e) => {
      if (Date.now() - dragJustEndedTime < 380) return;

      const cId = String(cardEl.getAttribute('data-id'));

      // Multi-select in Conquer (for selecting Tris/Quatris to ወረድ) or when Ground Meld Bar is open
      const isConquerMode = currentGameState && currentGameState.gameType !== 'SEKA';
      if (isConquerMode || (groundMeldBar && groundMeldBar.style.display !== 'none')) {
        if (selectedCardsSet.has(cId)) {
          selectedCardsSet.delete(cId);
          if (selectedCardId === cId) {
            selectedCardId = selectedCardsSet.size > 0 ? Array.from(selectedCardsSet)[selectedCardsSet.size - 1] : null;
          }
        } else {
          selectedCardsSet.add(cId);
          selectedCardId = cId;
        }
        playCardSound();
        cardEl.classList.toggle('selected', selectedCardsSet.has(cId));
        updateTakeGroundButton();
        updateGroundMeldBar();
        return;
      }

      // Normal selection: tapping a card selects it (or deselects if already selected)
      if (selectedCardsSet.has(cId) && selectedCardId === cId) {
        selectedCardsSet.delete(cId);
        selectedCardId = null;
      } else {
        selectedCardsSet.clear();
        selectedCardsSet.add(cId);
        selectedCardId = cId;
      }
      playCardSound();
      updateTakeGroundButton();
      renderPlayerHand(currentGameState.myHand);
    });

    // --- Desktop Mouse Drag and Drop ---
    cardEl.addEventListener('dragstart', (e) => {
      draggedCardId = cardEl.getAttribute('data-id');
      cardEl.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', draggedCardId);
    });

    cardEl.addEventListener('dragend', () => {
      cardEl.classList.remove('dragging');
      document.querySelectorAll('.card').forEach(c => c.classList.remove('drag-over'));
      dragJustEndedTime = Date.now();
    });

    cardEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const targetCardId = cardEl.getAttribute('data-id');
      if (draggedCardId && draggedCardId !== targetCardId) {
        cardEl.classList.add('drag-over');
      }
    });

    cardEl.addEventListener('dragleave', () => {
      cardEl.classList.remove('drag-over');
    });

    cardEl.addEventListener('drop', (e) => {
      e.preventDefault();
      cardEl.classList.remove('drag-over');
      dragJustEndedTime = Date.now();
      const targetCardId = cardEl.getAttribute('data-id');
      if (!draggedCardId || draggedCardId === targetCardId) return;

      const fromIndex = currentGameState.myHand.findIndex(c => String(c.id) === String(draggedCardId));
      const toIndex = currentGameState.myHand.findIndex(c => String(c.id) === String(targetCardId));

      if (fromIndex !== -1 && toIndex !== -1 && fromIndex !== toIndex) {
        const [movedCard] = currentGameState.myHand.splice(fromIndex, 1);
        currentGameState.myHand.splice(toIndex, 0, movedCard);
        playerOrderedCardIds = currentGameState.myHand.map(c => c.id);
        playCardSound();
        showSortToast('📍 ካርታው ተቀይሯል');
        renderPlayerHand(currentGameState.myHand);
      }
    });

    // --- Mobile Touch Screen Drag and Drop (Ultra Smooth) ---
    cardEl.addEventListener('touchstart', (e) => {
      const touch = e.touches[0];
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      touchDraggedId = cardEl.getAttribute('data-id');
      currentTouchOverEl = null;
      isTouchDragging = false;
    }, { passive: true });

    cardEl.addEventListener('touchmove', (e) => {
      if (!touchDraggedId) return;
      const touch = e.touches[0];
      const dx = touch.clientX - touchStartX;
      const dy = touch.clientY - touchStartY;

      // Start drag only if finger moved more than 24px (prevents accidental drag/jitter when tapping to select/deselect)
      if (Math.hypot(dx, dy) > 24) {
        isTouchDragging = true;
        if (e.cancelable) e.preventDefault(); // Stop screen scrolling while repositioning card
        cardEl.classList.add('dragging');

        const elem = document.elementFromPoint(touch.clientX, touch.clientY);
        const targetCard = elem ? elem.closest('.card') : null;

        if (currentTouchOverEl && currentTouchOverEl !== targetCard) {
          currentTouchOverEl.classList.remove('drag-over');
        }

        if (targetCard && targetCard.getAttribute('data-id') !== touchDraggedId && activeContainer.contains(targetCard)) {
          currentTouchOverEl = targetCard;
          targetCard.classList.add('drag-over');
        } else {
          currentTouchOverEl = null;
        }
      }
    }, { passive: false });

    cardEl.addEventListener('touchend', (e) => {
      cardEl.classList.remove('dragging');
      if (isTouchDragging) {
        dragJustEndedTime = Date.now();
        if (currentTouchOverEl) {
          currentTouchOverEl.classList.remove('drag-over');
          const targetCardId = currentTouchOverEl.getAttribute('data-id');
          if (touchDraggedId && targetCardId && touchDraggedId !== targetCardId) {
            const fromIndex = currentGameState.myHand.findIndex(c => String(c.id) === String(touchDraggedId));
            const toIndex = currentGameState.myHand.findIndex(c => String(c.id) === String(targetCardId));
            if (fromIndex !== -1 && toIndex !== -1 && fromIndex !== toIndex) {
              const [movedCard] = currentGameState.myHand.splice(fromIndex, 1);
              currentGameState.myHand.splice(toIndex, 0, movedCard);
              playerOrderedCardIds = currentGameState.myHand.map(c => c.id);
              playCardSound();
              showSortToast('📍 ካርታው ተቀይሯል');
              renderPlayerHand(currentGameState.myHand);
            }
          }
        }
      }
      touchDraggedId = null;
      currentTouchOverEl = null;
      isTouchDragging = false;
    });

    cardEl.addEventListener('touchcancel', () => {
      cardEl.classList.remove('dragging');
      if (isTouchDragging) dragJustEndedTime = Date.now();
      if (currentTouchOverEl) currentTouchOverEl.classList.remove('drag-over');
      touchDraggedId = null;
      currentTouchOverEl = null;
      isTouchDragging = false;
    });
  });
}

// Tapping empty felt on the game table clears all selected cards cleanly
if (typeof gameView !== 'undefined' && gameView) {
  gameView.addEventListener('click', (e) => {
    if (Date.now() - dragJustEndedTime < 380) return;
    if (!currentGameState || currentGameState.status !== 'PLAYING' || currentGameState.gameType === 'DAMA') return;
    if (selectedCardsSet.size === 0 && !selectedCardId) return;
    if (e.target.closest('.card, button, a, input, .hand-controls, .ground-meld-bar, .table-melds-area, #stockDeckSlot, #groundDiscardSlot, #baseJokerCardContainer, .modal-overlay')) {
      return;
    }
    clearCardSelection();
  });
}

function createCardHTML(card, isSelected = false, isBaseJoker = false, zIndex = 1, animClass = '', animDelay = '', extraStyle = '') {
  const isFalse = card.isFalseJoker || card.rank === 'FALSE' || card.rank === 'JK';
  const isPrintedWildJoker = (card.rank === 'JOKER' || card.suit === '🃏' || card.suitName === 'joker') && !isFalse;
  const isDesignatedJoker = !isPrintedWildJoker && !isFalse && (card.isMainJoker || card.isJoker);
  const falseIsRedByJoker = (typeof currentGameState !== 'undefined' && currentGameState && Array.isArray(currentGameState.jokerSuits) && currentGameState.jokerSuits.length > 0)
    ? currentGameState.jokerSuits.some(s => s === '♥' || s === '♦')
    : (card.color === 'red');
  const isRed = isFalse
    ? falseIsRedByJoker
    : (card.suit === '♥' || card.suit === '♦' || card.color === 'red');
  const colorClass = isRed ? 'red' : 'black';
  const selectedClass = isSelected ? 'selected' : '';
  const groupStartClass = card.isGroupStart ? 'group-start' : '';
  const delayStyle = animDelay ? `animation-delay: ${animDelay};` : '';

  const baseBadge = isBaseJoker ? `<div class="card-base-badge">BASE ⭐</div>` : '';
  const assignedIsRed = card.assignedCard && (card.assignedCard.suit === '♦' || card.assignedCard.suit === '♥');
  const assignedBadge = card.assignedCard ? `<div class="card-assigned-badge" style="color: ${assignedIsRed ? '#dc2626' : '#0f172a'};">=${card.assignedCard.rank}${card.assignedCard.suit}</div>` : '';
  const tetayBadge = '';

  if (isPrintedWildJoker || isFalse) {
    const starHTML = isFalse ? '' : `<div class="card-joker-star">⭐</div>`;
    const effRank = card.effectiveRank || (currentGameState && currentGameState.jokerRank) || '';
    const falseLabel = effRank ? `FALSE • ${effRank}` : 'FALSE';
    const falseHTML = isFalse ? `<div class="card-false-badge ${isRed ? 'red' : 'black'}">${falseLabel}</div>` : '';
    const jokerImgSrc = isRed ? '/images/joker_red.webp' : '/images/joker_black.webp';

    return `
      <div class="card card-joker-authentic ${isFalse ? 'card-false-joker' : ''} ${colorClass} ${selectedClass} ${groupStartClass} ${animClass}" data-id="${card.id}" style="z-index: ${zIndex}; ${delayStyle} ${extraStyle}">
        <img src="${jokerImgSrc}" class="joker-full-art" alt="Joker" />
        ${starHTML}
        ${falseHTML}
        ${tetayBadge}
        ${assignedBadge}
        ${baseBadge}
      </div>
    `;
  }

  let displayRank = card.rank;
  let cornerSuit = card.suit;
  let centerHTML = `<div class="card-center-suit">${card.suit}</div>`;
  let starHTML = '';

  if (isDesignatedJoker) {
    // Conquer natural card designated as wild Joker (e.g. 7♠ or 7♣)
    displayRank = card.rank;
    cornerSuit = card.suit;
    centerHTML = `<div class="card-center-suit">${card.suit}</div>`;
    starHTML = `<div class="card-joker-star">⭐</div>`;
  }

  return `
    <div class="card ${colorClass} ${selectedClass} ${groupStartClass} ${animClass}" data-id="${card.id}" style="z-index: ${zIndex}; ${delayStyle} ${extraStyle}">
      ${starHTML}
      ${tetayBadge}
      <div class="card-corner top-left">
        <div class="corner-rank">${displayRank}</div>
        <div class="corner-suit">${cornerSuit}</div>
      </div>
      ${centerHTML}
      ${assignedBadge}
      ${baseBadge}
    </div>
  `;
}


function isValidDubePairClient(c1, c2, jokerRank, jokerSuits) {
  const jk1 = isWildJoker(c1, jokerRank, jokerSuits);
  const jk2 = isWildJoker(c2, jokerRank, jokerSuits);
  if (jk1 || jk2) return true;
  const r1 = c1.isFalseJoker ? jokerRank : c1.rank;
  const r2 = c2.isFalseJoker ? jokerRank : c2.rank;
  return r1 === r2 && c1.suit === c2.suit;
}

function partitionIntoDubePairsClient(cards, jokerRank, jokerSuits) {
  if (cards.length === 0) return [];
  const first = cards[0];
  for (let i = 1; i < cards.length; i++) {
    if (isValidDubePairClient(first, cards[i], jokerRank, jokerSuits)) {
      const rest = cards.filter((_, idx) => idx !== 0 && idx !== i);
      const sub = partitionIntoDubePairsClient(rest, jokerRank, jokerSuits);
      if (sub) return [[first, cards[i]], ...sub];
    }
  }
  return null;
}

function findDubeWinClient(cards13, jokerRank, jokerSuits) {
  if (!cards13 || cards13.length !== 13) return null;
  const n = cards13.length;
  for (let i = 0; i < n - 2; i++) {
    for (let j = i + 1; j < n - 1; j++) {
      for (let k = j + 1; k < n; k++) {
        const tris = [cards13[i], cards13[j], cards13[k]];
        if (isValidTris(tris, jokerRank, jokerSuits)) {
          const rest = cards13.filter((_, idx) => idx !== i && idx !== j && idx !== k);
          const pairs = partitionIntoDubePairsClient(rest, jokerRank, jokerSuits);
          if (pairs && pairs.length === 5) return { valid: true, tris, pairs };
        }
      }
    }
  }
  return null;
}

// Helper: groups 13 cards into 4+3+3+3 or 4+4+3 for conquer check
function autoGroupHandIntoMelds(cards) {
  if (cards.length !== 13) return [cards];
  return [
    cards.slice(0, 4),
    cards.slice(4, 7),
    cards.slice(7, 10),
    cards.slice(10, 13)
  ];
}



let lastGebiFlashTarget = null;

function refreshGebiEligibleHighlights() {
  if (!tableMeldsArea || !currentGameState || currentGameState.gameType === 'SEKA' || currentGameState.gameType === 'DAMA') return;
  const allMeldEls = tableMeldsArea.querySelectorAll('.table-meld-group');
  const selectedId = selectedCardId || (selectedCardsSet.size === 1 ? Array.from(selectedCardsSet)[0] : null);
  const canTryGebi = selectedId &&
    currentGameState.status === 'PLAYING' &&
    currentGameState.currentTurnPlayerId === userId &&
    currentGameState.turnState === 'AWAITING_DISCARD' &&
    !currentGameState.drewFromBase;
  const card = canTryGebi ? currentGameState.myHand?.find(c => String(c.id) === String(selectedId)) : null;

  allMeldEls.forEach(el => {
    el.classList.remove('gebi-target-glow');
    if (!card) return;
    const ownerId = el.getAttribute('data-owner');
    const meldIdx = parseInt(el.getAttribute('data-meld-idx'), 10);
    const targetMeld = currentGameState.tableMelds?.[ownerId]?.[meldIdx];
    if (targetMeld && isCardGebiToMeld(card, targetMeld, currentGameState.jokerRank, currentGameState.jokerSuits)) {
      el.classList.add('gebi-target-glow');
    }
  });
}

// Render Table Melds — cards players have laid face-up on the table (for 41 ground draw)
function renderTableMelds(state) {
  if (!state.tableMelds || !tableMeldsArea) return;
  const gameTableEl = document.querySelector('.game-table');

  const myId = userId;
  const oppId = state.opponent ? state.opponent.id : null;
  const myMelds = state.tableMelds[myId] || [];
  const oppEntries = [];
  if (state.opponents && state.opponents.length > 0) {
    for (const o of state.opponents) {
      const list = state.tableMelds[o.id] || [];
      list.forEach((group, mIdx) => oppEntries.push({ ownerId: o.id, meldIdx: mIdx, group }));
    }
  } else if (oppId) {
    const list = state.tableMelds[oppId] || [];
    list.forEach((group, mIdx) => oppEntries.push({ ownerId: oppId, meldIdx: mIdx, group }));
  }

  const myMeldsBox = document.getElementById('myMeldsBox');
  const opponentMeldsBox = document.getElementById('opponentMeldsBox');

  if (myMelds.length === 0 && oppEntries.length === 0) {
    tableMeldsArea.style.display = 'none';
    if (gameTableEl) gameTableEl.classList.remove('conquer-has-melds');
    return;
  }

  tableMeldsArea.style.display = 'block';
  if (gameTableEl) gameTableEl.classList.add('conquer-has-melds');
  const isMultiPlayer = (state.maxPlayers >= 3) || (state.opponents && state.opponents.length >= 2);
  tableMeldsArea.classList.toggle('multi-player-melds', !!isMultiPlayer);

  if (myMeldsBox) {
    if (myMelds.length > 0) {
      myMeldsBox.style.display = 'block';
      if (myMeldsLabel) {
        myMeldsLabel.style.display = 'block';
        myMeldsLabel.innerHTML = `<span style="color: #6ee7b7; font-weight: 800;">👤 የአንተ (${myMelds.length})</span>`;
      }
      myMeldsContainer.innerHTML = myMelds.map((group, mIdx) => `
        <div class="table-meld-group" data-owner="${myId}" data-meld-idx="${mIdx}" title="ካርታ ምረጥና እዚህ ላይ ገቢ አድርግ">
          ${group.map(c => createCardHTML(c, false, false)).join('')}
        </div>
      `).join('');
    } else {
      myMeldsBox.style.display = 'none';
    }
  }

  if (opponentMeldsBox) {
    if (oppEntries.length > 0) {
      opponentMeldsBox.style.display = 'block';
      if (opponentMeldsLabel) {
        opponentMeldsLabel.style.display = 'block';
        const oppDisplayName = (state.opponents && state.opponents.length > 1)
          ? 'ተቃራኒዎች'
          : (state.opponent ? state.opponent.name : 'ተቃራኒ');
        opponentMeldsLabel.innerHTML = `<span style="color: #fde68a; font-weight: 800;">👤 ${oppDisplayName} (${oppEntries.length})</span>`;
      }
      opponentMeldsContainer.innerHTML = oppEntries.map(({ ownerId, meldIdx, group }) => `
        <div class="table-meld-group" data-owner="${ownerId}" data-meld-idx="${meldIdx}" title="ካርታ ምረጥና እዚህ ላይ ገቢ አድርግ">
          ${group.map(c => createCardHTML(c, false, false)).join('')}
        </div>
      `).join('');
    } else {
      opponentMeldsBox.style.display = 'none';
    }
  }

  bindTableMeldClicks();
  refreshGebiEligibleHighlights();
  if (lastGebiFlashTarget && Date.now() - lastGebiFlashTarget.at < 3500) {
    const flashEl = tableMeldsArea.querySelector(`.table-meld-group[data-owner="${lastGebiFlashTarget.ownerId}"][data-meld-idx="${lastGebiFlashTarget.meldIndex}"]`);
    if (flashEl) {
      flashEl.classList.add('gebi-flash');
      try { flashEl.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
      setTimeout(() => flashEl.classList.remove('gebi-flash'), 1600);
    }
    lastGebiFlashTarget = null;
  }
}

function bindTableMeldClicks() {
  if (!tableMeldsArea) return;
  const allMeldEls = tableMeldsArea.querySelectorAll('.table-meld-group');
  allMeldEls.forEach(el => {
    el.addEventListener('click', () => {
      const targetOwnerId = el.getAttribute('data-owner');
      const meldIndex = parseInt(el.getAttribute('data-meld-idx'), 10);
      const selectedId = selectedCardId || (selectedCardsSet.size === 1 ? Array.from(selectedCardsSet)[0] : null);

      if (!selectedId) {
        showSortToast('👉 መጀመሪያ ከእጅህ ገቢ ማድረግ የምትፈልገውን ካርታ ምረጥ!');
        return;
      }

      if (!currentGameState || currentGameState.currentTurnPlayerId !== userId) {
        showSortToast('⚠️ የአንተ ተራ አይደለም!');
        return;
      }

      const card = currentGameState.myHand?.find(c => c.id === selectedId);
      if (!card) return;

      const melds = currentGameState.tableMelds?.[targetOwnerId];
      const targetMeld = melds?.[meldIndex];
      if (!targetMeld) return;

      // Check for GEBI attachment:
      if (isCardGebiToMeld(card, targetMeld, currentGameState.jokerRank, currentGameState.jokerSuits)) {
        playCardSound();
        socket.emit('attach_gebi_card', {
          roomId: currentRoomId,
          userId,
          targetOwnerId,
          meldIndex,
          cardId: card.id
        });
        selectedCardsSet.clear();
        selectedCardId = null;
        lastGebiFlashTarget = { ownerId: targetOwnerId, meldIndex, at: Date.now() };
        showSortToast(`📥 [ ${card.rank}${card.suit} ] ገቢ ተደረገ!`);
        return;
      }

      showSortToast(`⚠️ [ ${card.rank}${card.suit} ] ወደዚህ ቡድን ገቢ (GEBI) መሆን አይችልም!`);
    });
  });
}

// Mini card for table melds (smaller display)
function createMiniCardHTML(card) {
  const isFalse = card.isFalseJoker || card.rank === 'FALSE' || card.rank === 'JK';
  const isRed = card.suit === '♥' || card.suit === '♦' || (isFalse && card.color === 'red');
  const colorClass = isRed ? 'red' : 'black';

  if (isFalse) {
    const borderColor = isRed ? '#ef4444' : '#64748b';
    const textColor = isRed ? '#ef4444' : '#94a3b8';
    return `
      <div class="mini-card ${colorClass}" style="background: rgba(15, 23, 42, 0.95); border-color: ${borderColor}; min-width: 34px; text-align: center;">
        <span style="font-size: 8px; font-weight: 900; color: ${textColor}; letter-spacing: 0.5px;">FALSE</span>
      </div>
    `;
  }

  const isPrintedJoker = (card.rank === 'JOKER' || card.suit === '🃏' || card.suitName === 'joker') && !isFalse;
  if (isPrintedJoker) {
    return `
      <div class="mini-card ${colorClass}" style="padding: 1px; overflow: hidden; background: #ffffff; min-width: 32px; height: 44px; border: 1px solid rgba(0,0,0,0.2);">
        <img src="/images/${isRed ? 'joker_red.webp' : 'joker_black.webp'}" style="width: 100%; height: 100%; object-fit: cover; border-radius: 3px;" alt="Joker" />
      </div>
    `;
  }

  const isDesignatedJoker = card.isMainJoker || card.isJoker;
  const jokerBadge = isDesignatedJoker ? '⭐' : '';

  return `
    <div class="mini-card ${colorClass}">
      <span>${card.rank}${card.suit}</span>
      ${jokerBadge ? `<span class="mini-joker-badge">${jokerBadge}</span>` : ''}
    </div>
  `;
}

// Window resize listener to dynamically recalculate card fan geometry when viewport width meaningfully changes
let resizeTimer = null;
let _lastFanViewportWidth = typeof window !== 'undefined' ? window.innerWidth : 0;
window.addEventListener('resize', () => {
  const curW = window.innerWidth;
  if (Math.abs(curW - _lastFanViewportWidth) < 24) return;
  _lastFanViewportWidth = curW;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (currentGameState && currentGameState.myHand && currentGameState.status === 'PLAYING' && !isDealingInProgress) {
      renderPlayerHand(currentGameState.myHand);
    }
  }, 120);
});

