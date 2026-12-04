// engine/walletManager.js
// Supabase-backed wallet manager — persists users & balances to the database with local fallback

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { supabase } = require('./supabaseClient');

const USERS_FILE = path.join(__dirname, '..', 'data', 'users.json');

function hashPassword(password) {
  if (!password) return '';
  return crypto.createHash('sha256').update(password + '_conquer_salt_2024').digest('hex');
}

class WalletManager {
  constructor() {
    // In-memory cache for fast access during gameplay
    this.wallets = new Map();
    // Escrow pots by roomId: { roomId: { amount, players: [] } }
    this.escrows = new Map();
    this.usersList = [];
    this._saveQueues = new Map();
    this._pendingSaves = new Map();
    this._dirtyUsers = new Set();
    this._supabaseLoadedSuccess = false;
    this._loadUsersFromFile();
    this.readyPromise = this._loadAllFromSupabase();
  }

  async ensureLoaded() {
    try {
      await this.readyPromise;
    } catch (e) { }
  }

  async _loadAllFromSupabase() {
    try {
      const { data: rows, error } = await supabase
        .from('users')
        .select('id, name, phone, balance, locked')
        .limit(1000);
      if (error || !Array.isArray(rows)) return;
      this._supabaseLoadedSuccess = true;
      for (const r of rows) {
        if (!r || !r.id || this._isBot(r.id)) continue;
        const existing = this.wallets.get(r.id);
        if (existing) {
          existing.balance = Number(r.balance ?? existing.balance ?? 0);
          existing.locked = Number(r.locked ?? existing.locked ?? 0);
          if (r.name && !this._isGenericName(r.name)) existing.name = r.name;
          if (r.phone) existing.phone = r.phone;
        } else {
          this.wallets.set(r.id, {
            id: r.id,
            name: (r.name && !this._isGenericName(r.name)) ? r.name : '',
            phone: r.phone || '',
            balance: Number(r.balance ?? 0),
            locked: Number(r.locked ?? 0),
            transactions: []
          });
        }
      }
    } catch (e) { }
  }

  _loadUsersFromFile() {
    try {
      if (fs.existsSync(USERS_FILE)) {
        const raw = fs.readFileSync(USERS_FILE, 'utf8');
        this.usersList = JSON.parse(raw);
        // Pre-populate wallets cache
        this.usersList.forEach(u => {
          this.wallets.set(u.id, {
            id: u.id,
            name: u.name,
            phone: u.phone,
            balance: u.balance !== undefined ? u.balance : 1000,
            locked: u.locked || 0,
            transactions: []
          });
        });
      }
    } catch (e) {
      this.usersList = [];
    }
  }

  _saveUsersToFile() {
    try {
      fs.writeFileSync(USERS_FILE, JSON.stringify(this.usersList, null, 2), 'utf8');
    } catch (e) {
      console.error('[WalletManager] Error saving users:', e.message);
    }
  }

  _normPhone(phone) {
    if (!phone) return '';
    const digits = String(phone).replace(/[^0-9]/g, '');
    return digits.length >= 9 ? digits.slice(-9) : digits;
  }

  async registerUser({ name, phone, password, userId }) {
    const cleanPhone = (phone || '').trim();
    const cleanName = (name || '').trim();
    if (!cleanPhone) throw new Error('ስልክ ቁጥር ያስፈልጋል');
    if (!cleanName || this._isGenericName(cleanName)) throw new Error('እባክዎ ትክክለኛ ስም ያስገቡ (Player ወይም ተጫዋች መጠቀም አይቻልም)');
    if (!password || password.length < 4) throw new Error('የይለፍ ቃል ቢያንስ 4 ፊደል ወይም ቁጥር መሆን አለበት');

    const norm = this._normPhone(cleanPhone);

    // Check local file
    const existingLocal = this.usersList.find(u => u.phone === cleanPhone || (norm && this._normPhone(u.phone) === norm));
    if (existingLocal) {
      throw new Error('ይህ ስልክ ቁጥር ቀድሞ ተመዝግቧል! እባክዎ ይግቡ (Login)');
    }

    // Check in Supabase
    try {
      if (norm) {
        const { data: existingRows } = await supabase
          .from('users')
          .select('id, name, phone')
          .ilike('phone', `%${norm}%`)
          .limit(1);
        if (existingRows && existingRows.length > 0) {
          throw new Error('ይህ ስልክ ቁጥር ቀድሞ ተመዝግቧል! እባክዎ ይግቡ (Login)');
        }
      }
    } catch (e) {
      if (e.message && e.message.includes('ቀድሞ ተመዝግቧል')) throw e;
    }

    const newId = userId || ('user_' + Date.now() + '_' + Math.floor(100 + Math.random() * 900));
    const passHash = hashPassword(password);
    const userRecord = {
      id: newId,
      name: cleanName,
      phone: cleanPhone,
      passwordHash: passHash,
      balance: 0,
      locked: 0,
      createdAt: new Date().toISOString()
    };

    this.usersList.unshift(userRecord);
    this._saveUsersToFile();

    const wallet = {
      id: newId,
      name: cleanName,
      phone: cleanPhone,
      balance: 0,
      locked: 0,
      transactions: []
    };
    this.wallets.set(newId, wallet);

    // Save to Supabase (upsert so pre-existing guest IDs like user_4860 get updated with name, phone & password_hash)
    const { error: upsertErr } = await supabase.from('users').upsert({
      id: newId,
      name: cleanName,
      phone: cleanPhone,
      password_hash: passHash,
      balance: 0,
      locked: 0,
      updated_at: new Date().toISOString()
    }, { onConflict: 'id' });
    if (upsertErr && upsertErr.message && upsertErr.message.includes('password_hash')) {
      await supabase.from('users').upsert({
        id: newId,
        name: cleanName,
        phone: cleanPhone,
        balance: 0,
        locked: 0,
        updated_at: new Date().toISOString()
      }, { onConflict: 'id' });
    }

    return wallet;
  }

