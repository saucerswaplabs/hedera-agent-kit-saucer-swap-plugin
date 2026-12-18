# SaucerSwap Plugin for Hedera Agent Kit

A plugin for the Hedera Agent Kit that enables SaucerSwap V2 DeFi operations on Hedera, including token swaps and quote queries.

## Features

- **Token Discovery**: List what is tradable, ranked by liquidity, so an agent never has to recall token ids
- **Name Resolution**: Accept symbols and names in chat, and ask the user to choose when one matches several tokens
- **Token Swaps**: Execute token swaps on SaucerSwap V2 protocol
- **Quote Queries**: Get swap quotes to estimate output amounts before executing swaps
- **Network Support**: Works with Hedera Mainnet and Testnet
- **Automatic Pool Discovery**: Picks the deepest fee tier for a token pair

### Why discovery matters

Given only `tokenIn` / `tokenOut` address parameters, an LLM asked to "swap 100 HBAR for USDC"
will invent plausible-looking ids — Hedera system accounts such as `0.0.2` and `0.0.3` are a
common guess — and every swap then fails with `POOL_NOT_FOUND`. The discovery tools remove the
need to guess: the model lists real tokens, resolves what the user said against live pool data,
and asks a clarifying question when a symbol is shared.

## Installation

```bash
npm install saucer-swap-plugin
```

## Prerequisites

Before using this plugin, you need to set up the following environment variables:

- `SAUCERSWAP_API_KEY` - API key for SaucerSwap REST API access
- `ACCOUNT_ID` - Your Hedera account ID
- `PRIVATE_KEY` - Your Hedera account private key (ECDSA format)

See [SETUP.md](./SETUP.md) for detailed setup instructions.

## Usage

### With Hedera Agent Kit

```typescript
import { HederaAIToolkit, AgentMode } from "hedera-agent-kit";
import { saucerSwapPlugin } from "saucer-swap-plugin";

const hederaAgentToolkit = new HederaAIToolkit({
  client,
  configuration: {
    plugins: [saucerSwapPlugin],
    context: {
      mode: AgentMode.RETURN_BYTES,
    },
  },
});
```

### Operator settings

`saucerSwapPlugin` uses safe defaults. To change them, build the plugin with
`createSaucerSwapPlugin`. These settings are not tool parameters, so the model, and the
untrusted token text it reads, cannot change them.

```typescript
import { createSaucerSwapPlugin } from "saucer-swap-plugin";

const plugin = createSaucerSwapPlugin({
  maxSlippageBps: 100,          // highest tolerance a swap may use; default 300 (3%), must be < 10000
  allowUnverifiedTokens: false, // default; true lets the agent list, quote and swap unverified tokens
});
```

With `allowUnverifiedTokens: false`, a token that has not completed SaucerSwap due diligence
is refused with `UNVERIFIED_TOKEN`, even when it is named by explicit id. It is also left out
of token lists, routes and pool lists, and its symbol and name never appear in tool output.

### With LangChain

```typescript
import { HederaLangchainToolkit, AgentMode } from "hedera-agent-kit";
import { saucerSwapPlugin } from "saucer-swap-plugin";

const hederaAgentToolkit = new HederaLangchainToolkit({
  client,
  configuration: {
    plugins: [saucerSwapPlugin],
    context: {
      mode: AgentMode.AUTONOMOUS,
    },
  },
});
```

## Available Tools

### Token references

Every `tokenIn` / `tokenOut` / `token` parameter accepts any of:

- a symbol — `USDC`
- a token name — `USD Coin`
- a Hedera token id — `0.0.456858`
- an EVM address — `0x000000000000000000000000000000000006f89a`
- `HBAR` or `WHBAR`, both routed through the network's WHBAR token

Resolution runs against live pool data, in this order: identifier, HBAR alias, exact symbol,
exact name, then substring. The first tier that matches wins, and a tier matching more than one
token raises `AMBIGUOUS_TOKEN` rather than silently picking the largest — Hedera lets anyone mint
a token called `USDC`, so the choice belongs to the user.

