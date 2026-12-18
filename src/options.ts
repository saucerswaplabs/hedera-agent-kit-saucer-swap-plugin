import { ConfigurationError } from "./errors";
import { SAUCER_SWAP_CONFIG } from "./constants";

/**
 * Default ceiling on the slippage tolerance a swap may use, in basis points.
 *
 * The model picks the tolerance per call, and the model reads text an attacker
 * controls (token names, pool listings), so the ceiling has to come from the
 * operator, not from a tool parameter.
 */
export const DEFAULT_MAX_SLIPPAGE_BPS = 300; // 3%

/**
 * Settings the operator gives the plugin when wiring it into an agent. None of
 * these are exposed to the model as tool parameters.
 */
export type SaucerSwapPluginOptions = {
  /**
   * Allow quoting, swapping and listing tokens that have not completed SaucerSwap
   * due diligence. Anyone can create a V2 pool for any token, so this is off by
   * default. When on, unverified tokens are still labelled [UNVERIFIED].
   */
  allowUnverifiedTokens?: boolean;
  /**
   * Highest slippage tolerance, in basis points, that a swap may request.
   * Must be an integer in [0, 10000). Defaults to {@link DEFAULT_MAX_SLIPPAGE_BPS}.
   */
  maxSlippageBps?: number;
};

export type SaucerSwapPluginSettings = Required<SaucerSwapPluginOptions>;

/** Fills in defaults and rejects values that would disable a safeguard. */
export const resolveSaucerSwapPluginOptions = (
  options: SaucerSwapPluginOptions = {},
): SaucerSwapPluginSettings => {
  const maxSlippageBps = options.maxSlippageBps ?? DEFAULT_MAX_SLIPPAGE_BPS;
  if (!Number.isInteger(maxSlippageBps) || maxSlippageBps < 0 || maxSlippageBps >= 10_000) {
    throw new ConfigurationError(
      `maxSlippageBps must be an integer from 0 to 9999, got ${maxSlippageBps}`,
    );
  }
  return {
    allowUnverifiedTokens: Boolean(options.allowUnverifiedTokens),
    maxSlippageBps,
  };
};

/** The tolerance a swap uses when the model does not ask for one: never above the cap. */
export const defaultSlippageBps = (settings: SaucerSwapPluginSettings): number =>
  Math.min(SAUCER_SWAP_CONFIG.DEFAULT_SLIPPAGE_BPS, settings.maxSlippageBps);

export const DEFAULT_PLUGIN_SETTINGS: SaucerSwapPluginSettings = resolveSaucerSwapPluginOptions();
