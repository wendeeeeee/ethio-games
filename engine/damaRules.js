// engine/damaRules.js
// Ethiopian Dama (ዳማ) Rules: Egregna (እግረኛ) & Tankegna (ታንከኛ)

const BOARD_SIZE = 8;

function createInitialDamaBoard() {
  const board = Array.from({ length: BOARD_SIZE }, () => Array(BOARD_SIZE).fill(null));
  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      if ((r + c) % 2 === 1) {
        if (r < 3) {
          board[r][c] = { side: 'B', isKing: false };
        } else if (r > 4) {
          board[r][c] = { side: 'W', isKing: false };
        }
      }
    }
  }
  return board;
}

function cloneBoard(board) {
  return board.map(row => row.map(cell => (cell ? { ...cell } : null)));
}

function inBounds(r, c) {
  return r >= 0 && r < BOARD_SIZE && c >= 0 && c < BOARD_SIZE;
}

function getForwardDir(side) {
  return side === 'W' ? -1 : 1;
}

function isPromotionRow(r, side) {
  return side === 'W' ? r === 0 : r === BOARD_SIZE - 1;
}

/**
 * Returns legal capture moves for a single piece at (r, c).
 * Each capture move: { from: {r, c}, to: {r, c}, captured: {r, c}, isCapture: true }
 */
function getCapturesForPiece(board, r, c, mode = 'egregna', excludedCapturedKeys = null) {
  const piece = board[r] && board[r][c];
  if (!piece) return [];

  const isTankegna = mode === 'tankegna';
  const forwardDr = getForwardDir(piece.side);
  const dirs = [];

  if (piece.isKing || isTankegna) {
    // Both Egregna King, Tankegna King, and Tankegna regular piece can capture in all 4 diagonal directions
    dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1]);
  } else {
    // Egregna regular piece: captures forward only
    dirs.push([forwardDr, -1], [forwardDr, 1]);
  }

  const captures = [];

  if (piece.isKing && isTankegna) {
    // Tankegna Flying King: slide any distance, jump over first enemy, land on any empty square behind it
    for (const [dr, dc] of dirs) {
      let nr = r + dr;
      let nc = c + dc;
      let enemyPos = null;
      while (inBounds(nr, nc)) {
        const cell = board[nr][nc];
        if (!enemyPos) {
          if (!cell) {
            nr += dr;
            nc += dc;
            continue;
          }
          if (cell.side === piece.side) break;
          const key = `${nr},${nc}`;
          if (excludedCapturedKeys && excludedCapturedKeys.has(key)) break;
          enemyPos = { r: nr, c: nc };
          nr += dr;
          nc += dc;
          continue;
        } else {
          // Past the enemy piece
          if (cell) break;
          captures.push({
            from: { r, c },
            to: { r: nr, c: nc },
            captured: enemyPos,
            isCapture: true
          });
          nr += dr;
          nc += dc;
        }
      }
    }
    return captures;
  }

  // Standard 1-step jump (Egregna regular, Egregna King, Tankegna regular)
  for (const [dr, dc] of dirs) {
    const midR = r + dr;
    const midC = c + dc;
    const landR = r + 2 * dr;
    const landC = c + 2 * dc;
    if (!inBounds(midR, midC) || !inBounds(landR, landC)) continue;

    const midCell = board[midR][midC];
    const landCell = board[landR][landC];
    if (!midCell || midCell.side === piece.side || landCell !== null) continue;

    const key = `${midR},${midC}`;
    if (excludedCapturedKeys && excludedCapturedKeys.has(key)) continue;

    // Egregna rule: regular piece CANNOT capture a King!
    if (!isTankegna && !piece.isKing && midCell.isKing) continue;

    captures.push({
      from: { r, c },
      to: { r: landR, c: landC },
      captured: { r: midR, c: midC },
      isCapture: true
    });
  }

  return captures;
}

/**
 * Returns legal simple (non-capture) moves for a single piece at (r, c).
 */
function getSimpleMovesForPiece(board, r, c, mode = 'egregna') {
  const piece = board[r] && board[r][c];
  if (!piece) return [];

  const isTankegna = mode === 'tankegna';
  const forwardDr = getForwardDir(piece.side);
  const dirs = piece.isKing
    ? [[-1, -1], [-1, 1], [1, -1], [1, 1]]
    : [[forwardDr, -1], [forwardDr, 1]];

  const moves = [];

  if (piece.isKing && isTankegna) {
    // Tankegna Flying King slides any distance on empty diagonals
    for (const [dr, dc] of dirs) {
      let nr = r + dr;
      let nc = c + dc;
      while (inBounds(nr, nc) && board[nr][nc] === null) {
        moves.push({
          from: { r, c },
          to: { r: nr, c: nc },
          captured: null,
          isCapture: false
        });
        nr += dr;
        nc += dc;
      }
    }
    return moves;
  }

  for (const [dr, dc] of dirs) {
    const nr = r + dr;
    const nc = c + dc;
    if (inBounds(nr, nc) && board[nr][nc] === null) {
      moves.push({
        from: { r, c },
        to: { r: nr, c: nc },
        captured: null,
        isCapture: false
      });
    }
  }
  return moves;
}

function getPiecesWithCaptures(board, side, mode = 'egregna') {
  const list = [];
  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      const cell = board[r][c];
      if (cell && cell.side === side) {
        const caps = getCapturesForPiece(board, r, c, mode);
        if (caps.length > 0) {
          list.push({ r, c, piece: cell, captures: caps });
        }
      }
    }
  }
  return list;
}

