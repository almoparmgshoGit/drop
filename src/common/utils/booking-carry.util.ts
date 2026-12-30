/**
 * What an edit does with the money already paid (user decision, «المحفظة لا تُستخدم وسيطًا»): it moves straight to the booking that
 * replaces the old one, keeping its method, collector and time, and nothing passes through the wallet. What does not fit in a
 * cheaper booking is held for the customer; only money that was paid FROM the wallet goes back to it by itself.
 * Pure and in halalas, so every case is unit tested; the services write what it plans.
 */

export type CarrySource = {
  bookingId: string;
  /** Its collections, in the order they were taken. */
  rows: { id: string; method: string; amount: number }[];
  /** Paid in the app or on the website: received without a collection row. */
  online: number;
  wallet: number;
  /** Of wallet, the transport-only credit still on it. */
  walletTransport: number;
  /** Cash and other refunds already handed back on it. */
  cashOut: number;
  externalOut: number;
  /** Everything no longer the booking's to move: compensations, and what cancelled tickets gave back or kept (cashOut and externalOut included). */
  spent: number;
};

export type CarryMove = {
  from: string;
  /** The index of the new leg it pays. */
  to: number;
  kind: 'ROW' | 'ONLINE' | 'WALLET' | 'WALLET_TRANSPORT';
  /** The collection moved, on ROW. */
  rowId?: string;
  amount: number;
};

export type CarryPlan = {
  moves: CarryMove[];
  /** What pays each new leg, in all. */
  paidByLeg: number[];
  /** Per old booking: what leaves it for the new one, what returns to the wallet it came from, and what is held for the customer. */
  sources: { bookingId: string; movedReceived: number; movedWallet: number; movedTransport: number; walletBack: number; transportBack: number; held: number }[];
  held: number;
};

const METHOD_ORDER = ['ONLINE', 'NETWORK', 'TRANSFER', 'CASH'];
const rank = (method: string) => (METHOD_ORDER.includes(method) ? METHOD_ORDER.indexOf(method) : METHOD_ORDER.length);

type Piece = { from: string; kind: CarryMove['kind']; rowId?: string; method: string; amount: number };

/** What is still on a booking, piece by piece: the refunds already made come off the money they were made from, cash first. */
export function piecesLeft(source: CarrySource): Piece[] {
  const rows: Piece[] = source.rows.filter((row) => row.amount > 0).map((row) => ({ from: source.bookingId, kind: 'ROW', rowId: row.id, method: row.method, amount: row.amount }));
  if (source.online > 0) rows.unshift({ from: source.bookingId, kind: 'ONLINE', method: 'ONLINE', amount: source.online });
  const transport = Math.min(source.wallet, Math.max(0, source.walletTransport));
  const wallet: Piece = { from: source.bookingId, kind: 'WALLET', method: 'WALLET', amount: source.wallet - transport };
  const walletTransport: Piece = { from: source.bookingId, kind: 'WALLET_TRANSPORT', method: 'WALLET', amount: transport };
  let left = source.spent;
  const take = (pieces: Piece[], most: number) => {
    let want = Math.min(most, left);
    // The latest money goes back first, so the earliest payment is the one that stays.
    for (const piece of [...pieces].reverse()) {
      const part = Math.min(piece.amount, want);
      piece.amount -= part;
      want -= part;
      left -= part;
    }
  };
  const cash = rows.filter((row) => row.method === 'CASH');
  const other = rows.filter((row) => row.method !== 'CASH');
  take(cash, source.cashOut);
  take(other, source.externalOut);
  take(cash, left);
  take(other, left);
  take([walletTransport, wallet], left);
  return [walletTransport, wallet, ...rows].filter((piece) => piece.amount > 0);
}

/**
 * Pays the new legs from the old bookings' money: wallet money first (transport-only credit on the tickets only), then online,
 * network and transfer payments, and cash last, filling the outbound before the return. So a cheaper booking leaves over money
 * really received, cash before the rest, which is the easiest to hand back.
 */
