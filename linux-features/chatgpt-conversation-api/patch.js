"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { installRenderer, installPreload } = require("./renderer.js");
const { installExperiments } = require("./renderer-experiments.js");
const { extractedAppPatch } = require("../../scripts/patches/descriptor.js");
const { findMatchingBrace, escapeRegExp } = require("../../scripts/patches/lib/minified-js.js");

const ID = String.raw`[A-Za-z_$][\w$]*`;
const MARK = "/*hydex-chatgpt-conversation-api-v1*/";
const CHANGE_MARK = "/*hydex-chatgpt-change-events-v1*/";
const GAP_MARK = "/*hydex-chatgpt-change-gap-v1*/";
const mainAnchor = new RegExp(String.raw`(?<trust>${ID})=(?<event>${ID})=>(?<registry>${ID})\.isTrustedIpcSender\(\k<event>\.sender,\k<event>\.senderFrame\?\?null\);`, "g");
const identityAnchor = new RegExp(String.raw`(?<scope>${ID})\.set\(${ID}\.${ID},\{accountId:[^{};]{0,120}accountInfoError:[^{};]{0,500}workCloudSupportedSurface:!0\}\)`, "g");

function chunkModules(source) {
  const marker = "export const __webpack_modules__={";
  const start = source.indexOf(marker);
  if (start < 0) throw Error("Conversation API drift: expected an rspack renderer chunk.");
  // Rspack emits either method shorthand or parenthesized function properties.
  const header = /([A-Za-z0-9_$]+|"[^"\\]*")(:\(function)?\(([A-Za-z_$][\w$]*(?:,[A-Za-z_$][\w$]*)*)?\)\{/y;
  const modules = [];
  let at = start + marker.length;
  while (source[at] !== "}") {
    header.lastIndex = at;
    const m = header.exec(source);
    if (!m) throw Error("Conversation API drift: invalid rspack module boundary.");
    const body = at + m[0].length - 1;
    const end = findMatchingBrace(source, body);
    if (end < 0) throw Error("Conversation API drift: unbalanced rspack module.");
    const next = end + 1 + (m[2] ? 1 : 0);
    if ((m[2] && source[end + 1] !== ")") || ![",", "}"].includes(source[next])) {
      throw Error("Conversation API drift: invalid rspack module terminator.");
    }
    modules.push({ id: m[1].replace(/^"|"$/g, ""), require: m[3]?.split(",")[2], body, start: at, end: next, source: source.slice(at, next) });
    at = next + (source[next] === "," ? 1 : 0);
  }
  return modules;
}

