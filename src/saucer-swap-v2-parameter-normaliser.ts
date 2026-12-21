import { Context, AccountResolver, IHederaMirrornodeService, contractExecuteTransactionParametersNormalised } from "@hashgraph/hedera-agent-kit";
import { getSwapQuoteV2Parameters, getSwapQuoteV2ParametersNormalised, swapV2Parameters } from './saucer-swap.zod'
import { Client } from "@hiero-ledger/sdk";
import { ethers } from "ethers";
import z from 'zod';
import {
    calculateSlippageBounds,
    feeTierToPercent,
    formatTokenAmount,
    toBaseUnitBigInt,
    toSafeExactNumber,
} from "./utils";
import SwapRouterAbi from './abi/SwapRouter.json'
import { SaucerSwapV2ConfigService } from "./service/saucer-swap-v2-config-service";
import { SaucerSwapV2QueryService } from "./service/saucer-swap-v2-query-service.interface";
import { buildEncodedPath } from "./utils/swap-path";
import { SAUCER_SWAP_CONFIG } from "./constants";
import { DEFAULT_PLUGIN_SETTINGS, SaucerSwapPluginSettings, defaultSlippageBps } from "./options";
import {
    SaucerSwapTokenInfo,
    SaucerSwapTokenRegistry,
} from "./service/token-registry-service";
import { InvalidAmountError, SaucerSwapError } from "./errors";

/** Tokens and amounts as they were resolved from what the user typed. */
export type ResolvedSwapV2Context = {
    tokenIn: SaucerSwapTokenInfo;
    tokenOut: SaucerSwapTokenInfo;
    /** amountIn in the input token's base units. */
    amountInBase: bigint;
    /** amountIn as the user expressed it. */
    amountInDisplay: number;
    isInputWrappedHBAR: boolean;
    isOutputWrappedHBAR: boolean;
    recipientAccountId: string;
    feePercent: number;
    /** Quoted output in the output token's base units before slippage. */
    quotedAmountOutBase: bigint;
    /** The minimum the user approved, in the output token's base units. */
    userAmountOutMinimumBase: bigint;
    /**
     * Minimum output encoded in the transaction: the stricter of the user's minimum
     * and the live quote less the slippage tolerance. Always positive.
     */
    amountOutMinimumBase: bigint;
    /** Slippage tolerance applied, in basis points. */
    slippageToleranceBps: number;
};

export type NormalisedSwapV2Params = {
    contractParams: z.infer<ReturnType<typeof contractExecuteTransactionParametersNormalised>>;
    resolved: ResolvedSwapV2Context;
};

export default class SaucerSwapV2ParameterNormaliser {
    static parseParamsWithSchema(
        params: any,
        schema: any,
        context: Context = {},
      ): z.infer<ReturnType<typeof schema>> {
        let parsedParams: z.infer<ReturnType<typeof schema>>;
        try {
          parsedParams = schema(context).parse(params);
        } catch (e) {
          if (e instanceof z.ZodError) {
            const issues = this.formatZodIssues(e);
            throw new Error(`Invalid parameters: ${issues}`);
          }
          throw e;
        }
        return parsedParams;
      }

    private static formatZodIssues(error: z.ZodError): string {
        return error.errors.map(err => `Field "${err.path.join('.')}" - ${err.message}`).join('; ');
    }

    /**
     * Resolves both token references against live pool data.
     *
     * @throws {AmbiguousTokenError} when a symbol or name matches several tokens
     * @throws {TokenNotFoundError} when nothing tradable matches
     * @throws {UnverifiedTokenError} when either token is unverified and the operator
     * has not set `allowUnverifiedTokens`
     */
    private static resolveTokenPair(
        tokenIn: string,
        tokenOut: string,
        registry: SaucerSwapTokenRegistry,
        settings: SaucerSwapPluginSettings,
    ): { tokenIn: SaucerSwapTokenInfo; tokenOut: SaucerSwapTokenInfo } {
        const options = { allowUnverified: settings.allowUnverifiedTokens };
        const resolvedIn = registry.resolveOrThrow(tokenIn, 'tokenIn', options);
        const resolvedOut = registry.resolveOrThrow(tokenOut, 'tokenOut', options);

        if (resolvedIn.id === resolvedOut.id) {
            throw new SaucerSwapError(
                `tokenIn and tokenOut both resolve to ${resolvedIn.symbol} (${resolvedIn.id}). ` +
                `Ask the user which two different tokens they want to trade.`,
                'SAME_TOKEN',
            );
        }

        return { tokenIn: resolvedIn, tokenOut: resolvedOut };
    }

