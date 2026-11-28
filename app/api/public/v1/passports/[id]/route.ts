import { publicPassportResponse } from "@/lib/verify/passport-response";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return publicPassportResponse(req, (await ctx.params).id);
}
