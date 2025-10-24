const express = require('express');
const dotenv = require('dotenv');
const cors = require('cors');
const { getBase64EncodedWireTransaction, createSolanaRpc, pipe, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, compileTransaction } = require('@solana/kit');
const { Keypair, Connection, PublicKey, SystemProgram, LAMPORTS_PER_SOL } = require('@solana/web3.js');
const { Marinade, MarinadeConfig } = require('@marinade.finance/marinade-ts-sdk');
const { Liquidity, Token, TokenAmount, Percent } = require('@raydium-io/raydium-sdk');
const { OrcaU64, OrcaPool, OrcaPoolConfig } = require('@orca-so/whirlpools-sdk');
const { TOKEN_PROGRAM_ID } = require('@solana/spl-token');
const borsh = require('borsh');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

const GATEWAY_ENDPOINT = process.env.GATEWAY_ENDPOINT || 'https://tpg.sanctum.so/v1/mainnet';
const GATEWAY_API_KEY = process.env.GATEWAY_API_KEY;
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';

if (!GATEWAY_API_KEY) {
  console.error('GATEWAY_API_KEY environment variable not set.');
  process.exit(1);
}

const rpc = createSolanaRpc(SOLANA_RPC_URL);
const connection = new Connection(SOLANA_RPC_URL);

const MARINADE_STATE_ADDRESS = new PublicKey('8szGkuLTAux9XMgZ2vtY39jVSowEcpBfFfD8hXSEqdGC');
const RAYDIUM_SOL_USDC_POOL_ID = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
const ORCA_SOL_USDC_WHIRLPOOL_ADDRESS = new PublicKey('7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm');

// Simplified Borsh schema for the Marinade State account
const marinadeStateSchema = {
  struct: {
    msol_mint: { array: { type: 'u8', len: 32 } },
    admin_authority: { array: { type: 'u8', len: 32 } },
    operational_sol_account: { array: { type: 'u8', len: 32 } },
    treasury_msol_account: { array: { type: 'u8', len: 32 } },
    reward_fee: { struct: { basis_points: 'u32' } },
    stake_deposit_fee: { struct: { basis_points: 'u32' } },
    stake_withdraw_fee: { struct: { basis_points: 'u32' } },
    delayed_unstake_fee: { struct: { basis_points: 'u32' } },
    msol_price: 'u64',
  },
};

// In-memory cache for Marinade mSOL price history
let marinadePriceHistory = []; // { timestamp: Date, price: number }
const MSOL_PRICE_HISTORY_INTERVAL = 24 * 60 * 60 * 1000; // 24 hours in milliseconds

