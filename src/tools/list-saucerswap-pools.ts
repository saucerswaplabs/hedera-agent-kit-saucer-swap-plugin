import {
    BaseTool,
    Context,
    PromptGenerator,
    untypedQueryOutputParser,
} from "@hashgraph/hedera-agent-kit";
import { z } from 'zod';
import type { Client } from "@hiero-ledger/sdk";
import { listSaucerSwapPoolsParameters } from "../saucer-swap.zod";
import { SaucerSwapV2ConfigService } from "../service/saucer-swap-v2-config-service";
import { SaucerSwapApiServiceImpl } from "../service/saucer-swap-rest-pools-service";
import {
    DEFAULT_LIST_LIMIT,
    SaucerSwapPoolSummary,
    SaucerSwapSwapRoute,
    SaucerSwapTokenInfo,
    SaucerSwapTokenRegistry,
    formatUsd,
    quoteMetadata,
    withheldToken,
} from "../service/token-registry-service";
import { DEFAULT_PLUGIN_SETTINGS, SaucerSwapPluginSettings } from "../options";
import { SaucerSwapError, logToolError } from "../errors";
import { UNTRUSTED_METADATA_NOTE, formatVerificationStatus } from "../utils";

const listPoolsPrompt = (context: Context = {}) => `
${PromptGenerator.getContextSnippet(context)}

Lists SaucerSwap V2 pools, ranked by USD liquidity.

Given a token, it answers "what can this be swapped for?" — the tokens sharing a pool with it,
with the fee tier of the deepest pool for each. Without a token it lists the busiest pools on
the network.

SaucerSwap V2 routing in this plugin is single-hop, so a swap only works when the two tokens
share a pool. Use this tool before promising a pair, and after a POOL_NOT_FOUND error.

Parameters:
- token (str, optional): Symbol, name, Hedera token id or EVM address to filter by. "HBAR" works.
- limit (number, optional): How many results to return. Defaults to ${DEFAULT_LIST_LIMIT}.
`;

type ListPoolsParams = z.infer<ReturnType<typeof listSaucerSwapPoolsParameters>>;

const renderPool = (pool: SaucerSwapPoolSummary, index: number): string =>
    `${String(index + 1).padStart(2)}. ${formatVerificationStatus(pool.tokenA.verified)} ${quoteMetadata(pool.tokenA.symbol)} (${pool.tokenA.id}) / ` +
    `${formatVerificationStatus(pool.tokenB.verified)} ${quoteMetadata(pool.tokenB.symbol)} (${pool.tokenB.id}) — ${pool.feePercent}% fee — ` +
    `$${formatUsd(pool.liquidityUsd)} liquidity`;

const renderRoute = (route: SaucerSwapSwapRoute, index: number): string =>
    `${String(index + 1).padStart(2)}. ${formatVerificationStatus(route.token.verified)} ` +
    `${quoteMetadata(route.token.symbol)} (name: ${quoteMetadata(route.token.name)}) — ` +
    `id ${route.token.id} — ${route.feePercent}% fee — $${formatUsd(route.liquidityUsd)} liquidity` +
    (route.poolCount > 1 ? ` (${route.poolCount} fee tiers available)` : '');

export const LIST_POOLS_TOOL = "list_saucerswap_pools_tool" as const;

export class ListSaucerSwapPoolsTool extends BaseTool<ListPoolsParams, ListPoolsParams> {
    method = LIST_POOLS_TOOL;
    name = "List Pools (SaucerSwap V2)";
    description: string;
    parameters: ReturnType<typeof listSaucerSwapPoolsParameters>;
    outputParser = untypedQueryOutputParser;

    constructor(
        context: Context,
        private readonly settings: SaucerSwapPluginSettings = DEFAULT_PLUGIN_SETTINGS,
    ) {
        super();
        this.description = listPoolsPrompt(context);
        this.parameters = listSaucerSwapPoolsParameters();
    }

    async normalizeParams(params: ListPoolsParams): Promise<ListPoolsParams> {
        return listSaucerSwapPoolsParameters().parse(params ?? {});
    }

