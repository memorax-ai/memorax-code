import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryTurnCoordinator } from "../../dist/memory/turn-coordinator.js";

test("memory turn coordinator isolates identical client turn keys", () => {
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback() {
      return { accepted: true };
    },
    now: () => 100,
    cleanupIntervalMs: 60_000,
  });
  try {
    coordinator.recordTurnStart(turnStart("codex"));
    coordinator.recordTurnStart(turnStart("claude-code"));
    coordinator.recordTurnStart(turnStart("opencode"));

    assert.equal(coordinator.size(), 3);
    assert.equal(coordinator.size("codex"), 1);
    assert.equal(coordinator.size("claude-code"), 1);
    assert.equal(coordinator.size("opencode"), 1);
    assert.equal(coordinator.getTurn(turnKey("codex"))?.client, "codex");
    assert.equal(coordinator.discardTurn(turnKey("codex"), "interrupted"), true);
    assert.equal(coordinator.getTurn(turnKey("codex")), undefined);
    assert.equal(coordinator.getTurn(turnKey("claude-code"))?.client, "claude-code");
    assert.equal(coordinator.getTurn(turnKey("opencode"))?.client, "opencode");
  } finally {
    coordinator.close();
  }
});

for (const [client, memoryObservabilitySource] of [
  ["codex", "codex_hook_writeback"],
  ["claude-code", "claude_hook_writeback"],
]) {
  test(`memory turn coordinator preserves materialized ${client} content and pinned scope`, async () => {
    const writebacks = [];
    const coordinator = createMemoryTurnCoordinator({
      automaticWriteback(options) {
        writebacks.push(options);
        return { accepted: true };
      },
      cleanupIntervalMs: 60_000,
    });
    const scope = repositoryScope("repo-a");
    const userText = `Materialized ${client} prompt.`;
    const assistantText = `Materialized ${client} answer.`;
    try {
      coordinator.recordTurnStart(turnStart(client, scope));
      const metadata = coordinator.getTurn(turnKey(client));
      const result = await coordinator.completeMaterializedTurn({
        key: turnKey(client),
        metadata,
        resolveRepositoryMemory: async () => configuredMemory(scope),
        userText,
        assistantText,
        writeback: {
          client,
          sessionKey: "shared-session",
          memoryObservabilitySource,
        },
      });

      assert.deepEqual(result, {
        scheduled: true,
        metadataDisposition: "consumed",
      });
      assert.equal(coordinator.getTurn(turnKey(client)), undefined);
      assert.equal(writebacks.length, 1);
      assert.equal(writebacks[0].userText, userText);
      assert.equal(writebacks[0].assistantText, assistantText);
      assert.equal(writebacks[0].repositoryScope, scope);
      assert.equal(writebacks[0].memoryObservabilitySource, memoryObservabilitySource);
      assert.equal(writebacks[0].client, client);
    } finally {
      coordinator.close();
    }
  });
}

test("memory turn coordinator uses repaired Git scope after a degraded turn start", async () => {
  const writebacks = [];
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback(options) {
      writebacks.push(options);
      return { accepted: true };
    },
    cleanupIntervalMs: 60_000,
  });
  const degradedScope = {
    ...repositoryScope("quant"),
    fallbackReason: "git_metadata_invalid",
  };
  const gitScope = {
    ...repositoryScope("quant"),
    repositoryKey: "git-key:quant",
    identitySource: "origin-remote",
    scopeKind: "git-repository",
  };
  try {
    coordinator.recordTurnStart(turnStart("codex", degradedScope));
    const result = await coordinator.completeMaterializedTurn({
      key: turnKey("codex"),
      metadata: coordinator.getTurn(turnKey("codex")),
      resolveRepositoryMemory: async () => configuredMemory(gitScope),
      userText: "Repair the repository metadata.",
      assistantText: "The repository metadata is repaired.",
      writeback: { client: "codex", sessionKey: "shared-session" },
    });

    assert.deepEqual(result, {
      scheduled: true,
      metadataDisposition: "consumed",
    });
    assert.equal(writebacks.length, 1);
    assert.strictEqual(writebacks[0].repositoryScope, gitScope);
  } finally {
    coordinator.close();
  }
});

