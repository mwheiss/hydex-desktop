#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { sidebarSource, settingsSource } = require("./fixtures/sidebar.js");

const {
  createPatchReport,
  enabledFeatureFailuresFromReport,
} = require("../../scripts/lib/patch-report.js");
const {
  applyExtractedAppPatchDescriptors,
  applyWebviewAssetPatchDescriptors,
  normalizePatchDescriptors,
} = require("../../scripts/patches/engine.js");
const {
  loadLinuxFeaturePatchDescriptors,
} = require("../../scripts/lib/linux-features.js");
const {
  CONTROL_MARKER,
  NEXT_TURN_MARKER,
  PRODUCT_MODE_LOCALE_LABEL_MARKER,
  PRODUCT_MODE_LABEL_MARKER,
  PRODUCT_MODE_SELECTED_LABEL_MARKER,
  REQUEST_MARKER,
  applyHydexComposerControlPatch,
  applyHydexProductNamePatch,
  applyHydexProductModeLocalePatch,
  applyHydexProductModeLabelPatch,
  applyHydexProductModeSelectedLabelPatch,
  applyHydexRequestBridgePatch,
  descriptors,
  matchesHydexComposerContract,
  matchesHydexProductModeLabelContract,
  matchesHydexProductModeSelectedLabelContract,
  matchesHydexRequestBridgeContract,
} = require("./patch.js");

const stageHook = path.join(__dirname, "stage.sh");

function requestBridgeFixture({current = false} = {}) {
  const constructor = current
    ? "constructor(e,t=null,n=!1,r=()=>void 0,i,a){this.hostId=e,this.transport=t,this.useHostRequestScheduler=n,this.getThreadAccess=r,this.getRequestRejection=i,this.deleteCloudThread=a}"
    : "constructor(e,t=null,n=!1,r=()=>void 0,i){this.hostId=e,this.transport=t,this.useHostRequestScheduler=n,this.getThreadAccess=r,this.getRequestRejection=i}";
  const sendRequest = current
    ? 'async sendRequest(e,t,n,r){if(null==this.transport)throw Error("AppServerRequestClient is missing a message dispatcher");let i=n??defaults;return"config/read"===e&&null==r?this.sendConfigReadRequest(t,i):this.enqueueRequest(e,t,i,r)}'
    : "async sendRequest(e,t,n){if(this.dispatchMessage==null)throw Error(`AppServerRequestClient is missing a message dispatcher`);return e===`config/read`?this.sendConfigReadRequest(t,n):this.enqueueRequest(e,t,n)}";
  return [
    "class AppServerClient{",
    "dispatchMessage=()=>{};",
    constructor,
    "sendConfigReadRequest(e,t){return{method:`config/read`,params:e,options:t}}",
    "enqueueRequest(e,t,n){return{method:e,params:t,options:n}}",
    sendRequest,
    "}",
  ].join("");
}

function localComposerFixture() {
  return [
    fullLocalUsageFixture(),
    productModeSelectedLabelFixture(),
    productModeLabelFixture(),
    "function modelSelectionWrapper(e){let {modelSettings:baseSettings,setDefaultModelAndReasoningEffort:setBaseDefault,setModelAndReasoningEffort:setBaseModel,setModelAndReasoningEffortForNextTurn:setBaseNext}=useBaseModelSelection(e),selectModel=()=>{};",
    "return{modelSettings:baseSettings,setDefaultModelAndReasoningEffort:setBaseDefault,setModelAndReasoningEffort:setBaseModel,selectComposerModelAndReasoningEffort:selectModel}}",
    "function localModelPicker(e){let cache=(0,memo.c)(10),{allowAeonDraftModelSelection:allow,conversationId:conversation,hideLabel:hide,permissionsCwdOverride:cwd,permissionsHostId:host}=e,enabled=allow!==void 0&&allow,[view,setView]=(0,React.useState)(`simple`);",
    "let modelSelection=useModelSelection(props),{modelSettings:settings,selectComposerModelAndReasoningEffort:select,setDefaultModelAndReasoningEffort:setDefault,setModelAndReasoningEffort:setModel}=modelSelection,tooltip=`composer.intelligenceDropdown.tooltip`,trigger={\"data-codex-intelligence-trigger\":!0};",
    "let result;return cache[0]!==trigger?(result=(0,jsx.jsx)(jsx.Fragment,{children:(0,jsx.jsx)(Menu,{triggerButton:trigger})}),cache[0]=trigger,cache[1]=result):result=cache[1],result}",
    "function supportsPersistent(e){let{reasoningEffort:t}=e;return t===`persistent`}",
  ].join("");
}

function productModeSelectedLabelFixture() { return "function productModeSelector(mode){let label=productModeLabels.chatGpt,visible=ChatGptWordmark;if(\"codex\"===mode){let selected;label=productModeLabels.codex;cache[3]===Symbol.for(`react.memo_cache_sentinel`)?(selected=(0,jsx.jsx)(CodexWordmark,{\"aria-hidden\":\"true\",className:\"h-[1em] w-auto overflow-visible\",\"data-no-autosize\":!0}),cache[3]=selected):selected=cache[3],visible=selected}else if(mode===`work`){visible=ChatGptWordmark}return(0,jsx.jsxs)(`span`,{children:[(0,jsx.jsx)(Message,{...label}),visible]})}"; }

function productModeLabelFixture() { return "var productModeLabels=createMessages({codex:{id:\"sidebarElectron.productMode.codex\",defaultMessage:\"Codex\",description:\"Codex option in the sidebar mode selector\"},priority:{id:`sidebarElectron.priorityThreads.details.codex`,defaultMessage:`Codex`}});"; }

function localeProductModeFixture(label = "Codex", marker = "") {
  return 'export default {"sidebarElectron.productMode.chatGpt":"ChatGPT","sidebarElectron.productMode.codex":'+JSON.stringify(label)+marker+',"sidebarElectron.productMode.codex.description.developer":"Build, debug, and ship"};';
}

function chatComposerFixture() {
  return [
    "function chatModelPicker({selectedModel:e}){",
    "let tooltip=`composer.intelligenceDropdown.tooltip`;",
    "return(0,jsx.jsx)(Menu,{\"data-codex-intelligence-trigger\":!0,model:e})",
    "}",
  ].join("");
}

test("current service-tier composer accepts the split trigger and remains idempotent", () => {
  const source = localComposerFixture()
    .replace("allowAeonDraftModelSelection:allow", "serviceTierDefaults:allow")
    .replace('"data-codex-intelligence-trigger":!0', '"aria-haspopup":`menu`');
  const patched = applyHydexComposerControlPatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /codexLinuxHydexOffloadControl/);
  assert.match(patched, /setModelAndReasoningEffortForNextTurn/);
  assert.equal(applyHydexComposerControlPatch(patched), patched);
  new vm.Script(patched);
});

test("home-aware service-tier composer preserves the local control contract", () => {
  const source = localComposerFixture()
    .replace("allowAeonDraftModelSelection:allow", "serviceTierDefaults:allow")
    .replace("hideLabel:hide,", "hideLabel:hide,home:home,");
  assert.equal(matchesHydexComposerContract(source), true);
  const patched = applyHydexComposerControlPatch(source);
  assert.notEqual(patched, source);
  assert.ok(patched.includes("home:home"));
  assert.ok(patched.includes(CONTROL_MARKER));
  assert.ok(patched.includes(NEXT_TURN_MARKER));
  assert.equal(applyHydexComposerControlPatch(patched), patched);
  new vm.Script(patched);
});

test("anonymous rspack picker exports retain a stable local control component", () => {
  const source = localComposerFixture()
    .replace("function localModelPicker(e){", "var exported={M:function(e){")
    .replace("function supportsPersistent", "};function supportsPersistent");
  assert.equal(matchesHydexComposerContract(source), true);
  const patched = applyHydexComposerControlPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyHydexComposerControlPatch(patched), patched);
  new vm.Script(patched);
  const jsx = { Fragment: "fragment", jsx: (type, props) => ({type, props}), jsxs: (type, props) => ({type, props}) };
  const render = vm.runInNewContext(patched + ";exported.M", {
    jsx, Menu: "ModelMenu", createMessages: e => e, memo: {c: () => []}, props: {},
    React: {useState: initial => [initial, () => {}]},
    useModelSelection: () => ({modelSettings: {model: "model", reasoningEffort: "low"},
      selectComposerModelAndReasoningEffort() {}, setDefaultModelAndReasoningEffort() {}, setModelAndReasoningEffort() {}}),
  });
  const first = render({permissionsHostId: "local"}).props.children[1];
  assert.equal(first.type, render({permissionsHostId: "local"}).props.children[1].type);
  assert.equal(render({permissionsHostId: "remote"}).props.children[1], null);
  assert.equal(matchesHydexComposerContract(source + source), false);
});

test("unknown or duplicate local composer props remain rejected", () => {
  for (const extra of ["unknown:extra,", "home:first,home:second,"]) {
    const source = localComposerFixture().replace("hideLabel:hide,", `hideLabel:hide,${extra}`);
    assert.equal(matchesHydexComposerContract(source), false);
    const { value, warnings } = captureWarnings(() => applyHydexComposerControlPatch(source));
    assert.equal(value, source);
    assert.ok(warnings.some((warning) => warning.includes("found 0")));
  }
});

test("current composer ignores a nested memoized callback return", () => {
  const source = localComposerFixture().replace(
    "let result;return",
    "const nested=()=>{let inner;return inner={value:1},inner};let result;return",
  );
  const patched = applyHydexComposerControlPatch(source);
  assert.notEqual(patched, source);
  assert.ok(patched.includes("const nested=()=>{let inner;return inner={value:1},inner}"));
  assert.equal(applyHydexComposerControlPatch(patched), patched);
  new vm.Script(patched);
});

test("nested return variables do not obscure the owned composer return", () => {
  const source = localComposerFixture().replace("let result;return", "const nested=()=>{let result;return result={value:1},result};let result;return");
  const { value, warnings } = captureWarnings(() => applyHydexComposerControlPatch(source));
  assert.notEqual(value, source);
  assert.ok(value.includes("const nested=()=>{let result;return result={value:1},result}"));
  assert.deepEqual(warnings, []);
  new vm.Script(value);
});

test("a missing terminal composer return remains byte-identical", () => {
  const source = localComposerFixture().replace(",result}", ",different}");
  const { value, warnings } = captureWarnings(() => applyHydexComposerControlPatch(source));
  assert.equal(value, source);
  assert.ok(warnings.some((warning) => warning.includes("Could not resolve local model picker symbols")));
});

