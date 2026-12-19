"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const { settingsContract, webpackFactory } = require("../../scripts/patches/lib/general-settings.js");
const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
const { escapeRegExp, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");

const STORAGE_KEY = "hydex-show-chatgpt-in-codex-sidebar";
const PREFERENCE = "hydexShowChatGptInSidebar";
const RESTRICTED = "hydexUsesCodexOnlySidebar";
const SIDEBAR_PREFERENCES = "codexLinuxHydexSidebarPreferences";
const SETTING = "codexLinuxHydexSidebarSetting";
const ID = "[A-Za-z_$][\\w$]*";
const MEMBER = String.raw`${ID}\.${ID}`;
const RECENT_SOURCE_KEY = "sidebar-recent-chat-source:";
const OPTIONS = new RegExp(String.raw`return\{source:(?<source>${ID}),mode:${ID},workVisibility:${ID},includeChatGptProjects:${ID},loadHistory:!(?<separate>${ID}),linkedChatGptProjectIdByLocalProjectId:${ID},`, "g");
const LABEL = "Show ChatGPT chats and projects in Hydex";

function requireOne(source, pattern, description) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw Error(`Hydex sidebar: expected one ${description}, found ${matches.length}`);
  return matches[0];
}

function surround(source, match, before = "", after = "") {
  const start = match.index;
  const end = start + match[0].length;
  if (source.slice(0, start).endsWith(before) && source.startsWith(after, end)) return source;
  return source.slice(0, start) + before + match[0] + after + source.slice(end);
}

function patchFactory(source, anchor, description, transform) {
  const factory = webpackFactory(source, anchor);
  if (!factory?.params[2]) throw Error(`Hydex sidebar: ${description} module factory missing`);
  const body = source.slice(factory.open + 1, factory.end);
  const next = transform(body, factory);
  return { id: factory.id, source: source.slice(0, factory.open + 1) + next + source.slice(factory.end) };
}

function patchPreferences(source) {
  const anchor = requireOne(source, /sidebar-recent-chat-source:/g, "Recents preference");
  return patchFactory(source, anchor.index, "Recents preference", (body, factory) => {
    const [, exportsName, requireName] = factory.params;
    const store = requireOne(body, new RegExp(String.raw`(?<callee>\(0,${ID}\.m3\)|${ID}\.m)\("sidebar-show-scheduled-runs",!0\)`, "g"), "persisted sidebar settings store").groups.callee;
    const defaults = requireOne(body, new RegExp(String.raw`let ${ID}=\[\{source:"chatgpt",icon:`, "g"), "chat-source menu definitions");
    body = surround(body, defaults,
      `const ${PREFERENCE}=${store}(${JSON.stringify(STORAGE_KEY)},false);` +
      `function ${RESTRICTED}(mode,get){return mode==="codex"&&get(${PREFERENCE})!==true}`);
    const exportsStart = requireOne(body, new RegExp(escapeRegExp(`${requireName}.d(${exportsName},{},{`), "g"), "Recents exports");
    body = surround(body, exportsStart, "", `${PREFERENCE}:${PREFERENCE},${RESTRICTED}:${RESTRICTED},`);

    const sourceChoice = requireOne(body,
      new RegExp(String.raw`"disabled"===(?<get>${ID})\(${MEMBER}\)\?"all":\k<get>\(${ID},(?<mode>${ID})\)\?\?\k<mode>`, "g"),
      "Recents source selection");
    const { mode, get } = sourceChoice.groups;
    const restricted = `${RESTRICTED}(${mode},${get})`;
    body = surround(body, sourceChoice, `${restricted}?"codex":`);

    const flags = requireOne(body, new RegExp(String.raw`chatgpt:"all"===${ID}\|\|"chatgpt"===${ID},codex:"all"===${ID}\|\|"codex"===${ID}`, "g"), "Recents source flags");
    body = surround(body, flags, `hydexCodexOnly:${restricted},`);

    const checkboxes = requireOne(body, new RegExp(String.raw`if\(null==(?<filters>${ID})\)return\[\];let ${ID}=\[\];for\(let\{source:${ID},icon:${ID},message:${ID}\}of (?:(?<choices>${ID})|\(\k<filters>\.hydexCodexOnly\?\[\]:${ID}\))\)`, "g"), "Recents source checkboxes");
    const {filters,choices} = checkboxes.groups;
    if (!choices) return body;
    const filtered = checkboxes[0].replace(`of ${choices})`, `of (${filters}.hydexCodexOnly?[]:${choices}))`);
    return body.slice(0,checkboxes.index)+filtered+body.slice(checkboxes.index+checkboxes[0].length);
  });
}