  hasActiveEscrow(userId) {
    if (!userId) return false;
    for (const e of this.escrows.values()) {
      if (e && Array.isArray(e.playerIds) && e.playerIds.includes(userId)) {
        return true;
      }
    }
    return false;
  }

  async _flushPendingSaves(userId) {
    if (!userId) return;
    while ((this._pendingSaves.get(userId) || 0) > 0) {
      const p = this._saveQueues.get(userId);
      if (!p) break;
      try { await p; } catch (e) { }
    }
    if (this._dirtyUsers.has(userId)) {
      await this._saveBalanceToDb(userId);
    }
  }

  _canOverwriteFromDb(userId) {
    if (!userId) return false;
    return !this.hasActiveEscrow(userId) && !this._dirtyUsers.has(userId) && (this._pendingSaves.get(userId) || 0) === 0;
  }

  async loginUser({ phone, password }) {
    const cleanPhone = (phone || '').trim();
    if (!cleanPhone) throw new Error('እባክዎ ስልክ ቁጥር ያስገቡ');
    if (!password) throw new Error('እባክዎ የይለፍ ቃል ያስገቡ');

    const passHash = hashPassword(password);
    const norm = this._normPhone(cleanPhone);

    // 1. Check Supabase first so balances and deleted accounts are always authoritative
    let user = null;
    let supabaseReachable = false;
    try {
      let remote = null;
      if (norm) {
        const { data: remoteRows, error } = await supabase
          .from('users')
          .select('*')
          .ilike('phone', `%${norm}%`)
          .order('created_at', { ascending: false })
          .limit(1);
        if (!error) supabaseReachable = true;
        if (remoteRows && remoteRows.length > 0) {
          remote = remoteRows[0];
        }
      }
      if (!remote) {
        const { data: directRows, error } = await supabase
          .from('users')
          .select('*')
          .eq('phone', cleanPhone)
          .order('created_at', { ascending: false })
          .limit(1);
        if (!error) supabaseReachable = true;
        if (directRows && directRows.length > 0) {
          remote = directRows[0];
        }
      }
      if (remote) {
        await this._flushPendingSaves(remote.id);
        const localRec = this.usersList.find(u => u.id === remote.id);
        const liveExisting = this.wallets.get(remote.id);
        const keepLiveBalance = liveExisting && !this._canOverwriteFromDb(remote.id);
        user = {
          id: remote.id,
          name: remote.name,
          phone: remote.phone,
          passwordHash: remote.password_hash || (localRec && localRec.passwordHash) || passHash,
          balance: keepLiveBalance ? liveExisting.balance : Number(remote.balance ?? 0),
          locked: keepLiveBalance ? liveExisting.locked : Number(remote.locked ?? 0),
          createdAt: remote.created_at
        };
        const idx = this.usersList.findIndex(u => u.id === remote.id);
        if (idx >= 0) this.usersList[idx] = user;
        else this.usersList.unshift(user);
        this._saveUsersToFile();
      } else if (supabaseReachable) {
        // User deleted from Supabase — purge any stale local entry with this phone
        const beforeLen = this.usersList.length;
        this.usersList = this.usersList.filter(u => u.phone !== cleanPhone && (!norm || this._normPhone(u.phone) !== norm));
        if (this.usersList.length !== beforeLen) this._saveUsersToFile();
      }
    } catch (e) {
      console.error('[WalletManager] Supabase login error:', e.message);
    }

    // 2. Fallback to local file ONLY if Supabase was unreachable
    if (!user && !supabaseReachable) {
      user = this.usersList.find(u => u.phone === cleanPhone) ||
        this.usersList.find(u => u.phone && norm && this._normPhone(u.phone) === norm);
    }

    if (!user) {
      throw new Error('በዚህ ስልክ ቁጥር የተመዘገበ አካውንት የለም! እባክዎ ይመዝገቡ (Sign Up)');
    }

    // Verify password or set it if first-time login for an existing user
    if (!user.passwordHash) {
      user.passwordHash = passHash;
      this._saveUsersToFile();
      supabase.from('users').update({ password_hash: passHash }).eq('id', user.id).then(() => { }).catch(() => { });
    } else if (user.passwordHash !== passHash) {
      throw new Error('የተሳሳተ የይለፍ ቃል (Incorrect password)! እባክዎ እንደገና ይሞክሩ');
    }

    // Cache wallet
    const existingLive = this.wallets.get(user.id);
    const wallet = {
      id: user.id,
      name: user.name,
      phone: user.phone,
      balance: (existingLive && this.hasActiveEscrow(user.id)) ? existingLive.balance : (user.balance !== undefined ? user.balance : 0),
      locked: (existingLive && this.hasActiveEscrow(user.id)) ? existingLive.locked : (user.locked || 0),
      transactions: existingLive ? existingLive.transactions : []
    };
    this.wallets.set(user.id, wallet);

    return wallet;
  }

