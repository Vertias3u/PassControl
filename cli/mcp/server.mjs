import { createDoorSigningPath } from "./door-signing.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { PACKAGE_VERSION, PROVIDERS } from "../config.mjs";
import { budgetLines } from "../budget-format.mjs";
import { createGatewayClient } from "./gateway.mjs";

const messageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string().min(1),
});

const usageSchema = z.record(z.string(), z.unknown());
const modelSchema = z.object({
  provider: z.string(),
  model: z.string(),
});

function toolError(error) {
  return {
    content: [
      {
        type: "text",
        text: error instanceof Error ? error.message : String(error),
      },
    ],
    isError: true,
  };
}

export function createMcpServer(options) {
  const signDoorRequest = createDoorSigningPath(options);
  const gateway = createGatewayClient(options);
  const server = new McpServer(
    { name: "passcontrol", version: PACKAGE_VERSION },
    {
      instructions:
        "Use chat for governed model calls through PassControl. Every chat call is subject to the configured passport's scope, budget, and kill switches.",
    }
  );

  server.registerTool(
    "chat",
    {
      title: "Governed model chat",
      description:
        "Call a supported model through the PassControl gateway. The provider key stays in the gateway; passport scope, budget, and kill switches apply.",
      inputSchema: {
        provider: z.enum(PROVIDERS),
        model: z.string().min(1),
        messages: z.array(messageSchema).min(1),
        max_tokens: z.number().int().positive().optional(),
        temperature: z.number().min(0).max(2).optional(),
      },
      outputSchema: {
        text: z.string(),
        usage: usageSchema.optional(),
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const result = await gateway.chat(input);
        const structuredContent = {
          text: result.text,
          ...(result.usage ? { usage: result.usage } : {}),
        };
        return {
          content: [{ type: "text", text: result.text }],
          structuredContent,
        };
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "list_models",
    {
      title: "List scoped models",
      description:
        "List provider/model patterns in the gateway-issued scope for the configured passport.",
      outputSchema: { models: z.array(modelSchema) },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const structuredContent = { models: await gateway.listModels() };
        return {
          content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
          structuredContent,
        };
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "budget",
    {
      title: "Budget and limits",
      description:
        "Read this agent's own spending and token limits: what is used, what is left, and when a daily or monthly limit resets. Check it before an expensive call; a cheaper model may fit where this one would be refused.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const self = await gateway.self();
        return {
          content: [{ type: "text", text: budgetLines(self).join("\n") }],
          structuredContent: self,
        };
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.registerTool(
    "sign_door_request",
    {
      title: "Sign a mandate door request",
      description: "Check the public mandate and sign a request for a named door. Works with subscription agents. Returns a request for the door to check and execute; does not send it or move money. commit true signs the intent for the door to count once.",
      inputSchema: {
        targetUri: z.string().url(), method: z.enum(["GET","POST","PUT","PATCH","DELETE","HEAD","OPTIONS"]),
        act:z.enum(["read","create","buy","send_message","sign_up"]),
        amount:z.object({value:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),currency:z.string().regex(/^[A-Z]{3}$/)}).optional(),
        commit:z.boolean(), body:z.string().max(32768).optional(),
      },
      annotations:{destructiveHint:false,idempotentHint:false,openWorldHint:true},
    },
    async input=>{
      try { const result=await signDoorRequest(input);return {content:[{type:"text",text:JSON.stringify(result)}],structuredContent:result}; }
      catch(error){return toolError(error);}
    }
  );
  return server;
}

export async function startMcpServer(options) {
  const server = createMcpServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}
