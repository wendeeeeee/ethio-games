// engine/DamaGameRoom.js
const {
  createInitialDamaBoard,
  getAllLegalMovesForSide,
  getPiecesWithCaptures,
  countPieces,
  applyDamaMove
} = require('./damaRules');
const walletManager = require('./walletManager');

class DamaGameRoom {
  constructor(roomId, creator, stakeAmount = 10, options = {}) {
    this.roomId = roomId;
    this.gameType = 'DAMA';
    this.mode = (options && options.mode === 'tankegna') ? 'tankegna' : 'egregna'; // 'egregna' | 'tankegna'
    this.creator = creator; // { id, name, socketId } -> Side 'W'
    this.joiner = null;     // { id, name, socketId } -> Side 'B'
    this.players = [creator];
    this.maxPlayers = 2;
    this.stakeAmount = stakeAmount;
    this.pot = 0;
    this.isFreeBot = false;

    this.board = createInitialDamaBoard();
    this.sideMap = {
      W: creator,
      B: null
    };
    this.status = 'WAITING'; // WAITING, PLAYING, FINISHED, EXPIRED
    this.currentTurnPlayerId = null;
    this.mustContinueFrom = null;
    this.pendingHuff = null;
    this.lastMove = null;
    this.winner = null;
    this.winReason = null;
    this.forfeitedPlayer = null;
    this.noProgressMoves = 0;
    this.kingVsKingMoves = 0;
    this.moveCount = 0;
    this.positionHistory = {};
    this.logs = [];

    this.turnTimer = null;
    this.turnDeadline = null;
    this.temporarilyLeft = {};
    this.leaveTimeouts = {};
    this.onTurnTimeoutCallback = null;
    this.onLeaveTimeoutCallback = null;

    this.log(`♟️ የዳማ ጨዋታ ተፈጠረ በ ${creator.name} (${stakeAmount} ETB)!`);
  }

  clearAllTimers() {
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    this.turnDeadline = null;
    if (this.leaveTimeouts) {
      for (const uid in this.leaveTimeouts) {
        clearTimeout(this.leaveTimeouts[uid]);
      }
      this.leaveTimeouts = {};
    }
  }

  getBoardSignature(turnSide = 'W') {
    const rows = this.board.map(row =>
      row.map(c => (!c ? '.' : (c.side === 'W' ? (c.isKing ? 'W' : 'w') : (c.isKing ? 'B' : 'b')))).join('')
    ).join('/');
    return `${rows}|${turnSide || 'W'}`;
  }

  triggerDraw(reasonLog = 'ጨዋታው ስለማያልቅ በአቻ ተጠናቋል') {
    this.status = 'FINISHED';
    this.winner = 'DRAW';
    this.winReason = 'DRAW';
    this.mustContinueFrom = null;
    this.pendingHuff = null;
    this.clearAllTimers();

    let drawPayout = null;
    if (!this.isFreeBot && this.stakeAmount > 0) {
      drawPayout = walletManager.settleMonte(this.roomId, 0.05);
    }
    this.log(
      drawPayout
        ? `🤝 አቻ (DRAW)! ${reasonLog} — 5% (${drawPayout.feePerPlayer} ETB) ተቀንሶ ${drawPayout.refundPerPlayer} ETB ለእያንዳንዱ ተመልሷል።`
        : `🤝 አቻ (DRAW)! ${reasonLog}።`
    );
    return drawPayout;
  }

  log(message) {
    const time = new Date().toLocaleTimeString();
    this.logs.unshift(`[${time}] ${message}`);
    if (this.logs.length > 50) this.logs.pop();
  }

  getPlayerSide(playerId) {
    if (this.creator && this.creator.id === playerId) return 'W';
    if (this.joiner && this.joiner.id === playerId) return 'B';
    return null;
  }

  getOpponent(playerId) {
    return this.players.find(p => p && p.id !== playerId) || null;
  }

