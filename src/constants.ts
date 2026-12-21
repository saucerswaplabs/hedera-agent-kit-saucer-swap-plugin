// Configuration constants for SaucerSwap plugin
export const SAUCER_SWAP_CONFIG = {
  DEFAULT_DEADLINE_SECONDS: 120, // 2 minutes

  // Slippage protection (in basis points: 1 bps = 0.01%)
  // The ceiling is operator configuration: see DEFAULT_MAX_SLIPPAGE_BPS in ./options.
  DEFAULT_SLIPPAGE_BPS: 50, // 0.5%

  // Token metadata sanitization limits
  MAX_TOKEN_SYMBOL_LENGTH: 20,
  MAX_TOKEN_NAME_LENGTH: 40,

  // Gas limits
  SWAP_GAS_LIMIT: 15_000_000,
  QUOTE_GAS_LIMIT: 15_000_000,

  // Gas price (in tinybar)
  DEFAULT_GAS_PRICE: 100_000_000,

  // Mirror node call defaults
  MIRROR_NODE_FROM_ADDRESS: "0x0000000000000000000000000000000000000032", // System account
} as const;
