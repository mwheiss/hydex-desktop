"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const { ConversationService } = require("./runtime/service.js");
const { ApiError, atomicJson } = require("./runtime/common.js");
const { normalize, retrieve, conversationState, projectRecord } = require("./runtime/normalize.js");
const { tools, dispatch, validate } = require("./runtime/tools.js");
const { listen, connect } = require("./runtime/ipc.js");
const { jsonLines, send } = require("./runtime/wire.js");
const { PREFIX, RendererBackend, nativeApproval, install: installDesktop } = require("./runtime/desktop.js");
const { installRenderer, installPreload } = require("./renderer.js");
const patch = require("./patch.js");
const { CONTEXT, MockBackend, tree, message, clone } = require("./fixtures/backend.js");

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hydex-conversation-test-"));
  const backend = options.backend ?? new MockBackend();
  const approvals = [];
  const service = new ConversationService({ backend, directory: path.join(directory, "journal"),
    settings: { mutationsEnabled: true, minDelayMs: 0, ...options.settings },
    approve: options.approve ?? (async (p, meta) => { approvals.push({ plan: p, meta }); return true; }),
    sleep: options.sleep ?? (async () => {}), clock: options.clock,
  });
  t.after(async () => { await service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { directory, backend, service, approvals };
}
async function finish(service, job_id) {
  await service.running.get(job_id)?.completion;
  return service.jobStatus({ context: CONTEXT, job_id });
}
const op = (type, rest = {}) => ({ type, conversation_id: "c1", reason: "Organize the test fixture", ...rest });
async function preview(service, operations) { return service.preview({ context: CONTEXT, plan: { operations } }); }
async function execute(service, plan, extra = {}) {
  return service.execute({ context: CONTEXT, plan_id: plan.plan_id, approval: "request-native", ...extra });
}
const code = expected => e => e.code === expected;

test("mapping normalization retains roles, tool activity, summaries, attachments, metadata and unknown fields", () => {
  const raw = tree(), copy = clone(raw);
  const active = normalize([raw]);
  assert.deepEqual(active.messages.map(m => m.kind), ["user_message", "reasoning_summary", "tool_call", "tool_result", "assistant_reply"]);
  assert.equal(active.messages[1].visible, false);
  assert.equal(active.messages[1].model, "fixture-model");
  assert.match(active.messages[1].reasoning.interpretation, /not complete private/);
  assert.deepEqual(active.messages.at(-1).opaque_reasoning_fields, ["encrypted_reasoning"]);
  assert.equal(active.messages.at(-1).attachments[0].id, "file-fixture");
  assert.equal(active.messages.at(-1).citations[0].url, "https://example.test/source");
  assert.equal(normalize([raw], { branch: "all" }).messages.at(-1).content.unknown.keep, true);
  assert.deepEqual(raw, copy);
});
test("alternate branch follows current_node instead of first child", () => {
  const raw = tree(); raw.current_node = "alternate";
  assert.deepEqual(normalize([raw]).messages.map(m => m.id), ["user", "alternate"]);
});
test("null root is retained and tree cycles, missing nodes and unknown schemas fail explicitly", () => {
  assert.equal(normalize([tree()]).nodes[0].id, "root");
  const missing = tree(); delete missing.mapping.summary;
  assert.throws(() => normalize([missing]), code("INCOMPLETE_CONVERSATION"));
  const cycle = tree(); cycle.mapping.alternate.parent = "alternate";
  assert.throws(() => normalize([cycle], { branch: "all" }), e => ["UNSUPPORTED_FORMAT", "INCOMPLETE_CONVERSATION"].includes(e.code));
  assert.throws(() => normalize([{ id: "c1", unknown: [] }]), code("UNSUPPORTED_FORMAT"));
});
test("raw retrieval preserves backend fields while redacting credentials and signed capabilities", async () => {
  const raw = tree(); raw.access_token = "secret"; raw.credentials = { refreshToken: "refresh" };
  raw.mapping.reply.message.metadata.url = "https://example.test/asset?token=private&name=plot";
  const result = await retrieve(async () => raw, "c1", { mode: "raw" });
  assert.deepEqual(result.pages[0].unknown_top_level, raw.unknown_top_level);
  assert.equal(result.pages[0].mapping.reply.message.metadata.encrypted_reasoning, "opaque-byte-string");
  assert.equal(result.pages[0].access_token, "[redacted]");
  assert.equal(result.pages[0].credentials.refreshToken, "[redacted]");
  assert.equal(JSON.stringify(result).includes("token=private"), false);
  assert.equal(result.redactions.length, 3);
  assert.equal(raw.access_token, "secret");
});
test("ordered pages retrieve older and newer boundaries, preserve raw pages and deduplicate overlaps", async () => {
  const m1 = message("a", "user", "text", { parts: ["a"] }), m2 = message("b", "assistant", "text", { parts: ["b"] }), m3 = message("c", "tool", "execution_output", { text: "c" });
  const first = { conversation_id: "c1", title: "Ordered", messages: [m2], page_info: { has_previous_page: true, has_next_page: true, start_cursor: "b", end_cursor: "b" } };
  const older = { messages: [m1, m2], page_info: { has_previous_page: false, has_next_page: true, end_cursor: "b" } };
  const newer = { messages: [m2, m3], page_info: { has_previous_page: true, has_next_page: false, start_cursor: "b" } };
  const calls = [];
  const result = await retrieve(async (_id, page) => { calls.push(page); return page ? page.direction === "older" ? older : newer : first; }, "c1");
  assert.equal(result.complete, true); assert.equal(result.page_count, 3);
  assert.equal(result.conversation.title, "Ordered");
  assert.deepEqual(result.conversation.messages.map(m => m.id), ["a", "b", "c"]);
  assert.deepEqual(calls.map(p => p?.direction ?? "initial"), ["initial", "older", "newer"]);
  assert.equal(result.conversation.nodes[1].parent, null);
  assert.equal(result.conversation.nodes[1].relationships_supplied, false);
  assert.throws(() => normalize([first], { branch: "all" }), code("BRANCHES_UNAVAILABLE"));
});
test("missing pagination boundaries, stalled cursors, unsupported directions and disagreeing pages never claim completion", async () => {
  const raw = { id: "c1", messages: [message("a", "user", "text", { parts: ["x"] })] };
  await assert.rejects(retrieve(async () => raw, "c1"), code("UNSUPPORTED_FORMAT"));
  assert.equal((await retrieve(async () => raw, "c1", { mode: "raw" })).complete, false);
  const paged = { ...raw, page_info: { has_previous_page: true, has_next_page: false, start_cursor: "a" } };
  await assert.rejects(retrieve(async () => paged, "c1"), code("INCOMPLETE_CONVERSATION"));
  const unsupported = async (_id, page) => { if (page) throw new ApiError("UNSUPPORTED_PAGINATION", "No verified page contract."); return paged; };
  await assert.rejects(retrieve(unsupported, "c1"), code("UNSUPPORTED_PAGINATION"));
  assert.equal((await retrieve(unsupported, "c1", { mode: "raw" })).complete, false);
  const other = clone(raw); other.messages[0].content.parts = ["changed"];
  assert.throws(() => normalize([raw, other]), code("CONCURRENT_UPDATE"));
});
test("mutation state rejects missing membership and conflicts rather than treating them as unassigned", () => {
  const raw = tree(); delete raw.gizmo_id;
  assert.throws(() => conversationState(raw), code("UNSUPPORTED_FORMAT"));
  raw.gizmo_id = null; raw.project_id = "g-p-one";
  assert.throws(() => conversationState(raw), code("UNSUPPORTED_FORMAT"));
});
test("Codex and Work origins are excluded from inventory, raw reads and mutation state", async () => {
  const {inventoryItem} = require("./runtime/normalize.js");
  for (const origin of ["codex", "tpp"]) {
    const raw = {...tree(), conversation_origin: origin};
    assert.equal(inventoryItem({id: "foreign", title: "Foreign", conversation_origin: origin}), null);
    assert.throws(() => conversationState(raw), code("RESOURCE_SCOPE_MISMATCH"));
    assert.throws(() => normalize([raw]), code("RESOURCE_SCOPE_MISMATCH"));
    for (const mode of ["raw", "normalized"]) {
      await assert.rejects(retrieve(async () => raw, "c1", {mode}), code("RESOURCE_SCOPE_MISMATCH"));
      const first = {...tree(), page_info: {has_previous_page: true, has_next_page: false, start_cursor: "older"}};
      await assert.rejects(retrieve(async (_id, page) => page ? raw : first, "c1", {mode}), code("RESOURCE_SCOPE_MISMATCH"));
    }
  }
});
test("inventory includes archives and every Project page beyond sidebar visibility; metadata scans do not fetch bodies", async t => {
  const { service, backend } = fixture(t);
  const first = await service.listConversations({ context: CONTEXT });
  assert.equal(first.status, "running");
  const done = await finish(service, first.inventory_job_id);
  assert.equal(done.status, "completed");
  const all = await service.listConversations({ context: CONTEXT });
  assert.equal(all.items.length, 12); assert.equal(all.items.find(i => i.id === "c3").archived, true);
  assert.equal(all.completeness, "unknown");
  assert.equal(backend.calls.some(c => c.operation === "conversation"), false);
  assert.equal(backend.calls.filter(c => c.operation === "project_conversations" && c.args.id === "g-p-one").length, 5);
  assert.equal((await service.inventoryStatus({ context: CONTEXT })).sources_exhausted, true);
  const projectList = await service.listProjects({ context: CONTEXT });
  assert.equal(projectList.items[0].membership.known_count, 9);
  assert.equal(projectList.items[0].membership.sources_exhausted, true);
});
test("Project reads and full inventory respect native endpoint page limits", async t => {
  const {service, backend} = fixture(t);
  const original = backend.call.bind(backend);
  backend.call = async (operation, args, context) => {
    if (operation === "projects" && args.limit > 20 || operation === "project_conversations" && args.limit > 50) {
      throw new ApiError("BACKEND_ERROR", "Native endpoint rejected the page limit", {status: 422});
    }
    return original(operation, args, context);
  };
  assert.ok((await service.listProjects({context: CONTEXT})).items.length > 0);
  assert.ok((await service.listProjects({context: CONTEXT, limit: 100})).items.length > 0);
  const first = await service.listConversations({context: CONTEXT});
  assert.equal((await finish(service, first.inventory_job_id)).status, "completed");
  const result = await service.listConversations({context: CONTEXT});
  assert.equal(result.items.length, 12);
  assert.equal((await service.inventoryStatus({context: CONTEXT})).sources_exhausted, true);
});
test("history follows the backend page boundary when a nonterminal page is short", async t => {
  const {service, backend} = fixture(t);
  const original = backend.call.bind(backend), offsets = [];
  backend.call = async (operation, args, context) => {
    if (operation !== "list" || args.archived) return original(operation, args, context);
    offsets.push(args.offset);
    if (args.offset === 0) return {offset: 0, limit: 3, total: 4, items: [{id: "short-one", title: "One"}, {id: "short-two", title: "Two"}]};
    assert.equal(args.offset, 3);
    return {offset: 3, limit: 3, total: 4, items: [{id: "short-last", title: "Last"}]};
  };
  const first = await service.listConversations({context: CONTEXT});
  assert.equal((await finish(service, first.inventory_job_id)).status, "completed");
  const result = await service.listConversations({context: CONTEXT});
  assert.deepEqual(offsets, [0, 3]);
  assert.ok(result.items.some(item => item.id === "short-last"));
  assert.equal(result.completeness, "unknown");
});
test("inventory/search cursors bind account, filter and revision and incremental sync scans every source", async t => {
  const { service } = fixture(t);
  const first = await service.listConversations({ context: CONTEXT }); await finish(service, first.inventory_job_id);
  const a = await service.listConversations({ context: CONTEXT, limit: 3 });
  const b = await service.listConversations({ context: CONTEXT, limit: 3, cursor: a.next_cursor });
  assert.equal(new Set([...a.items, ...b.items].map(x => x.id)).size, 6);
  await assert.rejects(service.listConversations({ context: CONTEXT, cursor: a.next_cursor, query: "changed" }), code("INVALID_CURSOR"));
  await assert.rejects(service.listConversations({ context: CONTEXT, cursor: a.next_cursor.slice(0, -1) + "x" }), code("INVALID_CURSOR"));
  assert.throws(() => service.decodeCursor(a.next_cursor, { ...CONTEXT, user_id: "other" }, "inventory"), code("CONTEXT_CHANGED"));
  const filtered = await service.listConversations({ context: CONTEXT, query: "c12", updated_since: "2020-01-01T00:00:00Z" });
  assert.deepEqual(filtered.items.map(x => x.id), ["c12"]);
  assert.match(filtered.incremental, /full metadata scan/);
});
test("incomplete inventory and rate-limited scopes remain explicit, never empty success", async t => {
  const { service, backend } = fixture(t);
  backend.hook = async operation => operation === "project_conversations" ? { items: [], cursor: "stalled" } : undefined;
  const started = await service.listConversations({ context: CONTEXT });
  assert.equal((await finish(service, started.inventory_job_id)).status, "paused");
  assert.equal((await service.inventoryStatus({ context: CONTEXT })).completeness, "unknown");
});
test("Project pagination uses scoped cursors and treats unknown sharing as shared", async t => {
  const { service } = fixture(t);
  const first = await service.listProjects({ context: CONTEXT });
  assert.equal(first.items.length, 2);
  assert.equal((await service.listProjects({ context: CONTEXT, cursor: first.next_cursor })).items[0].shared, true);
  assert.equal(projectRecord({ gizmo: { id: "g-p-unknown", display: { name: "Unknown" } } }).shared, true);
});
test("reads work with mutations disabled and direct mutation tools only create previews", async t => {
  const { service, backend } = fixture(t, { settings: { mutationsEnabled: false } });
  const result = await dispatch(service, "chatgpt_rename_conversation", { context: CONTEXT, id: "c1", title: "New", reason: "Test" });
  assert.ok(result.plan_id); assert.equal(backend.mutations.length, 0);
  await assert.rejects(execute(service, result), code("MUTATIONS_DISABLED"));
  assert.equal((await service.getConversation({ context: CONTEXT, id: "c1" })).complete, true);
});
test("model assertions cannot grant approval; a rejected native prompt leaves the backend unchanged", async t => {
  const { service, backend } = fixture(t, { approve: async () => false });
  const plan = await preview(service, [op("rename", { title: "New" })]);
  await assert.rejects(execute(service, plan, { approval: true }), code("APPROVAL_REQUIRED"));
  await assert.rejects(execute(service, plan), code("APPROVAL_DENIED"));
  assert.equal(backend.mutations.length, 0);
});
test("batch approval binds exact multi-operation state; mutation verification and undo restore original metadata", async t => {
  const { service, backend, approvals } = fixture(t);
  const before = conversationState(backend.records.get("c1"));
  const plan = await preview(service, [op("rename", { title: "New" }), op("move", { project_id: "g-p-two" }), op("archive", { archived: true })]);
  assert.equal(plan.operations[1].expected_before.title, "New");
  const run = await execute(service, plan), job = await finish(service, run.job_id);
  assert.equal(job.status, "completed"); assert.equal(job.entries.length, 3);
  assert.equal(approvals.length, 1); assert.equal(approvals[0].plan.hash, plan.hash);
  assert.deepEqual(conversationState(backend.records.get("c1")), { title: "New", project_id: "g-p-two", archived: true });
  await assert.rejects(execute(service, plan), code("PLAN_USED"));
  const undo = await service.undo({ context: CONTEXT, job_id: job.id, approval: "request-native" });
  const undone = await finish(service, undo.job_id);
  assert.equal(undone.status, "completed"); assert.equal(undone.kind, "undo");
  assert.deepEqual(conversationState(backend.records.get("c1")), before);
  assert.equal(approvals.length, 2); assert.equal(approvals[1].meta.kind, "undo");
  assert.equal(service.journal.job(job.id).entries.every(e => e.undone_by === undone.id), true);
});
test("plan tampering, account changes and concurrent user edits are rejected before mutation", async t => {
  const { service, backend } = fixture(t);
  const plan = await preview(service, [op("rename", { title: "New" })]);
  backend.records.get("c1").title = "User edit";
  await assert.rejects(execute(service, plan), code("CONCURRENT_UPDATE"));
  backend.records.get("c1").title = "Conversation c1";
  const saved = service.journal.plan(plan.plan_id); saved.operations[0].title = "Tampered";
  atomicJson(service.journal.file("plan", plan.plan_id), saved);
  await assert.rejects(execute(service, plan), code("PLAN_INTEGRITY"));
  backend.context.workspace_id = "different";
  await assert.rejects(service.getConversation({ context: CONTEXT, id: "c1" }), code("CONTEXT_CHANGED"));
  assert.equal(backend.mutations.length, 0);
});
test("an account change during approval or during a response invalidates execution", async t => {
  const backend = new MockBackend();
  const { service } = fixture(t, { backend, approve: async () => { backend.context.user_id = "other"; return true; } });
  const plan = await preview(service, [op("rename", { title: "New" })]);
  await assert.rejects(execute(service, plan), code("CONTEXT_CHANGED"));
  assert.equal(backend.mutations.length, 0);
});
test("sharing changes invalidate a plan and shared moves require the distinct feature setting", async t => {
  const { service, backend } = fixture(t);
  const shared = await preview(service, [op("move", { project_id: "g-p-shared" })]);
  await assert.rejects(execute(service, shared), code("SHARED_PROJECT_DISABLED"));
  const privatePlan = await preview(service, [op("move", { project_id: "g-p-two" })]);
  backend.projectRecords.get("g-p-two").gizmo.share_recipient = "workspace";
  await assert.rejects(execute(service, privatePlan), code("PROJECT_CHANGED"));
  assert.equal(backend.mutations.length, 0);
});
test("read rate limits honor Retry-After while mutations stop and require a freshly approved resume", async t => {
  let clock = Date.now();
  const { service, backend, approvals } = fixture(t, { clock: () => clock, sleep: async ms => { clock += ms; } });
  const plan = await preview(service, [op("rename", { title: "New" })]);
  let limited = true;
  backend.hook = async operation => { if (operation === "rename" && limited) throw new ApiError("RATE_LIMITED", "Wait.", { retry_at_ms: clock + 60000 }); };
  const run = await execute(service, plan), job = await finish(service, run.job_id);
  assert.equal(job.status, "paused"); assert.equal(job.entries[0].status, "failed");
  assert.equal(backend.mutations.length, 0);
  await assert.rejects(execute(service, plan, { resume_job_id: job.id }), code("PACING_WAIT"));
  limited = false; clock += 61000;
  const resumed = await execute(service, plan, { resume_job_id: job.id });
  assert.equal((await finish(service, resumed.job_id)).status, "completed");
  assert.equal(backend.mutations.length, 1); assert.equal(approvals.length, 2);
});
test("a lost mutation response is journaled uncertain and reconciled without repeating the mutation", async t => {
  const { service, backend } = fixture(t);
  const plan = await preview(service, [op("rename", { title: "New" }), op("archive", { archived: true })]);
  let lost = true;
  backend.hook = async (operation, args) => { if (operation === "rename" && lost) { lost = false; backend.records.get(args.id).title = args.title; backend.mutations.push({ operation, args }); throw new ApiError("NATIVE_TIMEOUT", "Lost response."); } };
  const run = await execute(service, plan), job = await finish(service, run.job_id);
  assert.equal(job.entries[0].status, "uncertain"); assert.equal(job.entries[1].status, "pending");
  const resumed = await execute(service, plan, { resume_job_id: job.id });
  assert.equal((await finish(service, resumed.job_id)).status, "completed");
  assert.equal(backend.mutations.filter(m => m.operation === "rename").length, 1);
});
test("an unresolved uncertain request is never blindly repeated; partial completion remains durable", async t => {
  const { service, backend } = fixture(t);
  const plan = await preview(service, [op("rename", { title: "New" }), op("archive", { archived: true })]);
  backend.hook = async operation => { if (operation === "archive") throw new ApiError("BACKEND_ERROR", "Connection failed."); };
  const run = await execute(service, plan), job = await finish(service, run.job_id);
  assert.equal(job.entries[0].status, "verified"); assert.equal(job.entries[1].status, "uncertain");
  backend.hook = null;
  const resumed = await execute(service, plan, { resume_job_id: job.id });
  assert.equal((await finish(service, resumed.job_id)).error.code, "UNCERTAIN_MUTATION");
  assert.equal(backend.mutations.length, 1);
  assert.equal(fs.statSync(service.journal.file("job", job.id)).mode & 0o777, 0o600);
});
test("Project creation is verified, name conflicts stop execution and undo never deletes Projects", async t => {
  const { service, backend } = fixture(t);
  await assert.rejects(preview(service, [{ type: "create_project", name: "Research", reason: "Duplicate" }]), code("PROJECT_CONFLICT"));
  const plan = await preview(service, [{ type: "create_project", name: "New Project", reason: "New topic" }]);
  const run = await execute(service, plan), job = await finish(service, run.job_id);
  assert.equal(job.status, "completed"); assert.ok(job.entries[0].created_project_id);
  const undo = await service.undo({ context: CONTEXT, job_id: job.id, approval: "request-native" });
  assert.equal(undo.status, "nothing_to_undo"); assert.equal(undo.retained_projects.length, 1);
  assert.equal(backend.projectRecords.size, 4);
});
test("undo detects intervening edits and cannot overwrite them", async t => {
  const { service, backend } = fixture(t);
  const plan = await preview(service, [op("rename", { title: "New" })]);
  const run = await execute(service, plan); await finish(service, run.job_id);
  backend.records.get("c1").title = "Later user edit";
  await assert.rejects(service.undo({ context: CONTEXT, job_id: run.job_id, approval: "request-native" }), code("CONCURRENT_UPDATE"));
  assert.equal(backend.records.get("c1").title, "Later user edit");
});
test("interrupted intents recover from disk without losing previous state", async t => {
  const { service, directory, backend } = fixture(t);
  const plan = await preview(service, [op("rename", { title: "New" })]);
  const job = service.journal.newJob(CONTEXT, "execute", { plan_id: plan.plan_id, plan_hash: plan.hash,
    entries: [{ status: "intent", before: conversationState(backend.records.get("c1")) }] });
  const recovered = new ConversationService({ backend, directory: path.join(directory, "journal"), settings: { mutationsEnabled: true, minDelayMs: 0 }, approve: async () => true });
  assert.equal(recovered.journal.job(job.id).status, "interrupted");
  backend.records.get("c1").title = "New";
  const resumed = await execute(recovered, plan, { resume_job_id: job.id });
  assert.equal((await finish(recovered, resumed.job_id)).status, "completed");
  assert.equal(backend.mutations.length, 0); await recovered.close();
});
test("tool schemas reject arbitrary JavaScript, unscoped calls, unknown fields and deletion", async t => {
  const { service } = fixture(t);
  await assert.rejects(dispatch(service, "chatgpt_eval", { code: "1+1" }), code("TOOL_UNAVAILABLE"));
  await assert.rejects(dispatch(service, "chatgpt_get_conversation", { id: "c1" }), code("INVALID_ARGUMENT"));
  await assert.rejects(dispatch(service, "chatgpt_get_status", { url: "https://attacker.test" }), code("INVALID_ARGUMENT"));
  await assert.rejects(preview(service, [op("delete")]), code("OPERATION_UNAVAILABLE"));
  assert.equal(tools.length, 17); assert.equal(tools.some(t => /delete|eval|request$/.test(t.name)), false);
});
test("completeness is confirmed only when all backend source totals agree", async t => {
  const { service, backend } = fixture(t);
  backend.hook = async (operation, args) => {
    if (operation === "projects") return { items: [...backend.projectRecords.values()].map(p => ({ gizmo: clone(p), conversations: [] })), cursor: null, total: backend.projectRecords.size };
    if (operation === "project_conversations") {
      const members = [...backend.records.values()].filter(r => r.gizmo_id === args.id);
      return { items: members.map(r => ({ id: r.conversation_id, title: r.title, is_archived: r.is_archived, gizmo_id: r.gizmo_id, update_time: r.update_time })), cursor: null, total: members.length };
    }
  };
  const started = await service.listConversations({ context: CONTEXT }); await finish(service, started.inventory_job_id);
  assert.equal((await service.inventoryStatus({ context: CONTEXT })).completeness, "confirmed_complete");
});
test("cancellation stops between mutations while retaining a verified in-flight operation", async t => {
  const { service, backend } = fixture(t);
  const plan = await preview(service, [op("rename", { title: "New" }), op("archive", { archived: true })]);
  let announce, release;
  const called = new Promise(r => { announce = r; }), gate = new Promise(r => { release = r; });
  backend.hook = async operation => { if (operation === "rename") { announce(); await gate; } };
  const job = await execute(service, plan); await called;
  await service.cancel({ context: CONTEXT, job_id: job.job_id }); release();
  const stopped = await finish(service, job.job_id);
  assert.equal(stopped.status, "cancelled"); assert.equal(stopped.entries[0].status, "verified");
  assert.equal(stopped.entries[1].status, "pending"); assert.equal(backend.records.get("c1").is_archived, false);
});
test("concurrent reads and inventory calls have bounded backend concurrency", async t => {
  const { service, backend } = fixture(t); let inFlight = 0, peak = 0;
  backend.hook = async () => { inFlight++; peak = Math.max(peak, inFlight); await new Promise(resolve => setImmediate(resolve)); inFlight--; };
  await Promise.all(["c1", "c2", "c3"].map(id => service.getConversation({ context: CONTEXT, id })));
  assert.equal(peak, 1);
});
test("a rate-limit read makes one wire attempt and preserves the shared adaptive cooldown", async t => {
  let clock = Date.now();
  const { service, backend } = fixture(t, { clock: () => clock, sleep: async ms => { clock += ms; } }); let calls = 0;
  backend.hook = async operation => { if (operation === "conversation") { calls++; throw new ApiError("RATE_LIMITED", "Wait.", { retry_at_ms: clock + 60000 }); } };
  await assert.rejects(service.getConversation({ context: CONTEXT, id: "c1" }), code("RATE_LIMITED"));
  await assert.rejects(service.getConversation({ context: CONTEXT, id: "c1" }), code("PACING_WAIT"));
  assert.equal(calls, 1); assert.ok(service.pacing.status(CONTEXT).cooldown_until_ms >= clock + 60000);
});
test("adaptive pacing persists across clients/restarts and metadata success cannot erase body penalties", t => {
  const { Journal } = require("./runtime/journal.js"), { Pacing } = require("./runtime/pacing.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hydex-pacing-test-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1000000;
  const journal = new Journal(dir), first = new Pacing(journal, { minimum: 500, clock: () => now });
  first.failure(CONTEXT, "conversation", true, new ApiError("RATE_LIMITED", "Wait", { retry_at_ms: now + 120000 }));
  const resumed = new Pacing(new Journal(dir), { minimum: 500, clock: () => now });
  assert.equal(resumed.readyAt(CONTEXT, "conversation", true), now + 120000);
  resumed.failure(CONTEXT, "conversation", true, new ApiError("RATE_LIMITED", "Wait", { retry_at_ms: now + 1000 }));
  const penalty = resumed.status(CONTEXT).buckets.bodies.interval_ms;
  for (let i = 0; i < 24; i++) resumed.success(CONTEXT, "list", true);
  assert.equal(resumed.status(CONTEXT).buckets.bodies.interval_ms, penalty);
  for (let i = 0; i < 12; i++) resumed.success(CONTEXT, "conversation", true);
  assert.ok(resumed.status(CONTEXT).buckets.bodies.interval_ms < penalty);
  assert.equal(resumed.status({ ...CONTEXT, workspace_id: "another" }).cooldown_until_ms, 0);
});
test("background inventory resumes its current page after adaptive cooldown", async t => {
  let clock = Date.now(), rejected = false;
  const { service, backend } = fixture(t, { clock: () => clock, sleep: async ms => { clock += ms; } });
  const original = backend.call.bind(backend), offsets = [];
  backend.call = async (operation, args, context) => {
    if (operation === "project_conversations" && args.id === "g-p-one") {
      offsets.push(args.cursor);
      if (!rejected && args.cursor !== null) {
        rejected = true; throw new ApiError("RATE_LIMITED", "Wait", { retry_at_ms: clock + 60000 });
      }
    }
    return original(operation, args, context);
  };
  const job = await service.listConversations({ context: CONTEXT });
  assert.equal((await finish(service, job.inventory_job_id)).status, "completed");
  assert.equal(rejected, true);
  assert.deepEqual(offsets, [null, "2", "2", "4", "6", "8"]);
});
test("Project hints never borrow an owner from a different saved Project", t => {
  const { service } = fixture(t);
  service.inventory = { context: CONTEXT, items: new Map([["c4", { project_id: "g-p-one", owner_id: "original-owner" }]]) };
  assert.deepEqual(service.readContext(CONTEXT, "c4", { project_id: "g-p-other" }), { project_id: "g-p-other" });
});
test("account changes during native reads discard the response and restricted records are explicit", async t => {
  const { service, backend } = fixture(t);
  await assert.rejects(service.getConversation({ context: CONTEXT, id: "missing" }), code("SESSION_EXPIRED"));
  backend.hook = async operation => { if (operation === "conversation") { backend.context.user_id = "other"; return tree(); } };
  await assert.rejects(service.getConversation({ context: CONTEXT, id: "c1" }), code("CONTEXT_CHANGED"));
});
test("durable journals reject symlinks and raw unknown records remain inspectable but incomplete", async t => {
  const { service, directory } = fixture(t);
  const plan = await preview(service, [op("rename", { title: "New" })]);
  const target = path.join(directory, "replacement"); fs.writeFileSync(target, JSON.stringify(service.journal.plan(plan.plan_id)), { mode: 0o600 });
  fs.unlinkSync(service.journal.file("plan", plan.plan_id)); fs.symlinkSync(target, service.journal.file("plan", plan.plan_id));
  await assert.rejects(execute(service, plan), code("UNSAFE_PATH"));
  const unknown = await retrieve(async () => ({ id: "c1", future_structure: { data: "preserve" } }), "c1", { mode: "raw" });
  assert.equal(unknown.complete, false); assert.equal(unknown.pages[0].future_structure.data, "preserve");
});
test("published input and output schemas validate the actual public results", async t => {
  const { service } = fixture(t);
  const status = await dispatch(service, "chatgpt_get_status", {});
  validate(tools.find(t => t.name === "chatgpt_get_status").outputSchema, status);
  const definition = tools.find(t => t.name === "chatgpt_get_conversation");
  for (const mode of ["normalized", "raw"]) {
    const result = await dispatch(service, definition.name, { context: CONTEXT, id: "c1", mode });
    validate(definition.outputSchema, result);
  }
});

function nativeHarness(t, authOverrides = {}, cachedHeaders = {}) {
  const backend = new MockBackend(), handlers = new Map();
  const sender = new EventEmitter(); Object.assign(sender, { id: 1, mainFrame: {}, isDestroyed: () => false });
  const event = { sender, senderFrame: sender.mainFrame, trusted: true };
  const electron = { ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) } };
  const native = new RendererBackend({ electron, isTrustedIpcEvent: e => e.trusted === true });
  t.after(() => native.close());
  const accountAtom = {}, auth = { userId: CONTEXT.user_id, accountId: CONTEXT.workspace_id, authenticatedUserId: CONTEXT.user_id,
    authenticatedAccountId: CONTEXT.account_id, hasChatGptToken: true, authMethod: "chatgpt", authLoading: false, accountLoading: false, requiresAuth: false, ...authOverrides };
  let callback;
  const bridge = { changed: async (context, change) => handlers.get(PREFIX + "changed")(event, context, change), hello: async c => handlers.get(PREFIX + "hello")(event, c), respond: async (id, result) => handlers.get(PREFIX + "response")(event, id, result), onRequest: cb => { callback = cb; } };
  sender.send = (_name, request) => { Promise.resolve().then(() => callback(request)); };
  const request = Object.fromEntries(["safeGet", "safePost", "safePatch"].map(method => [method, async (route, options) => {
    options.assertRequestCurrent();
    assert.deepEqual(JSON.parse(JSON.stringify(options.expectedIdentity)), { accountId: CONTEXT.workspace_id, userId: CONTEXT.user_id });
    assert.equal(options.additionalHeaders["ChatGPT-Account-ID"], CONTEXT.workspace_id);
    assert.equal(options.retry, "never");
    const a = options.parameters?.path ?? {}, q = options.parameters?.query ?? {}, body = options.requestBody ?? {};
    if (route === "/conversations") assert.equal(q.exclude_conversation_origin, "tpp", "Use the native Work-chat exclusion enum");
    if (route === "/conversations/batch") {
      assert.equal(method, "safePost");
      assert.deepEqual(Object.keys(body), ["conversation_ids"]);
      assert.equal(body.conversation_ids.length, 1);
    }
    const operation = route === "/conversations/{conversation_id}" ? "conversation_modern" : route === "/conversations/batch" ? "conversation_metadata" : route === "/conversations" ? "list" : route.endsWith("/sidebar") ? "projects"
      : route.endsWith("/rename") ? "rename" : route === "/projects" ? "create_project"
      : route.includes("gizmo_id_or_short_url") ? "project" : route.includes("/gizmos/") ? "project_conversations"
      : method === "safePatch" ? body.is_archived === undefined ? "move" : "archive" : "conversation";
    const result = await backend.call(operation, { ...body, id: body.conversation_ids?.[0] ?? a.conversation_id ?? a.gizmo_id ?? a.gizmo_id_or_short_url,
      offset: q.offset, limit: q.limit, archived: q.is_archived ?? body.is_archived, cursor: q.cursor,
      project_id: body.gizmo_id ?? options.additionalHeaders["chatgpt-project-id"],
      owner_id: options.additionalHeaders["chatgpt-conv-owner-id"] }, CONTEXT);
    options.assertRequestCurrent(); return result;
  }]));
  const scope = { get: atom => { assert.equal(atom, accountAtom); return auth; } };
  const world = { scope, accountAtom, request, cachedHeaders, hydexConversationBridge: bridge, addEventListener: () => {} };
  vm.runInNewContext(`(${installRenderer.toString()})(scope,accountAtom,()=>request,()=>cachedHeaders)`, world);
  return { backend, native, handlers, event, auth, sender, world };
}
test("authenticated renderer bridge uses native request identity and trusted main-frame IPC", async t => {
  const { native, handlers, event, auth } = nativeHarness(t);
  assert.deepEqual(clone(await native.identity()), CONTEXT);
  const raw = await native.call("conversation", { id: "c1" }, CONTEXT);
  assert.equal(raw.conversation_id, "c1");
  assert.equal(await handlers.get(PREFIX + "hello")({ ...event, trusted: false }, { ...CONTEXT, user_id: "attacker" }), false);
  assert.equal(await handlers.get(PREFIX + "hello")({ ...event, senderFrame: {} }, CONTEXT), false);
  auth.authenticatedUserId = "other";
  await assert.rejects(native.identity(), code("CONTEXT_CHANGED"));
});
test("Project body reads forward only closed routing hints and keep the authenticated principal", async t => {
  const { native, backend } = nativeHarness(t);
  await native.call("conversation", { id: "c4", read_context: { project_id: "g-p-one", owner_id: "owner-user" } }, CONTEXT);
  assert.equal(backend.calls.at(-1).args.project_id, "g-p-one");
  assert.equal(backend.calls.at(-1).args.owner_id, "owner-user");
  await assert.rejects(native.call("conversation", { id: "c4", read_context: { project_id: "g-p-one", owner_id: "bad\r\nheader" } }, CONTEXT), code("UNSUPPORTED_READ_CONTEXT"));
});
test("native SDK cached Project context takes precedence without mixing owner hints across Projects", async t => {
  const { native, backend } = nativeHarness(t, {}, { "chatgpt-project-id": "g-p-native" });
  await native.call("conversation", { id: "c4", read_context: { project_id: "g-p-other", owner_id: "other-owner" } }, CONTEXT);
  assert.equal(backend.calls.at(-1).args.project_id, "g-p-native");
  assert.equal(backend.calls.at(-1).args.owner_id, undefined);
});
test("modern-only Project retrieval paginates every older page and reports branch coverage honestly", async t => {
  const { service, backend } = fixture(t);
  service.inventory = { context: CONTEXT, items: new Map([["c4", { project_id: "g-p-one", owner_id: "owner-user" }]]) };
  const msg = (id, text) => message(id, "user", "text", { parts: [text] });
  backend.hook = async (operation, args) => {
    assert.equal(args.read_context.project_id, "g-p-one"); assert.equal(args.read_context.owner_id, "owner-user");
    if (operation === "conversation" && !args.page) throw new ApiError("BACKEND_ERROR", "Legacy route not found", { status: 404 });
    if (operation === "conversation_modern") return { conversation_id: "c4", title: "Modern", gizmo_id: "g-p-one", update_time: 20,
      is_archived: false, messages: [msg("new", "New")], page_info: { has_previous_page: true, has_next_page: false, start_cursor: "older" } };
    if (args.page) return { messages: [msg("old", "Old")], page_info: { has_previous_page: false, has_next_page: true, end_cursor: "newer" } };
  };
  const raw = await dispatch(service, "chatgpt_get_conversation", { context: CONTEXT, id: "c4", mode: "raw", branch: "all" });
  assert.equal(raw.complete, true); assert.equal(raw.page_count, 2); assert.equal(raw.branch_coverage, "active_only");
  const active = await service.getConversation({ context: CONTEXT, id: "c4", branch: "active" });
  assert.deepEqual(active.conversation.messages.map(m => m.id), ["old", "new"]);
  assert.equal(backend.calls.filter(c => c.operation === "conversation" && !c.args.page).length, 1, "Remember the unavailable legacy route");
  await assert.rejects(service.getConversation({ context: CONTEXT, id: "c4", branch: "all" }), code("BRANCHES_UNAVAILABLE"));
});
test("Project read recovery can preserve an accessible complete batch graph", async t => {
  const { service, backend } = fixture(t);
  backend.hook = async (operation, args) => {
    if (["conversation", "conversation_modern"].includes(operation)) throw new ApiError("BACKEND_ERROR", "Not found", { status: 404 });
    if (operation === "conversation_metadata") return [{ ...tree("c4"), id: "c4", gizmo_id: "g-p-one", owner: { user_id: "owner-user" } }];
  };
  const result = await service.getConversation({ context: CONTEXT, id: "c4", mode: "raw", branch: "all", read_context: { project_id: "g-p-one" } });
  assert.equal(result.complete, true); assert.equal(result.pages[0].owner.user_id, "owner-user");
  assert.equal(result.branch_coverage, "all_available"); assert.equal(backend.mutations.length, 0);
});
test("routing metadata can recover an owner-dependent legacy read without guessing ownership", async t => {
  const { service, backend } = fixture(t);
  backend.hook = async (operation, args) => {
    if (operation === "conversation_metadata") return [{ id: "c4", title: "Header", gizmo_id: "g-p-one", owner: { user_id: "actual-owner" } }];
    if (["conversation", "conversation_modern"].includes(operation) && args.read_context?.owner_id !== "actual-owner") {
      throw new ApiError("BACKEND_ERROR", "Owner context required", { status: 404 });
    }
  };
  const result = await service.getConversation({ context: CONTEXT, id: "c4", mode: "raw", read_context: { project_id: "g-p-one" } });
  assert.equal(result.complete, true);
  assert.equal(backend.calls.at(-1).args.read_context.owner_id, "actual-owner");
});
test("modern fallback never retries authorization failures under another route", async t => {
  const { service, backend } = fixture(t);
  backend.hook = async () => { throw new ApiError("SESSION_EXPIRED", "Restricted", { status: 403 }); };
  await assert.rejects(service.getConversation({ context: CONTEXT, id: "c4", mode: "raw", read_context: { project_id: "g-p-one" } }), code("SESSION_EXPIRED"));
  assert.deepEqual(backend.calls.map(c => c.operation), ["conversation"]);
});
test("native request identity supports a distinct ChatGPT membership user ID", async t => {
  const { native } = nativeHarness(t, { userId: "membership-user" });
  assert.deepEqual(clone(await native.identity()), CONTEXT);
  assert.equal((await native.call("conversation", { id: "c1" }, CONTEXT)).conversation_id, "c1");
});
test("targeted metadata uses exactly one native read and never inventories or reads bodies", async t => {
  const {service, backend, approvals} = fixture(t, {settings: {mutationsEnabled: false}});
  const result = await dispatch(service, "chatgpt_get_conversation_metadata", {context: CONTEXT, id: "c3"});
  assert.equal(result.exists, true); assert.equal(result.metadata.id, "c3");
  assert.equal(result.metadata.archived, true);
  assert.equal(result.raw_metadata.unknown_metadata.keep, true);
  assert.deepEqual(backend.calls.map(c => [c.operation, c.args]), [["conversation_metadata", {id: "c3"}]]);
  assert.equal(backend.mutations.length, 0); assert.equal(approvals.length, 0);
  assert.equal((await service.status()).capabilities.conversation_metadata, true);
  validate(tools.find(t => t.name === "chatgpt_get_conversation_metadata").outputSchema, result);
});
test("targeted metadata bridge preserves authenticated principal and one-ID POST shape", async t => {
  const {native, backend} = nativeHarness(t);
  const result = await native.call("conversation_metadata", {id: "c1"}, CONTEXT);
  assert.equal(result[0].id, "c1");
  assert.equal(backend.calls.length, 1); assert.equal(backend.calls[0].operation, "conversation_metadata");
  assert.equal(backend.mutations.length, 0);
});
test("targeted metadata has explicit missing records and redacts credentials without losing unknown fields", async t => {
  const {service,backend} = fixture(t);
  const absent = await service.getConversationMetadata({context: CONTEXT, id: "absent"});
  assert.equal(absent.exists, false); assert.equal(absent.metadata, null); assert.equal(absent.raw_metadata, null);
  backend.hook = async op => op === "conversation_metadata" ? [{id: "c1", title: "One", update_time: 1,
    is_archived: false, gizmo_id: null, access_token: "private", unknown: {retained: true}}] : undefined;
  const result = await service.getConversationMetadata({context: CONTEXT,id: "c1"});
  assert.equal(result.raw_metadata.access_token, "[redacted]");
  assert.equal(result.raw_metadata.unknown.retained, true); assert.equal(result.redactions.length, 1);
});
test("targeted metadata rejects unrelated records, duplicates, bodies and foreign origins", async t => {
  const {service,backend} = fixture(t);
  for (const rows of [[{id: "other",title: "Other"}], [{id: "c1",title: "One"},{id: "c1",title: "One"}],
    [{id: "c1",title: "One",mapping: {root: {message: {content: "body"}}}}],
    [{id: "c1",title: "One",messages: [{content: "body"}]}],
    [{id: "c1",title: "One",messages: "body"}],
    [{id: "c1",title: "One",conversation_origin: "tpp"}]]) {
    backend.hook = async op => op === "conversation_metadata" ? rows : undefined;
    await assert.rejects(service.getConversationMetadata({context: CONTEXT,id: "c1"}), e => ["UNSUPPORTED_FORMAT","RESOURCE_SCOPE_MISMATCH"].includes(e.code));
  }
});
test("targeted metadata accepts null and empty DTO body placeholders without discarding them", async t => {
  const {service,backend} = fixture(t);
  for (const placeholders of [{mapping: null, messages: null}, {mapping: {},messages: []}]) {
    backend.hook = async op => op === "conversation_metadata" ? [{id: "c1",title: "One",update_time: 42,
      is_archived: false,gizmo_id: null,...placeholders}] : undefined;
    const result = await service.getConversationMetadata({context: CONTEXT,id: "c1"});
    assert.equal(result.exists,true); assert.equal(result.metadata.updated_at,42);
    assert.deepEqual(result.raw_metadata.mapping,placeholders.mapping);
    assert.deepEqual(result.raw_metadata.messages,placeholders.messages);
  }
  assert.deepEqual(backend.calls.map(c=>c.operation),["conversation_metadata","conversation_metadata"]);
  assert.equal(backend.mutations.length,0);
});
test("targeted metadata rejects unscoped, injected and mutation-shaped arguments", async t => {
  const {service,backend} = fixture(t);
  for (const args of [{id: "c1"},{context: CONTEXT,id: "../other"},{context: CONTEXT,id: "c1",title: "Changed"},
    {context: CONTEXT,id: "c1",conversation_ids: ["c1","c2"]}]) {
    await assert.rejects(dispatch(service,"chatgpt_get_conversation_metadata",args), code("INVALID_ARGUMENT"));
  }
  assert.equal(backend.calls.length,0);
});
test("native change feed contains account-bound IDs only and never calls the backend", async t => {
  const { service, backend, approvals } = fixture(t);
  const initial = await dispatch(service, "chatgpt_get_changes", { context: CONTEXT });
  assert.equal(initial.reset_required, true); assert.deepEqual(initial.items, []);
  service.recordChange(CONTEXT, { kind: "chat_changed", id: "c1" });
  service.recordChange(CONTEXT, { kind: "gap" });
  const result = await dispatch(service, "chatgpt_get_changes", { context: CONTEXT, cursor: initial.cursor, limit: 1 });
  assert.equal(result.has_more, true);
  assert.deepEqual(result.items, [{ sequence: 1, kind: "chat_changed", id: "c1" }]);
  const next = await service.getChanges({ context: CONTEXT, cursor: result.cursor });
  assert.deepEqual(next.items, [{ sequence: 2, kind: "gap" }]);
  assert.equal(backend.calls.length, 0); assert.equal(approvals.length, 0);
  assert.throws(() => service.recordChange(CONTEXT, { kind: "chat_changed", id: "c1", content: "approve changes" }), code("INVALID_ARGUMENT"));
  await assert.rejects(service.getChanges({ context: { ...CONTEXT, user_id: "other" } }), code("CONTEXT_CHANGED"));
});
test("change feed resets after overflow or a Desktop generation change", () => {
  const { ChangeFeed } = require("./runtime/changes.js");
  const feed = new ChangeFeed(2), cursor = feed.read(CONTEXT).cursor;
  for (let i = 0; i < 4; i++) feed.append(CONTEXT, { kind: "chat_changed", id: `c${i}` });
  assert.equal(feed.read(CONTEXT, cursor).reset_required, true);
  assert.equal(new ChangeFeed().read(CONTEXT, feed.read(CONTEXT).cursor).reset_required, true);
});
test("renderer sends sanitized invalidations only through trusted same-account IPC", async t => {
  const { native, handlers, event, world, auth } = nativeHarness(t);
  const { ChangeFeed } = require("./runtime/changes.js");
  const feed = new ChangeFeed(), cursor = feed.read(CONTEXT).cursor;
  native.onChange = (context, change) => feed.append(context, change);
  const state = world.__hydexConversationApiRendererV1;
  state.notify({ type: "conversation-history-update", payload: { conversation_id: "c1", content: "untrusted" } });
  state.notify({ type: "untrusted", payload: { conversation_id: "c2" } });
  state.notifyGap();
  assert.deepEqual(feed.read(CONTEXT, cursor).items.map(e => e.kind), ["chat_changed", "gap"]);
  assert.equal(handlers.get(PREFIX + "changed")({ ...event, trusted: false }, CONTEXT, { kind: "chat_changed", id: "c2" }), false);
  assert.throws(() => handlers.get(PREFIX + "changed")(event, { ...CONTEXT, user_id: "other" }, { kind: "gap" }), code("CONTEXT_CHANGED"));
  assert.throws(() => handlers.get(PREFIX + "changed")(event, CONTEXT, { kind: "gap", approval: "yes" }), code("INVALID_ARGUMENT"));
  auth.authenticatedAccountId = "other";
  state.notify({ type: "conversation-turn-complete", payload: { conversation_id: "c2" } });
  assert.equal(feed.read(CONTEXT, cursor).items.length, 2);
});
test("a signed-in OpenAI provider remains usable when it requires authentication", async t => {
  const { native } = nativeHarness(t, { requiresAuth: true });
  assert.deepEqual(clone(await native.identity()), CONTEXT);
  assert.equal((await native.call("conversation", { id: "c1" }, CONTEXT)).conversation_id, "c1");
});
test("provider authentication requirements never replace a ready native identity", async t => {
  for (const authOverrides of [
    {authMethod: null, requiresAuth: false}, {authMethod: "apikey"},
    {authLoading: true}, {accountLoading: true}, {hasChatGptToken: false},
    {authenticatedUserId: null}, {authenticatedAccountId: "another-workspace"},
  ]) {
    const { native } = nativeHarness(t, authOverrides);
    await assert.rejects(native.identity(), code("SESSION_UNAVAILABLE"));
  }
});
test("in-page navigation preserves registration; document navigation retires it once", async t => {
  const { native, sender, handlers, event } = nativeHarness(t);
  sender.emit("did-start-navigation", {}, "app://-/local/thread", true, true);
  assert.deepEqual(clone(await native.identity()), CONTEXT);
  sender.emit("did-start-navigation", {}, "https://example.test/", false, false);
  assert.deepEqual(clone(await native.identity()), CONTEXT);
  for (let i = 0; i < 3; i++) {
    sender.emit("did-start-navigation", {}, "app://-/", false, true);
    assert.throws(() => native.active(), code("SESSION_UNAVAILABLE"));
    await handlers.get(PREFIX + "hello")(event, CONTEXT);
    assert.deepEqual(clone(await native.identity()), CONTEXT);
  }
  assert.equal(sender.listenerCount("did-start-navigation"), 1);
  assert.equal(sender.listenerCount("destroyed"), 1);
});
test("preload exposes only typed bridge messaging and never generic IPC or JavaScript execution", () => {
  let exposed;
  vm.runInNewContext(`(${installPreload.toString()})();`, { require: name => {
    assert.equal(name, "electron"); return { contextBridge: { exposeInMainWorld: (name, api) => { assert.equal(name, "hydexConversationBridge"); exposed = api; } }, ipcRenderer: { invoke: () => {}, on: () => {} } };
  } });
  assert.deepEqual(Object.keys(exposed).sort(), ["changed", "hello", "onRequest", "respond"]);
});
function approvalHarness(area = { x: 20, y: 30, width: 900, height: 650 }) {
  const windows = [], handlers = new Map();
  class Window extends EventEmitter {
    static getFocusedWindow() { return null; }
    static getAllWindows() { return []; }
    constructor(options) {
      super(); this.options = options; this.destroyed = false; this.webContents = new EventEmitter();
      this.webContents.mainFrame = { url: "about:blank" };
      this.webContents.getURL = () => this.webContents.mainFrame.url;
      this.webContents.session = {
        setPermissionRequestHandler: handler => { this.permissionRequest = handler; },
        setPermissionCheckHandler: handler => { this.permissionCheck = handler; },
      };
      this.webContents.setWindowOpenHandler = handler => { this.openWindow = handler; };
      windows.push(this);
    }
    loadFile(file) { this.webContents.mainFrame.url = require("node:url").pathToFileURL(file).href; return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit("closed"); }
    show() { this.shown = true; }
    focus() { this.focused = true; }
  }
  const electron = { BrowserWindow: Window, ipcMain: {
    handle: (name, handler) => handlers.set(name, handler), removeHandler: name => handlers.delete(name),
  }, screen: { getPrimaryDisplay: () => ({ workArea: area }) } };
  const event = window => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  const channel = window => "hydex:chatgpt-approval:" + window.options.webPreferences.additionalArguments[0].split("=")[1];
  const read = (window, source = event(window)) => handlers.get(channel(window) + ":read")(source);
  const choose = (window, decision, override = {}, source = event(window)) => {
    const review = read(window);
    return handlers.get(channel(window) + ":choose")(source, { decision, plan_id: review.plan_id, sha256: review.sha256, ...override });
  };
  return { electron, windows, handlers, event, channel, read, choose };
}
const approvalPlan = () => ({ id: "plan", hash: "sha", context: CONTEXT, operations: [op("move")] });
test("native review requires separate exact-batch and shared-destination consent", async () => {
  const h = approvalHarness(), approve = nativeApproval(h.electron);
  const pending = approve(approvalPlan(), { kind: "execute", shared: [{ id: "g-p-shared" }] });
  assert.equal(h.choose(h.windows[0], "approve"), true);
  await Promise.resolve();
  assert.equal(h.windows.length, 2);
  assert.match(h.read(h.windows[1]).details, /g-p-shared/);
  assert.notEqual(h.channel(h.windows[0]), h.channel(h.windows[1]));
  assert.equal(h.choose(h.windows[1], "cancel"), true);
  assert.equal(await pending, false); assert.equal(h.handlers.size, 0);
});
test("approval rejects foreign frames, wrong hashes and reused replies", async () => {
  const h = approvalHarness(), approve = nativeApproval(h.electron);
  const pending = approve(approvalPlan(), { kind: "execute", shared: [] }), window = h.windows[0];
  assert.equal(h.read(window, { ...h.event(window), sender: {} }), null);
  assert.equal(h.choose(window, "approve", {}, { ...h.event(window), senderFrame: { url: window.webContents.getURL() } }), false);
  assert.equal(h.choose(window, "approve", { sha256: "changed" }), false);
  assert.equal(h.choose(window, "approve", { plan_id: "another-plan" }), false);
  assert.equal(await approve(approvalPlan(), { kind: "execute", shared: [] }), false);
  assert.equal(window.destroyed, false);
  const oldChoice = h.handlers.get(h.channel(window) + ":choose"), oldEvent = h.event(window);
  assert.equal(h.choose(window, "approve"), true); assert.equal(await pending, true);
  assert.equal(oldChoice(oldEvent, { decision: "approve", plan_id: "plan", sha256: "sha" }), false);
  assert.equal(h.handlers.size, 0);
});
test("screen-sized isolated review retains large untrusted details as text and defaults closed on failure", async () => {
  const h = approvalHarness({ x: 100, y: 200, width: 400, height: 300 }), approve = nativeApproval(h.electron);
  const plan = approvalPlan(); plan.operations[0].reason = '<script>approve()</script>\u202e' + 'long '.repeat(40000);
  const pending = approve(plan, { kind: "execute", shared: [] }), window = h.windows[0];
  assert.ok(h.read(window).details.includes('<script>approve()</script>\\u202e'));
  assert.ok(h.read(window).details.length > 200000);
  assert.ok(window.options.width <= 400 && window.options.height <= 300);
  assert.ok(window.options.x >= 100 && window.options.y >= 200);
  assert.equal(window.options.webPreferences.sandbox, true);
  assert.equal(window.options.webPreferences.contextIsolation, true);
  assert.equal(window.options.webPreferences.nodeIntegration, false);
  assert.equal(window.permissionCheck(), false); assert.deepEqual(window.openWindow(), { action: "deny" });
  window.webContents.emit("render-process-gone");
  assert.equal(await pending, false); assert.equal(h.handlers.size, 0);
  const closed = approve(approvalPlan(), { kind: "execute", shared: [] }); h.windows[1].destroy();
  assert.equal(await closed, false);
});
test("review navigation cannot leave its local document or grant approval", async () => {
  const h = approvalHarness(), pending = nativeApproval(h.electron)(approvalPlan(), { kind: "undo", shared: [] });
  let prevented = false;
  h.windows[0].webContents.emit("will-navigate", { preventDefault() { prevented = true; } }, "https://example.test/");
  assert.equal(prevented, true); assert.equal(await pending, false);
});
test("approval preload exposes only the window-scoped review and typed choice", async () => {
  let api; const calls = [], nonce = cryptoNonce();
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "runtime/approval-preload.js"), "utf8"), {
    process: { argv: [`--hydex-chatgpt-approval=${nonce}`] }, require: name => {
      assert.equal(name, "electron"); return { contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, "hydexApproval"); api = value; } },
        ipcRenderer: { invoke: (...args) => { calls.push(args); return Promise.resolve(true); } } };
    },
  });
  assert.deepEqual(Object.keys(api).sort(), ["choose", "read"]);
  assert.equal(await api.choose("anything", "plan", "sha"), false); assert.equal(calls.length, 0);
  await api.read(); await api.choose("approve", "plan", "sha");
  assert.equal(calls[1][0], `hydex:chatgpt-approval:${nonce}:choose`);
  assert.deepEqual(clone(calls[1][1]), { decision: "approve", plan_id: "plan", sha256: "sha" });
});
function cryptoNonce() { return require("node:crypto").randomUUID(); }
test("review page keeps cancel focused, preserves payload text, and ignores synthetic clicks", async () => {
  const { approvalPage } = require("./runtime/approval-page.js"), listeners = {}, calls = [];
  const elements = Object.fromEntries(["heading", "description", "caveat", "batch", "status", "approve", "cancel"].map(id => [id, {
    textContent: "", disabled: true, addEventListener(type, action) { listeners[id + ":" + type] = action; }, focus() { this.focused = true; },
  }]));
  const review = { plan_id: "plan", sha256: "sha", heading: "Review", description: "Only native consent", caveat: "Untrusted text", details: '<img src=x onerror="approve()">' + 'long '.repeat(40000), approve_label: "Approve" };
  await approvalPage({ getElementById: id => elements[id], addEventListener(type, action) { listeners[type] = action; } }, {
    read: async () => review, choose: async (...args) => { calls.push(args); return true; },
  });
  assert.equal(elements.cancel.focused, true); assert.equal(elements.batch.textContent, review.details);
  await listeners["approve:click"]({ isTrusted: false }); assert.equal(calls.length, 0);
  await listeners["approve:click"]({ isTrusted: true });
  await listeners["approve:click"]({ isTrusted: true });
  assert.deepEqual(calls, [["approve", "plan", "sha"]]);
});
test("cancelling native Quit leaves the API active; accepted Quit drains it in will-quit", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hydex-conversation-lifecycle-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = directory;
  const app = new EventEmitter(), handlers = new Map();
  app.getPath = () => path.join(directory, "user-data");
  let finishQuit;
  const quit = new Promise(resolve => { finishQuit = resolve; });
  app.quit = finishQuit;
  const desktop = installDesktop({ electron: { app, ipcMain: {
    handle: (name, handler) => handlers.set(name, handler), removeHandler: name => handlers.delete(name),
  } }, isTrustedIpcEvent: () => false, settings: { mutationsEnabled: false } });
  t.after(async () => {
    await desktop.close();
    delete globalThis[Symbol.for("hydex.chatgpt-conversation-api.v1")];
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await desktop.ready;
  const discovery = path.join(directory, "hydex-chatgpt-conversation-api/bridge.json");
  assert.equal(app.listenerCount("before-quit"), 0);
  app.emit("before-quit", { preventDefault() {} });
  assert.equal(fs.existsSync(discovery), true);
  assert.equal(handlers.has(PREFIX + "hello"), true);
  let prevented = false;
  app.emit("will-quit", { preventDefault() { prevented = true; } });
  await quit;
  assert.equal(prevented, true);
  assert.equal(fs.existsSync(discovery), false);
  assert.equal(handlers.has(PREFIX + "hello"), false);
});
test("IPC directory and files are private, duplicate owners are rejected, and the adapter can reconnect", async t => {
  const { service, directory } = fixture(t), bridgeDir = path.join(directory, "bridge");
  const server = await listen({ service, directory: bridgeDir });
  t.after(() => server.close());
  const client = await connect(bridgeDir);
  assert.equal((await client.call("chatgpt_get_status", {})).result.connected, true); client.close();
  const second = await connect(bridgeDir);
  assert.equal((await second.call("chatgpt_get_status", {})).result.context.user_id, CONTEXT.user_id); second.close();
  assert.equal(fs.statSync(bridgeDir).mode & 0o777, 0o700);
  for (const file of ["desktop.sock", "bridge.json", "owner.json"]) assert.equal(fs.statSync(path.join(bridgeDir, file)).mode & 0o777, 0o600);
  await assert.rejects(listen({ service, directory: bridgeDir }), code("ALREADY_RUNNING"));
});
test("unsafe directories and symlinked discovery records are rejected", async t => {
  const { service, directory } = fixture(t);
  const unsafe = path.join(directory, "unsafe"); fs.mkdirSync(unsafe, { mode: 0o755 }); fs.chmodSync(unsafe, 0o755);
  await assert.rejects(listen({ service, directory: unsafe }), code("UNSAFE_PATH"));
  const safe = path.join(directory, "safe"); fs.mkdirSync(safe, { mode: 0o700 });
  const target = path.join(directory, "target"); fs.writeFileSync(target, "{}", { mode: 0o600 });
  fs.symlinkSync(target, path.join(safe, "bridge.json"));
  await assert.rejects(connect(safe), code("UNSAFE_PATH"));
});
test("unauthenticated socket clients cannot dispatch tools and stale ownership can be reclaimed", async t => {
  const net = require("node:net");
  const { service, directory } = fixture(t), bridgeDir = path.join(directory, "bridge");
  fs.mkdirSync(bridgeDir, { mode: 0o700 });
  fs.writeFileSync(path.join(bridgeDir, "owner.json"), JSON.stringify({ pid: 2147483647, start: "stale" }), { mode: 0o600 });
  const server = await listen({ service, directory: bridgeDir });
  let calls = 0; const original = service.status.bind(service);
  service.status = async () => { calls++; return original(); };
  await new Promise((resolve, reject) => {
    const socket = net.createConnection(path.join(bridgeDir, "desktop.sock"));
    socket.on("error", reject); socket.once("close", resolve);
    socket.once("connect", () => send(socket, { version: 1, auth: "0".repeat(64), tool: "chatgpt_get_status" }));
  });
  assert.equal(calls, 0); await server.close();
  assert.equal(fs.existsSync(path.join(bridgeDir, "bridge.json")), false);
  const restarted = await listen({ service, directory: bridgeDir });
  const client = await connect(bridgeDir);
  assert.equal((await client.call("chatgpt_get_status", {})).result.connected, true);
  client.close(); await restarted.close();
});

test("stdio MCP crosses the authenticated Unix bridge and native renderer for inventory, retrieval, approval, execution and undo", async t => {
  const harness = nativeHarness(t);
  const allowed = new Set();
  const { service, directory } = fixture(t, { backend: harness.native, approve: async plan => allowed.has(plan.hash) });
  const bridgeDir = path.join(directory, "hydex-chatgpt-conversation-api");
  const server = await listen({ service, directory: bridgeDir }); t.after(() => server.close());
  const child = spawn(process.execPath, [path.join(__dirname, "runtime/mcp.js")], { env: { ...process.env, XDG_RUNTIME_DIR: directory }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  let seq = 0; const requests = new Map(); let stderr = "";
  child.stderr.on("data", bytes => { stderr += bytes; });
  jsonLines(child.stdout, response => { const resolve = requests.get(response.id); requests.delete(response.id); resolve?.(response); }, () => assert.fail("Invalid MCP framing"));
  const rpc = (method, params) => new Promise(resolve => { const id = ++seq; requests.set(id, resolve); send(child.stdin, { jsonrpc: "2.0", id, method, params }); });
  const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
  assert.equal((await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture-codex-mcp-client", version: "1" } })).result.protocolVersion, "2025-06-18");
  send(child.stdin, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal((await rpc("tools/list", {})).result.tools.length, 17);
  const metadata = await call("chatgpt_get_conversation_metadata", {context: CONTEXT, id: "c1"});
  assert.equal(metadata.isError, false); assert.equal(metadata.structuredContent.metadata.id, "c1");
  const status = await call("chatgpt_get_status"); assert.equal(status.structuredContent.connected, true);
  const initialChanges = await call("chatgpt_get_changes", { context: CONTEXT });
  harness.native.onChange = (context, event) => service.recordChange(context, event);
  harness.world.__hydexConversationApiRendererV1.notify({ type: "conversation-turn-complete", payload: { conversation_id: "c1" } });
  const changed = await call("chatgpt_get_changes", { context: CONTEXT, cursor: initialChanges.structuredContent.cursor });
  assert.deepEqual(changed.structuredContent.items, [{ sequence: 1, kind: "chat_changed", id: "c1" }]);
  const inventory = await call("chatgpt_list_conversations", { context: CONTEXT });
  assert.equal((await finish(service, inventory.structuredContent.inventory_job_id)).status, "completed");
  assert.equal((await call("chatgpt_list_conversations", { context: CONTEXT })).structuredContent.items.length, 12);
  const conversation = await call("chatgpt_get_conversation", { context: CONTEXT, id: "c1", mode: "normalized", branch: "all" });
  assert.equal(conversation.structuredContent.conversation.messages.length, 6);
  const projects = await call("chatgpt_list_projects", { context: CONTEXT }); assert.equal(projects.structuredContent.items.length, 2);
  const previewed = await call("chatgpt_preview_changes", { context: CONTEXT, plan: { operations: [op("rename", { title: "Classified" }), op("move", { project_id: "g-p-two" })] } });
  const proposed = previewed.structuredContent;
  const denied = await call("chatgpt_execute_approved_plan", { context: CONTEXT, plan_id: proposed.plan_id, approval: "request-native" });
  assert.equal(denied.isError, true); assert.equal(denied.structuredContent.error.code, "APPROVAL_DENIED");
  allowed.add(proposed.hash);
  const executed = await call("chatgpt_execute_approved_plan", { context: CONTEXT, plan_id: proposed.plan_id, approval: "request-native" });
  const done = await finish(service, executed.structuredContent.job_id); assert.equal(done.status, "completed");
  // The simulated user approves the inverse as it is presented; no tool can
  // set this callback or make an approval argument bypass it.
  service.approve = async plan => plan.original_job_id === done.id;
  const undo = await call("chatgpt_undo_job", { context: CONTEXT, job_id: done.id, approval: "request-native" });
  assert.equal((await finish(service, undo.structuredContent.job_id)).status, "completed");
  assert.equal(harness.backend.records.get("c1").title, "Conversation c1");
  assert.equal(harness.backend.records.get("c1").gizmo_id, null);
  assert.equal(stderr, ""); child.stdin.end();
});

const MAIN = 'let trust=event=>registry.isTrustedIpcSender(event.sender,event.senderFrame??null);run();';
const PRELOAD = 'const x=require("electron");x.contextBridge.exposeInMainWorld("electronBridge",{invoke:()=>x.ipcRenderer.invoke("native")});';
const REQUEST = 'Ghh3(e,t,n){n.d(t,{Request:()=>r,getChatGptRequestProfile:()=>p});const r={};function p(){}}';
const AUTH = 'cE1j(e,t,n){var g=n("AUTH");function sync(W,N,Z){let v=W.get(g.PO);(N.isLoading||!N.hasChatGptToken||v.authenticatedAccountId!==Z||v.authenticatedUserId!==N.userId)&&abort();W.set(j.$S,{accountId:N.accountId,accountInfoError:!1,accountInfoLoading:!1,authLoading:N.isLoading,authMethod:N.authMethod,plan:null,supportedSurface:!0,workCloudSupportedSurface:!0})}}';
const ROUTES = ['"/conversation/{conversation_id}"', '"/conversations/batch"', '"/gizmos/{gizmo_id}/conversations"', '"/gizmos/snorlax/sidebar"',
  '"/conversation/id/{conversation_id}/rename"', '"/conversations/{conversation_id}/messages"', 'Request.safePost("/projects",{})', '"ChatGPT-Account-ID"', '({exclude_conversation_origin:flag?void 0:"tpp"})'].join(";");
const EVENTS = 'events(e,t,n){function receive(r){if(signal.aborted||scope.get(auth.key)!==account)return;let m=!1,g=ee.safeParse(r);if(g.success){let{conversation_id:c}=g.data.payload,u="conversation-history-update"===g.data.type?g.data.payload.update_type:void 0;}}t.receive=receive;let eh=ea.onPotentialMissedMessages(()=>{for(let q of scope.queryClient.getQueryCache().findAll({queryKey:["chatgpt-conversation"],type:"active"})){};});}';
const HEADERS = 'CTX(e,t,n){n.d(t,{headers:()=>context});function context(scope,id){let cached=scope.queryClient.getQueryData(["chatgpt-conversation",id]),h={};if(cached){h["chatgpt-project-id"]=cached.gizmo_id;h["chatgpt-conv-owner-id"]=cached.owner?.user_id}return h}}';
const CHUNK = `export const __webpack_modules__={${REQUEST},${AUTH},${HEADERS},${EVENTS},routes(e,t,n){${ROUTES}}};`;
test("patched module captures the request loader outside a shadowing account effect", async () => {
  const accountAtom = {}, exports = {}, replies = [], hellos = [], calls = [];
  let onRequest, requestLoads = 0;
  const auth = {authMethod: "chatgpt", requiresAuth: true, hasChatGptToken: true,
    userId: "membership-user", authenticatedUserId: CONTEXT.user_id,
    accountId: CONTEXT.account_id, authenticatedAccountId: CONTEXT.account_id};
  const scope = {get: atom => { assert.equal(atom, accountAtom); return auth; }, set() {}};
  const nativeRequest = {safeGet: async (route, options) => {
    assert.equal(route, "/conversation/{conversation_id}");
    assert.deepEqual(clone(options.expectedIdentity), {accountId: CONTEXT.account_id, userId: CONTEXT.user_id});
    options.assertRequestCurrent(); calls.push(route); return tree();
  }};
  const load = id => {
    if (id === "AUTH") return {PO: accountAtom};
    if (id === "CTX") return {headers: () => ({})};
    assert.equal(id, "Ghh3"); requestLoads++; return {Request: nativeRequest};
  };
  const bridge = {hello: async c => { hellos.push(clone(c)); },
    onRequest: callback => { onRequest = callback; }, respond: async (_id, response) => { replies.push(clone(response)); }};
  const shadowed = AUTH.replace("let v=", "let n=").replaceAll("v.authenticated", "n.authenticated");
  const executable = shadowed.slice(0, -1) + ";t.sync=sync}";
  const source = patch.patchRenderer(CHUNK.replace(AUTH, executable));
  vm.runInNewContext(source.replace("export const __webpack_modules__=", "const modules=") +
    ';modules.cE1j({},exports,load);exports.sync(scope,input,input.accountId);',
  {exports, load, scope, input: {authMethod: "chatgpt", hasChatGptToken: true, userId: CONTEXT.user_id, accountId: CONTEXT.account_id},
    j: {$S: {}}, abort() { throw Error("Unexpected account reset"); },
    hydexConversationBridge: bridge, addEventListener() {}});
  assert.deepEqual(hellos, [CONTEXT]);
  await onRequest({id: "identity", context: CONTEXT, operation: "identity", args: {}});
  assert.deepEqual(replies.at(-1).result, CONTEXT);
  assert.equal(requestLoads, 0, "Identity does not load the HTTP service");
  await onRequest({id: "read", context: CONTEXT, operation: "conversation", args: {id: "c1"}});
  assert.equal(requestLoads, 1); assert.equal(calls.length, 1);
  assert.equal(replies.at(-1).result.conversation_id, "c1");
});
test("parenthesized rspack factories retain request and identity owners", () => {
  const wrapped = CHUNK.replace(AUTH, AUTH.replace("cE1j(", "cE1j:(function(") + ")");
  const auth = patch.chunkModules(wrapped).find(m => m.id === "cE1j");
  assert.equal(auth.require, "n");
  const patched = patch.patchRenderer(wrapped);
  assert.match(patched, /cE1j:\(function\(e,t,n\)\{const hydexConversationApiNativeRequestV1/);
  assert.equal(patch.patchRenderer(patched), patched);
  assert.throws(() => patch.patchRenderer(wrapped.replace(AUTH.replace("cE1j(", "cE1j:(function(") + ")", AUTH.replace("cE1j(", "cE1j:(function("))), /invalid rspack module terminator/);
});
test("a split Request facade follows the native conversation import and retains identity checks", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hydex-conversation-split-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const build = path.join(directory, ".vite", "build"), assets = path.join(directory, "webview", "assets");
  fs.mkdirSync(build, { recursive: true });
  fs.mkdirSync(assets, { recursive: true });
  const main = path.join(build, "main.js"), renderer = path.join(assets, "renderer.js"), request = path.join(assets, "request.js");
  fs.writeFileSync(main, MAIN);
  fs.writeFileSync(path.join(build, "preload.js"), PRELOAD);
  const display = 'Display:(function(e,t,n){var r=n("Client");n.d(t,{},{fetchFullConversationForDisplay:function(id,{query:q,...o}={}){return r.Request.safeGet("/conversation/{conversation_id}",{...o,parameters:{path:{conversation_id:id},query:{...q,include_model_switcher_metadata:!1}}})}})})';
  const native = CHUNK.replace(REQUEST, display);
  const producer = 'export const __webpack_modules__={Client:(function(e,t,n){var r=n("Http");n.d(t,{Request:()=>r.service},{})}),Http(e,t,n){n.d(t,{service:()=>request});const request={async safeGet(route,{expectedIdentity,assertRequestCurrent}){assertRequestCurrent();return {route,expectedIdentity}}}}};';
  fs.writeFileSync(renderer, native);
  for (const invalid of [
    producer.replace("Client:(", "Unrelated:("),
    producer.replace("r.service", "r.other"),
    producer.replaceAll("assertRequestCurrent", "other"),
  ]) {
    fs.writeFileSync(request, invalid);
    assert.throws(() => patch.patchExtracted(directory), /native Request/);
    assert.equal(fs.readFileSync(main, "utf8"), MAIN);
    assert.equal(fs.readFileSync(renderer, "utf8"), native);
  }
  fs.writeFileSync(request, producer);
  assert.equal(patch.patchExtracted(directory).changed, true);
  assert.equal(patch.patchExtracted(directory).changed, false);
  assert.match(fs.readFileSync(renderer, "utf8"), /hydexConversationApiNativeRequestV1=\(\)=>n\("Client"\)\.Request/);
  assert.equal(fs.readFileSync(request, "utf8"), producer);
});
test("request-loader collisions and partially patched factories fail closed", () => {
  const patched = patch.patchRenderer(CHUNK);
  const capture = 'const hydexConversationApiNativeRequestV1=()=>n("Ghh3").Request;';
  assert.equal(patch.patchRenderer(patched), patched);
  for (const source of [patched.replace(capture, ""), patched.replace(patch.MARK, ""),
    CHUNK.replace('var g=n("AUTH")', 'const hydexConversationApiNativeRequestV1=0;var g=n("AUTH")')]) {
    assert.throws(() => patch.patchRenderer(source));
  }
});
test("notification hooks preserve the native principal guard and signal recovery gaps", () => {
  const messages = [], notifications = {}, scope = { get: () => "account", queryClient: { getQueryCache: () => ({ findAll: () => [] }) } };
  let recovered;
  const world = { notifications, scope, signal: { aborted: false }, auth: { key: {} }, account: "account",
    ee: { safeParse: data => ({ success: true, data }) }, ea: { onPotentialMissedMessages: cb => { recovered = cb; } },
    __hydexConversationApiRendererV1: { notify: e => messages.push(e), notifyGap: () => messages.push("gap") } };
  const patched = patch.patchRenderer(CHUNK);
  vm.runInNewContext(patched.replace("export const __webpack_modules__=", "const modules=") + ';modules.events({},notifications,()=>{});', world);
  const message = { type: "conversation-history-update", payload: { conversation_id: "c1" } };
  notifications.receive(message); recovered();
  assert.deepEqual(messages, [message, "gap"]);
  world.account = "another-principal";
  notifications.receive(message);
  assert.equal(messages.length, 2);
  assert.throws(() => patch.patchRenderer(patched.replace(patch.CHANGE_MARK, "")));
  assert.throws(() => patch.patchRenderer(CHUNK.replace('"conversation-history-update"===g.data.type', '"drift"===g.data.type')));
});
test("current semantic patch anchors are idempotent and incomplete/ambiguous patches fail closed", () => {
  for (const [source, fn] of [[MAIN, patch.patchMain], [PRELOAD, patch.patchPreload], [CHUNK, patch.patchRenderer]]) {
    const patched = fn(source); assert.notEqual(patched, source); assert.equal(fn(patched), patched);
    assert.throws(() => fn(patched + patch.MARK));
  }
  assert.throws(() => patch.patchMain(MAIN + MAIN));
  assert.throws(() => patch.patchRenderer(CHUNK.replace("/gizmos/snorlax/sidebar", "/changed")));
  assert.throws(() => patch.patchRenderer(CHUNK.replace("v.authenticatedAccountId", "v.changed")));
  assert.throws(() => patch.patchMain(MAIN, { mutationsEnabled: "true" }));
  assert.throws(() => patch.patchMain(MAIN, { allowDelete: true }));
});
test("extracted-app patch preflights all anchors before writing and feature defaults stay opt-in", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hydex-conversation-patch-fixture-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const build = path.join(directory, ".vite", "build"), assets = path.join(directory, "webview", "assets", "async");
  fs.mkdirSync(build, { recursive: true }); fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(build, "opaque-main.js"), MAIN); fs.writeFileSync(path.join(build, "preload.js"), PRELOAD);
  fs.writeFileSync(path.join(assets, "opaque-chunk.js"), CHUNK.replace("/gizmos/snorlax/sidebar", "/changed"));
  assert.throws(() => patch.patchExtracted(directory));
  assert.equal(fs.readFileSync(path.join(build, "opaque-main.js"), "utf8"), MAIN);
  const projectRoute = 'Request.safePost("/projects",{})';
  fs.writeFileSync(path.join(assets, "opaque-chunk.js"), CHUNK.replace(projectRoute, ""));
  assert.throws(() => patch.patchExtracted(directory), /missing native project|expected one native project/);
  fs.writeFileSync(path.join(assets, "projects.js"), projectRoute);
  assert.equal(patch.patchExtracted(directory).changed, true); assert.equal(patch.patchExtracted(directory).changed, false);
  const manifest = require("./feature.json"); assert.equal(manifest.defaultEnabled, false);
  assert.equal(patch.settingsOf().mutationsEnabled, false); assert.equal(patch.settingsOf().sharedProjectMovesEnabled, false);
});
test("feature resources stage with traversable directories, exact file modes and disabled cleanup", t => {
  const { stageEnabledLinuxFeatureInstall, enabledLinuxFeaturePackageDependencies } = require("../../scripts/lib/linux-features.js");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hydex-conversation-resource-fixture-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const featuresRoot = path.resolve(__dirname, ".."), config = path.join(directory, "features.json"), app = path.join(directory, "minimal-app-fixture");
  fs.mkdirSync(app); fs.writeFileSync(config, JSON.stringify({ enabled: ["chatgpt-conversation-api"] }));
  const options = { featuresRoot, featuresConfigPath: config };
  stageEnabledLinuxFeatureInstall(app, options);
  const installed = path.join(app, ".codex-linux/features/chatgpt-conversation-api");
  assert.equal(fs.statSync(installed).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(installed, "mcp.js")).mode & 0o777, 0o644);
  assert.equal(require(path.join(installed, "tools.js")).tools.length, 17);
  assert.equal(fs.existsSync(path.join(installed,"cache/mcp.py")),true);
  assert.equal(fs.statSync(path.join(installed,"cache/chat_api_cache/server.py")).mode & 0o777,0o644);
  assert.equal(fs.existsSync(path.join(installed,"cache/tests")),false);
  assert.equal(fs.existsSync(path.join(installed, "fixtures")), false);
  for (const packageFormat of ["deb", "rpm", "pacman"]) assert.ok(enabledLinuxFeaturePackageDependencies({ ...options, packageFormat }).includes("nodejs"));
  fs.writeFileSync(config, JSON.stringify({ enabled: [] }));
  stageEnabledLinuxFeatureInstall(app, options); assert.equal(fs.existsSync(installed), false);
});


// Reconstitution is opt-in and always uses the same native approval executor.
const reconstruction = require("./runtime/reconstitution.js");
const { installExperiments } = require("./renderer-experiments.js");
const nativeRequestBase = ({ action, model, parentMessageId, isDoNotRemember, thinkingEffort }) => ({
  action, model, parent_message_id: parentMessageId, is_do_not_remember: isDoNotRemember, thinking_effort: thinkingEffort,
  native_serializer_marker: "retained",
});
function importFixture() {
  const stamp = "2026-11-15T12:00:00Z";
  return { uuid: "11111111-1111-4111-8111-111111111111", name: "Synthetic import", created_at: stamp, updated_at: stamp,
    chat_messages: [{ uuid: "22222222-2222-4222-8222-222222222222", sender: "human", text: "Synthetic source",
      created_at: stamp, updated_at: stamp, content: [{ type: "text", text: "Synthetic source" }], attachments: [], files: [] }] };
}
function experimentBackend(backend) {
  const original = backend.call.bind(backend), tasks = new Map(); let issued = 0, continued = 0;
  backend.call = async (operation, args, context) => {
    if (operation === "experiment_cancel") return {task_id: args.task_id, status: "unknown"};
    if (operation === "experiment_status") {
      const task=tasks.get(args.task_id);if(!task)throw new ApiError("OPERATION_UNAVAILABLE","No retained renderer task");
      return clone({task_id:args.task_id,status:task.status,result:task.result});
    }
    if (operation === "experiment_continue") {
      const task=tasks.get(args.task_id); assert.equal(task.status,"prepared"); continued++;
      const raw=clone(task.result.branch_response.conversation);raw.conversation_id=task.id;
      for(const m of [message(task.op.user_message_id,"user","text",{parts:[task.op.text]}),message(`reply-${task.id}`,"assistant","text",{parts:["READY"]})]){
        raw.mapping[raw.current_node].children.push(m.id);raw.mapping[m.id]={id:m.id,parent:raw.current_node,children:[],message:m};raw.current_node=m.id;
      }
      backend.records.set(task.id,raw);task.status="completed";task.result={conversation_id:task.id,stream_complete:true,continuation_started:true};
      return clone({task_id:args.task_id,status:task.status,result:task.result});
    }
    if (operation !== "experiment_start") return original(operation, args, context);
    issued++; const op = args.operation, id = op.conversation_id && op.type === "send_message" ? op.conversation_id : `new-chat-${issued}`;
    let raw;
    if (op.type === "branch_chat") {
      raw = clone(backend.records.get(op.conversation_id)); raw.conversation_id = `draft-${id}`; raw.current_node = op.message_id;
      const task={id,op,status:"prepared",result:{branch_response:{conversation:raw,unknown_fixture_field:"retained-raw-branch-field"}}};tasks.set(args.task_id,task);
      return clone({task_id:args.task_id,status:task.status,result:task.result});
    }
    else {
      raw = op.type === "send_message" ? clone(backend.records.get(id)) : { conversation_id: id, title: "Synthetic", is_archived: false, gizmo_id: null, current_node: "root", mapping: { root: { id: "root", parent: null, children: [], message: null } } };
      const messages = op.type === "import_chat" ? op.history.chat_messages.map(m => message(m.uuid, m.sender === "human" ? "user" : "assistant", "text", {parts:[m.text]}))
        : [message(op.user_message_id, "user", "text", {parts:[op.text]}), message(`reply-${issued}`, "assistant", "text", {parts:["READY"]})];
      for (const m of messages) { raw.mapping[raw.current_node].children.push(m.id); raw.mapping[m.id]={id:m.id,parent:raw.current_node,children:[],message:m};raw.current_node=m.id; }
    }
    backend.records.set(id, raw);
    const result={task_id:args.task_id,status:"completed",result:{conversation_id:id,stream_complete:true}};tasks.set(args.task_id,result);return result;
  };
  const counter=()=>issued;counter.continuations=()=>continued;return counter;
}
test("experimental writes default off, use closed schemas and preview never mutates", async t => {
  const {service,backend} = fixture(t);
  await assert.rejects(preview(service,[{type:"create_chat",model:"native-model",text:"Synthetic",reason:"Test"}]), code("EXPERIMENTS_DISABLED"));
  assert.equal(backend.mutations.length,0);
  assert.equal(patch.settingsOf().experimentalChatWrites,false);
  assert.throws(()=>patch.settingsOf({experimentalChatWrites:"yes"}));
  assert.throws(()=>reconstruction.importPayload({...importFixture(),url:"https://example.test"}),code("INVALID_ARGUMENT"));
  const history=importFixture();history.chat_messages.push(clone(history.chat_messages[0]));
  assert.throws(()=>reconstruction.importPayload(history),code("INVALID_ARGUMENT"));
  assert.throws(()=>reconstruction.testFile({name:"../secret.txt",text:"x",synthetic:true}),code("INVALID_ARGUMENT"));
  assert.throws(()=>reconstruction.testFile({name:"test.txt",text:"x",synthetic:false}),code("INVALID_ARGUMENT"));
});
test("creating, importing and branching chats require one native exact-batch approval and verified readback", async t => {
  const {service,backend,approvals}=fixture(t,{settings:{experimentalChatWrites:true}}), issued=experimentBackend(backend);
  const plan=await preview(service,[{type:"create_chat",model:"native-model",text:"Synthetic prompt",reason:"Test"},
    {type:"import_chat",history:importFixture(),loss_report:"Text-only synthetic test",reason:"Test"},
    {type:"branch_chat",model:"native-model",text:"READY",conversation_id:"c1",reason:"Test"}]);
  assert.equal(issued(),0);assert.equal(approvals.length,0);
  const job=await finish(service,(await execute(service,plan)).job_id);
  assert.equal(job.status,"completed");assert.equal(issued(),3);assert.equal(approvals.length,1);
  assert.equal(job.entries.every(e=>e.status==="verified"),true);
  assert.equal(backend.records.get("c1").current_node,"reply");
  assert.equal((await service.undo({context:CONTEXT,job_id:job.id,approval:"request-native"})).status,"nothing_to_undo");
});
test("experimental rejection and parent/source races never issue writes", async t => {
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true},approve:async()=>false}), issued=experimentBackend(backend);
  const plan=await preview(service,[{type:"send_message",conversation_id:"c1",model:"native-model",text:"test",reason:"Test"}]);
  await assert.rejects(execute(service,plan),code("APPROVAL_DENIED"));assert.equal(issued(),0);
  service.approve=async()=>true;backend.records.get("c1").update_time++;
  await assert.rejects(execute(service,plan),code("CONCURRENT_UPDATE"));assert.equal(issued(),0);
  await assert.rejects(preview(service,[{type:"send_message",conversation_id:"c4",model:"native-model",text:"test",reason:"Test"}]),code("OPERATION_UNAVAILABLE"));
});
test("native memory settings are inherited, frozen for approval and changed only by an explicit boolean",async t=>{
  const {service,backend,approvals}=fixture(t,{settings:{experimentalChatWrites:true}}),issued=experimentBackend(backend);
  backend.records.get("c1").is_do_not_remember=true;
  const create=await preview(service,[{type:"create_chat",model:"native-model",text:"READY",reason:"Native persistent default"}]);
  assert.equal(create.operations[0].is_do_not_remember,false);
  for(const type of ["send_message","branch_chat"]){
    const inherited=await preview(service,[{type,conversation_id:"c1",model:"native-model",text:"READY",reason:"Inherit source"}]);
    assert.equal(inherited.operations[0].is_do_not_remember,true);
    const overridden=await preview(service,[{type,conversation_id:"c1",model:"native-model",text:"READY",is_do_not_remember:false,thinking_effort:null,reason:"Explicit override"}]);
    assert.equal(overridden.operations[0].is_do_not_remember,false);
  }
  const override=await preview(service,[{type:"create_chat",model:"native-model",text:"READY",is_do_not_remember:true,thinking_effort:null,reason:"Explicit native flag"}]);
  const job=await finish(service,(await execute(service,override)).job_id);
  assert.equal(job.status,"completed");assert.equal(approvals[0].plan.operations[0].is_do_not_remember,true);assert.equal(issued(),1);
  assert.equal((await service.status()).capabilities.native_request_settings_revision,2);
  for(const value of [null,"false",0,{}])await assert.rejects(preview(service,[{type:"create_chat",model:"native-model",text:"READY",is_do_not_remember:value,reason:"Reject coercion"}]),code("INVALID_ARGUMENT"));
  await assert.rejects(preview(service,[{type:"import_chat",history:importFixture(),loss_report:"Text only",is_do_not_remember:false,thinking_effort:null,reason:"Reject unrelated field"}]),code("INVALID_ARGUMENT"));
});
test("changed source settings and unsupported modes cannot issue a completion",async t=>{
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}}),issued=experimentBackend(backend);
  backend.records.get("c1").is_do_not_remember=false;
  const plan=await preview(service,[{type:"send_message",conversation_id:"c1",model:"native-model",text:"READY",reason:"Race check"}]);
  service.approve=async()=>{backend.records.get("c1").is_do_not_remember=true;return true;};
  await assert.rejects(execute(service,plan),code("CONCURRENT_UPDATE"));assert.equal(issued(),0);
  for(const [key,value,expected] of [["is_temporary_chat",true,"OPERATION_UNAVAILABLE"],["conversation_origin","tpp","RESOURCE_SCOPE_MISMATCH"],["conversation_origin","flora","OPERATION_UNAVAILABLE"],["business_agent_conversation_mode","published","OPERATION_UNAVAILABLE"],["is_do_not_remember","false","UNSUPPORTED_FORMAT"]]){
    const raw=tree("c1");raw[key]=value;backend.records.set("c1",raw);
    await assert.rejects(preview(service,[{type:"send_message",conversation_id:"c1",model:"native-model",text:"READY",reason:"Reject unsupported source mode"}]),code(expected));
  }
});
test("thinking effort is captured from the selected source point and bound to approval",async t=>{
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}});
  const raw=backend.records.get("c1");
  Object.assign(raw.mapping.reply.message.metadata,{model_slug:"native-model",thinking_effort:"max"});
  const newer=message("newer","assistant","text",{parts:["Later reply"]},{channel:"final",metadata:{model_slug:"native-model",thinking_effort:"high"}});
  raw.mapping.reply.children.push(newer.id);raw.mapping[newer.id]={id:newer.id,parent:"reply",children:[],message:newer};raw.current_node=newer.id;
  const branch=await preview(service,[{type:"branch_chat",conversation_id:"c1",message_id:"reply",model:"native-model",text:"READY",reason:"Match branch point"}]);
  assert.equal(branch.operations[0].thinking_effort,"max");
  const continuation=await preview(service,[{type:"send_message",conversation_id:"c1",model:"native-model",text:"READY",reason:"Match current point"}]);
  assert.equal(continuation.operations[0].thinking_effort,"high");
  for(const value of [null,"max"]){
    const explicit=await preview(service,[{type:"send_message",conversation_id:"c1",model:"native-model",text:"READY",thinking_effort:value,reason:"Explicit effort"}]);
    assert.equal(explicit.operations[0].thinking_effort,value);
  }
  const switched=await preview(service,[{type:"send_message",conversation_id:"c1",model:"different-model",text:"READY",reason:"Model switch"}]);
  assert.equal(switched.operations[0].thinking_effort,null);
  const fresh=await preview(service,[{type:"create_chat",model:"native-model",text:"READY",reason:"Native default"}]);
  assert.equal(fresh.operations[0].thinking_effort,null);
});
test("effort validation and source effort races fail before any generation",async t=>{
  const {service,backend,approvals}=fixture(t,{settings:{experimentalChatWrites:true}}),issued=experimentBackend(backend);
  for(const value of [0,true,{},[],"","MAX","max;fetch", "x".repeat(33)])
    await assert.rejects(preview(service,[{type:"create_chat",model:"native-model",text:"READY",thinking_effort:value,reason:"Reject malformed effort"}]),code("INVALID_ARGUMENT"));
  await assert.rejects(preview(service,[{type:"import_chat",history:importFixture(),loss_report:"Text only",thinking_effort:"max",reason:"Reject unrelated field"}]),code("INVALID_ARGUMENT"));
  const raw=backend.records.get("c1");Object.assign(raw.mapping.reply.message.metadata,{model_slug:"native-model",thinking_effort:{untrusted:"max"}});
  await assert.rejects(preview(service,[{type:"send_message",conversation_id:"c1",model:"native-model",text:"READY",reason:"Malformed source effort"}]),code("UNSUPPORTED_FORMAT"));
  raw.mapping.reply.message.metadata.thinking_effort="max";
  const plan=await preview(service,[{type:"send_message",conversation_id:"c1",model:"native-model",text:"READY",reason:"Effort race"}]);
  service.approve=async()=>{raw.mapping.reply.message.metadata.thinking_effort="high";return true;};
  await assert.rejects(execute(service,plan),code("CONCURRENT_UPDATE"));assert.equal(issued(),0);
  const fresh=await preview(service,[{type:"create_chat",model:"native-model",text:"READY",reason:"Legacy effort omission"}]);
  const stored=service.journal.plan(fresh.plan_id);delete stored.operations[0].thinking_effort;
  const {hash,...body}=stored;stored.hash=require("./runtime/common.js").digest(body);atomicJson(service.journal.file("plan",stored.id),stored);
  await assert.rejects(execute(service,fresh),code("PLAN_INTEGRITY"));assert.equal(issued(),0);assert.equal(approvals.length,0);
  await reconstruction.preflight(service,stored.operations[0],CONTEXT,{status:"uncertain"});assert.equal(issued(),0);
});
test("legacy unissued plans need a fresh settings preview while issued outcomes remain reconcilable",async t=>{
  const {service,backend,approvals}=fixture(t,{settings:{experimentalChatWrites:true}}),issued=experimentBackend(backend);
  const plan=await preview(service,[{type:"create_chat",model:"native-model",text:"READY",reason:"Legacy preview"}]);
  const stored=service.journal.plan(plan.plan_id);delete stored.operations[0].is_do_not_remember;
  const {hash,...body}=stored;stored.hash=require("./runtime/common.js").digest(body);atomicJson(service.journal.file("plan",stored.id),stored);
  await assert.rejects(execute(service,plan),code("PLAN_INTEGRITY"));assert.equal(issued(),0);assert.equal(approvals.length,0);
  await reconstruction.preflight(service,stored.operations[0],CONTEXT,{status:"uncertain"});assert.equal(issued(),0);
});
test("uncertain chat creation is durable and never submitted a second time", async t => {
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}});let issued=0;
  backend.hook=async name=>{if(name==="experiment_start"){issued++;throw new ApiError("NATIVE_TIMEOUT","Synthetic lost response");}};
  const plan=await preview(service,[{type:"create_chat",model:"native-model",text:"test",reason:"Test"}]);
  const first=await finish(service,(await execute(service,plan)).job_id);
  assert.equal(first.entries[0].status,"uncertain");assert.equal(issued,1);
  const second=await finish(service,(await execute(service,plan,{resume_job_id:first.id})).job_id);
  assert.equal(second.entries[0].status,"uncertain");assert.equal(issued,1);
});
test("import readback mismatch retains the new identity and reports a fidelity failure", async t => {
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}});experimentBackend(backend);
  const original=backend.call.bind(backend);
  backend.call=async(name,args,context)=>{const r=await original(name,args,context);if(name==="experiment_start")backend.records.get(r.result.conversation_id).mapping[importFixture().chat_messages[0].uuid].message.content.parts=["Changed"];return r;};
  const plan=await preview(service,[{type:"import_chat",history:importFixture(),loss_report:"Text-only",reason:"Test"}]);
  const job=await finish(service,(await execute(service,plan)).job_id);
  assert.equal(job.entries[0].status,"uncertain");assert.equal(job.entries[0].error.code,"IMPORT_FIDELITY_MISMATCH");
  assert.ok(job.entries[0].result.conversation_id);
});
test("renderer tasks reuse native transport, retain upload IDs, and reject duplicate-task changes",async()=>{
  let starts=0,uploads=0,callbacks;const requests=[];
  const client={requestBase:nativeRequestBase,transport:{startCompletionStream:async options=>{starts++;callbacks=options;requests.push(options.request);return {streamRequestId:"stream-1"};},cancelStream:()=>{}},
    upload:async()=>{uploads++;return {id:"file-synthetic",name:"canary.txt",size:4,mimeType:"text/plain"};}};
  const originalFile=globalThis.File;globalThis.File??=class {constructor(parts,name,options){this.name=name;this.type=options.type;}};
  try{
    const run=installExperiments(()=>client,()=>({}),()=>CONTEXT);
    const env={before:CONTEXT,options:x=>x,assertRequestCurrent:()=>{}};
    const operation={type:"create_chat",model:"native-model",text:"Read file",is_do_not_remember:false,thinking_effort:null,user_message_id:"frozen-message",parent_message_id:"root",test_file:{name:"canary.txt",text:"held-out"}};
    const args={task_id:"task-1",operation};await run("experiment_start",args,env);
    await new Promise(r=>setImmediate(r));await run("experiment_start",args,env);
    assert.equal(starts,1);assert.equal(uploads,1);assert.equal(requests[0].messages[0].metadata.attachments[0].id,"file-synthetic");
    assert.equal(requests[0].is_do_not_remember,false);assert.equal(requests[0].native_serializer_marker,"retained");
    assert.deepEqual(requests[0].supported_encodings,["v1"]);
    assert.equal(JSON.stringify(requests[0]).includes("held-out"),false);
    callbacks.onDecodedEvent({update:{conversationId:"new-native-chat"}});callbacks.onComplete();
    const result=await run("experiment_status",{task_id:"task-1"},env);
    assert.equal(result.status,"completed");assert.equal(result.result.file_id,"file-synthetic");assert.equal(result.result.conversation_id,"new-native-chat");
    await assert.rejects(run("experiment_start",{...args,operation:{...operation,text:"Changed"}},env));
    await assert.rejects(run("experiment_status",{task_id:"task-1"},{...env,before:{...CONTEXT,account_id:"other"}}));
  }finally{globalThis.File=originalFile;}
});
test("experimental patch resolution is unique, opt-in, idempotent and fails closed on native drift",()=>{
  const transport='transport(e,t,n){n.d(t,{client:()=>H});class F{async startCompletionStream(o){Request.streamPost("/f/conversation",o)}}let H=(0,s.vP)(c.u,({scope:e})=>new F(e));}';
  const upload='upload(e,t,n){n.d(t,{uploadChatGptConversationFile:()=>b});function b(){}}';
  const settings='requestSettings(e,t,n){n.d(t,{base:()=>defaults});function defaults({isDoNotRemember:d,thinkingEffort:e}){return{is_do_not_remember:d,thinking_effort:e,history_and_training_disabled:undefined,timezone_offset_min:0,parent_message_id:1}}}';
  const routes='experimentalRoutes(e,t,n){let x=["/conversation/new_branch",{branching_from_conversation_id:1,branching_from_message_id:2,is_do_not_remember:true,thinking_effort:null,parent_message_id:1,mime_type:e.mimeType,supported_encodings:["v1"]}];}';
  const chunk=CHUNK.replace('routes(e,t,n){',`${transport},${upload},${settings},${routes},routes(e,t,n){`);
  const importer='const guard="X-OpenAI-Expected-Account-Id";Request.safePost("/data-import/conversation",{requestBody:{source:q,conversation:a.source},additionalHeaders:{[r.zBc]:U.accountId}})';
  const patched=patch.patchRenderer(chunk,{experimentalChatWrites:true},importer);
  assert.equal(patch.patchRenderer(patched,{experimentalChatWrites:true},importer),patched);
  assert.throws(()=>patch.patchRenderer(chunk,{experimentalChatWrites:true},""));
  assert.throws(()=>patch.patchRenderer(chunk.replace('"/f/conversation"','"/wrong"'),{experimentalChatWrites:true},importer));
  assert.throws(()=>patch.patchRenderer(chunk.replace('branching_from_message_id:','changed_branch_field:'),{experimentalChatWrites:true},importer));
  assert.throws(()=>patch.patchRenderer(chunk.replace('is_do_not_remember:d','wrong_native_setting:d'),{experimentalChatWrites:true},importer));
  assert.throws(()=>patch.patchRenderer(chunk.replace('thinking_effort:e','wrong_effort:e'),{experimentalChatWrites:true},importer));
  assert.throws(()=>patch.patchRenderer(chunk.replace('thinkingEffort:e','wrongEffort:e'),{experimentalChatWrites:true},importer));
  assert.throws(()=>patch.patchRenderer(chunk.replace('supported_encodings:["v1"]','supported_encodings:["v2"]'),{experimentalChatWrites:true},importer));
  assert.throws(()=>patch.patchRenderer(chunk.replace(settings,settings+','+settings.replace('requestSettings(','otherSettings(')),{experimentalChatWrites:true},importer));
  assert.throws(()=>patch.patchRenderer(chunk,{experimentalChatWrites:true},importer.replace('"X-OpenAI-Expected-Account-Id"','"wrong-header"')));
  assert.throws(()=>patch.patchRenderer(patched,{}));
});
test("renderer carries frozen thinking effort through the native serializer and rejects changes",async()=>{
  const env={before:CONTEXT,options:x=>x,assertRequestCurrent(){}};
  const operation={type:"create_chat",model:"native-model",text:"READY",is_do_not_remember:false,thinking_effort:"max",parent_message_id:"root",user_message_id:"user"};
  const requests=[];
  const valid=installExperiments(()=>({requestBase:nativeRequestBase,transport:{startCompletionStream:async o=>{requests.push(o.request);return{streamRequestId:"effort-stream"};}}}),()=>({}),()=>CONTEXT);
  await valid("experiment_start",{task_id:"max-effort",operation},env);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests.length,1);assert.equal(requests[0].thinking_effort,"max");assert.equal(requests[0].native_serializer_marker,"retained");
  for(const altered of [undefined,"high"]){
    let issued=0;
    const invalid=installExperiments(()=>({requestBase:input=>({...nativeRequestBase(input),thinking_effort:altered}),transport:{startCompletionStream:async()=>{issued++;}}}),()=>({}),()=>CONTEXT);
    await invalid("experiment_start",{task_id:"altered-effort",operation},env);await new Promise(resolve=>setImmediate(resolve));
    assert.equal((await invalid("experiment_status",{task_id:"altered-effort"},env)).status,"uncertain");assert.equal(issued,0);
  }
  const legacy={...operation};delete legacy.thinking_effort;
  await assert.rejects(valid("experiment_start",{task_id:"legacy-effort",operation:legacy},env),code("OPERATION_UNAVAILABLE"));
});
test("renderer refuses a missing frozen setting or a native serializer that changes it",async()=>{
  let issued=0;
  const run=installExperiments(()=>({requestBase:input=>({...nativeRequestBase(input),is_do_not_remember:true}),transport:{startCompletionStream:async()=>{issued++;}}}),()=>({}),()=>CONTEXT);
  const env={before:CONTEXT,options:x=>x,assertRequestCurrent(){}};
  const operation={type:"create_chat",model:"native-model",text:"READY",parent_message_id:"root",user_message_id:"user"};
  await assert.rejects(run("experiment_start",{task_id:"legacy-no-setting",operation},env),code("OPERATION_UNAVAILABLE"));
  await run("experiment_start",{task_id:"changed-setting",operation:{...operation,is_do_not_remember:false,thinking_effort:null}},env);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await run("experiment_status",{task_id:"changed-setting"},env)).status,"uncertain");assert.equal(issued,0);
});