  resetTurnTimer(onTimeout, durationOverrideMs = null) {
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    if (this.status !== 'PLAYING') {
      this.turnDeadline = null;
      return;
    }
    const defaultMs = this.mustContinueFrom ? 10 * 1000 : 60 * 1000;
    const durationMs = (typeof durationOverrideMs === 'number' && durationOverrideMs > 0) ? durationOverrideMs : defaultMs;
    this.turnDeadline = Date.now() + durationMs;
    const cb = onTimeout || this.onTurnTimeoutCallback;
    this.turnTimer = setTimeout(() => {
      if (this.status === 'PLAYING') {
        this.handleTurnTimeout(cb);
      }
    }, durationMs);
  }

  checkTurnTimeout() {
    if (this.status !== 'PLAYING') return;
    if (this.turnDeadline && Date.now() >= this.turnDeadline - 500) {
      this.handleTurnTimeout(this.onTurnTimeoutCallback);
    }
  }

  handleTurnTimeout(onTimeout) {
    if (this.status !== 'PLAYING') return;

    // If the player already ate 1 piece and had 10s to take a 2nd capture, pass the turn (do NOT forfeit!)
    if (this.mustContinueFrom) {
      const timedOutId = this.currentTurnPlayerId;
      const side = this.getPlayerSide(timedOutId);
      const opp = this.getOpponent(timedOutId);
      const contPos = { r: this.mustContinueFrom.r, c: this.mustContinueFrom.c };
      this.mustContinueFrom = null;
      if (opp) {
        this.currentTurnPlayerId = opp.id;
        if (side && this.board[contPos.r] && this.board[contPos.r][contPos.c]) {
          this.pendingHuff = {
            offenderSide: side,
            byPlayerId: opp.id,
            pieces: [contPos]
          };
        }
      }
      this.resetTurnTimer(onTimeout);
      if (onTimeout) onTimeout(this, null, null, false);
      return;
    }

    const timedOutId = this.currentTurnPlayerId;
    const timedOutPlayer = this.players.find(p => p.id === timedOutId) || { id: timedOutId, name: 'Player' };

    if (this.moveCount === 0) {
      this.status = 'EXPIRED';
      this.winner = null;
      this.winReason = 'NO_MOVES_TIMEOUT';
      this.clearAllTimers();
      if (!this.isFreeBot && this.stakeAmount > 0) {
        walletManager.refundEscrow(this.roomId);
      }
      this.log(`⏳ ጨዋታው ሳይጀመር 60 ሰከንድ ስላለፈ ተሰርዞ ብሩ ተመልሷል።`);
      if (onTimeout) onTimeout(this, null, timedOutPlayer, true);
      return;
    }

    const winner = this.getOpponent(timedOutId);

    this.status = 'FINISHED';
    this.winner = winner;
    this.winReason = 'TIMEOUT_FORFEIT';
    this.forfeitedPlayer = { id: timedOutPlayer.id, name: timedOutPlayer.name };
    this.clearAllTimers();

    if (winner && !this.isFreeBot && this.stakeAmount > 0) {
      walletManager.payoutWinner(this.roomId, winner.id);
    }
    this.log(`⏰ ${timedOutPlayer.name} በ 60 ሰከንድ ውስጥ ስላልተንቀሳቀሰ ተሸንፏል! ${winner ? winner.name : 'ተጋጣሚ'} አሸነፈ!`);
    if (onTimeout) onTimeout(this, winner, timedOutPlayer, true);
  }