function patchSidebarSources(source, preferenceModule) {
  const anchor = requireOne(source, OPTIONS, "sidebar source options");
  return patchFactory(source, anchor.index, "sidebar source", (body, { params }) => {
    const requireName = escapeRegExp(params[2]);
    const importPattern = new RegExp(String.raw`(?<![\w$.])(${ID})=${requireName}\(${escapeRegExp(JSON.stringify(preferenceModule))}\)`, "g");
    const preference = requireOne(body, importPattern, "sidebar preference import")[1];
    // The project projection can reuse the import's short name for its thread
    // catalog. Resolve the import in the module factory's scope.
    const preferences = `;function ${SIDEBAR_PREFERENCES}(){return ${preference}}`;
    if (!body.endsWith(preferences)) body += preferences;
    const restriction = `${SIDEBAR_PREFERENCES}().${RESTRICTED}`;

    const { source: selectedSource, separate } = anchor.groups;
    const gatePattern = new RegExp(String.raw`"codex"===(?<mode>${ID})&&!(?<get>${ID})\(${MEMBER},\k<mode>\)`, "g");
    const gate = requireOne(body, gatePattern, "Codex history gate");
    const { mode, get } = gate.groups;
    const restricted = `${restriction}(${mode},${get})`;
    body = surround(body, gate, `${restricted}||`);

    // Keep linked projects grouped under the native local project while the cloud
    // project is hidden. The persisted link stays available to the other mode.
    const links = new RegExp(String.raw`\("all"===${selectedSource}\|\|"codex"===${mode}\)&&${ID}\.localThreadsAllowed(?=\?)`, "g");
    body = surround(body, requireOne(body, links, "linked project selection"), `!${restricted}&&`);

    const eligibility = String.raw`(?:\(0,${MEMBER}\)\(${mode}\)|${get}\(${MEMBER},${mode}\))`;
    const projects = new RegExp(String.raw`"codex"!==${selectedSource}\|\|${separate}&&${ID}&&${eligibility}&&null!=${get}\(${MEMBER}\)`, "g");
    body = surround(body, requireOne(body, projects, "ChatGPT project eligibility"), `!${restricted}&&(`, ")");

    // Some callers request all project groups. Keep the visibility preference
    // authoritative for a projection in Hydex mode.
    const projectionParams = String.raw`\{sidebarMode:(?<mode>${ID}),mode:${ID},includeAllProjects:(?<all>${ID})=!1,chatGptSource:${ID},recentChatFilters:${ID}\}`;
    const projectionState = String.raw`\{let(?: ${ID}(?:,${ID}){0,8},)?\{source:${ID},mode:${ID},conversationFilter:${ID},workVisibility:${ID},loadHistory:${ID},includeChatGptProjects:(?<include>${ID}),`;
    const projectionPatterns = [
      new RegExp(String.raw`\(${projectionParams},\{get:(?<get>${ID})\}\)=>${projectionState}`, "g"),
      new RegExp(String.raw`function\((?<get>${ID}),${projectionParams}\)${projectionState}`, "g"),
    ];
    const projections = projectionPatterns.flatMap(pattern => [...body.matchAll(pattern)]);
    if (projections.length !== 1) throw Error(`Hydex sidebar: expected one project projection, found ${projections.length}`);
    const [projection] = projections;
    const {all, include, mode: projectionMode, get: projectionGet} = projection.groups;
    const visible = new RegExp(String.raw`(?<![\w$.])(?:${include}\|\|${all}|${all}\|\|${include})(?![\w$])`, "g");
    const restrictProjection = `${restriction}(${projectionMode},${projectionGet})`;
    const projectionStart = projection.index + projection[0].indexOf("{let");
    const projectionEnd = findMatchingBrace(body,projectionStart);
    if (projectionEnd < 0) throw Error("Hydex sidebar: project projection body missing");
    const projectionBody = body.slice(projectionStart,projectionEnd+1);
    const projected = surround(projectionBody, requireOne(projectionBody, visible, "all-projects override"), `!${restrictProjection}&&(`, ")");
    return body.slice(0,projectionStart)+projected+body.slice(projectionEnd+1);
  }).source;
}

