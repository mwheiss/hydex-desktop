"use strict";

const { findMatchingBrace, escapeRegExp } = require("./minified-js.js");

const ID = "[A-Za-z_$][\\w$]*";
const MEMBER = `${ID}(?:\\.${ID})*`;
const CALLEE = `(?:\\(0,${ID}\\.${ID}\\)|${ID}(?:\\.${ID})?)`;
const unique = (source, pattern) => {
  const matches = [...source.matchAll(pattern)];
  return matches.length === 1 ? matches[0] : null;
};

// rspack chunk: `export const __webpack_modules__={key(module,exports,require){…},…}`.
// Returns the module factory that contains `index`, so injected code shares
// that module's scope and captures only aliases declared by that factory.
function webpackFactory(source, index) {
  const head = "__webpack_modules__={";
  const start = source.indexOf(head);
  if (start < 0) return null;
  const entry = new RegExp(`(?<id>[\\w$]+|"(?:[^"\\\\]|\\\\.)*")(?:(?:\\((?<methodArgs>${ID}(?:,${ID}){0,2})?\\))|(?::(?<wrapped>\\()?function\\((?<functionArgs>${ID}(?:,${ID}){0,2})?\\)))\\{`, "y");
  let cursor = start + head.length;
  for (;;) {
    entry.lastIndex = cursor;
    const match = entry.exec(source);
    if (!match) return null;
    const open = entry.lastIndex - 1;
    const end = findMatchingBrace(source, open);
    if (end < 0) return null;
    if (index > open && index < end) {
      const { id, methodArgs, functionArgs } = match.groups;
      return { open, end, params: (methodArgs ?? functionArgs ?? "").split(","),
        id: id.startsWith('"') ? JSON.parse(id) : id };
    }
    cursor = end + 1;
    if (match.groups.wrapped != null && source[cursor] === ")") cursor += 1;
    if (source[cursor] !== ",") return null;
    cursor += 1;
  }
}

// Factory-scope alias bound to one required module, e.g. `m=a("zd8w")`.
function factoryImport(factory, requireName, alias) {
  const declarations = [...factory.matchAll(new RegExp(`(?<![\\w$.])${escapeRegExp(alias)}=${escapeRegExp(requireName)}\\("([^"]+)"\\)`, "g"))];
  return declarations.length === 1 ? declarations[0][1] : null;
}

// Reuse the native General row, switch, locale hook, platform hook and React
// namespace. All aliases are captured from the current menu-bar setting and its
// own module factory, never from chunk or module ids.
function settingsContract(source) {
  const owner = unique(source, new RegExp(`function (${ID})\\((${ID})\\)\\{.{0,600}?\\{platform:(${ID})\\}=(${CALLEE})\\(\\),.{0,200}?(${ID})=(${CALLEE})\\((${MEMBER})\\.macMenuBarEnabled\\);if\\("macOS"!==\\3\\)return null;`, "g"));
  if (!owner || !";{}".includes(source[owner.index - 1])) return null;
  const factory = webpackFactory(source, owner.index);
  const requireName = factory?.params[2];
  if (!requireName) return null;
  const factoryText = source.slice(factory.open, factory.end + 1);
  const end = findMatchingBrace(source, source.indexOf("{", owner.index));
  if (end < 0 || end > factory.end) return null;
  const body = source.slice(owner.index, end + 1);
  const row = unique(body, new RegExp(`\\(0,(${ID})\\.jsx\\)\\((${MEMBER}),\\{entry:${MEMBER},description:${ID},control:${ID}\\}`, "g"));
  const toggle = unique(body, new RegExp(`\\(0,${ID}\\.jsx\\)\\((${MEMBER}),\\{checked:${ID},onChange:${ID},ariaLabel:${ID}\\}`, "g"));
  const intlUse = unique(body, new RegExp(`(${ID})\\.formatMessage\\(\\{id:"settings\\.general\\.macMenuBar\\.ariaLabel"`, "g"));
  const intl = intlUse && unique(body, new RegExp(`(?<![\\w$.])${escapeRegExp(intlUse[1])}=(${CALLEE})\\(\\)`, "g"));
  if (!row || !toggle || !intl || !factoryImport(factoryText, requireName, row[1])) return null;
  const reactModules = new Map();
  for (const [, alias] of factoryText.matchAll(new RegExp(`\\(0,(${ID})\\.useState\\)\\(`, "g"))) {
    const id = factoryImport(factoryText, requireName, alias);
    if (id != null) reactModules.set(id, alias);
  }
  if (reactModules.size !== 1) return null;
  const renderMatches = [...factoryText.matchAll(new RegExp(`\\(0,${escapeRegExp(row[1])}\\.jsx\\)\\(${escapeRegExp(owner[1])},\\{appName:(?:${MEMBER}|"[^"\\\\]*")\\}\\)`, "g"))];
  if (renderMatches.length === 0) return null;
  const scope = unique(body, new RegExp(String.raw`\(0,(${ID})\.gh\)\((${MEMBER})\)`, "g"));
  let state = scope && factoryImport(factoryText, requireName, scope[1]) &&
    factoryImport(factoryText, requireName, scope[2].split(".")[0])
    ? { hooks: scope[1], root: scope[2] } : null;
  if (!state) {
    const directScope = unique(body, new RegExp(String.raw`(?<![\w$.])(?<value>${ID})=(?<hook>${ID}\.${ID})\((?<root>${ID}\.${ID})\)`, "g"));
    const directRead = owner[6].match(new RegExp(String.raw`^(?<module>${ID})\.${ID}$`));
    if (directScope && directRead) {
      const {value,hook,root} = directScope.groups;
      const setter = unique(body, new RegExp(String.raw`(?<write>${directRead.groups.module}\.${ID})\(${value},${escapeRegExp(owner[7])}\.macMenuBarEnabled,${ID}\)\.catch\(`, "g"));
      if (setter && [hook,root,owner[6]].every(member=>factoryImport(factoryText,requireName,member.split(".")[0]))) {
        state = {scope:hook, root, read:owner[6], write:setter.groups.write};
      }
    }
  }
  return {
    requireName, state,
    row: row[2], toggle: toggle[1], react: [...reactModules.values()][0], platformHook: owner[4], jsx: row[1],
    intlHook: intl[1],
    ownerStart: owner.index, ownerEnd: end + 1,
    renders: renderMatches.map(match => factory.open + match.index),
    renderEnds: renderMatches.map(match => factory.open + match.index + match[0].length),
  };
}

module.exports = { settingsContract, webpackFactory };