Amounts are always in display units: `swap 100 HBAR` means `amountIn: 100`, not 10 000 000 000.

### Discovery tools

- **`list_saucerswap_tokens_tool`** - List tokens that can be swapped, deepest liquidity first
  - Parameters:
    - `limit` (number, optional): How many to return, 1–100 (default 25)
    - `search` (string, optional): Filter on symbol or name, e.g. `"usd"`
  - Returns: Verification status, symbol, name, Hedera id, decimals, USD price, USD liquidity and pool count per token

- **`find_saucerswap_token_tool`** - Resolve what the user typed to one token id
  - Parameters:
    - `query` (string, required): Symbol, name, Hedera id or EVM address
  - Returns: The matched token plus what it can be swapped for; or the candidate list when the
    query is ambiguous; or suggestions when nothing matches

- **`list_saucerswap_pools_tool`** - Show swap routes and pool depth
  - Parameters:
    - `token` (string, optional): When given, returns everything this token can be swapped for
    - `limit` (number, optional): How many to return, 1–100 (default 25)
  - Returns: Counterpart tokens with fee tier and USD liquidity, or the busiest pools network-wide

### Trading tools

- **`get_swap_quote_v2_tool`** - Get a quote for swapping tokens
  - Parameters:
    - `tokenIn` (string, required): The token being sold
    - `tokenOut` (string, required): The token being bought
    - `amountIn` (number, required): The amount of `tokenIn` to sell, in display units
  - Returns: The output amount in display units, the rate, the fee tier used, and a suggested
    minimum output (`suggestedAmountOutMinimum`) at the default slippage for the user to approve

