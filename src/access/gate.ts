import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { QuotaResult } from "./meter.js";
import {
  PAID_RESOURCES,
  stripLiturgicalTextFromJson,
  toolAllowed,
  upgradeMessage,
  type Tier,
} from "./tiers.js";

/** The tier of the signed-in account, and its meter. Absent for raw API-key requests. */
export interface AccessContext {
  tier: Tier;
  /** Counts one call against the account's limits. Always ok for plan tiers. */
  consume(): Promise<QuotaResult>;
}

type Callback = (...params: any[]) => unknown;
type TextContent = { type: string; text?: string; [key: string]: unknown };

/**
 * Puts every tool and resource registered on this server behind the account's tier:
 * calls outside the tier get the Ordo+ message, calls over the limit get the limit
 * message, and free-tier answers lose their liturgical text. Must run before the
 * tools and resources are registered.
 */
export function gateServer(server: McpServer, access: AccessContext): void {
  const registerTool = server.registerTool.bind(server) as (...args: any[]) => unknown;
  const registerResource = server.registerResource.bind(server) as (...args: any[]) => unknown;

  (server as unknown as { registerTool: Callback }).registerTool = (...args: any[]) => {
    const name = String(args[0]);
    const callback = args[args.length - 1] as Callback;
    return registerTool(...args.slice(0, -1), async (...params: any[]) => {
      if (!toolAllowed(access.tier, name)) {
        logUsage(access.tier, name, "upgrade");
        return { content: [{ type: "text", text: upgradeMessage(name) }] };
      }
      const quota = await access.consume();
      if (!quota.ok) {
        logUsage(access.tier, name, `limit-${quota.reason}`);
        return { isError: true, content: [{ type: "text", text: limitMessage(quota.message) }] };
      }
      logUsage(access.tier, name, "ok");
      const result = (await callback(...params)) as { content?: TextContent[] };
      return access.tier === "free" ? stripContent(result, "content") : result;
    });
  };

  (server as unknown as { registerResource: Callback }).registerResource = (...args: any[]) => {
    const name = String(args[0]);
    const callback = args[args.length - 1] as Callback;
    return registerResource(...args.slice(0, -1), async (...params: any[]) => {
      const uri = (params[0] as URL | undefined)?.href ?? name;
      if (access.tier === "free" && PAID_RESOURCES.has(name)) {
        logUsage(access.tier, `resource:${name}`, "upgrade");
        return { contents: [{ uri, mimeType: "text/plain", text: upgradeMessage(name) }] };
      }
      const quota = await access.consume();
      if (!quota.ok) {
        logUsage(access.tier, `resource:${name}`, `limit-${quota.reason}`);
        return { contents: [{ uri, mimeType: "text/plain", text: limitMessage(quota.message) }] };
      }
      logUsage(access.tier, `resource:${name}`, "ok");
      const result = (await callback(...params)) as { contents?: TextContent[] };
      return access.tier === "free" ? stripContent(result, "contents") : result;
    });
  };
}

function limitMessage(message: string): string {
  return `The account reached its usage limit. Tell the user, in their language: "${message}" Do not retry now.`;
}

function stripContent<T>(result: T, field: "content" | "contents"): T {
  const items = (result as Record<string, unknown> | undefined)?.[field];
  if (!Array.isArray(items)) return result;
  return {
    ...(result as Record<string, unknown>),
    [field]: items.map((item: TextContent) =>
      typeof item?.text === "string" ? { ...item, text: stripLiturgicalTextFromJson(item.text) } : item,
    ),
  } as T;
}

/** One line per call, for the usage numbers by tool and tier. No account data. */
function logUsage(tier: Tier, name: string, outcome: string): void {
  console.error(`[usage] tier=${tier} tool=${name} outcome=${outcome}`);
}