function makeStorage(value, options = {}) {
  return {
    getItem(key) {
      assert.equal(key, "hydex.offloadOverride");
      if (options.throwOnRead) throw new Error("storage unavailable");
      return value;
    },
  };
}

function makeMutableStorage(initialValue = null) {
  let value = initialValue;
  return {
    getItem(key) {
      assert.equal(key, "hydex.offloadOverride");
      return value;
    },
    removeItem(key) {
      assert.equal(key, "hydex.offloadOverride");
      value = null;
    },
    setItem(key, nextValue) {
      assert.equal(key, "hydex.offloadOverride");
      value = nextValue;
    },
    value() {
      return value;
    },
  };
}

function evaluateRequestClient(source, storage) {
  return Function("localStorage", `${source};return AppServerClient;`)(storage);
}

function applyPatchTwice(patchFn, source) {
  const patched = patchFn(source);
  assert.notEqual(patched, source);
  assert.equal(patchFn(patched), patched);
  return patched;
}

function captureWarnings(callback) {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    return { value: callback(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

function withTempDir(callback) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydex-offload-feature-"));
  try {
    return callback(tempDir);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function withFeatureConfig(enabled, callback) {
  const originalConfig = process.env.CODEX_LINUX_FEATURES_CONFIG;
  return withTempDir((tempDir) => {
    const configPath = path.join(tempDir, "features.json");
    fs.writeFileSync(configPath, `${JSON.stringify({ enabled })}\n`);
    process.env.CODEX_LINUX_FEATURES_CONFIG = configPath;
    try {
      return callback(path.resolve(__dirname, ".."));
    } finally {
      if (originalConfig == null) delete process.env.CODEX_LINUX_FEATURES_CONFIG;
      else process.env.CODEX_LINUX_FEATURES_CONFIG = originalConfig;
    }
  });
}

function hydexDescriptors(featuresRoot) {
  return normalizePatchDescriptors(
    loadLinuxFeaturePatchDescriptors({ featuresRoot }).filter(
      (descriptor) => descriptor.featureId === "hydex-offload",
    ),
  );
}

function writeWebviewAsset(extractedDir, name, source) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  fs.mkdirSync(path.dirname(path.join(assetsDir,name)), { recursive: true });
  fs.writeFileSync(path.join(assetsDir, name), source);
}

function writeFakeCodex(filePath, version, { hydex = false, full = true, modelPicker = true } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const schema = {
    definitions: {ModelOffloadRuntimeOverride: {enum: full ? ["force_on", "force_full", "force_off"] : ["force_on", "force_off"]}},
    oneOf: modelPicker ? ["read", "select"].map((action) => ({
      properties: {method: {enum: [`hydex/offloadModels/${action}`]}},
    })) : [],
  };
  fs.writeFileSync(filePath, [
    "#!/bin/sh",
    "case \"${1:-}\" in",
    `  --version) printf 'codex-cli ${version}\\n' ;;`,
    hydex
      ? "  --help) printf '%s\\n' '--offload' '--no-offload' ;;"
      : "  --help) printf '%s\\n' 'official codex' ;;",
    hydex
      ? `  app-server) shift 2; full_schema_dir=""; while [ "$#" -gt 0 ]; do if [ "$1" = "--out" ]; then shift; full_schema_dir="$1"; fi; shift; done; mkdir -p "$full_schema_dir"; printf '%s\\n' '${JSON.stringify(schema)}' > "$full_schema_dir/ClientRequest.json" ;;`
      : "  app-server) exit 1 ;;",
    "  *) exit 0 ;;",
    "esac",
    "",
  ].join("\n"), { mode: 0o755 });
}

function runStageHook(root, hydexBinary) {
  const appDir = path.join(root, "app");
  const upstreamDir = path.join(root, "upstream");
  const toolDir = path.join(root, "tools");
  fs.mkdirSync(toolDir, { recursive: true });
  const fileTool = path.join(toolDir, "file");
  fs.writeFileSync(
    fileTool,
    "#!/bin/sh\nprintf '%s: ELF 64-bit LSB pie executable, x86-64, static-pie linked\\n' \"$1\"\n",
    { mode: 0o755 },
  );
  return childProcess.spawnSync("bash", [stageHook], {
    encoding: "utf8",
    env: {
      ...process.env,
      ARCH: "x86_64",
      CODEX_UPSTREAM_APP_DIR: upstreamDir,
      HYDEX_CLI_BINARY: hydexBinary,
      INSTALL_DIR: appDir,
      PATH: `${toolDir}:${process.env.PATH}`,
    },
  });
}

test("hydex-offload is self-contained and does not enable unrelated features", () => {
  withFeatureConfig(["hydex-offload"], (featuresRoot) => {
    assert.deepEqual(
      [...new Set(loadLinuxFeaturePatchDescriptors({ featuresRoot }).map(
        (descriptor) => descriptor.featureId,
      ))],
      ["hydex-offload"],
    );
  });
});

test("feature loader exposes every enforced branding and offload surface", () => {
  withFeatureConfig(["hydex-offload"], (featuresRoot) => {
    const loaded = hydexDescriptors(featuresRoot);

    assert.deepEqual(
      loaded.map((descriptor) => [
        descriptor.id,
        descriptor.phase,
        descriptor.ciPolicy,
        descriptor.enforceWhenEnabled,
      ]),
      [
        [
          "feature:hydex-offload:hydex-desktop-product-name",
          "extracted-app:pre-webview",
          "optional",
          true,
        ],
        ["feature:hydex-offload:hydex-offload-request-bridge", "webview-asset", "optional", true],
        ["feature:hydex-offload:hydex-product-mode-label", "webview-asset", "optional", true],
        [
          "feature:hydex-offload:hydex-product-mode-selected-label",
          "webview-asset",
          "optional",
          true,
        ],
        ["feature:hydex-offload:hydex-offload-next-turn-updater", "extracted-app:pre-webview", "optional", true],
        ["feature:hydex-offload:hydex-offload-composer-control", "webview-asset", "optional", true],
        ["feature:hydex-offload:hydex-full-local-credit-admission", "webview-asset", "optional", true],
        ["feature:hydex-offload:hydex-full-local-submit-admission", "extracted-app:pre-webview", "optional", true],
        [
          "feature:hydex-offload:hydex-product-mode-locale-labels",
          "extracted-app:post-webview",
          "optional",
          true,
        ],
        ["feature:hydex-offload:hydex-sidebar-visibility", "extracted-app:post-webview", "optional", true],
      ],
    );
  });
});

test("Hydex patcher changes only the visible Electron product name", () => {
  withTempDir((root) => {
    const packagePath = path.join(root, "package.json");
    const original = {
      name: "@openai/codex",
      productName: "Codex",
      version: "26.901.51231",
      description: "Codex",
    };
    fs.writeFileSync(packagePath, `${JSON.stringify(original, null, 2)}\n`);

    assert.deepEqual(applyHydexProductNamePatch(root), {
      changed: true,
      target: "package.json",
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(packagePath, "utf8")), {
      ...original,
      productName: "Hydex",
    });
    assert.deepEqual(applyHydexProductNamePatch(root), {
      changed: false,
      target: "package.json",
    });

    fs.writeFileSync(packagePath, '{"productName":"Unexpected"}\n');
    assert.throws(
      () => applyHydexProductNamePatch(root),
      /Expected Electron productName Codex/,
    );
  });
});

test("Hydex patcher changes only the sidebar product-mode label", () => {
  const source = productModeLabelFixture();
  const patched = applyPatchTwice(applyHydexProductModeLabelPatch, source);

  assert.match(patched, new RegExp(PRODUCT_MODE_LABEL_MARKER));
  assert.match(
    patched,
    /id:"sidebarElectron\.productMode\.codex",defaultMessage:"Hydex"/,
  );
  assert.match(
    patched,
    /id:`sidebarElectron\.priorityThreads\.details\.codex`,defaultMessage:`Codex`/,
  );
  assert.equal(matchesHydexProductModeLabelContract(source), true);
  assert.equal(matchesHydexProductModeLabelContract(patched), true);
});

test("ambiguous sidebar product-mode labels warn and remain byte-identical", () => {
  const source = `${productModeLabelFixture()}${productModeLabelFixture()}`;
  const { value, warnings } = captureWarnings(() => applyHydexProductModeLabelPatch(source));

  assert.equal(value, source);
  assert.deepEqual(warnings, [
    "WARN: Expected one current Codex product-mode label, found 2 original and 0 patched - skipping Hydex product-mode label patch",
  ]);
});

test("Hydex patcher replaces the selected Codex wordmark with visible Hydex text", () => {
  const source = productModeSelectedLabelFixture();
  const patched = applyPatchTwice(applyHydexProductModeSelectedLabelPatch, source);

  assert.match(patched, new RegExp(PRODUCT_MODE_SELECTED_LABEL_MARKER));
  assert.match(
    patched,
    /jsx\.jsx\)\(`span`,\{"aria-hidden":`true`,className:`font-openai-sans`,children:`Hydex`\}\)/,
  );
  assert.doesNotMatch(patched, /jsx\.jsx\)\(CodexWordmark/);
  assert.match(patched, /visible=ChatGptWordmark/);
  assert.equal(matchesHydexProductModeSelectedLabelContract(source), true);
  assert.equal(matchesHydexProductModeSelectedLabelContract(patched), true);
});

test("ambiguous selected Codex wordmarks warn and remain byte-identical", () => {
  const source = `${productModeSelectedLabelFixture()}${productModeSelectedLabelFixture()}`;
  const { value, warnings } = captureWarnings(
    () => applyHydexProductModeSelectedLabelPatch(source),
  );

  assert.equal(value, source);
  assert.deepEqual(warnings, [
    "WARN: Expected one selected Codex product-mode wordmark, found 2 original and 0 patched - skipping Hydex selected product-mode label patch",
  ]);
});

test("Hydex patcher changes the product-mode label in every locale catalog", () => {
  withTempDir((root) => {
    const assetsDir = path.join(root, "webview", "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const locales = [
      ["bn-BD-current.js", "কোডেক্স"],
      ["de-DE-current.js", "Codex"],
    ];
    const localeNames = locales.map(([name]) => name);
    for (const [name, label] of locales) {
      fs.writeFileSync(path.join(assetsDir, name), localeProductModeFixture(label));
    }
    fs.writeFileSync(path.join(assetsDir, "unrelated.js"), "export default {};");

    assert.deepEqual(applyHydexProductModeLocalePatch(root), {
      changed: true,
      matched: 2,
      targets: localeNames,
    });
    for (const name of localeNames) {
      const source = fs.readFileSync(path.join(assetsDir, name), "utf8");
      assert.equal(
        source.includes(
          '"sidebarElectron.productMode.codex":"Hydex"/*' +
            PRODUCT_MODE_LOCALE_LABEL_MARKER +
            "*/",
        ),
        true,
      );
    }
    assert.deepEqual(applyHydexProductModeLocalePatch(root), {
      changed: false,
      matched: 2,
      targets: localeNames,
    });
  });
});

test("locale patch validates every catalog before changing any file", () => {
  withTempDir((root) => {
    const assetsDir = path.join(root, "webview", "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const validPath = path.join(assetsDir, "de-DE-current.js");
    const driftedPath = path.join(assetsDir, "fr-FR-current.js");
    const valid = localeProductModeFixture();
    fs.writeFileSync(validPath, valid);
    fs.writeFileSync(
      driftedPath,
      `${localeProductModeFixture()}${localeProductModeFixture()}`,
    );

    assert.throws(
      () => applyHydexProductModeLocalePatch(root),
      /Unexpected Codex locale contract in fr-FR-current\.js/,
    );
    assert.equal(fs.readFileSync(validPath, "utf8"), valid);
  });
});

test("stage hook replaces and retains a version-matched Hydex CLI", () => {
  withTempDir((root) => {
    const appBinary = path.join(root, "app", "resources", "codex");
    const upstreamBinary = path.join(root, "upstream", "resources", "codex");
    const hydexBinary = path.join(root, "hydex", "codex");
    writeFakeCodex(appBinary, "0.153.1");
    writeFakeCodex(upstreamBinary, "0.153.1");
    writeFakeCodex(hydexBinary, "0.153.1", { hydex: true });

    const result = runStageHook(root, hydexBinary);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readFileSync(appBinary), fs.readFileSync(hydexBinary));
    assert.deepEqual(
      fs.readFileSync(path.join(root, "app", ".codex-linux", "features", "hydex-offload", "codex")),
      fs.readFileSync(hydexBinary),
    );
    const buildInfo = fs.readFileSync(
      path.join(root, "app", ".codex-linux", "features", "hydex-offload", "build-info"),
      "utf8",
    );
    assert.match(buildInfo, /^codex_version=0\.153\.1$/m);
    assert.match(buildInfo, /^original_codex_sha256=[a-f0-9]{64}$/m);
    assert.match(buildInfo, /^hydex_codex_sha256=[a-f0-9]{64}$/m);
  });
});

test("stage hook rejects a mismatched Hydex CLI without replacing the target", () => {
  withTempDir((root) => {
    const appBinary = path.join(root, "app", "resources", "codex");
    const upstreamBinary = path.join(root, "upstream", "resources", "codex");
    const hydexBinary = path.join(root, "hydex", "codex");
    writeFakeCodex(appBinary, "0.153.1");
    writeFakeCodex(upstreamBinary, "0.153.1");
    writeFakeCodex(hydexBinary, "0.153.0", { hydex: true });
    const original = fs.readFileSync(appBinary);

    const result = runStageHook(root, hydexBinary);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Hydex CLI version 0\.153\.0 does not match bundled Codex 0\.153\.1/);
    assert.deepEqual(fs.readFileSync(appBinary), original);
    assert.equal(
      fs.existsSync(path.join(root, "app", ".codex-linux", "features", "hydex-offload", "codex")),
      false,
    );
  });
});

test("stage hook shell syntax is valid", () => {
  assert.equal(childProcess.spawnSync("bash", ["-n", stageHook]).status, 0);
});

test("descriptors target the semantic current bundle owners", () => {
  assert.deepEqual(
    descriptors.map((descriptor) => [descriptor.id, descriptor.phase]),
    [
      ["hydex-desktop-product-name", "extracted-app:pre-webview"],
      ["hydex-offload-request-bridge", "webview-asset"],
      ["hydex-product-mode-label", "webview-asset"],
      ["hydex-product-mode-selected-label", "webview-asset"],
      ["hydex-offload-next-turn-updater", "extracted-app:pre-webview"],
      ["hydex-offload-composer-control", "webview-asset"],
      ["hydex-full-local-credit-admission", "webview-asset"],
      ["hydex-full-local-submit-admission", "extracted-app:pre-webview"],
      ["hydex-product-mode-locale-labels", "extracted-app:post-webview"],
      ["hydex-sidebar-visibility", "extracted-app:post-webview"],
    ],
  );
  assert.deepEqual(descriptors[1].assetNeedles, ["AppServerRequestClient is missing a message dispatcher"]);
  assert.equal(matchesHydexRequestBridgeContract(requestBridgeFixture()), true);
  assert.equal(matchesHydexProductModeLabelContract(productModeLabelFixture()), true);
  assert.equal(
    matchesHydexProductModeSelectedLabelContract(productModeSelectedLabelFixture()),
    true,
  );
  assert.equal(matchesHydexComposerContract(localComposerFixture()), true);
  assert.ok(descriptors[5].assetNeedles.includes("composer.intelligenceDropdown.tooltip"));
});

test("request bridge sends every Hydex override state on turn start", async () => {
  const patched = applyPatchTwice(applyHydexRequestBridgePatch, requestBridgeFixture());

  for (const [stored, expected] of [
    [null, null],
    ["force_on", "force_on"],
    ["force_off", "force_off"],
    ["invalid", null],
  ]) {
    const Client = evaluateRequestClient(patched, makeStorage(stored));
    const result = await new Client().sendRequest("turn/start", { threadId: "thread-1" });
    assert.deepEqual(result.params, {
      threadId: "thread-1",
      modelOffloadOverride: expected,
    });
  }

  const Client = evaluateRequestClient(patched, makeStorage(null, { throwOnRead: true }));
  const result = await new Client().sendRequest("turn/start", { threadId: "thread-1" });
  assert.equal(result.params.modelOffloadOverride, null);
});

test("request bridge supports flat and nested thread settings updates", async () => {
  const patched = applyHydexRequestBridgePatch(requestBridgeFixture());
  const Client = evaluateRequestClient(patched, makeStorage("force_on"));
  const client = new Client();

  const flat = await client.sendRequest("thread/settings/update", {
    effort: "high",
    threadId: "thread-1",
  });
  assert.deepEqual(flat.params, {
    effort: "high",
    modelOffloadOverride: "force_on",
    threadId: "thread-1",
  });

  const nested = await client.sendRequest("thread/settings/update", {
    threadId: "thread-1",
    threadSettings: { effort: "high" },
  });
  assert.deepEqual(nested.params, {
    threadId: "thread-1",
    threadSettings: {
      effort: "high",
      modelOffloadOverride: "force_on",
    },
  });
});

test("request bridge leaves unrelated app-server requests unchanged", async () => {
  const patched = applyHydexRequestBridgePatch(requestBridgeFixture());
  const Client = evaluateRequestClient(patched, makeStorage("force_off"));
  const params = { cursor: null };
  const result = await new Client().sendRequest("thread/list", params);

  assert.equal(result.params, params);
  assert.deepEqual(result.params, { cursor: null });
});

test("ambiguous request bridges warn and remain byte-identical", () => {
  const source = `${requestBridgeFixture()}${requestBridgeFixture().replaceAll("AppServerClient", "OtherClient")}`;
  const { value, warnings } = captureWarnings(() => applyHydexRequestBridgePatch(source));

  assert.equal(value, source);
  assert.deepEqual(warnings, [
    "WARN: Expected one app-server dispatcher and its request client constructor - skipping Hydex offload request bridge patch",
  ]);
});

test("composer patch adds an authoritative local control and next-turn update", () => {
  const patched = applyPatchTwice(applyHydexComposerControlPatch, localComposerFixture());

  assert.match(patched, new RegExp(CONTROL_MARKER));
  assert.match(patched, /hydex\.offloadOverride/);
  assert.match(patched, /popover:`auto`/);
  assert.match(patched, /role:`menuitemradio`/);
  assert.match(
    patched,
    /rounded-xl bg-surface-elevated-secondary p-1 text-default shadow-lg ring-1 ring-border/,
  );
  assert.equal([...patched.matchAll(/"data-value":/g)].length, 4);
  assert.equal(patched.includes(")(`select`,{"), false);
  assert.match(
    patched,
    new RegExp(
      `selectComposerModelAndReasoningEffort:selectModel,\\/\\*${NEXT_TURN_MARKER}\\*\\/` +
      "setModelAndReasoningEffortForNextTurn:setBaseNext",
    ),
  );
  assert.match(
    patched,
    /onApply:conversation==null\?void 0:e=>modelSelection\.setModelAndReasoningEffortForNextTurn\(settings\.model,settings\.reasoningEffort,\{threadSettings:\{modelOffloadOverride:e\}\}\)/,
  );
  assert.match(patched, /let u=l===`auto`\?null:l/);
  assert.match(patched, /inline-flex min-w-0 items-center gap-1/);
  assert.doesNotThrow(() => new vm.Script(patched));
});

// Upstream rspack imports use short names that can also name helper-local state
// and refs. Evaluate the injected component using those actual import bindings.
for (const [reactAlias, jsxAlias] of [
  ["g", "o"], // Signed 26.1029.61003: JSX import o was shadowed by the popover ref.
  ...["e", "t", "n", "r", "i", "a", "o", "s", "c", "l", "u", "d", "f"]
    .flatMap(alias => [[alias, "jsx"], ["React", alias]]),
]) {
  test(`minified import aliases ${reactAlias}/${jsxAlias} render and apply offload choices`, () => {
    const source = localComposerFixture()
      .replaceAll("React.", `${reactAlias}.`)
      .replaceAll("jsx.", `${jsxAlias}.`);
    const patched = applyHydexComposerControlPatch(source);
    assert.notEqual(patched, source);
    assert.equal(applyHydexComposerControlPatch(patched), patched);
    const helperStart = patched.indexOf(`/*${CONTROL_MARKER}*/`);
    const helperSource = patched.slice(helperStart, patched.indexOf("function localModelPicker", helperStart));
    const effects = [];
    const listeners = new Map();
    const hooks = {
      useEffect: effect => effects.push(effect),
      useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
      useRef: initial => ({current: initial}),
    };
    const runtime = {
      jsx: (type, props) => ({type, props}),
      jsxs: (type, props) => ({type, props}),
    };
    const storage = makeMutableStorage();
    const control = Function(reactAlias, jsxAlias, "localStorage", "window",
      `${helperSource};return ${CONTROL_MARKER};`)(hooks, runtime, storage, {
      addEventListener: (name, callback) => listeners.set(name, callback),
      removeEventListener: name => listeners.delete(name),
      dispatchEvent() {},
    });
    const applied = [];
    const tree = control({onApply: value => applied.push(value)});
    assert.equal(tree.type, "span");
    const [trigger, menu] = tree.props.children;
    assert.equal(trigger.props.children[0].props.children, "Hydex auto");
    assert.equal(menu.props.children.length, 4);
    const cleanup = effects[0]();
    assert.equal(listeners.size, 2);
    for (const [index, value] of [[2, "force_full"], [1, "force_on"], [3, "force_off"], [0, null]]) {
      menu.props.children[index].props.onClick({currentTarget: {dataset: {
        value: value ?? "auto",
      }}});
      assert.equal(storage.value(), value);
      assert.equal(applied.at(-1), value);
    }
    cleanup();
    assert.equal(listeners.size, 0);
  });
}

test("older Full controls without isolated imports fail the build contract", () => {
  const patched = applyHydexComposerControlPatch(localComposerFixture());
  assert.equal(matchesHydexComposerContract(patched), true);
  const legacy = patched
    .replace(`const ${CONTROL_MARKER}=(function(codexLinuxHydexReact,codexLinuxHydexJsx){return `, "")
    .replace("})(React,jsx);", "")
    .replaceAll("codexLinuxHydexReact", "React")
    .replaceAll("codexLinuxHydexJsx", "jsx");
  new vm.Script(legacy);
  assert.equal(matchesHydexComposerContract(legacy), false);
  assert.equal(applyHydexComposerControlPatch(legacy), legacy);
});

test("composer control renders an app-styled popover and persists choices", () => {
  const patched = applyHydexComposerControlPatch(localComposerFixture());
  const helperStart = patched.indexOf(`/*${CONTROL_MARKER}*/`);
  const helperEnd = patched.indexOf("function localModelPicker", helperStart);
  const helperSource = patched.slice(helperStart, helperEnd);
  const stateUpdates = [[], []];
  const refs = [];
  let stateSlot = 0;
  const React = {
    useEffect() {},
    useState(initializer) {
      const slot = stateSlot++;
      const value = typeof initializer === "function" ? initializer() : initializer;
      return [value, (nextValue) => stateUpdates[slot].push(nextValue)];
    },
    useRef(initialValue) {
      const ref = { current: initialValue };
      refs.push(ref);
      return ref;
    },
  };
  const jsx = {
    jsx(type, props) {
      return { type, props };
    },
    jsxs(type, props) {
      return { type, props };
    },
  };
  const storage = makeMutableStorage();
  const documentState = { activeElement: null };
  const control = Function(
    "React",
    "jsx",
    "localStorage",
    "window",
    "document",
    "requestAnimationFrame",
    `${helperSource};return ${CONTROL_MARKER};`,
  )(
    React,
    jsx,
    storage,
    { innerHeight: 800, innerWidth: 1000 },
    documentState,
    (callback) => callback(),
  );
  const applied = [];
  const rendered = control({ onApply: (value) => applied.push(value) });

  assert.equal(rendered.type, "span");
  assert.equal(rendered.props.className, "relative inline-flex");
  const [trigger, menu] = rendered.props.children;
  assert.equal(trigger.type, "button");
  assert.equal(trigger.props["aria-haspopup"], "menu");
  assert.equal(trigger.props["aria-expanded"], false);
  assert.equal(trigger.props.children[0].props.children, "Hydex auto");
  assert.equal(menu.type, "div");
  assert.equal(menu.props.popover, "auto");
  assert.equal(menu.props.role, "menu");
  assert.deepEqual(menu.props.style, {
    inset: "auto",
    margin: 0,
    position: "fixed",
  });
  const options = menu.props.children;
  assert.deepEqual(
    options.map(({ type, props }) => [
      type,
      props.role,
      props["aria-checked"],
      props["data-value"],
      props.children[0],
    ]),
    [
      ["button", "menuitemradio", true, "auto", "Hydex auto"],
      ["button", "menuitemradio", false, "force_on", "Hydex on"],
      ["button", "menuitemradio", false, "force_full", "Hydex full"],
      ["button", "menuitemradio", false, "force_off", "Hydex off"],
    ],
  );

  const rowFocus = [];
  const rows = options.map((_, index) => ({
    focus: () => rowFocus.push(index),
  }));
  documentState.activeElement = rows[0];
  let arrowPrevented = false;
  menu.props.onKeyDown({
    currentTarget: { querySelectorAll: () => rows },
    key: "ArrowDown",
    preventDefault: () => {
      arrowPrevented = true;
    },
  });
  assert.equal(arrowPrevented, true);
  assert.deepEqual(rowFocus, [1]);

  const focusLog = [];
  const popover = {
    open: false,
    style: {},
    hidePopover() {
      this.open = false;
    },
    matches(selector) {
      assert.equal(selector, ":popover-open");
      return this.open;
    },
    querySelector(selector) {
      assert.equal(selector, '[aria-checked="true"]');
      return { focus: () => focusLog.push("selected") };
    },
    showPopover() {
      this.open = true;
    },
  };
  refs[0].current = {
    focus: () => focusLog.push("trigger"),
    getBoundingClientRect: () => ({ left: 40, top: 500 }),
  };
  refs[1].current = popover;
  trigger.props.onClick();
  assert.equal(popover.open, true);
  assert.deepEqual(popover.style, { bottom: "308px", left: "40px" });
  menu.props.onToggle({ currentTarget: popover });

  options[1].props.onClick({ currentTarget: { dataset: { value: "force_on" } } });
  options[0].props.onClick({ currentTarget: { dataset: { value: "auto" } } });
  assert.deepEqual(stateUpdates, [["force_on", "auto"], [true]]);
  assert.deepEqual(applied, ["force_on", null]);
  assert.equal(storage.value(), null);
  assert.deepEqual(focusLog, ["selected", "trigger", "trigger"]);
});

test("Chat model picker is outside the Hydex composer contract", () => {
  const source = chatComposerFixture();

  assert.equal(matchesHydexComposerContract(source), false);
  assert.equal(captureWarnings(() => applyHydexComposerControlPatch(source)).value, source);
});

test("ambiguous local model pickers warn and remain byte-identical", () => {
  const source = `${localComposerFixture()}${localComposerFixture().replaceAll("localModelPicker", "otherLocalModelPicker")}`;
  const { value, warnings } = captureWarnings(() => applyHydexComposerControlPatch(source));

  assert.equal(value, source);
  assert.deepEqual(warnings, [
    "WARN: Expected one local Codex model picker, found 2 - skipping Hydex offload composer control patch",
  ]);
});

test("feature descriptors patch every extracted surface in phase order", () => {
  withFeatureConfig(["hydex-offload"], featuresRoot => withTempDir(extractedDir => {
    fs.writeFileSync(path.join(extractedDir,"package.json"), JSON.stringify({productName:"Codex"}));
    writeWebviewAsset(extractedDir,"async/bridge-current.js",requestBridgeFixture());
    writeWebviewAsset(extractedDir,"async/picker-current.js",localComposerFixture());
    writeWebviewAsset(extractedDir,"async/adapter-current.js",fullLocalSubmitFixture());
    writeWebviewAsset(extractedDir,"async/en-current.js",localeProductModeFixture());
    writeWebviewAsset(extractedDir,"async/sidebar-current.js",sidebarSource);
    writeWebviewAsset(extractedDir,"async/settings-current.js",settingsSource);
    const report=createPatchReport(); report.enabledFeatures=["hydex-offload"];
    const patches=hydexDescriptors(featuresRoot);
    applyExtractedAppPatchDescriptors(extractedDir,patches,{},report,"extracted-app:pre-webview");
    applyWebviewAssetPatchDescriptors(extractedDir,patches,{},report);
    applyExtractedAppPatchDescriptors(extractedDir,patches,{},report,"extracted-app:post-webview");
    assert.equal(report.patches.length,10);
    assert.ok(report.patches.every(entry=>entry.status==="applied"));
    assert.deepEqual(enabledFeatureFailuresFromReport(report),[]);
    assert.match(fs.readFileSync(path.join(extractedDir,"webview/assets/async/bridge-current.js"),"utf8"),new RegExp(REQUEST_MARKER));
    assert.match(fs.readFileSync(path.join(extractedDir,"webview/assets/async/picker-current.js"),"utf8"),new RegExp(CONTROL_MARKER));
  }));
});

test("a missing enabled surface rejects the candidate", () => {
  withFeatureConfig(["hydex-offload"], featuresRoot=>withTempDir(extractedDir=>{
    fs.writeFileSync(path.join(extractedDir,"package.json"),JSON.stringify({productName:"Codex"}));
    writeWebviewAsset(extractedDir,"async/bridge-current.js",requestBridgeFixture());
    const report=createPatchReport(); report.enabledFeatures=["hydex-offload"];
    const patches=hydexDescriptors(featuresRoot);
    captureWarnings(()=>{
      applyExtractedAppPatchDescriptors(extractedDir,patches,{},report,"extracted-app:pre-webview");
      applyWebviewAssetPatchDescriptors(extractedDir,patches,{},report);
      applyExtractedAppPatchDescriptors(extractedDir,patches,{},report,"extracted-app:post-webview");
    });
    const failed=enabledFeatureFailuresFromReport(report).map(entry=>entry.name.replace("feature:hydex-offload:","")).sort();
    assert.deepEqual(failed,["hydex-offload-next-turn-updater","hydex-product-mode-label","hydex-product-mode-selected-label","hydex-offload-composer-control","hydex-full-local-credit-admission","hydex-full-local-submit-admission","hydex-product-mode-locale-labels","hydex-sidebar-visibility"].sort());
  }));
});


const {
  applyHydexFullLocalCreditGatePatch,
  matchesHydexFullLocalCreditGateContract,
  applyHydexFullLocalSubmitGatePatch,
  matchesHydexFullLocalSubmitGateContract,
  FULL_LOCAL_SUBMIT_MARKER,
} = require("./patch.js");

function fullLocalSubmitFixture() {
  return 'function localAdapter(e){let {localFollowUpPreparation:prep}=e;let scope=e.scope,host=e.hostId,kind=scope.value.kind===`local`?`thread`:`home`,quotaAtom={},readQuota=flag=>{onQuotaRead();return flag&&e.quotaBlocked},quota=readQuota(host===`local`&&quotaAtom);(0,React.useRef)(null);let queued=helper({localFollowUpPreparation:prep}),prototype=scope.value.cloudThreadPrototype;let pending=e.pending&&"pending",policy=e.policyBlocked&&"policy-blocked",approval=e.approvalPending&&"approval-pending",quotaReason=quota&&"usage-limit";let reasons=[pending,policy,approval,quotaReason].filter(Boolean);let disabledReasons=reasons.join(",");return{submitDisabledReasons:disabledReasons,kind,isNativeWork:!0,queuedFollowUpSubmission:queued}}function afterAdapter(){}';
}

function evaluateFullLocalSubmit(mode, configured = false) {
  const source = applyHydexFullLocalSubmitGatePatch(fullLocalSubmitFixture());
  assert.notEqual(source, fullLocalSubmitFixture());
  const storage = makeMutableStorage(mode);
  const listeners = new Map();
  let reads = 0;
  const context = {
    localStorage: storage,
    codexLinuxHydexFullLocalConfigured: configured,
    onQuotaRead() { reads++; },
    helper:()=>null,
    window: {
      addEventListener(name, fn) { listeners.set(name, fn); },
      removeEventListener(name) { listeners.delete(name); },
    },
    React: {
      useRef() { return {current: null}; },
      useSyncExternalStore(subscribe, read) { subscribe(() => {}); return read(); },
    },
  };
  const adapter = vm.runInNewContext(source + ";localAdapter", context);
  return {submit: params => {
    const result = adapter(params);
    return {...result, submitDisabled: Boolean(result.submitDisabledReasons)};
  }, storage, listeners, reads: () => reads};
}

test("Full clears the actual quota submit gate for fresh and existing local conversations", () => {
  const {submit, reads} = evaluateFullLocalSubmit("force_full");
  for (const kind of ["new", "local"]) {
    const params = {scope: {value: {kind}}, hostId: "local", quotaBlocked: true};
    assert.equal(submit(params).submitDisabled, false);
    for (const blocker of ["pending", "policyBlocked", "approvalPending"]) {
      assert.equal(submit({...params, [blocker]: true}).submitDisabled, true);
    }
  }
  assert.equal(reads(), 8, "the original quota hook still runs on every render");
});

test("non-Full and cloud composers retain their quota submission gates", () => {
  const local = {scope: {value: {kind: "local"}}, hostId: "local", quotaBlocked: true};
  for (const mode of [null, "force_on", "force_off", "auto"]) {
    assert.equal(evaluateFullLocalSubmit(mode).submit(local).submitDisabled, true);
  }
  const {submit} = evaluateFullLocalSubmit("force_full");
  for (const params of [
    {...local, scope: {value: {kind: "cloud"}}},
    {...local, scope: {value: {kind: "chatgpt"}}},
    {...local, scope: {value: {kind: "new", cloudThreadPrototype: true}}},
  ]) assert.equal(submit(params).submitDisabled, true);
  const remote = {...local, hostId: "remote-host", policyBlocked: true};
  assert.equal(submit(remote).submitDisabled, true);
});

test("the submit gate updates when Full changes and follows configured Auto", () => {
  const params = {scope: {value: {kind: "local"}}, hostId: "local", quotaBlocked: true};
  const {submit, storage, listeners} = evaluateFullLocalSubmit("force_on");
  assert.equal(submit(params).submitDisabled, true);
  storage.setItem("hydex.offloadOverride", "force_full");
  listeners.get("hydex-offload-change")();
  assert.equal(submit(params).submitDisabled, false);
  assert.equal(evaluateFullLocalSubmit(null, true).submit(params).submitDisabled, false);
  assert.equal(evaluateFullLocalSubmit("force_off", true).submit(params).submitDisabled, true);
});

test("submit admission is idempotent and refuses missing or ambiguous owners", () => {
  const source = fullLocalSubmitFixture();
  const patched = applyHydexFullLocalSubmitGatePatch(source);
  assert.ok(patched.includes(FULL_LOCAL_SUBMIT_MARKER));
  assert.equal(matchesHydexFullLocalSubmitGateContract(source), true);
  assert.equal(applyHydexFullLocalSubmitGatePatch(patched), patched);
  for (const drifted of [source + source,
    source.replace("submitDisabledReasons:disabledReasons", "differentField:disabledReasons"),
    source.replace('quotaReason=quota&&"usage-limit"', 'quotaReason=anotherFlag&&"usage-limit"'),
    source.replace("[pending,policy,approval,quotaReason]", "[pending,policy,approval]"),
    source.replace('reasons.join(",")', 'otherReasons.join(",")'),
  ]) {
    assert.equal(matchesHydexFullLocalSubmitGateContract(drifted), false);
    assert.equal(captureWarnings(() => applyHydexFullLocalSubmitGatePatch(drifted)).value, drifted);
  }
  new vm.Script(patched);
});
test("native disabled reasons preserve every non-quota blocker in Full", () => {
  const {submit} = evaluateFullLocalSubmit("force_full");
  const params = {scope: {value: {kind: "local"}}, hostId: "local", quotaBlocked: true};
  assert.equal(submit(params).submitDisabledReasons, "");
  assert.equal(submit({...params, pending: true, policyBlocked: true, approvalPending: true}).submitDisabledReasons,
    "pending,policy-blocked,approval-pending");
  assert.equal(evaluateFullLocalSubmit("force_on").submit(params).submitDisabledReasons, "usage-limit");
});

function fullLocalUsageFixture() {
  return "function localUsage(e){let scope=e.scope,host=e.hostId,isLocal=scope.value.kind===`local`,guard=!0,other=!0,image=e.imageLimit??null,banner=!0,dismiss=()=>{},rate=e.rateLimit,warning=10,blocked=host===`local`&&guard||other,usageResult;(0,React.useEffect)(()=>{},[]);return usageResult={imageGenerationLimit:image,isUsageBannerEnabled:banner,onDismissImageGenerationLimit:dismiss,rateLimit:rate,rateLimitWarningThreshold:warning,sendBlocked:blocked},usageResult}";
}

function evaluateFullLocalUsage(mode, configured = false) {
  const source = applyHydexFullLocalCreditGatePatch(fullLocalUsageFixture());
  assert.notEqual(source, fullLocalUsageFixture());
  const listeners = new Map();
  const storage = makeMutableStorage(mode);
  let notifications = 0;
  const context = {
    codexLinuxHydexFullLocalConfigured: configured,
    localStorage: storage,
    window: {
      addEventListener(name, fn) { listeners.set(name, fn); },
      removeEventListener(name) { listeners.delete(name); },
    },
    React: {
      useEffect() {},
      useSyncExternalStore(subscribe, read) { subscribe(() => { notifications++; }); return read(); },
    },
  };
  const usage = vm.runInNewContext(source + ";localUsage", context);
  return { usage, storage, listeners, notifications: () => notifications };
}

test("Full admits local turns at zero credits while retaining real account state", () => {
  const { usage } = evaluateFullLocalUsage("force_full");
  const rateLimit = { rate_limit: { allowed: false }, credits: { has_credits: false, balance: "0" } };
  const result = usage({ scope: { value: { kind: "local" } }, hostId: "local", rateLimit });
  assert.equal(result.sendBlocked, false);
  assert.equal(result.isUsageBannerEnabled, false);
  assert.equal(result.rateLimit, rateLimit);
  assert.equal(result.rateLimitWarningThreshold, null);
  assert.equal(usage({ scope: {value: {kind: "new"}}, hostId: "local", rateLimit }).sendBlocked, false);
  assert.equal(usage({ scope: { value: { kind: "local" } }, hostId: "local", rateLimit, imageLimit: "image quota" }).imageGenerationLimit, "image quota");
  assert.equal(usage({ scope: { value: { kind: "local" } }, hostId: "local", rateLimit, imageLimit: "image quota" }).isUsageBannerEnabled, true);
});

test("Full preserves hosted and remote submission restrictions", () => {
  const { usage } = evaluateFullLocalUsage("force_full");
  for (const [kind, hostId] of [["chatgpt", "local"], ["local", "remote-host"], ["cloud", "local"]]) {
    assert.equal(usage({ scope: { value: { kind } }, hostId }).sendBlocked, true);
  }
  assert.equal(usage({scope: {value: {kind: "new", cloudThreadPrototype: true}}, hostId: "local"}).sendBlocked, true);
  for (const mode of [null, "force_on", "force_off", "auto", "invalid"]) {
    const { usage } = evaluateFullLocalUsage(mode);
    assert.equal(usage({ scope: { value: { kind: "local" } }, hostId: "local" }).sendBlocked, true);
  }
});

test("Full selection reacts immediately to local and cross-window changes", () => {
  const { usage, storage, listeners, notifications } = evaluateFullLocalUsage("force_on");
  const params = { scope: { value: { kind: "local" } }, hostId: "local" };
  assert.equal(usage(params).sendBlocked, true);
  storage.setItem("hydex.offloadOverride", "force_full");
  listeners.get("hydex-offload-change")();
  listeners.get("storage")();
  assert.equal(notifications(), 2);
  assert.equal(usage(params).sendBlocked, false);
});

test("Full credit admission is idempotent and rejects missing or ambiguous owners", () => {
  const source = fullLocalUsageFixture();
  const patched = applyHydexFullLocalCreditGatePatch(source);
  assert.equal(applyHydexFullLocalCreditGatePatch(patched), patched);
  assert.equal(matchesHydexFullLocalCreditGateContract(source), true);
  assert.equal(matchesHydexFullLocalCreditGateContract(source + source), false);
  assert.equal(applyHydexFullLocalCreditGatePatch(source + source), source + source);
  const missing = source.replace("sendBlocked:blocked", "differentField:blocked");
  assert.equal(applyHydexFullLocalCreditGatePatch(missing), missing);
  new vm.Script(patched);
});


test("Auto follows configured Full admission, with explicit On and Off taking precedence", () => {
  const params = {scope:{value:{kind:"local"}},hostId:"local"};
  assert.equal(evaluateFullLocalUsage(null, true).usage(params).sendBlocked, false);
  for (const mode of ["force_on", "force_off"]) {
    assert.equal(evaluateFullLocalUsage(mode, true).usage(params).sendBlocked, true);
  }
});

test("Full initializes thread helpers locally and preserves other config overrides", async () => {
  const Client = evaluateRequestClient(applyHydexRequestBridgePatch(requestBridgeFixture()), makeStorage("force_full"));
  const client = new Client(); client.hostId="local";
  for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
    const result=await client.sendRequest(method,{config:{unrelated:"preserved"}},{});
    assert.deepEqual(JSON.parse(JSON.stringify(result.params.config)),{
      unrelated:"preserved","model_offload.enabled":true,"model_offload.mode":"full"
    });
  }
});