app.get('/market-data', async (req, res) => {
  try {
    // Fetch Marinade data
    const marinadeAccountInfo = await connection.getAccountInfo(MARINADE_STATE_ADDRESS);
    if (!marinadeAccountInfo) {
      return res.status(404).json({ error: 'Marinade state account not found' });
    }
    const marinadeState = borsh.deserialize(marinadeStateSchema, marinadeAccountInfo.data);
    const msolPrice = parseFloat(marinadeState.msol_price.toString());

    // Update price history
    const now = Date.now();
    marinadePriceHistory.push({ timestamp: now, price: msolPrice });
    // Keep only data from the last 24 hours
    marinadePriceHistory = marinadePriceHistory.filter(entry => now - entry.timestamp < MSOL_PRICE_HISTORY_INTERVAL);

    let marinadeAPY = "N/A";
    const twentyFourHoursAgo = now - MSOL_PRICE_HISTORY_INTERVAL;
    const oldPriceEntry = marinadePriceHistory.find(entry => entry.timestamp <= twentyFourHoursAgo);

    if (oldPriceEntry) {
      const priceChange = msolPrice - oldPriceEntry.price;
      const percentageChange = (priceChange / oldPriceEntry.price) * 100;
      // Annualize the 24-hour percentage change
      marinadeAPY = ((percentageChange / (MSOL_PRICE_HISTORY_INTERVAL / (24 * 60 * 60 * 1000))) * 365).toFixed(2);
    } else if (marinadePriceHistory.length > 1) {
      // If not enough data for 24h, but more than one entry, calculate based on available data
      const oldestPriceEntry = marinadePriceHistory[0];
      const timeDiffHours = (now - oldestPriceEntry.timestamp) / (60 * 60 * 1000);
      if (timeDiffHours > 0) {
        const priceChange = msolPrice - oldestPriceEntry.price;
        const percentageChange = (priceChange / oldestPriceEntry.price) * 100;
        marinadeAPY = ((percentageChange / timeDiffHours) * 24 * 365).toFixed(2);
      }
    }

    // // Fetch Raydium data
    // const raydiumPoolInfo = await Liquidity.fetchInfo({ connection, pool: RAYDIUM_SOL_USDC_POOL_ID });
    // console.log('Raydium Pool Info:', raydiumPoolInfo);
    // const raydiumInputToken = new Token(TOKEN_PROGRAM_ID, 'So11111111111111111111111111111111111111112', 9);
    // const raydiumOutputToken = new Token(TOKEN_PROGRAM_ID, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 6);
    // const raydiumAmountIn = new TokenAmount(raydiumInputToken, 1, false);
    // const { executionPrice: raydiumExecutionPrice } = Liquidity.computeAmountOut({ poolKeys: raydiumPoolInfo, poolInfo: await Liquidity.fetchInfo({ connection, pool: RAYDIUM_SOL_USDC_POOL_ID }), amountIn: raydiumAmountIn, currencyOut: raydiumOutputToken, slippage: new Percent(0) });
    // const raydiumPrice = raydiumExecutionPrice.toSignificant(6);

    // // Get Raydium trading volume from DEX Screener
    // const dexscreenerRaydiumResponse = await fetch(`https://api.dexscreener.com/latest/dex/pairs/solana/${RAYDIUM_SOL_USDC_POOL_ID}`);
    // const dexscreenerRaydiumData = await dexscreenerRaydiumResponse.json();
    // const raydiumVolume24h = dexscreenerRaydiumData.pair.volume.h24;

    // // Calculate Raydium APY (assuming 0.25% trading fee)
    // const raydiumTotalLiquidity = parseFloat(raydiumPoolInfo.lp.amount.toString()); // This needs to be in USD value
    // const raydiumAPY = (raydiumVolume24h * 0.0025 * 365) / raydiumTotalLiquidity; // This formula needs refinement

    // // Fetch Orca data
    // const orcaPool = await OrcaPool.fromPoolId(connection, ORCA_SOL_USDC_WHIRLPOOL_ADDRESS, OrcaU64.fromNumber(1));
    // const orcaPrice = orcaPool.getCurrentPrice().toSignificant(6);

    // // Get Orca trading volume from DEX Screener
    // const dexscreenerOrcaResponse = await fetch(`https://api.dexscreener.com/latest/dex/pairs/solana/${ORCA_SOL_USDC_WHIRLPOOL_ADDRESS}`);
    // const dexscreenerOrcaData = await dexscreenerOrcaResponse.json();
    // const orcaVolume24h = dexscreenerOrcaData.pair.volume.h24;

    // // Calculate Orca APY (assuming 0.25% trading fee)
    // const orcaTotalLiquidity = parseFloat(orcaPool.getLiquidity().toString()); // This needs to be in USD value
    // const orcaAPY = (orcaVolume24h * 0.0025 * 365) / orcaTotalLiquidity; // This formula needs refinement


    res.json({
      marinade_sol_apy: `${marinadeAPY}%`,
      raydium_sol_usdc_lp_apy: `${raydiumAPY.toFixed(2)}%`,
      orca_sol_usdc_lp_apy: `${orcaAPY.toFixed(2)}%`,
    });

  } catch (error) {
    console.error('Error in /market-data:', error);
    res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

app.post('/build-gateway-transaction', async (req, res) => {
  try {
    const { strategyId, strategyDescription, feePayer: feePayerStr } = req.body;

    if (!strategyId || !strategyDescription || !feePayerStr) {
      return res.status(400).json({ error: 'Missing strategyId, strategyDescription, or feePayer' });
    }

    console.log(`Building transaction for strategy: ${strategyId} - ${strategyDescription}`);

    const feePayer = new PublicKey(feePayerStr);
    let unsignedTxB64;

    if (strategyDescription.includes("Low-Risk Staking")) {
        console.log("Creating Marinade liquid staking transaction...");

        const marinadeConfig = new MarinadeConfig({
            connection: connection,
            publicKey: feePayer,
        });
        const marinade = new Marinade(marinadeConfig);

        const { transaction } = await marinade.deposit(0.1 * LAMPORTS_PER_SOL);

        const message = transaction.message;
        unsignedTxB64 = getBase64EncodedWireTransaction(message);

    } else {
        console.log("Creating simple SOL transfer transaction as a fallback...");
        const destination = new PublicKey('CjSoZ3y36h121z2vEXR2t2Jg1h9t2h4h5Gg6g8h9J1j1');
        const instructions = [
            SystemProgram.transfer({
                fromPubkey: feePayer,
                toPubkey: destination,
                lamports: 1_000_000,
            }),
        ];

        const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();

        const message = await pipe(
            createTransactionMessage({
                instructions,
            }),
            setTransactionMessageFeePayerSigner(feePayer),
            setTransactionMessageLifetimeUsingBlockhash(latestBlockhash),
            compileTransaction
        );
        unsignedTxB64 = getBase64EncodedWireTransaction(message);
    }

    console.log('Constructed unsignedTxB64:', unsignedTxB64);

    const buildGatewayPayload = {
      jsonrpc: '2.0',
      id: strategyId,
      method: 'buildGatewayTransaction',
      params: [
        unsignedTxB64,
        {
          encoding: 'base64',
        },
      ],
    };

    const gatewayResponse = await fetch(`${GATEWAY_ENDPOINT}?apiKey=${GATEWAY_API_KEY}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildGatewayPayload),
    });

    if (!gatewayResponse.ok) {
      const errorText = await gatewayResponse.text();
      console.error('Gateway build error:', errorText);
      return res.status(gatewayResponse.status).json({ error: `Gateway build failed: ${errorText}` });
    }

    const gatewayData = await gatewayResponse.json();

    if (gatewayData.error) {
      console.error('Gateway build error:', gatewayData.error);
      return res.status(500).json({ error: `Gateway build error: ${gatewayData.error.message || gatewayData.error}` });
    }

    const optimizedTxB64 = gatewayData.result.transaction;
    res.json({ optimizedTxB64 });

  } catch (error) {
    console.error('Error in /build-gateway-transaction:', error);
    res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

app.post('/send-signed-transaction', async (req, res) => {
  try {
    const { signedTxB64, strategyId } = req.body;

    if (!signedTxB64 || !strategyId) {
      return res.status(400).json({ error: 'Missing signedTxB64 or strategyId' });
    }

    const sendGatewayPayload = {
      jsonrpc: '2.0',
      id: strategyId,
      method: 'sendTransaction',
      params: [
        signedTxB64,
        {
          encoding: 'base64',
        },
      ],
    };

    const gatewayResponse = await fetch(`${GATEWAY_ENDPOINT}?apiKey=${GATEWAY_API_KEY}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(sendGatewayPayload),
    });

    if (!gatewayResponse.ok) {
      const errorText = await gatewayResponse.text();
      console.error('Gateway send error:', errorText);
      return res.status(gatewayResponse.status).json({ error: `Gateway send failed: ${errorText}` });
    }

    const gatewayData = await gatewayResponse.json();

    if (gatewayData.error) {
      console.error('Gateway send error:', gatewayData.error);
      return res.status(500).json({ error: `Gateway send error: ${gatewayData.error.message || gatewayData.error}` });
    }

    const transactionHash = gatewayData.result;
    res.json({ transactionHash });

  } catch (error) {
    console.error('Error in /send-signed-transaction:', error);
    res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

app.listen(PORT, () => {
  console.log(`onchain-service listening on port ${PORT}`);
});