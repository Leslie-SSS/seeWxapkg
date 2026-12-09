#!/usr/bin/env node
// Builds a synthetic classic WeChat 3.x-style wxapkg fixture: the main package
// ships page-frame.html (classic layout: z-table, nv_require/nnm, d_/e_/f_
// registries with nv_require(...) wxs references) plus app-wxss.js. This is
// the regression guard for the wuWxml/wuWxapkg changes: the classic path must
// keep producing WXML.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { encodeWxapkgFixture } from "./lib/wxapkg_fixture_encoder.mjs";

const PAGE_FRAME_HTML = [
    "(function(z){var a=11;function Z(ops){z.push(ops)}",
    "Z([3,'index']);",
    "Z([3,'hello-classic']);",
    "})(z);__WXML_GLOBAL__.ops_set.$gwx=z;",
    // Classic: wxs module compiled to np_%d, referenced via nv_require().
    "function np_0(){var nv_module={nv_exports:{}};nv_module.nv_exports=({nv_msg:'hello'});return nv_module.nv_exports;}",
    "var nv_require=function(){var nnm={'p_utils/msg.wxs':np_0};var path='pages/index/index';return function(p){return nnm[p]}}()",
    "var d_={};",
    'd_["pages/index/index.wxml"]={};',
    "var f_={};",
    'f_["utils/msg.wxs"]=nv_require("p_utils/msg.wxs");',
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
    ['app.json', '{"pages":["pages/index/index"],"window":{"navigationBarTitleText":"classic 3x"}}\n'],
    ["app.wxss", "page{background:#fff}\n"],
    ["app-config.json", '{"pages":["pages/index/index"],"window":{"navigationBarTitleText":"classic 3x"}}\n'],
    ["app-service.js", "App({onLaunch(){}});\nPage({data:{message:'classic'}});\n"],
    ["page-frame.html", PAGE_FRAME_HTML],
    ["app-wxss.js", "(function(z){var a=11;function Z(ops){z.push(ops)}Z([3,'style']);})(z);__WXML_GLOBAL__.ops_set.$gwx=z;var _C=[];\n"],
    ["pages/index/index.js", "Page({data:{message:'classic'}});\n"],
];

const archive = encodeWxapkgFixture(FILES);
const out = resolve(process.argv[2] || "/tmp/3x-fixture.wxapkg");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, archive, { mode: 0o600 });
console.log(`generated ${out} (${archive.length} bytes)`);
