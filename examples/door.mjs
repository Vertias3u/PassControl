// Accepts PassControl passports. Run after installing the existing passcontrol package.
import { createServer } from "node:http";
import { verifyAgent } from "passcontrol/verify";

const audience = process.env.DOOR_AUDIENCE ?? "example-door";
const allowedPassport = process.env.ALLOWED_PASSPORT;
createServer(async (req, res) => {
  const token = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
  const identity = await verifyAgent(token, {
    audience,
    maxAgeSeconds: 300,
    revocation: { maxAgeSeconds: 300 },
  });
  // This door's rule: only a passport the operator explicitly allowed may enter.
  const allowed = identity.ok && identity.passport === allowedPassport;
  res.writeHead(allowed ? 200 : 403, { "content-type": "application/json" });
  res.end(JSON.stringify(allowed
    ? { message: "Welcome", notPermission: identity.notPermission }
    : { error: "This door declined the request" }));
}).listen(3001);