test("Only local config read can enable configured Full in Auto", async () => {
  for (const host of ["local", "remote-host"]) {
    globalThis.codexLinuxHydexFullLocalConfigured = false;
    const Client = evaluateRequestClient(applyHydexRequestBridgePatch(requestBridgeFixture()), makeStorage(null));
    const client=new Client();client.hostId=host;
    client.sendConfigReadRequest=async()=>({config:{model_offload:{enabled:true,mode:"full"}}});
    await client.sendRequest("config/read",{},{});
    client.hostId="local";
    const result=await client.sendRequest("thread/start",{},{});
    assert.equal(result.params.config?.["model_offload.mode"],host==="local"?"full":undefined);
  }
  delete globalThis.codexLinuxHydexFullLocalConfigured;
});


test("stage hook rejects a matching legacy Hydex runtime without Full support", () => {
  withTempDir(root => {
    const target=path.join(root,"app/resources/codex");
    const upstream=path.join(root,"upstream/resources/codex");
    const legacy=path.join(root,"legacy-codex");
    writeFakeCodex(target,"0.163.0-alpha.11.1");
    writeFakeCodex(upstream,"0.163.0-alpha.11.1");
    writeFakeCodex(legacy,"0.163.0-alpha.11.1",{hydex:true,full:false});
    const before=fs.readFileSync(target);
    const result=runStageHook(root,legacy);
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/does not support the Full offload mode/);
    assert.deepEqual(fs.readFileSync(target),before);
  });
});


