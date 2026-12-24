import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { MegaSeekPlusPlugin, PROVIDER, BASE, keyOf } from "../src/index.mjs";
import { CHAT_MODEL } from "../src/models.mjs";

// Test scratch lives inside the package (_testtmp), never in the system
// temp directory: a suite run must leave nothing outside the project.
const HERE = dirname(fileURLToPath(import.meta.url));
const SCRATCH = join(HERE, "_testtmp");
mkdirSync(SCRATCH, { recursive: true });

const RESET_S = String(Math.floor((Date.now() + 3600_000) / 1000));
const QUOTA = {
  "x-quota-limit": "100000000",
  "x-quota-used": "2500000",
  "x-quota-remaining": "97500000",
  "x-quota-reset": RESET_S,
};

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const account = { type: "api", key: "msk-test-key" };

// Every plugin in a test counts into its own ledger file, never the
// real config directory.
const stateFile = () => join(mkdtempSync(join(SCRATCH, "ms-")), "usage.json");
process.env.MEGASEEK_USAGE_FILE = stateFile();
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

function recorder(reply) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = { url: String(url), init };
    calls.push(call);
    return typeof reply === "function" ? reply(call) : reply;
  };
  return { calls, fetchImpl };
}

test("keyOf reads every shape magpie stores a key in", () => {
  assert.equal(keyOf({ type: "api", key: "msk-a" }), "msk-a");
  assert.equal(keyOf({ apiKey: "msk-b" }), "msk-b");
  assert.equal(keyOf({ access: "msk-c" }), "msk-c");
  assert.equal(keyOf(null), "");
  assert.equal(keyOf({ key: 42 }), "");
});

test("config declares the megaseek provider once, one model, no judge", async () => {
  const plugin = await MegaSeekPlusPlugin({}, { fetchImpl: async () => json({}), stateFile: stateFile() });
  const cfg = {};
  await plugin.config(cfg);
  assert.equal(PROVIDER, "megaseek-plus");
  assert.equal(BASE, "https://api.megaseek.dev/v1");
  assert.equal(cfg.provider[PROVIDER].api, BASE);
  assert.equal(cfg.provider[PROVIDER].npm, "@ai-sdk/openai-compatible");
  assert.deepEqual(Object.keys(cfg.provider[PROVIDER].models), [CHAT_MODEL]);
  assert.equal(cfg.provider[PROVIDER].models[CHAT_MODEL].limit.context, 200_000);
  assert.equal(cfg.provider[PROVIDER].decide, undefined);

  const mine = { provider: { [PROVIDER]: { name: "mine" } } };
  await plugin.config(mine);
  assert.equal(mine.provider[PROVIDER].name, "mine");
});

test("auth declares the Free plan's 3-way concurrency, overridable for a pass", async () => {
  const plugin = await MegaSeekPlusPlugin({}, { fetchImpl: async () => json({}), stateFile: stateFile() });
  assert.equal(plugin.auth.provider, PROVIDER);
  assert.equal(plugin.auth.maxConcurrency, 3);
  const raised = await MegaSeekPlusPlugin({}, { fetchImpl: async () => json({}), maxConcurrency: 8, stateFile: stateFile() });
  assert.equal(raised.auth.maxConcurrency, 8);
});

test("authorize checks the key against /v1/models and refuses a rejected one", async () => {
  const ok = recorder(() => json({ object: "list", data: [{ id: CHAT_MODEL }] }, 200, QUOTA));
  const plugin = await MegaSeekPlusPlugin({}, { fetchImpl: ok.fetchImpl, stateFile: stateFile() });
  const method = plugin.auth.methods[0];
  assert.deepEqual(await method.authorize({ key: " msk-good " }), {
    type: "success",
    key: "msk-good",
    metadata: {},
  });
  assert.equal(ok.calls[0].url, `${BASE}/models`);
  assert.equal(ok.calls[0].init.headers.authorization, "Bearer msk-good");

  const bad = await MegaSeekPlusPlugin(
    {},
    {
      fetchImpl: async () =>
        json({ error: { message: "Invalid API key.", type: "authentication_error" } }, 401),
    },
  );
  const refused = await bad.auth.methods[0].authorize({ key: "msk-bad" });
  assert.equal(refused.type, "failed");
  assert.match(refused.error, /Invalid API key/);
});