  playerLeaveTemp(userId, onTimeout) {
    if (this.status !== 'PLAYING' || this.isFreeBot) return;
    if (!this.players.some(p => p.id === userId)) return;

    if (this.temporarilyLeft[userId] && this.leaveTimeouts[userId]) {
      return;
    }

    const rawDeadline = Date.now() + 60 * 1000;
    const deadline = (this.currentTurnPlayerId === userId && this.turnDeadline)
      ? Math.min(rawDeadline, this.turnDeadline)
      : rawDeadline;
    this.temporarilyLeft[userId] = { leftAt: Date.now(), deadline };

    if (this.leaveTimeouts[userId]) {
      clearTimeout(this.leaveTimeouts[userId]);
    }
    const cb = onTimeout || this.onLeaveTimeoutCallback;
    const scheduleAbandonCheck = (delayMs) => {
      this.leaveTimeouts[userId] = setTimeout(() => {
        const entry = this.temporarilyLeft && this.temporarilyLeft[userId];
        if (this.status !== 'PLAYING' || !entry) return;
        const remaining = entry.deadline - Date.now();
        if (remaining > 500) {
          scheduleAbandonCheck(remaining);
          return;
        }
        delete this.leaveTimeouts[userId];
        delete this.temporarilyLeft[userId];
        const leaver = this.players.find(p => p.id === userId) || { id: userId, name: 'Player' };
        if (this.moveCount === 0) {
          this.status = 'EXPIRED';
          this.winner = null;
          this.winReason = 'NO_MOVES_ABANDON';
          this.clearAllTimers();
          if (!this.isFreeBot && this.stakeAmount > 0) {
            walletManager.refundEscrow(this.roomId);
          }
          this.log(`ℹ️ ጨዋታው ሳይጀመር ${leaver.name} ስለወጣ ብሩ ተመልሷል።`);
          if (cb) cb(this, null, leaver, true);
          return;
        }
        const winner = this.getOpponent(userId);
        this.status = 'FINISHED';
        this.winner = winner;
        this.winReason = 'ABANDON_FORFEIT';
        this.forfeitedPlayer = { id: leaver.id, name: leaver.name };
        this.clearAllTimers();
        if (winner && !this.isFreeBot && this.stakeAmount > 0) {
          walletManager.payoutWinner(this.roomId, winner.id);
        }
        this.log(`❌ ${leaver.name} በ 1 ደቂቃ ውስጥ ስላልተመለሰ ተሸንፏል!`);
        if (cb) cb(this, winner, leaver, true);
      }, Math.max(50, delayMs));
    };
    scheduleAbandonCheck(60 * 1000);
  }

  playerReturn(userId) {
    if (this.leaveTimeouts && this.leaveTimeouts[userId]) {
      clearTimeout(this.leaveTimeouts[userId]);
      delete this.leaveTimeouts[userId];
    }
    if (this.temporarilyLeft && this.temporarilyLeft[userId]) {
      delete this.temporarilyLeft[userId];
      if (this.status === 'PLAYING' && this.currentTurnPlayerId === userId && !this.turnTimer) {
        const remainingMs = this.turnDeadline ? Math.max(50, this.turnDeadline - Date.now()) : (this.mustContinueFrom ? 10 * 1000 : 60 * 1000);
        this.resetTurnTimer(this.onTurnTimeoutCallback, remainingMs);
      }
      return true;
    }
    return false;
  }

  join(player) {
    if (this.players.length >= this.maxPlayers) return { success: false, message: 'Room already full' };
    if (this.players.some(p => p.id === player.id)) return { success: false, message: 'Already in room' };

    this.players.push(player);
    this.joiner = player;
    this.sideMap.B = player;

    if (this.isFreeBot || this.stakeAmount <= 0) {
      this.pot = 0;
    } else {
      const escrowResult = walletManager.lockEscrow(this.roomId, this.players.map(p => p.id), this.stakeAmount, { lockMultiplier: 1 });
      if (!escrowResult.success) {
        this.players.pop();
        this.joiner = null;
        this.sideMap.B = null;
        return { success: false, message: escrowResult.message };
      }
      this.pot = escrowResult.pot;
    }

    this.status = 'PLAYING';
    this.currentTurnPlayerId = this.creator.id; // Side 'W' moves first
    this.mustContinueFrom = null;
    this.resetTurnTimer();
    this.log(`🎮 ${player.name} ተቀላቅሏል! ጨዋታው ተጀመረ — ${this.creator.name} ይጀምራል።`);
    return { success: true, started: true };
  }

