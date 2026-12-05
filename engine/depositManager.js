// engine/depositManager.js
// Handles deposit requests with graceful offline/JSON fallback and Supabase sync

const fs = require('fs');
const path = require('path');
const { supabase } = require('./supabaseClient');

const DATA_FILE = path.join(__dirname, '..', 'data', 'deposits.json');

class DepositManager {
  constructor() {
    this.deposits = [];
    this.hasSupabaseTable = null; // null = untested, true/false
    this._pendingTxns = new Set();
    this._processingIds = new Set();
    this._loadFromFile();
    this._initSupabaseCheck();
  }

  _loadFromFile() {
    try {
      if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, 'utf8');
        this.deposits = JSON.parse(raw);
      }
    } catch (e) {
      this.deposits = [];
    }
  }

  _saveToFile() {
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(this.deposits, null, 2), 'utf8');
    } catch (e) {
      console.error('[DepositManager] Error saving to file:', e.message);
    }
  }

  async _initSupabaseCheck() {
    try {
      const { data, error } = await supabase.from('deposits').select('id').limit(1);
      if (!error) {
        this.hasSupabaseTable = true;
        // Optionally load latest from Supabase
        const { data: remote } = await supabase.from('deposits').select('*').order('created_at', { ascending: false }).limit(1000);
        if (remote && remote.length > 0) {
          const map = new Map();
          // Keep local first, merge remote
          this.deposits.forEach(d => map.set(String(d.id), d));
          remote.forEach(r => {
            const id = String(r.id);
            const remoteRecord = {
              id: r.id,
              userId: r.user_id,
              userName: r.user_name || '',
              userPhone: r.user_phone || '',
              amount: r.amount,
              method: r.method,
              transactionId: r.transaction_id,
              status: r.status,
              adminNote: r.admin_note || '',
              createdAt: r.created_at,
              reviewedAt: r.reviewed_at
            };
            if (!map.has(id)) {
              // New deposit from Supabase not in local
              map.set(id, remoteRecord);
            } else {
              // Existing deposit: always use Supabase status as source of truth
              const local = map.get(id);
              if (local.status !== r.status) {
                local.status = r.status;
                local.adminNote = r.admin_note || local.adminNote;
                local.reviewedAt = r.reviewed_at || local.reviewedAt;
              }
            }
          });
          this.deposits = Array.from(map.values()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
          this._saveToFile();
        }
      } else {
        this.hasSupabaseTable = false;
      }
    } catch (e) {
      this.hasSupabaseTable = false;
    }
  }

  isDuplicateTxn(transactionId) {
    if (!transactionId) return false;
    const clean = transactionId.trim().toLowerCase();
    return this.deposits.some(d => d.transactionId && d.transactionId.trim().toLowerCase() === clean && d.status !== 'REJECTED');
  }

  async isDuplicateTxnAsync(transactionId) {
    if (!transactionId) return false;
    if (this.isDuplicateTxn(transactionId)) return true;
    const clean = transactionId.trim();
    if (this.hasSupabaseTable !== false) {
      try {
        const { data, error } = await supabase
          .from('deposits')
          .select('id, status')
          .ilike('transaction_id', clean)
          .neq('status', 'REJECTED')
          .limit(1);
        if (!error && Array.isArray(data) && data.length > 0) {
          return true;
        }
      } catch (e) { }
    }
    return false;
  }

  async createDeposit({ userId, userName = '', userPhone = '', amount, method = 'telebirr', transactionId }) {
    const txnTrimmed = transactionId.trim();
    const txnKey = txnTrimmed.toLowerCase();
    if (this._pendingTxns.has(txnKey)) {
      throw new Error(`ይህ Transaction ID (${txnTrimmed}) ቀድሞ ገብቷል! ተደጋጋሚ Transaction ID መጠቀም አይቻልም።`);
    }
    this._pendingTxns.add(txnKey);
    try {
      if (await this.isDuplicateTxnAsync(txnTrimmed)) {
        throw new Error(`ይህ Transaction ID (${txnTrimmed}) ቀድሞ ገብቷል! ተደጋጋሚ Transaction ID መጠቀም አይቻልም።`);
      }

      const cleanAmount = Math.round(Number(amount));
      const newDeposit = {
        id: 'dep_' + Date.now() + '_' + Math.floor(100 + Math.random() * 900),
        userId,
        userName: userName || '',
        userPhone: userPhone || '',
        amount: cleanAmount,
        method,
        transactionId: txnTrimmed,
        status: 'PENDING',
        adminNote: '',
        createdAt: new Date().toISOString(),
        reviewedAt: null
      };

      this.deposits.unshift(newDeposit);
      this._saveToFile();

      // Sync to Supabase (await to ensure it persists)
      if (this.hasSupabaseTable !== false) {
        try {
          const { error } = await supabase.from('deposits').insert({
            id: newDeposit.id,
            user_id: newDeposit.userId,
            user_name: newDeposit.userName,
            user_phone: newDeposit.userPhone,
            amount: newDeposit.amount,
            method: newDeposit.method,
            transaction_id: newDeposit.transactionId,
            status: newDeposit.status,
            created_at: newDeposit.createdAt
          });
          if (error) console.error('[DepositManager] Supabase insert error:', error.message);
        } catch (e) {
          console.error('[DepositManager] Supabase insert failed:', e.message);
        }
      }

      return newDeposit;
    } finally {
      this._pendingTxns.delete(txnKey);
    }
  }

  getPendingDeposits() {
    return this.deposits.filter(d => d.status === 'PENDING');
  }

  getUserDeposits(userId) {
    return this.deposits.filter(d => d.userId === userId).slice(0, 10).map(d => ({
      id: d.id,
      user_id: d.userId,
      amount: d.amount,
      method: d.method,
      transaction_id: d.transactionId,
      status: d.status,
      admin_note: d.adminNote || '',
      created_at: d.createdAt,
      reviewed_at: d.reviewedAt
    }));
  }

  getAllDeposits(limit = 100) {
    return this.deposits.slice(0, limit);
  }

  getDepositById(id) {
    return this.deposits.find(d => String(d.id) === String(id));
  }

  findPendingByTxn(transactionId) {
    if (!transactionId) return null;
    const clean = transactionId.trim().toLowerCase();
    return this.deposits.find(d => d.transactionId && d.transactionId.trim().toLowerCase() === clean && d.status === 'PENDING') || null;
  }

  async approveDeposit(id, adminNote = '') {
    const key = String(id);
    if (this._processingIds.has(key)) {
      throw new Error('Deposit action already in progress');
    }
    this._processingIds.add(key);
    try {
      const deposit = this.getDepositById(id);
      if (!deposit) throw new Error('Deposit not found');
      if (deposit.status !== 'PENDING') throw new Error(`Deposit already ${deposit.status}`);

      deposit.status = 'APPROVED';
      deposit.adminNote = adminNote || 'Approved by Admin';
      deposit.reviewedAt = new Date().toISOString();

      this._saveToFile();

      // Sync to Supabase (await to ensure approval persists across deploys)
      if (this.hasSupabaseTable !== false) {
        try {
          const { error } = await supabase.from('deposits').update({
            status: 'APPROVED',
            admin_note: deposit.adminNote,
            reviewed_at: deposit.reviewedAt
          }).eq('id', deposit.id);
          if (error) console.error('[DepositManager] Supabase approve sync error:', error.message);
        } catch (e) {
          console.error('[DepositManager] Supabase approve sync failed:', e.message);
        }
      }

      return deposit;
    } finally {
      this._processingIds.delete(key);
    }
  }

  async rejectDeposit(id, reason = 'ተቀባይነት አላገኘም (Invalid TXN)') {
    const key = String(id);
    if (this._processingIds.has(key)) {
      throw new Error('Deposit action already in progress');
    }
    this._processingIds.add(key);
    try {
      const deposit = this.getDepositById(id);
      if (!deposit) throw new Error('Deposit not found');
      if (deposit.status !== 'PENDING') throw new Error(`Deposit already ${deposit.status}`);

      deposit.status = 'REJECTED';
      deposit.adminNote = reason;
      deposit.reviewedAt = new Date().toISOString();

      this._saveToFile();

      // Sync to Supabase (await to ensure rejection persists across deploys)
      if (this.hasSupabaseTable !== false) {
        try {
          const { error } = await supabase.from('deposits').update({
            status: 'REJECTED',
            admin_note: deposit.adminNote,
            reviewed_at: deposit.reviewedAt
          }).eq('id', deposit.id);
          if (error) console.error('[DepositManager] Supabase reject sync error:', error.message);
        } catch (e) {
          console.error('[DepositManager] Supabase reject sync failed:', e.message);
        }
      }

      return deposit;
    } finally {
      this._processingIds.delete(key);
    }
  }
  // Mark a single deposit as APPROVED without crediting balance (for re-sync after deploy)
  async markApprovedNoCredit(id, adminNote = '') {
    const deposit = this.getDepositById(id);
    if (!deposit) throw new Error('Deposit not found');

    deposit.status = 'APPROVED';
    deposit.adminNote = adminNote || 'Re-approved (status fix)';
    deposit.reviewedAt = deposit.reviewedAt || new Date().toISOString();

    this._saveToFile();

    if (this.hasSupabaseTable !== false) {
      try {
        const { error } = await supabase.from('deposits').update({
          status: 'APPROVED',
          admin_note: deposit.adminNote,
          reviewed_at: deposit.reviewedAt
        }).eq('id', deposit.id);
        if (error) console.error('[DepositManager] Supabase markApproved error:', error.message);
      } catch (e) {
        console.error('[DepositManager] Supabase markApproved failed:', e.message);
      }
    }

    return deposit;
  }

  // Mark ALL pending deposits as APPROVED without crediting balance
  async markAllPendingApproved() {
    const pending = this.getPendingDeposits();
    const results = [];
    for (const d of pending) {
      d.status = 'APPROVED';
      d.adminNote = d.adminNote || 'Bulk re-approved (status fix)';
      d.reviewedAt = d.reviewedAt || new Date().toISOString();
      results.push({ id: d.id, userId: d.userId, amount: d.amount });
    }
    this._saveToFile();

    // Bulk update Supabase
    if (this.hasSupabaseTable !== false && results.length > 0) {
      for (const d of results) {
        try {
          await supabase.from('deposits').update({
            status: 'APPROVED',
            admin_note: 'Bulk re-approved (status fix)',
            reviewed_at: new Date().toISOString()
          }).eq('id', d.id);
        } catch (e) { }
      }
    }

    return results;
  }
}

const depositManager = new DepositManager();
module.exports = depositManager;
