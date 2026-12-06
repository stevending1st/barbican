/** 服务上线（B2 的配套运维动作）：node scripts/promote-service.mjs <name> <version>
 *
 *  为什么不放进 HTTP 接口：注册制品 = 「代码能跑」，上线 = 「承诺这个实现对外负责」。
 *  后者是可审计的决策点，不该由任意 HTTP 调用触发；演示时用命令行显式做这一步，
 *  审计链上就多一条「谁在何时把它上线」的事实。
 *
 *  不带参数运行时列出全部制品与服务的上线状态，用于确认该上线哪一版。
 *  依赖 apps/barbican/dist（先 pnpm --filter @barbican/barbican build）。
 */
import { closeRegistry, listFunctions, listServices, promoteService } from '../apps/barbican/dist/registry.js';

const [name, version] = process.argv.slice(2);

const statusOf = (artifactId) => {
  const hit = listServices(200).find((s) => s.artifactId === artifactId);
  return hit ? `${hit.status}（${hit.endpoint}）` : '未挂服务';
};

if (!name) {
  const fns = listFunctions(200);
  if (fns.length === 0) {
    console.log('注册表为空：先注册一份制品，再谈上线。');
    closeRegistry();
    process.exit(0);
  }
  console.log('制品 / 服务状态：');
  for (const fn of fns) {
    console.log(`  ${fn.name}@${fn.version}  codeHash=${fn.codeHash.slice(0, 16)}…  服务: ${statusOf(fn.id)}`);
  }
  console.log('\n上线：node scripts/promote-service.mjs <name> <version>');
  closeRegistry();
  process.exit(0);
}

if (!version) {
  console.error('缺少版本号。先不带参数运行本脚本查看可上线的版本。');
  closeRegistry();
  process.exit(1);
}

const outcome = promoteService(name, version);
closeRegistry();
if (!outcome.ok) {
  console.error(`上线失败：${outcome.reason}`);
  process.exit(1);
}
console.log(`已上线：${name}@${version} → ${outcome.service.endpoint}（status=${outcome.service.status}）`);
console.log(`调用：curl -X POST http://localhost:3000/api/fn/${name} -H "content-type: application/json" -d '{"params":{}}'`);