  makeMove(playerId, fromR, fromC, toR, toC) {
    if (this.temporarilyLeft && this.temporarilyLeft[playerId]) {
      this.playerReturn(playerId);
    }
    if (this.status !== 'PLAYING') {
      return { success: false, message: 'ጨዋታው በሂደት ላይ አይደለም!' };
    }
    if (this.currentTurnPlayerId !== playerId) {
      return { success: false, message: 'የአንተ ተራ አይደለም!' };
    }
    const side = this.getPlayerSide(playerId);
    if (!side) {
      return { success: false, message: 'ተጫዋች አልተገኘም!' };
    }

    const res = applyDamaMove(
      this.board,
      side,
      Number(fromR),
      Number(fromC),
      Number(toR),
      Number(toC),
      this.mode,
      this.mustContinueFrom
    );

    if (!res.valid) {
      return { success: false, message: res.message };
    }

    this.board = res.board;
    this.moveCount += 1;
    this.mustContinueFrom = res.mustContinueFrom;
    this.pendingHuff = null;
    this.lastMove = {
      from: { r: Number(fromR), c: Number(fromC) },
      to: { r: Number(toR), c: Number(toC) },
      isCapture: res.isCapture,
      capturedPiece: res.capturedPiece,
      huffedPiece: null,
      promoted: res.promoted,
      by: playerId
    };

    const playerName = (this.players.find(p => p.id === playerId) || {}).name || 'Player';
    if (res.isCapture) {
      this.log(`⚔️ ${playerName} ጠጠር በላ!`);
    }
    if (res.promoted) {
      this.log(`👑 ${playerName} ዳማ (ንጉሥ) አደረገ!`);
    }

    if (res.winnerSide) {
      const winnerObj = this.sideMap[res.winnerSide] || this.players.find(p => p.id === playerId);
      this.status = 'FINISHED';
      this.winner = winnerObj;
      this.winReason = res.winReason || 'ALL_CAPTURED';
      this.mustContinueFrom = null;
      this.pendingHuff = null;
      this.clearAllTimers();

      let payout = null;
      if (!this.isFreeBot && this.stakeAmount > 0 && winnerObj) {
        payout = walletManager.payoutWinner(this.roomId, winnerObj.id);
      }
      this.log(`🏆 ${winnerObj ? winnerObj.name : 'Player'} ዳማውን አሸነፈ!`);
      return {
        success: true,
        isWin: true,
        huffedPiece: null,
        promoted: res.promoted,
        turnFinished: true,
        payout
      };
    }

    if (res.turnFinished) {
      const opp = this.getOpponent(playerId);
      if (opp) {
        this.currentTurnPlayerId = opp.id;
        if (res.missedCapturePieces && res.missedCapturePieces.length > 0) {
          this.pendingHuff = {
            offenderSide: side,
            byPlayerId: opp.id,
            pieces: res.missedCapturePieces
          };
        }
      }
      this.mustContinueFrom = null;

      // Endless / Stalemate Draw detection (5% fee, 95% refund)
      const hadProgress = !!(res.isCapture || res.promoted);
      if (hadProgress) {
        this.noProgressMoves = 0;
        this.kingVsKingMoves = 0;
        this.positionHistory = {};
      } else {
        this.noProgressMoves += 1;
        const cNow = countPieces(this.board);
        if (cNow.W === 1 && cNow.B === 1 && cNow.WKings === 1 && cNow.BKings === 1) {
          this.kingVsKingMoves += 1;
        } else {
          this.kingVsKingMoves = 0;
        }
      }

      const nextSide = this.getPlayerSide(this.currentTurnPlayerId) || opp?.side || 'W';
      const sig = this.getBoardSignature(nextSide);
      this.positionHistory[sig] = (this.positionHistory[sig] || 0) + 1;

      if (this.positionHistory[sig] >= 3) {
        const payout = this.triggerDraw('ተመሳሳይ አቀማመጥ 3 ጊዜ ስለተደጋገመ');
        return { success: true, isWin: false, isDraw: true, huffedPiece: null, promoted: res.promoted, turnFinished: true, payout };
      }
      if (this.kingVsKingMoves >= 6) {
        const payout = this.triggerDraw('1 ንጉሥ ከ 1 ንጉሥ ጋር ማሸነፍ ስለማይቻል');
        return { success: true, isWin: false, isDraw: true, huffedPiece: null, promoted: res.promoted, turnFinished: true, payout };
      }
      if (this.noProgressMoves >= 30) {
        const payout = this.triggerDraw('ለ 30 ተከታታይ ዙሮች መብላት/ንጉሥ ስላልተደረገ');
        return { success: true, isWin: false, isDraw: true, huffedPiece: null, promoted: res.promoted, turnFinished: true, payout };
      }
    }

    this.resetTurnTimer();
    return {
      success: true,
      isWin: false,
      huffedPiece: null,
      promoted: res.promoted,
      mustContinueFrom: this.mustContinueFrom,
      turnFinished: res.turnFinished
    };
  }