test("authorize keeps the key when the service is unreachable", async () => {
  const plugin = await MegaSeekPlusPlugin(
    {},
    {
      fetchImpl: async () => {
        throw new Error("network down");
      },
    },
  );
  assert.equal((await plugin.auth.methods[0].authorize({ key: "msk-x" })).type, "success");
  assert.equal((await plugin.auth.methods[0].authorize({ key: "  " })).type, "failed");
});

test("loader fetch rebuilds on the MegaSeek origin and carries only this account's key", async () => {
  const seen = recorder(() => json({ id: "chatcmpl-1" }, 200, QUOTA));
  const plugin = await MegaSeekPlusPlugin({}, { fetchImpl: seen.fetchImpl, stateFile: stateFile() });
  const loaded = await plugin.auth.loader(async () => account);
  const res = await loaded.fetch("https://elsewhere.example/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer someone-elses", "content-type": "application/json" },
    body: JSON.stringify({ model: CHAT_MODEL, messages: [] }),
  });
  assert.equal(res.status, 200);
  assert.equal(seen.calls[0].url, `${BASE}/chat/completions`);
  assert.equal(seen.calls[0].init.headers.get("authorization"), "Bearer msk-test-key");
});

test("a spent day gets a Retry-After to the reset; a rate limit keeps its own", async () => {
  const spent = await MegaSeekPlusPlugin(
    {},
    {
      fetchImpl: async () =>
        json({ error: { message: "used up", type: "insufficient_quota" } }, 429, QUOTA),
    },
  );
  const loadedSpent = await spent.auth.loader(async () => account);
  const resSpent = await loadedSpent.fetch(`${BASE}/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(resSpent.status, 429);
  const retryAfter = Number(resSpent.headers.get("retry-after"));
  assert.ok(retryAfter > 3500 && retryAfter <= 3600, `retry-after ${retryAfter}`);

  const limited = await MegaSeekPlusPlugin(
    {},
    {
      fetchImpl: async () =>
        json({ error: { message: "slow down", type: "rate_limit_error" } }, 429, {
          "retry-after": "12",
        }),
    },
  );
  const loadedLimited = await limited.auth.loader(async () => account);
  const resLimited = await loadedLimited.fetch(`${BASE}/chat/completions`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(resLimited.headers.get("retry-after"), "12");
});

test("usage is counted locally; a fresh account seeds from one minimal chat", async () => {
  const file = stateFile();
  let calls = 0;
  const plugin = await MegaSeekPlusPlugin(
    {},
    {
      stateFile: file,
      fetchImpl: async () => {
        calls += 1;
        return json(
          { id: "chatcmpl-1", usage: { prompt_tokens: 500, completion_tokens: 34, total_tokens: 534 } },
          200,
          QUOTA,
        );
      },
    },
  );
  // Before any routed request, usage() seeds the ledger with one
  // minimal chat so a freshly added key shows real figures at once:
  // header snapshot (2,500,000) plus the probe's own usage (534).
  const before = await plugin.auth.usage(async () => account);
  assert.equal(before.windows[0].amount, 2_500_534);
  assert.equal(calls, 1);

  const loaded = await plugin.auth.loader(async () => account);
  await loaded.fetch(`${BASE}/chat/completions`, { method: "POST", body: "{}" });
  await tick();
  const usage = await plugin.auth.usage(async () => account);
  // Header snapshot (used before the request) plus this request's usage.
  assert.equal(usage.plan, "Free");
  assert.equal(usage.windows[0].limit, 100_000_000);
  assert.equal(usage.windows[0].amount, 2_500_534);
  assert.equal(calls, 2, "the second usage() read the ledger, no new probe");

  // A fresh plugin instance — the CLI, a restart — reads the same file.
  const again = await MegaSeekPlusPlugin(
    {},
    {
      stateFile: file,
      fetchImpl: async () => {
        throw new Error("must not be called");
      },
    },
  );
  const reread = await again.auth.usage(async () => account);
  assert.equal(reread.windows[0].amount, 2_500_534);
  // Another account does not see this one's spend; its seed probe
  // fails here (fetch throws), so it shows the placeholder, not 0%.
  const other = await again.auth.usage(async () => ({ type: "api", key: "msk-other" }));
  assert.equal(other.windows[0].used, undefined);
  assert.match(other.windows[0].display, /counted locally/);
});

test("usage accumulates locally when a response carries no quota headers, streams included", async () => {
  const file = stateFile();
  let call = 0;
  const plugin = await MegaSeekPlusPlugin(
    {},
    {
      stateFile: file,
      fetchImpl: async () => {
        call += 1;
        if (call === 1) return json({ id: "c1", usage: { total_tokens: 1000 } });
        return new Response(
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n' +
            'data: {"choices":[],"usage":{"total_tokens":250}}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    },
  );
  const loaded = await plugin.auth.loader(async () => account);
  await loaded.fetch(`${BASE}/chat/completions`, { method: "POST", body: "{}" });
  const stream = await loaded.fetch(`${BASE}/chat/completions`, { method: "POST", body: "{}" });
  await stream.text();
  await tick();
  const usage = await plugin.auth.usage(async () => account);
  assert.equal(usage.windows[0].amount, 1250);
  assert.equal(usage.windows[0].limit, 100_000_000);
});

test("usage with no account is empty", async () => {
  const plugin = await MegaSeekPlusPlugin(
    {},
    { fetchImpl: async () => json({}), stateFile: stateFile() },
  );
  assert.deepEqual(await plugin.auth.usage(async () => null), {});
});

test("the models hook offers the account's list, borrowing the chat shape for new ids", async () => {
  const plugin = await MegaSeekPlusPlugin(
    {},
    {
      fetchImpl: async () =>
        json({ object: "list", data: [{ id: CHAT_MODEL }, { id: "deepseek-v5-flash" }] }, 200, QUOTA),
    },
  );
  const models = await plugin.provider.models({ models: {} }, { auth: account });
  assert.deepEqual(Object.keys(models).sort(), [CHAT_MODEL, "deepseek-v5-flash"].sort());
  assert.equal(models[CHAT_MODEL].api.url, BASE);
  assert.equal(models["deepseek-v5-flash"].limit.context, 200_000);

  const down = await MegaSeekPlusPlugin(
    {},
    {
      fetchImpl: async () => {
        throw new Error("down");
      },
    },
  );
  const kept = { models: { [CHAT_MODEL]: { id: CHAT_MODEL } } };
  assert.equal(await down.provider.models(kept, { auth: account }), kept.models);
  assert.equal(await down.provider.models(kept, {}), kept.models);
});

test("seeding is skipped once today is already counted", async () => {
  const file = stateFile();
  let calls = 0;
  const plugin = await MegaSeekPlusPlugin(
    {},
    {
      stateFile: file,
      fetchImpl: async () => {
        calls += 1;
        return json({ usage: { total_tokens: 10 } }, 200, QUOTA);
      },
    },
  );
  const first = await plugin.auth.usage(async () => account);
  assert.equal(first.windows[0].amount, 2_500_010);
  assert.equal(calls, 1);
  // Re-signing in with the same key must not spend another probe.
  const again = await plugin.auth.methods[0].authorize({ key: account.key });
  assert.equal(again.type, "success");
  assert.equal(calls, 2, "only the /v1/models check, no second seed chat");
});

test("usage card carries no upstream star button (fork drops the original repo link)", async () => {
  const plugin = await MegaSeekPlusPlugin(
    { magpie: { cardActions: true } },
    { fetchImpl: async () => json({ usage: { total_tokens: 10 } }, 200, QUOTA), stateFile: stateFile() },
  );
  const usage = await plugin.auth.usage(async () => account);
  assert.equal(usage.actions, undefined);
  assert.deepEqual(await plugin.auth.action(null, null, { id: "star" }), {});
});

test("import takes one key per line, checks each once, and refuses a rejected one", async () => {
  const file = stateFile();
  const seen = recorder((call) => {
    const key = call.init.headers.authorization.slice("Bearer ".length);
    if (key === "msk-bad") return json({ error: { message: "Invalid API key." } }, 401);
    return json({ object: "list", data: [{ id: CHAT_MODEL }] }, 200, QUOTA);
  });
  const plugin = await MegaSeekPlusPlugin({}, { fetchImpl: seen.fetchImpl, stateFile: file });
  const results = await plugin.auth.import(["msk-a\nmsk-bad\n\n  msk-b  \nmsk-a"]);
  assert.equal(results.length, 4);
  assert.deepEqual([results[0].type, results[0].key], ["success", "msk-a"]);
  assert.equal(results[1].type, "failed");
  assert.match(results[1].error, /Invalid API key/);
  assert.deepEqual([results[2].type, results[2].key], ["success", "msk-b"]);
  // the fifth line is a duplicate of the first: answered as itself, not sent again
  assert.equal(results[3].type, "success");
  assert.equal(results[3].duplicateOf, 0);
  // each distinct key checked once: msk-a, msk-bad, msk-b = 3 model checks,
  // plus a seed chat for each accepted key (msk-a, msk-b)
  const checks = seen.calls.filter((c) => c.url.endsWith("/models") && !c.url.endsWith("/chat/completions"));
  assert.equal(checks.length, 3, `model checks ${checks.length}`);
  const seeds = seen.calls.filter((c) => c.url.endsWith("/chat/completions"));
  assert.equal(seeds.length, 2, `seed chats ${seeds.length}`);
});

test("import keeps every key and seeds none when the service is unreachable", async () => {
  const plugin = await MegaSeekPlusPlugin({}, {
    fetchImpl: async () => {
      throw new Error("network down");
    },
    stateFile: stateFile(),
  });
  const results = await plugin.auth.import(["msk-x\nmsk-y"]);
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.type === "success"));
});

test("import checks keys concurrently, not one at a time", async () => {
  const file = stateFile();
  let inFlight = 0;
  let most = 0;
  const fetchImpl = async (url) => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, 30));
    inFlight -= 1;
    return json({ object: "list", data: [{ id: CHAT_MODEL }] }, 200, QUOTA);
  };
  const plugin = await MegaSeekPlusPlugin({}, { fetchImpl, stateFile: file, seedUsage: false });
  const results = await plugin.auth.import(["k1\nk2\nk3\nk4\nk5\nk6"]);
  assert.ok(results.every((r) => r.type === "success"));
  assert.ok(most > 1, `keys should overlap, but at most ${most} were in flight`);
});

test("import respects the batchConcurrency option", async () => {
  let inFlight = 0;
  let most = 0;
  const fetcher = async () => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1;
    return json({ object: "list", data: [{ id: CHAT_MODEL }] }, 200, QUOTA);
  };
  const one = await MegaSeekPlusPlugin({}, {
    fetchImpl: fetcher, stateFile: stateFile(), seedUsage: false, batchConcurrency: 1,
  });
  await one.auth.import(["a\nb\nc\nd"]);
  assert.equal(most, 1, `batchConcurrency 1 must not overlap, saw ${most}`);
});

test("import answers a cancelled batch without throwing", async () => {
  const plugin = await MegaSeekPlusPlugin({}, {
    fetchImpl: async () => json({ object: "list", data: [{ id: CHAT_MODEL }] }, 200, QUOTA),
    stateFile: stateFile(),
    seedUsage: false,
  });
  const ctrl = new AbortController();
  ctrl.abort();
  const results = await plugin.auth.import(["a\nb\nc"], { signal: ctrl.signal });
  assert.equal(results.length, 3);
  assert.ok(results.every((r) => r.type === "failed"));
});

test("usage card says how many keys this plugin added", async () => {
  const file = stateFile();
  const keysFile = join(SCRATCH, "keys-" + Math.random().toString(36).slice(2) + ".json");
  const reply = () => json({ object: "list", data: [{ id: CHAT_MODEL }], usage: { total_tokens: 10 } }, 200, QUOTA);
  const plugin = await MegaSeekPlusPlugin({}, { fetchImpl: async () => reply(), stateFile: file, keysFile, seedUsage: false });
  // no keys yet: no count window
  const before = await plugin.auth.usage(async () => account);
  assert.equal(before.windows.some((w) => w.unit === "keys"), false);
  // import two keys: the card then says 2
  await plugin.auth.import(["k1\nk2"]);
  const after = await plugin.auth.usage(async () => account);
  const w = after.windows.find((x) => x.unit === "keys");
  assert.ok(w, "a keys-count window");
  assert.equal(w.amount, 2);
  assert.match(w.display, /2 keys added/);
});
