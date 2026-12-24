import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import * as http from "node:http";
import * as https from "node:https";

export interface ImportedRecipe {
    title: string;
    description: string;
    ingredients: string;
    steps: string;
    cuisine: string;
}

export class RecipeImportError extends Error {
    constructor(message: string, public status: number) {
        super(message);
    }
}

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 10000;

const blockedAddresses = new BlockList();
[
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
    ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
    ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
    ["224.0.0.0", 4], ["240.0.0.0", 4],
].forEach(([address, prefix]) => blockedAddresses.addSubnet(address as string, prefix as number, "ipv4"));
[
    ["::", 128], ["::1", 128], ["64:ff9b::", 96],
    ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16],
    ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
].forEach(([address, prefix]) => blockedAddresses.addSubnet(address as string, prefix as number, "ipv6"));

function isPublicAddress(address: string, family: number): boolean {
    if (family === 4) return !blockedAddresses.check(address, "ipv4");
    if (family !== 6) return false;

    const firstByte = Number.parseInt(address.split(":")[0].slice(0, 2) || "0", 16);
    return (firstByte & 0xe0) === 0x20 && !blockedAddresses.check(address, "ipv6");
}

function validateUrl(value: string): URL {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new RecipeImportError("Enter a valid webpage URL.", 400);
    }

    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new RecipeImportError("Only public HTTP or HTTPS webpage URLs are supported.", 400);
    }
    if (url.port && !((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443"))) {
        throw new RecipeImportError("Webpage URLs must use the standard HTTP or HTTPS port.", 400);
    }
    if (url.hostname === "localhost" || url.hostname.endsWith(".localhost") || url.hostname.endsWith(".local")) {
        throw new RecipeImportError("The URL must point to a public webpage.", 400);
    }
    url.hash = "";
    return url;
}

async function getPublicAddresses(hostname: string): Promise<Array<{ address: string; family: number }>> {
    const normalizedHostname = hostname.replace(/^\[|\]$/g, "");
    try {
        const family = isIP(normalizedHostname);
        const addresses = family
            ? [{ address: normalizedHostname, family }]
            : await lookup(normalizedHostname, { all: true, verbatim: true });

        if (addresses.length === 0 || addresses.some(({ address, family }) => !isPublicAddress(address, family))) {
            throw new RecipeImportError("The URL must point to a public webpage.", 400);
        }
        return addresses;
    } catch (error) {
        if (error instanceof RecipeImportError) throw error;
        throw new RecipeImportError("The webpage could not be reached.", 502);
    }
}

async function fetchHtml(url: URL, redirects = 0): Promise<string> {
    const addresses = await getPublicAddresses(url.hostname);
    const address = addresses[0];
    const transport = url.protocol === "https:" ? https : http;

    return new Promise((resolve, reject) => {
        const request = transport.request(url, {
            method: "GET",
            headers: {
                Accept: "text/html,application/xhtml+xml",
                "User-Agent": "RecipeBook recipe importer",
            },
            lookup: (_hostname, options, callback) => {
                if (options.all) {
                    callback(null, [address]);
                } else {
                    callback(null, address.address, address.family);
                }
            },
        }, (response) => {
            const status = response.statusCode ?? 0;
            const location = response.headers.location;
            if (status >= 300 && status < 400 && location) {
                response.resume();
                if (redirects >= MAX_REDIRECTS) {
                    reject(new RecipeImportError("The webpage redirected too many times.", 502));
                    return;
                }
                let redirectedUrl: URL;
                try {
                    redirectedUrl = validateUrl(new URL(location, url).toString());
                } catch (error) {
                    reject(error);
                    return;
                }
                fetchHtml(redirectedUrl, redirects + 1).then(resolve, reject);
                return;
            }

            if (status !== 200) {
                response.resume();
                reject(new RecipeImportError(`The webpage returned HTTP ${status}.`, 502));
                return;
            }

            const contentType = response.headers["content-type"] ?? "";
            if (!/^(text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType)) {
                response.resume();
                reject(new RecipeImportError("The URL did not return an HTML webpage.", 502));
                return;
            }

            const chunks: Buffer[] = [];
            let size = 0;
            response.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > MAX_HTML_BYTES) {
                    response.destroy();
                    reject(new RecipeImportError("The webpage is too large to import.", 502));
                    return;
                }
                chunks.push(chunk);
            });
            response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
            response.on("error", reject);
        });

        request.setTimeout(REQUEST_TIMEOUT_MS, () => {
            request.destroy(new RecipeImportError("The webpage request timed out.", 504));
        });
        request.on("error", reject);
        request.end();
    });
}

function isRecipeType(type: unknown): boolean {
    const types = Array.isArray(type) ? type : [type];
    return types.some(value => typeof value === "string" && /(?:^|[/#])Recipe$/i.test(value));
}

function findRecipe(value: unknown): Record<string, unknown> | null {
    if (Array.isArray(value)) {
        for (const item of value) {
            const recipe = findRecipe(item);
            if (recipe) return recipe;
        }
        return null;
    }
    if (!value || typeof value !== "object") return null;

    const object = value as Record<string, unknown>;
    if (isRecipeType(object["@type"])) return object;
    return findRecipe(object["@graph"]);
}

function findText(value: unknown): string {
    if (typeof value === "string") return value.trim();
    if (typeof value === "number") return String(value);
    if (Array.isArray(value)) return value.map(findText).filter(Boolean).join("\n");
    if (value && typeof value === "object") {
        const object = value as Record<string, unknown>;
        return findText(object.text ?? object.name ?? object.itemListElement);
    }
    return "";
}

export function extractRecipeFromHtml(html: string): ImportedRecipe | null {
    const scripts = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi);
    for (const [, attributes, content] of scripts) {
        const type = attributes.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        if (!type || (type[1] ?? type[2] ?? type[3]).split(";")[0].trim().toLowerCase() !== "application/ld+json") continue;

        try {
            const recipe = findRecipe(JSON.parse(content.trim()));
            if (!recipe) continue;

            return {
                title: findText(recipe.name),
                description: findText(recipe.description),
                ingredients: findText(recipe.recipeIngredient),
                steps: findText(recipe.recipeInstructions),
                cuisine: findText(recipe.recipeCuisine),
            };
        } catch {
            continue;
        }
    }
    return null;
}

export async function importRecipeFromUrl(value: string): Promise<ImportedRecipe | null> {
    const url = validateUrl(value);
    const html = await fetchHtml(url);
    return extractRecipeFromHtml(html);
}
