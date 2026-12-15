/** One entry of the `proxyhub.customTokenLimits` setting. */
export interface TokenLimitRule {
    pattern: string;
    maxInputTokens?: string | number;
    maxOutputTokens?: string | number;
}

/** Parses token counts like `32000`, `32k`, `1.5m`, `1M`. Returns undefined for empty or invalid input. */
export function parseTokenCount(value: string | number | undefined): number | undefined {
    if (typeof value === "number") {
        return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
    }
    if (typeof value !== "string") {
        return undefined;
    }
    const m = /^\s*(\d+(?:\.\d+)?)\s*([km])?\s*$/i.exec(value.replace(/[_,]/g, ""));
    if (!m) {
        return undefined;
    }
    const n = parseFloat(m[1]);
    const unit = m[2]?.toLowerCase();
    const result = Math.floor(unit === "m" ? n * 1_000_000 : unit === "k" ? n * 1_000 : n);
    return result > 0 ? result : undefined;
}

function globToRegExp(glob: string): RegExp {
    const escaped = glob
        .trim()
        .split("*")
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
    return new RegExp(`^${escaped}$`, "i");
}

/**
 * Tests a rule pattern against a model. Patterns are `<modelId>` or `<provider>::<modelId>`, with `*` wildcards.
 * The provider half is matched against `owned_by` when the server reports it, and ignored otherwise
 * (CLIProxyAPI's rich catalog does not include `owned_by`).
 */
export function patternMatches(pattern: string, modelId: string, ownedBy?: string): boolean {
    const sep = pattern.indexOf("::");
    if (sep < 0) {
        return globToRegExp(pattern).test(modelId);
    }
    const providerPart = pattern.slice(0, sep);
    const idPart = pattern.slice(sep + 2);
    if (!globToRegExp(idPart).test(modelId)) {
        return false;
    }
    return !ownedBy || globToRegExp(providerPart).test(ownedBy);
}

/** Returns the first matching rule's limits (rules are ordered). */
export function findTokenLimits(rules: readonly TokenLimitRule[] | undefined, modelId: string, ownedBy?: string): { maxInputTokens?: number; maxOutputTokens?: number } | undefined {
    for (const rule of rules ?? []) {
        if (rule && typeof rule.pattern === "string" && rule.pattern.trim() && patternMatches(rule.pattern, modelId, ownedBy)) {
            return { maxInputTokens: parseTokenCount(rule.maxInputTokens), maxOutputTokens: parseTokenCount(rule.maxOutputTokens) };
        }
    }
    return undefined;
}