test("selected Hydex wordmark matching stays within its own product-mode branch", () => {
  const source=productModeSelectedLabelFixture().replace(
    "}else if(mode===`work`)",
    "}else if(mode===`chatgpt`){visible=(0,jsx.jsx)(ChatGptWordmark,{\"aria-hidden\":`true`,className:`h-[1em] w-auto overflow-visible`,\"data-no-autosize\":!0})}else if(mode===`work`)"
  );
  const patched=applyHydexProductModeSelectedLabelPatch(source);
  assert.notEqual(patched,source);
  assert.equal(applyHydexProductModeSelectedLabelPatch(patched),patched);
  assert.equal(matchesHydexProductModeSelectedLabelContract(patched),true);
  assert.match(patched,/ChatGptWordmark/);
});

test("the signed shared wordmark retains its native non-Codex branch on reapply", () => {
  const source = 'function wordmark(mode){let settings={mode:mode,ready:!0},codex={label:labels.codex,Wordmark:CodexWordmark,description:labels.codexDescription},table={work:work,codex:codex};let modes=table,{label:title,Wordmark:glyph}=modes[mode],size="h-[1em]",cls="w-auto overflow-visible";return (0,jsx.jsx)(glyph,{"aria-hidden":"true",className:cls,"data-no-autosize":!0})}';
  const patched = applyPatchTwice(applyHydexProductModeSelectedLabelPatch,source);
  assert.equal(matchesHydexProductModeSelectedLabelContract(patched),true);
  const render = vm.runInNewContext(patched+";wordmark",{
    labels:{},CodexWordmark:"native-codex",work:{Wordmark:"native-work"},
    jsx:{jsx:(type,props)=>({type,props})},
  });
  assert.equal(render("codex").props.children,"Hydex");
  assert.equal(render("work").type,"native-work");
});

