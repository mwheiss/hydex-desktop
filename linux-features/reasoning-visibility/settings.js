"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { escapeRegExp } = require("../../scripts/patches/lib/minified-js.js");
const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
const { settingsContract, webpackFactory } = require("../../scripts/patches/lib/general-settings.js");
const { STORAGE_KEY } = require("./runtime.js");
const translations = require("./translations.json");

const ID = "[A-Za-z_$][\\w$]*";
const UI = "codexLinuxReasoningVisibilitySetting";
const MESSAGE_IDS = ["label", "description", "saveError"].map((suffix) => `settings.general.reasoningVisibility.${suffix}`);
const SETTINGS_NEEDLES = ["settings.general.macMenuBar.description", ".macMenuBarEnabled"];
const LOADER_NEEDLES = ['"../locales/', '.json":function(){return '];
const unique = (source, pattern) => {
  const matches = [...source.matchAll(pattern)];
  return matches.length === 1 ? matches[0] : null;
};

function settingComponent({ row, toggle, react, platformHook, jsx, intlHook }) {
  const key = JSON.stringify(STORAGE_KEY);
  const message = (index) => `intl.formatMessage({id:${JSON.stringify(MESSAGE_IDS[index])},defaultMessage:${JSON.stringify(translations.en[index])}})`;
  return `function ${UI}(){let React=${react},{platform}=${platformHook}(),[enabled,setEnabled]=React.useState(()=>{try{return localStorage.getItem(${key})==="1"}catch{return!1}}),[error,setError]=React.useState(null),intl=${intlHook}(),label=${message(0)},description=${message(1)};React.useEffect(()=>{let update=e=>{if(e.key===${key}||e.key===null){try{setEnabled(localStorage.getItem(${key})==="1")}catch{}}};window.addEventListener("storage",update);return()=>window.removeEventListener("storage",update)},[]);if(platform!=="linux")return null;let change=value=>{try{localStorage.setItem(${key},value===!0?"1":"0");setEnabled(value===!0);setError(null)}catch{setError(${message(2)})}};return(0,${jsx}.jsx)(${row},{entry:{id:${key},title:{localizedText:label}},anchored:!1,description:error??description,control:(0,${jsx}.jsx)(${toggle},{checked:enabled,onChange:change,ariaLabel:label})})}`;
}

// Locale catalogs are lazily loaded JSON modules. The loader map names each
// locale with its chunk id and module key:
// `"../locales/pl-PL.json":function(){return r.e(507233).then(()=>r("AbCd"))}`.
function localeCatalogs(loaderSource) {
  const entries = [...loaderSource.matchAll(new RegExp(`"\\.\\./locales/([\\w-]+)\\.json":function\\(\\)\\{return (${ID})\\.e\\((\\d+)\\)\\.then\\(\\(\\)=>\\2\\("([^"]+)"\\)\\)\\}`, "g"))];
  return entries.map(([, locale, , chunkId, moduleKey]) => ({ locale, chunkId, moduleKey }));
}

const jsSingleQuoted = (text) => text.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

function singleQuotedEnd(source, open) {
  for (let index = open + 1; index < source.length; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === "'") return index;
    else if (source[index] === "\n") return -1;
  }
  return -1;
}