    /**
     * Catches amounts that survive the `> 0` check but floor to zero base units,
     * e.g. 0.001 of a 2-decimal token. Without this the failure surfaces from the
     * quoter as a bare "Invalid amount: 0".
     */
    private static assertTradableAmount(
        amountInBase: bigint,
        amountInDisplay: number,
        tokenIn: SaucerSwapTokenInfo,
    ): void {
        if (amountInBase > 0n) return;
        const smallest = (1 / 10 ** tokenIn.decimals).toFixed(tokenIn.decimals);
        throw new SaucerSwapError(
            `${amountInDisplay} ${tokenIn.symbol} is below the smallest tradable amount: ` +
            `${tokenIn.symbol} has ${tokenIn.decimals} decimals, so the minimum is ${smallest}.`,
            'AMOUNT_BELOW_MINIMUM',
        );
    }

    /**
     * Converts the user's approved minimum to base units exactly. A minimum is never
     * rounded down: that would quietly weaken the limit the user agreed to.
     */
    private static normaliseMinimumOutput(amount: string, tokenOut: SaucerSwapTokenInfo): bigint {
        const decimals = tokenOut.decimals;
        if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
            throw new SaucerSwapError('Output token decimals are invalid', 'INVALID_MINIMUM_OUTPUT');
        }
        const [whole, fraction = ''] = amount.split('.');
        // Extra trailing zeros do not change the value; any nonzero discarded digit does.
        if (/[1-9]/.test(fraction.slice(decimals))) {
            throw new SaucerSwapError(
                `Minimum output ${amount} cannot be represented exactly: ${tokenOut.symbol} has ` +
                `${decimals} decimals. Ask the user for a representable minimum; do not round it down.`,
                'INVALID_MINIMUM_OUTPUT',
            );
        }
        const baseUnits = BigInt(whole + fraction.slice(0, decimals).padEnd(decimals, '0'));
        if (baseUnits <= 0n || baseUnits > (1n << 256n) - 1n) {
            throw new SaucerSwapError(
                'Minimum output must be a positive uint256 amount in output-token base units',
                'INVALID_MINIMUM_OUTPUT',
            );
        }
        return baseUnits;
    }

    /**
     * The live quote is the sanity check on the user's minimum. If it is already
     * below what the user approved, the price moved or the pool was drained since
     * the user saw a quote, and the swap would revert on chain anyway.
     */
    private static assertQuoteMeetsMinimum(
        quotedAmountOut: bigint,
        userAmountOutMinimum: bigint,
        tokenOut: SaucerSwapTokenInfo,
    ): void {
        if (quotedAmountOut >= userAmountOutMinimum && quotedAmountOut > 0n) return;
        throw new SaucerSwapError(
            `The pool now quotes ${formatTokenAmount(quotedAmountOut, tokenOut.decimals)} ` +
            `${tokenOut.symbol} (${tokenOut.id}), below the approved minimum of ` +
            `${formatTokenAmount(userAmountOutMinimum, tokenOut.decimals)}. Nothing was sent. ` +
            `Show the user the new quote and ask before swapping again; do not lower the minimum yourself.`,
            'QUOTE_BELOW_MINIMUM',
        );
    }

    static async normaliseGetSwapQuoteV2Params(
        params: z.infer<ReturnType<typeof getSwapQuoteV2Parameters>>,
        context: Context,
        registry: SaucerSwapTokenRegistry,
        settings: SaucerSwapPluginSettings = DEFAULT_PLUGIN_SETTINGS,
    ) : Promise<z.infer<ReturnType<typeof getSwapQuoteV2ParametersNormalised>>> {
        const parsedParams: z.infer<ReturnType<typeof getSwapQuoteV2Parameters>> =
        this.parseParamsWithSchema(params, getSwapQuoteV2Parameters, context);
        if (parsedParams.amountIn <= 0) {
            throw new InvalidAmountError(parsedParams.amountIn);
        }

        const { tokenIn, tokenOut } = this.resolveTokenPair(
            parsedParams.tokenIn,
            parsedParams.tokenOut,
            registry,
            settings,
        );

        const pool = registry.findPoolForTokens(tokenIn.id, tokenOut.id);
        const poolFeesInHexFormat = `0x${pool.fee?.toString(16).padStart(6, '0')}`;
        const amountIn = toBaseUnitBigInt(parsedParams.amountIn, tokenIn.decimals);
        this.assertTradableAmount(amountIn, parsedParams.amountIn, tokenIn);

        return {
            tokenIn: tokenIn.evmAddress,
            tokenOut: tokenOut.evmAddress,
            amountIn,
            poolFeesInHexFormat,
            tokenInId: tokenIn.id,
            tokenInSymbol: tokenIn.symbol,
            tokenInDecimals: tokenIn.decimals,
            tokenOutId: tokenOut.id,
            tokenOutSymbol: tokenOut.symbol,
            tokenOutDecimals: tokenOut.decimals,
            feePercent: feeTierToPercent(pool.fee),
            isInputWrappedHBAR: registry.isWrappedHbar(tokenIn.id),
            isOutputWrappedHBAR: registry.isWrappedHbar(tokenOut.id),
        };
    }

    static async normaliseSwapV2Params(
        params: z.infer<ReturnType<typeof swapV2Parameters>>,
        context: Context,
        saucerSwapV2ConfigService: SaucerSwapV2ConfigService,
        registry: SaucerSwapTokenRegistry,
        mirrorNode: IHederaMirrornodeService,
        client: Client,
        queryService: SaucerSwapV2QueryService,
        settings: SaucerSwapPluginSettings = DEFAULT_PLUGIN_SETTINGS,
    ) : Promise<NormalisedSwapV2Params> {
        const parsedParams: z.infer<ReturnType<typeof swapV2Parameters>> =
        this.parseParamsWithSchema(params, () => swapV2Parameters(settings), context);

        if (parsedParams.amountIn <= 0) {
            throw new InvalidAmountError(parsedParams.amountIn);
        }

        const { tokenIn, tokenOut } = this.resolveTokenPair(
            parsedParams.tokenIn,
            parsedParams.tokenOut,
            registry,
            settings,
        );

        const userAmountOutMinimum = this.normaliseMinimumOutput(parsedParams.amountOutMinimum, tokenOut);

        const recipient = AccountResolver.resolveAccount(parsedParams.recipientAddress, context, client);
        const recipientAddress = await AccountResolver.getHederaEVMAddress(recipient, mirrorNode);

        const pool = registry.findPoolForTokens(tokenIn.id, tokenOut.id);
        const poolFees = pool.fee;
        const amountIn = toBaseUnitBigInt(parsedParams.amountIn, tokenIn.decimals);
        this.assertTradableAmount(amountIn, parsedParams.amountIn, tokenIn);
        const poolFeesInHexFormat = `0x${poolFees?.toString(16).padStart(6, '0')}`;
        const routeDataWithFee = buildEncodedPath(tokenIn.evmAddress, poolFeesInHexFormat.toLowerCase(), tokenOut.evmAddress);
        const abiSwapRouterInterface = new ethers.Interface(SwapRouterAbi)
        const swapRouterContractId = saucerSwapV2ConfigService.getSwapRouterContractId()
        const wrappedHBarEvmAddress = saucerSwapV2ConfigService.getWrappedHBarEvmAddress()

        const isInputWrappedHBAR =
          tokenIn.evmAddress.toLowerCase() === wrappedHBarEvmAddress.toLowerCase();
        const isOutputWrappedHBAR =
          tokenOut.evmAddress.toLowerCase() === wrappedHBarEvmAddress.toLowerCase();

        const slippageToleranceBps =
            parsedParams.slippageToleranceBps ?? defaultSlippageBps(settings);
        const quotedAmountOut = await queryService.getSwapQuote(
            tokenIn.evmAddress,
            tokenOut.evmAddress,
            amountIn,
            poolFeesInHexFormat.toLowerCase(),
        );
        this.assertQuoteMeetsMinimum(quotedAmountOut, userAmountOutMinimum, tokenOut);
        const { min: quoteFloor } = calculateSlippageBounds(quotedAmountOut, slippageToleranceBps);
        const amountOutMinimum = quoteFloor > userAmountOutMinimum ? quoteFloor : userAmountOutMinimum;

        const exactInputParams = {
            path: routeDataWithFee,
            recipient: isOutputWrappedHBAR
                ? saucerSwapV2ConfigService.getRouterAddress()
                : recipientAddress,
            deadline: Math.floor(Date.now() / 1000) + SAUCER_SWAP_CONFIG.DEFAULT_DEADLINE_SECONDS,
            amountIn: amountIn,
            amountOutMinimum,
        };

        const swapEncoded = abiSwapRouterInterface.encodeFunctionData('exactInput', [exactInputParams]);

        const multiCallParam = [
            swapEncoded,
            isOutputWrappedHBAR
                ? abiSwapRouterInterface.encodeFunctionData('unwrapWHBAR', [amountOutMinimum, recipientAddress])
                : abiSwapRouterInterface.encodeFunctionData('refundETH'),
        ];

        const encodedData = abiSwapRouterInterface.encodeFunctionData('multicall', [multiCallParam]);

        const functionParameters = ethers.getBytes(encodedData);

        const contractParams = {
          contractId: swapRouterContractId.toString(),
          functionParameters,
          gas: SAUCER_SWAP_CONFIG.SWAP_GAS_LIMIT,
          payableAmount: isInputWrappedHBAR ? toSafeExactNumber(amountIn) : undefined,
        };

        return {
            contractParams,
            resolved: {
                tokenIn,
                tokenOut,
                amountInBase: amountIn,
                amountInDisplay: parsedParams.amountIn,
                isInputWrappedHBAR,
                isOutputWrappedHBAR,
                recipientAccountId: recipient,
                feePercent: feeTierToPercent(poolFees),
                quotedAmountOutBase: quotedAmountOut,
                userAmountOutMinimumBase: userAmountOutMinimum,
                amountOutMinimumBase: amountOutMinimum,
                slippageToleranceBps,
            },
        };
    }
}