  _isBot(userId) {
    if (!userId || typeof userId !== 'string') return false;
    return userId.startsWith('bot_') || userId.startsWith('seka_bot');
  }

  _isGenericName(name) {
    if (!name) return true;
    const l = name.trim().toLowerCase();
    return l === 'player' || l.startsWith('player ') || l === 'player1' || l === 'player 1' ||
      l === 'ተጫዋች' || l.startsWith('ተጫዋች') || l.startsWith('user_');
  }

  // Check if user is actually registered in Supabase or local usersList (never creates a new user)
  async findRegisteredUser(userId, phone = '') {
    if (this._isBot(userId)) return null;

    try {
      if (userId) {
        await this._flushPendingSaves(userId);
        const { data: byId } = await supabase
          .from('users')
          .select('*')
          .eq('id', userId)
          .maybeSingle();
        if (byId && byId.phone) {
          const existingLive = this.wallets.get(byId.id);
          if (existingLive) {
            if (byId.name && !this._isGenericName(byId.name)) existingLive.name = byId.name;
            if (byId.phone) existingLive.phone = byId.phone;
            if (this._canOverwriteFromDb(byId.id)) {
              existingLive.balance = Number(byId.balance ?? existingLive.balance ?? 0);
              existingLive.locked = Number(byId.locked ?? existingLive.locked ?? 0);
            }
            return existingLive;
          }
          const w = {
            id: byId.id,
            name: byId.name || '',
            phone: byId.phone || '',
            balance: byId.balance,
            locked: byId.locked,
            transactions: []
          };
          this.wallets.set(w.id, w);
          return w;
        }
      }
      if (phone) {
        const norm = this._normPhone(phone);
        if (norm) {
          const { data: rows } = await supabase
            .from('users')
            .select('*')
            .ilike('phone', `%${norm}%`)
            .limit(1);
          if (rows && rows.length > 0 && rows[0].phone) {
            const r = rows[0];
            await this._flushPendingSaves(r.id);
            const existingLive = this.wallets.get(r.id);
            if (existingLive) {
              if (r.name && !this._isGenericName(r.name)) existingLive.name = r.name;
              if (r.phone) existingLive.phone = r.phone;
              if (this._canOverwriteFromDb(r.id)) {
                existingLive.balance = Number(r.balance ?? existingLive.balance ?? 0);
                existingLive.locked = Number(r.locked ?? existingLive.locked ?? 0);
              }
              return existingLive;
            }
            const w = {
              id: r.id,
              name: r.name || '',
              phone: r.phone || '',
              balance: r.balance,
              locked: r.locked,
              transactions: []
            };
            this.wallets.set(w.id, w);
            return w;
          }
        }
      }
    } catch (e) { }

    const localMatch = (this.usersList || []).find(u =>
      (userId && u.id === userId && u.phone) ||
      (phone && u.phone && this._normPhone(u.phone) === this._normPhone(phone))
    );
    if (localMatch) {
      const live = this.wallets.get(localMatch.id);
      const w = live || {
        id: localMatch.id,
        name: localMatch.name || '',
        phone: localMatch.phone || '',
        balance: localMatch.balance ?? 1000,
        locked: localMatch.locked ?? 0,
        transactions: []
      };
      this.wallets.set(w.id, w);
      return w;
    }

    return null;
  }