test("memory turn coordinator preserves scope failures and expiration", async () => {
  let now = 100;
  let resolutions = 0;
  const writebacks = [];
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback(options) {
      writebacks.push(options);
      return { accepted: true };
    },
    now: () => now,
    ttlMs: 10,
    cleanupIntervalMs: 60_000,
  });
  try {
    coordinator.recordTurnStart({
      ...turnStart("codex"),
      createdAt: now,
      repositoryMemory: { ok: false, reason: "config_missing", error: "missing config" },
    });
    const failed = await coordinator.completeMaterializedTurn({
      key: turnKey("codex"),
      metadata: coordinator.getTurn(turnKey("codex")),
      resolveRepositoryMemory: async () => {
        resolutions += 1;
        return configuredMemory(repositoryScope("repo-a"));
      },
      userText: "Unavailable scope.",
      assistantText: "Must not write.",
      writeback: { client: "codex", sessionKey: "shared-session" },
    });
    assert.deepEqual(failed, {
      scheduled: false,
      reason: "config_missing",
      metadataDisposition: "retained",
    });
    assert.equal(resolutions, 0);
    assert.equal(writebacks.length, 0);
    assert.notEqual(coordinator.getTurn(turnKey("codex")), undefined);

    coordinator.recordTurnStart(turnStart("codex"));
    const mismatched = await coordinator.completeMaterializedTurn({
      key: turnKey("codex"),
      metadata: coordinator.getTurn(turnKey("codex")),
      resolveRepositoryMemory: async () => {
        resolutions += 1;
        return configuredMemory(repositoryScope("repo-b"));
      },
      userText: "Pinned scope.",
      assistantText: "Must remain in repo A.",
      writeback: { client: "codex", sessionKey: "shared-session" },
    });
    assert.deepEqual(mismatched, {
      scheduled: false,
      reason: "workspace_scope_mismatch",
      metadataDisposition: "retained",
    });
    assert.equal(resolutions, 1);
    assert.equal(writebacks.length, 0);
    assert.notEqual(coordinator.getTurn(turnKey("codex")), undefined);

    coordinator.recordTurnStart({
      ...turnStart("codex"),
      createdAt: now,
    });
    now += 11;
    coordinator.pruneExpired();
    assert.equal(coordinator.size(), 0);
  } finally {
    coordinator.close();
  }
});

test("memory turn coordinator retains metadata when automatic enqueue rejects", async () => {
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback() {
      return { accepted: false, reason: "disabled" };
    },
    cleanupIntervalMs: 60_000,
  });
  const scope = repositoryScope("repo-a");
  try {
    coordinator.recordTurnStart(turnStart("codex", scope));
    const metadata = coordinator.getTurn(turnKey("codex"));
    const result = await coordinator.completeMaterializedTurn({
      key: turnKey("codex"),
      metadata,
      resolveRepositoryMemory: async () => configuredMemory(scope),
      userText: "Materialized rollout prompt.",
      assistantText: "Materialized rollout answer.",
      writeback: { client: "codex", sessionKey: "shared-session" },
    });

    assert.deepEqual(result, {
      scheduled: false,
      reason: "disabled",
      metadataDisposition: "retained",
    });
    assert.strictEqual(coordinator.getTurn(turnKey("codex")), metadata);
  } finally {
    coordinator.close();
  }
});

test("memory turn coordinator reports accepted late materialization without cached metadata", async () => {
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback() {
      return { accepted: true };
    },
    cleanupIntervalMs: 60_000,
  });
  const scope = repositoryScope("repo-a");
  try {
    const result = await coordinator.completeMaterializedTurn({
      key: turnKey("codex"),
      resolveRepositoryMemory: async () => configuredMemory(scope),
      userText: "Late materialized rollout prompt.",
      assistantText: "Late materialized rollout answer.",
      writeback: { client: "codex", sessionKey: "shared-session" },
    });

    assert.deepEqual(result, {
      scheduled: true,
      metadataDisposition: "absent",
    });
  } finally {
    coordinator.close();
  }
});