test("legacy partial controls are rejected by the Full UI contract", () => {
  const composer=applyHydexComposerControlPatch(localComposerFixture()).replaceAll("force_full","legacy_full");
  assert.equal(matchesHydexComposerContract(composer),false);
  const bridge=applyHydexRequestBridgePatch(requestBridgeFixture()).replaceAll("codexLinuxHydexFullLocalConfigured","legacyConfigured");
  assert.equal(matchesHydexRequestBridgeContract(bridge),false);
});



test("Full preference leaves remote and cloud request payloads unchanged", async () => {
  const Client=evaluateRequestClient(applyHydexRequestBridgePatch(requestBridgeFixture()),makeStorage("force_full"));
  const client=new Client();
  for (const hostId of ["remote-host","cloud:test"]) {
    client.hostId=hostId;
    for (const method of ["turn/start","thread/settings/update","thread/start"]) {
      const params={threadId:"existing",threadSettings:{model:"original"}};
      const result=await client.sendRequest(method,params,{});
      assert.equal(result.params,params);
    }
  }
});


test("composer control is only rendered for local hosts", () => {
  const jsx = { Fragment: "fragment", jsx: (type, props) => ({type, props}), jsxs: (type, props) => ({type, props}) };
  const context = {
    jsx, Menu: "ModelMenu", createMessages: e => e, memo: {c: () => []}, props: {},
    React: {useState: initial => [initial, () => {}]},
    useModelSelection: () => ({
      modelSettings: {model: "model", reasoningEffort: "low"},
      selectComposerModelAndReasoningEffort() {}, setDefaultModelAndReasoningEffort() {}, setModelAndReasoningEffort() {},
    }),
  };
  const render = vm.runInNewContext(applyHydexComposerControlPatch(localComposerFixture()) + ";localModelPicker", context);
  for (const host of [undefined, "local", "remote-host", "cloud:test"]) {
    const [, control, model] = render({permissionsHostId: host}).props.children;
    if (host == null || host === "local") {
      assert.equal(control.type.name, CONTROL_MARKER);
      assert.equal(model.type.name, "HydexOffloadModelControl");
    } else {
      assert.equal(control, null);
      assert.equal(model, null);
    }
  }
});