  // Get or create a user wallet (checks Supabase first, then cache)
  async getWalletAsync(userId, name = '', phone = '') {
    // Never persist bots to the database
    if (this._isBot(userId)) {
      if (!this.wallets.has(userId)) {
        this.wallets.set(userId, {
          id: userId,
          name: name || 'Seka Bot (AI)',
          phone: '',
          balance: 1000000,
          locked: 0,
          transactions: []
        });
      }
      return this.wallets.get(userId);
    }

    // If phone is provided, check if a registered user with this phone exists in Supabase
    if (phone) {
      const norm = this._normPhone(phone);
      let userByPhone = null;
      if (norm) {
        const { data: rows } = await supabase
          .from('users')
          .select('*')
          .ilike('phone', `%${norm}%`)
          .order('created_at', { ascending: false })
          .limit(1);
        if (rows && rows.length > 0) userByPhone = rows[0];
      }
      if (!userByPhone) {
        const { data: rows } = await supabase
          .from('users')
          .select('*')
          .eq('phone', phone)
          .order('created_at', { ascending: false })
          .limit(1);
        if (rows && rows.length > 0) userByPhone = rows[0];
      }

      if (userByPhone) {
        const wallet = {
          id: userByPhone.id,
          name: (name && !this._isGenericName(name)) ? name : (this._isGenericName(userByPhone.name) ? '' : userByPhone.name),
          phone: userByPhone.phone,
          balance: userByPhone.balance,
          locked: userByPhone.locked,
          transactions: []
        };
        this.wallets.set(wallet.id, wallet);
        if (userId && userId !== wallet.id) {
          this.wallets.set(userId, wallet);
        }
        if (name && !this._isGenericName(name) && name !== userByPhone.name) {
          await supabase.from('users').update({ name, updated_at: new Date().toISOString() }).eq('id', wallet.id);
        }
        return wallet;
      }
    }

    // Flush any in-flight DB writes for this user BEFORE reading from Supabase
    await this._flushPendingSaves(userId);

    // Keep cached wallet as-is if currently in an active escrow or unsaved dirty state
    if (this.wallets.has(userId) && !this._canOverwriteFromDb(userId)) {
      const cached = this.wallets.get(userId);
      if (name && !this._isGenericName(name)) cached.name = name;
      if (phone) cached.phone = phone;
      return cached;
    }

    // Try to load fresh state from Supabase
    const { data: existing, error: loadErr } = await supabase
      .from('users')
      .select('*')
      .eq('id', userId)
      .maybeSingle();

    if (loadErr && this.wallets.has(userId)) {
      const cached = this.wallets.get(userId);
      if (name && !this._isGenericName(name)) cached.name = name;
      if (phone) cached.phone = phone;
      return cached;
    }

    if (existing) {
      const prevCached = this.wallets.get(userId);
      const wallet = prevCached || {
        id: existing.id,
        name: '',
        phone: '',
        balance: 0,
        locked: 0,
        transactions: []
      };
      wallet.id = existing.id;
      wallet.name = (name && !this._isGenericName(name)) ? name : (this._isGenericName(existing.name) ? '' : existing.name);
      wallet.phone = phone || existing.phone || wallet.phone;
      if (this._canOverwriteFromDb(userId)) {
        wallet.balance = Number(existing.balance ?? 0);
        wallet.locked = Number(existing.locked ?? 0);
      }
      this.wallets.set(userId, wallet);

      // Keep local usersList synced
      const uRec = (this.usersList || []).find(u => u.id === userId);
      if (uRec && this._canOverwriteFromDb(userId)) {
        uRec.balance = wallet.balance;
        uRec.locked = wallet.locked;
      }

      // Update name/phone if changed
      if ((name && !this._isGenericName(name) && name !== existing.name) || (phone && phone !== existing.phone)) {
        await supabase.from('users').update({
          name: wallet.name,
          phone: wallet.phone,
          updated_at: new Date().toISOString()
        }).eq('id', userId);
      }

      return wallet;
    }

    if (this.wallets.has(userId)) {
      const cached = this.wallets.get(userId);
      if (name && !this._isGenericName(name)) cached.name = name;
      if (phone) cached.phone = phone;
      return cached;
    }

    // Create new user in Supabase
    const resolvedName = (name && !this._isGenericName(name)) ? name : '';
    const newWallet = {
      id: userId,
      name: resolvedName,
      phone: phone || '',
      balance: 0,
      locked: 0,
      transactions: []
    };

    if (resolvedName || phone) {
      await supabase.from('users').insert({
        id: userId,
        name: newWallet.name,
        phone: newWallet.phone,
        balance: 0,
        locked: 0
      });
    }

    this.wallets.set(userId, newWallet);
    return newWallet;
  }

  // Read-only cache lookup (never creates a wallet or writes to Supabase)
  peekWallet(userId) {
    if (!userId) return null;
    return this.wallets.get(userId) || null;
  }

  // Synchronous fallback (uses cache; for compatibility with existing code)
  getWallet(userId, name = '', phone = '') {
    // Never persist bots to the database
    if (this._isBot(userId)) {
      if (!this.wallets.has(userId)) {
        this.wallets.set(userId, {
          id: userId,
          name: name || 'Seka Bot (AI)',
          phone: '',
          balance: 1000000,
          locked: 0,
          transactions: []
        });
      }
      return this.wallets.get(userId);
    }

    if (!this.wallets.has(userId)) {
      const resolvedName = (name && !this._isGenericName(name)) ? name : '';
      this.wallets.set(userId, {
        id: userId,
        name: resolvedName,
        phone: phone || '',
        balance: 0,
        locked: 0,
        transactions: []
      });
      // Fire-and-forget: sync to Supabase ONLY if registered (has real name or phone)
      if (resolvedName || phone) {
        this._syncUserToDb(userId, resolvedName, phone);
      }
    } else {
      const wallet = this.wallets.get(userId);
      if (name && !this._isGenericName(name)) wallet.name = name;
      if (phone) wallet.phone = phone;
    }
    return this.wallets.get(userId);
  }

