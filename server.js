// server.js
const fs = require('fs');
const path = require('path');

// Load local .env file if present (Render/VPS env vars still take precedence)
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && !process.env[key]) process.env[key] = val;
    }
  }
} catch (e) { }

const express = require('express');
const compression = require('compression');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const crypto = require('crypto');
const { randomUUID: uuidv4 } = crypto;

const GameRoom = require('./engine/gameRoom');
const { executeSmartBotTurn } = require('./engine/conquerBot');
const { SekaGameRoom, SekaBotPlayer } = require('./engine/SekaGameRoom');
const { DamaGameRoom, DamaBotPlayer } = require('./engine/DamaGameRoom');
const walletManager = require('./engine/walletManager');
const depositManager = require('./engine/depositManager');
const withdrawManager = require('./engine/withdrawManager');
const { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } = require('./engine/supabaseClient');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const server = http.createServer(app);

const EXPLICIT_ALLOWED_ORIGINS = new Set(
  String(process.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);
function isAllowedOrigin(origin, reqHost) {
  if (!origin) return true;
  if (EXPLICIT_ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const u = new URL(origin);
    if (reqHost && u.host === reqHost) return true;
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return true;
    if (u.hostname === 'web.telegram.org' || u.hostname.endsWith('.telegram.org')) return true;
  } catch (e) { }
  return false;
}

const io = new Server(server, {
  perMessageDeflate: { threshold: 512 },
  allowRequest: (req, callback) => {
    callback(null, isAllowedOrigin(req.headers.origin, req.headers.host));
  }
});

const SESSION_SECRET = (process.env.SESSION_SECRET || '').trim() || (() => {
  console.warn('[SECURITY WARNING] SESSION_SECRET not set in env; generating ephemeral runtime secret.');
  return crypto.randomBytes(32).toString('hex');
})();

function safeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, 'utf8');
  const bb = Buffer.from(sb, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function signAuthToken(sub, role = 'user', ttlMs = 30 * 24 * 60 * 60 * 1000) {
  const payload = { sub: String(sub), role, exp: Date.now() + ttlMs };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyAuthToken(token, expectedRole) {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!encoded || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  if (!safeEqual(sig, expectedSig)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || !payload.sub || !Number.isFinite(payload.exp) || Date.now() > payload.exp) return null;
    if (expectedRole && payload.role !== expectedRole) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

function extractUserToken(req) {
  const auth = req.headers && req.headers['authorization'];
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  if (req.headers && req.headers['x-auth-token']) return String(req.headers['x-auth-token']).trim();
  if (req.body && req.body.authToken) return String(req.body.authToken).trim();
  if (req.query && req.query.authToken) return String(req.query.authToken).trim();
  return '';
}

function requireUserAuth(req, res, expectedUserId) {
  const tok = extractUserToken(req);
  const payload = verifyAuthToken(tok, 'user');
  if (!payload || (expectedUserId && payload.sub !== String(expectedUserId))) {
    res.status(401).json({
      success: false,
      authRequired: true,
      message: '🔐 እባክዎ መጀመሪያ ይግቡ (Session expired)'
    });
    return null;
  }
  return payload;
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});
app.use(cors((req, cb) => {
  cb(null, {
    origin: isAllowedOrigin(req.headers.origin, req.headers.host),
    credentials: true
  });
}));
app.use(compression({ threshold: 512 }));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  lastModified: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (filePath.includes(`${path.sep}images${path.sep}`) || filePath.includes('/images/')) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  }
}));

// Simple in-memory rate limiter for auth & financial endpoints
const _rateBuckets = new Map();
function rateLimit(maxReq = 20, windowMs = 60000) {
  return (req, res, next) => {
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const key = `${req.path}:${ip}`;
    const now = Date.now();
    let bucket = _rateBuckets.get(key);
    if (!bucket || now - bucket.start > windowMs) {
      bucket = { count: 1, start: now };
      _rateBuckets.set(key, bucket);
      return next();
    }
    bucket.count += 1;
    if (bucket.count > maxReq) {
      return res.status(429).json({ success: false, message: '⏳ በጣም ብዙ ሙከራዎች ተደርገዋል፤ እባክዎ ትንሽ ቆይተው ይሞክሩ።' });
    }
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  _rateBuckets.forEach((b, k) => {
    if (now - b.start > 120000) _rateBuckets.delete(k);
  });
}, 120000);

function isSocketOwner(socket, room, userId) {
  if (!room || !userId) return false;
  if (!room.isFreeBot && room.stakeAmount > 0 && socket.verifiedUserId !== userId) return false;
  const pInfo = socketPlayerMap.get(socket.id);
  if (pInfo && pInfo.userId && pInfo.userId !== userId) return false;
  const p = room.players && room.players.find(pl => pl && pl.id === userId);
  if (!p) return false;
  if (p.socketId && p.socketId !== socket.id) {
    const oldSock = io.sockets.sockets.get(p.socketId);
    const canRebind = (!room.isFreeBot && socket.verifiedUserId === userId) || (!oldSock || !oldSock.connected);
    if (!canRebind) return false;
    p.socketId = socket.id;
    if (room.creator && room.creator.id === userId) room.creator.socketId = socket.id;
    if (room.joiner && room.joiner.id === userId) room.joiner.socketId = socket.id;
    socket.join(room.roomId);
  }
  return true;
}

// In-memory rooms: { roomId: GameRoom }
const rooms = new Map();
// In-memory Seka rooms: { roomId: SekaGameRoom }
const sekaRooms = new Map();
// In-memory Dama rooms: { roomId: DamaGameRoom }
const damaRooms = new Map();
// Socket to player map: { socketId: { userId, roomId, gameType } }
const socketPlayerMap = new Map();

// Prevent transient async errors (e.g. Supabase network hiccups) from crashing the server
process.on('unhandledRejection', (reason) => {
  console.error('[UnhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[UncaughtException]', err);
});

// Maintenance mode state (toggled from Admin Panel to block user access during errors/updates)
const MAINTENANCE_FILE = path.join(__dirname, 'data', 'maintenance.json');
let maintenanceState = { enabled: false, mode: 'maintenance', message: '', updatedAt: null };
try {
  if (fs.existsSync(MAINTENANCE_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(MAINTENANCE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      maintenanceState = {
        enabled: !!parsed.enabled,
        mode: parsed.mode === 'update' ? 'update' : 'maintenance',
        message: typeof parsed.message === 'string' ? parsed.message : '',
        updatedAt: parsed.updatedAt || null
      };
    }
  }
} catch (e) { }

function getMaintenancePayload() {
  const mode = maintenanceState.mode === 'update' ? 'update' : 'maintenance';
  const defaultTitle = mode === 'update'
    ? '🔄 የሲስተም ማሻሻያ ላይ ነው (System Update)'
    : '🛠️ ሲስተሙ በጥገና ላይ ነው (Under Maintenance)';
  const defaultMsg = mode === 'update'
    ? 'የሲስተም ማሻሻያ እየተደረገ ስለሆነ እባክዎ ትንሽ ይጠብቁ — ማሻሻያው እንዳለቀ ወዲያውኑ ይከፈታል።'
    : 'ጊዜያዊ የጥገና ሥራ እየተሰራ ነው — ችግሩ እስኪፈታ ድረስ እባክዎ ትንሽ ይጠብቁ።';
  return {
    enabled: !!maintenanceState.enabled,
    mode,
    customMessage: maintenanceState.message || '',
    title: defaultTitle,
    message: (maintenanceState.message && maintenanceState.message.trim()) ? maintenanceState.message.trim() : defaultMsg,
    updatedAt: maintenanceState.updatedAt || null
  };
}

function saveMaintenanceState() {
  try {
    fs.writeFileSync(MAINTENANCE_FILE, JSON.stringify(maintenanceState, null, 2), 'utf8');
  } catch (e) { }
}

function rejectIfMaintenance(socket) {
  if (!maintenanceState.enabled) return false;
  const payload = getMaintenancePayload();
  if (socket) {
    socket.emit('maintenance_status', payload);
    socket.emit('error_msg', `${payload.title} — ${payload.message}`);
  }
  return true;
}

// Health check endpoint for Render
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, uptime: process.uptime() });
});

app.get('/api/maintenance/status', (req, res) => {
  res.json(getMaintenancePayload());
});

// Supabase config endpoint (for frontend — anon key only)
app.get('/api/config/supabase', (req, res) => {
  res.json({ url: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY });
});

// REST API for Wallet (requires authenticated user token matching :userId)
app.get('/api/wallet/:userId', async (req, res) => {
  const uid = req.params.userId;
  if (!requireUserAuth(req, res, uid)) return;
  const wallet = (await walletManager.findRegisteredUser(uid)) || walletManager.peekWallet(uid) || {
    id: uid,
    name: '',
    phone: '',
    balance: 0,
    locked: 0,
    transactions: []
  };
  res.json(wallet);
});

const _inFlightDepositTxns = new Set();
const _inFlightWithdrawUsers = new Set();

app.post('/api/wallet/deposit', rateLimit(15, 60000), async (req, res) => {
  if (maintenanceState.enabled) {
    const m = getMaintenancePayload();
    return res.status(503).json({ success: false, maintenance: true, message: `${m.title} — ${m.message}` });
  }
  const { userId, amount, method, transactionId } = req.body;
  if (!userId || !requireUserAuth(req, res, userId)) return;
  const num = Number(amount);
  if (!userId || !Number.isFinite(num) || !Number.isInteger(num) || num < 10 || num > 100000) {
    return res.status(400).json({ success: false, message: 'እባክዎ ትክክለኛ የገንዘብ መጠን ያስገቡ (ከ 10 እስከ 100,000 ETB ሙሉ ቁጥር)' });
  }
  if (!transactionId || transactionId.trim().length < 4) {
    return res.status(400).json({ success: false, message: 'እባክዎ Transaction ID ያስገቡ (ቢያንስ 4 ፊደል)' });
  }

  const methodName = method || 'telebirr';
  let txnTrimmed = transactionId.trim();
  if (methodName === 'telebirr') {
    const urlMatch = txnTrimmed.match(/transactioninfo\.ethiotelecom\.et\/receipt\/([A-Za-z0-9]+)/i);
    if (urlMatch && urlMatch[1]) {
      txnTrimmed = urlMatch[1].trim().toUpperCase();
    } else {
      txnTrimmed = txnTrimmed.toUpperCase();
    }
  }

  const txnKey = txnTrimmed.toLowerCase();
  if (_inFlightDepositTxns.has(txnKey)) {
    return res.status(409).json({
      success: false,
      message: `⚠️ ይህ Transaction ID (${txnTrimmed}) በመመዝገብ ላይ ነው፤ እባክዎ ትንሽ ይጠብቁ።`
    });
  }
  _inFlightDepositTxns.add(txnKey);

  try {
    // Strict duplicate check (local + Supabase) for both PENDING and APPROVED deposits
    if (await depositManager.isDuplicateTxnAsync(txnTrimmed)) {
      return res.status(400).json({
        success: false,
        message: `⚠️ ይህ Transaction ID (${txnTrimmed}) ቀድሞ ገብቷል! ተደጋጋሚ Transaction ID መጠቀም አይቻልም።`
      });
    }

    // Lookup user name & phone for admin visibility
    const userWallet = await walletManager.getWalletAsync(userId);
    const userName = (userWallet && userWallet.name) ? userWallet.name : '';
    const userPhone = (userWallet && userWallet.phone) ? userWallet.phone : '';

    // Create PENDING deposit for admin review
    const deposit = await depositManager.createDeposit({
      userId,
      userName,
      userPhone,
      amount: num,
      method: methodName,
      transactionId: txnTrimmed
    });

    // Notify admins listening via socket
    emitToAdmins('new_deposit_request', deposit);

    res.json({
      success: true,
      status: 'PENDING',
      deposit,
      message: `📋 ${num} ETB deposit ጥያቄ ተልኳል! Transaction ID: ${txnTrimmed}`
    });
  } catch (err) {
    console.error('[Deposit] Error:', err.message);
    res.status(400).json({ success: false, message: err.message || 'ስህተት ተከስቷል፤ እባክዎ እንደገና ይሞክሩ' });
  } finally {
    _inFlightDepositTxns.delete(txnKey);
  }
});

// Get user's deposit history
app.get('/api/wallet/deposits/:userId', (req, res) => {
  if (!requireUserAuth(req, res, req.params.userId)) return;
  try {
    const list = depositManager.getUserDeposits(req.params.userId);
    res.json({ success: true, deposits: list });
  } catch (err) {
    res.json({ success: true, deposits: [] });
  }
});