    async coreAction(params: ListPoolsParams, _context: Context, client: Client) {
        const config = new SaucerSwapV2ConfigService(client.ledgerId!);
        const api = new SaucerSwapApiServiceImpl(client.ledgerId!, config.getSaucerSwapApiKey());
        const registry = await SaucerSwapTokenRegistry.load(
            api,
            config.getWrappedHBARTokenId().toString(),
        );
        const network = client.ledgerId!.toString();
        const scope = { includeUnverified: this.settings.allowUnverifiedTokens };

        if (!params.token) {
            const pools = registry.listPools({ limit: params.limit, ...scope });
            const totalPools = registry.countPools(scope);
            const scopeLabel = scope.includeUnverified ? '' : ' verified';
            return {
                raw: { network, totalPools, pools },
                humanMessage: [
                    `Top ${pools.length} of ${totalPools}${scopeLabel} SaucerSwap V2 pools on ${network}, ` +
                    `deepest liquidity first:`,
                    ...pools.map(renderPool),
                    '',
                    UNTRUSTED_METADATA_NOTE,
                ].join('\n'),
            };
        }

        const resolution = registry.resolve(params.token, scope);

        if (resolution.status === 'ambiguous') {
            return {
                raw: { network, status: resolution.status, query: params.token, candidates: resolution.candidates },
                humanMessage: [
                    `"${params.token}" matches ${resolution.candidates.length} tokens on ${network}. ` +
                    `Ask the user which one, then call again with its id:`,
                    ...resolution.candidates.map(
                        (t: SaucerSwapTokenInfo) =>
                            `- ${formatVerificationStatus(t.verified)} ${quoteMetadata(t.symbol)} (name: ${quoteMetadata(t.name)}) — id ${t.id} — $${formatUsd(t.liquidityUsd)} liquidity`,
                    ),
                    '',
                    UNTRUSTED_METADATA_NOTE,
                ].join('\n'),
            };
        }

        if (resolution.status === 'not_found') {
            return {
                raw: { network, status: resolution.status, query: params.token, suggestions: resolution.suggestions },
                humanMessage:
                    `No token with SaucerSwap V2 liquidity on ${network} matches "${params.token}". ` +
                    `Tokens with the deepest liquidity: ` +
                    resolution.suggestions.map(t => `${t.symbol} (${t.id})`).join(', ') + '.',
            };
        }

        const { token } = resolution;

        if (!token.verified && !scope.includeUnverified) {
            return {
                raw: { network, status: 'unverified', token: withheldToken(token), routes: [] },
                humanMessage:
                    `${token.id} is an [UNVERIFIED] token: it has not completed SaucerSwap due diligence, ` +
                    `and this agent is configured to trade verified tokens only. Its symbol, name and ` +
                    `pools are withheld because they are untrusted.`,
            };
        }

        const routes = registry.listRoutesFor(token.id, params.limit, scope);

        if (!routes.length) {
            return {
                raw: { network, token, routes: [] },
                humanMessage:
                    `${token.symbol} (${token.id}) has no SaucerSwap V2 pool on ${network}, so it cannot be swapped.`,
            };
        }

        return {
            raw: { network, token, routes },
            humanMessage: [
                `${formatVerificationStatus(token.verified)} ${quoteMetadata(token.symbol)} (${token.id}) can be swapped directly for ${routes.length} token(s) ` +
                `on ${network}, deepest liquidity first:`,
                ...routes.map(renderRoute),
                '',
                UNTRUSTED_METADATA_NOTE,
                `Anything not listed needs two swaps — this plugin routes single-hop only.`,
            ].join('\n'),
        };
    }

    async shouldSecondaryAction(_coreActionResult: unknown, _context: Context) {
        return false;
    }

    async secondaryAction(_request: unknown, _client: Client, _context: Context) {
        return null;
    }

    async handleError(error: unknown, _context: Context) {
        const desc = 'Failed to list SaucerSwap pools';
        const message =
            error instanceof SaucerSwapError ? `${desc}: ${error.message} (code: ${error.code})`
            : error instanceof Error ? `${desc}: ${error.message}`
            : `${desc}: Unknown error occurred`;
        logToolError(LIST_POOLS_TOOL, message, error);
        return { raw: { error: message }, humanMessage: message };
    }
}

const tool = (context: Context, settings?: SaucerSwapPluginSettings) =>
    new ListSaucerSwapPoolsTool(context, settings);

export default tool;