  async _syncUserToDb(userId, name, phone) {
    if (this._isBot(userId)) return;
    try {
      const { data: existing } = await supabase
        .from('users')
        .select('id, balance, locked, name, phone')
        .eq('id', userId)
        .single();

      if (existing) {
        // Load from DB into cache
        const cached = this.wallets.get(userId);
        if (cached) {
          cached.balance = existing.balance;
          cached.locked = existing.locked;
          if (existing.name && !this._isGenericName(existing.name)) cached.name = existing.name;
          if (existing.phone) cached.phone = existing.phone;
        }
        // Update name/phone if provided
        if ((name && !this._isGenericName(name) && name !== existing.name) || (phone && phone !== existing.phone)) {
          await supabase.from('users').update({
            name: (name && !this._isGenericName(name)) ? name : (this._isGenericName(existing.name) ? '' : existing.name),
            phone: phone || existing.phone,
            updated_at: new Date().toISOString()
          }).eq('id', userId);
        }
      } else {
        // Never auto-insert unauthenticated guest users (must have real name or phone)
        const resolvedName = (name && !this._isGenericName(name)) ? name : '';
        if (resolvedName || phone) {
          await supabase.from('users').insert({
            id: userId,
            name: resolvedName,
            phone: phone || '',
            balance: 0,
            locked: 0
          });
        }
      }
    } catch (err) {
      console.error('[WalletManager] Supabase sync error:', err.message);
    }
  }

  _saveBalanceToDb(userId) {
    if (this._isBot(userId) || !userId) return Promise.resolve();
    const wallet = this.wallets.get(userId);
    if (!wallet) return Promise.resolve();

    // Keep local usersList & data/users.json in sync with live wallet balance
    const uRec = (this.usersList || []).find(u => u.id === userId);
    if (uRec) {
      uRec.balance = wallet.balance;
      uRec.locked = wallet.locked;
      this._saveUsersToFile();
    }

    // Serialize all Supabase writes per userId so older updates NEVER overwrite newer balances
    this._pendingSaves.set(userId, (this._pendingSaves.get(userId) || 0) + 1);
    const prev = this._saveQueues.get(userId) || Promise.resolve();
    const next = prev.then(async () => {
      const live = this.wallets.get(userId);
      if (!live) return;
      live.balance = Math.max(0, Math.round(Number(live.balance) || 0));
      live.locked = Math.max(0, Math.round(Number(live.locked) || 0));
      let { error } = await supabase.from('users').update({
        balance: live.balance,
        locked: live.locked,
        updated_at: new Date().toISOString()
      }).eq('id', userId);
      if (error) {
        await new Promise(r => setTimeout(r, 250));
        const retryLive = this.wallets.get(userId) || live;
        retryLive.balance = Math.max(0, Math.round(Number(retryLive.balance) || 0));
        retryLive.locked = Math.max(0, Math.round(Number(retryLive.locked) || 0));
        const retryRes = await supabase.from('users').update({
          balance: retryLive.balance,
          locked: retryLive.locked,
          updated_at: new Date().toISOString()
        }).eq('id', userId);
        error = retryRes.error;
      }
      if (error) {
        this._dirtyUsers.add(userId);
        console.error('[WalletManager] Save balance failed:', error.message);
      } else {
        this._dirtyUsers.delete(userId);
      }
    }).catch((err) => {
      this._dirtyUsers.add(userId);
      console.error('[WalletManager] Save balance error:', err && err.message ? err.message : err);
    }).finally(() => {
      const rem = Math.max(0, (this._pendingSaves.get(userId) || 1) - 1);
      if (rem === 0) this._pendingSaves.delete(userId);
      else this._pendingSaves.set(userId, rem);
    });
    this._saveQueues.set(userId, next);
    return next;
  }

  async updateProfileAsync(userId, { name, phone }) {
    const wallet = await this.getWalletAsync(userId, name, phone);
    if (name) wallet.name = name;
    if (phone) wallet.phone = phone;

    await supabase.from('users').update({
      name: wallet.name,
      phone: wallet.phone,
      updated_at: new Date().toISOString()
    }).eq('id', wallet.id);

    return wallet;
  }

  updateProfile(userId, { name, phone }) {
    const wallet = this.getWallet(userId, name, phone);
    if (name) wallet.name = name;
    if (phone) wallet.phone = phone;
    // Fire-and-forget save
    supabase.from('users').update({
      name: wallet.name,
      phone: wallet.phone,
      updated_at: new Date().toISOString()
    }).eq('id', userId).then(() => { }).catch(() => { });
    return wallet;
  }

  deposit(userId, amount) {
    const wallet = this.getWallet(userId);
    wallet.balance += amount;
    wallet.transactions.push({
      type: 'DEPOSIT',
      amount,
      date: new Date().toISOString()
    });
    // Persist
    this._saveBalanceToDb(userId);
    supabase.from('transactions').insert({
      user_id: userId,
      type: 'DEPOSIT',
      amount,
      description: `Deposit ${amount} ETB`
    }).then(() => { }).catch(() => { });
    return wallet;
  }

