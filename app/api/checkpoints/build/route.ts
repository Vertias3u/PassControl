import { buildCheckpoint } from "@/lib/checkpoints/build";
import { clientIp } from "@/lib/http/client-ip";

export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  const { sealed, status } = await buildCheckpoint(clientIp(request, { trustedOnly: true }));
  return Response.json({ sealed }, { status, headers: { "cache-control": "no-store" } });
}
