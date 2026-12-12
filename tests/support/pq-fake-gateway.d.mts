import type { IncomingMessage, ServerResponse } from "node:http";
import type { PassCertClaims } from "../../cli/pq-core.mjs";
import type { PassStore } from "../../cli/pq-visa-client.mjs";

interface ChallengeClaims {
  pass_id: string;
  passport_id: string;
  purpose: string;
  ts: number;
  nonce: string;
  key_storage?: unknown;
}

interface GatewayOptions {
  passportId?: string;
  liveClock?: boolean;
  visa?: string;
  door?: { id: string; hash?: string };
  upstream?: (request: Request) => Response | undefined | Promise<Response | undefined>;
  onChallenge?: (request: Request, claims: ChallengeClaims, signed: { payload: string; signature: string }) =>
    Response | undefined | Promise<Response | undefined>;
}

interface FakeGateway {
  now: number;
  registrations: PassCertClaims[];
  logins: string[];
  delegations: string[];
  calls: { method: string; pid: string }[];
  registrationFailure: null | (() => Response);
  loginFailure: null | (() => Response | undefined);
  requestFailure: null | (() => Response | undefined);
  revokePass(pid: string): void;
  transport: typeof fetch;
}

export function pqPassport(seed?: Uint8Array): { passportId: string; passportSecret: string };
export function memoryPassStore(): PassStore;
export function fakeGateway(options?: GatewayOptions): FakeGateway;
export function isPqAuthRequest(input: string | Request | IncomingMessage): boolean;
export function nodePqAuth(options?: GatewayOptions, gateway?: FakeGateway):
  (req: IncomingMessage, res: ServerResponse, body?: string) => boolean;