  withdraw(userId, amount, options = {}) {
    const wallet = this.getWallet(userId);
    if (wallet.balance < amount) return { success: false, message: 'Insufficient balance' };
    wallet.balance -= amount;
    wallet.transactions.push({
      type: (options && options.adminNote) ? 'ADMIN_DEBIT' : 'WITHDRAW',
      amount,
      date: new Date().toISOString()
    });
    this._saveBalanceToDb(userId);
    if (!(options && options.skipTxLog)) {
      supabase.from('transactions').insert({
        user_id: userId,
        type: (options && options.adminNote) ? 'ADMIN_DEBIT' : 'WITHDRAW',
        amount: -amount,
        description: (options && options.adminNote)
          ? `Admin debit ${amount} ETB: ${String(options.adminNote).trim()}`
          : `Withdraw ${amount} ETB`
      }).then(() => { }).catch(() => { });
    }
    return { success: true, wallet };
  }

  lockForWithdraw(userId, amount) {
    if (!userId || this._isBot(userId) || !Number.isInteger(amount) || amount <= 0) {
      return { success: false, message: 'ትክክለኛ የማውጫ መጠን አይደለም' };
    }
    const wallet = this.getWallet(userId);
    if (!wallet || wallet.balance < amount) {
      return { success: false, message: 'በቂ ሂሳብ (Balance) የለዎትም' };
    }
    wallet.balance -= amount;
    wallet.locked = (wallet.locked || 0) + amount;
    this._saveBalanceToDb(userId);
    return { success: true, wallet };
  }

  completeWithdraw(userId, amount, method = 'telebirr', accountNumber = '') {
    const wallet = this.getWallet(userId);
    wallet.locked = Math.max(0, (wallet.locked || 0) - amount);
    wallet.transactions.push({
      type: 'WITHDRAW',
      amount,
      date: new Date().toISOString()
    });
    this._saveBalanceToDb(userId);
    supabase.from('transactions').insert({
      user_id: userId,
      type: 'WITHDRAW',
      amount: -amount,
      description: `Withdraw ${amount} ETB (${method}: ${accountNumber})`
    }).then(() => { }).catch(() => { });
    return wallet;
  }

  refundWithdraw(userId, amount) {
    const wallet = this.getWallet(userId);
    wallet.locked = Math.max(0, (wallet.locked || 0) - amount);
    wallet.balance += amount;
    wallet.transactions.push({
      type: 'WITHDRAW_REFUND',
      amount,
      date: new Date().toISOString()
    });
    this._saveBalanceToDb(userId);
    supabase.from('transactions').insert({
      user_id: userId,
      type: 'WITHDRAW_REFUND',
      amount,
      description: `Withdraw Refund ${amount} ETB`
    }).then(() => { }).catch(() => { });
    return wallet;
  }

  lockEscrow(roomId, player1Id, player2Id, stakeAmount, options = {}) {
    if (this.escrows.has(roomId)) {
      return { success: false, message: 'Escrow already locked for this room' };
    }
    let playerIds = [];
    let stake = stakeAmount;
    let opts = options;
    if (Array.isArray(player1Id)) {
      playerIds = player1Id;
      stake = player2Id;
      opts = (typeof stakeAmount === 'object' && stakeAmount !== null) ? stakeAmount : options;
    } else if (Array.isArray(player2Id)) {
      playerIds = [player1Id, ...player2Id];
    } else {
      playerIds = [player1Id, player2Id];
    }

    const lockMultiplier = (opts && opts.lockMultiplier === 2) ? 2 : 1;
    const lockPerPlayer = stake * lockMultiplier;

    const wallets = playerIds.map(id => this.getWallet(id));
    for (const w of wallets) {
      if (w.balance < lockPerPlayer) {
        return {
          success: false,
          message: lockMultiplier === 2
            ? `${w.name} has insufficient balance for ${lockPerPlayer} ETB (2× ${stake} ETB double lock)`
            : `${w.name} has insufficient balance for ${stake} ETB stake`
        };
      }
    }

    for (const w of wallets) {
      w.balance -= lockPerPlayer;
      w.locked += lockPerPlayer;
    }

    const pot = stake * playerIds.length;
    this.escrows.set(roomId, {
      roomId,
      stakeAmount: stake,
      lockPerPlayer,
      lockMultiplier,
      pot,
      maxPot: lockPerPlayer * playerIds.length,
      playerIds,
      player1Id: playerIds[0],
      player2Id: playerIds[1]
    });

    // Persist balances
    for (const pid of playerIds) {
      if (!this._isBot(pid)) {
        this._saveBalanceToDb(pid);
        supabase.from('transactions').insert({
          user_id: pid,
          type: 'ESCROW_LOCK',
          amount: -lockPerPlayer,
          room_id: roomId,
          description: `Escrow lock ${lockPerPlayer} ETB for game ${roomId}`
        }).then(() => { }).catch(() => { });
      }
    }

    return { success: true, pot, lockPerPlayer, maxPot: lockPerPlayer * playerIds.length };
  }