function catalogPatches(assetsDir, assetNames, loaderSource) {
  const patches = [];
  const compressed = new Map();
  const catalogs = localeCatalogs(loaderSource);
  if (catalogs.length === 0) throw Error("reasoning-visibility: no supported translation catalogs found");
  for (const { locale, chunkId, moduleKey } of catalogs) {
    const messages = translations[locale];
    if (locale === "en" || !Array.isArray(messages) || messages.length !== MESSAGE_IDS.length ||
        messages.some((text) => typeof text !== "string" || !text.trim())) {
      throw Error(`reasoning-visibility: missing translations for ${locale}`);
    }
    const names = assetNames.filter((name) => path.basename(name).startsWith(`${chunkId}.`));
    const source = names.length === 1 ? fs.readFileSync(path.join(assetsDir, names[0]), "utf8") : "";
    const fetched = unique(source, /Promise\.all\(\[\w+\("(assets\/locales\/keys\.[^"\\]+\.json\.codex-gzip)"\),\w+\("(assets\/locales\/[^"\\]+\.json\.codex-gzip)"\)\]\)/g);
    if (fetched) {
      const messages = translations[locale];
      if (!Array.isArray(messages) || messages.length !== MESSAGE_IDS.length || messages.some((text) => typeof text !== "string" || !text.trim())) {
        throw Error(`reasoning-visibility: missing translations for ${locale}`);
      }
      const paths = [fetched[1], fetched[2]].map((name) => path.join(path.dirname(assetsDir), name));
      let keys;
      let values;
      try {
        keys = JSON.parse(zlib.gunzipSync(fs.readFileSync(paths[0])));
        values = JSON.parse(zlib.gunzipSync(fs.readFileSync(paths[1])));
      } catch {
        throw Error(`reasoning-visibility: ${locale} compressed translation catalog missing or invalid`);
      }
      if (!Array.isArray(keys) || !Array.isArray(values) || keys.length !== values.length || !keys.includes("settings.general.macMenuBar.label")) {
        throw Error(`reasoning-visibility: ${locale} compressed translation catalog missing or ambiguous`);
      }
      const present = MESSAGE_IDS.map((id) => keys.indexOf(id));
      if (present.some((index) => index >= 0) && present.some((index) => index < 0)) {
        throw Error(`reasoning-visibility: incomplete ${locale} compressed translations`);
      }
      if (present.every((index) => index >= 0)) {
        if (present.some((index, message) => values[index] !== messages[message])) {
          throw Error(`reasoning-visibility: inconsistent ${locale} compressed translations`);
        }
        continue;
      }
      const priorKeys = compressed.get(paths[0]);
      const patchedKeys = priorKeys ?? [...keys, ...MESSAGE_IDS];
      if (priorKeys && (priorKeys.length !== patchedKeys.length || priorKeys.some((key, index) => key !== patchedKeys[index]))) {
        throw Error("reasoning-visibility: inconsistent shared compressed translation keys");
      }
      compressed.set(paths[0], patchedKeys);
      compressed.set(paths[1], [...values, ...messages]);
      continue;
    }
    const module = unique(source, new RegExp(`[{,]${escapeRegExp(moduleKey)}(?::\\(function)?\\((${ID})\\)\\{\\1\\.exports=JSON\\.parse\\('`, "g"));
    const open = module ? module.index + module[0].length - 1 : -1;
    const close = open < 0 ? -1 : singleQuotedEnd(source, open);
    const literal = close < 0 ? "" : source.slice(open + 1, close);
    if (close < 0 || !source.slice(close).startsWith("')}") || !literal.startsWith("{") || !literal.endsWith("}") ||
        !literal.includes('"settings.general.macMenuBar.label"')) {
      throw Error(`reasoning-visibility: ${locale} translation catalog missing or ambiguous`);
    }
    const entries = MESSAGE_IDS.map((id, index) => jsSingleQuoted(`${JSON.stringify(id)}:${JSON.stringify(messages[index])}`));
    if (MESSAGE_IDS.some((id) => source.includes(JSON.stringify(id)))) {
      if (entries.some((entry) => !literal.includes(entry)) ||
          MESSAGE_IDS.some((id) => source.split(JSON.stringify(id)).length !== 2)) {
        throw Error(`reasoning-visibility: incomplete or inconsistent ${locale} translations`);
      }
      continue;
    }
    const addition = entries.join(",");
    const decoded = JSON.parse(Function(`return '{${addition}}'`)());
    if (MESSAGE_IDS.some((id, index) => decoded[id] !== messages[index])) {
      throw Error(`reasoning-visibility: ${locale} translations do not round-trip`);
    }
    const separator = literal === "{}" ? "" : ",";
    patches.push({ target: path.join(assetsDir, names[0]), source: source.slice(0, close - 1) + separator + addition + source.slice(close - 1) });
  }
  for (const [target, value] of compressed) {
    patches.push({ target, source: zlib.gzipSync(Buffer.from(JSON.stringify(value))) });
  }
  return patches;
}

// Pure settings-chunk transform: inserts the Linux row before every native
// menu-bar row render and declares its component in the same module factory.
function patchSettingsSource(source) {
  const contract = settingsContract(source);
  if (!contract) throw Error("reasoning-visibility: native General setting contract missing or ambiguous");
  const component = settingComponent(contract);
  const render = `(0,${contract.jsx}.jsx)(${UI},{})`;
  if (source.includes(`function ${UI}(`)) {
    if (source.split(component).length !== 2 || source.split(render).length - 1 !== contract.renders.length ||
        contract.renders.some((index) => source.slice(index - render.length - 1, index) !== `${render},`)) {
      throw Error("reasoning-visibility: incomplete or inconsistent General setting patch");
    }
    return source;
  }
  if (source.includes(UI)) throw Error("reasoning-visibility: partial General setting patch");
  const edits = [{ index: contract.ownerEnd, text: component }, ...contract.renders.map((index) => ({ index, text: `${render},` }))]
    .sort((a, b) => b.index - a.index);
  let patched = source;
  for (const { index, text } of edits) patched = patched.slice(0, index) + text + patched.slice(index);
  if (patchBreaksJavaScriptSyntax(source, patched)) throw Error("reasoning-visibility: General setting patch breaks the settings chunk");
  return patched;
}

function applySettingsPatch(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview/assets");
  const assetNames = listWebviewScriptAssets(extractedDir);
  const settings = [];
  const loaders = [];
  for (const name of assetNames) {
    const source = fs.readFileSync(path.join(assetsDir, name), "utf8");
    if (SETTINGS_NEEDLES.every((needle) => source.includes(needle))) settings.push({ name, source });
    if (LOADER_NEEDLES.every((needle) => source.includes(needle)) && localeCatalogs(source).length > 0) loaders.push(source);
  }
  if (settings.length !== 1) throw Error("reasoning-visibility: General settings asset missing or ambiguous");
  if (loaders.length !== 1) throw Error("reasoning-visibility: locale catalog loader missing or ambiguous");
  const [{ name, source }] = settings;
  const patched = patchSettingsSource(source);
  // Complete preflight before any settings/catalog writes, including locale drift.
  const catalogs = catalogPatches(assetsDir, assetNames, loaders[0]);
  if (patched !== source) fs.writeFileSync(path.join(assetsDir, name), patched);
  for (const catalog of catalogs) fs.writeFileSync(catalog.target, catalog.source);
  return { changed: patched !== source || catalogs.length > 0 };
}

module.exports = {
  MESSAGE_IDS, translations, settingsContract, settingComponent, catalogPatches, patchSettingsSource, applySettingsPatch, webpackFactory,
  settingsDescriptor: {
    id: "general-setting", phase: "extracted-app:post-webview", order: 20_980,
    ciPolicy: "optional", apply: applySettingsPatch,
  },
};
