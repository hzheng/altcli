import { expect, test } from "vitest";
import { paneRequest, sendAction, type PaneAction, type PaneRequestInput } from "./pane-actions";
import { parseStart } from "./workflow-validation";
const base: PaneRequestInput = { action: "send", requestId: "11111111-1111-4111-8111-111111111111", groupId: "g", groupRevision: 3, registrations: { codex: "r1", claude: "r2" },
  agentId: "codex", policy: "peer", text: " Do the task. ", branch: { branch: "task/x", head: "a".repeat(40) }, automatic: true, turnLimit: 20, pauseOnObjection: true, reviewBase: "b".repeat(40) };
const request = (action: PaneAction, more: Partial<PaneRequestInput> = {}) => paneRequest({ ...base, action, ...more });

test("pasted list separators become terminal-safe whitespace in instructions and relay notes", () => {
  const text = "1\tOne\u20282\tTwo";
  for (const action of ["send", "send_stage_relay", "send_commit"] as const)
    expect(request(action, { text }).body).toMatchObject({ text: "1 One\n2 Two" });
  expect(request("send_commit_relay", { reviewNote: text }).body).toMatchObject({ reviewNote: "1 One\n2 Two" });
});

test("After send maps to plain Send, work without relay, and work with relay", () => {
  expect(sendAction({ action: "nothing", relay: false })).toBe("send");
  for (const relay of [false, true]) {
    const action = relay ? "send_commit_relay" : "send_commit";
    expect(sendAction({ action: "commit", relay })).toBe(action);
    expect(sendAction({ action: "squash", head: base.branch.head, relay })).toBe(action);
  }
  const send = request("send");
  expect(send).toEqual({ path: "instructions", body: { requestId: base.requestId, groupId: "g", groupRevision: 3, registrations: base.registrations, agentId: "codex", text: "Do the task.", policy: "peer", replaceDraft: true, confirmReady: true } });
  expect(request("send_commit")).toMatchObject({ path: "implementation", body: { kind: "work", text: "Do the task.", handoff: false, autoContinue: false, agentId: "codex", branch: base.branch } });
  expect(request("send_commit_relay")).toMatchObject({ path: "implementation", body: { kind: "work", handoff: true, autoContinue: true, pauseOnObjection: true } });
});
test("Stage relay uses the existing branch-bound staging contract without committed-work fields", () => {
  expect(sendAction({ action: "nothing", relay: true })).toBe("send_stage_relay");
  const registrations = { codex: "22222222-2222-4222-8222-222222222222", claude: "33333333-3333-4333-8333-333333333333" };
  const stage = request("send_stage_relay", { branch: { branch: "main", head: base.branch.head, newBranch: "task/unused" }, logPath: "log.jsonl", reviewNote: "unused", registrations });
  expect(stage).toEqual({ path: "commands", body: { requestId: base.requestId, agentId: "codex", pairId: "g", groupRevision: 3, kind: "instruction", text: "Do the task.", handoff: true,
    stage: { branch: "main", head: base.branch.head }, autoContinue: true, turnLimit: 20, registrations, replaceDraft: true, confirmReady: true } });
  expect(parseStart(stage.body)).toEqual(stage.body);
  expect(request("send_stage_relay", { automatic: false }).body).toMatchObject({ handoff: true, autoContinue: false });
});
test("Stage-relay review starts a review of uncommitted changes with optional context and no images", () => {
  const registrations = { codex: "22222222-2222-4222-8222-222222222222", claude: "33333333-3333-4333-8333-333333333333" };
  const review = request("stage_review", { agentId: "claude", text: "  ", branch: { branch: "main", head: base.branch.head }, registrations, attachments: ["image-1"], automatic: false, turnLimit: 7 });
  expect(review).toEqual({ path: "commands", body: { requestId: base.requestId, agentId: "claude", pairId: "g", groupRevision: 3, kind: "relay", handoff: false,
    stage: { branch: "main", head: base.branch.head }, autoContinue: false, turnLimit: 7, registrations, replaceDraft: true, confirmReady: true } });
  expect(parseStart(review.body)).toEqual(review.body);
  expect(request("stage_review", { branch: { branch: "main", head: base.branch.head }, registrations }).body).toMatchObject({ kind: "relay", text: "Do the task.", handoff: false });
});
test("new work never carries a review baseline; snapshot relay and review do", () => {
  for (const action of ["send_commit", "send_commit_relay"] as const) expect(request(action).body).not.toHaveProperty("reviewBase");
  expect(request("commit").body).not.toHaveProperty("reviewBase");
  expect(request("commit_relay").body).toMatchObject({ kind: "commit", handoff: true, reviewBase: "b".repeat(40) });
  expect(request("relay", { agentId: "claude" }).body).toMatchObject({ kind: "review", handoff: true, agentId: "claude", reviewBase: "b".repeat(40) });
});
test("only the initial work or snapshot can carry the explicit replacement, without a separate review range", () => {
  const squashLast = { parent: "c".repeat(40), confirm: true as const };
  for (const action of ["send_commit", "send_commit_relay", "commit", "commit_relay"] as const) {
    const body = request(action, { squashLast }).body;
    expect(body).toMatchObject({ squashLast, branch: base.branch }); expect(body).not.toHaveProperty("reviewBase");
  }
  for (const action of ["send", "relay", "send_stage_relay", "stage_review"] as const)
    expect(request(action, { squashLast }).body).not.toHaveProperty("squashLast");
});
test("committed work and snapshots carry the confirmed existing changes; Send, Stage relay and reviews never do", () => {
  const existingChanges = "d".repeat(64);
  for (const action of ["send_commit", "send_commit_relay", "commit", "commit_relay"] as const)
    expect(request(action, { existingChanges }).body).toMatchObject({ existingChanges });
  for (const action of ["send", "relay", "send_stage_relay", "stage_review"] as const)
    expect(request(action, { existingChanges }).body).not.toHaveProperty("existingChanges");
  expect(request("send_commit").body).not.toHaveProperty("existingChanges");
});
test("plain Commit stops, omits empty text, and only relays can continue automatically", () => {
  const commit = request("commit", { text: "  " }).body;
  expect(commit).toMatchObject({ kind: "commit", handoff: false, autoContinue: false }); expect(commit).not.toHaveProperty("text");
  expect(request("commit_relay", { automatic: false }).body).toMatchObject({ autoContinue: false });
});
test("solo never continues or pauses on objections, and only worker/reviewer names a worker", () => {
  expect(request("send_commit", { policy: "solo" }).body).toMatchObject({ policy: "solo", autoContinue: false, pauseOnObjection: false });
  expect(request("send", { policy: "worker_reviewer", workerId: "codex" }).body).toMatchObject({ workerId: "codex" });
  expect(request("send_commit").body).not.toHaveProperty("workerId");
  expect(request("commit", { logPath: "docs/log.jsonl" }).body).toMatchObject({ logPath: "docs/log.jsonl" });
  expect(request("commit").body).not.toHaveProperty("logPath");
});
test("a relay note rides with relays to a peer only, trimmed, never with plain sends, commits or clean reviews", () => {
  expect(request("send_commit_relay", { reviewNote: "  look at retries " }).body).toMatchObject({ reviewNote: "look at retries" });
  expect(request("commit_relay", { text: "", reviewNote: "context for the peer" }).body).toMatchObject({ kind: "commit", reviewNote: "context for the peer" });
  expect(request("commit_relay", { text: "", reviewNote: "context for the peer" }).body).not.toHaveProperty("text");
  for (const action of ["send", "send_commit", "commit"] as const) expect(request(action, { reviewNote: "dropped" }).body).not.toHaveProperty("reviewNote");
  expect(request("relay", { agentId: "claude", reviewNote: "dropped" }).body).not.toHaveProperty("reviewNote");
  expect(request("send_commit_relay", { reviewNote: "   " }).body).not.toHaveProperty("reviewNote");
});
test("images travel only with plain Send and new committed work, and every request passes its strict parser", async () => {
  const { parseStandalone, parseImplementation } = await import("./implementation-validation");
  const ids = ["22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
  const send = request("send", { attachments: ids, registrations: { codex: base.requestId } });
  expect(send.body).toMatchObject({ attachments: ids }); expect(parseStandalone(send.body)).toEqual(send.body);
  for (const action of ["send_commit", "send_commit_relay"] as const) {
    const work = request(action, { attachments: ids, registrations: { codex: base.requestId } });
    expect(work.body).toMatchObject({ kind: "work", attachments: ids }); expect(parseImplementation(work.body)).toEqual(work.body);
  }
  for (const action of ["send_stage_relay", "commit", "commit_relay", "relay"] as const) expect(request(action, { attachments: ids }).body).not.toHaveProperty("attachments");
  expect(request("send", { attachments: [] }).body).not.toHaveProperty("attachments");
});
