// 投递信封回归（FR-603 执行期契约校验的前提）。
//
// 守的是一个曾经真实存在的洞：`.task.ts` 只投代码，域 3 拿不到 outputSchema，
// 于是「执行期契约校验」对一次性分析恒等于跳过——人把输出列名改掉照样跑绿，
// 闸门变成文档里的一句话。现在清单与代码装在同一份被签名的投递物里。
//
// 这里只测解析（纯函数）。链路侧（域 3 真的按清单核对）由端到端验收覆盖：
// 改列名 → OUTPUT_CONTRACT_VIOLATION。
import { parseTaskEnvelope } from '@barbican/shared';

let pass = 0;
const fail: string[] = [];
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail.push(name);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const CODE = 'export default function () { return [{ city: "杭州", cnt: 3 }]; }';
const SCHEMA = [
  { name: 'city', type: 'string', description: '城市名' },
  { name: 'cnt', type: 'number', description: '用户数' },
];

// ─────────── 后向兼容：纯代码必须仍然能跑 ───────────
{
  const plain = parseTaskEnvelope(CODE);
  check('纯代码不被当成信封', plain.ok === false);

  check('空字符串不是信封', parseTaskEnvelope('').ok === false);
  check('非法 JSON 不是信封', parseTaskEnvelope('{ 这不是 json').ok === false);
  check('JSON 数组不是信封', parseTaskEnvelope('[1,2,3]').ok === false);
  check('null 不是信封', parseTaskEnvelope('null').ok === false);
  // 调用信封走另一条路径：kind 不同，绝不能被任务路径误吞。
  check(
    '调用信封不被误判为任务信封',
    parseTaskEnvelope(JSON.stringify({ kind: 'call', service: 'x', params: {} })).ok === false,
  );
  check(
    '缺少 kind 的对象不是信封',
    parseTaskEnvelope(JSON.stringify({ code: CODE, outputSchema: SCHEMA })).ok === false,
  );
}

// ─────────── 合法信封 ───────────
{
  const raw = JSON.stringify({ kind: 'task', code: CODE, specId: 'spec-1', outputSchema: SCHEMA });
  const r = parseTaskEnvelope(raw);
  check('合法信封被识别', r.ok === true, r.ok ? '' : '未识别');
  if (r.ok) {
    check('代码原样取回', r.envelope.code === CODE);
    check('specId 取回', r.envelope.specId === 'spec-1', String(r.envelope.specId));
    check('列清单取回', r.envelope.outputSchema?.length === 2, String(r.envelope.outputSchema?.length));
    check('列名与类型保留', r.envelope.outputSchema?.[0].name === 'city' && r.envelope.outputSchema?.[1].type === 'number');
  }
}

// ─────────── 脏数据：能救的救，救不了的丢，绝不拼一份假的 ───────────
{
  const raw = JSON.stringify({
    kind: 'task',
    code: CODE,
    outputSchema: [{ name: 'city', type: 'string', description: 'ok' }, { type: 'number' }, 'nonsense', null],
  });
  const r = parseTaskEnvelope(raw);
  check('缺 name 的列被丢弃', r.ok === true && r.envelope.outputSchema?.length === 1, String(r.ok ? r.envelope.outputSchema?.length : ''));
  check('保留合法的那个列', r.ok === true && r.envelope.outputSchema?.[0].name === 'city');

  // 空清单视同未提供：带一份空清单只会让人以为「核对过了」。
  const empty = parseTaskEnvelope(JSON.stringify({ kind: 'task', code: CODE, outputSchema: [] }));
  check('空列清单不落成空数组（视同未提供）', empty.ok === true && empty.envelope.outputSchema === undefined, String(empty.ok ? empty.envelope.outputSchema : ''));

  const badShape = parseTaskEnvelope(JSON.stringify({ kind: 'task', code: CODE, outputSchema: SCHEMA, outputShape: 'matrix' }));
  check('非法导出形态被忽略', badShape.ok === true && badShape.envelope.outputShape === undefined, String(badShape.ok ? badShape.envelope.outputShape : ''));

  const noCode = parseTaskEnvelope(JSON.stringify({ kind: 'task', code: '   ', outputSchema: SCHEMA }));
  check('空代码的信封不是信封', noCode.ok === false);

  // 缺 description 时补空串而不是留 undefined：下游 formatIssues 直接拼字符串，缺字段会出 undefined 字样。
  const noDesc = parseTaskEnvelope(JSON.stringify({ kind: 'task', code: CODE, outputSchema: [{ name: 'city', type: 'string' }] }));
  check('缺 description 补空串', noDesc.ok === true && noDesc.envelope.outputSchema?.[0].description === '');
}

console.log(`\n通过 ${pass} 项，失败 ${fail.length} 项`);
if (fail.length) {
  for (const f of fail) console.log(`  - ${f}`);
  process.exit(1);
}