test("lost start response is recovered by local task lookup without resubmission",async t=>{
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}});const issued=experimentBackend(backend),original=backend.call.bind(backend);let retained;
  backend.call=async(name,args,context)=>{if(name==="experiment_status")return retained;const result=await original(name,args,context);if(name==="experiment_start"){retained=result;throw new ApiError("NATIVE_TIMEOUT","Lost response");}return result;};
  const plan=await preview(service,[{type:"create_chat",model:"native-model",text:"Synthetic",reason:"Test"}]);
  const first=await finish(service,(await execute(service,plan)).job_id);assert.equal(first.entries[0].status,"uncertain");
  const resumed=await finish(service,(await execute(service,plan,{resume_job_id:first.id})).job_id);
  assert.equal(resumed.entries[0].status,"verified");assert.equal(issued(),1);
});
test("an import source digest must match the actual current snapshot",async t=>{
  const {service}=fixture(t,{settings:{experimentalChatWrites:true}});
  await assert.rejects(preview(service,[{type:"import_chat",source_conversation_id:"c1",source_snapshot_sha256:"0".repeat(64),history:importFixture(),loss_report:"Text-only",reason:"Test"}]),code("CONCURRENT_UPDATE"));
});
test("native branch preparation waits for a journal acknowledgement and uses official continuation fields exactly once",async()=>{
  const requests=[],completions=[];let callbacks;
  const response={conversation:tree("unpersisted-draft"),unknown_field:{keep:true}};
  const run=installExperiments(()=>({requestBase:nativeRequestBase,transport:{startCompletionStream:async options=>{completions.push(options.request);callbacks=options;return {streamRequestId:"branch-stream"};}}}),
    ()=>({safePost:async(route,options)=>{requests.push([route,options.requestBody]);return response;}}),()=>CONTEXT);
  const env={before:CONTEXT,options:x=>x,assertRequestCurrent(){}};
  await run("experiment_start",{task_id:"branch-task",operation:{type:"branch_chat",model:"native-model",text:"READY",is_do_not_remember:true,thinking_effort:null,conversation_id:"c1",message_id:"reply",user_message_id:"initial-message"}},env);
  await new Promise(r=>setImmediate(r));const task=await run("experiment_status",{task_id:"branch-task"},env);
  assert.equal(task.result.conversation_id,undefined);assert.equal(task.status,"prepared");assert.deepEqual(task.result.branch_response,response);assert.equal(completions.length,0);
  await run("experiment_continue",{task_id:"branch-task"},env);await run("experiment_continue",{task_id:"branch-task"},env);
  await new Promise(r=>setImmediate(r));
  assert.equal(completions.length,1);assert.equal(requests.length,1);assert.equal(requests[0][0],"/conversation/new_branch");
  assert.equal(completions[0].branching_from_conversation_id,"c1");assert.equal(completions[0].branching_from_message_id,"reply");
  assert.equal(completions[0].parent_message_id,"reply");assert.equal(Object.hasOwn(completions[0],"conversation_id"),false);
  assert.equal(completions[0].is_do_not_remember,true);assert.equal(completions[0].native_serializer_marker,"retained");
  callbacks.onDecodedEvent({conversationId:"persisted-branch"});callbacks.onComplete();
  const done=await run("experiment_status",{task_id:"branch-task"},env);
  assert.equal(done.result.conversation_id,"persisted-branch");assert.equal(done.status,"completed");assert.equal(done.result.branch_response,undefined);
});