// Submit a Withdraw Request (locks balance immediately until admin approves/rejects)
const MIN_WITHDRAW_ETB = 100;
app.post('/api/wallet/withdraw', rateLimit(10, 60000), async (req, res) => {
  if (maintenanceState.enabled) {
    const m = getMaintenancePayload();
    return res.status(503).json({ success: false, maintenance: true, message: `${m.title} — ${m.message}` });
  }
  const { userId, amount, method, accountNumber, accountName } = req.body;
  if (!userId || !requireUserAuth(req, res, userId)) return;
  const num = Number(amount);
  if (!userId || !Number.isFinite(num) || !Number.isInteger(num) || num < MIN_WITHDRAW_ETB || num > 50000) {
    return res.status(400).json({
      success: false,
      message: `ዝቅተኛው የማውጫ መጠን ${MIN_WITHDRAW_ETB} ETB ነው (ከ ${MIN_WITHDRAW_ETB} እስከ 50,000 ETB ሙሉ ቁጥር)`
    });
  }
  const cleanMethod = method === 'cbe' ? 'cbe' : 'telebirr';
  const cleanAcc = String(accountNumber || '').trim();
  const cleanAccName = String(accountName || '').trim();
  if (cleanMethod === 'telebirr' && cleanAcc.length < 9) {
    return res.status(400).json({ success: false, message: 'እባክዎ ትክክለኛ የቴሌብር ስልክ ቁጥር ያስገቡ' });
  }
  if (cleanAcc.length < 6) {
    return res.status(400).json({ success: false, message: 'እባክዎ ትክክለኛ ስልክ ቁጥር ወይም የCBE አካውንት ቁጥር ያስገቡ' });
  }
  if (cleanAccName.length < 2) {
    return res.status(400).json({ success: false, message: 'እባክዎ የአካውንት/ስልክ ባለቤት ሙሉ ስም ያስገቡ (ግድ ነው)' });
  }

  const userKey = String(userId);
  if (_inFlightWithdrawUsers.has(userKey)) {
    return res.status(409).json({ success: false, message: '⏳ የWithdraw ጥያቄዎ በመስተናገድ ላይ ነው፤ እባክዎ ትንሽ ይጠብቁ።' });
  }
  _inFlightWithdrawUsers.add(userKey);

  try {
    // Sync wallet from DB first so balance is accurate even after server restart, and verify user is registered
    const loadedWallet = await walletManager.getWalletAsync(userId);
    if (!loadedWallet || !loadedWallet.phone || walletManager._isBot(userId)) {
      return res.status(403).json({ success: false, message: '⚠️ ገንዘብ ለማውጣት የተመዘገበ አካውንት ያስፈልጋል!' });
    }

    // Re-check balance & lock synchronously after await to prevent concurrent double-withdraw race
    const lockRes = walletManager.lockForWithdraw(userId, num);
    if (!lockRes.success) {
      return res.status(400).json({ success: false, message: lockRes.message || 'በቂ ሂሳብ የለዎትም' });
    }

    const userWallet = lockRes.wallet;
    let withdraw;
    try {
      withdraw = await withdrawManager.createWithdraw({
        userId,
        userName: (userWallet && userWallet.name) ? userWallet.name : '',
        userPhone: (userWallet && userWallet.phone) ? userWallet.phone : '',
        amount: num,
        method: cleanMethod,
        accountNumber: cleanAcc,
        accountName: cleanAccName
      });
    } catch (createErr) {
      // Refund if creating the withdraw record fails
      walletManager.refundWithdraw(userId, num);
      throw createErr;
    }

    broadcastWallet(userId);
    emitToAdmins('new_withdraw_request', withdraw);

    res.json({
      success: true,
      withdraw,
      wallet: userWallet,
      message: `✅ የ ${num.toLocaleString()} ETB Withdraw ጥያቄዎ ተልኳል! Admin ካረጋገጠ በኋላ ብርዎ ይላክልዎታል።`
    });
  } catch (err) {
    console.error('[Withdraw] Error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  } finally {
    _inFlightWithdrawUsers.delete(userKey);
  }
});

// Get user's withdraw history
app.get('/api/wallet/withdrawals/:userId', async (req, res) => {
  if (!requireUserAuth(req, res, req.params.userId)) return;
  try {
    await withdrawManager.refreshFromSupabase();
    const list = withdrawManager.getUserWithdrawals(req.params.userId);
    res.json({ success: true, withdrawals: list });
  } catch (err) {
    res.json({ success: true, withdrawals: [] });
  }
});

const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();
if (!ADMIN_USERNAME || !ADMIN_PASSWORD) {
  console.warn('[SECURITY WARNING] ADMIN_USERNAME or ADMIN_PASSWORD not set in env.');
}

// Helper: check signed admin token
function isAdminAuthorized(key) {
  return !!verifyAuthToken(String(key || ''), 'admin');
}

// Admin: Login endpoint (validates username & password against env and issues signed token)
app.post('/api/admin/login', rateLimit(10, 60000), (req, res) => {
  const { username, password } = req.body || {};
  const u = (username || '').trim();
  const p = (password || '').trim();
  if (
    ADMIN_USERNAME && ADMIN_PASSWORD &&
    safeEqual(u, ADMIN_USERNAME) &&
    safeEqual(p, ADMIN_PASSWORD)
  ) {
    return res.json({
      success: true,
      adminKey: signAuthToken(u, 'admin', 12 * 60 * 60 * 1000),
      username: u
    });
  }
  return res.status(401).json({ success: false, message: 'Invalid admin username or password' });
});

// Admin: Direct Credit / Deposit to a user without pending request
app.post('/api/admin/user/credit', async (req, res) => {
  const { userId, amount, adminKey, note } = req.body;
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized. Invalid admin key.' });
  }
  const num = Number(amount);
  if (!userId || !Number.isFinite(num) || !Number.isInteger(num) || num < 1 || num > 100000) {
    return res.status(400).json({ success: false, message: 'እባክዎ ትክክለኛ የብር መጠን ያስገቡ (1 - 100,000 ETB ሙሉ ቁጥር)' });
  }

  try {
    const loaded = await walletManager.getWalletAsync(userId);
    if (!loaded || walletManager._isBot(userId)) {
      return res.status(404).json({ success: false, message: 'ተጫዋቹ አልተገኘም' });
    }

    const wallet = walletManager.deposit(userId, num);
    await walletManager._flushPendingSaves(userId);
    const txnId = 'ADMIN_' + Date.now().toString().slice(-6);
    const deposit = await depositManager.createDeposit({
      userId,
      userName: loaded.name || '',
      userPhone: loaded.phone || '',
      amount: num,
      method: 'admin',
      transactionId: txnId
    });
    await depositManager.approveDeposit(deposit.id, (note || '').trim() || 'Direct credit by Admin');

    broadcastWallet(userId);
    emitToUser(userId, `deposit_approved_${userId}`, { amount: num, transactionId: txnId, depositId: deposit.id });
    emitToAdmins('deposit_status_changed', { id: deposit.id, status: 'APPROVED' });

    res.json({ success: true, wallet, deposit });
  } catch (err) {
    console.error('[Admin Credit] Error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// Admin: Direct Debit / Deduct balance from a user
app.post('/api/admin/user/debit', async (req, res) => {
  const { userId, amount, adminKey, note } = req.body;
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized. Invalid admin key.' });
  }
  const num = Number(amount);
  if (!userId || !Number.isFinite(num) || !Number.isInteger(num) || num < 1 || num > 100000) {
    return res.status(400).json({ success: false, message: 'እባክዎ ትክክለኛ የብር መጠን ያስገቡ (1 - 100,000 ETB ሙሉ ቁጥር)' });
  }

  try {
    const loaded = await walletManager.getWalletAsync(userId);
    if (!loaded || walletManager._isBot(userId)) {
      return res.status(404).json({ success: false, message: 'ተጫዋቹ አልተገኘም' });
    }
    if ((Number(loaded.balance) || 0) < num) {
      return res.status(400).json({
        success: false,
        message: `⚠️ የተጫዋቹ ሂሳብ (${Number(loaded.balance || 0).toLocaleString()} ETB) ከ ${num.toLocaleString()} ETB ያነሰ ነው!`
      });
    }

    const adminNote = (note && String(note).trim()) || 'Admin debit';
    const resWithdraw = walletManager.withdraw(userId, num, { adminNote });
    if (!resWithdraw || !resWithdraw.success) {
      return res.status(400).json({ success: false, message: (resWithdraw && resWithdraw.message) || 'በቂ ሂሳብ የለም' });
    }
    await walletManager._flushPendingSaves(userId);

    broadcastWallet(userId);

    res.json({ success: true, wallet: resWithdraw.wallet });
  } catch (err) {
    console.error('[Admin Debit] Error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// Admin: Live playing & waiting rooms (including Free Bot games)
app.get('/api/admin/live-players', (req, res) => {
  const adminKey = req.query.adminKey || req.headers['x-admin-key'];
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized' });
  }
  const data = getOnlinePlayersData(true);
  const waitingRooms = [];
  rooms.forEach((r) => {
    if (r && r.status === 'WAITING') {
      waitingRooms.push({
        roomId: r.roomId,
        gameType: 'CONQUER',
        stakeAmount: r.stakeAmount || 0,
        players: (r.players || []).map(p => ({ name: p.name || 'Player', isBot: false }))
      });
    }
  });
  sekaRooms.forEach((r) => {
    if (r && r.status === 'WAITING') {
      waitingRooms.push({
        roomId: r.roomId,
        gameType: 'SEKA',
        stakeAmount: r.stakeAmount || 0,
        players: (r.players || []).map(p => ({ name: p.name || 'Player', isBot: false }))
      });
    }
  });
  damaRooms.forEach((r) => {
    if (r && r.status === 'WAITING') {
      waitingRooms.push({
        roomId: r.roomId,
        gameType: 'DAMA',
        stakeAmount: r.stakeAmount || 0,
        players: (r.players || []).map(p => ({ name: p.name || 'Player', isBot: false }))
      });
    }
  });
  const playingRooms = data.playingRooms || [];
  const botGamesCount = playingRooms.filter(r => r.isBot).length;
  const realGamesCount = playingRooms.length - botGamesCount;

  // Build deduplicated list of currently connected online users with their names & live activity
  const onlineUsersMap = new Map();
  const userRoomActivity = new Map();
  const trackMapActivity = (roomMap, gameLabel) => {
    roomMap.forEach((r) => {
      if (!r) return;
      const isPlaying = r.status === 'PLAYING' || r.status === 'CUTTING_JOKER';
      const isWaiting = r.status === 'WAITING';
      if (!isPlaying && !isWaiting) return;
      (r.players || []).forEach((p) => {
        if (!p || !p.id || p.isBot || String(p.id).startsWith('bot_')) return;
        userRoomActivity.set(p.id, {
          activity: isPlaying ? `🎮 በጨዋታ ላይ (${gameLabel})` : `⏳ ተጋጣሚ እየጠበቀ (${gameLabel})`,
          priority: isPlaying ? 3 : 2
        });
      });
    });
  };
  trackMapActivity(rooms, 'ኮንከር');
  trackMapActivity(sekaRooms, 'ሴካ');
  trackMapActivity(damaRooms, 'ዳማ');

  socketPlayerMap.forEach((pInfo, sId) => {
    if (!pInfo || !pInfo.userId) return;
    const sock = io.sockets.sockets.get(sId);
    if (!sock || !sock.connected) return;
    if (onlineUsersMap.has(pInfo.userId)) return;

    const w = walletManager.peekWallet(pInfo.userId);
    const displayName = (w && w.name) || pInfo.name || '';
    const phone = (w && w.phone) || pInfo.phone || '';
    const isRegistered = !!(w && (w.phone || w.name));
    const act = userRoomActivity.get(pInfo.userId) || { activity: '🟢 ሎቢ ላይ', priority: 1 };
    onlineUsersMap.set(pInfo.userId, {
      userId: pInfo.userId,
      name: displayName || 'እንግዳ (ያልተመዘገበ)',
      phone,
      isRegistered,
      activity: act.activity,
      priority: act.priority
    });
  });

  const onlineUsers = Array.from(onlineUsersMap.values()).sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (a.isRegistered !== b.isRegistered) return a.isRegistered ? -1 : 1;
    return String(a.name).localeCompare(String(b.name));
  });

  res.json({
    success: true,
    onlineCount: data.onlineCount,
    playingCount: data.playingCount,
    botGamesCount,
    realGamesCount,
    onlineUsers,
    playingRooms,
    waitingRooms
  });
});

// Admin: List pending deposits
// Admin: Get & Toggle Maintenance / System Update mode
app.get('/api/admin/maintenance', (req, res) => {
  const adminKey = req.query.adminKey || req.headers['x-admin-key'];
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized' });
  }
  res.json({ success: true, ...getMaintenancePayload() });
});

app.post('/api/admin/maintenance', (req, res) => {
  const { adminKey, enabled, mode, message } = req.body || {};
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized' });
  }
  maintenanceState = {
    enabled: !!enabled,
    mode: mode === 'update' ? 'update' : 'maintenance',
    message: typeof message === 'string' ? message.slice(0, 300) : maintenanceState.message,
    updatedAt: new Date().toISOString()
  };
  saveMaintenanceState();
  const payload = getMaintenancePayload();
  io.emit('maintenance_status', payload);
  res.json({ success: true, ...payload });
});

// Admin: Get all registered users and their balances
app.get('/api/admin/users', async (req, res) => {
  const adminKey = req.query.adminKey || req.headers['x-admin-key'];
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized' });
  }
  try {
    const users = await walletManager.getAllUsersForAdmin();
    res.json({ success: true, users });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

const REVENUE_AUTH_EMAIL = (process.env.REVENUE_AUTH_EMAIL || '').trim().toLowerCase();
const REVENUE_AUTH_PASS = (process.env.REVENUE_AUTH_PASS || '').trim();
if (!REVENUE_AUTH_EMAIL || !REVENUE_AUTH_PASS) {
  console.warn('[SECURITY WARNING] REVENUE_AUTH_EMAIL or REVENUE_AUTH_PASS not set in env.');
}

function isRevenueAuthorized(key) {
  return !!verifyAuthToken(String(key || ''), 'revenue');
}

// Revenue Panel: Dedicated separate login inside Admin (rate-limited)
app.post('/api/admin/revenue/login', rateLimit(10, 60000), (req, res) => {
  const { adminKey, email, password } = req.body || {};
  const headerAdminKey = req.headers && req.headers['x-admin-key'];
  if (!isAdminAuthorized(adminKey || headerAdminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized' });
  }
  const e = String(email || '').trim().toLowerCase();
  const p = String(password || '').trim();
  if (REVENUE_AUTH_EMAIL && REVENUE_AUTH_PASS && safeEqual(e, REVENUE_AUTH_EMAIL) && safeEqual(p, REVENUE_AUTH_PASS)) {
    return res.json({
      success: true,
      revenueKey: signAuthToken(e, 'revenue', 2 * 60 * 60 * 1000)
    });
  }
  return res.status(401).json({ success: false, message: 'የተሳሳተ Email ወይም Password ነው! እባክዎ እንደገና ይሞክሩ።' });
});

async function getApprovedDepositsSummary() {
  if (depositManager.hasSupabaseTable !== false) {
    try {
      let total = 0;
      let count = 0;
      const pageSize = 1000;
      for (let page = 0; page < 50; page++) {
        const from = page * pageSize;
        const to = from + pageSize - 1;
        const { data, error } = await supabase
          .from('deposits')
          .select('amount')
          .eq('status', 'APPROVED')
          .range(from, to);
        if (error) throw error;
        if (!Array.isArray(data) || data.length === 0) break;
        for (const r of data) {
          total += Number(r.amount) || 0;
          count += 1;
        }
        if (data.length < pageSize) break;
      }
      return { approvedDepositsTotal: total, approvedDepositsCount: count };
    } catch (e) { }
  }
  const approved = depositManager.getAllDeposits(100000).filter(d => d && d.status === 'APPROVED');
  return {
    approvedDepositsTotal: approved.reduce((sum, d) => sum + (Number(d.amount) || 0), 0),
    approvedDepositsCount: approved.length
  };
}

// Admin: System Commission / Rake Revenue Report (Total + Daily in EAT UTC+3, requires Revenue Login)
app.get('/api/admin/revenue', async (req, res) => {
  const adminKey = req.query.adminKey || req.headers['x-admin-key'];
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized' });
  }
  const revenueKey = req.query.revenueKey || req.headers['x-revenue-key'];
  if (!isRevenueAuthorized(revenueKey)) {
    return res.status(403).json({ success: false, revenueAuthRequired: true, message: 'Revenue login required' });
  }
  try {
    const [report, depSummary] = await Promise.all([
      walletManager.getAdminRevenueReport(),
      getApprovedDepositsSummary()
    ]);
    res.json({ success: true, ...report, ...depSummary });
  } catch (err) {
    console.error('[Admin Revenue] Error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/admin/deposits/pending', (req, res) => {
  const adminKey = req.query.adminKey || req.headers['x-admin-key'];
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized. Invalid admin key.' });
  }
  const pending = depositManager.getPendingDeposits();
  res.json({ success: true, deposits: pending });
});

// Admin: List all deposits (history)
app.get('/api/admin/deposits/all', (req, res) => {
  const adminKey = req.query.adminKey || req.headers['x-admin-key'];
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized. Invalid admin key.' });
  }
  const all = depositManager.getAllDeposits(1000);
  res.json({ success: true, deposits: all });
});

// Admin: Approve a deposit (credits user balance)
app.post('/api/admin/deposit/approve', async (req, res) => {
  const { depositId, adminKey, note } = req.body;
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized. Invalid admin key.' });
  }

  try {
    const deposit = await depositManager.approveDeposit(depositId, note);
    // Load fresh wallet from Supabase first so existing balance is never overwritten
    await walletManager.getWalletAsync(deposit.userId);
    // Credit the user's wallet
    const wallet = walletManager.deposit(deposit.userId, deposit.amount);
    await walletManager._flushPendingSaves(deposit.userId);

    // Notify user via socket
    broadcastWallet(deposit.userId);
    emitToUser(deposit.userId, `deposit_approved_${deposit.userId}`, {
      amount: deposit.amount,
      transactionId: deposit.transactionId,
      depositId: deposit.id
    });
    // Notify admin panel
    emitToAdmins('deposit_status_changed', { id: deposit.id, status: 'APPROVED' });

    res.json({ success: true, deposit, wallet });
  } catch (err) {
    console.error('[Admin Approve] Error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// Admin: Reject a deposit
app.post('/api/admin/deposit/reject', async (req, res) => {
  const { depositId, adminKey, reason } = req.body;
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized. Invalid admin key.' });
  }

  try {
    const deposit = await depositManager.rejectDeposit(depositId, reason || 'Transaction ID አልተገኘም / ትክክል አይደለም');

    // Notify user via socket
    emitToUser(deposit.userId, `deposit_rejected_${deposit.userId}`, {
      depositId: deposit.id,
      transactionId: deposit.transactionId,
      reason: deposit.adminNote
    });
    // Notify admin panel
    emitToAdmins('deposit_status_changed', { id: deposit.id, status: 'REJECTED' });

    res.json({ success: true, deposit });
  } catch (err) {
    console.error('[Admin Reject] Error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// Admin: Mark all pending deposits as APPROVED without crediting balance (fix after redeploy)
app.post('/api/admin/deposits/mark-all-approved', async (req, res) => {
  const { adminKey } = req.body;
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized.' });
  }
  try {
    const results = await depositManager.markAllPendingApproved();
    emitToAdmins('deposit_status_changed', { bulk: true });
    res.json({ success: true, count: results.length, deposits: results });
  } catch (err) {
    console.error('[Admin MarkAllApproved] Error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// Admin: List all withdrawals
app.get('/api/admin/withdrawals/all', async (req, res) => {
  const adminKey = req.query.adminKey || req.headers['x-admin-key'];
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized. Invalid admin key.' });
  }
  await withdrawManager.refreshFromSupabase();
  const all = withdrawManager.getAllWithdrawals(1000);
  res.json({ success: true, withdrawals: all });
});

// Admin: Mark all pending withdrawals as APPROVED without double-processing
app.post('/api/admin/withdrawals/mark-all-approved', async (req, res) => {
  const { adminKey } = req.body;
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized.' });
  }
  try {
    const results = await withdrawManager.markAllPendingApproved();
    emitToAdmins('withdraw_status_changed', { bulk: true });
    res.json({ success: true, count: results.length, withdrawals: results });
  } catch (err) {
    console.error('[Admin MarkAllWithdrawsApproved] Error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// Admin: Approve a withdraw (finalizes locked balance after payout)
app.post('/api/admin/withdraw/approve', async (req, res) => {
  const { withdrawId, adminKey, payoutTxnId, note } = req.body;
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized. Invalid admin key.' });
  }

  try {
    const w = await withdrawManager.approveWithdraw(withdrawId, payoutTxnId, note);
    await walletManager.getWalletAsync(w.userId);
    const wallet = walletManager.completeWithdraw(w.userId, w.amount, w.method, w.accountNumber);
    await walletManager._flushPendingSaves(w.userId);

    broadcastWallet(w.userId);
    emitToUser(w.userId, `withdraw_approved_${w.userId}`, {
      withdrawId: w.id,
      amount: w.amount,
      method: w.method,
      accountNumber: w.accountNumber,
      payoutTxnId: w.payoutTxnId
    });
    emitToAdmins('withdraw_status_changed', { id: w.id, status: 'APPROVED' });

    res.json({ success: true, withdraw: w, wallet });
  } catch (err) {
    console.error('[Admin Withdraw Approve] Error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// Admin: Reject a withdraw (refunds locked amount back to user balance)
app.post('/api/admin/withdraw/reject', async (req, res) => {
  const { withdrawId, adminKey, reason } = req.body;
  if (!isAdminAuthorized(adminKey)) {
    return res.status(403).json({ success: false, message: 'Unauthorized. Invalid admin key.' });
  }

  try {
    const w = await withdrawManager.rejectWithdraw(withdrawId, reason || 'የተሰጠው መረጃ ትክክል አይደለም / አልተሳካም');
    await walletManager.getWalletAsync(w.userId);
    const wallet = walletManager.refundWithdraw(w.userId, w.amount);
    await walletManager._flushPendingSaves(w.userId);

    broadcastWallet(w.userId);
    emitToUser(w.userId, `withdraw_rejected_${w.userId}`, {
      withdrawId: w.id,
      amount: w.amount,
      reason: w.adminNote
    });
    emitToAdmins('withdraw_status_changed', { id: w.id, status: 'REJECTED' });

    res.json({ success: true, withdraw: w, wallet });
  } catch (err) {
    console.error('[Admin Withdraw Reject] Error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// Fast favicon response to prevent 404
app.get('/favicon.ico', (req, res) => res.status(204).end());

// REST API for User Registration & Profile
app.post('/api/user/register', rateLimit(10, 60000), async (req, res) => {
  const { name, phone, password } = req.body || {};
  const cleanPass = String(password || '').trim();
  if (cleanPass.length < 4) {
    return res.status(400).json({ success: false, message: 'የይለፍ ቃል ቢያንስ 4 ፊደል ወይም ቁጥር መሆን አለበት' });
  }
  try {
    const wallet = await walletManager.registerUser({
      name,
      phone,
      password: cleanPass
    });
    const token = signAuthToken(wallet.id, 'user');
    res.json({ success: true, wallet, token });
  } catch (err) {
    console.error('[User Register Error]:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// REST API for User Login (also supports Admin username/password redirect)
app.post('/api/user/login', rateLimit(15, 60000), async (req, res) => {
  const { phone, password } = req.body || {};
  const u = (phone || '').trim();
  const p = (password || '').trim();
  if (ADMIN_USERNAME && ADMIN_PASSWORD && safeEqual(u, ADMIN_USERNAME) && safeEqual(p, ADMIN_PASSWORD)) {
    return res.json({
      success: true,
      isAdmin: true,
      adminKey: signAuthToken(u, 'admin', 12 * 60 * 60 * 1000),
      redirectTo: '/admin.html'
    });
  }
  try {
    const wallet = await walletManager.loginUser({ phone, password });
    const token = signAuthToken(wallet.id, 'user');
    res.json({
      success: true,
      wallet,
      token,
      user: { id: wallet.id, name: wallet.name, phone: wallet.phone, balance: wallet.balance }
    });
  } catch (err) {
    console.error('[User Login Error]:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// ==========================================
// FORGOT PASSWORD VIA TELEGRAM BOT OTP (FREE & NO ADMIN)
// ==========================================
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
let telegramBotUsername = (process.env.TELEGRAM_BOT_USERNAME || 'ethiogamesbott').replace(/^@/, '').trim();
const TELEGRAM_LINKS_FILE = path.join(__dirname, 'data', 'telegram_links.json');

const _phoneToTelegramChat = new Map();
const _chatToPhone = new Map();
const _pendingResetByToken = new Map();
const _pendingResetByPhone = new Map();
const _chatPendingToken = new Map();
const _passwordResetOtps = new Map();

function _loadTelegramLinks() {
  try {
    if (fs.existsSync(TELEGRAM_LINKS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(TELEGRAM_LINKS_FILE, 'utf8'));
      const mapObj = (parsed && parsed.phoneToChat) || {};
      Object.entries(mapObj).forEach(([norm, chatId]) => {
        if (norm && chatId) {
          _phoneToTelegramChat.set(String(norm), String(chatId));
          _chatToPhone.set(String(chatId), String(norm));
        }
      });
    }
  } catch (e) { }
}
function _saveTelegramLinks() {
  try {
    const phoneToChat = {};
    _phoneToTelegramChat.forEach((chatId, norm) => {
      phoneToChat[norm] = chatId;
    });
    fs.writeFileSync(TELEGRAM_LINKS_FILE, JSON.stringify({ phoneToChat }, null, 2), 'utf8');
  } catch (e) { }
}
_loadTelegramLinks();

// Clean expired OTPs & reset challenges every minute
setInterval(() => {
  const now = Date.now();
  _pendingResetByToken.forEach((c, t) => { if (now > c.expiresAt) _pendingResetByToken.delete(t); });
  _pendingResetByPhone.forEach((c, p) => { if (now > c.expiresAt) _pendingResetByPhone.delete(p); });
  _passwordResetOtps.forEach((o, p) => { if (now > o.expiresAt) _passwordResetOtps.delete(p); });
}, 60 * 1000);

async function tgApiCall(method, body = {}) {
  if (!TELEGRAM_BOT_TOKEN) return null;
  try {
    const resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return await resp.json();
  } catch (e) {
    console.error(`[Telegram API ${method}] Error:`, e.message);
    return null;
  }
}

async function sendTelegramOtpMessage(chatId, otp, userName = '') {
  const greeting = userName ? `ሰላም ${String(userName).replace(/[<>&]/g, '')}!\n\n` : '';
  const text = `${greeting}🔑 የይለፍ ቃል መቀየሪያ OTP ኮድዎ፦\n\n<b><code>${otp}</code></b>\n\n⏳ ለ <b>5 ደቂቃ</b> ያገለግላል። ወደ ጨዋታው ተመልሰው ኮዱን ያስገቡ።\n⚠️ ይህን ኮድ ለማንም አያጋሩ!`;
  return await tgApiCall('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: { remove_keyboard: true }
  });
}

async function issuePasswordResetOtp(normPhone, userId, chatId, userName = '') {
  const otp = String(crypto.randomInt(100000, 1000000));
  _passwordResetOtps.set(normPhone, {
    otp,
    userId,
    expiresAt: Date.now() + 5 * 60 * 1000,
    attempts: 0
  });
  return await sendTelegramOtpMessage(chatId, otp, userName);
}

async function handleTelegramUpdate(update) {
  const msg = update && update.message;
  if (!msg || !msg.chat || !msg.chat.id) return;
  const chatId = String(msg.chat.id);

  if (msg.contact) {
    // Reject forwarded contacts so users can only verify their own Telegram SIM phone
    if (!msg.contact.user_id || !msg.from || String(msg.contact.user_id) !== String(msg.from.id)) {
      await tgApiCall('sendMessage', {
        chat_id: chatId,
        text: '❌ እባክዎ የራስዎን ስልክ ቁጥር ብቻ «📱 ስልክ ቁጥሬን አረጋግጥ» ቁልፍን ተጭነው ይላኩ!'
      });
      return;
    }

    const norm = walletManager._normPhone(msg.contact.phone_number || '');
    if (!norm) {
      await tgApiCall('sendMessage', {
        chat_id: chatId,
        text: '⚠️ ትክክለኛ የኢትዮጵያ ስልክ ቁጥር አልተገኘም (09... ወይም 07...)።'
      });
      return;
    }

    _phoneToTelegramChat.set(norm, chatId);
    _chatToPhone.set(chatId, norm);
    _saveTelegramLinks();

    const pendingTok = _chatPendingToken.get(chatId);
    const challenge = pendingTok ? _pendingResetByToken.get(pendingTok) : _pendingResetByPhone.get(norm);
    if (challenge && challenge.normPhone !== norm) {
      challenge.status = 'PHONE_MISMATCH';
      await tgApiCall('sendMessage', {
        chat_id: chatId,
        text: '⚠️ በ Telegram ያጋሩት ስልክ ቁጥር በገጹ ላይ ካስገቡት ስልክ ቁጥር ጋር አይመሳሰልም! እባክዎ በትክክለኛው ስልክ ቁጥር ይሞክሩ።',
        reply_markup: { remove_keyboard: true }
      });
      return;
    }

    const user = await walletManager.findUserByPhoneAsync(`0${norm}`);
    if (!user) {
      await tgApiCall('sendMessage', {
        chat_id: chatId,
        text: `⚠️ በዚህ ስልክ ቁጥር (0${norm}) የተመዘገበ አካውንት አልተገኘም። እባክዎ መጀመሪያ በጨዋታው ላይ ይመዝገቡ።`,
        reply_markup: { remove_keyboard: true }
      });
      return;
    }

    await issuePasswordResetOtp(norm, user.id, chatId, user.name);
    if (challenge) {
      challenge.status = 'OTP_SENT';
      _pendingResetByToken.delete(challenge.token);
      _pendingResetByPhone.delete(norm);
    }
    _chatPendingToken.delete(chatId);
    return;
  }

  const text = (msg.text || '').trim();
  if (text.startsWith('/start')) {
    const arg = text.split(/\s+/)[1] || '';
    if (arg.startsWith('fp_')) {
      const challenge = _pendingResetByToken.get(arg);
      if (!challenge || Date.now() > challenge.expiresAt) {
        await tgApiCall('sendMessage', {
          chat_id: chatId,
          text: '⏳ ይህ የ Password Reset ሊንክ ጊዜው አልፏል። እባክዎ ወደ ጨዋታው ተመልሰው «Forgot Password» እንደገና ይጫኑ።',
          reply_markup: { remove_keyboard: true }
        });
        return;
      }
      _chatPendingToken.set(chatId, arg);

      if (_chatToPhone.get(chatId) === challenge.normPhone) {
        await issuePasswordResetOtp(challenge.normPhone, challenge.userId, chatId, challenge.userName);
        challenge.status = 'OTP_SENT';
        _pendingResetByToken.delete(arg);
        _pendingResetByPhone.delete(challenge.normPhone);
        _chatPendingToken.delete(chatId);
        return;
      }
    }

    await tgApiCall('sendMessage', {
      chat_id: chatId,
      text: '🔐 የይለፍ ቃልዎን (Password) ለመቀየር ስልክ ቁጥርዎ የራስዎ መሆኑን ለማረጋገጥ ከታች ያለውን «📱 ስልክ ቁጥሬን አረጋግጥ (Share Phone)» ቁልፍ ይጫኑ፦',
      reply_markup: {
        keyboard: [[{ text: '📱 ስልክ ቁጥሬን አረጋግጥ (Share Phone)', request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true
      }
    });
  }
}

function startTelegramBotPolling() {
  if (!TELEGRAM_BOT_TOKEN) return;
  let offset = 0;
  let stopped = false;

  (async () => {
    const me = await tgApiCall('getMe');
    if (me && me.ok && me.result && me.result.username) {
      telegramBotUsername = me.result.username;
      console.log(`[TelegramOTP] Connected as @${telegramBotUsername}`);
    } else {
      console.warn('[TelegramOTP] Could not verify bot token via getMe');
    }

    while (!stopped) {
      try {
        const res = await tgApiCall('getUpdates', {
          offset,
          timeout: 25,
          allowed_updates: ['message']
        });
        if (res && res.ok && Array.isArray(res.result)) {
          for (const upd of res.result) {
            offset = Math.max(offset, upd.update_id + 1);
            await handleTelegramUpdate(upd);
          }
        } else if (res && res.error_code === 409) {
          console.warn('[TelegramOTP] Polling paused (webhook or another poller active; /api/telegram/webhook still handles updates).');
          stopped = true;
        } else {
          await new Promise(r => setTimeout(r, 3000));
        }
      } catch (e) {
        await new Promise(r => setTimeout(r, 4000));
      }
    }
  })();
}

const TELEGRAM_WEBHOOK_SECRET = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
app.post('/api/telegram/webhook', async (req, res) => {
  const headerSecret = req.headers && req.headers['x-telegram-bot-api-secret-token'];
  if (!TELEGRAM_WEBHOOK_SECRET || !safeEqual(headerSecret, TELEGRAM_WEBHOOK_SECRET)) {
    return res.status(403).json({ ok: false });
  }
  try {
    await handleTelegramUpdate(req.body);
  } catch (e) { }
  res.json({ ok: true });
});

app.get('/api/auth/forgot-password/config', (req, res) => {
  res.json({
    enabled: !!TELEGRAM_BOT_TOKEN,
    botUsername: telegramBotUsername
  });
});

app.post('/api/auth/forgot-password/start', rateLimit(8, 60000), async (req, res) => {
  const cleanPhone = ((req.body && req.body.phone) || '').trim();
  const norm = walletManager._normPhone(cleanPhone);
  if (!norm) {
    return res.status(400).json({ success: false, message: 'እባክዎ ትክክለኛ የኢትዮጵያ ስልክ ቁጥር ያስገቡ (ምሳሌ፡ 0912345678)' });
  }
  if (!TELEGRAM_BOT_TOKEN) {
    return res.status(503).json({
      success: false,
      botConfigured: false,
      botUsername: telegramBotUsername,
      message: '⚠️ የ Telegram OTP አገልግሎት ገና አልተገጠመም (TELEGRAM_BOT_TOKEN አልተሞላም)። እባክዎ አስተዳዳሪውን @' + telegramBotUsername + ' ላይ ያነጋግሩ።'
    });
  }

  try {
    const user = await walletManager.findUserByPhoneAsync(cleanPhone);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'በዚህ ስልክ ቁጥር የተመዘገበ አካውንት የለም!'
      });
    }

    const existingChatId = _phoneToTelegramChat.get(norm);
    if (existingChatId) {
      const sendRes = await issuePasswordResetOtp(norm, user.id, existingChatId, user.name);
      if (sendRes && sendRes.ok) {
        return res.json({
          success: true,
          otpSent: true,
          botUsername: telegramBotUsername,
          message: `✅ ባለ 6-አሃዝ OTP ኮድ ወደ Telegram (@${telegramBotUsername}) ተልኳል! ኮዱን ከታች ያስገቡ።`
        });
      }
      _phoneToTelegramChat.delete(norm);
      _chatToPhone.delete(existingChatId);
      _saveTelegramLinks();
    }

    const token = 'fp_' + crypto.randomBytes(8).toString('hex');
    const challenge = {
      token,
      normPhone: norm,
      userId: user.id,
      userName: user.name || '',
      status: 'PENDING',
      expiresAt: Date.now() + 10 * 60 * 1000
    };
    _pendingResetByToken.set(token, challenge);
    _pendingResetByPhone.set(norm, challenge);

    return res.json({
      success: true,
      otpSent: false,
      needsTelegramContact: true,
      token,
      botUsername: telegramBotUsername,
      botUrl: `https://t.me/${telegramBotUsername}?start=${token}`,
      message: '🤖 Telegram Bot ክፍተው «📱 ስልክ ቁጥሬን አረጋግጥ» ሲነኩ ባለ 6-አሃዝ OTP ኮድ ወዲያውኑ ይላክልዎታል።'
    });
  } catch (err) {
    console.error('[ForgotPassword Start] Error:', err.message);
    return res.status(500).json({ success: false, message: 'ስህተት ተከስቷል፤ እባክዎ እንደገና ይሞክሩ።' });
  }
});

app.get('/api/auth/forgot-password/status', (req, res) => {
  const token = String((req.query && req.query.token) || '').trim();
  const phone = String((req.query && req.query.phone) || '').trim();
  const norm = walletManager._normPhone(phone);

  if (norm && _passwordResetOtps.has(norm)) {
    const otpEntry = _passwordResetOtps.get(norm);
    if (Date.now() <= otpEntry.expiresAt) {
      return res.json({ success: true, status: 'OTP_SENT' });
    }
  }
  const challenge = token ? _pendingResetByToken.get(token) : null;
  if (!challenge) {
    return res.json({ success: true, status: 'EXPIRED' });
  }
  if (Date.now() > challenge.expiresAt) {
    _pendingResetByToken.delete(token);
    return res.json({ success: true, status: 'EXPIRED' });
  }
  return res.json({ success: true, status: challenge.status });
});

app.post('/api/auth/forgot-password/verify', rateLimit(8, 60000), async (req, res) => {
  const { phone, otp, newPassword } = req.body || {};
  const cleanPhone = (phone || '').trim();
  const norm = walletManager._normPhone(cleanPhone);
  if (!norm) {
    return res.status(400).json({ success: false, message: 'እባክዎ ትክክለኛ ስልክ ቁጥር ያስገቡ' });
  }
  const entry = _passwordResetOtps.get(norm);
  if (!entry) {
    return res.status(400).json({ success: false, message: '⚠️ ንቁ OTP ኮድ አልተገኘም፤ እባክዎ መጀመሪያ OTP ኮድ ይጠይቁ!' });
  }
  if (Date.now() > entry.expiresAt) {
    _passwordResetOtps.delete(norm);
    return res.status(400).json({ success: false, message: '⏳ የ OTP ኮዱ ጊዜ (5 ደቂቃ) አልፏል፤ እባክዎ አዲስ ኮድ ይጠይቁ!' });
  }

  entry.attempts += 1;
  const cleanOtp = String(otp || '').trim();
  if (!cleanOtp || cleanOtp !== entry.otp) {
    if (entry.attempts >= 5) {
      _passwordResetOtps.delete(norm);
      return res.status(400).json({ success: false, message: '❌ ብዙ ጊዜ የተሳሳተ OTP ገብቷል! እባክዎ አዲስ OTP ኮድ ይጠይቁ።' });
    }
    return res.status(400).json({ success: false, message: '❌ ያስገቡት OTP ኮድ ትክክል አይደለም! እባክዎ Telegram ላይ የመጣውን 6-አሃዝ ኮድ ያስገቡ።' });
  }

  const cleanPass = String(newPassword || '').trim();
  if (cleanPass.length < 4) {
    return res.status(400).json({ success: false, message: 'አዲሱ የይለፍ ቃል ቢያንስ 4 ፊደል ወይም ቁጥር መሆን አለበት' });
  }

  try {
    await walletManager.resetUserPassword(entry.userId, cleanPass);
    _passwordResetOtps.delete(norm);
    _pendingResetByPhone.delete(norm);
    return res.json({
      success: true,
      message: '✅ የይለፍ ቃልዎ በተሳካ ሁኔታ ተቀይሯል! አሁን በአዲሱ የይለፍ ቃል ይግቡ።'
    });
  } catch (err) {
    console.error('[ForgotPassword Verify] Error:', err.message);
    return res.status(400).json({ success: false, message: err.message || 'የይለፍ ቃል መቀየር አልተሳካም' });
  }
});

app.get('/api/user/profile/:userId', async (req, res) => {
  if (!requireUserAuth(req, res, req.params.userId)) return;
  const wallet = await walletManager.getWalletAsync(req.params.userId);
  res.json({ success: true, wallet });
});

app.post('/api/user/profile/name', rateLimit(10, 60000), async (req, res) => {
  const { userId, name } = req.body || {};
  if (!userId || !requireUserAuth(req, res, userId)) return;
  try {
    const wallet = await walletManager.updatePlayerNameAsync(userId, name);
    socketPlayerMap.forEach((pInfo) => {
      if (pInfo && pInfo.userId === wallet.id) {
        pInfo.name = wallet.name;
      }
    });
    let waitingUpdated = false;
    for (const roomMap of [rooms, sekaRooms, damaRooms]) {
      roomMap.forEach((r) => {
        if (!r || r.status === 'FINISHED' || r.status === 'EXPIRED') return;
        const p = r.players && r.players.find(pl => pl && pl.id === wallet.id);
        if (p) p.name = wallet.name;
        if (r.creator && r.creator.id === wallet.id) r.creator.name = wallet.name;
        if (r.joiner && r.joiner.id === wallet.id) r.joiner.name = wallet.name;
        if (p && r.status === 'WAITING') waitingUpdated = true;
      });
    }
    if (waitingUpdated) io.emit('rooms_updated');
    broadcastWallet(wallet.id);
    broadcastOnlinePlayers();
    res.json({
      success: true,
      name: wallet.name,
      wallet,
      message: `✅ ስምዎ ወደ «${wallet.name}» ተቀይሯል!`
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message || 'ስም መቀየር አልተቻለም' });
  }
});

app.get('/api/rooms', (req, res) => {
  const list = [];
  const now = Date.now();
  rooms.forEach((room, rId) => {
    if (room.status === 'WAITING') {
      if (room.expiresAt && now >= room.expiresAt) {
        room.status = 'EXPIRED';
        if (room.expireTimeout) clearTimeout(room.expireTimeout);
        walletManager.refundEscrow(room.roomId);
        if (room.creator && room.creator.id) broadcastWallet(room.creator.id);
        rooms.delete(rId);
        return;
      }
      const expiresIn = room.expiresAt ? Math.max(0, Math.round((room.expiresAt - now) / 1000)) : 60;
      list.push({
        roomId: room.roomId,
        creatorId: room.creator ? room.creator.id : null,
        creatorName: room.creator.name,
        stakeAmount: room.stakeAmount,
        maxPlayers: room.maxPlayers || 2,
        playersCount: room.players ? room.players.length : 1,
        jokerDouble: !!room.jokerDouble,
        dubeDouble: !!room.dubeDouble,
        doubleEnabled: !!room.doubleEnabled,
        expiresIn
      });
    }
  });
  res.json(list);
});

// REST API for Seka Rooms
app.get('/api/seka/rooms', (req, res) => {
  const list = [];
  const now = Date.now();
  sekaRooms.forEach((room, rId) => {
    if (room.status === 'WAITING') {
      if (room.expiresAt && now >= room.expiresAt) {
        room.status = 'EXPIRED';
        if (room.expireTimeout) clearTimeout(room.expireTimeout);
        walletManager.refundEscrow(room.roomId);
        if (room.creator && room.creator.id) broadcastWallet(room.creator.id);
        sekaRooms.delete(rId);
        return;
      }
      const expiresIn = room.expiresAt ? Math.max(0, Math.round((room.expiresAt - now) / 1000)) : 60;
      list.push({
        roomId: room.roomId,
        creatorId: room.creator ? room.creator.id : null,
        creatorName: room.creator ? room.creator.name : 'Host',
        stakeAmount: room.stakeAmount,
        maxPlayers: room.maxPlayers || 2,
        playersCount: room.players ? room.players.length : 1,
        jokerDouble: !!room.jokerDouble,
        doubleEnabled: !!room.doubleEnabled,
        expiresIn
      });
    }
  });
  res.json(list);
});

// REST API for Dama Rooms
app.get('/api/dama/rooms', (req, res) => {
  const list = [];
  const now = Date.now();
  damaRooms.forEach((room, rId) => {
    if (room.status === 'WAITING') {
      if (room.expiresAt && now >= room.expiresAt) {
        room.status = 'EXPIRED';
        if (room.expireTimeout) clearTimeout(room.expireTimeout);
        walletManager.refundEscrow(room.roomId);
        if (room.creator && room.creator.id) broadcastWallet(room.creator.id);
        damaRooms.delete(rId);
        return;
      }
      const expiresIn = room.expiresAt ? Math.max(0, Math.round((room.expiresAt - now) / 1000)) : 60;
      list.push({
        roomId: room.roomId,
        creatorId: room.creator ? room.creator.id : null,
        creatorName: room.creator ? room.creator.name : 'Host',
        stakeAmount: room.stakeAmount,
        damaMode: room.mode || 'egregna',
        playersCount: room.players ? room.players.length : 1,
        maxPlayers: room.maxPlayers || 2,
        expiresIn
      });
    }
  });
  res.json(list);
});

// Recent winners feed (shown below Create Game in lobbies)
const recentWinners = [];
function recordRecentWinner(room, gameType) {
  if (!room || room.status !== 'FINISHED' || room._winnerRecorded) return;
  room._winnerRecorded = true;
  const winnerId = (room.winner && typeof room.winner === 'object') ? room.winner.id : room.winner;
  if (!winnerId || winnerId === 'MONTE' || winnerId === 'DRAW') return;
  const players = room.players || [room.creator, room.joiner].filter(Boolean);
  const wObj = players.find(p => p && p.id === winnerId);
  const winnerName = (room.winner && typeof room.winner === 'object' && room.winner.name)
    ? room.winner.name
    : (wObj ? wObj.name : 'ተጫዋች');
  const p = room.lastPayout;
  const isDouble = p ? !!p.isDouble : !!room.doubleWin;
  const basePot = Number(room.pot) || 0;
  const baseStake = Number(room.stakeAmount) || 0;
  const pot = p && Number.isFinite(p.effectivePot) ? Number(p.effectivePot) : (isDouble ? basePot * 2 : basePot);
  const stake = isDouble ? baseStake * 2 : baseStake;
  const rake = p && Number.isFinite(p.rake) ? Number(p.rake) : Math.floor(Math.max(0, pot - stake) * 0.13);
  const netWin = p && Number.isFinite(p.netWin) ? Number(p.netWin) : (pot - rake);
  recentWinners.unshift({
    roomId: room.roomId,
    gameType,
    winnerName,
    netWin,
    pot,
    stake,
    isDouble,
    wonAt: Date.now()
  });
  if (recentWinners.length > 15) recentWinners.pop();
  io.emit('recent_winners_updated', recentWinners);
}

app.get('/api/recent-winners', (req, res) => {
  res.json(recentWinners);
});

function getOnlinePlayersData(includePlayingRooms = false) {
  const playingRooms = includePlayingRooms ? [] : undefined;
  const conquerByStake = {};
  const sekaByStake = {};
  const damaByStake = {};
  let playingCount = 0;

  rooms.forEach((room) => {
    if (room && (room.status === 'PLAYING' || room.status === 'CUTTING_JOKER')) {
      const players = (room.players || []).map(p => ({
        name: p.name || 'Player',
        isBot: !!(p.isBot || (p.id && String(p.id).startsWith('bot_')))
      }));
      const humanCount = players.filter(p => !p.isBot).length;
      playingCount += humanCount;
      const stake = Number(room.stakeAmount) || 0;
      if (!room.isFreeBot && stake > 0 && humanCount > 0) {
        conquerByStake[stake] = (conquerByStake[stake] || 0) + humanCount;
      }
      if (includePlayingRooms) {
        playingRooms.push({
          roomId: room.roomId,
          gameType: 'CONQUER',
          stakeAmount: stake,
          isBot: !!room.isFreeBot,
          players
        });
      }
    }
  });

  sekaRooms.forEach((room) => {
    if (room && room.status === 'PLAYING') {
      const players = (room.players || []).map(p => ({
        name: p.name || 'Player',
        isBot: !!(p.isBot || (p.id && String(p.id).startsWith('bot_')))
      }));
      const humanCount = players.filter(p => !p.isBot).length;
      playingCount += humanCount;
      const stake = Number(room.stakeAmount) || 0;
      if (!room.isFreeBot && stake > 0 && humanCount > 0) {
        sekaByStake[stake] = (sekaByStake[stake] || 0) + humanCount;
      }
      if (includePlayingRooms) {
        playingRooms.push({
          roomId: room.roomId,
          gameType: 'SEKA',
          stakeAmount: stake,
          isBot: !!room.isFreeBot,
          players
        });
      }
    }
  });

  damaRooms.forEach((room) => {
    if (room && room.status === 'PLAYING') {
      const players = (room.players || []).map(p => ({
        name: p.name || 'Player',
        isBot: !!(p.isBot || (p.id && String(p.id).startsWith('bot_')))
      }));
      const humanCount = players.filter(p => !p.isBot).length;
      playingCount += humanCount;
      const stake = Number(room.stakeAmount) || 0;
      if (!room.isFreeBot && stake > 0 && humanCount > 0) {
        damaByStake[stake] = (damaByStake[stake] || 0) + humanCount;
      }
      if (includePlayingRooms) {
        playingRooms.push({
          roomId: room.roomId,
          gameType: 'DAMA',
          damaMode: room.mode || 'egregna',
          stakeAmount: stake,
          isBot: !!room.isFreeBot,
          players
        });
      }
    }
  });

  const uniqueUsers = new Set();
  socketPlayerMap.forEach((pInfo) => {
    if (pInfo && pInfo.userId) uniqueUsers.add(pInfo.userId);
  });
  const onlineCount = Math.max(uniqueUsers.size, io.engine ? io.engine.clientsCount : 0);

  const payload = {
    onlineCount,
    playingCount,
    conquerByStake,
    sekaByStake,
    damaByStake
  };
  if (includePlayingRooms) {
    payload.playingRooms = playingRooms;
  }
  return payload;
}

let _onlineBroadcastTimer = null;
let _lastOnlineBroadcastAt = 0;
let _lastOnlinePayloadSig = '';
function emitOnlinePlayersIfChanged(force = false) {
  const payload = getOnlinePlayersData(false);
  const sig = JSON.stringify(payload);
  if (!force && sig === _lastOnlinePayloadSig) return;
  _lastOnlinePayloadSig = sig;
  io.emit('online_players_updated', payload);
}
function broadcastOnlinePlayers(force = false) {
  const now = Date.now();
  const elapsed = now - _lastOnlineBroadcastAt;
  if (force || (elapsed >= 2000 && !_onlineBroadcastTimer)) {
    if (_onlineBroadcastTimer) {
      clearTimeout(_onlineBroadcastTimer);
      _onlineBroadcastTimer = null;
    }
    _lastOnlineBroadcastAt = now;
    emitOnlinePlayersIfChanged(force);
    return;
  }
  if (_onlineBroadcastTimer) return;
  const delay = Math.max(250, 2000 - elapsed);
  _onlineBroadcastTimer = setTimeout(() => {
    _onlineBroadcastTimer = null;
    _lastOnlineBroadcastAt = Date.now();
    emitOnlinePlayersIfChanged(false);
  }, delay);
}

app.get('/api/online-players', (req, res) => {
  res.json(getOnlinePlayersData());
});

function generateUniqueRoomId(prefix, roomMap) {
  for (let i = 0; i < 30; i++) {
    const id = `${prefix}_${Math.floor(1000 + Math.random() * 9000)}`;
    if (!roomMap.has(id) && !walletManager.escrows.has(id)) return id;
  }
  return `${prefix}_${Date.now().toString().slice(-6)}`;
}

function findLiveSocketForUser(userId) {
  if (!userId) return null;
  for (const [sId, pInfo] of socketPlayerMap.entries()) {
    if (pInfo && pInfo.userId === userId) {
      const s = io.sockets.sockets.get(sId);
      if (s && s.connected) return s;
    }
  }
  return null;
}

function inferWaitingGameType(roomMap) {
  if (roomMap === sekaRooms) return 'SEKA';
  if (roomMap === damaRooms) return 'DAMA';
  return 'CONQUER';
}

// Cleanly remove a non-creator participant from a WAITING room (e.g. 2/3 -> 1/3) without hurting the creator
function removeJoinerFromWaitingRoom(room, gameType, userId) {
  if (!room || room.status !== 'WAITING' || !userId) return false;
  if (room.creator && room.creator.id === userId) return false;
  const idx = (room.players || []).findIndex(p => p && p.id === userId);
  if (idx === -1) return false;

  const [removedPlayer] = room.players.splice(idx, 1);
  if (room.hands && Object.prototype.hasOwnProperty.call(room.hands, userId)) {
    delete room.hands[userId];
  }
  if (room.tableMelds && Object.prototype.hasOwnProperty.call(room.tableMelds, userId)) {
    delete room.tableMelds[userId];
  }
  room.joiner = room.players.find(p => p && (!room.creator || p.id !== room.creator.id)) || null;
  if (gameType === 'CONQUER') {
    room.joinerHand = (room.joiner && room.hands) ? (room.hands[room.joiner.id] || []) : [];
  }

  socketPlayerMap.forEach((pInfo, sId) => {
    if (pInfo.userId === userId && pInfo.roomId === room.roomId) {
      pInfo.roomId = null;
      const sock = io.sockets.sockets.get(sId);
      if (sock) sock.leave(room.roomId);
    }
  });
  if (removedPlayer && removedPlayer.socketId) {
    const sock = io.sockets.sockets.get(removedPlayer.socketId);
    if (sock) sock.leave(room.roomId);
  }

  if (gameType === 'CONQUER') broadcastRoomUpdate(room);
  else if (gameType === 'SEKA') broadcastSekaRoomUpdate(room);
  else if (gameType === 'DAMA') broadcastDamaRoomUpdate(room);

  return true;
}

function ensureWaitingRoomParticipantsAlive(room, roomMap) {
  if (!room || room.status !== 'WAITING') return false;
  const gameType = inferWaitingGameType(roomMap);
  const participants = [...(room.players || [])];
  let removedJoiner = false;

  for (const p of participants) {
    if (!p || p.isBot) continue;
    const isCreator = !!(room.creator && room.creator.id === p.id);
    let sock = p.socketId ? io.sockets.sockets.get(p.socketId) : null;
    if (!sock || !sock.connected) {
      const liveSock = findLiveSocketForUser(p.id);
      if (liveSock) {
        p.socketId = liveSock.id;
        if (isCreator) {
          room.creator.socketId = liveSock.id;
          room._creatorDisconnected = false;
        }
        if (room.joiner && room.joiner.id === p.id) room.joiner.socketId = liveSock.id;
        liveSock.join(room.roomId);
        sock = liveSock;
      }
    } else if (isCreator) {
      room._creatorDisconnected = false;
    }

    if (isCreator) {
      if (!sock || !sock.connected) {
        if (room.expireTimeout) clearTimeout(room.expireTimeout);
        room.clearAllTimers();
        room.status = 'EXPIRED';
        walletManager.refundEscrow(room.roomId);
        roomMap.delete(room.roomId);
        io.emit('rooms_updated');
        return false;
      }
    } else {
      // Evict only the stale/busy non-creator joiner so the room stays open (e.g. 2/3 -> 1/3)
      const busyElsewhere = hasActivePlayingOrCuttingRoom(p.id, room.roomId).blocked;
      if (!sock || !sock.connected || busyElsewhere) {
        if (removeJoinerFromWaitingRoom(room, gameType, p.id)) {
          removedJoiner = true;
        }
      }
    }
  }
  if (room._creatorDisconnected) {
    const creatorLive = room.creator ? findLiveSocketForUser(room.creator.id) : null;
    if (creatorLive) {
      room.creator.socketId = creatorLive.id;
      room._creatorDisconnected = false;
      creatorLive.join(room.roomId);
    } else {
      if (room.expireTimeout) clearTimeout(room.expireTimeout);
      room.clearAllTimers();
      room.status = 'EXPIRED';
      walletManager.refundEscrow(room.roomId);
      roomMap.delete(room.roomId);
      io.emit('rooms_updated');
      return false;
    }
  }
  if (removedJoiner) io.emit('rooms_updated');
  return true;
}

function toSlimWallet(wallet) {
  if (!wallet) return null;
  return {
    id: wallet.id,
    name: wallet.name,
    phone: wallet.phone,
    balance: wallet.balance,
    locked: wallet.locked || 0
  };
}

function emitToUser(userId, eventName, payload) {
  if (!userId) return;
  socketPlayerMap.forEach((pInfo, sId) => {
    if (pInfo && pInfo.userId === userId) {
      const s = io.sockets.sockets.get(sId);
      if (s && s.connected) {
        s.emit(eventName, payload);
      }
    }
  });
}

function emitToAdmins(eventName, payload) {
  io.to('admins').emit(eventName, payload);
}

function notifyWaitingRoomExpired(room, expiredMsg) {
  if (!room) return;
  const roomId = room.roomId;
  const creatorId = room.creator && room.creator.id;
  const notifiedSids = new Set();
  const payload = { roomId, message: expiredMsg };

  const roomSockets = io.sockets.adapter.rooms.get(roomId);
  if (roomSockets) {
    roomSockets.forEach((sId) => {
      notifiedSids.add(sId);
      const s = io.sockets.sockets.get(sId);
      if (s && s.connected) s.emit('room_expired', payload);
    });
  }
  socketPlayerMap.forEach((p, sId) => {
    if (p.roomId === roomId) p.roomId = null;
    if (creatorId && p.userId === creatorId && !notifiedSids.has(sId)) {
      notifiedSids.add(sId);
      const s = io.sockets.sockets.get(sId);
      if (s && s.connected) s.emit('room_expired', payload);
    }
  });
}

function rebindUserSocketsInRooms(userId, socket) {
  if (!userId || !socket) return;
  if (!socket._lastStateEmitAt) socket._lastStateEmitAt = new Map();
  const now = Date.now();
  const syncMap = (roomMap, gameType, stateEvent, broadcastFn) => {
    roomMap.forEach((room, rId) => {
      if (!room || room.status === 'FINISHED' || room.status === 'EXPIRED') return;
      const isEliminated = room.eliminatedPlayers && room.eliminatedPlayers.has(userId);
      if (isEliminated) return;
      const p = room.players && room.players.find(pl => pl && pl.id === userId);
      const isParticipant = !!p || (room.creator && room.creator.id === userId) || (room.joiner && room.joiner.id === userId);
      if (!isParticipant) return;
      if (p) p.socketId = socket.id;
      if (room.creator && room.creator.id === userId) {
        room.creator.socketId = socket.id;
        room._creatorDisconnected = false;
      }
      if (room.joiner && room.joiner.id === userId) room.joiner.socketId = socket.id;
      socket.join(rId);
      if (room.status === 'PLAYING' || room.status === 'CUTTING_JOKER') {
        if (room._cuttingLeaveTimeouts && room._cuttingLeaveTimeouts[userId]) {
          clearTimeout(room._cuttingLeaveTimeouts[userId]);
          delete room._cuttingLeaveTimeouts[userId];
        }
        const wasTempLeft = !!(room.temporarilyLeft && room.temporarilyLeft[userId]);
        if (typeof room.playerReturn === 'function') room.playerReturn(userId);
        const lastEmit = socket._lastStateEmitAt.get(rId) || 0;
        if (wasTempLeft) {
          socket._lastStateEmitAt.set(rId, now);
          broadcastFn(room);
        } else if (now - lastEmit >= 1500) {
          socket._lastStateEmitAt.set(rId, now);
          const statePayload = gameType === 'CONQUER' ? room.getClientState(userId) : room.getPublicState(userId);
          socket.emit(stateEvent, statePayload);
        }
      }
    });
  };
  syncMap(rooms, 'CONQUER', 'game_state', broadcastRoomUpdate);
  syncMap(sekaRooms, 'SEKA', 'seka_game_state', broadcastSekaRoomUpdate);
  syncMap(damaRooms, 'DAMA', 'dama_game_state', broadcastDamaRoomUpdate);
}

// Serialize room creation per user so double-taps/concurrent emits can never create duplicate WAITING rooms
const _creatingRoomUsers = new Set();

function hasActivePlayingOrCuttingRoom(userId, excludeRoomId = null) {
  if (!userId) return { blocked: false };
  for (const [rId, r] of rooms.entries()) {
    if (rId === excludeRoomId) continue;
    if ((r.status === 'PLAYING' || r.status === 'CUTTING_JOKER') && !r.isFreeBot && r.players && r.players.some(p => p && p.id === userId) && !r.eliminatedPlayers?.has(userId)) {
      return { blocked: true, message: '⚠️ መጀመሪያ የጀመርከውን Conquer ጨዋታ ጨርስ!' };
    }
  }
  for (const [rId, r] of sekaRooms.entries()) {
    if (rId === excludeRoomId) continue;
    if (r.status === 'PLAYING' && !r.isFreeBot && r.players && r.players.some(p => p && p.id === userId) && !r.eliminatedPlayers?.has(userId)) {
      return { blocked: true, message: '⚠️ መጀመሪያ የጀመርከውን Seka ጨዋታ ጨርስ!' };
    }
  }
  for (const [rId, r] of damaRooms.entries()) {
    if (rId === excludeRoomId) continue;
    if (r.status === 'PLAYING' && !r.isFreeBot && r.players && r.players.some(p => p && p.id === userId)) {
      return { blocked: true, message: '⚠️ መጀመሪያ የጀመርከውን ዳማ ጨዋታ ጨርስ!' };
    }
  }
  return { blocked: false };
}

function cleanupUserWaitingParticipation(userId, excludeRoomId = null, options = {}) {
  if (!userId) return;
  const {
    cancelCreated = true,
    removeJoined = true,
    emitLobbyUpdate = true,
    createdCancelMessage = 'ℹ️ ጨዋታው ተሰርዟል (ፈጣሪው ሌላ ጨዋታ ጀምሯል)።'
  } = options;
  let changed = false;
  const tables = [
    { roomMap: rooms, gameType: 'CONQUER' },
    { roomMap: sekaRooms, gameType: 'SEKA' },
    { roomMap: damaRooms, gameType: 'DAMA' }
  ];
  for (const { roomMap, gameType } of tables) {
    for (const [rId, r] of roomMap.entries()) {
      if (rId === excludeRoomId || !r || r.status !== 'WAITING') continue;
      if (cancelCreated && r.creator && r.creator.id === userId) {
        if (r.expireTimeout) clearTimeout(r.expireTimeout);
        r.clearAllTimers();
        r.status = 'EXPIRED';
        walletManager.refundEscrow(r.roomId);
        for (const p of (r.players || [])) {
          if (p && p.socketId && p.id !== userId) {
            io.to(p.socketId).emit('room_expired', { roomId: rId, message: createdCancelMessage });
          }
        }
        socketPlayerMap.forEach((pInfo, sId) => {
          if (pInfo.roomId === rId) {
            pInfo.roomId = null;
            const sock = io.sockets.sockets.get(sId);
            if (sock) sock.leave(rId);
          }
        });
        roomMap.delete(rId);
        changed = true;
      } else if (removeJoined && r.players && r.players.some(p => p && p.id === userId)) {
        if (removeJoinerFromWaitingRoom(r, gameType, userId)) {
          changed = true;
        }
      }
    }
  }
  if (changed && emitLobbyUpdate) io.emit('rooms_updated');
}

function expireUserWaitingRooms(userId, excludeRoomId = null) {
  cleanupUserWaitingParticipation(userId, excludeRoomId, {
    cancelCreated: true,
    removeJoined: true,
    emitLobbyUpdate: true
  });
}

function removeUserAsJoinerFromWaitingRooms(userId, excludeRoomId = null) {
  cleanupUserWaitingParticipation(userId, excludeRoomId, {
    cancelCreated: false,
    removeJoined: true,
    emitLobbyUpdate: true
  });
}

// Socket.io Events
io.on('connection', (socket) => {
  socket.emit('maintenance_status', getMaintenancePayload());
  socket.emit('online_players_updated', getOnlinePlayersData(false));

  socket.on('join_admin_room', ({ adminKey } = {}) => {
    if (isAdminAuthorized(adminKey)) {
      socket.join('admins');
    }
  });

  const initialTok = socket.handshake && socket.handshake.auth && socket.handshake.auth.token;
  if (initialTok) {
    const initialPayload = verifyAuthToken(initialTok, 'user');
    if (initialPayload && initialPayload.sub) {
      socket.verifiedUserId = initialPayload.sub;
      socket.authToken = initialTok;
      // Immediately bind socket to any active room before async DB calls finish
      socketPlayerMap.set(socket.id, { userId: initialPayload.sub, name: '', phone: '' });
      rebindUserSocketsInRooms(initialPayload.sub, socket);
    }
  }

  function verifyRealMoneySocketUser(payloadUserId, payloadToken) {
    if (!payloadUserId) return false;
    const tok = payloadToken || socket.authToken || (socket.handshake && socket.handshake.auth && socket.handshake.auth.token) || '';
    if (tok) {
      const verified = verifyAuthToken(tok, 'user');
      if (verified && verified.sub) {
        socket.verifiedUserId = verified.sub;
        socket.authToken = tok;
      }
    }
    if (!socket.verifiedUserId || socket.verifiedUserId !== String(payloadUserId)) {
      socket.emit('auth_required', {
        message: '🔐 ለደህንነት ሲባል እባክዎ የይለፍ ቃልዎን አስገብተው እንደገና ይግቡ።'
      });
      return false;
    }
    return true;
  }

  // Join Lobby / Check Registered Player (requires valid auth token for registered accounts)
  socket.on('register_user', async ({ userId, name, phone, authToken } = {}) => {
    const prev = socketPlayerMap.get(socket.id) || {};
    const tok = authToken || socket.authToken || (socket.handshake && socket.handshake.auth && socket.handshake.auth.token) || '';
    if (tok) {
      const verified = verifyAuthToken(tok, 'user');
      if (verified && verified.sub) {
        socket.verifiedUserId = verified.sub;
        socket.authToken = tok;
      }
    }
    // Immediately rebind verified socket synchronously so opponent moves during async DB lookup aren't missed
    if (userId && socket.verifiedUserId === userId) {
      socketPlayerMap.set(socket.id, {
        ...prev,
        userId,
        name: name || prev.name || '',
        phone: phone || prev.phone || ''
      });
      rebindUserSocketsInRooms(userId, socket);
    }
    const wallet = await walletManager.findRegisteredUser(userId, phone);
    if (wallet) {
      if (socket.verifiedUserId !== wallet.id) {
        socket.emit('auth_required', {
          message: '🔐 ለደህንነት ሲባል እባክዎ የይለፍ ቃልዎን አስገብተው እንደገና ይግቡ።'
        });
        return;
      }
      socketPlayerMap.set(socket.id, {
        ...prev,
        userId: wallet.id,
        name: wallet.name || name || prev.name || '',
        phone: wallet.phone || phone || prev.phone || ''
      });
      rebindUserSocketsInRooms(wallet.id, socket);
      socket.emit('wallet_update', toSlimWallet(wallet));
    } else {
      socketPlayerMap.set(socket.id, {
        ...prev,
        userId,
        name: name || prev.name || '',
        phone: ''
      });
      socket.emit('user_not_registered');
    }
    broadcastOnlinePlayers();
  });

  // Update Profile (name only)
  socket.on('update_profile', async ({ userId, name, authToken } = {}) => {
    if (!verifyRealMoneySocketUser(userId, authToken)) return;
    try {
      const wallet = await walletManager.updatePlayerNameAsync(userId, name);
      const prev = socketPlayerMap.get(socket.id) || {};
      socketPlayerMap.set(socket.id, { ...prev, userId: wallet.id, name: wallet.name, phone: wallet.phone });
      socket.emit('wallet_update', toSlimWallet(wallet));
      broadcastOnlinePlayers();
    } catch (err) {
      socket.emit('error_msg', err.message || 'ስም መቀየር አልተቻለም');
    }
  });

  // Create Table
  socket.on('create_room', async ({ userId, name, stakeAmount, maxPlayers, jokerDouble, dubeDouble, authToken } = {}) => {
    if (rejectIfMaintenance(socket)) return;
    if (!verifyRealMoneySocketUser(userId, authToken)) return;
    const userKey = String(userId);
    if (_creatingRoomUsers.has(userKey)) {
      return socket.emit('error_msg', '⏳ ጨዋታ በመፍጠር ላይ ነዎት፤ ትንሽ ይጠብቁ...');
    }
    _creatingRoomUsers.add(userKey);
    try {
      cleanupUserFreeBotGames(userId, socket);
      const activeCheck = hasActivePlayingOrCuttingRoom(userId);
      if (activeCheck.blocked) return socket.emit('error_msg', activeCheck.message);

      await walletManager.ensureLoaded();
      const stake = Math.floor(Number(stakeAmount) || 0);
      const numPlayers = Math.min(4, Math.max(2, Number(maxPlayers) || 2));
      const hasJokerDouble = !!jokerDouble;
      const hasDubeDouble = !!dubeDouble;
      const isDoubleRoom = hasJokerDouble || hasDubeDouble;
      const requiredBalance = isDoubleRoom ? stake * 2 : stake;
      if (stake < 10) {
        return socket.emit('error_msg', '⚠️ ዝቅተኛው የውርርድ መጠን 10 ብር ነው!');
      }
      const userWallet = await walletManager.getWalletAsync(userId);
      if (!userWallet || userWallet.balance < requiredBalance) {
        const bal = userWallet ? userWallet.balance : 0;
        return socket.emit('error_msg', isDoubleRoom
          ? `⚠️ በቂ balance የለዎትም! Double (ጆከር/ዱቤ) ON ስለሆነ ቢያንስ 2× (${requiredBalance.toLocaleString()} ETB) ያስፈልጋል፤ ያለዎት ሂሳብ ${bal.toLocaleString()} ETB ነው።`
          : `⚠️ በቂ balance የለዎትም! ያለዎት ሂሳብ ${bal.toLocaleString()} ETB ሲሆን የውርርድ መጠኑ ${stake.toLocaleString()} ETB ነው።`);
      }

      const activeAfterAwait = hasActivePlayingOrCuttingRoom(userId);
      if (activeAfterAwait.blocked) return socket.emit('error_msg', activeAfterAwait.message);

      // Block creating a second room while user already has an active waiting room
      const hasWaitingConquer = Array.from(rooms.values()).some(
        r => r.status === 'WAITING' && r.creator && r.creator.id === userId && (!r.expiresAt || Date.now() < r.expiresAt)
      );
      const hasWaitingSeka = Array.from(sekaRooms.values()).some(
        r => r.status === 'WAITING' && r.creator && r.creator.id === userId && (!r.expiresAt || Date.now() < r.expiresAt)
      );
      const hasWaitingDama = Array.from(damaRooms.values()).some(
        r => r.status === 'WAITING' && r.creator && r.creator.id === userId && (!r.expiresAt || Date.now() < r.expiresAt)
      );
      if (hasWaitingConquer || hasWaitingSeka || hasWaitingDama) {
        return socket.emit('error_msg', '⏳ ቀድሞ የፈጠሩት ጨዋታ አለ! ጊዜው እስኪያልቅ (Expire እስኪያደርግ) ድረስ ሌላ ጨዋታ መፍጠር አይችሉም።');
      }

      removeUserAsJoinerFromWaitingRooms(userId);
      const roomId = generateUniqueRoomId('room', rooms);
      const room = new GameRoom(roomId, { id: userId, name, socketId: socket.id }, stake, numPlayers, {
        jokerDouble: hasJokerDouble,
        dubeDouble: hasDubeDouble
      });
      attachConquerRoomCallbacks(room);
      room.createdAt = Date.now();
      room.expiresAt = Date.now() + 60 * 1000; // 1-minute expiration if no opponent joins
      room.expireTimeout = setTimeout(() => {
        if (room.status === 'WAITING') {
          room.status = 'EXPIRED';
          walletManager.refundEscrow(room.roomId);
          if (room.creator && room.creator.id) {
            broadcastWallet(room.creator.id);
          }
          const expiredMsg = '⏳ በ 60 ሰከንድ ውስጥ ተጋጣሚ ስላልገባ ጨዋታው ተሰርዟል! አሁን አዲስ ጨዋታ መፍጠር ይችላሉ።';
          notifyWaitingRoomExpired(room, expiredMsg);
          rooms.delete(roomId);
          io.emit('rooms_updated');
        }
      }, 60 * 1000);

      rooms.set(roomId, room);
      socketPlayerMap.set(socket.id, { userId, name, roomId });

      socket.join(roomId);
      socket.emit('room_created', { roomId, expiresAt: room.expiresAt, expiresIn: 60 });
      io.emit('rooms_updated');
      broadcastRoomUpdate(room);
    } finally {
      _creatingRoomUsers.delete(userKey);
    }
  });

  function handleLeaveWaitingRoom(roomMap, gameType, roomId, userId) {
    const room = roomMap.get(roomId);
    if (!room || room.status !== 'WAITING' || !userId || !isSocketOwner(socket, room, userId)) return;
    if (room.creator && room.creator.id === userId) {
      if (room.expireTimeout) clearTimeout(room.expireTimeout);
      room.clearAllTimers();
      room.status = 'EXPIRED';
      walletManager.refundEscrow(room.roomId);
      io.to(roomId).emit('room_expired', { roomId, message: '❌ ጨዋታው በፈጣሪው ተሰርዟል።' });
      roomMap.delete(roomId);
      io.emit('rooms_updated');
      broadcastWallet(userId);
      socketPlayerMap.forEach((pInfo, sId) => {
        if (pInfo.roomId === roomId) {
          pInfo.roomId = null;
          const sock = io.sockets.sockets.get(sId);
          if (sock) sock.leave(roomId);
        }
      });
    } else if (room.players && room.players.some(p => p && p.id === userId)) {
      if (removeJoinerFromWaitingRoom(room, gameType, userId)) {
        io.emit('rooms_updated');
      }
      const pInfo = socketPlayerMap.get(socket.id);
      if (pInfo && pInfo.roomId === roomId) pInfo.roomId = null;
    }
  }

  // Leave Conquer Waiting Room
  socket.on('leave_room', ({ roomId, userId }) => {
    handleLeaveWaitingRoom(rooms, 'CONQUER', roomId, userId);
  });

  function cleanupUserFreeBotGames(userId, activeSock = null, onlyRoomId = null) {
    if (!userId) return;
    const sweepMap = (roomMap) => {
      for (const [rId, r] of roomMap.entries()) {
        if (!r || !r.isFreeBot) continue;
        if (onlyRoomId && rId !== onlyRoomId) continue;
        const belongsToUser = r.players && r.players.some(p => p && p.id === userId);
        if (!belongsToUser) continue;
        if (r.expireTimeout) clearTimeout(r.expireTimeout);
        r.clearAllTimers();
        r.status = 'EXPIRED';
        if (activeSock) activeSock.leave(rId);
        socketPlayerMap.forEach((pInfo, sId) => {
          if (pInfo.userId === userId && pInfo.roomId === rId) {
            pInfo.roomId = null;
            const s = io.sockets.sockets.get(sId);
            if (s) s.leave(rId);
          }
        });
        roomMap.delete(rId);
      }
    };
    sweepMap(rooms);
    sweepMap(sekaRooms);
    sweepMap(damaRooms);
  }

  // Helper: clean up any WAITING room participation (creator OR joiner) before user joins another room, and block if already PLAYING
  function prepareUserToJoinRoom(userId, targetRoomId) {
    cleanupUserFreeBotGames(userId, socket);
    const activeCheck = hasActivePlayingOrCuttingRoom(userId, targetRoomId);
    if (activeCheck.blocked) return activeCheck;

    cleanupUserWaitingParticipation(userId, targetRoomId, {
      cancelCreated: true,
      removeJoined: true,
      emitLobbyUpdate: true,
      createdCancelMessage: 'ℹ️ ጨዋታው ተሰርዟል (ፈጣሪው ሌላ ጨዋታ ገብቷል)።'
    });
    return { blocked: false };
  }

  // Join Table
  socket.on('join_room', async ({ roomId, userId, name, authToken } = {}) => {
    if (rejectIfMaintenance(socket)) return;
    if (!verifyRealMoneySocketUser(userId, authToken)) return;
    const room = rooms.get(roomId);
    if (!room || room.status !== 'WAITING') return socket.emit('error_msg', 'Room expired or not found');
    const userKey = String(userId);
    if (_creatingRoomUsers.has(userKey)) {
      return socket.emit('error_msg', '⏳ ጥያቄዎ እየተሰራ ነው፤ ትንሽ ይጠብቁ...');
    }
    if (room._joiningLock) return socket.emit('error_msg', '⏳ ጨዋታው እየተጀመረ ነው፤ ትንሽ ይጠብቁ...');

    _creatingRoomUsers.add(userKey);
    room._joiningLock = true;
    try {
      await walletManager.ensureLoaded();
      if (rooms.get(roomId) !== room || room.status !== 'WAITING') {
        return socket.emit('error_msg', 'Room expired or already started');
      }

      if (!ensureWaitingRoomParticipantsAlive(room, rooms)) {
        return socket.emit('error_msg', '⚠️ የጨዋታው ፈጣሪ ወጥቷል፤ ሌላ ጨዋታ ይምረጡ ወይም ይፍጠሩ!');
      }

      const prep = prepareUserToJoinRoom(userId, roomId);
      if (prep.blocked) return socket.emit('error_msg', prep.message);

      // Preload fresh wallets for all participants before lockEscrow runs
      for (const p of (room.players || [])) {
        if (p && p.id) await walletManager.getWalletAsync(p.id);
      }
      const userWallet = await walletManager.getWalletAsync(userId);

      // Re-check room validity after async awaits (prevents locking escrow on expired/full rooms)
      if (rooms.get(roomId) !== room || room.status !== 'WAITING') {
        return socket.emit('error_msg', '⏳ ጨዋታው ጊዜው አልፏል ወይም ተይዟል፤ ሌላ ጨዋታ ይምረጡ!');
      }
      if (!ensureWaitingRoomParticipantsAlive(room, rooms)) {
        return socket.emit('error_msg', '⚠️ የጨዋታው ፈጣሪ ወጥቷል፤ ሌላ ጨዋታ ይምረጡ ወይም ይፍጠሩ!');
      }

      const requiredBalance = room.doubleEnabled ? room.stakeAmount * 2 : room.stakeAmount;
      if (!userWallet || userWallet.balance < requiredBalance) {
        const bal = userWallet ? userWallet.balance : 0;
        return socket.emit('error_msg', room.doubleEnabled
          ? `⚠️ በቂ balance የለዎትም! ይህ ጨዋታ Double ON ስለሆነ ቢያንስ 2× (${requiredBalance.toLocaleString()} ETB) ያስፈልጋል፤ ያለዎት ሂሳብ ${bal.toLocaleString()} ETB ነው።`
          : `⚠️ በቂ balance የለዎትም! ያለዎት ሂሳብ ${bal.toLocaleString()} ETB ሲሆን የውርርድ መጠኑ ${room.stakeAmount.toLocaleString()} ETB ነው።`);
      }

      const result = room.join({ id: userId, name, socketId: socket.id });
      if (!result.success) return socket.emit('error_msg', result.message);

      if (room.players.length >= room.maxPlayers && room.expireTimeout) {
        clearTimeout(room.expireTimeout);
        room.expireTimeout = null;
      }

      // Safety timer: if Joiner never chooses Joker High/Low within 60s, refund escrow & expire
      if (room.status === 'CUTTING_JOKER' && !room._cuttingIdleTimeout) {
        room._cuttingIdleTimeout = setTimeout(() => {
          if (room.status !== 'CUTTING_JOKER') return;
          room.clearAllTimers();
          room.status = 'EXPIRED';
          walletManager.refundEscrow(room.roomId);
          for (const p of (room.players || [])) {
            if (p && p.id) broadcastWallet(p.id);
            if (p && p.socketId) {
              io.to(p.socketId).emit('room_expired', {
                roomId: room.roomId,
                message: '⏳ በ 60 ሰከንድ ውስጥ ጆከር ስላልተቆረጠ ጨዋታው ተሰርዞ ብሩ ተመልሷል።'
              });
            }
          }
          rooms.delete(room.roomId);
          io.emit('rooms_updated');
          broadcastOnlinePlayers();
        }, 60 * 1000);
      }

      socketPlayerMap.set(socket.id, { userId, name, roomId });
      socket.join(roomId);

      // Update wallet states for all players once table is full & escrow locked
      if (!result.waitingForMore) {
        for (const p of room.players) {
          if (p && p.id) {
            expireUserWaitingRooms(p.id, roomId);
            broadcastWallet(p.id);
          }
        }
      }

      io.emit('rooms_updated');
      broadcastRoomUpdate(room);
    } finally {
      room._joiningLock = false;
      _creatingRoomUsers.delete(userKey);
    }
  });

  // Play Against AI Bot (Single Player mode for instant testing)
  socket.on('play_vs_bot', ({ userId, name } = {}) => {
    if (rejectIfMaintenance(socket)) return;
    if (!userId) return;
    const regW = walletManager.peekWallet(userId);
    if (regW && regW.phone && socket.verifiedUserId !== userId) {
      return socket.emit('auth_required', { message: '🔐 ለደህንነት ሲባል እባክዎ የይለፍ ቃልዎን አስገብተው እንደገና ይግቡ።' });
    }
    cleanupUserFreeBotGames(userId, socket);
    removeUserAsJoinerFromWaitingRooms(userId);
    const roomId = `bot_room_${Math.floor(1000 + Math.random() * 9000)}`;
    const room = new GameRoom(roomId, { id: userId, name, socketId: socket.id }, 0);
    room.isFreeBot = true;
    attachConquerRoomCallbacks(room);
    rooms.set(roomId, room);
    socketPlayerMap.set(socket.id, { userId, name, roomId });
    socket.join(roomId);

    const botId = `bot_${uuidv4().slice(0, 6)}`;
    const botResult = room.join({ id: botId, name: 'Abebe (AI Bot)', socketId: null });
    if (!botResult.success) return socket.emit('error_msg', botResult.message);

    // Bot is Joiner, so Bot automatically calls High/Low after 1.2 seconds
    broadcastRoomUpdate(room);

    setTimeout(() => {
      // Bot picks randomly among 'high', 'low', 'gon'
      const botChoices = ['high', 'low', 'gon'];
      const pick = botChoices[Math.floor(Math.random() * botChoices.length)];
      room.setJokerHighLow(botId, pick);
      broadcastRoomUpdate(room);
    }, 1200);
  });

  // Rule 2: Cut Joker (Joiner action) — legacy single-click (auto High)
  socket.on('cut_joker', ({ roomId, userId }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    if (room._cuttingIdleTimeout) { clearTimeout(room._cuttingIdleTimeout); room._cuttingIdleTimeout = null; }
    const res = room.cutJoker(userId);
    if (!res.success) return socket.emit('error_msg', res.message);
    broadcastRoomUpdate(room);
  });

  // Rule 2b: Set Joker High/Low (Joiner sees 28th card and chooses)
  socket.on('set_joker_high_low', ({ roomId, userId, choice }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    if (room._cuttingIdleTimeout) { clearTimeout(room._cuttingIdleTimeout); room._cuttingIdleTimeout = null; }
    const res = room.setJokerHighLow(userId, choice);
    if (!res.success) return socket.emit('error_msg', res.message);
    broadcastRoomUpdate(room);

    // If next turn belongs to Bot after joker selection, trigger Bot move
    if (room.status === 'PLAYING' && room.currentTurnPlayerId && room.currentTurnPlayerId.startsWith('bot_')) {
      handleBotTurn(room);
    }
  });

  // Draw Card (from 'deck' or 'ground')
  socket.on('draw_card', ({ roomId, userId, source }) => {
    const room = rooms.get(roomId);
    if (!room || !isSocketOwner(socket, room, userId)) return;
    const res = room.drawCard(userId, source);
    if (!res.success) return socket.emit('error_msg', res.message);

    if (res.reshuffled) {
      io.to(roomId).emit('deck_reshuffled', {
        message: '🔄 ዴኩ አልቋል! መሬት ላይ ያሉት ካርታዎች እየተበወዙ ነው...'
      });
    }
    broadcastRoomUpdate(room);
  });

  // Rule 4: Draw ground with table melds
  socket.on('draw_ground_with_melds', ({ roomId, userId, melds }) => {
    const room = rooms.get(roomId);
    if (!room || !isSocketOwner(socket, room, userId)) return;
    const res = room.drawCardFromGroundWithMelds(userId, melds);
    broadcastRoomUpdate(room);
    if (res && res.eliminatedId) {
      io.to(room.roomId).emit('player_eliminated', {
        roomId: room.roomId,
        loserId: res.eliminatedId,
        loserName: room.getPlayerName(res.eliminatedId),
        message: `❌ ${room.getPlayerName(res.eliminatedId)} ከመሬት ስቦ 41 ስላላወረደ ተሸንፎ ወጥቷል! ቀሪዎቹ ተጫዋቾች ይቀጥላሉ!`
      });
    }
    if (room.status === 'FINISHED' || (res && res.eliminatedId)) {
      for (const p of (room.players || [])) {
        if (p && p.id) broadcastWallet(p.id);
      }
    }
  });

  // Lay down melds onto the table ("ውረድ")
  socket.on('lay_down_melds', ({ roomId, userId, melds }) => {
    const room = rooms.get(roomId);
    if (!room || !isSocketOwner(socket, room, userId)) return;
    const res = room.layDownMelds(userId, melds);
    if (!res.success) return socket.emit('error_msg', res.message);
    broadcastRoomUpdate(room);
  });

  // Penalty: Player committed to ground but could not reach 41 -> FORFEIT!
  socket.on('forfeit_ground_fail', ({ roomId, userId }) => {
    const room = rooms.get(roomId);
    if (!room || !isSocketOwner(socket, room, userId)) return;
    const res = room.forfeitFromFailedGround(userId);
    broadcastRoomUpdate(room);
    if (res && !res.gameFinished && res.eliminatedId) {
      io.to(room.roomId).emit('player_eliminated', {
        roomId: room.roomId,
        loserId: res.eliminatedId,
        loserName: room.getPlayerName(res.eliminatedId),
        message: `❌ ${room.getPlayerName(res.eliminatedId)} ከመሬት ስቦ 41 ስላላወረደ ተሸንፎ ወጥቷል! ቀሪዎቹ ተጫዋቾች ይቀጥላሉ!`
      });
    }
    for (const p of (room.players || [])) {
      if (p && p.id) broadcastWallet(p.id);
    }
  });

  // Discard Card (to ground or to Gebi)
  socket.on('discard_card', ({ roomId, userId, cardId, toGebi, melds }) => {
    const room = rooms.get(roomId);
    if (!room || !isSocketOwner(socket, room, userId)) return;
    const res = room.discardCard(userId, cardId, toGebi, melds);
    if (!res.success) return socket.emit('error_msg', res.message);

    broadcastRoomUpdate(room);
    if (res.eliminatedId) {
      io.to(room.roomId).emit('player_eliminated', {
        roomId: room.roomId,
        loserId: res.eliminatedId,
        loserName: room.getPlayerName(res.eliminatedId),
        message: `❌ ${room.getPlayerName(res.eliminatedId)} ከመሬት ስቦ 41 ስላላወረደ ተሸንፎ ወጥቷል! ቀሪዎቹ ተጫዋቾች ይቀጥላሉ!`
      });
    }

    // If next turn belongs to Bot, trigger Bot move!
    if (room.status === 'PLAYING' && room.currentTurnPlayerId && room.currentTurnPlayerId.startsWith('bot_')) {
      handleBotTurn(room);
    }
  });

  // Client notifies server when visible 60s turn timer hits 0s
  socket.on('check_conquer_timeout', ({ roomId }) => {
    const room = rooms.get(roomId);
    if (room && room.status === 'PLAYING') {
      room.checkTurnTimeout();
    }
  });

  // Rule 8: Poke Player
  socket.on('poke_player', ({ roomId, userId }) => {
    const room = rooms.get(roomId);
    if (!room) return;

    const res = room.triggerPoke(userId, (winnerId, reason, payout) => {
      broadcastRoomUpdate(room);
      for (const p of (room.players || [])) {
        if (p && p.id) broadcastWallet(p.id);
      }
    });

    if (!res.success) return socket.emit('error_msg', res.message);
    broadcastRoomUpdate(room);
  });

  // Rule 9 & 13: Joker Swap
  socket.on('swap_joker', ({ roomId, userId, targetOwnerId, meldIndex, naturalCardId }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    const res = room.swapJoker(userId, targetOwnerId, meldIndex, naturalCardId);
    if (!res.success) return socket.emit('error_msg', res.message);
    broadcastRoomUpdate(room);
  });

  // Rule: Attach card to table meld (ገቢ ማድረግ)
  socket.on('attach_gebi_card', ({ roomId, userId, targetOwnerId, meldIndex, cardId }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    const res = room.attachGebiCard(userId, targetOwnerId, meldIndex, cardId);
    if (!res.success) return socket.emit('error_msg', res.message);
    broadcastRoomUpdate(room);
  });

  // ==========================================
  // SEKA (ሴካ) SOCKET EVENTS
  // ==========================================

  // Create Seka Table
  socket.on('create_seka_room', async ({ userId, name, stakeAmount, maxPlayers, jokerDouble, authToken } = {}) => {
    if (rejectIfMaintenance(socket)) return;
    if (!verifyRealMoneySocketUser(userId, authToken)) return;
    const userKey = String(userId);
    if (_creatingRoomUsers.has(userKey)) {
      return socket.emit('error_msg', '⏳ ጨዋታ በመፍጠር ላይ ነዎት፤ ትንሽ ይጠብቁ...');
    }
    _creatingRoomUsers.add(userKey);
    try {
      cleanupUserFreeBotGames(userId, socket);
      const activeCheck = hasActivePlayingOrCuttingRoom(userId);
      if (activeCheck.blocked) return socket.emit('error_msg', activeCheck.message);

      await walletManager.ensureLoaded();
      const stake = Math.floor(Number(stakeAmount) || 0);
      const hasJokerDouble = !!jokerDouble;
      const requiredBalance = hasJokerDouble ? stake * 2 : stake;
      if (stake < 10) {
        return socket.emit('error_msg', '⚠️ ዝቅተኛው የውርርድ መጠን 10 ብር ነው!');
      }
      const userWallet = await walletManager.getWalletAsync(userId);
      if (!userWallet || userWallet.balance < requiredBalance) {
        const bal = userWallet ? userWallet.balance : 0;
        return socket.emit('error_msg', hasJokerDouble
          ? `⚠️ በቂ balance የለዎትም! ጆከር ለመሬት ON ስለሆነ ቢያንስ 2× (${requiredBalance.toLocaleString()} ETB) ያስፈልጋል፤ ያለዎት ሂሳብ ${bal.toLocaleString()} ETB ነው።`
          : `⚠️ በቂ balance የለዎትም! ያለዎት ሂሳብ ${bal.toLocaleString()} ETB ሲሆን የውርርድ መጠኑ ${stake.toLocaleString()} ETB ነው። እባክዎ መጀመሪያ Deposit ያድርጉ ወይም አነስ ያለ ውርርድ ይምረጡ።`);
      }

      const activeAfterAwait = hasActivePlayingOrCuttingRoom(userId);
      if (activeAfterAwait.blocked) return socket.emit('error_msg', activeAfterAwait.message);

      // Block creating a second room while user already has an active waiting room
      const hasWaitingSeka = Array.from(sekaRooms.values()).some(
        r => r.status === 'WAITING' && r.creator && r.creator.id === userId && (!r.expiresAt || Date.now() < r.expiresAt)
      );
      const hasWaitingConquer = Array.from(rooms.values()).some(
        r => r.status === 'WAITING' && r.creator && r.creator.id === userId && (!r.expiresAt || Date.now() < r.expiresAt)
      );
      const hasWaitingDama = Array.from(damaRooms.values()).some(
        r => r.status === 'WAITING' && r.creator && r.creator.id === userId && (!r.expiresAt || Date.now() < r.expiresAt)
      );
      if (hasWaitingSeka || hasWaitingConquer || hasWaitingDama) {
        return socket.emit('error_msg', '⏳ ቀድሞ የፈጠሩት ጨዋታ አለ! ጊዜው እስኪያልቅ (Expire እስኪያደርግ) ድረስ ሌላ ጨዋታ መፍጠር አይችሉም።');
      }

      removeUserAsJoinerFromWaitingRooms(userId);
      const roomId = generateUniqueRoomId('seka', sekaRooms);
      const numPlayers = Number(maxPlayers) === 3 ? 3 : 2;
      const room = new SekaGameRoom(roomId, { id: userId, name, socketId: socket.id }, stake, numPlayers, {
        jokerDouble: hasJokerDouble
      });
      attachSekaRoomCallbacks(room);
      room.createdAt = Date.now();
      room.expiresAt = Date.now() + 60 * 1000; // 1-minute expiration if no opponent joins
      room.expireTimeout = setTimeout(() => {
        if (room.status === 'WAITING') {
          room.status = 'EXPIRED';
          walletManager.refundEscrow(room.roomId);
          if (room.creator && room.creator.id) {
            broadcastWallet(room.creator.id);
          }
          const expiredMsg = '⏳ በ 60 ሰከንድ ውስጥ ተጋጣሚ ስላልገባ የሴካ ጨዋታው ተሰርዟል! አሁን አዲስ ጨዋታ መፍጠር ይችላሉ።';
          notifyWaitingRoomExpired(room, expiredMsg);
          sekaRooms.delete(roomId);
          io.emit('rooms_updated');
        }
      }, 60 * 1000);

      sekaRooms.set(roomId, room);
      socketPlayerMap.set(socket.id, { userId, name, roomId, gameType: 'SEKA' });

      socket.join(roomId);
      socket.emit('seka_room_created', { roomId, expiresAt: room.expiresAt, expiresIn: 60, stakeAmount: room.stakeAmount });
      broadcastSekaRoomUpdate(room);
      io.emit('rooms_updated');
    } finally {
      _creatingRoomUsers.delete(userKey);
    }
  });

  // Join Seka Table
  socket.on('join_seka_room', async ({ roomId, userId, name, authToken } = {}) => {
    if (rejectIfMaintenance(socket)) return;
    if (!verifyRealMoneySocketUser(userId, authToken)) return;
    const room = sekaRooms.get(roomId);
    if (!room || room.status !== 'WAITING') return socket.emit('error_msg', 'Seka room expired or not found');
    const userKey = String(userId);
    if (_creatingRoomUsers.has(userKey)) {
      return socket.emit('error_msg', '⏳ ጥያቄዎ እየተሰራ ነው፤ ትንሽ ይጠብቁ...');
    }
    if (room._joiningLock) return socket.emit('error_msg', '⏳ ጨዋታው እየተጀመረ ነው፤ ትንሽ ይጠብቁ...');

    _creatingRoomUsers.add(userKey);
    room._joiningLock = true;
    try {
      await walletManager.ensureLoaded();
      if (sekaRooms.get(roomId) !== room || room.status !== 'WAITING') {
        return socket.emit('error_msg', 'Seka room expired or already started');
      }

      if (!ensureWaitingRoomParticipantsAlive(room, sekaRooms)) {
        return socket.emit('error_msg', '⚠️ የጨዋታው ፈጣሪ ወጥቷል፤ ሌላ ጨዋታ ይምረጡ ወይም ይፍጠሩ!');
      }

      const prep = prepareUserToJoinRoom(userId, roomId);
      if (prep.blocked) return socket.emit('error_msg', prep.message);

      // Preload fresh wallets for all participants before lockEscrow runs
      for (const p of (room.players || [])) {
        if (p && p.id) await walletManager.getWalletAsync(p.id);
      }
      const userWallet = await walletManager.getWalletAsync(userId);

      // Re-check room validity after async awaits
      if (sekaRooms.get(roomId) !== room || room.status !== 'WAITING') {
        return socket.emit('error_msg', '⏳ ጨዋታው ጊዜው አልፏል ወይም ተይዟል፤ ሌላ ጨዋታ ይምረጡ!');
      }
      if (!ensureWaitingRoomParticipantsAlive(room, sekaRooms)) {
        return socket.emit('error_msg', '⚠️ የጨዋታው ፈጣሪ ወጥቷል፤ ሌላ ጨዋታ ይምረጡ ወይም ይፍጠሩ!');
      }

      const stake = room.stakeAmount || 100;
      const requiredBalance = room.doubleEnabled ? stake * 2 : stake;
      if (!userWallet || userWallet.balance < requiredBalance) {
        const bal = userWallet ? userWallet.balance : 0;
        return socket.emit('error_msg', room.doubleEnabled
          ? `⚠️ በቂ balance የለዎትም! ጆከር ለመሬት ON ስለሆነ ቢያንስ 2× (${requiredBalance.toLocaleString()} ETB) ያስፈልጋል፤ ያለዎት ሂሳብ ${bal.toLocaleString()} ETB ነው።`
          : `⚠️ በቂ balance የለዎትም! ያለዎት ሂሳብ ${bal.toLocaleString()} ETB ሲሆን የውርርድ መጠኑ ${stake.toLocaleString()} ETB ነው። እባክዎ መጀመሪያ Deposit ያድርጉ።`);
      }

      const result = room.join({ id: userId, name, socketId: socket.id });
      if (!result.success) return socket.emit('error_msg', result.message);

      if (room.status === 'PLAYING' && room.expireTimeout) {
        clearTimeout(room.expireTimeout);
        room.expireTimeout = null;
      }

      socketPlayerMap.set(socket.id, { userId, name, roomId, gameType: 'SEKA' });
      socket.join(roomId);

      for (const p of room.players) {
        if (p && p.id) {
          if (room.status !== 'WAITING') expireUserWaitingRooms(p.id, roomId);
          broadcastWallet(p.id);
        }
      }
      io.emit('rooms_updated');
      broadcastSekaRoomUpdate(room);
    } finally {
      room._joiningLock = false;
      _creatingRoomUsers.delete(userKey);
    }
  });

  // Play Seka against AI Bot (Free Practice - no balance deducted or added)
  socket.on('play_seka_bot', ({ userId, name } = {}) => {
    if (rejectIfMaintenance(socket)) return;
    if (!userId) return;
    const regW = walletManager.peekWallet(userId);
    if (regW && regW.phone && socket.verifiedUserId !== userId) {
      return socket.emit('auth_required', { message: '🔐 ለደህንነት ሲባል እባክዎ የይለፍ ቃልዎን አስገብተው እንደገና ይግቡ።' });
    }
    cleanupUserFreeBotGames(userId, socket);
    removeUserAsJoinerFromWaitingRooms(userId);
    const roomId = `seka_bot_${Math.floor(1000 + Math.random() * 9000)}`;
    const room = new SekaGameRoom(roomId, { id: userId, name, socketId: socket.id }, 0);
    room.isFreeBot = true;
    attachSekaRoomCallbacks(room);
    sekaRooms.set(roomId, room);
    socketPlayerMap.set(socket.id, { userId, name, roomId, gameType: 'SEKA' });
    socket.join(roomId);

    const botId = `bot_${uuidv4().slice(0, 6)}`;
    const botResult = room.join({ id: botId, name: 'Seka Bot (AI)', socketId: null, isBot: true });
    if (!botResult.success) return socket.emit('error_msg', botResult.message);

    socket.emit('seka_room_created', { roomId, isBot: true });
    broadcastSekaRoomUpdate(room);

    // If bot has the first turn (e.g. if bot were creator), trigger bot
    if (room.currentTurnPlayerId === botId) {
      handleSekaBotTurn(room);
    }
  });

  // Draw Card in Seka (free draw from deck or ground)
  socket.on('draw_seka_card', ({ roomId, userId, source }) => {
    const room = sekaRooms.get(roomId);
    if (!room || !isSocketOwner(socket, room, userId)) return;
    const res = room.drawCard(userId, source);
    if (!res.success) return socket.emit('error_msg', res.message);
    broadcastSekaRoomUpdate(room);
  });

  // Discard Card in Seka
  socket.on('discard_seka_card', ({ roomId, userId, cardId, melds }) => {
    const room = sekaRooms.get(roomId);
    if (!room || !isSocketOwner(socket, room, userId)) return;
    const res = room.discardCard(userId, cardId, melds);
    if (!res.success) return socket.emit('error_msg', res.message);
    broadcastSekaRoomUpdate(room);

    if (room.status === 'PLAYING' && room.currentTurnPlayerId && room.currentTurnPlayerId.startsWith('bot_')) {
      handleSekaBotTurn(room);
    }
  });

  // Claim Seka Win (2 Tris + 1 Quatris + 1 Discard)
  socket.on('claim_seka_win', ({ roomId, userId, discardCardId }) => {
    const room = sekaRooms.get(roomId);
    if (!room || !isSocketOwner(socket, room, userId)) return;
    const res = room.claimWin(userId, discardCardId);
    if (!res.success) return socket.emit('error_msg', res.message);
    broadcastSekaRoomUpdate(room);
  });

  // Client notifies server when visible 60s Seka turn timer hits 0s
  socket.on('check_seka_timeout', ({ roomId }) => {
    const room = sekaRooms.get(roomId);
    if (room && room.status === 'PLAYING' && typeof room.checkTurnTimeout === 'function') {
      room.checkTurnTimeout();
    }
  });

  socket.on('leave_seka_room', ({ roomId, userId }) => {
    handleLeaveWaitingRoom(sekaRooms, 'SEKA', roomId, userId);
  });

  // ==========================================
  // DAMA (ዳማ) SOCKET EVENTS
  // ==========================================

  // Create Dama Table
  socket.on('create_dama_room', async ({ userId, name, stakeAmount, damaMode, authToken } = {}) => {
    if (rejectIfMaintenance(socket)) return;
    if (!verifyRealMoneySocketUser(userId, authToken)) return;
    const userKey = String(userId);
    if (_creatingRoomUsers.has(userKey)) {
      return socket.emit('error_msg', '⏳ ጨዋታ በመፍጠር ላይ ነዎት፤ ትንሽ ይጠብቁ...');
    }
    _creatingRoomUsers.add(userKey);
    try {
      cleanupUserFreeBotGames(userId, socket);
      const activeCheck = hasActivePlayingOrCuttingRoom(userId);
      if (activeCheck.blocked) return socket.emit('error_msg', activeCheck.message);

      await walletManager.ensureLoaded();
      const stake = Math.floor(Number(stakeAmount) || 0);
      const mode = damaMode === 'tankegna' ? 'tankegna' : 'egregna';
      if (stake < 10) {
        return socket.emit('error_msg', '⚠️ ዝቅተኛው የውርርድ መጠን 10 ብር ነው!');
      }
      const userWallet = await walletManager.getWalletAsync(userId);
      if (!userWallet || userWallet.balance < stake) {
        const bal = userWallet ? userWallet.balance : 0;
        return socket.emit('error_msg', `⚠️ በቂ balance የለዎትም! ያለዎት ሂሳብ ${bal.toLocaleString()} ETB ሲሆን የውርርድ መጠኑ ${stake.toLocaleString()} ETB ነው።`);
      }

      const activeAfterAwait = hasActivePlayingOrCuttingRoom(userId);
      if (activeAfterAwait.blocked) return socket.emit('error_msg', activeAfterAwait.message);

      const hasWaitingSeka = Array.from(sekaRooms.values()).some(
        r => r.status === 'WAITING' && r.creator && r.creator.id === userId && (!r.expiresAt || Date.now() < r.expiresAt)
      );
      const hasWaitingConquer = Array.from(rooms.values()).some(
        r => r.status === 'WAITING' && r.creator && r.creator.id === userId && (!r.expiresAt || Date.now() < r.expiresAt)
      );
      const hasWaitingDama = Array.from(damaRooms.values()).some(
        r => r.status === 'WAITING' && r.creator && r.creator.id === userId && (!r.expiresAt || Date.now() < r.expiresAt)
      );
      if (hasWaitingSeka || hasWaitingConquer || hasWaitingDama) {
        return socket.emit('error_msg', '⏳ ቀድሞ የፈጠሩት ጨዋታ አለ! ጊዜው እስኪያልቅ (Expire እስኪያደርግ) ድረስ ሌላ ጨዋታ መፍጠር አይችሉም።');
      }

      removeUserAsJoinerFromWaitingRooms(userId);
      const roomId = generateUniqueRoomId('dama', damaRooms);
      const room = new DamaGameRoom(roomId, { id: userId, name, socketId: socket.id }, stake, { mode });
      attachDamaRoomCallbacks(room);
      room.createdAt = Date.now();
      room.expiresAt = Date.now() + 60 * 1000;
      room.expireTimeout = setTimeout(() => {
        if (room.status === 'WAITING') {
          room.status = 'EXPIRED';
          walletManager.refundEscrow(room.roomId);
          if (room.creator && room.creator.id) broadcastWallet(room.creator.id);
          const expiredMsg = '⏳ በ 60 ሰከንድ ውስጥ ተጋጣሚ ስላልገባ የዳማ ጨዋታው ተሰርዟል! አሁን አዲስ ጨዋታ መፍጠር ይችላሉ።';
          notifyWaitingRoomExpired(room, expiredMsg);
          damaRooms.delete(roomId);
          io.emit('rooms_updated');
        }
      }, 60 * 1000);

      damaRooms.set(roomId, room);
      socketPlayerMap.set(socket.id, { userId, name, roomId, gameType: 'DAMA' });
      socket.join(roomId);
      socket.emit('dama_room_created', { roomId, expiresAt: room.expiresAt, expiresIn: 60, stakeAmount: room.stakeAmount, damaMode: room.mode });
      broadcastDamaRoomUpdate(room);
      io.emit('rooms_updated');
    } finally {
      _creatingRoomUsers.delete(userKey);
    }
  });

  // Join Dama Table
  socket.on('join_dama_room', async ({ roomId, userId, name, authToken } = {}) => {
    if (rejectIfMaintenance(socket)) return;
    if (!verifyRealMoneySocketUser(userId, authToken)) return;
    const room = damaRooms.get(roomId);
    if (!room || room.status !== 'WAITING') return socket.emit('error_msg', 'Dama room expired or not found');
    const userKey = String(userId);
    if (_creatingRoomUsers.has(userKey)) {
      return socket.emit('error_msg', '⏳ ጥያቄዎ እየተሰራ ነው፤ ትንሽ ይጠብቁ...');
    }
    if (room._joiningLock) return socket.emit('error_msg', '⏳ ጨዋታው እየተጀመረ ነው፤ ትንሽ ይጠብቁ...');

    _creatingRoomUsers.add(userKey);
    room._joiningLock = true;
    try {
      await walletManager.ensureLoaded();
      if (damaRooms.get(roomId) !== room || room.status !== 'WAITING') {
        return socket.emit('error_msg', 'Dama room expired or already started');
      }

      if (!ensureWaitingRoomParticipantsAlive(room, damaRooms)) {
        return socket.emit('error_msg', '⚠️ የጨዋታው ፈጣሪ ወጥቷል፤ ሌላ ጨዋታ ይምረጡ ወይም ይፍጠሩ!');
      }

      const prep = prepareUserToJoinRoom(userId, roomId);
      if (prep.blocked) return socket.emit('error_msg', prep.message);

      for (const p of (room.players || [])) {
        if (p && p.id) await walletManager.getWalletAsync(p.id);
      }
      const userWallet = await walletManager.getWalletAsync(userId);

      if (damaRooms.get(roomId) !== room || room.status !== 'WAITING') {
        return socket.emit('error_msg', '⏳ ጨዋታው ጊዜው አልፏል ወይም ተይዟል፤ ሌላ ጨዋታ ይምረጡ!');
      }
      if (!ensureWaitingRoomParticipantsAlive(room, damaRooms)) {
        return socket.emit('error_msg', '⚠️ የጨዋታው ፈጣሪ ወጥቷል፤ ሌላ ጨዋታ ይምረጡ ወይም ይፍጠሩ!');
      }

      const stake = room.stakeAmount || 10;
      if (!userWallet || userWallet.balance < stake) {
        const bal = userWallet ? userWallet.balance : 0;
        return socket.emit('error_msg', `⚠️ በቂ balance የለዎትም! ያለዎት ሂሳብ ${bal.toLocaleString()} ETB ሲሆን የውርርድ መጠኑ ${stake.toLocaleString()} ETB ነው።`);
      }

      const result = room.join({ id: userId, name, socketId: socket.id });
      if (!result.success) return socket.emit('error_msg', result.message);

      if (room.status === 'PLAYING' && room.expireTimeout) {
        clearTimeout(room.expireTimeout);
        room.expireTimeout = null;
      }

      socketPlayerMap.set(socket.id, { userId, name, roomId, gameType: 'DAMA' });
      socket.join(roomId);

      for (const p of room.players) {
        if (p && p.id) {
          if (room.status !== 'WAITING') expireUserWaitingRooms(p.id, roomId);
          broadcastWallet(p.id);
        }
      }
      io.emit('rooms_updated');
      broadcastDamaRoomUpdate(room);
    } finally {
      room._joiningLock = false;
      _creatingRoomUsers.delete(userKey);
    }
  });

  // Play Dama against AI Bot (Free Practice)
  socket.on('play_dama_bot', ({ userId, name, damaMode } = {}) => {
    if (rejectIfMaintenance(socket)) return;
    if (!userId) return;
    const regW = walletManager.peekWallet(userId);
    if (regW && regW.phone && socket.verifiedUserId !== userId) {
      return socket.emit('auth_required', { message: '🔐 ለደህንነት ሲባል እባክዎ የይለፍ ቃልዎን አስገብተው እንደገና ይግቡ።' });
    }
    cleanupUserFreeBotGames(userId, socket);
    removeUserAsJoinerFromWaitingRooms(userId);
    const roomId = `dama_bot_${Math.floor(1000 + Math.random() * 9000)}`;
    const mode = damaMode === 'tankegna' ? 'tankegna' : 'egregna';
    const room = new DamaGameRoom(roomId, { id: userId, name, socketId: socket.id }, 0, { mode });
    room.isFreeBot = true;
    attachDamaRoomCallbacks(room);
    damaRooms.set(roomId, room);
    socketPlayerMap.set(socket.id, { userId, name, roomId, gameType: 'DAMA' });
    socket.join(roomId);

    const botId = `bot_${uuidv4().slice(0, 6)}`;
    const botResult = room.join({ id: botId, name: 'Dama Bot (AI)', socketId: null, isBot: true });
    if (!botResult.success) return socket.emit('error_msg', botResult.message);

    socket.emit('dama_room_created', { roomId, isBot: true, damaMode: mode });
    broadcastDamaRoomUpdate(room);
  });

  // Make a move in Dama
  socket.on('dama_move', ({ roomId, userId, fromR, fromC, toR, toC }) => {
    const room = damaRooms.get(roomId);
    if (!room) return socket.emit('error_msg', 'ጨዋታው አልቋል ወይም አልተገኘም!');
    if (!isSocketOwner(socket, room, userId)) {
      return socket.emit('error_msg', '⚠️ ግንኙነቱ ተቋርጧል — ገጹን አድሰው እንደገና ይሞክሩ');
    }
    const res = room.makeMove(userId, fromR, fromC, toR, toC);
    if (!res.success) return socket.emit('error_msg', res.message);

    broadcastDamaRoomUpdate(room);

    if (room.status === 'PLAYING' && room.currentTurnPlayerId && room.currentTurnPlayerId.startsWith('bot_')) {
      handleDamaBotTurn(room);
    }
  });

  socket.on('dama_efeta', ({ roomId, userId, targetR, targetC }) => {
    const room = damaRooms.get(roomId);
    if (!room) return socket.emit('error_msg', 'ጨዋታው አልቋል ወይም አልተገኘም!');
    if (!isSocketOwner(socket, room, userId)) {
      return socket.emit('error_msg', '⚠️ ግንኙነቱ ተቋርጧል — ገጹን አድሰው እንደገና ይሞክሩ');
    }
    const res = room.callEfeta(userId, targetR, targetC);
    if (!res.success) return socket.emit('error_msg', res.message);
    if (!res.hit) return socket.emit('error_msg', res.message);
    io.to(roomId).emit('dama_efeta_hit', { byUserId: userId, message: '🖐️ እፈታ! ጠጠር ተነስቷል!' });
    broadcastDamaRoomUpdate(room);
  });

  socket.on('check_dama_timeout', ({ roomId }) => {
    const room = damaRooms.get(roomId);
    if (room && room.status === 'PLAYING') {
      room.checkTurnTimeout();
    }
  });

  // Leave Dama Waiting Room
  socket.on('leave_dama_room', ({ roomId, userId }) => {
    handleLeaveWaitingRoom(damaRooms, 'DAMA', roomId, userId);
  });

  // End a Free Bot Practice Game immediately when player leaves it
  socket.on('end_free_bot_game', ({ roomId, userId }) => {
    cleanupUserFreeBotGames(userId, socket, roomId || null);
  });

  // Player temporarily leaves playing table (1-minute return window)
  socket.on('leave_seka_table_temp', ({ roomId, userId }) => {
    const dRoom = damaRooms.get(roomId);
    if (dRoom && dRoom.status === 'PLAYING' && isSocketOwner(socket, dRoom, userId)) {
      dRoom.playerLeaveTemp(userId, dRoom.onLeaveTimeoutCallback);
      broadcastDamaRoomUpdate(dRoom);
      return;
    }
    const sRoom = sekaRooms.get(roomId);
    if (sRoom && sRoom.status === 'PLAYING' && isSocketOwner(socket, sRoom, userId)) {
      sRoom.playerLeaveTemp(userId, sRoom.onLeaveTimeoutCallback);
      broadcastSekaRoomUpdate(sRoom);
      return;
    }
    const cRoom = rooms.get(roomId);
    if (cRoom && cRoom.status === 'PLAYING' && isSocketOwner(socket, cRoom, userId)) {
      cRoom.playerLeaveTemp(userId, cRoom.onLeaveTimeoutCallback);
      broadcastRoomUpdate(cRoom);
    }
  });

  // Player returns to table within 1-minute window
  socket.on('return_to_seka_table', ({ roomId, userId, authToken } = {}) => {
    if (!verifyRealMoneySocketUser(userId, authToken)) return;
    const dRoom = damaRooms.get(roomId);
    if (dRoom) {
      const p = dRoom.players && dRoom.players.find(pl => pl && pl.id === userId);
      if (p) p.socketId = socket.id;
      if (dRoom.creator && dRoom.creator.id === userId) dRoom.creator.socketId = socket.id;
      if (dRoom.joiner && dRoom.joiner.id === userId) dRoom.joiner.socketId = socket.id;
      socketPlayerMap.set(socket.id, { userId, name: p ? p.name : '', roomId, gameType: 'DAMA' });
      dRoom.playerReturn(userId);
      socket.join(roomId);
      broadcastDamaRoomUpdate(dRoom);
      return;
    }
    const sRoom = sekaRooms.get(roomId);
    if (sRoom) {
      const p = sRoom.players && sRoom.players.find(pl => pl && pl.id === userId);
      if (p) p.socketId = socket.id;
      if (sRoom.creator && sRoom.creator.id === userId) sRoom.creator.socketId = socket.id;
      if (sRoom.joiner && sRoom.joiner.id === userId) sRoom.joiner.socketId = socket.id;
      socketPlayerMap.set(socket.id, { userId, name: p ? p.name : '', roomId, gameType: 'SEKA' });
      sRoom.playerReturn(userId);
      socket.join(roomId);
      broadcastSekaRoomUpdate(sRoom);
      return;
    }
    const cRoom = rooms.get(roomId);
    if (cRoom) {
      const p = cRoom.players && cRoom.players.find(pl => pl && pl.id === userId);
      if (p) p.socketId = socket.id;
      if (cRoom.creator && cRoom.creator.id === userId) cRoom.creator.socketId = socket.id;
      if (cRoom.joiner && cRoom.joiner.id === userId) cRoom.joiner.socketId = socket.id;
      socketPlayerMap.set(socket.id, { userId, name: p ? p.name : '', roomId });
      cRoom.playerReturn(userId);
      socket.join(roomId);
      broadcastRoomUpdate(cRoom);
    }
  });

  // Handle automatic reconnection on page refresh (F5 / reload)
  function tryReconnectIntoRoom(room, rId, userId, gameType, successEvent, stateEvent, broadcastFn) {
    if (!room || room.status === 'FINISHED' || room.status === 'EXPIRED') return false;
    const pObj = room.players ? room.players.find(p => p && p.id === userId) : null;
    const isPlayer = !!pObj || (room.creator && room.creator.id === userId) || (room.joiner && room.joiner.id === userId);
    const isEliminated = room.eliminatedPlayers && room.eliminatedPlayers.has(userId);
    const validStatuses = gameType === 'CONQUER'
      ? (room.status === 'PLAYING' || room.status === 'WAITING' || room.status === 'CUTTING_JOKER')
      : (room.status === 'PLAYING' || room.status === 'WAITING');
    if (!isPlayer || isEliminated || !validStatuses) return false;

    if (pObj) pObj.socketId = socket.id;
    if (room.creator && room.creator.id === userId) {
      room.creator.socketId = socket.id;
      room._creatorDisconnected = false;
    }
    if (room.joiner && room.joiner.id === userId) room.joiner.socketId = socket.id;
    const pName = pObj ? pObj.name : ((room.creator && room.creator.id === userId) ? room.creator.name : (room.joiner ? room.joiner.name : ''));
    socketPlayerMap.set(socket.id, { userId, name: pName, roomId: rId, gameType });
    socket.join(rId);
    socket.emit(successEvent, { roomId: rId, status: room.status });
    if (room.status !== 'WAITING') {
      if (room._cuttingLeaveTimeouts && room._cuttingLeaveTimeouts[userId]) {
        clearTimeout(room._cuttingLeaveTimeouts[userId]);
        delete room._cuttingLeaveTimeouts[userId];
      }
      if (typeof room.playerReturn === 'function') {
        var _wasTempLeft = !!(room.temporarilyLeft && room.temporarilyLeft[userId]);
        room.playerReturn(userId);
      } else {
        var _wasTempLeft = false;
      }
      if (!socket._lastStateEmitAt) socket._lastStateEmitAt = new Map();
      const lastEmit = socket._lastStateEmitAt.get(rId) || 0;
      const now = Date.now();
      if (_wasTempLeft) {
        socket._lastStateEmitAt.set(rId, now);
        broadcastFn(room);
      } else if (now - lastEmit >= 1500) {
        socket._lastStateEmitAt.set(rId, now);
        const statePayload = gameType === 'CONQUER' ? room.getClientState(userId) : room.getPublicState(userId);
        socket.emit(stateEvent, statePayload);
      }
    }
    return true;
  }

  socket.on('sync_game_state', ({ roomId, userId, authToken } = {}) => {
    if (!userId) return;
    if (authToken) {
      const v = verifyAuthToken(authToken, 'user');
      if (v && v.sub) {
        socket.verifiedUserId = v.sub;
        socket.authToken = authToken;
      }
    }
    const findTargetRoom = (roomMap) => {
      if (roomId && roomMap.has(roomId)) {
        const r = roomMap.get(roomId);
        if (r && r.players && r.players.some(p => p && p.id === userId)) return r;
      }
      for (const r of roomMap.values()) {
        if (r && !r.isFreeBot && r.status !== 'EXPIRED' && r.status !== 'FINISHED' && r.players && r.players.some(p => p && p.id === userId)) {
          return r;
        }
      }
      return null;
    };
    const syncEntry = [
      { room: findTargetRoom(damaRooms), ev: 'dama_game_state', getState: (r) => r.getPublicState(userId) },
      { room: findTargetRoom(sekaRooms), ev: 'seka_game_state', getState: (r) => r.getPublicState(userId) },
      { room: findTargetRoom(rooms), ev: 'game_state', getState: (r) => r.getClientState(userId) }
    ].find(item => !!item.room);
    if (!syncEntry) return;
    const targetRoom = syncEntry.room;
    if (!targetRoom.isFreeBot && targetRoom.stakeAmount > 0 && socket.verifiedUserId !== userId) return;
    const pObj = targetRoom.players && targetRoom.players.find(p => p && p.id === userId);
    if (pObj) pObj.socketId = socket.id;
    if (targetRoom.creator && targetRoom.creator.id === userId) targetRoom.creator.socketId = socket.id;
    if (targetRoom.joiner && targetRoom.joiner.id === userId) targetRoom.joiner.socketId = socket.id;
    socket.join(targetRoom.roomId);
    socket.emit(syncEntry.ev, syncEntry.getState(targetRoom));
  });

  socket.on('reconnect_active_game', ({ roomId, userId, authToken } = {}) => {
    if (!verifyRealMoneySocketUser(userId, authToken)) return;
    if (roomId) {
      if (tryReconnectIntoRoom(damaRooms.get(roomId), roomId, userId, 'DAMA', 'dama_reconnect_success', 'dama_game_state', broadcastDamaRoomUpdate)) return;
      if (tryReconnectIntoRoom(sekaRooms.get(roomId), roomId, userId, 'SEKA', 'seka_reconnect_success', 'seka_game_state', broadcastSekaRoomUpdate)) return;
      if (tryReconnectIntoRoom(rooms.get(roomId), roomId, userId, 'CONQUER', 'conquer_reconnect_success', 'game_state', broadcastRoomUpdate)) return;
    }
    // Fallback: even if client held a stale/expired roomId, recover into any live room where userId is actively playing!
    for (const [rId, r] of sekaRooms.entries()) {
      if (r && !r.isFreeBot && tryReconnectIntoRoom(r, rId, userId, 'SEKA', 'seka_reconnect_success', 'seka_game_state', broadcastSekaRoomUpdate)) return;
    }
    for (const [rId, r] of rooms.entries()) {
      if (r && !r.isFreeBot && tryReconnectIntoRoom(r, rId, userId, 'CONQUER', 'conquer_reconnect_success', 'game_state', broadcastRoomUpdate)) return;
    }
    for (const [rId, r] of damaRooms.entries()) {
      if (r && !r.isFreeBot && tryReconnectIntoRoom(r, rId, userId, 'DAMA', 'dama_reconnect_success', 'dama_game_state', broadcastDamaRoomUpdate)) return;
    }
    socket.emit('active_room_expired', { roomId });
  });

  function isStaleDisconnectForRoom(room, userId, disconnectedSocketId) {
    if (!room || !userId) return true;
    if (room.isFreeBot) return true;
    const p = room.players && room.players.find(pl => pl && pl.id === userId);
    if (!p) return true;
    if (p.socketId && p.socketId !== disconnectedSocketId) return true;
    for (const [sId, pInfo] of socketPlayerMap.entries()) {
      if (sId !== disconnectedSocketId && pInfo.userId === userId && pInfo.roomId === room.roomId) {
        return true;
      }
    }
    return false;
  }

  function scheduleWaitingRoomDisconnectCleanup(room, roomMap, userId) {
    if (!room || room.status !== 'WAITING') return;
    if (!findLiveSocketForUser(userId)) {
      room._creatorDisconnected = true;
    }
    setTimeout(() => {
      if (room.status !== 'WAITING') return;
      if (!findLiveSocketForUser(userId)) {
        if (room.expireTimeout) clearTimeout(room.expireTimeout);
        room.clearAllTimers();
        room.status = 'EXPIRED';
        walletManager.refundEscrow(room.roomId);
        roomMap.delete(room.roomId);
        io.emit('rooms_updated');
      } else {
        room._creatorDisconnected = false;
      }
    }, 5000);
  }

  function scheduleWaitingJoinerDisconnectCleanup(room, gameType, userId) {
    if (!room || room.status !== 'WAITING' || !userId) return;
    setTimeout(() => {
      if (room.status !== 'WAITING') return;
      if (!findLiveSocketForUser(userId)) {
        if (removeJoinerFromWaitingRoom(room, gameType, userId)) {
          io.emit('rooms_updated');
        }
      }
    }, 5000);
  }

  socket.on('disconnect', () => {
    const playerInfo = socketPlayerMap.get(socket.id);
    socketPlayerMap.delete(socket.id);

    if (playerInfo && playerInfo.roomId) {
      const sRoom = sekaRooms.get(playerInfo.roomId);
      if (sRoom) {
        if (sRoom.isFreeBot && playerInfo.userId) {
          const uid = playerInfo.userId;
          const rId = sRoom.roomId;
          setTimeout(() => {
            if (!findLiveSocketForUser(uid)) cleanupUserFreeBotGames(uid, null, rId);
          }, 5000);
        } else if (sRoom.status === 'PLAYING' && !isStaleDisconnectForRoom(sRoom, playerInfo.userId, socket.id)) {
          sRoom.playerLeaveTemp(playerInfo.userId, sRoom.onLeaveTimeoutCallback);
          broadcastSekaRoomUpdate(sRoom);
        } else if (sRoom.status === 'WAITING') {
          if (sRoom.creator && sRoom.creator.id === playerInfo.userId) {
            scheduleWaitingRoomDisconnectCleanup(sRoom, sekaRooms, playerInfo.userId);
          } else if (sRoom.players && sRoom.players.some(p => p && p.id === playerInfo.userId)) {
            scheduleWaitingJoinerDisconnectCleanup(sRoom, 'SEKA', playerInfo.userId);
          }
        }
      }

      const dRoom = damaRooms.get(playerInfo.roomId);
      if (dRoom) {
        if (dRoom.isFreeBot && playerInfo.userId) {
          const uid = playerInfo.userId;
          const rId = dRoom.roomId;
          setTimeout(() => {
            if (!findLiveSocketForUser(uid)) cleanupUserFreeBotGames(uid, null, rId);
          }, 5000);
        } else if (dRoom.status === 'PLAYING' && !isStaleDisconnectForRoom(dRoom, playerInfo.userId, socket.id)) {
          dRoom.playerLeaveTemp(playerInfo.userId, dRoom.onLeaveTimeoutCallback);
          broadcastDamaRoomUpdate(dRoom);
        } else if (dRoom.status === 'WAITING') {
          if (dRoom.creator && dRoom.creator.id === playerInfo.userId) {
            scheduleWaitingRoomDisconnectCleanup(dRoom, damaRooms, playerInfo.userId);
          } else if (dRoom.players && dRoom.players.some(p => p && p.id === playerInfo.userId)) {
            scheduleWaitingJoinerDisconnectCleanup(dRoom, 'DAMA', playerInfo.userId);
          }
        }
      }

      const cRoom = rooms.get(playerInfo.roomId);
      if (cRoom) {
        if (cRoom.isFreeBot && playerInfo.userId) {
          const uid = playerInfo.userId;
          const rId = cRoom.roomId;
          setTimeout(() => {
            if (!findLiveSocketForUser(uid)) cleanupUserFreeBotGames(uid, null, rId);
          }, 5000);
        } else if (cRoom.status === 'PLAYING' && !isStaleDisconnectForRoom(cRoom, playerInfo.userId, socket.id)) {
          cRoom.playerLeaveTemp(playerInfo.userId, cRoom.onLeaveTimeoutCallback);
          broadcastRoomUpdate(cRoom);
        } else if (cRoom.status === 'CUTTING_JOKER' && !isStaleDisconnectForRoom(cRoom, playerInfo.userId, socket.id)) {
          // Cards haven't been dealt yet: if player doesn't return in 60s, cancel & refund escrow fairly
          cRoom._cuttingLeaveTimeouts = cRoom._cuttingLeaveTimeouts || {};
          if (cRoom._cuttingLeaveTimeouts[playerInfo.userId]) {
            clearTimeout(cRoom._cuttingLeaveTimeouts[playerInfo.userId]);
          }
          cRoom._cuttingLeaveTimeouts[playerInfo.userId] = setTimeout(() => {
            if (cRoom.status !== 'CUTTING_JOKER') return;
            cRoom.clearAllTimers();
            cRoom.status = 'EXPIRED';
            walletManager.refundEscrow(cRoom.roomId);
            for (const p of (cRoom.players || [])) {
              if (p && p.id) broadcastWallet(p.id);
              if (p && p.socketId) {
                io.to(p.socketId).emit('room_expired', {
                  roomId: cRoom.roomId,
                  message: 'ℹ️ ተጫዋቹ ጆከር ሳይቆረጥ ስለወጣ ጨዋታው ተሰርዞ ብሩ ተመልሷል።'
                });
              }
            }
            rooms.delete(cRoom.roomId);
            io.emit('rooms_updated');
            broadcastOnlinePlayers();
          }, 60 * 1000);
        } else if (cRoom.status === 'WAITING') {
          if (cRoom.creator && cRoom.creator.id === playerInfo.userId) {
            scheduleWaitingRoomDisconnectCleanup(cRoom, rooms, playerInfo.userId);
          } else if (cRoom.players && cRoom.players.some(p => p && p.id === playerInfo.userId)) {
            scheduleWaitingJoinerDisconnectCleanup(cRoom, 'CONQUER', playerInfo.userId);
          }
        }
      }
    }
    broadcastOnlinePlayers();
  });
});

function attachSekaRoomCallbacks(room) {
  room.onTurnTimeoutCallback = (r, winner, loser, gameFinished = true) => {
    for (const p of r.players) {
      if (p && p.id) broadcastWallet(p.id);
    }
    broadcastSekaRoomUpdate(r);
    if (gameFinished) {
      io.to(r.roomId).emit('player_timed_out', {
        roomId: r.roomId,
        winnerName: winner ? winner.name : 'Opponent',
        loserId: loser ? loser.id : null,
        loserName: loser ? loser.name : 'Player',
        message: `⏰ ${loser ? loser.name : 'ተጫዋች'} በ1 ደቂቃ ውስጥ ካርታ ስላልጣለ ተሸንፏል! ${winner ? winner.name : 'ተጋጣሚ'} አሸነፈ!`
      });
    } else {
      io.to(r.roomId).emit('player_eliminated', {
        roomId: r.roomId,
        loserId: loser ? loser.id : null,
        loserName: loser ? loser.name : 'Player',
        message: `⏰ ${loser ? loser.name : 'ተጫዋች'} በ1 ደቂቃ ውስጥ ካርታ ስላልጣለ ተሸንፎ ወጥቷል! ቀሪዎቹ ተጫዋቾች ይቀጥላሉ!`
      });
    }
  };
  room.onLeaveTimeoutCallback = (r, winner, loser, gameFinished = true) => {
    for (const p of r.players) {
      if (p && p.id) broadcastWallet(p.id);
    }
    broadcastSekaRoomUpdate(r);
    if (gameFinished) {
      io.to(r.roomId).emit('player_abandoned', {
        roomId: r.roomId,
        winnerName: winner ? winner.name : 'Opponent',
        loserId: loser ? loser.id : null,
        loserName: loser ? loser.name : 'Player',
        message: `❌ ${loser ? loser.name : 'ተጫዋች'} በ1 ደቂቃ ውስጥ ስላልተመለሰ ተሸንፏል! ${winner ? winner.name : 'ተጋጣሚ'} አሸነፈ!`
      });
    } else {
      io.to(r.roomId).emit('player_eliminated', {
        roomId: r.roomId,
        loserId: loser ? loser.id : null,
        loserName: loser ? loser.name : 'Player',
        message: `❌ ${loser ? loser.name : 'ተጫዋች'} በ1 ደቂቃ ውስጥ ስላልተመለሰ ተሸንፎ ወጥቷል! ቀሪዎቹ ተጫዋቾች ይቀጥላሉ!`
      });
    }
  };
}

function attachConquerRoomCallbacks(room) {
  room.onTurnTimeoutCallback = (r, winner, loser, gameFinished = true) => {
    for (const p of (r.players || [])) {
      if (p && p.id) broadcastWallet(p.id);
    }
    broadcastRoomUpdate(r);
    if (gameFinished) {
      io.to(r.roomId).emit('player_timed_out', {
        roomId: r.roomId,
        winnerName: winner ? winner.name : 'Opponent',
        loserId: loser ? loser.id : null,
        loserName: loser ? loser.name : 'Player',
        message: `⏰ ${loser ? loser.name : 'ተጫዋች'} በ1 ደቂቃ ውስጥ ካርታ ስላልጣለ ተሸንፏል! ${winner ? winner.name : 'ተጋጣሚ'} አሸነፈ!`
      });
    } else {
      io.to(r.roomId).emit('player_eliminated', {
        roomId: r.roomId,
        loserId: loser ? loser.id : null,
        loserName: loser ? loser.name : 'Player',
        message: `⏰ ${loser ? loser.name : 'ተጫዋች'} በ1 ደቂቃ ውስጥ ካርታ ስላልጣለ ተሸንፎ ወጥቷል! ቀሪዎቹ ተጫዋቾች ይቀጥላሉ!`
      });
    }
  };
  room.onLeaveTimeoutCallback = (r, winner, loser, gameFinished = true) => {
    for (const p of (r.players || [])) {
      if (p && p.id) broadcastWallet(p.id);
    }
    broadcastRoomUpdate(r);
    if (gameFinished) {
      io.to(r.roomId).emit('player_abandoned', {
        roomId: r.roomId,
        winnerName: winner ? winner.name : 'Opponent',
        loserId: loser ? loser.id : null,
        loserName: loser ? loser.name : 'Player',
        message: `❌ ${loser ? loser.name : 'ተጫዋች'} በ1 ደቂቃ ውስጥ ስላልተመለሰ ተሸንፏል! ${winner ? winner.name : 'ተጋጣሚ'} አሸነፈ!`
      });
    } else {
      io.to(r.roomId).emit('player_eliminated', {
        roomId: r.roomId,
        loserId: loser ? loser.id : null,
        loserName: loser ? loser.name : 'Player',
        message: `❌ ${loser ? loser.name : 'ተጫዋች'} በ1 ደቂቃ ውስጥ ስላልተመለሰ ተሸንፎ ወጥቷል! ቀሪዎቹ ተጫዋቾች ይቀጥላሉ!`
      });
    }
  };
}

function emitRoomStateToPlayers(room, eventName, buildState) {
  const players = room.players || [room.creator, room.joiner].filter(Boolean);
  for (const p of players) {
    if (!p || p.isBot || !p.id || String(p.id).startsWith('bot_')) continue;
    let targetSock = p.socketId ? io.sockets.sockets.get(p.socketId) : null;
    if (!targetSock || !targetSock.connected) {
      const liveSock = findLiveSocketForUser(p.id);
      if (liveSock) {
        p.socketId = liveSock.id;
        if (room.creator && room.creator.id === p.id) room.creator.socketId = liveSock.id;
        if (room.joiner && room.joiner.id === p.id) room.joiner.socketId = liveSock.id;
        liveSock.join(room.roomId);
        targetSock = liveSock;
      }
    }
    if (targetSock && targetSock.connected) {
      targetSock.emit(eventName, buildState(p.id));
    }
  }
}

// Broadcast room state individually to players (hiding opponent's cards)
function broadcastRoomUpdate(room) {
  const players = room.players || [room.creator, room.joiner].filter(Boolean);
  emitRoomStateToPlayers(room, 'game_state', (pid) => room.getClientState(pid));
  if (room.status === 'FINISHED') {
    if (!room.isFreeBot && room.stakeAmount > 0) {
      recordRecentWinner(room, 'CONQUER');
    }
    for (const p of players) {
      if (p && p.id) broadcastWallet(p.id);
    }
    // Clean up finished bot rooms immediately to prevent memory leaks and reconnect issues
    if (room.isFreeBot) {
      socketPlayerMap.forEach((pInfo, sId) => {
        if (pInfo.roomId === room.roomId) pInfo.roomId = null;
      });
      rooms.delete(room.roomId);
    }
  }
  broadcastOnlinePlayers();
}

function broadcastSekaRoomUpdate(room) {
  const players = room.players || [room.creator, room.joiner].filter(Boolean);
  emitRoomStateToPlayers(room, 'seka_game_state', (pid) => room.getPublicState(pid));
  if (room.status === 'FINISHED') {
    if (!room.isFreeBot && room.stakeAmount > 0) {
      recordRecentWinner(room, 'SEKA');
    }
    for (const p of players) {
      if (p && p.id) broadcastWallet(p.id);
    }
    // Clean up finished bot rooms immediately to prevent memory leaks and reconnect issues
    if (room.isFreeBot) {
      socketPlayerMap.forEach((pInfo, sId) => {
        if (pInfo.roomId === room.roomId) pInfo.roomId = null;
      });
      sekaRooms.delete(room.roomId);
    }
  }
  broadcastOnlinePlayers();
}

function handleSekaBotTurn(room) {
  if (!room || room.status !== 'PLAYING') return;
  const botId = (room.joiner && room.joiner.isBot) ? room.joiner.id : (room.creator && room.creator.isBot ? room.creator.id : null);
  if (!botId || room.currentTurnPlayerId !== botId) return;

  const botPlayer = new SekaBotPlayer(room, botId, 'Seka Bot (AI)');
  botPlayer.takeTurn(io, () => {
    broadcastSekaRoomUpdate(room);
  });
}

function attachDamaRoomCallbacks(room) {
  room.onTurnTimeoutCallback = (r, winner, loser, gameFinished = true) => {
    for (const p of r.players) {
      if (p && p.id) broadcastWallet(p.id);
    }
    if (r.status === 'EXPIRED') {
      io.to(r.roomId).emit('room_expired', {
        roomId: r.roomId,
        message: '⏳ ጨዋታው ሳይጀመር ጊዜው ስላለፈ ተሰርዞ ብሩ ተመልሷል።'
      });
      damaRooms.delete(r.roomId);
      io.emit('rooms_updated');
      return;
    }
    broadcastDamaRoomUpdate(r);
    if (gameFinished) {
      io.to(r.roomId).emit('player_timed_out', {
        roomId: r.roomId,
        winnerName: winner ? winner.name : 'Opponent',
        loserName: loser ? loser.name : 'Player',
        message: `⏰ ${loser ? loser.name : 'ተጫዋች'} በ1 ደቂቃ ውስጥ ጠጠር ስላላንቀሳቀሰ ተሸንፏል! ${winner ? winner.name : 'ተጋጣሚ'} አሸነፈ!`
      });
    } else if (r.status === 'PLAYING' && r.currentTurnPlayerId && r.currentTurnPlayerId.startsWith('bot_')) {
      handleDamaBotTurn(r);
    }
  };
  room.onLeaveTimeoutCallback = (r, winner, loser, gameFinished = true) => {
    for (const p of r.players) {
      if (p && p.id) broadcastWallet(p.id);
    }
    if (r.status === 'EXPIRED') {
      io.to(r.roomId).emit('room_expired', {
        roomId: r.roomId,
        message: 'ℹ️ ጨዋታው ሳይጀመር ተጫዋቹ ስለወጣ ተሰርዞ ብሩ ተመልሷል።'
      });
      damaRooms.delete(r.roomId);
      io.emit('rooms_updated');
      return;
    }
    broadcastDamaRoomUpdate(r);
    if (gameFinished) {
      io.to(r.roomId).emit('player_abandoned', {
        roomId: r.roomId,
        winnerName: winner ? winner.name : 'Opponent',
        loserName: loser ? loser.name : 'Player',
        message: `❌ ${loser ? loser.name : 'ተጫዋች'} በ1 ደቂቃ ውስጥ ስላልተመለሰ ተሸንፏል! ${winner ? winner.name : 'ተጋጣሚ'} አሸነፈ!`
      });
    }
  };
}

function broadcastDamaRoomUpdate(room) {
  const players = room.players || [room.creator, room.joiner].filter(Boolean);
  emitRoomStateToPlayers(room, 'dama_game_state', (pid) => room.getPublicState(pid));
  if (room.status === 'FINISHED') {
    if (!room.isFreeBot && room.stakeAmount > 0) {
      recordRecentWinner(room, 'DAMA');
    }
    for (const p of players) {
      if (p && p.id) broadcastWallet(p.id);
    }
    if (room.isFreeBot) {
      socketPlayerMap.forEach((pInfo, sId) => {
        if (pInfo.roomId === room.roomId) pInfo.roomId = null;
      });
      damaRooms.delete(room.roomId);
    }
  }
  broadcastOnlinePlayers();
}

function handleDamaBotTurn(room) {
  if (!room || room.status !== 'PLAYING') return;
  const botId = (room.joiner && room.joiner.isBot) ? room.joiner.id : (room.creator && room.creator.isBot ? room.creator.id : null);
  if (!botId || room.currentTurnPlayerId !== botId) return;

  const botPlayer = new DamaBotPlayer(room, botId);
  botPlayer.takeTurn(() => {
    broadcastDamaRoomUpdate(room);
  });
}

function broadcastWallet(userId) {
  if (!userId) return;
  const wallet = walletManager.getWallet(userId);
  if (!wallet) return;
  emitToUser(userId, 'wallet_update', toSlimWallet(wallet));
}

// Smart AI Bot Logic to play Ethiopian Conquer turns
function handleBotTurn(room) {
  executeSmartBotTurn(room, broadcastRoomUpdate);
}

// Proactive background interval to expire waiting rooms older than 60 seconds
setInterval(() => {
  const now = Date.now();
  let changed = false;

  sekaRooms.forEach((room, rId) => {
    if (room.status === 'WAITING' && room.expiresAt && now >= room.expiresAt) {
      room.status = 'EXPIRED';
      if (room.expireTimeout) clearTimeout(room.expireTimeout);
      walletManager.refundEscrow(room.roomId);
      if (room.creator && room.creator.id) {
        broadcastWallet(room.creator.id);
      }
      const expiredMsg = '⏳ በ 60 ሰከንድ ውስጥ ተጋጣሚ ስላልገባ የሴካ ጨዋታው ተሰርዟል! አሁን አዲስ ጨዋታ መፍጠር ይችላሉ።';
      notifyWaitingRoomExpired(room, expiredMsg);
      sekaRooms.delete(rId);
      changed = true;
    }
  });

  rooms.forEach((room, rId) => {
    if (room.status === 'WAITING' && room.expiresAt && now >= room.expiresAt) {
      room.status = 'EXPIRED';
      if (room.expireTimeout) clearTimeout(room.expireTimeout);
      walletManager.refundEscrow(room.roomId);
      if (room.creator && room.creator.id) {
        broadcastWallet(room.creator.id);
      }
      const expiredMsg = '⏳ በ 60 ሰከንድ ውስጥ ተጋጣሚ ስላልገባ ጨዋታው ተሰርዟል!';
      notifyWaitingRoomExpired(room, expiredMsg);
      rooms.delete(rId);
      changed = true;
    }
  });

  damaRooms.forEach((room, rId) => {
    if (room.status === 'WAITING' && room.expiresAt && now >= room.expiresAt) {
      room.status = 'EXPIRED';
      if (room.expireTimeout) clearTimeout(room.expireTimeout);
      walletManager.refundEscrow(room.roomId);
      if (room.creator && room.creator.id) {
        broadcastWallet(room.creator.id);
      }
      const expiredMsg = '⏳ በ 60 ሰከንድ ውስጥ ተጋጣሚ ስላልገባ የዳማ ጨዋታው ተሰርዟል! አሁን አዲስ ጨዋታ መፍጠር ይችላሉ።';
      notifyWaitingRoomExpired(room, expiredMsg);
      damaRooms.delete(rId);
      changed = true;
    }
  });

  if (changed) {
    io.emit('rooms_updated');
  }
}, 2000);

// Start server only when NOT running on Vercel (Vercel uses serverless)
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, '0.0.0.0', async () => {
    console.log(`====================================================`);
    console.log(` Ethiopian Conquer Card & Betting Server Running!`);
    console.log(` URL: http://localhost:${PORT}`);
    console.log(`====================================================`);
    try {
      await withdrawManager.refreshFromSupabase(true);
      await walletManager.recoverOrphanedGameEscrows(withdrawManager.getPendingWithdrawals());
    } catch (e) { }
    startTelegramBotPolling();
  });
}

module.exports = app;

