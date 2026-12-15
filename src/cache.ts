import * as vscode from "vscode";
import type { CatalogModel } from "./catalog";

/*
 * Model catalog cache, modelled on pi-cliproxyapi-provider: the last catalog is kept per server URL
 * so models are available immediately at startup, a background refresh updates it, and models that
 * briefly disappear (e.g. upstream 429/503 capacity blips) are retained for a stale window.
 * Only model metadata is stored; never credentials.
 */

export const CACHE_KEY = "proxyhub.modelCache.v1";
/** Same retention as pi-cliproxyapi-provider (DEFAULT_MODEL_STALE_TTL_MS). */
export const STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Background refresh at most this often while a cache is in use. */
export const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

export interface CachedEntry {
    model: CatalogModel;
    lastSeenAt: number;
    staleSince?: number;
}

export interface ModelCache {
    serverUrl: string;
    fromCatalog: boolean;
    fetchedAt: number;
    entries: CachedEntry[];
}

export function entryId(m: CatalogModel): string {
    return (m.slug ?? m.id ?? "").trim();
}

/** Merges a fresh catalog into the previous cache, keeping recently-missing models as stale entries. */
export function mergeCatalog(previous: ModelCache | undefined, serverUrl: string, fresh: readonly CatalogModel[], fromCatalog: boolean, now = Date.now(), staleTtlMs = STALE_TTL_MS): ModelCache {
    const entries: CachedEntry[] = [];
    const seen = new Set<string>();
    for (const model of fresh) {
        const id = entryId(model);
        if (!id || seen.has(id)) {
            continue;
        }
        seen.add(id);
        entries.push({ model, lastSeenAt: now });
    }
    if (previous && previous.serverUrl === serverUrl) {
        for (const prev of previous.entries) {
            const id = entryId(prev.model);
            if (!id || seen.has(id)) {
                continue;
            }
            const staleSince = prev.staleSince ?? now;
            if (now - staleSince < staleTtlMs) {
                seen.add(id);
                entries.push({ ...prev, staleSince });
            }
        }
    }
    return { serverUrl, fromCatalog, fetchedAt: now, entries };
}

/** True when two caches would produce the same model list (ignoring timestamps). */
export function sameModels(a: ModelCache | undefined, b: ModelCache): boolean {
    if (!a || a.serverUrl !== b.serverUrl || a.fromCatalog !== b.fromCatalog || a.entries.length !== b.entries.length) {
        return false;
    }
    return a.entries.every((e, i) => JSON.stringify(e.model) === JSON.stringify(b.entries[i].model));
}

export class ModelCacheStore {
    constructor(private readonly memento: vscode.Memento) {}

    load(serverUrl: string): ModelCache | undefined {
        const cache = this.memento.get<ModelCache>(CACHE_KEY);
        return cache && cache.serverUrl === serverUrl && Array.isArray(cache.entries) ? cache : undefined;
    }

    async save(cache: ModelCache): Promise<void> {
        await this.memento.update(CACHE_KEY, cache);
    }

    async clear(): Promise<void> {
        await this.memento.update(CACHE_KEY, undefined);
    }
}
