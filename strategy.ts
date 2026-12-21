/**
 * strategy.ts - Make.fun bot strategy
 * 
 * Focuses on early-flow first-light runner + guardrail probes.
 * Enters launches that show strong broad early buying, scales in via pyramiding,
 * and exits via trailing stops and stop losses while maintaining tiny probe positions
 * to hit the 20-coin minimum bar within the 6-hour final window.
 */

import {
  runBot,
  type BotState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  maxAge: number;
  minBuyers: number;
  maxBuyers: number;
  minDevBuy: number;
  maxDevBuy: number;
  minRealSol: number;
  maxRealSol: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  stakeLamports: number;
  minBuyLamports: number;
  maxAdds: number;
  addStepBps: number;
  addDelay: number;
  addLamports: number;
  addMinFlowLamports: number;
  trailArmBps: number;
  trailBps: number;
  slBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
  exitFlowLamports: number;
  probeTarget: number;
  probeMinReserveSol: number;
  probeMaxReserveSol: number;
  probeNetFloorSol: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 2,
  minBuyers: 6,
  maxBuyers: 100,
  minDevBuy: 0,
  maxDevBuy: 500000000,
  minRealSol: 3000000000,
  maxRealSol: 30000000000,
  minRunupBps: 15000,
  maxRunupBps: 1000000,
  flowWindow: 10,
  minFlowLamports: 0,
  minRecentBuyers: 3,
  maxSellRatioBps: 10000,
  maxBigSellBps: 10000,
  skipDevSold: true,
  buySlippageBps: 10000,
  stakeLamports: 50000000,
  minBuyLamports: 5000000,
  maxAdds: 5,
  addStepBps: 3000,
  addDelay: 5,
  addLamports: 500000000,
  addMinFlowLamports: 0,
  trailArmBps: 1500,
  trailBps: 2500,
  slBps: 2000,
  maxHold: 50000,
  exitOnDevSell: true,
  staleSlots: 1000000,
  exitFlowLamports: 1000000000000,
  probeTarget: 30,
  // Lowered from 20 to 12 SOL to increase probe candidate supply while keeping price impact tiny
  probeMinReserveSol: 12,
  probeMaxReserveSol: 84,
  probeNetFloorSol: -0.5,
};