export function planCarry(sources: CarrySource[], legs: { total: number; transport: number }[]): CarryPlan {
  const pieces = sources.flatMap(piecesLeft);
  const kindRank = (piece: Piece) => (piece.kind === 'WALLET_TRANSPORT' ? 0 : piece.kind === 'WALLET' ? 1 : 2 + rank(piece.method));
  const ordered = pieces.map((piece, index) => ({ piece, index })).sort((a, b) => kindRank(a.piece) - kindRank(b.piece) || a.index - b.index).map((row) => row.piece);
  const room = legs.map((leg) => leg.total);
  const transportRoom = legs.map((leg) => Math.max(0, Math.min(leg.total, leg.transport)));
  const moves: CarryMove[] = [];
  for (const piece of ordered) {
    for (let to = 0; to < legs.length && piece.amount > 0; to++) {
      const amount = Math.min(piece.amount, piece.kind === 'WALLET_TRANSPORT' ? Math.min(room[to], transportRoom[to]) : room[to]);
      if (amount <= 0) continue;
      moves.push({ from: piece.from, to, kind: piece.kind, ...(piece.rowId && { rowId: piece.rowId }), amount });
      piece.amount -= amount;
      room[to] -= amount;
      if (piece.kind === 'WALLET_TRANSPORT') transportRoom[to] -= amount;
    }
  }
  const perSource = sources.map(({ bookingId }) => {
    const moved = (kinds: CarryMove['kind'][]) => moves.filter((move) => move.from === bookingId && kinds.includes(move.kind)).reduce((sum, move) => sum + move.amount, 0);
    const over = (kinds: Piece['kind'][]) => pieces.filter((piece) => piece.from === bookingId && kinds.includes(piece.kind)).reduce((sum, piece) => sum + piece.amount, 0);
    return {
      bookingId,
      movedReceived: moved(['ROW', 'ONLINE']),
      movedWallet: moved(['WALLET', 'WALLET_TRANSPORT']),
      movedTransport: moved(['WALLET_TRANSPORT']),
      walletBack: over(['WALLET', 'WALLET_TRANSPORT']),
      transportBack: over(['WALLET_TRANSPORT']),
      held: over(['ROW', 'ONLINE']),
    };
  });
  return {
    moves,
    paidByLeg: legs.map((_, to) => moves.filter((move) => move.to === to).reduce((sum, move) => sum + move.amount, 0)),
    sources: perSource,
    held: perSource.reduce((sum, row) => sum + row.held, 0),
  };
}

/** How a cancelled booking's refund divides: money received is held for the customer, and only what was paid from the wallet returns to it. */
export function splitHeldRefund(refund: number, received: number) {
  const held = Math.min(refund, Math.max(0, received));
  return { held, wallet: refund - held };
}

/**
 * The most of a held amount each way of paying it back may take. Cash only gives back cash still in the drawers for the booking;
 * the original method what was paid otherwise, plus any cash that can no longer be found there.
 */
export function holdLimits(input: { remaining: number; netCash: number; nonCash: number; externalOut: number }) {
  const cash = Math.max(0, Math.min(input.remaining, input.netCash));
  const original = Math.min(input.remaining, Math.max(input.nonCash - input.externalOut, input.remaining - cash, 0));
  return { cash, original, wallet: input.remaining };
}

/** 1 the branch's manager, 2 the city's, 3 the general management. */
export type ApprovalLevel = 1 | 2 | 3;
export const levelOfScope = (kind: 'BRANCH' | 'CITY' | 'ALL'): ApprovalLevel => (kind === 'ALL' ? 3 : kind === 'CITY' ? 2 : 1);

/** Who must approve a deposit request: the branch's manager, or the level above when the one asking could approve it themselves. */
export function requiredApprovalLevel(requester: { mayApprove: boolean; managesBranch: boolean; level: ApprovalLevel }): ApprovalLevel {
  if (!requester.mayApprove && !requester.managesBranch) return 1;
  const own = requester.mayApprove ? requester.level : 1;
  return Math.min(3, own + 1) as ApprovalLevel;
}

/** Why someone may not decide a request, or null when they may. Nobody ever decides their own. */
export function approvalRefusal(input: { requestedById: string; requiredLevel: number; approverId: string; mayApprove: boolean; level: ApprovalLevel }): string | null {
  if (!input.mayApprove) return 'ليست لديك صلاحية اعتماد طلبات الإيداع في المحفظة';
  if (input.requestedById === input.approverId) return 'لا يعتمد أحد طلبه بنفسه، يعتمده مديرك';
  if (input.level < input.requiredLevel) return input.requiredLevel >= 3 ? 'هذا الطلب تعتمده الإدارة العامة' : 'هذا الطلب قدّمه مدير فرع، فيعتمده المستوى الأعلى';
  return null;
}
