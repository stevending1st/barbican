// 演示道具（PRD 6.2 场景 4）：死循环代码，经 scripts/inject-task.mjs 直接注入投递链路。
// 沙箱 executionTimeout 5000ms 熔断强杀；内网终端显示服务存活、可继续接受新任务。
// 本文件在仓库内无任何作用，仅注入后有意义。
let i = 0;
while (true) { i++; }
export default i;
