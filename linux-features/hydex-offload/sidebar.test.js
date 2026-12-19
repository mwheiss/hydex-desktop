"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { applySidebarPatch, STORAGE_KEY } = require("./sidebar.js");
const { sidebarSource, settingsSource } = require("./fixtures/sidebar.js");

function withFixtures(callback) {
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "hydex-sidebar-"));
  try {
    const assets = path.join(extracted, "webview/assets/async");
    fs.mkdirSync(assets, { recursive: true });
    const sidebar = path.join(assets, "sidebar.js");
    const settings = path.join(assets, "settings.js");
    fs.writeFileSync(sidebar, sidebarSource);
    fs.writeFileSync(settings, settingsSource);
    callback(extracted, sidebar, settings);
  } finally {
    fs.rmSync(extracted, { recursive: true, force: true });
  }
}

function loadRenderer(sources, stored, unified = true) {
  const atom = (key, initial) => ({ key, initial });
  const scope = {
    get(state, argument) {
      if (typeof state === "function") return state(argument, scope);
      return stored.get(state.key) ?? state.initial;
    },
    set(state, value) { stored.set(state.key, value); },
  };
  const imports = {
    store: { m3: atom, m: atom, Kn: (key, initial) => mode => scope.get(atom(key(mode), initial)) },
    derive: { selector: fn => (argument, context) => fn(argument, context) },
    flags: { mm: atom("feature-state", "enabled") },
    access: {
      B9: atom("unified-recents", unified ? "enabled" : "disabled"),
      work: atom("work", { localThreadsAllowed: true, cloudThreadsAllowed: true }),
      capable: atom("capable", true),
      unified: atom("unified", unified),
    },
    projects: {
      links: atom("linked", [["local-linked", "cloud-project"]]),
      local: atom("local", ["local-linked", "local-standalone"]),
      threads: atom("threads", ["codex-thread"]),
      allowed: () => true,
    },
    jsx: { jsx: (type, props) => ({ type, props }) },
    react: {},
    platform: {},
    settings: {
      read: state => scope.get(state),
      write: (owner, state, value) => { owner.set(state, value); return Promise.resolve(); },
    },
    hooks: { gh: () => scope, g: () => scope, Ul: state => scope.get(state) },
    root: { u: {} },
    ui: { Row: "settings-row", Switch: "switch" },
    strings: { useIntl: () => ({ formatMessage: message => message.defaultMessage }) },
    keys: { general: {} },
  };
  const factories = Object.assign({}, ...sources.map(source => vm.runInNewContext(
    source.replace("export const ", "const ") + "\n__webpack_modules__",
  )));
  const cache = new Map(Object.entries(imports));
  function requireModule(id) {
    if (cache.has(id)) return cache.get(id);
    const exports = {};
    cache.set(id, exports);
    factories[id]({ exports }, exports, requireModule);
    return exports;
  }
  requireModule.d = (exports, _live, values) => Object.assign(exports, values);
  const prefs = requireModule("prefs");
  const sidebar = requireModule("sidebar");
  const settings = requireModule("general");
  return {
    row(view = "General") {
      const row = settings[view]().props.children.find(item => item.type.name === "codexLinuxHydexSidebarSetting");
      return row.type();
    },
    options: mode => scope.get(sidebar.options, mode),
    menu: mode => prefs.sourceMenu(scope.get(prefs.filter, mode)),
    visible(mode) {
      return JSON.parse(JSON.stringify(scope.get(sidebar.projection, {
        sidebarMode: mode,
        includeAllProjects: true,
        chatGptSource: { chatTargets: ["chatgpt-chat"], projects: ["cloud-project"] },
        recentChatFilters: scope.get(prefs.filter, mode),
      })));
    },
  };
}