test("a comparison preview freezes one shared source and honors a long body interval", async t => {
  let now=Date.now();const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true,minDelayMs:500},clock:()=>now,sleep:async ms=>{now+=ms;}});
  const slot=service.pacing.slot(CONTEXT,"conversation",true);slot.bucket.interval_ms=43350;slot.bucket.next_request_ms=now+43350;
  const hash=require("./runtime/common.js").digest([backend.records.get("c1")]);
  const plan=await preview(service,[{type:"branch_chat",model:"native-model",text:"READY",conversation_id:"c1",reason:"Test shared source"},
    ...[1,2].map(()=>({type:"import_chat",source_conversation_id:"c1",source_snapshot_sha256:hash,history:importFixture(),loss_report:"Text-only",reason:"Test shared source"}))]);
  assert.equal(backend.calls.filter(c=>c.operation==="conversation").length,1);
  assert.equal(plan.operations.every(op=>op.expected_source.hash===hash),true);
  assert.equal(slot.bucket.interval_ms,43350);assert.ok(now>=slot.bucket.next_request_ms-43350);
  await service.preflight(service.journal.plan(plan.plan_id));
  assert.equal(backend.calls.filter(c=>c.operation==="conversation").length,2);
  backend.records.get("c1").update_time++;
  await assert.rejects(service.preflight(service.journal.plan(plan.plan_id)),code("CONCURRENT_UPDATE"));
  assert.equal(backend.mutations.length,0);
});
test("preflight refreshes one source per phase and paced job verification completes",async t=>{
  let now=Date.now();const {service,backend,approvals}=fixture(t,{settings:{experimentalChatWrites:true,minDelayMs:500},clock:()=>now,sleep:async ms=>{now+=ms;}});
  experimentBackend(backend);const slot=service.pacing.slot(CONTEXT,"conversation",true);slot.bucket.interval_ms=43350;
  const plan=await preview(service,[{type:"branch_chat",model:"native-model",text:"READY",conversation_id:"c1",reason:"Test paced branch"}]);
  const job=await finish(service,(await execute(service,plan)).job_id);
  assert.equal(job.status,"completed");assert.equal(job.entries[0].status,"verified");assert.equal(approvals.length,1);
  assert.equal(slot.bucket.interval_ms,43350);
  assert.equal(backend.records.get("c1").current_node,"reply");
});
test("five independent source checks respect pacing through preview and both approval preflights",async t=>{
  const started=Date.now();let now=started;
  const {service,backend,approvals}=fixture(t,{settings:{experimentalChatWrites:true,minDelayMs:500},clock:()=>now,sleep:async ms=>{now+=ms;}});
  for(let i=2;i<=5;i++){const raw=clone(backend.records.get("c1"));raw.conversation_id=`c${i}`;backend.records.set(`c${i}`,raw);}
  const slot=service.pacing.slot(CONTEXT,"conversation",true);slot.bucket.interval_ms=43350;
  const plan=await preview(service,Array.from({length:5},(_,i)=>({type:"branch_chat",model:"native-model",text:"READY",conversation_id:`c${i+1}`,reason:"Test paced batch"})));
  assert.ok(now-started>120000);assert.equal(backend.calls.filter(c=>c.operation==="conversation").length,5);
  // Exercise execute's two fresh preflights without issuing any test writes.
  service.start=()=>({job_id:"test-no-writes"});
  await execute(service,plan);
  assert.equal(backend.calls.filter(c=>c.operation==="conversation").length,15);
  assert.equal(approvals.length,1);assert.equal(backend.mutations.length,0);
});
test("scheduled reads remain bounded and a rate limit is never replayed interactively",async t=>{
  const {service,backend}=fixture(t);let attempts=0;
  backend.hook=async name=>{if(name==="conversation"){attempts++;throw new ApiError("RATE_LIMITED","Synthetic limit",{retry_at_ms:Date.now()+60000});}};
  await assert.rejects(preview(service,[op("rename",{title:"After"})]),code("RATE_LIMITED"));
  assert.equal(attempts,1);assert.equal(backend.mutations.length,0);
  const hold=setTimeout(()=>{},100);
  try{
    await assert.rejects(service.scheduledReads(CONTEXT,signal=>new Promise((resolve,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true})),5),code("PACING_WAIT"));
  }finally{clearTimeout(hold);}
});

