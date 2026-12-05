// engine/withdrawManager.js
// Handles withdraw requests with graceful offline/JSON fallback and Supabase sync

const fs = require('fs');
const path = require('path');
const { supabase } = require('./supabaseClient');

const DATA_FILE = path.join(__dirname, '..', 'data', 'withdrawals.json');

class WithdrawManager {
  constructor() {
    this.withdrawals = [];
    this.hasSupabaseTable = null; // null = untested, true/false
    this._lastRefreshAt = 0;
    this._processingIds = new Set();
    this._loadFromFile();
    this._initSupabaseCheck();
  }

  _loadFromFile() {
    try {
      if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, 'utf8');
        this.withdrawals = JSON.parse(raw);
      }
    } catch (e) {
      this.withdrawals = [];
    }
  }

  _saveToFile() {
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(this.withdrawals, null, 2), 'utf8');
    } catch (e) {
      console.error('[WithdrawManager] Error saving to file:', e.message);
    }
  }

  _mergeRecord(map, record) {
    const id = String(record.id);
    if (!map.has(id)) {
      map.set(id, record);
    } else {
      const local = map.get(id);
      if (local.status !== record.status || (!local.accountName && record.accountName)) {
        local.status = record.status;
        local.adminNote = record.adminNote || local.adminNote;
        local.payoutTxnId = record.payoutTxnId || local.payoutTxnId;
        local.reviewedAt = record.reviewedAt || local.reviewedAt;
        local.accountName = record.accountName || local.accountName;
      }
    }
  }

  async _initSupabaseCheck() {
    await this.refreshFromSupabase(true);
  }

  async refreshFromSupabase(force = false) {
    const now = Date.now();
    if (!force && now - this._lastRefreshAt < 2500) return;
    this._lastRefreshAt = now;

    const map = new Map();
    this.withdrawals.forEach(w => map.set(String(w.id), w));
    let mergedAny = false;

    // 1. Primary: withdrawals table
    try {
      const { data: remote, error } = await supabase
        .from('withdrawals')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(1000);
      if (!error) {
        this.hasSupabaseTable = true;
        if (remote && remote.length > 0) {
          remote.forEach(r => {
            this._mergeRecord(map, {
              id: r.id,
              userId: r.user_id,
              userName: r.user_name || '',
              userPhone: r.user_phone || '',
              amount: r.amount,
              method: r.method || 'telebirr',
              accountNumber: r.account_number || '',
              accountName: r.account_name || '',
              status: r.status,
              payoutTxnId: r.payout_txn_id || '',
              adminNote: r.admin_note || '',
              createdAt: r.created_at,
              reviewedAt: r.reviewed_at
            });
          });
          mergedAny = true;
        }
      } else {
        this.hasSupabaseTable = false;
      }
    } catch (e) {
      this.hasSupabaseTable = false;
    }

    // 2. Backup: transactions table (type = 'WITHDRAW_REQ') in case withdrawals table doesn't exist or had insert error
    try {
      const { data: txRows, error: txErr } = await supabase
        .from('transactions')
        .select('*')
        .eq('type', 'WITHDRAW_REQ')
        .order('created_at', { ascending: false })
        .limit(1000);
      if (!txErr && Array.isArray(txRows) && txRows.length > 0) {
        txRows.forEach(t => {
          if (!t.room_id) return;
          let meta = {};
          try {
            meta = JSON.parse(t.description || '{}');
          } catch (e) { }
          this._mergeRecord(map, {
            id: t.room_id,
            userId: t.user_id,
            userName: meta.userName || '',
            userPhone: meta.userPhone || '',
            amount: t.amount,
            method: meta.method || 'telebirr',
            accountNumber: meta.accountNumber || '',
            accountName: meta.accountName || '',
            status: meta.status || 'PENDING',
            payoutTxnId: meta.payoutTxnId || '',
            adminNote: meta.adminNote || '',
            createdAt: t.created_at,
            reviewedAt: meta.reviewedAt || null
          });
        });
        mergedAny = true;
      }
    } catch (e) { }

    if (mergedAny) {
      this.withdrawals = Array.from(map.values()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      this._saveToFile();
    }
  }

  _buildBackupDesc(w) {
    return JSON.stringify({
      userName: w.userName || '',
      userPhone: w.userPhone || '',
      method: w.method || 'telebirr',
      accountNumber: w.accountNumber || '',
      accountName: w.accountName || '',
      status: w.status || 'PENDING',
      payoutTxnId: w.payoutTxnId || '',
      adminNote: w.adminNote || '',
      reviewedAt: w.reviewedAt || null
    });
  }

  async _syncBackupTransaction(w, isInsert = false) {
    try {
      if (isInsert) {
        const { error } = await supabase.from('transactions').insert({
          user_id: w.userId,
          type: 'WITHDRAW_REQ',
          amount: w.amount,
          room_id: w.id,
          description: this._buildBackupDesc(w),
          created_at: w.createdAt
        });
        if (error) console.error('[WithdrawManager] Backup transaction insert error:', error.message);
      } else {
        const { error } = await supabase
          .from('transactions')
          .update({ description: this._buildBackupDesc(w) })
          .eq('type', 'WITHDRAW_REQ')
          .eq('room_id', w.id);
        if (error) console.error('[WithdrawManager] Backup transaction update error:', error.message);
      }
    } catch (e) { }
  }

  async createWithdraw({ userId, userName = '', userPhone = '', amount, method = 'telebirr', accountNumber, accountName = '' }) {
    const newWithdraw = {
      id: 'wd_' + Date.now() + '_' + Math.floor(100 + Math.random() * 900),
      userId,
      userName: userName || '',
      userPhone: userPhone || '',
      amount: Number(amount),
      method,
      accountNumber: String(accountNumber || '').trim(),
      accountName: String(accountName || '').trim(),
      status: 'PENDING',
      payoutTxnId: '',
      adminNote: '',
      createdAt: new Date().toISOString(),
      reviewedAt: null
    };

    this.withdrawals.unshift(newWithdraw);
    this._saveToFile();

    let savedPrimary = false;
    if (this.hasSupabaseTable !== false) {
      try {
        const { error } = await supabase.from('withdrawals').insert({
          id: newWithdraw.id,
          user_id: newWithdraw.userId,
          user_name: newWithdraw.userName,
          user_phone: newWithdraw.userPhone,
          amount: newWithdraw.amount,
          method: newWithdraw.method,
          account_number: newWithdraw.accountNumber,
          account_name: newWithdraw.accountName,
          status: newWithdraw.status,
          created_at: newWithdraw.createdAt
        });
        if (!error) {
          savedPrimary = true;
        } else {
          console.error('[WithdrawManager] Supabase insert error:', error.message);
        }
      } catch (e) {
        console.error('[WithdrawManager] Supabase insert failed:', e.message);
      }
    }

    // Always write backup row in transactions table if primary failed or as guaranteed fallback
    if (!savedPrimary) {
      await this._syncBackupTransaction(newWithdraw, true);
    }

    return newWithdraw;
  }

  getPendingWithdrawals() {
    return this.withdrawals.filter(w => w.status === 'PENDING');
  }

  getUserWithdrawals(userId) {
    return this.withdrawals.filter(w => w.userId === userId).slice(0, 10);
  }

  getAllWithdrawals(limit = 1000) {
    return this.withdrawals.slice(0, limit);
  }

  getWithdrawById(id) {
    return this.withdrawals.find(w => String(w.id) === String(id));
  }

  async approveWithdraw(id, payoutTxnId = '', adminNote = '') {
    const key = String(id);
    if (this._processingIds.has(key)) {
      throw new Error('Withdraw action already in progress');
    }
    this._processingIds.add(key);
    try {
      let w = this.getWithdrawById(id);
      if (!w) {
        await this.refreshFromSupabase(true);
        w = this.getWithdrawById(id);
      }
      if (!w) throw new Error('Withdraw request not found');
      if (w.status !== 'PENDING') throw new Error(`Withdraw already ${w.status}`);

      w.status = 'APPROVED';
      w.payoutTxnId = String(payoutTxnId || '').trim();
      w.adminNote = adminNote || 'Paid & Approved by Admin';
      w.reviewedAt = new Date().toISOString();

      this._saveToFile();

      if (this.hasSupabaseTable !== false) {
        try {
          const { error } = await supabase.from('withdrawals').update({
            status: 'APPROVED',
            payout_txn_id: w.payoutTxnId,
            admin_note: w.adminNote,
            reviewed_at: w.reviewedAt
          }).eq('id', w.id);
          if (error) console.error('[WithdrawManager] Supabase approve error:', error.message);
        } catch (e) {
          console.error('[WithdrawManager] Supabase approve failed:', e.message);
        }
      }
      await this._syncBackupTransaction(w, false);

      return w;
    } finally {
      this._processingIds.delete(key);
    }
  }

  async rejectWithdraw(id, adminNote = '') {
    const key = String(id);
    if (this._processingIds.has(key)) {
      throw new Error('Withdraw action already in progress');
    }
    this._processingIds.add(key);
    try {
      let w = this.getWithdrawById(id);
      if (!w) {
        await this.refreshFromSupabase(true);
        w = this.getWithdrawById(id);
      }
      if (!w) throw new Error('Withdraw request not found');
      if (w.status !== 'PENDING') throw new Error(`Withdraw already ${w.status}`);

      w.status = 'REJECTED';
      w.adminNote = adminNote || 'Rejected by Admin';
      w.reviewedAt = new Date().toISOString();

      this._saveToFile();

      if (this.hasSupabaseTable !== false) {
        try {
          const { error } = await supabase.from('withdrawals').update({
            status: 'REJECTED',
            admin_note: w.adminNote,
            reviewed_at: w.reviewedAt
          }).eq('id', w.id);
          if (error) console.error('[WithdrawManager] Supabase reject error:', error.message);
        } catch (e) {
          console.error('[WithdrawManager] Supabase reject failed:', e.message);
        }
      }
      await this._syncBackupTransaction(w, false);

      return w;
    } finally {
      this._processingIds.delete(key);
    }
  }

  // Mark ALL pending withdrawals as APPROVED without refunding/double-processing
  async markAllPendingApproved() {
    const pending = this.getPendingWithdrawals();
    const results = [];
    for (const w of pending) {
      w.status = 'APPROVED';
      w.adminNote = w.adminNote || 'Bulk re-approved (status fix)';
      w.reviewedAt = w.reviewedAt || new Date().toISOString();
      results.push(w);
    }
    this._saveToFile();

    for (const w of results) {
      if (this.hasSupabaseTable !== false) {
        try {
          await supabase.from('withdrawals').update({
            status: 'APPROVED',
            admin_note: w.adminNote,
            reviewed_at: w.reviewedAt
          }).eq('id', w.id);
        } catch (e) { }
      }
      await this._syncBackupTransaction(w, false);
    }

    return results.map(w => ({ id: w.id, userId: w.userId, amount: w.amount }));
  }
}

module.exports = new WithdrawManager();
