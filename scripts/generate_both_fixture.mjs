#!/usr/bin/env node
// Regression fixture: a WeChat 4.x-era main package shipping BOTH app-wxss.js
// (stylesheet-only) and page-frame.js (renderer registry). Guards the branch
// priority fix: page-frame.js must be the renderer source and must not be
// deleted when app-wxss.js is present.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { encodeWxapkgFixture } from "./lib/wxapkg_fixture_encoder.mjs";
const PAGE_FRAME_JS = [
    "(function(z){var a=11;function Z(ops){z.push(ops)}",
    "Z([3,'index']);",
    "Z([3,'hello-both']);",
    "})(z);__WXML_GLOBAL__.ops_set.$gwx=z;",
    "function np_0(){var nv_module={nv_exports:{}};nv_module.nv_exports=({nv_msg:'hello'});return nv_module.nv_exports;}",
    "var nv_require=function(){var nnm={'p_utils/msg.wxs':np_0};var path='pages/index/index';return function(p){return nnm[p]}}()",
    "var d_={};",
    'd_["pages/index/index.wxml"]={};',
    "var f_={};",
    'f_["utils/msg.wxs"]=np_0;',
    "var e_={};",
    'e_["pages/index/index.wxml"]={f:function(e,t,n){',
    "var a=_v();",
    'var b=_n("view","");',
    "var c=_o(1);",
    "_(a,b);",
    "_(b,c);",
    "return a;",
    "}};",
    "if(path&&e_[path]){e_[path].call(null)}",
].join("\n");
const FILES = [
    ["app.js", "App({onLaunch(){}});\n"],
    ['app.json', '{"pages":["pages/index/index"],"window":{"navigationBarTitleText":"both"}}\n'],
    ["app.wxss", "page{background:#fff}\n"],
    ["app-config.json", '{"pages":["pages/index/index"]}\n'],
    ["app-service.js", "App({onLaunch(){}});\nPage({data:{}});\n"],
    ["page-frame.js", PAGE_FRAME_JS],
    ["app-wxss.js", "(function(z){var a=11;function Z(ops){z.push(ops)}Z([3,'style']);})(z);__WXML_GLOBAL__.ops_set.$gwx=z;var _C=[];\n"],
    ["pages/index/index.js", "Page({data:{}});\n"],
];
const archive = encodeWxapkgFixture(FILES);
const out = resolve(process.argv[2] || "/tmp/both-fixture.wxapkg");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, archive, { mode: 0o600 });
console.log(`generated ${out} (${archive.length} bytes)`);