test("memory turn coordinator rejects metadata from another turn key", async () => {
  let resolutions = 0;
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback() {
      return { accepted: true };
    },
    now: () => 100,
    cleanupIntervalMs: 60_000,
  });
  try {
    coordinator.recordTurnStart(turnStart("codex"));
    const foreign = coordinator.recordTurnStart(turnStart("claude-code"));
    const result = await coordinator.completeMaterializedTurn({
      key: turnKey("codex"),
      metadata: foreign,
      resolveRepositoryMemory: async () => {
        resolutions += 1;
        return configuredMemory(repositoryScope("repo-a"));
      },
      userText: "Mismatched metadata prompt.",
      assistantText: "Mismatched metadata answer.",
      writeback: { client: "codex", sessionKey: "shared-session" },
    });

    assert.deepEqual(result, {
      scheduled: false,
      reason: "turn_metadata_mismatch",
      metadataDisposition: "retained",
    });
    assert.equal(resolutions, 0);
    assert.equal(coordinator.size(), 2);
  } finally {
    coordinator.close();
  }
});

test("memory turn coordinator keeps delimiter-containing turn identities distinct", async () => {
  const writebacks = [];
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback(options) {
      writebacks.push(options);
      return { accepted: true };
    },
    now: () => 100,
    cleanupIntervalMs: 60_000,
  });
  const scope = repositoryScope("repo-a");
  const firstKey = {
    client: "codex",
    sessionId: "s:a",
    clientTurnId: "t",
  };
  const secondKey = {
    client: "codex",
    sessionId: "s",
    clientTurnId: "a:t",
  };
  try {
    const first = coordinator.recordTurnStart({
      ...turnStart("codex", scope),
      ...firstKey,
    });
    const second = coordinator.recordTurnStart({
      ...turnStart("codex", scope),
      ...secondKey,
    });

    assert.equal(coordinator.size(), 2);
    assert.strictEqual(coordinator.getTurn(firstKey), first);
    assert.strictEqual(coordinator.getTurn(secondKey), second);

    const result = await coordinator.completeMaterializedTurn({
      key: secondKey,
      metadata: first,
      resolveRepositoryMemory: async () => configuredMemory(scope),
      userText: "Mismatched delimiter metadata prompt.",
      assistantText: "Must not write.",
      writeback: { client: "codex", sessionKey: "s" },
    });

    assert.deepEqual(result, {
      scheduled: false,
      reason: "turn_metadata_mismatch",
      metadataDisposition: "retained",
    });
    assert.equal(writebacks.length, 0);
    assert.strictEqual(coordinator.getTurn(firstKey), first);
    assert.strictEqual(coordinator.getTurn(secondKey), second);
  } finally {
    coordinator.close();
  }
});

test("memory turn coordinator never consumes replacement metadata after async resolution", async () => {
  let resolveRepositoryMemory;
  const repositoryMemory = new Promise((resolve) => {
    resolveRepositoryMemory = resolve;
  });
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback() {
      return { accepted: true };
    },
    cleanupIntervalMs: 60_000,
  });
  const initialScope = repositoryScope("repo-a");
  try {
    const initial = coordinator.recordTurnStart(turnStart("codex", initialScope));
    const completion = coordinator.completeMaterializedTurn({
      key: turnKey("codex"),
      metadata: initial,
      resolveRepositoryMemory: async () => await repositoryMemory,
      userText: "Initial rollout prompt.",
      assistantText: "Initial rollout answer.",
      writeback: { client: "codex", sessionKey: "shared-session" },
    });
    const replacement = coordinator.recordTurnStart({
      ...turnStart("codex", repositoryScope("repo-b")),
      createdAt: 200,
    });
    resolveRepositoryMemory(configuredMemory(initialScope));

    assert.deepEqual(await completion, {
      scheduled: true,
      metadataDisposition: "retained",
    });
    assert.strictEqual(coordinator.getTurn(turnKey("codex")), replacement);
  } finally {
    coordinator.close();
  }
});