  payoutWinner(roomId, winnerId, options = {}) {
    const escrow = this.escrows.get(roomId);
    if (!escrow) return null;
    // Claim escrow immediately so concurrent settlement calls can never double-pay
    this.escrows.delete(roomId);

    const winnerWallet = this.getWallet(winnerId);
    const playerIds = escrow.playerIds || [escrow.player1Id, escrow.player2Id].filter(Boolean);
    const lockPerPlayer = escrow.lockPerPlayer || escrow.stakeAmount;
    const isDouble = !!(options && options.isDouble && escrow.lockMultiplier === 2);
    const effectiveStake = isDouble ? escrow.stakeAmount * 2 : escrow.stakeAmount;
    const effectivePot = effectiveStake * playerIds.length;
    const refundPerPlayer = Math.max(0, lockPerPlayer - effectiveStake);

    // 1. Update ALL in-memory balances first (release locks + refund unused double lock + credit winner)
    for (const pid of playerIds) {
      const pWallet = this.getWallet(pid);
      pWallet.locked = Math.max(0, pWallet.locked - lockPerPlayer);
      if (refundPerPlayer > 0) {
        pWallet.balance += refundPerPlayer;
        pWallet.transactions.push({
          type: 'ESCROW_REFUND',
          amount: refundPerPlayer,
          roomId,
          date: new Date().toISOString()
        });
      }
    }

    // Credit pot to winner (13% platform fee on winnings / profit)
    const profit = Math.max(0, effectivePot - effectiveStake);
    const platformRake = Math.floor(profit * 0.13);
    const netWin = effectivePot - platformRake;

    winnerWallet.balance += netWin;
    winnerWallet.transactions.push({
      type: 'GAME_WIN',
      amount: netWin,
      pot: effectivePot,
      rake: platformRake,
      isDouble,
      roomId,
      date: new Date().toISOString()
    });

    // 2. Persist ONCE per unique participant AFTER all balance math is complete
    const uniquePlayers = new Set(playerIds);
    uniquePlayers.add(winnerId);
    for (const pid of uniquePlayers) {
      if (!this._isBot(pid)) {
        this._saveBalanceToDb(pid);
      }
    }

    // 3. Record transaction audit logs in Supabase
    for (const pid of playerIds) {
      if (!this._isBot(pid) && refundPerPlayer > 0) {
        supabase.from('transactions').insert({
          user_id: pid,
          type: 'ESCROW_REFUND',
          amount: refundPerPlayer,
          room_id: roomId,
          description: `Refund unused double lock ${refundPerPlayer} ETB for game ${roomId}`
        }).then(() => { }).catch(() => { });
      }
    }
    if (!this._isBot(winnerId)) {
      supabase.from('transactions').insert({
        user_id: winnerId,
        type: 'GAME_WIN',
        amount: netWin,
        room_id: roomId,
        description: `Won ${netWin} ETB (pot: ${effectivePot}, rake: ${platformRake}${isDouble ? ', DOUBLE' : ''})`
      }).then(() => { }).catch(() => { });
    }

    return { winnerWallet, netWin, rake: platformRake, effectivePot, isDouble, refundPerPlayer };
  }

  refundEscrow(roomId) {
    const escrow = this.escrows.get(roomId);
    if (!escrow) return;
    this.escrows.delete(roomId);

    const refundAmt = escrow.lockPerPlayer || escrow.stakeAmount;
    const playerIds = escrow.playerIds || [escrow.player1Id, escrow.player2Id].filter(Boolean);
    for (const pid of playerIds) {
      const pWallet = this.getWallet(pid);
      pWallet.balance += refundAmt;
      pWallet.locked = Math.max(0, pWallet.locked - refundAmt);
      if (!this._isBot(pid)) {
        this._saveBalanceToDb(pid);
        supabase.from('transactions').insert({
          user_id: pid,
          type: 'ESCROW_REFUND',
          amount: refundAmt,
          room_id: roomId,
          description: `Refund ${refundAmt} ETB from game ${roomId}`
        }).then(() => { }).catch(() => { });
      }
    }
  }

  // Monte settlement: 5% platform fee deducted from each player's base stake, 95% (+ any 2x double lock) refunded
  settleMonte(roomId, feeRate = 0.05) {
    const escrow = this.escrows.get(roomId);
    if (!escrow) return null;
    this.escrows.delete(roomId);

    const lockPerPlayer = Math.round(Number(escrow.lockPerPlayer || escrow.stakeAmount) || 0);
    // Keep all DB-persisted amounts as integers (users.balance & users.locked are INTEGER in Supabase)
    const rawFee = escrow.stakeAmount * feeRate;
    const feePerPlayer = rawFee > 0 ? Math.max(1, Math.min(lockPerPlayer, Math.round(rawFee))) : 0;
    const refundPerPlayer = Math.max(0, lockPerPlayer - feePerPlayer);
    const playerIds = escrow.playerIds || [escrow.player1Id, escrow.player2Id].filter(Boolean);

    for (const pid of playerIds) {
      const pWallet = this.getWallet(pid);
      pWallet.balance += refundPerPlayer;
      pWallet.locked = Math.max(0, pWallet.locked - lockPerPlayer);
      if (!Array.isArray(pWallet.transactions)) pWallet.transactions = [];
      pWallet.transactions.push({
        type: 'MONTE_REFUND',
        amount: refundPerPlayer,
        fee: feePerPlayer,
        roomId,
        date: new Date().toISOString()
      });
      if (!this._isBot(pid)) {
        this._saveBalanceToDb(pid);
        supabase.from('transactions').insert({
          user_id: pid,
          type: 'MONTE_REFUND',
          amount: refundPerPlayer,
          room_id: roomId,
          description: `Monte settlement: refunded ${refundPerPlayer} ETB (5% fee: ${feePerPlayer} ETB) for game ${roomId}`
        }).then(() => { }).catch(() => { });
      }
    }

    this.escrows.delete(roomId);
    return { feePerPlayer, refundPerPlayer, stakeAmount: escrow.stakeAmount };
  }