  callEfeta(playerId, targetR, targetC) {
    if (this.temporarilyLeft && this.temporarilyLeft[playerId]) {
      this.playerReturn(playerId);
    }
    if (this.status !== 'PLAYING') {
      return { success: false, message: 'ጨዋታው በሂደት ላይ አይደለም!' };
    }
    if (this.currentTurnPlayerId !== playerId) {
      return { success: false, message: 'የአንተ ተራ አይደለም!' };
    }
    if (this.mustContinueFrom) {
      return { success: false, message: '⚠️ ይህ እንቅስቃሴ አይፈቀድም!' };
    }
    const r = Number(targetR);
    const c = Number(targetC);
    if (!this.pendingHuff || this.pendingHuff.byPlayerId !== playerId) {
      return { success: true, hit: false, message: '❌ ይህ ጠጠር መብላት አልቻለም ነበር!' };
    }
    const offenderSide = this.pendingHuff.offenderSide;
    const isMatch = this.pendingHuff.pieces.some(p => p.r === r && p.c === c);
    const targetPiece = this.board[r] && this.board[r][c];
    this.pendingHuff = null; // 1 Efeta attempt per turn

    if (!isMatch || !targetPiece || targetPiece.side !== offenderSide) {
      return { success: true, hit: false, message: '❌ ይህ ጠጠር መብላት አልቻለም ነበር!' };
    }

    const removed = { ...targetPiece, r, c };
    this.board[r][c] = null;
    this.noProgressMoves = 0;
    this.kingVsKingMoves = 0;
    this.positionHistory = {};
    const playerName = (this.players.find(p => p.id === playerId) || {}).name || 'Player';
    this.log(`🖐️ ${playerName} እፈታ ብሎ ጠጠር አነሳ!`);

    const counts = countPieces(this.board);
    if (counts[offenderSide] === 0) {
      const winnerObj = this.players.find(p => p.id === playerId);
      this.status = 'FINISHED';
      this.winner = winnerObj;
      this.winReason = 'ALL_CAPTURED';
      this.clearAllTimers();
      let payout = null;
      if (!this.isFreeBot && this.stakeAmount > 0 && winnerObj) {
        payout = walletManager.payoutWinner(this.roomId, winnerObj.id);
      }
      this.log(`🏆 ${winnerObj ? winnerObj.name : 'Player'} ዳማውን አሸነፈ!`);
      return { success: true, hit: true, removed, isWin: true, payout };
    }

    this.resetTurnTimer();
    return { success: true, hit: true, removed, isWin: false };
  }

