# First governed call with Vercel AI SDK + PassControl

Keep your existing `generateText` call. Point one test agent at PassControl to see a governed result and look up its receipt. This is a Node recipe, not an official Vercel template or a deployable public proxy.

## Install

Requires Node.js 22.12 or newer. From this folder, run `npm ci`. Run `npm test` any time for the offline HTTP fixture; it does not call PassControl or any model.

## Route A: Keyless model demo

Use the PassControl CLI's real gateway demo with a dedicated test agent. This needs a PassControl account and device approval, but no provider API key. The model reply is synthesized; gateway decisions and the signed receipt are real. Your agent needs access to `demo/demo-1` and your gateway must have its demo provider enabled.

First terminal:

```sh
npx passcontrol login
npx passcontrol sidecar
```

Second terminal, from the same directory: run `npx passcontrol env generic` and copy only its `export PASSCONTROL_SIDECAR_API_KEY=...` line into that terminal. Keep the key private. Configure the demo route rather than the generic command's default provider:

```sh
export PASSCONTROL_SIDECAR_BASE_URL=http://127.0.0.1:8788/api/v1/demo
export PASSCONTROL_MODEL=demo-1
npm start
```

Leave the sidecar on loopback. Keep the Passport private key in the CLI; this recipe does not read it. If you already have an important CLI profile, use an isolated test profile rather than replacing your existing setup.

## Route B: One real, scoped model call

In Control Tower, use a dedicated test agent with a single allowed OpenAI-compatible provider/model and an appropriate limit. In the agent's **Setup** tab, get its provider-native base URL, Direct Agent Key and concrete model. A real provider credential has to be in the PassControl workspace's Vault; never put that credential in this project. A real routed call may incur provider charges.

Copy `passcontrol.env.example` to `passcontrol.env` and populate its three variables from Setup. Use a fresh terminal without the sidecar variables from Route A. Run `npm start`. This example is for the OpenAI-compatible Chat Completions shape, not native Anthropic Messages or OpenAI Responses.

The endpoint must be one you trust. Keep credentials server-side. Do not copy the example env file into client-side code or commit your populated local file. If you require per-request Passport proof, use the local sidecar route rather than treating a Direct Agent Key as a Passport.

## What to check

- A successful run prints the model result and the receipt ID if one was returned. Open **Control Tower → Activity → Live calls**, find the call, and open the record. The header alone is not a verified signature.
- Copy the signed receipt from the recorded call, save it locally as `receipt.txt` and run `npm run verify -- receipt.txt`. Add a trusted HTTPS issuer as the second argument only if you operate or explicitly trust that issuer. A signature authenticates the issuer's recorded assertion, not a complete history or a claim that the real provider was called for the demo.
- To test a refusal on your dedicated test setup, choose a model outside its explicit model grant, or suspend only that test agent in Control Tower and rerun. No automatic retries. If suspension prevents Passport authentication before a call is admitted, you may get a generic credential failure and no receipt; the script doesn't label that a budget refusal. If you suspended a test agent, restore its starting state when done.

This recipe sends one request per run and sets no named telemetry. It does not expose a server endpoint or change your deployment.

References: [AI SDK OpenAI-compatible provider](https://ai-sdk.dev/providers/openai-compatible-providers) · [PassControl docs](https://passcontrol.vertias.eu/developers) · [Receipt verifier](https://passcontrol.vertias.eu/verify/receipt)
