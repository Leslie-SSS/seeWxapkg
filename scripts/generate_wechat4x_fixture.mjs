#!/usr/bin/env node
// Builds a synthetic WeChat-4.x-style wxapkg fixture: the main package ships
// page-frame.js (wxs modules as bare np_%d function declarations referenced by
// the nnm require-map) instead of page-frame.html/app-wxss.js. This exercises
// the wuWxml np_%d registry fix and the wuWxapkg page-frame.js main-source fix.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { encodeWxapkgFixture } from "./lib/wxapkg_fixture_encoder.mjs";

const PAGE_FRAME_JS = [
    // z-table (classic opcode builder shape)
    "(function(z){var a=11;function Z(ops){z.push(ops)}",
    "Z([3,'index']);",
    "Z([3,'hello']);",
    "})(z);__WXML_GLOBAL__.ops_set.$gwx=z;",
    // wxs module as a bare function declaration (4.x shape)
    "function np_0(){var nv_module={nv_exports:{}};nv_module.nv_exports=({nv_msg:'hello'});return nv_module.nv_exports;}",
    // nnm require-map referencing np_0 by bare identifier (pre-fix: Unknown identifier)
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
    '_(a,b);',
    '_(b,c);',
    "return a;",
    "}};",
    "if(path&&e_[path]){e_[path].call(null)}",
].join("\n");

const FILES = [
    ["app.js", "App({onLaunch(){}});\n"],
    ['app.json', '{"pages":["pages/index/index"],"window":{"navigationBarTitleText":"4x synthetic"}}\n'],
    ["app.wxss", "page{background:#fff}\n"],
    ["app-config.json", '{"pages":["pages/index/index"],"window":{"navigationBarTitleText":"4x synthetic"}}\n'],
    ["app-service.js", "App({onLaunch(){}});\nPage({data:{message:'4x'}});\n"],
    ["page-frame.js", PAGE_FRAME_JS],
    ["pages/index/index.js", "Page({data:{message:'4x'}});\n"],
];

const archive = encodeWxapkgFixture(FILES);
const out = resolve(process.argv[2] || "/tmp/4x-fixture.wxapkg");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, archive, { mode: 0o600 });
console.log(`generated ${out} (${archive.length} bytes)`);