  getPublicState(forPlayerId) {
    const mySide = this.getPlayerSide(forPlayerId) || 'W';
    const opp = this.getOpponent(forPlayerId);
    const counts = countPieces(this.board);
    const isMyTurn = this.status === 'PLAYING' && this.currentTurnPlayerId === forPlayerId;

    return {
      roomId: this.roomId,
      gameType: 'DAMA',
      damaMode: this.mode,
      status: this.status,
      stakeAmount: this.stakeAmount,
      pot: this.pot,
      maxPlayers: this.maxPlayers,
      playersCount: this.players.length,
      creator: { id: this.creator.id, name: this.creator.name },
      joiner: this.joiner ? { id: this.joiner.id, name: this.joiner.name } : null,
      players: this.players.map(p => ({ id: p.id, name: p.name })),
      opponentName: opp ? opp.name : 'ተጋጣሚ',
      mySide,
      board: this.board,
      counts,
      capturedCounts: {
        W: 12 - counts.W,
        B: 12 - counts.B
      },
      mustContinueFrom: null,
      mustCaptureAvailable: false,
      legalMoves: [],
      lastMove: this.lastMove,
      currentTurnPlayerId: this.currentTurnPlayerId,
      isMyTurn,
      winner: this.winner,
      winReason: this.winReason,
      turnDeadline: this.turnDeadline || (
        this.currentTurnPlayerId && this.temporarilyLeft && this.temporarilyLeft[this.currentTurnPlayerId]
          ? this.temporarilyLeft[this.currentTurnPlayerId].deadline
          : null
      ),
      turnSecondsLeft: (() => {
        const dl = this.turnDeadline || (
          this.currentTurnPlayerId && this.temporarilyLeft && this.temporarilyLeft[this.currentTurnPlayerId]
            ? this.temporarilyLeft[this.currentTurnPlayerId].deadline
            : null
        );
        return dl ? Math.max(0, Math.round((dl - Date.now()) / 1000)) : (this.mustContinueFrom ? 10 : 60);
      })(),
      temporarilyLeft: this.temporarilyLeft || {},
      forfeitedPlayer: this.forfeitedPlayer,
      logs: this.logs.slice(0, 10)
    };
  }
}

class DamaBotPlayer {
  constructor(room, botId) {
    this.room = room;
    this.botId = botId;
  }

  takeTurn(onUpdate) {
    if (!this.room || this.room.status !== 'PLAYING') return;
    if (this.room.currentTurnPlayerId !== this.botId) return;

    const delayMs = this.room.mustContinueFrom ? 1250 : 1050;
    setTimeout(() => {
      if (!this.room || this.room.status !== 'PLAYING') return;
      if (this.room.currentTurnPlayerId !== this.botId) return;

      const side = this.room.getPlayerSide(this.botId);
      const moves = getAllLegalMovesForSide(this.room.board, side, this.room.mode, this.room.mustContinueFrom);
      if (!moves || moves.length === 0) return;

      // Always capture if capture exists (avoids Huff penalty!)
      const captures = moves.filter(m => m.isCapture);
      let chosen = null;

      if (captures.length > 0) {
        // Score captures: capturing a King or promoting is best
        captures.sort((a, b) => {
          const targetA = this.room.board[a.captured.r]?.[a.captured.c];
          const targetB = this.room.board[b.captured.r]?.[b.captured.c];
          const scoreA = (targetA && targetA.isKing ? 5 : 1) + ((side === 'B' ? a.to.r === 7 : a.to.r === 0) ? 3 : 0);
          const scoreB = (targetB && targetB.isKing ? 5 : 1) + ((side === 'B' ? b.to.r === 7 : b.to.r === 0) ? 3 : 0);
          return scoreB - scoreA;
        });
        chosen = captures[0];
      } else {
        // Evaluate simple moves: prefer promotion and avoid landing where opponent can immediately capture
        const oppSide = side === 'W' ? 'B' : 'W';
        const scored = moves.map(m => {
          const sim = applyDamaMove(this.room.board, side, m.from.r, m.from.c, m.to.r, m.to.c, this.room.mode, null);
          let score = Math.random() * 0.5;
          if (sim.promoted) score += 10;
          if (sim.board) {
            const oppCaps = getPiecesWithCaptures(sim.board, oppSide, this.room.mode);
            if (oppCaps.length > 0) score -= 6;
          }
          // Prefer advancing pieces
          score += side === 'B' ? m.to.r * 0.2 : (7 - m.to.r) * 0.2;
          return { move: m, score };
        });
        scored.sort((a, b) => b.score - a.score);
        chosen = scored[0].move;
      }

      const res = this.room.makeMove(this.botId, chosen.from.r, chosen.from.c, chosen.to.r, chosen.to.c);
      if (onUpdate) onUpdate(this.room, res);

      if (this.room.status === 'PLAYING' && this.room.currentTurnPlayerId === this.botId) {
        this.takeTurn(onUpdate);
      }
    }, delayMs);
  }
}

module.exports = { DamaGameRoom, DamaBotPlayer };