function getAllLegalMovesForSide(board, side, mode = 'egregna', mustContinueFrom = null) {
  if (mustContinueFrom) {
    return getCapturesForPiece(board, mustContinueFrom.r, mustContinueFrom.c, mode);
  }
  const moves = [];
  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      const cell = board[r][c];
      if (cell && cell.side === side) {
        moves.push(...getCapturesForPiece(board, r, c, mode));
        moves.push(...getSimpleMovesForPiece(board, r, c, mode));
      }
    }
  }
  return moves;
}

function countPieces(board) {
  let W = 0;
  let B = 0;
  let WKings = 0;
  let BKings = 0;
  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      const cell = board[r][c];
      if (!cell) continue;
      if (cell.side === 'W') {
        W++;
        if (cell.isKing) WKings++;
      } else {
        B++;
        if (cell.isKing) BKings++;
      }
    }
  }
  return { W, B, WKings, BKings };
}

/**
 * Applies a player's move (fromR, fromC) -> (toR, toC) on a cloned board.
 * Enforces Ethiopian Huff ("መብላት ግዴታ ነው ካልሆነ ጠጠር ይነሳል") if a capture was available
 * and a non-capture move was played.
 */
function applyDamaMove(board, side, fromR, fromC, toR, toC, mode = 'egregna', mustContinueFrom = null) {
  if (!inBounds(fromR, fromC) || !inBounds(toR, toC)) {
    return { valid: false, message: 'ልክ ያልሆነ ቦታ ነው!' };
  }
  const piece = board[fromR][fromC];
  if (!piece || piece.side !== side) {
    return { valid: false, message: 'ይህ ጠጠር የአንተ አይደለም!' };
  }

  if (mustContinueFrom && (mustContinueFrom.r !== fromR || mustContinueFrom.c !== fromC)) {
    return { valid: false, message: '⚠️ በጀመርከው ጠጠር መብላቱን ቀጥል!' };
  }

  const captures = getCapturesForPiece(board, fromR, fromC, mode);
  const simpleMoves = mustContinueFrom ? [] : getSimpleMovesForPiece(board, fromR, fromC, mode);

  const chosenMove =
    captures.find(m => m.to.r === toR && m.to.c === toC) ||
    simpleMoves.find(m => m.to.r === toR && m.to.c === toC);

  if (!chosenMove) {
    return {
      valid: false,
      message: '⚠️ ይህ እንቅስቃሴ አይፈቀድም!'
    };
  }

  const nextBoard = cloneBoard(board);
  let missedCapturePieces = [];
  let promoted = false;

  // Record any missed capture positions on nextBoard so opponent can manually call Efeta (Huff)
  if (!chosenMove.isCapture && !mustContinueFrom) {
    const capturingPieces = getPiecesWithCaptures(board, side, mode);
    if (capturingPieces.length > 0) {
      missedCapturePieces = capturingPieces.map(cp =>
        (cp.r === fromR && cp.c === fromC)
          ? { r: toR, c: toC }
          : { r: cp.r, c: cp.c }
      );
    }
  }

  // Move piece
  const movingPiece = { ...nextBoard[fromR][fromC] };
  nextBoard[fromR][fromC] = null;
  nextBoard[toR][toC] = movingPiece;

  let capturedPiece = null;
  if (chosenMove.isCapture && chosenMove.captured) {
    capturedPiece = { ...nextBoard[chosenMove.captured.r][chosenMove.captured.c], r: chosenMove.captured.r, c: chosenMove.captured.c };
    nextBoard[chosenMove.captured.r][chosenMove.captured.c] = null;
  }

  // Check King Promotion if piece still on board
  let nextContinueFrom = null;
  if (nextBoard[toR][toC]) {
    if (!nextBoard[toR][toC].isKing && isPromotionRow(toR, side)) {
      nextBoard[toR][toC].isKing = true;
      promoted = true;
      // Promotion ends capture chain cleanly
      nextContinueFrom = null;
    } else if (chosenMove.isCapture) {
      const followUpCaptures = getCapturesForPiece(nextBoard, toR, toC, mode);
      if (followUpCaptures.length > 0) {
        nextContinueFrom = { r: toR, c: toC };
      }
    }
  }

  // Check Win Condition
  const counts = countPieces(nextBoard);
  const oppSide = side === 'W' ? 'B' : 'W';
  let winnerSide = null;
  let winReason = null;

  if (counts[oppSide] === 0) {
    winnerSide = side;
    winReason = 'ALL_CAPTURED';
  } else if (counts[side] === 0) {
    winnerSide = oppSide;
    winReason = 'ALL_CAPTURED';
  } else if (!nextContinueFrom) {
    const oppMoves = getAllLegalMovesForSide(nextBoard, oppSide, mode, null);
    if (oppMoves.length === 0) {
      winnerSide = side;
      winReason = 'NO_MOVES';
    }
  }

  return {
    valid: true,
    board: nextBoard,
    isCapture: chosenMove.isCapture,
    capturedPiece,
    huffedPiece: null,
    missedCapturePieces,
    promoted,
    mustContinueFrom: nextContinueFrom,
    turnFinished: !nextContinueFrom,
    counts,
    winnerSide,
    winReason
  };
}

module.exports = {
  BOARD_SIZE,
  createInitialDamaBoard,
  cloneBoard,
  inBounds,
  getCapturesForPiece,
  getSimpleMovesForPiece,
  getPiecesWithCaptures,
  getAllLegalMovesForSide,
  countPieces,
  applyDamaMove
};
