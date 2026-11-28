// Permanent alias of the versioned public passport lookup.
import { publicPassportResponse } from "@/lib/verify/passport-response";

export async function GET(req: Request, ctx: { params: Promise<{ passportId: string }> }): Promise<Response> {
  return publicPassportResponse(req, (await ctx.params).passportId);
}