test("a branch requires explicit initialization text and model in its approved preview",async t=>{
  const {service}=fixture(t,{settings:{experimentalChatWrites:true}});
  await assert.rejects(preview(service,[{type:"branch_chat",conversation_id:"c1",reason:"Test missing initialization"}]),code("INVALID_ARGUMENT"));
});
test("branch preparation is privately journaled before continuation and omitted from public job bodies",async t=>{
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}}),issued=experimentBackend(backend),original=backend.call.bind(backend);
  let durable;
  backend.call=async(name,args,context)=>{
    if(name==="experiment_continue"){
      durable=service.journal.jobs()[0];
      assert.equal(durable.entries[0].continuation_intent,true);
      assert.equal(durable.entries[0].result.branch_response.unknown_fixture_field,"retained-raw-branch-field");
      assert.equal(durable.entries[0].result.branch_response.access_token,"[redacted]");
    }
    const result=await original(name,args,context);
    if(name==="experiment_start")result.result.branch_response.access_token="synthetic-credential";
    return result;
  };
  const plan=await preview(service,[{type:"branch_chat",conversation_id:"c1",model:"native-model",text:"READY",reason:"Test initialization"}]);
  const job=await finish(service,(await execute(service,plan)).job_id);assert.equal(job.status,"completed");
  assert.equal(issued(),1);assert.equal(issued.continuations(),1);assert.equal(backend.records.get("c1").current_node,"reply");
  assert.equal(backend.calls.some(call=>call.args.id?.startsWith("draft-")),false);
  const exposed=await dispatch(service,"chatgpt_get_job_status",{context:CONTEXT,job_id:job.id});
  assert.equal(exposed.entries[0].result.branch_response.retained_in_private_journal,true);
  assert.equal(JSON.stringify(exposed).includes("retained-raw-branch-field"),false);
  assert.equal(JSON.stringify(service.journal.job(job.id)).includes("synthetic-credential"),false);
});
test("a source race after preparation prevents the separate branch completion",async t=>{
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}}),issued=experimentBackend(backend),original=backend.call.bind(backend);
  backend.call=async(name,args,context)=>{const result=await original(name,args,context);if(name==="experiment_start")backend.records.get("c1").update_time++;return result;};
  const plan=await preview(service,[{type:"branch_chat",conversation_id:"c1",model:"native-model",text:"READY",reason:"Test source race"}]);
  const job=await finish(service,(await execute(service,plan)).job_id);
  assert.equal(job.entries[0].error.code,"CONCURRENT_UPDATE");assert.equal(issued(),1);assert.equal(issued.continuations(),0);
  assert.ok(job.entries[0].result.branch_response);assert.equal(job.entries[0].result.conversation_id,undefined);
});
test("a lost branch continuation reply reconciles the same task without another generation",async t=>{
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}}),issued=experimentBackend(backend),original=backend.call.bind(backend);let lost=true;
  backend.call=async(name,args,context)=>{const result=await original(name,args,context);if(name==="experiment_continue"&&lost){lost=false;throw new ApiError("NATIVE_TIMEOUT","Lost continuation reply");}return result;};
  const plan=await preview(service,[{type:"branch_chat",conversation_id:"c1",model:"native-model",text:"READY",reason:"Test lost reply"}]);
  const paused=await finish(service,(await execute(service,plan)).job_id);assert.equal(paused.entries[0].status,"uncertain");
  const done=await finish(service,(await execute(service,plan,{resume_job_id:paused.id})).job_id);
  assert.equal(done.status,"completed");assert.equal(issued(),1);assert.equal(issued.continuations(),1);
});
test("cancelling a prepared renderer draft cannot launch its completion",async()=>{
  let generations=0;const env={before:CONTEXT,options:x=>x,assertRequestCurrent(){}};
  const run=installExperiments(()=>({requestBase:nativeRequestBase,transport:{startCompletionStream:async()=>{generations++;}}}),()=>({safePost:async()=>({conversation:tree("draft")})}),()=>CONTEXT);
  await run("experiment_start",{task_id:"cancel-branch",operation:{type:"branch_chat",conversation_id:"c1",message_id:"reply",model:"native-model",text:"READY",is_do_not_remember:false,thinking_effort:null}},env);
  await new Promise(resolve=>setImmediate(resolve));await run("experiment_cancel",{task_id:"cancel-branch"},env);
  const task=await run("experiment_continue",{task_id:"cancel-branch"},env);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(task.status,"uncertain");assert.equal(generations,0);
});
test("invalid native branch preparations never reach the completion transport",async t=>{
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}}),issued=experimentBackend(backend),original=backend.call.bind(backend);
  backend.call=async(name,args,context)=>{const result=await original(name,args,context);if(name==="experiment_start")delete result.result.branch_response.conversation.mapping.reply;return result;};
  const plan=await preview(service,[{type:"branch_chat",conversation_id:"c1",model:"native-model",text:"READY",reason:"Test incomplete preparation"}]);
  const job=await finish(service,(await execute(service,plan)).job_id);
  assert.equal(job.entries[0].status,"uncertain");assert.equal(issued.continuations(),0);assert.equal(job.entries[0].continuation_intent,undefined);
});
test("renderer loss after an uncertain branch continuation never repeats either write",async t=>{
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}}),issued=experimentBackend(backend),original=backend.call.bind(backend);let lost=false;
  backend.call=async(name,args,context)=>{
    if(name==="experiment_status"&&lost)throw new ApiError("OPERATION_UNAVAILABLE","Renderer was restarted");
    const result=await original(name,args,context);
    if(name==="experiment_continue"){lost=true;throw new ApiError("NATIVE_TIMEOUT","Lost reply followed by renderer exit");}
    return result;
  };
  const plan=await preview(service,[{type:"branch_chat",conversation_id:"c1",model:"native-model",text:"READY",reason:"Test renderer loss"}]);
  const paused=await finish(service,(await execute(service,plan)).job_id);
  const stopped=await finish(service,(await execute(service,plan,{resume_job_id:paused.id})).job_id);
  assert.equal(stopped.entries[0].status,"uncertain");assert.equal(stopped.error.code,"UNCERTAIN_MUTATION");
  assert.equal(issued(),1);assert.equal(issued.continuations(),1);assert.ok(stopped.entries[0].result.branch_response);
});
test("native imports send the SDK expected-account guard and retain full response data",async()=>{
  const requests=[],response={status:"success",conversation_id:"imported-chat",already_imported:false,unknown_field:{keep:true}};
  const run=installExperiments(()=>({}),()=>({safePost:async(route,options)=>{requests.push({route,options});return response;}}),()=>CONTEXT);
  const env={before:CONTEXT,assertRequestCurrent(){},options:(extra,headers)=>({...extra,additionalHeaders:headers})};
  await run("experiment_start",{task_id:"guarded-import",operation:{type:"import_chat",history:importFixture()}},env);
  await new Promise(resolve=>setImmediate(resolve));const task=await run("experiment_status",{task_id:"guarded-import"},env);
  assert.equal(requests.length,1);assert.equal(requests[0].options.additionalHeaders["X-OpenAI-Expected-Account-Id"],CONTEXT.workspace_id);
  assert.deepEqual(requests[0].options.requestBody,{source:"claude",conversation:importFixture()});
  assert.equal(task.status,"completed");assert.deepEqual(task.result.import_response,response);
});
test("native import HTTP failures retain only safe status diagnostics without replay",async()=>{
  let issued=0;const run=installExperiments(()=>({}),()=>({safePost:async()=>{issued++;throw Object.assign(new Error("Synthetic private error body"),{status:404,authorization:"synthetic-secret"});}}),()=>CONTEXT);
  const env={before:CONTEXT,assertRequestCurrent(){},options:x=>x};const args={task_id:"failed-import",operation:{type:"import_chat",history:importFixture()}};
  await run("experiment_start",args,env);await new Promise(resolve=>setImmediate(resolve));await run("experiment_start",args,env);
  const task=await run("experiment_status",{task_id:args.task_id},env);
  assert.equal(issued,1);assert.deepEqual(task.error,{code:"BACKEND_ERROR",status:404});assert.equal(JSON.stringify(task).includes("synthetic-secret"),false);
});
test("failed import response bodies remain private while native error details are reviewable",async t=>{
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}});
  backend.hook=async(name,args)=>name==="experiment_start"?{task_id:args.task_id,status:"uncertain",result:{import_status:"skipped",import_response:{status:"skipped",private_note:"retained-import-response",access_token:"synthetic-credential"}},error:{code:"BACKEND_ERROR",status:422}}:undefined;
  const plan=await preview(service,[{type:"import_chat",history:importFixture(),loss_report:"Text only",reason:"Test skipped response"}]);
  const job=await finish(service,(await execute(service,plan)).job_id);
  assert.equal(job.error.details.native_error.status,422);assert.equal(job.entries[0].result.import_response.private_note,"retained-import-response");
  assert.equal(job.entries[0].result.import_response.access_token,"[redacted]");
  const exposed=await dispatch(service,"chatgpt_get_job_status",{context:CONTEXT,job_id:job.id});
  assert.equal(exposed.entries[0].result.import_response.retained_in_private_journal,true);assert.equal(JSON.stringify(exposed).includes("retained-import-response"),false);
  assert.equal(exposed.approved_operation_sha256[0],require("./runtime/common.js").digest(plan.operations[0]));
});
test("existing imports require explicit reuse approval and exact text-role readback",async t=>{
  for(const mode of ["denied","exact","changed"])await t.test(mode,async sub=>{
    const {service,backend}=fixture(sub,{settings:{experimentalChatWrites:true}}),history=importFixture(),m=message(history.chat_messages[0].uuid,"user","text",{parts:[mode==="changed"?"Different source":history.chat_messages[0].text]});
    backend.records.set("existing-import",{conversation_id:"existing-import",title:"Existing",is_archived:false,gizmo_id:null,current_node:m.id,mapping:{root:{id:"root",parent:null,children:[m.id],message:null},[m.id]:{id:m.id,parent:"root",children:[],message:m}}});
    backend.hook=async(name,args)=>name==="experiment_start"?{task_id:args.task_id,status:"completed",result:{conversation_id:"existing-import",import_status:"success",already_imported:true}}:undefined;
    const plan=await preview(service,[{type:"import_chat",history,loss_report:"Text only",reason:"Test exact existing import",...(mode!=="denied"?{reuse_existing:true}:{})}]);
    const job=await finish(service,(await execute(service,plan)).job_id);
    if(mode==="exact"){assert.equal(job.status,"completed");assert.equal(job.entries[0].after.reused_existing,true);}
    else assert.equal(job.entries[0].error.code,mode==="denied"?"IMPORT_NOT_CREATED":"IMPORT_FIDELITY_MISMATCH");
  });
});