function patchSettings(source, preferenceModule) {
  const contract = settingsContract(source);
  if (!contract?.state) throw Error("Hydex sidebar: native General setting contract missing or ambiguous");
  const { requireName, state, row, toggle, jsx, intlHook, ownerStart, renderEnds } = contract;
  const message = (suffix, text) =>
    `intl.formatMessage({id:"settings.general.hydexSidebar.${suffix}",defaultMessage:${JSON.stringify(text)}})`;
  const scope = state.scope ? `${state.scope}(${state.root})` : `(0,${state.hooks}.gh)(${state.root})`;
  const read = state.read ? `${state.read}(preference)` : `(0,${state.hooks}.Ul)(preference)`;
  const write = state.write ? `${state.write}(scope,preference,value===true)` : "scope.set(preference,value===true)";
  const component =
    `function ${SETTING}(){const preference=${requireName}(${JSON.stringify(preferenceModule)}).${PREFERENCE},` +
    `scope=${scope},enabled=${read}===true,intl=${intlHook}(),` +
    `label=${message("label", LABEL)},description=${message("description", "Include ChatGPT conversations and projects in the Hydex sidebar.")};` +
    `return(0,${jsx}.jsx)(${row},{entry:{id:"general-hydex-sidebar",title:{localizedText:label}},anchored:false,description,` +
    `control:(0,${jsx}.jsx)(${toggle},{checked:enabled,onChange:value=>${write},ariaLabel:label})})}`;
  const render = `,(0,${jsx}.jsx)(${SETTING},{})`;
  // Other feature rows already use the slots before the native menu-bar row.
  const edits = [
    { index: ownerStart, text: component, isPresent: source.slice(ownerStart - component.length, ownerStart) === component },
    ...renderEnds.map(index => ({ index, text: render, isPresent: source.startsWith(render, index) })),
  ];
  if (edits.every(edit => edit.isPresent) && source.split(SETTING).length === renderEnds.length + 2) return source;
  if (source.includes(SETTING)) throw Error("Hydex sidebar: incomplete General setting patch");
  return edits.sort((a, b) => b.index - a.index).reduce(
    (result, { index, text }) => result.slice(0, index) + text + result.slice(index), source,
  );
}

function applySidebarPatch(extractedDir) {
  const candidates = { preferences: [], sidebar: [], settings: [] };
  const assetsDir = path.join(extractedDir, "webview/assets");
  for (const name of listWebviewScriptAssets(extractedDir)) {
    const filename = path.join(assetsDir, name);
    const original = fs.readFileSync(filename, "utf8");
    const asset = { filename, original, source: original };
    if (original.includes(RECENT_SOURCE_KEY)) candidates.preferences.push(asset);
    if (original.includes("includeChatGptProjects:") && original.includes("linkedChatGptProjectIdByLocalProjectId:") &&
        original.includes("includeAllProjects:") && original.includes("loadHistory:!")) candidates.sidebar.push(asset);
    if (original.includes("settings.general.macMenuBar.description") && original.includes(".macMenuBarEnabled")) candidates.settings.push(asset);
  }
  for (const [description, matches] of Object.entries(candidates)) {
    if (matches.length !== 1) throw Error(`Hydex sidebar: expected one ${description} asset, found ${matches.length}`);
  }
  const { preferences: [preferences], sidebar: [sidebar], settings: [settings] } = candidates;
  const applied = patchPreferences(preferences.source);
  preferences.source = applied.source;
  sidebar.source = patchSidebarSources(sidebar.source, applied.id);
  settings.source = patchSettings(settings.source, applied.id);

  const changed = [...new Set([preferences, sidebar, settings])].filter(asset => asset.source !== asset.original);
  // Finish preflight for both renderer paths before changing either asset.
  for (const asset of changed) {
    if (asset.original.includes(RESTRICTED) || patchBreaksJavaScriptSyntax(asset.original, asset.source)) {
      throw Error(`Hydex sidebar: incomplete or invalid patch for ${path.basename(asset.filename)}`);
    }
  }
  for (const asset of changed) fs.writeFileSync(asset.filename, asset.source);
  return { changed: changed.length > 0 };
}

module.exports = { STORAGE_KEY, applySidebarPatch, patchPreferences, patchSidebarSources, patchSettings };