  // On server boot (when no games are active in RAM), refund any orphaned game escrow still stuck in `locked`
  async recoverOrphanedGameEscrows(pendingWithdrawals = []) {
    await this.ensureLoaded();
    if (!this._supabaseLoadedSuccess) return 0;

    const pendingWdByUser = new Map();
    for (const w of (pendingWithdrawals || [])) {
      if (w && w.status === 'PENDING' && w.userId) {
        pendingWdByUser.set(w.userId, (pendingWdByUser.get(w.userId) || 0) + (Number(w.amount) || 0));
      }
    }

    let recoveredUsers = 0;
    for (const [userId, wallet] of this.wallets.entries()) {
      if (this._isBot(userId)) continue;
      const locked = Number(wallet.locked) || 0;
      if (locked <= 0) continue;
      const expectedWdLock = pendingWdByUser.get(userId) || 0;
      const orphan = locked - expectedWdLock;
      if (orphan > 0) {
        wallet.locked = expectedWdLock;
        wallet.balance = (Number(wallet.balance) || 0) + orphan;
        recoveredUsers++;
        console.log(`[WalletManager] Recovered ${orphan} ETB orphaned locked balance for ${userId} (${wallet.name || 'Player'})`);
        await this._saveBalanceToDb(userId);
        try {
          await supabase.from('transactions').insert({
            user_id: userId,
            type: 'ESCROW_RECOVER',
            amount: orphan,
            description: `Recovered ${orphan} ETB orphaned locked balance on server start`
          });
        } catch (e) { }
      }
    }
    return recoveredUsers;
  }

  async getAllUsersForAdmin() {
    const byId = new Map();
    const localById = new Map();
    for (const u of (this.usersList || [])) {
      if (u && u.id) localById.set(u.id, u);
    }

    // 1. Fetch from Supabase users table (authoritative when reachable)
    let supabaseOk = false;
    try {
      const { data: rows, error } = await supabase
        .from('users')
        .select('id, name, phone, balance, locked, created_at')
        .order('created_at', { ascending: false })
        .limit(500);
      if (!error && Array.isArray(rows)) {
        supabaseOk = true;
        const dbIds = new Set();
        for (const r of rows) {
          if (!r || !r.id || this._isBot(r.id)) continue;
          dbIds.add(r.id);
          const liveW = this.wallets.get(r.id);
          const useLive = liveW && !this._canOverwriteFromDb(r.id);
          const localRec = localById.get(r.id);
          byId.set(r.id, {
            id: r.id,
            name: (liveW && liveW.name) || r.name || (localRec && localRec.name) || 'Player',
            phone: (liveW && liveW.phone) || r.phone || (localRec && localRec.phone) || '',
            balance: useLive ? liveW.balance : (r.balance ?? 0),
            locked: useLive ? liveW.locked : (r.locked ?? 0),
            hasPassword: !!(localRec && localRec.passwordHash),
            createdAt: r.created_at || (localRec && localRec.createdAt) || null
          });
        }
        // If we got the full table (< 500 rows), prune deleted users from local cache/file
        if (rows.length < 500) {
          const beforeLen = (this.usersList || []).length;
          this.usersList = (this.usersList || []).filter(u => u && dbIds.has(u.id));
          if (this.usersList.length !== beforeLen) {
            this._saveUsersToFile();
          }
          for (const id of Array.from(this.wallets.keys())) {
            if (!this._isBot(id) && !dbIds.has(id) && !this.hasActiveEscrow(id)) {
              this.wallets.delete(id);
            }
          }
        }
      }
    } catch (e) { }

    // 2. Fallback to local users.json only if Supabase failed
    if (!supabaseOk) {
      for (const u of (this.usersList || [])) {
        if (this._isBot(u.id)) continue;
        const liveW = this.wallets.get(u.id);
        byId.set(u.id, {
          id: u.id,
          name: (liveW && liveW.name) || u.name || 'Player',
          phone: (liveW && liveW.phone) || u.phone || '',
          balance: liveW ? liveW.balance : (u.balance ?? 0),
          locked: liveW ? liveW.locked : (u.locked ?? 0),
          hasPassword: !!(u.passwordHash),
          createdAt: u.createdAt || null
        });
      }
    }

    return Array.from(byId.values()).sort((a, b) => {
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return tb - ta;
    });
  }
}

module.exports = new WalletManager();