test("General settings control both sidebar modes without replacing linked local projects", () => {
  withFixtures((extracted, sidebar, settings) => {
    assert.deepEqual(applySidebarPatch(extracted), { changed: true });
    const sources = [sidebar, settings].map(file => fs.readFileSync(file, "utf8"));
    assert.deepEqual(applySidebarPatch(extracted), { changed: false });
    const stored = new Map([
      ["sidebar-recent-chat-source:codex", "chatgpt"],
      ["sidebar-recent-chat-source:chatgpt", "all"],
    ]);
    const app = loadRenderer(sources, stored);
    const row = app.row();
    assert.equal(row.props.entry.title.localizedText, "Show ChatGPT chats and projects in Hydex");
    assert.equal(row.props.control.props.checked, false);
    assert.equal(app.row("ChatGeneral").props.control.props.checked, false);
    assert.equal(app.options("codex").source, "codex");
    assert.deepEqual(app.visible("codex"), {
      chatTargets: [], projects: [], localProjects: ["local-linked", "local-standalone"], codexThreads: ["codex-thread"],
    });
    const chatgpt = app.visible("chatgpt");
    assert.deepEqual(chatgpt.chatTargets, ["chatgpt-chat"]);
    assert.deepEqual(chatgpt.projects, ["cloud-project"]);
    assert.equal(app.menu("codex").length, 0);

    app.row("ChatGeneral").props.control.props.onChange(true);
    assert.equal(stored.get(STORAGE_KEY), true);
    assert.equal(stored.get("sidebar-recent-chat-source:codex"), "chatgpt");
    assert.equal(app.row().props.control.props.checked, true);
    assert.equal(app.options("codex").source, "all");
    assert.deepEqual(app.visible("codex"), {
      chatTargets: ["chatgpt-chat"], projects: ["cloud-project"], localProjects: ["local-standalone"], codexThreads: [],
    });
    assert.equal(app.menu("codex").length, 2);
    assert.deepEqual(app.visible("chatgpt"), chatgpt);

    const restarted = loadRenderer(sources, stored);
    assert.equal(restarted.row().props.control.props.checked, true);
    assert.equal(loadRenderer(sources, stored, false).options("codex").source, "codex");
  });
});

test("settings drift or a partial patch leaves all assets unchanged", () => {
  withFixtures((extracted, sidebar, settings) => {
    const drifted = settingsSource.replace(".macMenuBarEnabled", ".changedMenuBarEnabled");
    fs.writeFileSync(settings, drifted);
    assert.throws(() => applySidebarPatch(extracted), /native General setting contract missing/);
    assert.equal(fs.readFileSync(sidebar, "utf8"), sidebarSource);
    assert.equal(fs.readFileSync(settings, "utf8"), drifted);

    fs.writeFileSync(settings, settingsSource);
    applySidebarPatch(extracted);
    const partial = fs.readFileSync(sidebar, "utf8").replace(
      'of (filters.hydexCodexOnly?[]:menu))', 'of menu)',
    );
    fs.writeFileSync(sidebar, partial);
    assert.throws(() => applySidebarPatch(extracted), /incomplete or invalid patch/);
    assert.equal(fs.readFileSync(sidebar, "utf8"), partial);
  });
});

test("the signed sidebar uses direct persisted settings while retaining other Recents filters", () => {
  withFixtures((extracted,sidebar,settings) => {
    const currentSidebar = sidebarSource.replace("(0,store.m3)", "store.m")
      .replace("(0,projects.allowed)(mode)", "read(projects.allowed,mode)")
      .replace("return items}", 'items.push({id:"other-files"});return items}')
      .replace("(({sidebarMode:mode,mode:grouping,includeAllProjects:all=!1,chatGptSource:chat,recentChatFilters:filters},{get:read})=>{",
        "((args,context)=>(function(read,{sidebarMode:mode,mode:grouping,includeAllProjects:all=!1,chatGptSource:chat,recentChatFilters:filters}){")
      .replace("let{source:kind,", "let a,b,c,{source:kind,")
      .replace("codexThreads:filters.codex?read(projects.threads):[]}});",
        "codexThreads:filters.codex?read(projects.threads):[]}})(context.get,args));");
    const currentSettings = settingsSource.replace("(0,hooks.gh)(root.u)", "hooks.g(root.u)")
      .replace("(0,strings.useIntl)()", "strings.useIntl()")
      .replace("(0,platform.usePlatform)()", "platform.usePlatform()")
      .replace("(0,settings.read)(keys.general.macMenuBarEnabled)", "settings.read(keys.general.macMenuBarEnabled)")
      .replace("scope.set(keys.general.macMenuBarEnabled,value)", "settings.write(scope,keys.general.macMenuBarEnabled,value).catch(()=>{})");
    fs.writeFileSync(sidebar,currentSidebar);
    fs.writeFileSync(settings,currentSettings);
    assert.deepEqual(applySidebarPatch(extracted),{changed:true});
    assert.deepEqual(applySidebarPatch(extracted),{changed:false});
    const stored = new Map();
    const app = loadRenderer([sidebar,settings].map(file=>fs.readFileSync(file,"utf8")),stored);
    assert.deepEqual(Array.from(app.menu("codex"),item=>item.id),["other-files"]);
    app.row().props.control.props.onChange(true);
    assert.equal(stored.get(STORAGE_KEY),true);
    assert.equal(app.row("ChatGeneral").props.control.props.checked,true);
  });
});
