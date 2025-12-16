/**
 * Polymarket Price Collector
 * Fetches current prices for active markets and stores them in the database
 *
 * Optimization: Uses token IDs from Gamma API (clobTokenIds field) stored in database
 * instead of making extra CLOB API calls to /markets endpoint. This reduces API calls by ~33%.
 */

import {
  batchInsertPrices,
  close,
  getActiveGames,
  getRecentlyClosedGames,
  hasSettlementPrices,
} from './db';

const CLOB_BASE_URL = "https://clob.polymarket.com";
const GAMMA_BASE_URL = "https://gamma-api.polymarket.com";

// Rate limiting: Max 90 requests per minute to stay under 100/min limit
const RATE_LIMIT_PER_MINUTE = 90;
const DELAY_BETWEEN_REQUESTS = Math.ceil(60000 / RATE_LIMIT_PER_MINUTE); // ~667ms

/**
 * Sleep for specified milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch current price for a token from Polymarket CLOB API
 * Uses SELL side (ask price) - the price you'd pay to buy shares
 */
async function fetchTokenPrice(tokenId: string): Promise<number | null> {
  try {
    const url = `${CLOB_BASE_URL}/price?token_id=${tokenId}&side=SELL`;
    const response = await fetch(url);

    if (!response.ok) {
      if (response.status === 429) {
        console.warn(`[API] Rate limited, waiting 30 seconds...`);
        await sleep(30000);
        return fetchTokenPrice(tokenId); // Retry
      }
      console.error(
        `[API] Failed to fetch price for token ${tokenId}: ${response.status}`
      );
      return null;
    }

    const data = (await response.json()) as { price?: string; mid?: string };

    // Response format: { price: "0.65" } or { mid: "0.65" }
    const price = data.price || data.mid;

    if (price === undefined || price === null) {
      console.warn(`[API] No price data for token ${tokenId}`);
      return null;
    }

    return parseFloat(price);
  } catch (error) {
    console.error(`[API] Error fetching price for token ${tokenId}:`, error);
    return null;
  }
}

/**
 * Gamma API market response structure
 */
interface GammaMarket {
  conditionId: string;
  outcomePrices: string; // JSON stringified array like "[\"1\",\"0\"]" or "[\"0.65\",\"0.35\"]"
  clobTokenIds: string;  // JSON stringified array like "[\"token1\",\"token2\"]"
  outcomes: string;      // JSON stringified array like "[\"Yes\",\"No\"]" or "[\"Team A\",\"Team B\"]"
  closed: boolean;
  active: boolean;
  acceptingOrders: boolean;
}

/**
 * Fetch settlement prices from Gamma API for a resolved market
 * Returns outcome prices (0 or 1 for resolved markets) mapped to token IDs
 */
async function fetchSettlementPrices(conditionId: string): Promise<Array<{
  tokenId: string;
  outcome: string;
  price: number;
}> | null> {
  try {
    // Note: Gamma API uses 'condition_ids' (plural) as the query parameter
    const url = `${GAMMA_BASE_URL}/markets?condition_ids=${conditionId}`;
    const response = await fetch(url);

    if (!response.ok) {
      if (response.status === 429) {
        console.warn(`[GAMMA] Rate limited, waiting 30 seconds...`);
        await sleep(30000);
        return fetchSettlementPrices(conditionId); // Retry
      }
      console.error(
        `[GAMMA] Failed to fetch market ${conditionId}: ${response.status}`
      );
      return null;
    }

    const markets = (await response.json()) as GammaMarket[];

    if (!markets || markets.length === 0) {
      console.warn(`[GAMMA] No market found for condition ${conditionId}`);
      return null;
    }

    const market = markets[0];

    // Only process if market is closed (resolved)
    if (!market.closed) {
      console.log(`[GAMMA] Market ${conditionId} is not closed yet`);
      return null;
    }

    // Parse the JSON stringified arrays
    let outcomePrices: string[];
    let tokenIds: string[];
    let outcomes: string[];

    try {
      outcomePrices = JSON.parse(market.outcomePrices);
      tokenIds = JSON.parse(market.clobTokenIds);
      outcomes = JSON.parse(market.outcomes);
    } catch (parseError) {
      console.error(`[GAMMA] Failed to parse market data for ${conditionId}:`, parseError);
      return null;
    }

    // Validate arrays have same length
    if (outcomePrices.length !== tokenIds.length || outcomePrices.length !== outcomes.length) {
      console.error(`[GAMMA] Mismatched array lengths for ${conditionId}`);
      return null;
    }

    // Check if we have settlement prices (0 or 1)
    const hasSettlement = outcomePrices.some(p => {
      const price = parseFloat(p);
      return price === 0 || price === 1;
    });

    if (!hasSettlement) {
      console.log(`[GAMMA] Market ${conditionId} closed but no settlement prices yet`);
      return null;
    }

    // Return prices mapped to token IDs
    return outcomePrices.map((priceStr, index) => ({
      tokenId: tokenIds[index],
      outcome: outcomes[index],
      price: parseFloat(priceStr),
    }));
  } catch (error) {
    console.error(`[GAMMA] Error fetching settlement for ${conditionId}:`, error);
    return null;
  }
}

/**
 * Main collection function
 */