test("turn coordination attaches archive data to QA enqueue and follows its acceptance", async (t) => {
  for (const outcome of ["accept", "disabled", "throw"]) {
    await t.test(outcome, async () => {
      const writebacks = [];
      const coordinator = createMemoryTurnCoordinator({
        automaticWriteback(input) {
          writebacks.push(input);
          if (outcome === "throw") throw new Error("private failure must not escape");
          return outcome === "accept" ? { accepted: true } : { accepted: false, reason: outcome };
        },
      });
      try {
        const scope = repositoryScope("repo-a");
        const metadata = coordinator.recordTurnStart(turnStart("codex", scope));
        const codingTurn = { client: "codex", sessionId: "shared-session", turnId: "shared-turn" };
        const result = await coordinator.completeMaterializedTurn({
          key: turnKey("codex"), metadata,
          resolveRepositoryMemory: async () => configuredMemory(scope),
          userText: "Review the upload boundary.", assistantText: "The upload boundary is reviewed.",
          codingTurn,
          writeback: { client: "codex", sessionKey: "shared-session" },
        });
        assert.deepEqual(result, outcome === "accept"
          ? { scheduled: true, metadataDisposition: "consumed" }
          : { scheduled: false, reason: outcome === "throw" ? "decision_error" : outcome, metadataDisposition: "retained" });
        assert.equal(writebacks.length, 1);
        assert.strictEqual(writebacks[0].codingTurn, codingTurn);
        assert.strictEqual(writebacks[0].repositoryScope, scope);
        assert.equal(coordinator.getTurn(turnKey("codex")), outcome === "accept" ? undefined : metadata);
      } finally { coordinator.close(); }
    });
  }
});

test("turn coordination never attaches coding data from a different client, session or Turn", async () => {
  const writebacks = [];
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback(input) {
      writebacks.push(input);
      return { accepted: true };
    },
  });
  const scope = repositoryScope("repo-a");
  try {
    for (const mismatch of [{ client: "claude-code" }, { sessionId: "foreign-session" }, { turnId: "foreign-turn" }]) {
      const metadata = coordinator.recordTurnStart(turnStart("codex", scope));
      assert.deepEqual(await coordinator.completeMaterializedTurn({
        key: turnKey("codex"), metadata,
        resolveRepositoryMemory: async () => configuredMemory(scope),
        userText: "Keep the matching QA.", assistantText: "Foreign archive data is omitted.",
        codingTurn: { client: "codex", sessionId: "shared-session", turnId: "shared-turn", ...mismatch },
        writeback: { client: "codex", sessionKey: "shared-session" },
      }), { scheduled: true, metadataDisposition: "consumed" });
    }
    assert.equal(writebacks.length, 3);
    assert.ok(writebacks.every((input) => !("codingTurn" in input)));
  } finally { coordinator.close(); }
});

test("turn coordination preserves Claude start metadata while checking native archive UUID", async () => {
  const scope = repositoryScope("repo-a");
  const writebacks = [];
  const coordinator = createMemoryTurnCoordinator({
    automaticWriteback: (input) => { writebacks.push(input); return { accepted: true }; },
  });
  try {
    for (const client of ["claude-code", "codex"]) {
      for (const turnId of ["native-user-uuid", "wrong-native-uuid"]) {
        const metadata = coordinator.recordTurnStart(turnStart(client, scope));
        const codingTurn = { client, sessionId: "shared-session", turnId };
        assert.deepEqual(await coordinator.completeMaterializedTurn({
          key: turnKey(client), metadata, nativeTurnId: "native-user-uuid", codingTurn,
          resolveRepositoryMemory: async () => configuredMemory(scope),
          userText: "A verified native prompt.", assistantText: "A verified native answer.",
          writeback: { client, sessionKey: "shared-session" },
        }), { scheduled: true, metadataDisposition: "consumed" });
        const accepted = writebacks.at(-1);
        assert.strictEqual(accepted.codingTurn, client === "claude-code" && turnId === "native-user-uuid" ? codingTurn : undefined);
        assert.equal("nativeTurnId" in accepted, false);
        assert.equal(coordinator.getTurn(turnKey(client)), undefined);
      }
    }
  } finally { coordinator.close(); }
});