test("model picker registers its local client before any request", async () => {
  const window = new EventTarget();
  const context = {window, Event, queueMicrotask, defaults:{}};
  const ready = [];
  window.addEventListener("hydex-offload-model-bridge-ready", () => ready.push(context.codexLinuxHydexOffloadModels));
  const patched = applyPatchTwice(applyHydexRequestBridgePatch, requestBridgeFixture({current:true}));
  const Client = vm.runInNewContext(patched + ";AppServerClient", context);
  new Client("remote-host", {});
  new Client(undefined, {});
  new Client("local");
  assert.equal(context.codexLinuxHydexOffloadModels, undefined);

  const local = new Client("local", {});
  const bridge = context.codexLinuxHydexOffloadModels;
  assert.equal(typeof bridge, "function");
  new Client("remote-host", {});
  assert.equal(context.codexLinuxHydexOffloadModels, bridge);
  const contextOnly = {};
  local.enqueueRequest = (method, params, options, scope) => ({ method, params, scope });
  const scoped = await local.sendRequest("config/read", {}, undefined, contextOnly);
  assert.equal(scoped.scope, contextOnly);
  assert.deepEqual(ready, [bridge]);
  assert.equal((await context.codexLinuxHydexOffloadModels()).method, "hydex/offloadModels/read");
  const select = await context.codexLinuxHydexOffloadModels("kimi-k3.1-pro");
  assert.equal(select.method, "hydex/offloadModels/select");
  assert.equal(select.params.id, "kimi-k3.1-pro");
});

test("model picker refuses a dispatcher whose owning constructor drifted", () => {
  const drifted = requestBridgeFixture({current:true}).replace("this.hostId=e,this.transport=t", "this.hostId=t,this.transport=e");
  assert.equal(matchesHydexRequestBridgeContract(drifted), false);
  assert.equal(captureWarnings(() => applyHydexRequestBridgePatch(drifted)).value, drifted);
});

test("model picker shows the saved model and reports a rejected selection", async () => {
  const effects = [];
  const state = [];
  const refs = [];
  let stateIndex = 0;
  let refIndex = 0;
  const react = {
    useEffect(effect) { effects[0] ??= effect; },
    useState(initial) {
      const index = stateIndex++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (next) => { state[index] = next; }];
    },
    useRef(initial) { return refs[refIndex++] ??= { current: initial }; },
  };
  const catalog = {
    selected: "configured",
    models: [
      { id: "configured", label: "Configured provider" },
      { id: "kimi-k3.1-pro", label: "Kimi K3.1 Pro", backend: "SwissAI · CSCS L1" },
    ],
  };
  const calls = [];
  let allowSelection = false;
  const window = Object.assign(new EventTarget(), {innerWidth:900, innerHeight:700});
  const context = {
    React: react,
    jsx: {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
    },
    window,
    requestAnimationFrame: (fn) => fn(),
  };
  const patched = applyHydexComposerControlPatch(localComposerFixture());
  const start = patched.indexOf("const codexLinuxHydexOffloadModelControl=");
  const end = patched.indexOf("function localModelPicker", start);
  const control = vm.runInNewContext(
    patched.slice(start, end) + ";codexLinuxHydexOffloadModelControl",
    context,
  );
  const render = () => {
    stateIndex = refIndex = 0;
    return control().props.children;
  };
  const flushed = () => new Promise(setImmediate);
  render();
  const cleanup = effects[0]();
  let [button, menu] = render();
  button.props.ref.current = { getBoundingClientRect: () => ({left:0, top:50}), focus() {} };
  let open = false;
  menu.props.ref.current = {
    matches: () => open,
    style: {},
    showPopover: () => { open = true; },
    hidePopover: () => { open = false; },
    querySelector: () => null,
  };
  button.props.onClick();
  assert.match(render()[1].props.children[0].props.children, /still connecting/);
  context.codexLinuxHydexOffloadModels = async (id) => {
    calls.push(id);
    if (id === undefined) return catalog;
    if (!allowSelection) throw new Error("Add the SwissAI key first.");
    return { ...catalog, selected: id };
  };
  window.dispatchEvent(new Event("hydex-offload-model-bridge-ready"));
  await flushed();
  [button, menu] = render();
  assert.equal(menu.props.children[0], null);
  assert.equal(button.props.title, "Configured provider");
  const kimiOption = menu.props.children[3];
  assert.equal(kimiOption.props.children[0].props.children[0], "Kimi K3.1 Pro");
  assert.equal(kimiOption.props["aria-checked"], false);

  kimiOption.props.onClick();
  await flushed();
  [button, menu] = render();
  assert.equal(button.props.title, "Configured provider");
  assert.equal(menu.props.children[0].props.children, "Add the SwissAI key first.");

  allowSelection = true;
  menu.props.children[3].props.onClick();
  await flushed();
  [button, menu] = render();
  assert.equal(button.props.title, "Kimi K3.1 Pro");
  assert.equal(menu.props.children[3].props["aria-checked"], true);
  assert.deepEqual(calls, [undefined, "kimi-k3.1-pro", "kimi-k3.1-pro"]);
  cleanup();
  window.dispatchEvent(new Event("hydex-offload-model-bridge-ready"));
  assert.equal(calls.length, 3);
});

