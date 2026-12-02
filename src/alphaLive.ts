/**
 * Binance Alpha LIVE trading via Binance Spot REST (v3 — live-ready).
 *
 * No new dependencies: node:crypto HMAC-SHA256 for signing, undici fetch.
 *
 * How it works:
 *  - Alpha discovery returns base symbols (e.g. SHARE, CLEAR). The Spot
 *    symbol is <BASE>USDT. It is NEVER guessed: exchangeInfo is fetched
 *    first and the symbol must exist there, otherwise the token is skipped
 *    with an honest log line (cannot trade on CEX).
 *  - Buy: MARKET order with quoteOrderQty (USDT amount).
 *  - Sell: MARKET order with quantity, floored to the LOT_SIZE stepSize
 *    and respecting MIN_NOTIONAL. TP1 sells 50% of the held base quantity;
 *    if the remainder would fall below the minimum, it sells all.
 *  - Live Alpha is gated: LIVE_TRADING=true AND LIVE_ALPHA=true AND
 *    Binance keys present (enforced in config.ts). Paper Alpha is
 *    unchanged and never touches this module.
 *  - Keys live ONLY in .env (BINANCE_API_KEY / BINANCE_API_SECRET).
 *    Nothing in here ever logs a key or a signature.
 */
import { createHmac } from 'node:crypto';
import { fetch as undiciFetch } from 'undici';
import { logger } from './logger.js';

const BINANCE_REST = 'https://api.binance.com';
const RECV_WINDOW = 5000;

/** HMAC-SHA256 signature of a query string — pure, unit-testable. */
export function buildSignature(queryString: string, secret: string): string {
  return createHmac('sha256', secret).update(queryString).digest('hex');
}

/**
 * Alpha base symbol -> Spot symbol. The Alpha list returns base symbols
 * (SHARE, CLEAR); Spot trades <BASE>USDT. Ticker-style input
 * (ALPHA_118USDT) cannot be mapped — the alphaId is not the base symbol —
 * so it returns null instead of a wrong guess.
 */
export function toSpotSymbol(alphaSymbol: string): string | null {
  const raw = String(alphaSymbol ?? '').trim().toUpperCase();
  if (!raw || raw.startsWith('ALPHA_')) return null;
  const base = raw.replace(/USDT$/, '');
  if (!base) return null;
  return `${base}USDT`;
}

/** Floor a quantity down to the LOT_SIZE stepSize (never rounds up). */
export function floorToStep(qty: number, stepSize: number): number {
  if (!Number.isFinite(qty) || !Number.isFinite(stepSize) || stepSize <= 0) return 0;
  const steps = Math.floor(qty / stepSize);
  const floored = steps * stepSize;
  // Avoid float dust (e.g. 0.299999999): round to the step's precision.
  const decimals = stepSize.toString().includes('e-')
    ? parseInt(stepSize.toString().split('e-')[1], 10)
    : (stepSize.toString().split('.')[1] ?? '').length;
  return Number(floored.toFixed(decimals));
}

/** Map an Alpha symbol to a Spot symbol if it is spot-listed, else null. */
export function mapAlphaToSpot(alphaSymbol: string, listedSpotSymbols: Set<string>): string | null {
  const spot = toSpotSymbol(alphaSymbol);
  if (!spot) return null;
  return listedSpotSymbols.has(spot) ? spot : null;
}

export interface SymbolFilters {
  stepSize: number;
  minQty: number;
  minNotional: number;
}

export interface BinanceOrderResult {
  spotSymbol: string;
  orderId: number;
  executedQty: number; // base quantity bought/sold
  avgPrice: number; // USDT per base unit (0 if Binance did not report fills)
  status: string;
}

type FetchFn = typeof undiciFetch;

export class BinanceSpot {
  private apiKey: string;
  private apiSecret: string;
  private fetchFn: FetchFn;
  private exchangeInfoCache: any | null = null;
  private exchangeInfoAt = 0;

