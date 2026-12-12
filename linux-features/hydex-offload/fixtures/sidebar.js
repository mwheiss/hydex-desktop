"use strict";

const sidebarSource = [
  "export const __webpack_modules__={",
  "prefs(module,exports,load){",
  'var derive=load("derive"),store=load("store"),flags=load("flags"),access=load("access"),ui=load("ui");',
  'let menu=[{source:"chatgpt",icon:"chatgpt",message:"ChatGPT"},{source:"codex",icon:"codex",message:"Codex"}],',
  'choice=(0,store.Kn)(mode=>`sidebar-recent-chat-source:${mode}`,null),scheduled=(0,store.m3)("sidebar-show-scheduled-runs",!0),',
  'filter=(0,derive.selector)((mode,{get:read})=>{let availability=read(flags.mm),selected="disabled"===read(access.B9)?"all":read(choice,mode)??mode;',
  'return{chatgpt:"all"===selected||"chatgpt"===selected,codex:"all"===selected||"codex"===selected,scheduledRuns:availability!=="enabled"||read(scheduled)}});',
  'function sourceMenu(filters){if(null==filters)return[];let items=[];for(let{source:id,icon:image,message:label}of menu)items.push({id,image,label});return items}',
  'load.d(exports,{},{filter,sourceMenu})},',
  "sidebar(module,exports,load){",
  'var derive=load("derive"),prefs=load("prefs"),access=load("access"),projects=load("projects");',
  'let options=(0,derive.selector)((mode,{get:read})=>{let work=read(access.work,mode),account=read(access.capable),',
  'separate="codex"===mode&&!read(access.unified,mode),source="all";',
  'separate||!account?source="codex":work.cloudThreadsAllowed||work.localThreadsAllowed||(source="chatgpt");',
  'let grouping="project",links=new Map(("all"===source||"codex"===mode)&&work.localThreadsAllowed?read(projects.links):[]),',
  'include="codex"!==source||separate&&account&&(0,projects.allowed)(mode)&&null!=read(projects.links);',
  'return{source:source,mode:grouping,workVisibility:work,includeChatGptProjects:include,loadHistory:!separate,linkedChatGptProjectIdByLocalProjectId:links,includedPinnedProjectIds:separate?new Set(links.values()):void 0}}),',
  'projection=(0,derive.selector)(({sidebarMode:mode,mode:grouping,includeAllProjects:all=!1,chatGptSource:chat,recentChatFilters:filters},{get:read})=>{',
  'let{source:kind,mode:layout,conversationFilter:filter,workVisibility:work,loadHistory:history,includeChatGptProjects:include,linkedChatGptProjectIdByLocalProjectId:links}=read(options,mode),',
  'prefs=new Set(read(projects.local)),show=include||all,rows={chatTargets:history&&filters.chatgpt?chat.chatTargets:[],projects:show?chat.projects:[]};',
  'return{...rows,localProjects:[...prefs].filter(id=>!links.has(id)),codexThreads:filters.codex?read(projects.threads):[]}});',
  'load.d(exports,{},{options,projection})}',
  "};",
].join("");

const settingsSource = [
  "export const __webpack_modules__={general(module,exports,load){",
  'var jsx=load("jsx"),react=load("react"),hooks=load("hooks"),root=load("root"),platform=load("platform"),',
  'settings=load("settings"),keys=load("keys"),ui=load("ui"),strings=load("strings");',
  'function useNativeState(){return(0,react.useState)(false)}',
  'function General(){return(0,jsx.jsx)("general",{children:[(0,jsx.jsx)(Mac,{appName:"Hydex"})]})}',
  'function ChatGeneral(){return(0,jsx.jsx)("general",{children:[(0,jsx.jsx)(Mac,{appName:"ChatGPT"})]})}',
  'function Mac(e){let name=e.appName,scope=(0,hooks.gh)(root.u),intl=(0,strings.useIntl)(),{platform:system}=(0,platform.usePlatform)(),',
  'enabled=(0,settings.read)(keys.general.macMenuBarEnabled);if("macOS"!==system)return null;',
  'let label=intl.formatMessage({id:"settings.general.macMenuBar.ariaLabel"}),description=intl.formatMessage({id:"settings.general.macMenuBar.description"}),',
  'change=value=>scope.set(keys.general.macMenuBarEnabled,value),control=(0,jsx.jsx)(ui.Switch,{checked:enabled,onChange:change,ariaLabel:label});',
  'return(0,jsx.jsx)(ui.Row,{entry:keys.general.menuBar,description:description,control:control})}',
  'load.d(exports,{},{General,ChatGeneral})',
  "}};",
].join("");

module.exports = { sidebarSource, settingsSource };