test("queued submissions apply the current Hydex routing before they can start", async () => {
  const patched = applyPatchTwice(applyHydexRequestBridgePatch, requestBridgeFixture());
  const Client = evaluateRequestClient(patched, makeStorage("force_full"));
  for (const method of ["thread/queue/add", "thread/queue/update", "thread/queue/start"]) {
    const client = new Client();
    client.hostId = "local";
    const calls = [];
    let release;
    const applied = new Promise(resolve => { release = resolve; });
    client.enqueueRequest = (method, params, options) => {
      calls.push({method, params, options});
      return method === "thread/settings/update" ? applied : {method, params, options};
    };
    const params = {threadId: "prewarmed-thread", input: [{type: "text", text: "queued"}]};
    const options = {timeoutMs: 5000, onOutcomeUnknown() {}};
    const pending = client.sendRequest(method, params, options);
    assert.deepEqual(calls, [{
      method: "thread/settings/update",
      params: {threadId: "prewarmed-thread", modelOffloadOverride: "force_full"},
      options: undefined,
    }]);
    release({});
    const result = await pending;
    assert.equal(calls.length, 2);
    assert.equal(calls[1].params, params);
    assert.equal(result.params, params);
    assert.equal(result.options, options);
  }
});

test("a rejected Full routing update blocks queue dispatch", async () => {
  const Client = evaluateRequestClient(
    applyHydexRequestBridgePatch(requestBridgeFixture()), makeStorage("force_full"),
  );
  for (const method of ["thread/queue/add", "thread/queue/update", "thread/queue/start"]) {
    const client = new Client();
    client.hostId = "local";
    const calls = [];
    client.enqueueRequest = async (method, params) => {
      calls.push({method, params});
      throw new Error("Cannot enable local offload: provider is not configured");
    };
    await assert.rejects(client.sendRequest(method, {threadId: "thread"}), /provider is not configured/);
    assert.deepEqual(calls.map(call => call.method), ["thread/settings/update"]);
  }
});

test("queued routing follows On, Off, Auto, and an explicitly selected Full", async () => {
  for (const [stored, expected] of [
    ["force_full", "force_full"], ["force_on", "force_on"], ["force_off", "force_off"], [null, null],
  ]) {
    const Client = evaluateRequestClient(
      applyHydexRequestBridgePatch(requestBridgeFixture()), makeStorage(stored),
    );
    const client = new Client();
    client.hostId = "local";
    const calls = [];
    client.enqueueRequest = (method, params) => { calls.push({method, params}); return {}; };
    await client.sendRequest("thread/queue/add", {threadId: "thread", clientUserMessageId: "message"});
    assert.equal(calls[0].params.modelOffloadOverride, expected);
    assert.deepEqual(calls[1].params, {threadId: "thread", clientUserMessageId: "message"});
  }
});

test("queue routing leaves remote hosts and unrelated requests untouched", async () => {
  const Client = evaluateRequestClient(
    applyHydexRequestBridgePatch(requestBridgeFixture()), makeStorage("force_full"),
  );
  const client = new Client();
  const calls = [];
  client.enqueueRequest = (method, params) => { calls.push({method, params}); return {method, params}; };
  for (const host of ["remote-host", "cloud:test"]) {
    client.hostId = host;
    for (const method of ["thread/queue/add", "thread/queue/update", "thread/queue/start"]) {
      const params = {threadId: "thread"};
      assert.equal((await client.sendRequest(method, params)).params, params);
    }
  }
  client.hostId = "local";
  await client.sendRequest("thread/queue/list", {threadId: "thread"});
  await client.sendRequest("thread/queue/delete", {threadId: "thread"});
  await client.sendRequest("thread/queue/reorder", {threadId: "thread"});
  assert.equal(calls.length, 9);
  assert.equal(calls.some(call => call.method === "thread/settings/update"), false);
});

test("the selected Full control uses the normalized Hydex full label", () => {
  const patched = applyHydexComposerControlPatch(localComposerFixture());
  const start = patched.indexOf(`/*${CONTROL_MARKER}*/`);
  const helper = patched.slice(start, patched.indexOf("function localModelPicker", start));
  const React = {
    useEffect() {},
    useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
    useRef: initial => ({current: initial}),
  };
  const jsx = {jsx: (type, props) => ({type, props}), jsxs: (type, props) => ({type, props})};
  const control = Function("React", "jsx", "localStorage", `${helper};return ${CONTROL_MARKER};`)(
    React, jsx, makeStorage("force_full"),
  );
  assert.equal(control({}).props.children[0].props.children[0].props.children, "Hydex full");
});

test("a legacy request bridge missing queued routing fails its build contract", () => {
  const patched = applyHydexRequestBridgePatch(requestBridgeFixture());
  assert.equal(matchesHydexRequestBridgeContract(patched), true);
  assert.equal(matchesHydexRequestBridgeContract(patched.replaceAll(
    "codexLinuxHydexOffloadQueue", "legacyQueue",
  )), false);
});


test("the selector follows same-window and cross-window routing changes and cleans up", () => {
  const patched = applyHydexComposerControlPatch(localComposerFixture());
  const start = patched.indexOf(`/*${CONTROL_MARKER}*/`);
  const helper = patched.slice(start, patched.indexOf("function localModelPicker", start));
  const storage = makeMutableStorage("force_full");
  const listeners = new Map();
  const effects = [];
  const updates = [];
  let stateSlot = 0;
  const React = {
    useEffect: effect => effects.push(effect),
    useState(initial) {
      const slot = stateSlot++;
      return [typeof initial === "function" ? initial() : initial,
        value => { if (slot === 0) updates.push(value); }];
    },
    useRef: initial => ({current: initial}),
  };
  const jsx = {jsx: (type, props) => ({type, props}), jsxs: (type, props) => ({type, props})};
  const window = {
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: (name, callback) => { assert.equal(listeners.get(name), callback); listeners.delete(name); },
  };
  const control = Function("React", "jsx", "localStorage", "window", `${helper};return ${CONTROL_MARKER};`)(
    React, jsx, storage, window,
  );
  control({});
  assert.equal(effects.length, 1);
  const cleanup = effects[0]();
  assert.deepEqual(updates, ["force_full"]);
  storage.setItem("hydex.offloadOverride", "force_off");
  listeners.get("storage")();
  storage.removeItem("hydex.offloadOverride");
  listeners.get("hydex-offload-change")();
  assert.deepEqual(updates, ["force_full", "force_off", "auto"]);
  cleanup();
  assert.equal(listeners.size, 0);
});

const {applyHydexNextTurnUpdaterAssets,applyHydexFullLocalSubmitGateAssets}=require('./patch.js');

test("the inline composer hook can reuse the parent React name for its selected model", () => {
  const original = [
    "function composer(e){const p=React;(0,p.useRef)(null);return function(e){",
    'let result,{hostId:m,selectedModel:p}=e,h=void 0===m?"local":m,scope=(0,state.gh)(atoms.PR);',
    'let blocked="local"===h&&p==null;',
    "return result={imageGenerationLimit:p,isUsageBannerEnabled:blocked,onDismissImageGenerationLimit:p,",
    "rateLimit:p,rateLimitWarningThreshold:p,sendBlocked:blocked},result}(e)}",
  ].join("");
  const patched = applyHydexFullLocalCreditGatePatch(original);
  assert.notEqual(patched, original);
  let subscriptions = 0;
  const composer = vm.runInNewContext(patched + ";composer", {
    React: {
      useRef() { return { current: null }; },
      useSyncExternalStore(subscribe, read) { subscriptions++; return read(); },
    },
    state: { gh: () => ({ value: { kind: "local" } }) },
    atoms: { PR: {} },
    localStorage: { getItem: () => null },
  });
  const model = { name: "test-model" };
  assert.equal(composer({ selectedModel: model }).imageGenerationLimit, model);
  assert.equal(subscriptions, 1);
  assert.equal(applyHydexFullLocalCreditGatePatch(patched), patched);
});

test('Full credit admission remains valid inside an inline rspack hook',()=>{
  const original='const useUsage='+fullLocalUsageFixture().replace('function localUsage(e)','function(e)')+';';
  const patched=applyHydexFullLocalCreditGatePatch(original);
  assert.notEqual(patched,original);
  new vm.Script(patched);
  const usage=vm.runInNewContext(patched+';useUsage',{
    localStorage:{getItem:()=> 'force_full'},
    window:{addEventListener(){},removeEventListener(){}},
    React:{useEffect(){},useSyncExternalStore(subscribe,read){return read();}},
  });
  assert.equal(usage({scope:{value:{kind:'local'}},hostId:'local'}).sendBlocked,false);
});

test("split composer credit hook reads React and task location from their owning scopes", () => {
  const original = [
    "const modules={composer(e,t,n){n.d(t,{ComposerContent:()=>render});",
    'const react=n("react"),hooks=n("hooks"),scopes=n("scopes"),jsx=n("jsx");',
    "function badge(e){let {isCloudTask:v,recoveryNotices:w,...c}=e;",
    'return function(e){let result,{hostId:m,selectedModel:p}=e,h=void 0===m?"local":m,g=(0,hooks.gh)(scopes.u);',
    'let {userId:v}=n("account"),blocked="local"===h&&v!=null||m==="remote";',
    "return result={imageGenerationLimit:null,isUsageBannerEnabled:blocked,onDismissImageGenerationLimit:null,",
    "rateLimit:null,rateLimitWarningThreshold:null,sendBlocked:blocked},result}({hostId:c.hostId,selectedModel:null})}",
    'function render(r,hostId){(0,react.useRef)(null);return (0,jsx.jsx)(badge,{isCloudTask:"cloud"===r,recoveryNotices:[],hostId})}}};',
  ].join("");
  const patched = applyHydexFullLocalCreditGatePatch(original);
  assert.notEqual(patched, original);
  assert.equal(applyHydexFullLocalCreditGatePatch(patched), patched);
  const load = (id) => ({
    react: { useRef() {}, useSyncExternalStore(_subscribe, read) { return read(); } },
    hooks: { gh() {} },
    scopes: { u: {} },
    jsx: { jsx(Component, props) { return Component(props); } },
    account: { userId: "signed-in" },
  })[id];
  load.d = (target, entries) => {
    for (const [name, get] of Object.entries(entries)) Object.defineProperty(target, name, { get });
  };
  const exports = {};
  vm.runInNewContext(patched + ";modules.composer({}, exports, load);", {
    exports, load, localStorage: { getItem: () => "force_full" },
  });
  assert.equal(exports.ComposerContent("local", "local").sendBlocked, false);
  assert.equal(exports.ComposerContent("cloud", "local").sendBlocked, true);
  assert.equal(exports.ComposerContent("local", "remote").sendBlocked, true);
});