  constructor(apiKey: string, apiSecret: string, fetchFn: FetchFn = undiciFetch) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.fetchFn = fetchFn;
  }

  private async request(path: string, params: Record<string, string | number> = {}, signed = false, method = 'GET'): Promise<any> {
    let query = new URLSearchParams(
      Object.entries(params).map(([k, v]) => [k, String(v)] as [string, string])
    ).toString();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (signed) {
      query = query ? `${query}&` : '';
      query += `recvWindow=${RECV_WINDOW}&timestamp=${Date.now()}`;
      const signature = buildSignature(query, this.apiSecret);
      query += `&signature=${signature}`;
      headers['X-MBX-APIKEY'] = this.apiKey;
    }
    const url = `${BINANCE_REST}${path}${query ? `?${query}` : ''}`;
    const res = await this.fetchFn(url, { method, headers });
    const text = await res.text();
    if (!res.ok) throw new Error(`Binance ${method} ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Binance ${method} ${path}: non-JSON response`);
    }
  }

  /** All tradeable Spot symbols (cached 10 min). */
  async exchangeInfo(): Promise<any> {
    if (this.exchangeInfoCache && Date.now() - this.exchangeInfoAt < 10 * 60 * 1000) {
      return this.exchangeInfoCache;
    }
    const info = await this.request('/api/v3/exchangeInfo');
    this.exchangeInfoCache = info;
    this.exchangeInfoAt = Date.now();
    return info;
  }

  async listedSpotSymbols(): Promise<Set<string>> {
    const info = await this.exchangeInfo();
    const symbols: string[] = Array.isArray(info?.symbols)
      ? info.symbols.filter((s: any) => s?.status === 'TRADING').map((s: any) => String(s.symbol))
      : [];
    return new Set(symbols);
  }

  /** LOT_SIZE + MIN_NOTIONAL for a Spot symbol (throws if not listed). */
  async symbolFilters(spotSymbol: string): Promise<SymbolFilters> {
    const info = await this.exchangeInfo();
    const sym = (info?.symbols ?? []).find((s: any) => s?.symbol === spotSymbol && s?.status === 'TRADING');
    if (!sym) throw new Error(`Spot symbol ${spotSymbol} is not listed/trading on Binance Spot`);
    const lot = (sym.filters ?? []).find((f: any) => f?.filterType === 'LOT_SIZE');
    const minNotional = (sym.filters ?? []).find((f: any) => f?.filterType === 'MIN_NOTIONAL');
    return {
      stepSize: Number(lot?.stepSize ?? '1'),
      minQty: Number(lot?.minQty ?? '0'),
      minNotional: Number(minNotional?.minNotional ?? minNotional?.notional ?? '0')
    };
  }

  /** Resolve an Alpha base symbol to a listed Spot symbol, or null. */
  async resolveSpotSymbol(alphaSymbol: string): Promise<string | null> {
    const listed = await this.listedSpotSymbols();
    const spot = mapAlphaToSpot(alphaSymbol, listed);
    if (!spot) {
      logger.warn({ alphaSymbol }, `Alpha token ${alphaSymbol} is not spot-listed on Binance — cannot trade on CEX, skipping`);
    }
    return spot;
  }

  /** Free balance of an asset (e.g. USDT, SHARE) from the Spot account. */
  async freeBalance(asset: string): Promise<number> {
    const account = await this.request('/api/v3/account', {}, true);
    const row = (account?.balances ?? []).find((b: any) => b?.asset === asset);
    return Number(row?.free ?? 0);
  }

  async lastPrice(spotSymbol: string): Promise<number> {
    const ticker = await this.request('/api/v3/ticker/price', { symbol: spotSymbol });
    const price = Number(ticker?.price);
    if (!Number.isFinite(price) || price <= 0) throw new Error(`No price for ${spotSymbol}`);
    return price;
  }

  private orderResult(spotSymbol: string, order: any): BinanceOrderResult {
    const fills: any[] = Array.isArray(order?.fills) ? order.fills : [];
    let qty = 0;
    let notional = 0;
    for (const f of fills) {
      const q = Number(f.qty ?? 0);
      const p = Number(f.price ?? 0);
      qty += q;
      notional += q * p;
    }
    const executedQty = Number(order?.executedQty ?? qty);
    return {
      spotSymbol,
      orderId: Number(order?.orderId ?? 0),
      executedQty,
      avgPrice: executedQty > 0 && notional > 0 ? notional / executedQty : 0,
      status: String(order?.status ?? 'UNKNOWN')
    };
  }

  /**
   * MARKET buy of a Spot symbol for a USDT amount. Returns the executed
   * base quantity and average price. Throws on any Binance error — the
   * caller must NOT record a position when this throws.
   */
  async marketBuyQuote(spotSymbol: string, quoteUsd: number): Promise<BinanceOrderResult> {
    const order = await this.request(
      '/api/v3/order',
      { symbol: spotSymbol, side: 'BUY', type: 'MARKET', quoteOrderQty: quoteUsd.toFixed(2) },
      true,
      'POST'
    );
    const result = this.orderResult(spotSymbol, order);
    if (result.executedQty <= 0) throw new Error(`Binance buy ${spotSymbol}: no quantity executed`);
    return result;
  }

  /**
   * MARKET sell of a Spot symbol.
   * @param sellFraction 0-1 of the CURRENT free balance to sell.
   *   TP1 passes 0.5; SL/TP2 pass 1. If the floored quantity (or its
   *   notional) falls below the exchange minimum, the whole balance is
   *   sold instead of leaving untradeable dust.
   */
  async marketSellFraction(spotSymbol: string, sellFraction: number): Promise<BinanceOrderResult> {
    const baseAsset = spotSymbol.replace(/USDT$/, '');
    const filters = await this.symbolFilters(spotSymbol);
    const balance = await this.freeBalance(baseAsset);
    if (balance <= 0) throw new Error(`No ${baseAsset} balance to sell on Binance Spot`);
    const fraction = Math.min(1, Math.max(0, sellFraction));
    let qty = fraction >= 1 ? balance : floorToStep(balance * fraction, filters.stepSize);
    if (qty <= 0) qty = floorToStep(balance, filters.stepSize);
    const price = await this.lastPrice(spotSymbol);
    if (qty < filters.minQty || qty * price < filters.minNotional) {
      // Remainder below minimum — sell everything instead of leaving dust.
      qty = floorToStep(balance, filters.stepSize);
      if (qty <= 0 || qty * price < filters.minNotional) {
        throw new Error(
          `Cannot sell ${baseAsset}: ${qty} (${(qty * price).toFixed(2)} USDT) is below MIN_NOTIONAL ${filters.minNotional} USDT — manual sell needed`
        );
      }
    }
    const order = await this.request(
      '/api/v3/order',
      { symbol: spotSymbol, side: 'SELL', type: 'MARKET', quantity: qty.toString() },
      true,
      'POST'
    );
    const result = this.orderResult(spotSymbol, order);
    if (result.executedQty <= 0) throw new Error(`Binance sell ${spotSymbol}: no quantity executed`);
    return result;
  }

  /** Account restrictions (for preflight): canTrade + withdrawals flag. */
  async accountRestrictions(): Promise<{ canTrade: boolean; enableWithdrawals: boolean; enableSpotAndMarginTrading: boolean }> {
    const account = await this.request('/api/v3/account', {}, true);
    const restrictions = await this.request('/sapi/v1/account/apiRestrictions', {}, true);
    return {
      canTrade: account?.canTrade === true,
      enableWithdrawals: restrictions?.enableWithdrawals === true,
      enableSpotAndMarginTrading: restrictions?.enableSpotAndMarginTrading === true
    };
  }
}