for (const reason of ["interrupted", "rolled_back", "superseded"]) {
  test(`memory turn coordinator handles ${reason} while resolving a completed Turn's scope`, async (t) => {
    const scope = repositoryScope("repo-a");
    const enqueue = t.mock.fn(() => ({ accepted: true }));
    const materialize = t.mock.fn();
    const coordinator = createMemoryTurnCoordinator({ automaticWriteback: enqueue, onTurnMaterialized: materialize });
    t.after(() => coordinator.close());
    const key = turnKey("codex");
    const metadata = coordinator.recordTurnStart(turnStart("codex", scope));
    let releaseScope;
    const resolveRepositoryMemory = t.mock.fn(() => new Promise((resolve) => { releaseScope = resolve; }));
    const completion = coordinator.completeMaterializedTurn({
      key, metadata, resolveRepositoryMemory,
      userText: "Materialized prompt.", assistantText: "Materialized answer.",
      writeback: { client: key.client, sessionKey: key.sessionId },
    });
    assert.equal(resolveRepositoryMemory.mock.callCount(), 1);
    assert.equal(coordinator.discardTurn(key, reason), true);
    releaseScope(configuredMemory(scope));

    const superseded = reason === "superseded";
    assert.deepEqual(await completion, superseded
      ? { scheduled: true, metadataDisposition: "absent" }
      : { scheduled: false, reason, metadataDisposition: "absent" });
    assert.equal(materialize.mock.callCount(), superseded ? 1 : 0);
    assert.equal(enqueue.mock.callCount(), superseded ? 1 : 0);
  });
}

test("memory turn coordinator rejects late completions before scope lookup within its discard limit", async (t) => {
  const enqueue = t.mock.fn(() => ({ accepted: true }));
  const resolveRepositoryMemory = t.mock.fn(async () => configuredMemory(repositoryScope("repo-a")));
  const coordinator = createMemoryTurnCoordinator({ automaticWriteback: enqueue, maxEntries: 2 });
  t.after(() => coordinator.close());
  const first = turnKey("codex");
  const second = turnKey("claude-code");
  const third = turnKey("trae");
  // An explicit outcome is authoritative even after its cached metadata expires.
  coordinator.discardTurn(first, "interrupted");
  coordinator.discardTurn(second, "rolled_back");
  coordinator.discardTurn(third, "interrupted");
  const complete = (key) => coordinator.completeMaterializedTurn({
    key, resolveRepositoryMemory,
    userText: "Late prompt.", assistantText: "Late response.",
    writeback: { client: key.client, sessionKey: key.sessionId },
  });
  assert.deepEqual(await complete(second), { scheduled: false, reason: "rolled_back", metadataDisposition: "absent" });
  assert.deepEqual(await complete(third), { scheduled: false, reason: "interrupted", metadataDisposition: "absent" });
  assert.equal(resolveRepositoryMemory.mock.callCount(), 0);
  assert.equal(enqueue.mock.callCount(), 0);
  assert.deepEqual(await complete(first), { scheduled: true, metadataDisposition: "absent" });
  assert.equal(enqueue.mock.callCount(), 1);
});

function turnStart(client, scope = repositoryScope("repo-a")) {
  return {
    ...turnKey(client),
    cwd: "/workspace/repo-a",
    createdAt: 100,
    repositoryMemory: configuredMemory(scope),
  };
}

function turnKey(client) {
  return {
    client,
    sessionId: "shared-session",
    clientTurnId: "shared-turn",
  };
}

function configuredMemory(scope) {
  return { ok: true, memory: { config: {}, scope } };
}

function repositoryScope(repositorySlug) {
  return {
    schemaVersion: "workspace-memory-scope.v1",
    baseUserId: "user-1",
    effectiveUserId: `user-1@${repositorySlug}`,
    repositoryKey: `key:${repositorySlug}`,
    repositorySlug,
    repositoryName: repositorySlug,
    identitySource: "workspace-directory",
    scopeKind: "local-directory",
    boundWorkspaceRoot: `/workspace/${repositorySlug}`,
  };
}