function settingsOf(settings = {}) {
  const allowed = ["mutationsEnabled", "experimentalChatWrites", "sharedProjectMovesEnabled", "minDelayMs", "maxOperations"];
  if (Object.keys(settings).some(k => !allowed.includes(k))) throw Error("Unknown conversation API setting.");
  for (const key of ["mutationsEnabled", "experimentalChatWrites", "sharedProjectMovesEnabled"]) {
    if (settings[key] !== undefined && typeof settings[key] !== "boolean") throw Error(`${key} must be boolean.`);
  }
  if (settings.minDelayMs !== undefined && (!Number.isInteger(settings.minDelayMs) || settings.minDelayMs < 250 || settings.minDelayMs > 60000)) throw Error("minDelayMs must be between 250 and 60000.");
  if (settings.maxOperations !== undefined && (!Number.isInteger(settings.maxOperations) || settings.maxOperations < 1 || settings.maxOperations > 1000)) throw Error("maxOperations must be between 1 and 1000.");
  return { mutationsEnabled: false, experimentalChatWrites: false, sharedProjectMovesEnabled: false, minDelayMs: 500, maxOperations: 1000, ...settings };
}
function unique(source, regex, description) {
  const found = [...source.matchAll(regex)];
  if (found.length !== 1) throw Error(`Conversation API drift: expected one ${description}, found ${found.length}.`);
  return found[0];
}
function insert(source, anchor, extra) {
  const pos = anchor.index + anchor[0].length;
  const tail = source.slice(pos);
  if (tail.startsWith(extra) && source.split(MARK).length === 2) return source;
  if (source.includes(MARK)) throw Error("Conversation API patch is incomplete or uses different settings.");
  return source.slice(0, pos) + extra + tail;
}
function patchMain(source, settings) {
  const anchor = unique(source, mainAnchor, "trusted renderer IPC registration");
  const extra = MARK + `require(require("node:path").join(process.resourcesPath,"..",".codex-linux","features","chatgpt-conversation-api","desktop.js")).install({electron:require("electron"),isTrustedIpcEvent:${anchor.groups.trust},settings:${JSON.stringify(settingsOf(settings))}});`;
  return insert(source, anchor, extra);
}
function patchPreload(source) {
  if (!source.includes('contextBridge.exposeInMainWorld("electronBridge",') ||
      !source.includes("ipcRenderer.invoke(")) throw Error("Conversation API drift: native context-isolated preload is missing.");
  const extra = MARK + `(${installPreload.toString()})();\n`;
  if (source.endsWith(extra)) return source;
  if (source.includes(MARK)) throw Error("Conversation API preload is partially patched.");
  return source + "\n" + extra;
}
function patchChangeHooks(source) {
  const hadChanges = source.includes(CHANGE_MARK) || source.includes(GAP_MARK);
  const changeCode = new RegExp(escapeRegExp(CHANGE_MARK) + String.raw`try\{globalThis\.__hydexConversationApiRendererV1\?\.notify\((?<parsed>${ID})\.data\)\}catch\{\}`, "g");
  const gapCode = GAP_MARK + "try{globalThis.__hydexConversationApiRendererV1?.notifyGap()}catch{}";
  let clean = source.replace(changeCode, "").replace(gapCode, "");
  if (clean.includes(CHANGE_MARK) || clean.includes(GAP_MARK)) throw Error("Conversation API change hooks are incomplete.");
  const event = unique(clean, new RegExp(String.raw`if\(${ID}\.aborted\|\|${ID}\.get\(${ID}\.${ID}\)!==${ID}\)return;let ${ID}=!1,(?<parsed>${ID})=${ID}\.safeParse\(${ID}\);if\(\k<parsed>\.success\)\{(?=let\{conversation_id:${ID}\}=\k<parsed>\.data\.payload,${ID}="conversation-history-update"===\k<parsed>\.data\.type)`, "g"), "account-guarded native conversation notification");
  const insertion = event.index + event[0].length;
  clean = clean.slice(0, insertion) + CHANGE_MARK + `try{globalThis.__hydexConversationApiRendererV1?.notify(${event.groups.parsed}.data)}catch{}` + clean.slice(insertion);
  const gap = unique(clean, new RegExp(String.raw`${ID}\.onPotentialMissedMessages\(\(\)=>\{(?=for\(let ${ID} of ${ID}\.queryClient\.getQueryCache\(\)\.findAll\(\{queryKey:\["chatgpt-conversation"\],type:"active"\}\))`, "g"), "native conversation notification recovery");
  const gapInsertion = gap.index + gap[0].length;
  const next = clean.slice(0, gapInsertion) + gapCode + clean.slice(gapInsertion);
  if (hadChanges && next !== source) throw Error("Conversation API change hooks are partially patched.");
  return next;
}
function nativeRequestModuleId(modules, findSiblingModules) {
  const profiles = modules.filter(m => m.source.includes("getChatGptRequestProfile:") && /Request:\(\)=>/.test(m.source));
  if (profiles.length === 1) return profiles[0].id;
  if (profiles.length > 1) throw Error("Conversation API drift: native request profile module is ambiguous.");

  // The current renderer's native conversation display helper imports the
  // request facade from another chunk in the same Rspack runtime.
  const imports = modules.filter(m => m.require && m.source.includes("fetchFullConversationForDisplay:function")).flatMap(module => {
    const loader = escapeRegExp(module.require);
    const read = unique(module.source, new RegExp(String.raw`\b${loader}\.d\(${ID},\{\},\{fetchFullConversationForDisplay:function\(${ID},\{query:${ID},\.\.\.${ID}\}=\{\}\)\{return (?<client>${ID})\.Request\.safeGet\("/conversation/\{conversation_id\}",`, "g"), "native conversation display request");
    const binding = unique(module.source, new RegExp(String.raw`\bvar ${escapeRegExp(read.groups.client)}=${loader}\("(?<id>[A-Za-z0-9_$]+)"\);`, "g"), "native conversation request import");
    return [binding.groups.id];
  });
  if (imports.length !== 1) throw Error("Conversation API drift: expected one native conversation display module.");
  const [id] = imports;
  const owners = [...modules.filter(m => m.id === id), ...findSiblingModules(id)];
  if (owners.length !== 1 || !owners[0].require) throw Error("Conversation API drift: native Request facade is missing or ambiguous.");
  const owner = owners[0];
  const loader = escapeRegExp(owner.require);
  const exported = unique(owner.source, new RegExp(String.raw`\b${loader}\.d\(${ID},\{[^{};]{0,400}Request:\(\)=>(?<client>${ID})\.(?<key>${ID})(?=[,}])`, "g"), "native Request re-export");
  const producer = unique(owner.source, new RegExp(String.raw`\bvar ${escapeRegExp(exported.groups.client)}=${loader}\("(?<id>[A-Za-z0-9_$]+)"\);`, "g"), "native Request producer import");
  const implementations = [...modules.filter(m => m.id === producer.groups.id), ...findSiblingModules(producer.groups.id)];
  const contract = new RegExp(String.raw`(?:[,{])${escapeRegExp(exported.groups.key)}:\(\)=>${ID}(?=[,}])`);
  if (implementations.length !== 1 || !contract.test(implementations[0].source) ||
      !["async safeGet(", "expectedIdentity", "assertRequestCurrent"].every(anchor => implementations[0].source.includes(anchor))) {
    throw Error("Conversation API drift: native Request identity contract is missing or ambiguous.");
  }
  return id;
}
function patchRenderer(source, settings = {}, experimentalContracts = source, findSiblingModules = () => []) {
  const anchor = unique(source, identityAnchor, "authenticated ChatGPT account snapshot");
  const modules = chunkModules(source);
  const auth = modules.find(m => m.start <= anchor.index && m.end > anchor.index);
  if (!auth?.require) throw Error("Conversation API drift: expected an account module loader.");
  const requestModule = nativeRequestModuleId(modules, findSiblingModules);
  const current = unique(auth.source, new RegExp(String.raw`let (?<snapshot>${ID})=(?<scope>${ID})\.get\((?<account>${ID}\.${ID})\);\([^;]{0,180}\k<snapshot>\.authenticatedAccountId!==`, "g"), "native authenticated identity read");
  if (current.groups.scope !== anchor.groups.scope) throw Error("Conversation API drift: account scopes disagree.");
  const ns = current.groups.account.split(".")[0];
  const binding = unique(auth.source, new RegExp(String.raw`${escapeRegExp(ns)}=${escapeRegExp(auth.require)}\("(?<module>[^"\\]+)"\)`, "g"), "account module import");
  const accountModule = modules.find(m => m.id === binding.groups.module);
  // The account module can reside in another chunk, but its import and the
  // authenticatedAccountId/authenticatedUserId comparisons are proven here.
  if (accountModule && !accountModule.source.includes("authenticatedUserId")) throw Error("Conversation API drift: account identity contract changed.");
  for (const contract of ["/conversation/{conversation_id}", "/conversations/batch", "/gizmos/{gizmo_id}/conversations", "/gizmos/snorlax/sidebar",
    "/conversation/id/{conversation_id}/rename", "/conversations/{conversation_id}/messages", "ChatGPT-Account-ID"]) {
    if (!source.includes(contract)) throw Error(`Conversation API drift: missing native contract ${contract}.`);
  }
  if (!source.includes('Request.safePost("/projects"') && !experimentalContracts.includes('Request.safePost("/projects"')) {
    throw Error("Conversation API drift: missing native project creation contract.");
  }
  if (!/exclude_conversation_origin:[^,{};]{1,120}"tpp"/.test(source)) throw Error("Conversation API drift: native Work-chat exclusion changed.");
  const { scope } = anchor.groups;
  // Capture the loader in its module factory. The account layout effect has a
  // local snapshot named like the minified require parameter in current Linux.
  const loader = "hydexConversationApiNativeRequestV1";
  const contexts = modules.flatMap(module => {
    const functions = new RegExp(String.raw`function (?<helper>${ID})\([^)]{0,300}\)\{`, "g");
    return [...module.source.matchAll(functions)].flatMap(match => {
      const end = findMatchingBrace(module.source, match.index + match[0].length - 1);
      const body = module.source.slice(match.index, end + 1);
      if (!body.includes('"chatgpt-project-id"') || !body.includes('"chatgpt-conv-owner-id"') || !body.includes('getQueryData(["chatgpt-conversation",')) return [];
      const exported = unique(module.source, new RegExp(String.raw`(?<key>${ID}):\(\)=>${escapeRegExp(match.groups.helper)}(?=[,}])`, "g"), "native cached conversation-header export");
      return [{ module: module.id, key: exported.groups.key }];
    });
  });
  if (contexts.length !== 1) throw Error("Conversation API drift: expected one native Project/owner header resolver.");
  const headers = "hydexConversationApiReadHeadersV1";
  let experiments = "";
  if (settingsOf(settings).experimentalChatWrites) {
    const transports = modules.filter(m => m.source.includes('Request.streamPost(') && m.source.includes('"/f/conversation"') && m.source.includes("async startCompletionStream("));
    const uploads = modules.filter(m => m.source.includes("uploadChatGptConversationFile:"));
    if (transports.length !== 1 || uploads.length !== 1) throw Error("Conversation API drift: experimental native transport/upload helpers missing or ambiguous.");
    const atom = unique(transports[0].source, new RegExp(String.raw`let (?<atom>${ID})=\(0,${ID}\.${ID}\)\(${ID}\.${ID},\(\{scope:(?<scope>${ID})\}\)=>new ${ID}\(\k<scope>\)\)`, "g"), "native transport atom");
    const exported = unique(transports[0].source, new RegExp(String.raw`(?<key>${ID}):\(\)=>${escapeRegExp(atom.groups.atom)}(?=[,}])`, "g"), "native transport atom export");
    const bases = modules.flatMap(module => [...module.source.matchAll(new RegExp(String.raw`function (?<helper>${ID})\(\{[^)]{0,1600}\}\)\{`, "g"))].flatMap(match => {
      const end = findMatchingBrace(module.source, match.index + match[0].length - 1);
      const body = module.source.slice(match.index, end + 1);
      if (!["is_do_not_remember:", "history_and_training_disabled:", "timezone_offset_min:", "parent_message_id:", "thinkingEffort:", "thinking_effort:"].every(anchor => body.includes(anchor))) return [];
      const value = unique(module.source, new RegExp(String.raw`(?<key>${ID}):\(\)=>${escapeRegExp(match.groups.helper)}(?=[,}])`, "g"), "native completion settings serializer export");
      return [{ module: module.id, key: value.groups.key }];
    }));
    if (bases.length !== 1) throw Error("Conversation API drift: native completion settings serializer missing or ambiguous.");
    experiments = `const hydexConversationApiExperimentsV1=scope=>({transport:scope.get(${auth.require}(${JSON.stringify(transports[0].id)})[${JSON.stringify(exported.groups.key)}]),requestBase:settings=>${auth.require}(${JSON.stringify(bases[0].module)})[${JSON.stringify(bases[0].key)}](settings),upload:(file,options)=>${auth.require}(${JSON.stringify(uploads[0].id)}).uploadChatGptConversationFile(scope,file,options)});`;
    if (!experimentalContracts.includes('Request.safePost("/data-import/conversation"') || !experimentalContracts.includes('requestBody:{source:') ||
        !experimentalContracts.includes('"X-OpenAI-Expected-Account-Id"') ||
        !/Request\.safePost\("\/data-import\/conversation",\{.{0,500}?additionalHeaders:\{\[[^\]]+\]:[A-Za-z_$][\w$]*\.accountId\}\}/.test(experimentalContracts)) throw Error("Conversation API drift: native importer/expected-account guard is missing.");
    for (const contract of ['"/conversation/new_branch"', 'branching_from_conversation_id:', 'branching_from_message_id:', 'is_do_not_remember:', 'parent_message_id:', 'mime_type:e.mimeType', 'supported_encodings:["v1"]']) {
      if (!source.includes(contract)) throw Error(`Conversation API drift: missing experimental native contract ${contract}.`);
    }
  }
  const capture = `const ${loader}=()=>${auth.require}(${JSON.stringify(requestModule)}).Request;` +
    `const ${headers}=(scope,id)=>${auth.require}(${JSON.stringify(contexts[0].module)})[${JSON.stringify(contexts[0].key)}](scope,id);` + experiments;
  const bodyStart = auth.body + 1;
  const captured = source.startsWith(capture, bodyStart);
  if (captured !== source.includes(MARK) || !captured && (auth.source.includes(loader) || auth.source.includes(headers))) {
    throw Error("Conversation API request loader is incomplete or collides with a native binding.");
  }
  const extra = `,(${installRenderer.toString()})(${scope},${current.groups.account},${loader},${headers}${experiments ? `,hydexConversationApiExperimentsV1,(${installExperiments.toString()})` : ""})${MARK}`;
  const next = insert(source, anchor, extra);
  return patchChangeHooks(captured ? next : next.slice(0, bodyStart) + capture + next.slice(bodyStart));
}
function patchExtracted(extractedDir, { feature } = {}) {
  const build = path.join(extractedDir, ".vite", "build");
  const assets = path.join(extractedDir, "webview", "assets");
  const find = (dir, predicate) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return find(file, predicate);
    if (!entry.isFile() || !entry.name.endsWith(".js")) return [];
    const source = fs.readFileSync(file, "utf8");
    return predicate(source) ? [{ file, source }] : [];
  });
  const main = find(build, s => [...s.matchAll(mainAnchor)].length > 0);
  const renderer = find(assets, s => [...s.matchAll(identityAnchor)].length > 0);
  if (main.length !== 1 || renderer.length !== 1) throw Error("Conversation API drift: expected one native main and renderer bundle.");
  const preload = { file: path.join(build, "preload.js") };
  preload.source = fs.readFileSync(preload.file, "utf8");
  const importers = feature?.settings?.experimentalChatWrites ? find(assets, s => s.includes('Request.safePost("/data-import/conversation"')) : [];
  if (feature?.settings?.experimentalChatWrites && importers.length !== 1) throw Error("Conversation API drift: expected one native history importer.");
  const accountHeaders = feature?.settings?.experimentalChatWrites ? find(assets, s => s.includes('"X-OpenAI-Expected-Account-Id"')) : [];
  if (feature?.settings?.experimentalChatWrites && !accountHeaders.length) throw Error("Conversation API drift: native expected-account header is missing.");
  const projectRoutes = renderer[0].source.includes('Request.safePost("/projects"')
    ? renderer
    : find(assets, s => s.includes('Request.safePost("/projects"'));
  if (projectRoutes.length !== 1) throw Error("Conversation API drift: expected one native project creation bundle.");
  const nativeContracts = [...projectRoutes, ...importers, ...accountHeaders].map(record => record.source).join("\n");
  const findSiblingModules = id => {
    const header = new RegExp(String.raw`[,{}](?:"${escapeRegExp(id)}"|${escapeRegExp(id)})(?:\(|:\(function\()`);
    return find(assets, source => source.includes("export const __webpack_modules__={") && header.test(source))
      .filter(record => record.file !== renderer[0].file)
      .flatMap(record => chunkModules(record.source).filter(module => module.id === id));
  };
  // Precompute every result before writing anything: drift leaves all bytes intact.
  const edits = [
    [main[0], patchMain(main[0].source, feature?.settings)],
    [preload, patchPreload(preload.source)],
    [renderer[0], patchRenderer(renderer[0].source, feature?.settings, nativeContracts, findSiblingModules)],
  ];
  const changed = edits.filter(([original, next]) => original.source !== next);
  for (const [original, next] of changed) fs.writeFileSync(original.file, next);
  return changed.length ? { changed: true } : { changed: false, alreadyApplied: true };
}

const descriptors = [extractedAppPatch({ id: "desktop-service", phase: "extracted-app:pre-webview",
  order: 20500, ciPolicy: "optional", apply: patchExtracted })];
module.exports = { MARK, CHANGE_MARK, GAP_MARK, settingsOf, chunkModules, patchMain, patchPreload, patchRenderer, patchChangeHooks, patchExtracted, descriptors };