- **`swap_v2_tool`** - Execute a token swap on SaucerSwap V2
  - Parameters:
    - `tokenIn` (string, required): The token being sold
    - `tokenOut` (string, required): The token being bought
    - `amountIn` (number, required): The amount of `tokenIn` to sell, in display units
    - `amountOutMinimum` (string, required): The minimum amount of `tokenOut` the user approved, in display units as a decimal string (e.g. `"6.6"`). It must be exactly representable in the output token's decimals and is never rounded down
    - `recipientAddress` (string, optional): The address to receive the output tokens (defaults to operator account)
    - `slippageToleranceBps` (number, optional): Maximum acceptable slippage in basis points (1 bps = 0.01%, default `50` = 0.5%, at most the operator's `maxSlippageBps`, 300 = 3% by default)
  - Before sending, the tool re-quotes. The transaction enforces the stricter of `amountOutMinimum`
    and the fresh quote less the slippage tolerance. If the fresh quote is already below
    `amountOutMinimum`, it sends nothing and reports `QUOTE_BELOW_MINIMUM`
  - Returns: Transaction ID and a confirmation naming both tokens, the approved minimum and the enforced minimum output

### Error codes

Failures carry a `code` so the agent can react instead of only apologising:

| Code | Meaning | What the agent should do |
| --- | --- | --- |
| `AMBIGUOUS_TOKEN` | The symbol or name matches several tokens | Show the candidates, ask which id |
| `TOKEN_NOT_FOUND` | Nothing tradable matches | Offer the listed alternatives |
| `POOL_NOT_FOUND` | The pair shares no pool | Suggest a counterpart from the error's route list |
| `SAME_TOKEN` | Both sides resolved to one token | Ask which two tokens were meant |
| `AMOUNT_BELOW_MINIMUM` | The amount floors to zero base units | Ask for at least the stated minimum |
| `UNVERIFIED_TOKEN` | A token has not completed SaucerSwap due diligence | Tell the user; do not retry with an id taken from a token name |
| `INVALID_MINIMUM_OUTPUT` | `amountOutMinimum` is not a positive amount the output token can represent | Ask the user for a valid minimum; never round it down |
| `QUOTE_BELOW_MINIMUM` | The fresh quote is below the approved minimum; nothing was sent | Show the new quote and ask the user again |

## Configuration

The plugin uses pre-configured network addresses for SaucerSwap V2 contracts. The configuration is automatically selected based on the Hedera client's ledger ID (Mainnet or Testnet).

Network addresses are defined in the plugin configuration:
- **Router**: Handles swap execution
- **Factory**: Manages pool creation
- **Quoter**: Provides quote calculations
- **Wrapped HBAR**: Wrapped HBAR **token** id — note this is not the WHBAR contract id, which is
  one lower on both networks (`0.0.1456986` vs `0.0.1456985` on mainnet, `0.0.15058` vs
  `0.0.15057` on testnet). Pool data only ever names the token id, and using the contract id
  breaks HBAR-funded swaps.

Addresses are verified against [SaucerSwap's contract deployments](https://docs.saucerswap.finance/developerx/contract-deployments).

The `GET /v2/pools` response is cached for 30 seconds per network, so a single chat turn that
lists tokens, resolves a symbol and then quotes makes one HTTP request rather than three.

## Known limitations

- **The approved minimum is only as good as the approval.** The model passes `amountOutMinimum`,
  so an agent that skips asking the user can still choose it. The fresh quote less the slippage
  tolerance stays in force as a floor under it. If the pool was thin or manipulated before the
  user approved, though, the quote they saw is already bad.
- **Token text is sanitised, not trusted.** Symbols and names are stripped of quotes, brackets,
  control and format characters, and truncated. Look-alike letters from other scripts are not
  folded: rely on the `[VERIFIED]` badge and the token id, not on the spelling.

- **Single-hop routing.** A swap only works when both tokens share a pool. `POOL_NOT_FOUND`
  reports what each token *can* be traded against so the agent can propose a workable pair.

## Development

```bash
# Install dependencies
npm install

# Build the plugin
npm run build

# Run tests
npm test

# Run tests in watch mode
npm run test:watch

# Run tests with coverage
npm run test:coverage

# Lint code
npm run lint

# Fix linting issues
npm run lint:fix

# Type check without building
npm run type-check

# Watch mode for development
npm run dev
```

## Example

See the `examples/` directory for a complete example of using the plugin with LangChain and OpenAI.

### A swap from scratch, entirely in chat

```
user  > what can I swap on saucerswap?
        -> list_saucerswap_tokens_tool { limit: 25 }
agent > Top 25 of 44 swappable tokens on mainnet, deepest liquidity first:
         1. HBAR — WHBAR [new] — id 0.0.1456986 — 8 decimals — $0.07 — $3,948,624 liquidity across 37 pool(s)
         2. USDC — USD Coin — id 0.0.456858 — 6 decimals — $0.97 — $818,617 liquidity across 9 pool(s)
         ...

user  > what can I get for USD Coin?
        -> list_saucerswap_pools_tool { token: "USD Coin" }
agent > "USD Coin" matches 2 different tokens. Which do you mean?
         1. USDC — USD Coin — id 0.0.456858 — $818,617 liquidity
         2. USDC[hts] — USD Coin — id 0.0.1055459 — $28,870 liquidity

user  > the first one
        -> list_saucerswap_pools_tool { token: "0.0.456858" }
agent > USDC (0.0.456858) can be swapped directly for HBAR, USDC[hts], USDT0, ...

user  > quote 100 hbar to usdc
        -> get_swap_quote_v2_tool { tokenIn: "HBAR", tokenOut: "0.0.456858", amountIn: 100 }
agent > Swapping 100 HBAR returns about 6.68 USDC. Rate: 1 HBAR ≈ 0.0668 USDC.
        Routed through the 0.15% fee pool. Suggested minimum output at 0.5% slippage:
        6.6466 USDC. Do you approve that minimum?

user  > yes, do it
        -> swap_v2_tool { tokenIn: "HBAR", tokenOut: "0.0.456858", amountIn: 100, amountOutMinimum: "6.6466" }
agent > Swapped 100 HBAR for USDC (0.0.456858) through the 0.15% fee pool
        (enforced min output: 6.6466; approved minimum: 6.6466; slippage tolerance: 0.5%).
        Transaction ID: 0.0.5273913@1755164231.123456789
```

## License

MIT