async function collectPrices(): Promise<void> {
  const startTime = Date.now();
  console.log(`\n${"=".repeat(60)}`);
  console.log(`[${new Date().toISOString()}] Starting price collection`);
  console.log(`${"=".repeat(60)}\n`);

  try {
    // Get all active games from database
    const games = await getActiveGames();
    console.log(`[INFO] Found ${games.length} active games to track`);

    if (games.length === 0) {
      console.log("[INFO] No active games found for live price collection.");
      return;
    }

    const priceRecords: Array<{
      conditionId: string;
      tokenId: string;
      outcome: string;
      price: number;
      timestamp: Date;
      source: string;
    }> = [];

    const timestamp = new Date();
    let requestCount = 0;
    let successCount = 0;
    let failureCount = 0;

    // Fetch prices for each market outcome
    for (const game of games) {
      console.log(`\n[GAME] ${game.title} (${game.id})`);

      for (const market of game.markets) {
        // Check if market has outcomes with token IDs (from Gamma API clobTokenIds)
        if (!market.outcomes || market.outcomes.length === 0) {
          console.log(`Warning: No outcomes for market ${market.marketSlug}`);
          continue;
        }

        // Fetch price for each outcome
        for (const outcome of market.outcomes) {
          // Skip outcomes without token IDs
          if (!outcome.tokenID) {
            console.log(`Warning: No token ID for outcome: ${outcome.title}`);
            continue;
          }

          // Rate limiting delay
          if (requestCount > 0 && requestCount % 10 === 0) {
            console.log(
              `Progress: ${requestCount} requests made, waiting to respect rate limits...`
            );
            await sleep(DELAY_BETWEEN_REQUESTS);
          }

          const price = await fetchTokenPrice(outcome.tokenID);
          requestCount++;

          if (price !== null) {
            priceRecords.push({
              conditionId: market.conditionId,
              tokenId: outcome.tokenID,
              outcome: outcome.title,
              price,
              timestamp,
              source: "rest",
            });
            successCount++;
            console.log(
              `Success ${outcome.title}: ${price}`
            );
          } else {
            failureCount++;
            console.log(`Failure ${outcome.title}: Failed to fetch price`);
          }

          // Small delay between requests
          await sleep(DELAY_BETWEEN_REQUESTS);
        }
      }
    }

    // Batch insert all collected prices
    if (priceRecords.length > 0) {
      console.log(`\n[DB] Inserting ${priceRecords.length} price records...`);
      await batchInsertPrices(priceRecords);
      console.log(`[DB] Successfully stored ${priceRecords.length} prices`);
    } else {
      console.log(`\n[WARN] No prices collected - nothing to insert`);
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`\n${"=".repeat(60)}`);
    console.log(`[SUMMARY] Collection completed in ${duration}s`);
    console.log(`Games processed: ${games.length}`);
    console.log(`API requests: ${requestCount}`);
    console.log(`Successful: ${successCount}`);
    console.log(`Failed: ${failureCount}`);
    console.log(`Prices stored: ${priceRecords.length}`);
    console.log(`${"=".repeat(60)}\n`);
  } catch (error) {
    console.error("\n[ERROR] Collection failed:", error);
    throw error;
  }
}

/**
 * Collect settlement prices for recently closed games
 * This ensures final 0/1 prices are recorded when markets resolve
 */
async function collectSettlementPrices(): Promise<void> {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`[${new Date().toISOString()}] Checking for settlement prices`);
  console.log(`${"=".repeat(60)}\n`);

  try {
    // Get recently closed games that might need settlement prices
    const closedGames = await getRecentlyClosedGames();
    console.log(`[INFO] Found ${closedGames.length} recently closed games to check`);

    if (closedGames.length === 0) {
      console.log("[INFO] No recently closed games need settlement prices.");
      return;
    }

    const settlementRecords: Array<{
      conditionId: string;
      tokenId: string;
      outcome: string;
      price: number;
      timestamp: Date;
      source: string;
    }> = [];

    const timestamp = new Date();
    let marketsChecked = 0;
    let settlementsFound = 0;

    for (const game of closedGames) {
      console.log(`\n[CLOSED GAME] ${game.title} (${game.id})`);

      for (const market of game.markets) {
        // Check if we already have settlement prices for this market
        const alreadySettled = await hasSettlementPrices(market.conditionId);
        if (alreadySettled) {
          console.log(`  [SKIP] Market ${market.conditionId} already has settlement prices`);
          continue;
        }

        marketsChecked++;

        // Fetch settlement prices from Gamma API
        const settlements = await fetchSettlementPrices(market.conditionId);

        if (settlements) {
          for (const settlement of settlements) {
            settlementRecords.push({
              conditionId: market.conditionId,
              tokenId: settlement.tokenId,
              outcome: settlement.outcome,
              price: settlement.price,
              timestamp,
              source: "settlement",
            });
            console.log(`  [SETTLEMENT] ${settlement.outcome}: ${settlement.price}`);
          }
          settlementsFound++;
        }

        // Rate limiting delay
        await sleep(DELAY_BETWEEN_REQUESTS);
      }
    }

    // Batch insert settlement prices
    if (settlementRecords.length > 0) {
      console.log(`\n[DB] Inserting ${settlementRecords.length} settlement prices...`);
      await batchInsertPrices(settlementRecords);
      console.log(`[DB] Successfully stored ${settlementRecords.length} settlement prices`);
    }

    console.log(`\n[SETTLEMENT SUMMARY]`);
    console.log(`Closed games checked: ${closedGames.length}`);
    console.log(`Markets checked: ${marketsChecked}`);
    console.log(`Settlements found: ${settlementsFound}`);
    console.log(`Settlement prices stored: ${settlementRecords.length}`);
  } catch (error) {
    console.error("\n[ERROR] Settlement collection failed:", error);
    // Don't throw - settlement collection is secondary to live price collection
  }
}

/**
 * Main entry point
 */
async function main(): Promise<void> {
  try {
    // Collect live prices for active games
    await collectPrices();

    // Also check for settlement prices on recently closed games
    await collectSettlementPrices();
  } catch (error) {
    console.error("[FATAL] Unhandled error:", error);
    process.exit(1);
  } finally {
    await close();
  }
}

// Run if executed directly
if (require.main === module) {
  main();
}