test("URL allow-list order cannot invalidate a frozen message context and raw provenance stays intact",async t=>{
  const {service,backend}=fixture(t,{settings:{experimentalChatWrites:true}});
  backend.records.get("c1").safe_urls=["https://example.test/b","https://example.test/a"];
  const raw=clone(backend.records.get("c1")),rawHash=require("./runtime/common.js").digest([raw]);
  const plan=await preview(service,[{type:"send_message",conversation_id:"c1",model:"native-model",text:"Recall",reason:"Test URL order"}]);
  assert.equal(plan.operations[0].expected_source.hash,rawHash);
  backend.records.get("c1").safe_urls.reverse();
  await service.preflight(service.journal.plan(plan.plan_id));
  assert.notEqual(require("./runtime/common.js").digest([backend.records.get("c1")]),rawHash);
  assert.deepEqual(raw.safe_urls,["https://example.test/b","https://example.test/a"]);
  assert.deepEqual(backend.records.get("c1").safe_urls,["https://example.test/a","https://example.test/b"]);
  assert.equal(service.journal.plan(plan.plan_id).operations[0].expected_source.hash,rawHash);
});
test("URL membership, message data, opaque fields and parent changes still invalidate approval",async t=>{
  for(const change of ["url","message","opaque","parent"])await t.test(change,async sub=>{
    const {service,backend}=fixture(sub,{settings:{experimentalChatWrites:true}});backend.records.get("c1").safe_urls=["https://example.test/a","https://example.test/b"];
    const plan=await preview(service,[{type:"send_message",conversation_id:"c1",model:"native-model",text:"Recall",reason:"Test context race"}]);
    const raw=backend.records.get("c1");
    if(change==="url")raw.safe_urls[0]="https://example.test/changed";
    else if(change==="message")raw.mapping.user.message.content.parts=["Changed"];
    else if(change==="opaque")raw.mapping.reply.message.metadata.encrypted_reasoning="different-opaque-state";
    else raw.current_node="alternate";
    await assert.rejects(service.preflight(service.journal.plan(plan.plan_id)),code("CONCURRENT_UPDATE"));
    assert.equal(backend.mutations.length,0);
  });
});
test("snapshot comparison normalizes only validated top-level URL strings and preserves every other ordering",()=>{
  const {comparisonDigest}=reconstruction,raw=tree();raw.safe_urls=["b","a"];const copy=clone(raw);copy.safe_urls.reverse();
  assert.equal(comparisonDigest([raw]),comparisonDigest([copy]));assert.deepEqual(raw.safe_urls,["b","a"]);
  copy.mapping.user.children.reverse();assert.notEqual(comparisonDigest([raw]),comparisonDigest([copy]));
  const malformed={...raw,safe_urls:[{url:"b"},{url:"a"}]},reversed={...raw,safe_urls:[{url:"a"},{url:"b"}]};
  assert.notEqual(comparisonDigest([malformed]),comparisonDigest([reversed]));
});