export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (vt + tokens <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * 125n + 9999n) / 10000n;
  return gross > fee ? gross - fee : 0n;
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface MintBook {
  mint: string;
  createSlot: number;
  creator: string;
  createVq: bigint;
  createVt: bigint;
  devBuy: bigint;
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  ticks: Tick[];
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface HeldTracker {
  openedSlot: number;
  feesPaid: bigint;
  bestValue: bigint;
  devSoldAtOpen: boolean;
}

export function createStrategy(params: Partial<Params> = {}) {
  const p: Params = { ...DEFAULT_PARAMS, ...params };

  const books = new Map<string, MintBook>();
  const held = new Map<string, HeldTracker>();
  const openProbes = new Set<string>();
  const doneProbes = new Set<string>();

  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;

      // 1) Note block_time and ingest events
      for (const ev of batch.events) {
        if (ev.block_time !== null && ev.block_time !== undefined) {
          if (firstBlockTime === null || ev.block_time < firstBlockTime) {
            firstBlockTime = ev.block_time;
          }
          if (latestBlockTime === null || ev.block_time > latestBlockTime) {
            latestBlockTime = ev.block_time;
          }
        }

        if (ev.event === 'CreateEvent') {
          if (!books.has(ev.mint)) {
            books.set(ev.mint, {
              mint: ev.mint,
              createSlot: ev.slot,
              creator: ev.creator,
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false,
            });
          }
        } else if (ev.event === 'TradeEvent') {
          let book = books.get(ev.mint);
          if (!book) {
            book = {
              mint: ev.mint,
              createSlot: ev.slot,
              creator: '',
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false,
            };
            books.set(ev.mint, book);
          }

          book.lastTradeSlot = ev.slot;
          const solAmount = BigInt(ev.sol_amount);
          const realQuote = BigInt(ev.real_quote_reserves);

          if (ev.is_buy) {
            if (ev.slot === book.createSlot && ev.user === book.creator) {
              book.devBuy += solAmount;
            }
            if (ev.user !== book.creator) {
              book.buyers.add(ev.user);
              book.bought += solAmount;
            }
          } else {
            if (ev.user === book.creator) {
              book.devSold = true;
            } else {
              book.soldByOthers += solAmount;
              if (realQuote > 0n) {
                const sellBps = Number((solAmount * 10000n) / realQuote);
                if (sellBps > book.bigSellBps) {
                  book.bigSellBps = sellBps;
                }
              }
            }
          }

          book.ticks.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol: solAmount,
            user: ev.user,
          });
          if (book.ticks.length > 200) {
            book.ticks.shift();
          }
        } else if (ev.event === 'CompleteEvent') {
          const book = books.get(ev.mint);
          if (book) {
            book.complete = true;
            book.done = true;
          }
        }
      }

      // 2) Fills processing
      for (const fill of batch.fills) {
        if (fill.client_id && fill.client_id.startsWith('_')) {
          held.delete(fill.mint);
          if (openProbes.has(fill.mint)) {
            openProbes.delete(fill.mint);
            doneProbes.add(fill.mint);
          }
        }

        if (fill.status === 'filled') {
          if (fill.side === 'buy') {
            if (!held.has(fill.mint)) {
              const book = books.get(fill.mint);
              held.set(fill.mint, {
                openedSlot: slot,
                feesPaid: state.txFeeLamports(),
                bestValue: 0n,
                devSoldAtOpen: book ? book.devSold : false,
              });
            }
          } else if (fill.side === 'sell') {
            const h = held.get(fill.mint);
            if (h) {
              h.feesPaid += state.txFeeLamports();
            }
          }
        }
      }

      // Clean up trackers whose position is gone with no pending buy/sell
      for (const [mint] of held) {
        const pos = state.positions.get(mint);
        const hasPos = pos && pos.token_amount > 0n;
        let hasPending = false;
        for (const [, pObj] of state.pending) {
          if (pObj.order.mint === mint) {
            hasPending = true;
            break;
          }
        }
        if (!hasPos && !hasPending) {
          held.delete(mint);
          if (openProbes.has(mint)) {
            openProbes.delete(mint);
            doneProbes.add(mint);
          }
        }
      }

      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();

      // 3) EXITS
      for (const [mint, pos] of state.positions) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (!pos || pos.token_amount <= 0n) continue;

        let vq = 0n;
        let vt = 0n;
        let markFound = false;
        for (const m of batch.marks) {
          if (m.mint === mint) {
            vq = BigInt(m.virtual_quote_reserves);
            vt = BigInt(m.virtual_token_reserves);
            markFound = true;
            break;
          }
        }
        if (!markFound) {
          const curve = state.curves.get(mint);
          if (curve) {
            vq = curve.virtual_quote_reserves;
            vt = curve.virtual_token_reserves;
          } else {
            continue;
          }
        }

        const rawVal = sellValue(pos.token_amount, vq, vt);
        const val = rawVal > txFee ? rawVal - txFee : 0n;
        const h = held.get(mint);
        const basis = h ? pos.cost_lamports + h.feesPaid : pos.cost_lamports;

        if (h) {
          if (val > h.bestValue) {
            h.bestValue = val;
          }
        }

        const book = books.get(mint);
        const isOpenProbe = openProbes.has(mint);

        let shouldExit = false;
        if (isOpenProbe) {
          shouldExit = true;
        } else if (h) {
          const slThresh = (basis * BigInt(10000 - p.slBps)) / 10000n;
          const trailArmThresh = (basis * BigInt(10000 + p.trailArmBps)) / 10000n;
          const trailThresh = (h.bestValue * BigInt(10000 - p.trailBps)) / 10000n;

          if (val <= slThresh) {
            shouldExit = true;
          } else if (h.bestValue >= trailArmThresh && val <= trailThresh) {
            shouldExit = true;
          } else if (slot - h.openedSlot >= p.maxHold) {
            shouldExit = true;
          } else if (p.exitOnDevSell && book && book.devSold && !h.devSoldAtOpen) {
            shouldExit = true;
          } else if (book && slot - book.lastTradeSlot >= p.staleSlots) {
            shouldExit = true;
          } else if (book) {
            let recentFlow = 0n;
            const flowWindowStart = slot - p.flowWindow;
            for (const t of book.ticks) {
              if (t.slot >= flowWindowStart) {
                if (t.isBuy) recentFlow += t.sol;
                else recentFlow -= t.sol;
              }
            }
            if (recentFlow < -BigInt(p.exitFlowLamports)) {
              shouldExit = true;
            }
          }
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
          if (book) book.done = true;
          if (isOpenProbe) {
            openProbes.delete(mint);
            doneProbes.add(mint);
          }
        }
      }

      // 4) MAIN ENTRIES + ADDS
      for (const [mint, book] of books) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (book.done || book.complete) continue;

        let vq = book.lastBuyVq;
        let vt = book.lastBuyVt;
        const curve = state.curves.get(mint);
        if (curve) {
          vq = curve.virtual_quote_reserves;
          vt = curve.virtual_token_reserves;
        }

        const age = slot - book.createSlot;
        const heldPos = state.positions.get(mint);
        const isHeld = heldPos && heldPos.token_amount > 0n;

        let hasPending = false;
        for (const [, pObj] of state.pending) {
          if (pObj.order.mint === mint) {
            hasPending = true;
            break;
          }
        }

        let pendingBuyCount = 0;
        for (const [, pObj] of state.pending) {
          if (pObj.order.side === 'buy') pendingBuyCount++;
        }

        const totalOpenAndPending = state.committedPositionCount() + pendingBuyCount;

        // First Buy check
        if (book.buysSent === 0) {
          if (age <= p.maxAge &&
              totalOpenAndPending < state.hello.caps.max_open_positions &&
              state.freeCashLamports() >= BigInt(p.stakeLamports) + txFee) {

            let realSol = 0n;
            if (curve) {
              realSol = curve.real_quote_reserves;
            }

            let runupBps = 0;
            if (book.createVt > 0n && book.createVq > 0n && vt > 0n) {
              runupBps = Number((vq * book.createVt * 10000n) / (vt * book.createVq));
            }

            let recentFlow = 0n;
            let recentBuyersSet = new Set<string>();
            const flowStart = slot - p.flowWindow;
            for (const t of book.ticks) {
              if (t.slot >= flowStart) {
                if (t.isBuy) {
                  recentFlow += t.sol;
                  if (t.user !== book.creator) recentBuyersSet.add(t.user);
                } else {
                  recentFlow -= t.sol;
                }
              }
            }

            const passSellRatio = book.bought === 0n || (book.soldByOthers * 10000n) <= (book.bought * BigInt(p.maxSellRatioBps));
            const passDev = !p.skipDevSold || !book.devSold;

            if (realSol >= BigInt(p.minRealSol) &&
                realSol <= BigInt(p.maxRealSol) &&
                book.devBuy >= BigInt(p.minDevBuy) &&
                book.devBuy <= BigInt(p.maxDevBuy) &&
                book.buyers.size >= p.minBuyers &&
                book.buyers.size <= p.maxBuyers &&
                passSellRatio &&
                book.bigSellBps <= p.maxBigSellBps &&
                runupBps >= p.minRunupBps &&
                runupBps <= p.maxRunupBps &&
                recentFlow >= BigInt(p.minFlowLamports) &&
                recentBuyersSet.size >= p.minRecentBuyers &&
                passDev) {

              const maxBuyLimit = state.maxBuyLamports(mint);
              let buyAmt = BigInt(p.stakeLamports);
              if (buyAmt > maxBuyLimit) buyAmt = maxBuyLimit;

              if (buyAmt >= BigInt(p.minBuyLamports) &&
                  state.freeCashLamports() >= buyAmt + txFee) {
                orders.push({
                  side: 'buy',
                  mint,
                  quote_lamports: buyAmt,
                  max_slippage_bps: p.buySlippageBps,
                });
                book.buysSent++;
                book.lastBuyVq = vq;
                book.lastBuyVt = vt;
                book.lastBuySlot = slot;
              } else {
                book.done = true;
              }
            }
          }
        } else {
          // Add check
          if (book.buysSent >= 1 &&
              book.buysSent <= p.maxAdds &&
              isHeld &&
              !hasPending &&
              slot - book.lastBuySlot >= p.addDelay &&
              totalOpenAndPending < state.hello.caps.max_open_positions &&
              state.freeCashLamports() >= BigInt(p.addLamports) + txFee) {

            // Price now >= last buy price * (1 + addStepBps/10000)
            // vq/vt >= lastBuyVq/lastBuyVt * (10000 + addStepBps)/10000
            const leftCross = vq * book.lastBuyVt;
            const rightCross = book.lastBuyVq * vt * BigInt(10000 + p.addStepBps) / 10000n;

            let recentFlow = 0n;
            const flowStart = slot - p.flowWindow;
            for (const t of book.ticks) {
              if (t.slot >= flowStart) {
                if (t.isBuy) recentFlow += t.sol;
                else recentFlow -= t.sol;
              }
            }

            if (leftCross >= rightCross && recentFlow >= BigInt(p.addMinFlowLamports)) {
              const maxBuyLimit = state.maxBuyLamports(mint);
              let addAmt = BigInt(p.addLamports);
              if (addAmt > maxBuyLimit) addAmt = maxBuyLimit;

              if (addAmt >= BigInt(p.minBuyLamports) &&
                  state.freeCashLamports() >= addAmt + txFee) {
                orders.push({
                  side: 'buy',
                  mint,
                  quote_lamports: addAmt,
                  max_slippage_bps: p.buySlippageBps,
                });
                book.buysSent++;
                book.lastBuyVq = vq;
                book.lastBuyVt = vt;
                book.lastBuySlot = slot;
              }
            }
          }
        }
      }

      // 5) PROBES
      if (orders.length < state.hello.caps.max_orders_per_batch) {
        let elapsedSec = 0;
        if (firstBlockTime !== null && latestBlockTime !== null) {
          elapsedSec = latestBlockTime - firstBlockTime;
          if (elapsedSec < 0) elapsedSec = 0;
        }

        const due = Math.min(p.probeTarget, Math.floor(elapsedSec / 600) + 2);
        const totalProbesDoneOrOpen = openProbes.size + doneProbes.size;

        let pendingBuyCount = 0;
        for (const [, pObj] of state.pending) {
          if (pObj.order.side === 'buy') pendingBuyCount++;
        }

        if (totalProbesDoneOrOpen < due &&
            openProbes.size < 2 &&
            state.committedPositionCount() + pendingBuyCount <= 4) {

          // Find first mint traded in this batch that has buysSent 0, not open/done probe, not held, not complete/done
          for (const ev of batch.events) {
            if (orders.length >= state.hello.caps.max_orders_per_batch) break;
            if (ev.event !== 'TradeEvent' && ev.event !== 'CreateEvent') continue;

            const mint = ev.mint;
            const book = books.get(mint);
            if (!book || book.buysSent > 0 || book.complete || book.done) continue;
            if (openProbes.has(mint) || doneProbes.has(mint)) continue;
            if (held.has(mint)) continue;

            let curve = state.curves.get(mint);
            let realReserves = curve ? curve.real_quote_reserves : 0n;
            if (!curve) {
              for (const m of batch.marks) {
                if (m.mint === mint) {
                  realReserves = BigInt(m.real_quote_reserves);
                  break;
                }
              }
            }

            const solReserveNum = Number(realReserves) / 1e9;
            if (solReserveNum >= p.probeMinReserveSol && solReserveNum <= p.probeMaxReserveSol) {
              // Check net SOL over last 20 slots from ticks
              let netSol20 = 0n;
              const tickCutoff = slot - 20;
              for (const t of book.ticks) {
                if (t.slot >= tickCutoff) {
                  if (t.isBuy) netSol20 += t.sol;
                  else netSol20 -= t.sol;
                }
              }
              const netSolNum = Number(netSol20) / 1e9;

              if (netSolNum >= p.probeNetFloorSol) {
                const probeAmt = 10000000n; // 0.01 SOL
                const maxBuyLimit = state.maxBuyLamports(mint);
                let actualProbe = probeAmt > maxBuyLimit ? maxBuyLimit : probeAmt;

                if (state.freeCashLamports() >= actualProbe + txFee) {
                  orders.push({
                    side: 'buy',
                    mint,
                    quote_lamports: actualProbe,
                    max_slippage_bps: 10000,
                  });
                  openProbes.add(mint);
                  break; // At most one probe buy per batch
                }
              }
            }
          }
        }
      }

      return orders;
    },
  };
}

if (typeof process !== 'undefined' && process.env.RUN_BOT === 'true') {
  runBot(createStrategy()).catch(console.error);
}