test('split model updater copies are all patched and remain idempotent',()=>{
  withTempDir(root=>{
    for(const name of ['async/first.js','async/second.js'])writeWebviewAsset(root,name,localComposerFixture());
    assert.equal(applyHydexNextTurnUpdaterAssets(root).matched,2);
    for(const name of ['async/first.js','async/second.js'])assert.ok(fs.readFileSync(path.join(root,'webview/assets',name),'utf8').includes(NEXT_TURN_MARKER));
    assert.equal(applyHydexNextTurnUpdaterAssets(root).changed,false);
  });
});

test('submit-gate asset preflight rejects an ambiguous copy before changing another copy',()=>{
  withTempDir(root=>{
    const original=fullLocalSubmitFixture();
    writeWebviewAsset(root,'async/first.js',original);
    writeWebviewAsset(root,'async/second.js',original+original);
    assert.throws(()=>applyHydexFullLocalSubmitGateAssets(root),/Ambiguous local submit-admission/);
    assert.equal(fs.readFileSync(path.join(root,'webview/assets/async/first.js'),'utf8'),original);
  });
});

test('current routed follow-up owner retains local-only quota admission and fails on forwarding drift',()=>{
  const original=fullLocalSubmitFixture();
  assert.equal(matchesHydexFullLocalSubmitGateContract(original),true);
  const patched=applyHydexFullLocalSubmitGatePatch(original);
  assert.notEqual(patched,original);new vm.Script(patched);
  assert.equal(applyHydexFullLocalSubmitGatePatch(patched),patched);
  assert.equal(matchesHydexFullLocalSubmitGateContract(original.replace('helper({localFollowUpPreparation:prep})','helper({localFollowUpPreparation:other})')),false);
  assert.equal(matchesHydexFullLocalSubmitGateContract(original.replace('queuedFollowUpSubmission:queued','unknown:queued')),false);
  const render=vm.runInNewContext(patched+';localAdapter',{
    localStorage:{getItem:()=> 'force_full'},window:{addEventListener(){},removeEventListener(){}},
    React:{useRef(){},useSyncExternalStore(_subscribe,read){return read();}},helper:()=>null,onQuotaRead(){},
  });
  const props={scope:{value:{kind:'local'}},hostId:'local',quotaBlocked:true};
  assert.equal(render(props).submitDisabledReasons,'');
  assert.equal(render({...props,hostId:'remote',policyBlocked:true}).submitDisabledReasons,'policy-blocked');
  assert.match(render({...props,scope:{value:{kind:'new',cloudThreadPrototype:true}}}).submitDisabledReasons,/usage-limit/);
  assert.match(render({...props,policyBlocked:true}).submitDisabledReasons,/policy-blocked/);
});


test("the current dispatcher keeps a nondefault dispatch context", async () => {
  const base = requestBridgeFixture()
    .replace("sendRequest(e,t,n)", "sendRequest(e,t,n,r)")
    .replace('return e===`config/read`?this.sendConfigReadRequest(t,n):this.enqueueRequest(e,t,n)',
      'return e===`config/read`&&r==null?this.sendConfigReadRequest(t,n):this.enqueueRequest(e,t,n,r)');
  const patched = applyPatchTwice(applyHydexRequestBridgePatch, base);
  assert.match(patched, /this\.hostId===`local`&&e===`config\/read`&&r==null/);
  const instance = vm.runInNewContext(patched + ';new AppServerClient()', {
    localStorage:{getItem:()=>null}, window:{},
  });
  instance.hostId = "local";
  instance.enqueueRequest = (_method, _params, _options, context) => context;
  assert.equal(await instance.sendRequest("config/read", {}, null, "scoped"), "scoped");
  assert.equal((await instance.sendRequest("config/read", {}, null)).method, "config/read");
  assert.equal(matchesHydexRequestBridgeContract(base.replace("&&r==null", "")), false);
});

test("the joined quota list removes only local usage limits in Full", () => {
  const current = 'function composer(e){let scope=e.scope,thread=e.thread,host=(0,State._U)(Thread.qX,thread),usage=(0,State._U)(Limits.o,host);(0,React.useRef)(null);let lane="local"===scope.value.kind&&scope.value.cloudThreadPrototype!==!0,policy=e.policy;let list=[policy,usage].filter(Boolean);let reasons=list.join(",");return{submitDisabledReasons:reasons,isNativeWork:!0,queuedFollowUpSubmission:null,lane}}';
  const patched = applyPatchTwice(applyHydexFullLocalSubmitGatePatch, current);
  assert.equal(matchesHydexFullLocalSubmitGateContract(current.replace("Limits.o,host", "Limits.o,otherHost")), false);
  const render = vm.runInNewContext(patched + ";composer", {
    Thread:{qX:"host"}, Limits:{o:"quota"}, State:{_U:(atom,value)=>atom==="host"?value:"reserve-limit,usage-limit"},
    React:{useRef:()=>({}),useSyncExternalStore:(_subscribe,read)=>read()},
    localStorage:{getItem:()=>"force_full"},
  });
  const run = (thread, kind, cloudThreadPrototype=false) =>
    render({thread,scope:{value:{kind,cloudThreadPrototype}},policy:"policy-blocked"}).submitDisabledReasons;
  assert.equal(run("local", "local"), "policy-blocked,reserve-limit");
  assert.equal(run("local", "new"), "policy-blocked,reserve-limit");
  assert.equal(run("remote", "local"), "policy-blocked,reserve-limit,usage-limit");
  assert.equal(run("local", "cloud"), "policy-blocked,reserve-limit,usage-limit");
  assert.equal(run("local", "new", true), "policy-blocked,reserve-limit,usage-limit");
});

test("the current named picker retains the native return and captures the next-turn setter", () => {
  const current = [
    'function modelSelection(e){let{conversationId:id,cwdOverride:cwd,hostId:host}=e,',
    '{modelSettings:settings,setDefaultModelAndReasoningEffort:defaults,setModelAndReasoningEffort:setModel}=scopeModel.a(id);',
    'let select=()=>{};return{modelSettings:settings,setDefaultModelAndReasoningEffort:defaults,setModelAndReasoningEffort:setModel,selectComposerModelAndReasoningEffort:select}}',
    'function picker({serviceTierDefaults:tier,conversationId:id,hasThreadResumeFailed:failed=!1,hideLabel:hide,fitLabel:fit=!1,leadingAccessory:leading,home:home,surfacePlacement:placement,permissionsCwdOverride:cwd,permissionsHostId:host}){',
    'let [selected]=(0,React.useState)(null),selection=wrapper.o({conversationId:id,cwdOverride:cwd,hostId:host}),',
    '{modelSettings:settings,selectComposerModelAndReasoningEffort:select,setDefaultModelAndReasoningEffort:defaults}=selection;',
    'let label="composer.intelligenceDropdown.tooltip",menu=(0,jsx.jsx)(Menu,{label});',
    'return fit&&!hide?(0,jsx.jsx)(Components.Frame,{className:"native",label:label,leading:leading,children:menu}):menu}',
  ].join("");
  const queued = current
    .replace("function modelSelection(e){let{conversationId:id,cwdOverride:cwd,hostId:host}=e,",
      "function modelSelection({conversationId:id,cwdOverride:cwd,hostId:host,queuedModel:model}){let ")
    .replace("return{modelSettings:", "return{permissions:permissions,modelSettings:")
    .replace(",selectComposerModelAndReasoningEffort:select}}", ",selectComposerModelAndReasoningEffort:function(){}}}")
    .replace("hasThreadResumeFailed:failed=!1,", "hasThreadResumeFailed:failed=!1,queueDuringResume:queued=!1,")
    .replace("wrapper.o({conversationId:id,cwdOverride:cwd,hostId:host})",
      "wrapper.o({conversationId:id,cwdOverride:cwd,hostId:host,queuedModel:preview?.model})");
  for (const source of [current, queued]) {
    const patched = applyPatchTwice(applyHydexComposerControlPatch, source);
    new vm.Script(patched);
    assert.ok(patched.includes(NEXT_TURN_MARKER));
    assert.ok(patched.includes("codexLinuxHydexOffloadModelControl"));
    assert.equal(applyHydexComposerControlPatch(source.replace("):menu}", "):other}")).includes(CONTROL_MARKER), false);
  }
});

test("the signed submit gate without a quota slot preserves provider and policy checks", () => {
  const current = 'function composer(e){let scope=e.scope; (0,React.useRef)(null);let lane="local"===scope.value.kind&&!scope.value.cloudThreadPrototype;let callerDisabled=e.caller,providerUnavailable=e.provider,policyBlocked=e.policy,caller=callerDisabled&&"caller-disabled",provider=providerUnavailable&&"provider-blocked",policy=policyBlocked&&"policy-violation",history=null,busy=null,mode=null;let list=[caller,!1,provider,policy,history,busy,mode].filter(Boolean);let reasons=list.join(",");return{submitDisabledReasons:reasons,isNativeWork:!0,queuedFollowUpSubmission:null,lane}}';
  const patched = applyPatchTwice(applyHydexFullLocalSubmitGatePatch, current);
  const render = vm.runInNewContext(patched + ";composer", {React:{useRef() {}}});
  const result = render({scope:{value:{kind:"local"}},provider:true,policy:true});
  assert.equal(result.submitDisabledReasons, "provider-blocked,policy-violation");
  assert.equal(matchesHydexFullLocalSubmitGateContract(current.replace(",provider,policy,", ",history,policy,")), false);
});
