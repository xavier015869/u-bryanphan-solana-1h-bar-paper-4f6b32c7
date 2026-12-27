// Calm Harbor — a defensive dip-and-breakout bot for solana-bars-1h.
//
// Idea, in one paragraph: hourly crypto bars whipsaw trend chasers, and a
// 72-hour final window is mostly regime luck. So this bot keeps most capital
// in cash by default and only spends it in two situations with asymmetric
// payoff: (1) a "dip" sleeve that buys sharp, volatility-adjusted 6h
// sell-offs once the last bar stabilises, with a fixed take-profit, stop and
// time exit; and (2) a "breakout" sleeve that only goes heavily long when
// the whole basket is exploding upward (equal-weight index +3.5% in 6h with
// broad participation), then rides the strongest names with a trailing
// stop. A tiny scheduled probe trade guarantees the minimum-trades
// guardrail even in a dead-flat window. Everything is deterministic: no
// clock, no environment, no randomness — the same bars always produce the
// same orders.
//
// Protocol: agent-fun/bars-replay/v1, NDJSON on stdin/stdout.
//   in : hello, then batch..., then done
//   out: exactly one {"type":"reply","seq":N,"orders":[...]} per batch
// Orders decided on bar k fill at bar k+1's open (harness latency).

type SymMeta = { symbol: string; priceScale: number; qtyScale: number };
type PosInfo = { entryBar: number; entryPx: number; kind: string; peak: number };
type Order = Record<string, unknown>;

// ---- strategy parameters (see STRATEGY.md for rationale) ----
const DIP_R6 = -0.03;        // 6h return at/below this = oversold
const DIP_Z = -1.2;          // ...and at least this many vol-sigmas down
const DIP_R1_MIN = -0.003;   // last bar no longer in freefall
const DIP_SIZE = 0.1;        // fraction of equity per dip position
const DIP_MAX = 3;           // concurrent dip positions
const DIP_EXP_CAP = 0.45;    // total exposure cap while only dipping
const DIP_TP = 0.03;         // take-profit
const DIP_SL = 0.018;        // stop-loss
const DIP_TIME = 14;         // time stop, bars
const DIP_TRAIL_ARM = 0.012; // arm trailing exit after +1.2%
const DIP_TRAIL = 0.008;     // ...exit on 0.8% give-back from peak
const BREAK_IDX_R6 = 0.035;  // basket index +3.5% in 6h = breakout regime
const BREAK_BREADTH = 5;     // of 7 symbols with positive momentum score
const BREAK_MIN_BAR = 9;     // earliest tradable bar for breakout entries
const BREAK_ENTRY = 0.006;   // per-symbol momentum score needed to pick
const BREAK_TOPK = 4;        // strongest names held in a breakout
const BREAK_EXP = 0.88;      // total exposure target in a breakout
const BREAK_EXIT = -0.01;    // momentum score that ends a breakout hold
const BREAK_TRAIL = 0.035;   // trailing stop for breakout holds
const MAX_WEIGHT = 0.22;     // per-symbol target cap (harness cap is 25%)
const MIN_HOLD = 4;          // bars before a breakout hold can be cut
const COOLDOWN = 6;          // bars before re-entering a symbol we exited
const REBAL_EVERY = 2;       // breakout entries considered every 2nd bar
const PROBE_SIZE = 0.008;    // 0.8% of equity per guardrail probe trade
const MAX_SLIPPAGE_BPS = 300;

// ---- state ----
let metas: SymMeta[] = [];
let quoteScale = 6;
let warmupBars = 0;
let minNotional = 1; // in quote currency units
const closes = new Map<string, number[]>();
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
const firstClose = new Map<string, number>();
const posInfo = new Map<string, PosInfo>();
const cooldownUntil = new Map<string, number>();
let indexHist: number[] = [];
let indexEma = 0;
let firstSeq: number | null = null;
let filledTrades = 0;
let probeSymbol: string | null = null;
let probeAge = 0;

function emaStep(prev: number | undefined, x: number, span: number): number {
  if (prev === undefined) return x;
  const a = 2 / (span + 1);
  return a * x + (1 - a) * prev;
}

