# Cloud-written plugin repairs: direct-to-provider transport

Status: designed, not built. Until it is, a repair written by a cloud model applies by itself only
when it is a narrow, plain edit (below); anything else waits in the plugin's Fix list.

## Why

Cloud models are reached through the Llama Run server (`src/main/llm/cloud.ts` → `/api/v1/...`).
For chat that's fine. For repairs that apply with no prompt it means whoever controls the server
(or a compromised deploy of it) could return code that installs itself on users' machines. The
clean room limits what the *model* reads; it does nothing about who answers.

## Today: the narrow allowlist

`evolvePlugin` passes `narrow: true` for repairs written by a cloud model
(`selfRepair.ts`, `isCloudModel(selectedModel)`), and `changecheck.py check --narrow` then adds
two flags on top of the usual check:

- **calls something new**: any called name the old code never called (a few builtins aside:
  `len`, `str`, `int`, `float`, `bool`, `list`, `dict`, `set`, `tuple`, `isinstance`, `min`,
  `max`, `sorted`, `range`, `enumerate`, `zip`, `any`, `all`, `abs`, `round`, `repr`, `getattr`,
  `hasattr`);
- **changes code near a risky call**: a changed line within 3 lines of any call that runs a
  program, deletes, writes, uses the network, native code or the registry, or evaluates code.

So a cloud repair goes in by itself only if it rearranges what the plugin already calls, away from
anything that reaches outside the process. The 17-fix corpus: 13 of 17 wait with `--narrow`
(`tests/pluginSelfRepair.test.ts`). Local models (Ollama) are unaffected.

## The transport

The app talks to the provider itself; the server only hands out short-lived, narrowly scoped keys.

1. **Mint.** `POST /api/v1/repair/credential` (signed-in user, rate-limited per account and per
   day, same budget as `MAX_REPAIRS_PER_DAY`). Body: `{ provider, model, purpose: "plugin-repair" }`.
   The server checks entitlement, then asks the provider for an ephemeral key:
   - Google Gemini: an ephemeral auth token (Live/GenAI ephemeral tokens) limited to one model,
     `uses: 1`, expiring in 5 minutes, with the request config (system prompt, no tools,
     `responseMimeType: application/json`) locked server-side where the API allows it;
   - providers without ephemeral keys: not eligible; their repairs stay on the allowlist path.

   Response: `{ token, host, model, expiresAt, maxOutputTokens }`.
2. **Pin.** The client accepts only `host` values from a list compiled into the app (e.g.
   `generativelanguage.googleapis.com`) and connects with Node's `https` with
   `checkServerIdentity` pinned to the provider's SPKI set (rotated with app releases, with a
   backup pin). A server that names another host, or a certificate outside the pins, fails closed.
3. **Call.** The client sends the clean-room prompt (`buildRepairContext`) straight to the
   provider with the token. The server never sees the prompt or the reply, so it can't change the
   reply; at worst it can refuse to mint (repairs stop) or mint for a different model (the client
   checks `model` against the user's choice).
4. **Use.** The reply goes through exactly the same path as a local model's: `parseRepairReply`,
   `applyLineEdits`, the static check (split), the live watch, tests mined from earlier calls,
   probation. With the transport in place, `narrow` is dropped for that repair.
5. **Telemetry.** The client reports `{ tokensIn, tokensOut, model }` to the server afterwards for
   billing; the server reconciles with the provider's usage export.

## What's needed

- Server (`llama-run-nextjs`): the mint route, provider credentials in the server's secret store,
  per-account limits, usage reconciliation.
- App: `src/main/llm/direct.ts` (pinned HTTPS client, provider request/response shapes for repairs
  only), `selfRepair.ts` choosing it when the model is a cloud model and a credential can be
  minted, `narrow` only when it can't.
- Tests: a fake provider on a local HTTPS server with a test pin; refusing a wrong host, an expired
  token, a wrong model; the server never receiving the prompt.