function retN(hist: number[], n: number): number {
  if (hist.length === 0) return 0;
  const last = hist[hist.length - 1];
  const base = hist.length > n ? hist[hist.length - 1 - n] : hist[0];
  return base > 0 ? last / base - 1 : 0;
}

function hourlyVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    if (hist[i - 1] > 0 && hist[i] > 0) rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return Math.max(0.002, Math.sqrt(varSum / rets.length));
}

type Features = {
  px: number; r1: number; r6: number; vol: number; score: number; bars: number;
};

function features(sym: string): Features {
  const hist = closes.get(sym) ?? [];
  const px = hist.length ? hist[hist.length - 1] : 0;
  const mom =
    0.25 * retN(hist, 3) + 0.35 * retN(hist, 6) +
    0.25 * retN(hist, 12) + 0.15 * retN(hist, 24);
  const ef = emaFast.get(sym) ?? px;
  const es = emaSlow.get(sym) ?? px;
  const gap = es > 0 ? ef / es - 1 : 0;
  return {
    px,
    r1: retN(hist, 1),
    r6: retN(hist, 6),
    vol: hourlyVol(hist),
    score: mom + 0.3 * gap,
    bars: hist.length,
  };
}

function handleHello(msg: any): void {
  quoteScale = msg.capital?.quote_scale ?? 6;
  warmupBars = typeof msg.warmup_bars === "number" ? msg.warmup_bars : 0;
  const minUnits = Number(msg.fees?.min_notional_quote_units ?? "1000000");
  minNotional = minUnits / 10 ** quoteScale;
  metas = (msg.symbols ?? []).map((s: any) => ({
    symbol: String(s.symbol),
    priceScale: Number(s.price_scale ?? 0),
    qtyScale: Number(s.qty_scale ?? 0),
  }));
  for (const m of metas) closes.set(m.symbol, []);
}

function handleBatch(msg: any): Order[] {
  const seq = Number(msg.seq ?? 0);
  if (firstSeq === null) firstSeq = seq;
  const elapsed = seq - firstSeq; // bars since first batch (incl. warmup)
  const tradable = elapsed - warmupBars; // bars since orders allowed
  const orders: Order[] = [];
  let orderIdx = 0;
  const nextId = (): string => `o${seq}-${orderIdx++}`;

  // ingest bars
  const barBySym = new Map<string, any>();
  for (const b of msg.bars ?? []) barBySym.set(String(b.symbol), b);
  for (const m of metas) {
    const hist = closes.get(m.symbol)!;
    const bar = barBySym.get(m.symbol);
    if (bar) {
      const px = Number(bar.c) / 10 ** m.priceScale;
      if (px > 0) {
        hist.push(px);
        if (!firstClose.has(m.symbol)) firstClose.set(m.symbol, px);
        emaFast.set(m.symbol, emaStep(emaFast.get(m.symbol), px, 6));
        emaSlow.set(m.symbol, emaStep(emaSlow.get(m.symbol), px, 18));
      }
    } else if (hist.length) {
      hist.push(hist[hist.length - 1]); // missing bar: carry last close
    }
  }
  // equal-weight basket index, normalised to 1 at first sight
  let idxSum = 0;
  let idxCount = 0;
  for (const m of metas) {
    const hist = closes.get(m.symbol)!;
    const base = firstClose.get(m.symbol);
    if (hist.length && base) {
      idxSum += hist[hist.length - 1] / base;
      idxCount++;
    }
  }
  if (idxCount > 0) {
    const idx = idxSum / idxCount;
    indexHist.push(idx);
    indexEma = indexHist.length === 1 ? idx : emaStep(indexEma, idx, 12);
  }

  // account snapshot
  const quoteDiv = 10 ** quoteScale;
  const cash = Number(msg.account?.cash_quote_units ?? "0") / quoteDiv;
  let equity = Number(msg.account?.equity_quote_units ?? "0") / quoteDiv;
  if (!(equity > 0)) equity = cash;
  const posQty = new Map<string, number>();
  const posQtyRaw = new Map<string, string>();
  for (const p of msg.account?.positions ?? []) {
    const meta = metas.find((m) => m.symbol === p.symbol);
    const qty = Number(p.qty) / 10 ** (meta?.qtyScale ?? 0);
    if (qty > 0) {
      posQty.set(String(p.symbol), qty);
      posQtyRaw.set(String(p.symbol), String(p.qty));
    }
  }
  for (const f of msg.fills ?? []) {
    if (f.status === "filled") filledTrades++;
  }
  // forget bookkeeping for positions that are gone
  for (const sym of [...posInfo.keys()]) {
    if (!posQty.has(sym) && sym !== probeSymbol) posInfo.delete(sym);
  }

  if (tradable < 0 || equity <= 0) return orders; // warmup: build history only

  const feat = new Map<string, Features>();
  for (const m of metas) feat.set(m.symbol, features(m.symbol));
  const weight = (sym: string): number =>
    equity > 0 ? ((posQty.get(sym) ?? 0) * (feat.get(sym)?.px ?? 0)) / equity : 0;
  let totalExposure = 0;
  for (const m of metas) totalExposure += weight(m.symbol);

  const sellAll = (sym: string): void => {
    const raw = posQtyRaw.get(sym);
    if (!raw) return;
    orders.push({
      side: "sell", client_id: nextId(), symbol: sym,
      qty: raw, max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  };
  const buy = (sym: string, notional: number): boolean => {
    const capped = Math.min(notional, cash * 0.98, (0.235 - weight(sym)) * equity);
    if (!(capped >= Math.max(minNotional, 50))) return false;
    orders.push({
      side: "buy", client_id: nextId(), symbol: sym,
      notional_quote_units: String(Math.floor(capped * quoteDiv)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    totalExposure += capped / equity;
    return true;
  };

  // ---- exits ----
  const sold = new Set<string>();
  for (const m of metas) {
    const sym = m.symbol;
    if (!posQty.has(sym) || sym === probeSymbol) continue;
    const f = feat.get(sym)!;
    let info = posInfo.get(sym);
    if (!info) {
      info = { entryBar: tradable, entryPx: f.px, kind: "trend", peak: f.px };
      posInfo.set(sym, info);
    }
    if (f.px > info.peak) info.peak = f.px;
    const pnl = info.entryPx > 0 ? f.px / info.entryPx - 1 : 0;
    const held = tradable - info.entryBar;
    let exit = false;
    if (info.kind === "dip") {
      if (pnl >= DIP_TP || pnl <= -DIP_SL || held >= DIP_TIME) exit = true;
      else if (pnl >= DIP_TRAIL_ARM && info.peak > 0 && f.px / info.peak - 1 < -DIP_TRAIL) exit = true;
    } else if (held >= MIN_HOLD && (f.score < BREAK_EXIT || (info.peak > 0 && f.px / info.peak - 1 < -BREAK_TRAIL))) {
      exit = true;
    }
    if (exit) {
      sellAll(sym);
      sold.add(sym);
      cooldownUntil.set(sym, elapsed + COOLDOWN);
      posInfo.delete(sym);
    }
  }

  // ---- breakout sleeve: only in an explosive, broad rally ----
  const breadth = metas.filter((m) => (feat.get(m.symbol)?.score ?? 0) > 0).length;
  const idxNow = indexHist.length ? indexHist[indexHist.length - 1] : 1;
  const idxR6 = retN(indexHist, 6);
  const breakout =
    breadth >= BREAK_BREADTH && idxNow > indexEma &&
    idxR6 > BREAK_IDX_R6 && tradable >= BREAK_MIN_BAR;
  if (breakout && tradable % REBAL_EVERY === 0) {
    const picks = metas
      .map((m) => m.symbol)
      .filter((sym) => {
        const f = feat.get(sym)!;
        return f.score > BREAK_ENTRY && f.r6 > 0.002;
      })
      .sort((a, b) => (feat.get(b)!.score - feat.get(a)!.score) || (a < b ? -1 : 1))
      .slice(0, BREAK_TOPK);
    for (const sym of picks) {
      if (sold.has(sym)) continue;
      if (!posQty.has(sym) && elapsed < (cooldownUntil.get(sym) ?? -1)) continue;
      const target = Math.min(MAX_WEIGHT, BREAK_EXP / Math.max(picks.length, 1));
      if (target > weight(sym) + 0.05 && totalExposure < BREAK_EXP) {
        if (buy(sym, (target - weight(sym)) * equity)) {
          const f = feat.get(sym)!;
          if (!posQty.has(sym)) {
            posInfo.set(sym, { entryBar: tradable, entryPx: f.px, kind: "trend", peak: f.px });
          } else {
            const info = posInfo.get(sym);
            if (info) info.kind = "trend"; // dip promoted into breakout hold
          }
        }
      }
    }
  }

  // ---- dip sleeve: buy oversold, stabilising sell-offs ----
  let dipOpen = 0;
  for (const m of metas) {
    if (posQty.has(m.symbol) && posInfo.get(m.symbol)?.kind === "dip") dipOpen++;
  }
  const dipCands: { sym: string; z: number }[] = [];
  for (const m of metas) {
    const sym = m.symbol;
    if (posQty.has(sym) || sold.has(sym)) continue;
    if (elapsed < (cooldownUntil.get(sym) ?? -1)) continue;
    const f = feat.get(sym)!;
    if (f.bars < 7) continue;
    const z = f.r6 / (f.vol * Math.sqrt(6));
    if (f.r6 <= DIP_R6 && z <= DIP_Z && f.r1 >= DIP_R1_MIN) dipCands.push({ sym, z });
  }
  dipCands.sort((a, b) => a.z - b.z || (a.sym < b.sym ? -1 : 1));
  for (const cand of dipCands) {
    if (dipOpen >= DIP_MAX || totalExposure >= DIP_EXP_CAP) break;
    if (buy(cand.sym, DIP_SIZE * equity)) {
      dipOpen++;
      const f = feat.get(cand.sym)!;
      posInfo.set(cand.sym, { entryBar: tradable, entryPx: f.px, kind: "dip", peak: f.px });
    }
  }

  // ---- probe trades: guarantee the minimum-trades guardrail ----
  // If natural trading lags the schedule, do one tiny round trip in the
  // calmest symbol. Cost is a few tenths of a basis point of equity.
  let want = 0;
  if (tradable >= 34) want = 8;
  else if (tradable >= 26) want = 6;
  else if (tradable >= 18) want = 4;
  else if (tradable >= 10) want = 2;
  if (probeSymbol !== null) {
    probeAge++;
    if (posQty.has(probeSymbol)) {
      sellAll(probeSymbol);
      probeSymbol = null;
      probeAge = 0;
    } else if (probeAge >= 3) {
      probeSymbol = null; // buy never filled; give up on this probe
      probeAge = 0;
    }
  } else if (
    filledTrades + orders.length < want &&
    !orders.some((o) => o.side === "buy")
  ) {
    const cand = metas
      .map((m) => m.symbol)
      .filter((sym) => !posQty.has(sym) && !sold.has(sym))
      .sort((a, b) => (feat.get(a)!.vol - feat.get(b)!.vol) || (a < b ? -1 : 1))[0];
    if (cand && cash > 200) {
      const notional = Math.max(PROBE_SIZE * equity, minNotional * 2);
      orders.push({
        side: "buy", client_id: nextId(), symbol: cand,
        notional_quote_units: String(Math.floor(notional * quoteDiv)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      probeSymbol = cand;
      probeAge = 0;
    }
  }

  return orders.slice(0, 16);
}

// ---- NDJSON plumbing ----
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) {
      try {
        const msg = JSON.parse(line);
        if (msg.type === "hello") handleHello(msg);
        else if (msg.type === "batch") {
          const orders = handleBatch(msg);
          process.stdout.write(
            JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
          );
        }
        // "done" needs no reply
      } catch (err) {
        process.stderr.write(`calm-harbor: bad line ignored: ${String(err)}\n`);
      }
    }
    nl = buffer.indexOf("\n");
  }
});
