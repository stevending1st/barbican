// 规格编辑收口回归（FR-603 编辑扩展）。
//
// 这个文件守的是三件事：
//   1. 人改过的规格仍是不可信输入——模型会写错，人一样会写错，同一套收口两边都用；
//   2. 强制边界声明人删不掉，且「补回了哪几条」必须如实回报（静默补回等于骗人改成功了）；
//   3. 版本链成立：新版规格知道自己从哪一版改来，旧版不会被静默替换。
//
// 注意这里**不测「拒绝人改 outputSchema」**——契约本来就该由人定。轨道闸防的是
// 「代码交付与人声明不一致」，防不了「人自己把契约改宽」，后者靠 spec_source 留痕。
import { applySpecEdit, mandatoryUsageCaveats } from '@barbican/shared';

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

/** 合法基线：每个用例只改自己关心的那一处，避免「顺手改坏别的」污染判断。 */
function base(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    inputs: [],
    steps: [{ order: 1, action: '按地区聚合资源数', target: 'gov_resources' }],
    rules: [],
    outputSchema: [{ name: '地区', type: 'string', description: '资源所在地区' }],
    caveats: ['目录口径不代表业务事实。'],
    ...over,
  };
}

const ctx = (over: Partial<Parameters<typeof applySpecEdit>[1]> = {}) => ({
  id: 'spec-new',
  intentId: 'intent-1',
  usage: 'demonstration' as const,
  subjectKind: 'region' as const,
  revisedFrom: 'spec-old',
  ...over,
});

// ─────────── 强制边界声明：由用途推出，不交给人填 ───────────
{
  check(
    '演示用途 必须有「不得用于实际业务决策」',
    mandatoryUsageCaveats({ usage: 'demonstration', subject: { kind: 'region' } }).some((c) => c.includes('不得用于实际业务决策')),
  );
  check(
    '内部决策+个人 必须有「不得对外出证」',
    mandatoryUsageCaveats({ usage: 'internal-decision', subject: { kind: 'person' } }).some((c) => c.includes('不得作为对外证明')),
  );
  // 不能反过来滥加：对象是地区时，那句个人权益处分的话就不成立，写了反而让人以为系统在瞎提示。
  check(
    '内部决策+地区 不加个人相关声明',
    mandatoryUsageCaveats({ usage: 'internal-decision', subject: { kind: 'region' } }).length === 0,
  );
  check(
    '对外出证 必须指向法定出证主体',
    mandatoryUsageCaveats({ usage: 'external-attestation', subject: { kind: 'region' } }).some((c) => c.includes('法定出证主体')),
  );
}

// ─────────── 人删掉强制声明 → 补回，并如实告知 ───────────
{
  const r = applySpecEdit(base(), ctx());
  check('合法规格 通过收口', r.ok === true, r.ok ? '' : r.reason);
  if (r.ok) {
    check('强制声明已补入', r.spec.caveats.some((c) => c.includes('不得用于实际业务决策')));
    check('补回条数如实回报', r.restored.length === 1, String(r.restored.length));
    check('强制声明排在最前（人一眼看到）', r.spec.caveats[0].includes('不得用于实际业务决策'), r.spec.caveats[0]);
    check('人写的声明仍在', r.spec.caveats.some((c) => c === '目录口径不代表业务事实。'));
  }

  // 人主动保留：不能再报一次「补回」，否则每次提交都多一条无意义的提示。
  const kept = applySpecEdit(
    base({ caveats: ['本结论为架构演示产物，不得用于实际业务决策。'] }),
    ctx(),
  );
  check('人保留强制声明 → restored 为空', kept.ok === true && kept.restored?.length === 0, String(kept.ok ? kept.restored?.length : kept.reason));
  check(
    '人保留强制声明 → 不重复出现',
    kept.ok === true && kept.spec.caveats.filter((c) => c.includes('不得用于实际业务决策')).length === 1,
  );
}

// ─────────── 编辑过的规格仍是不可信输入 ───────────
{
  const noSteps = applySpecEdit(base({ steps: [] }), ctx());
  check('空 steps 被拒', noSteps.ok === false && noSteps.reason.includes('steps'), noSteps.ok ? '' : noSteps.reason);

  const noCaveats = applySpecEdit(base({ caveats: [] }), ctx({ usage: 'internal-decision', subjectKind: 'region' }));
  check('边界声明为空被拒（不能靠强制声明顶替内容）', noCaveats.ok === false, noCaveats.ok ? '' : noCaveats.reason);

  const badRange = applySpecEdit(
    base({ inputs: [{ name: 'topN', type: 'number', required: true, description: '取前几名', minimum: 20, maximum: 5 }] }),
    ctx(),
  );
  check('minimum > maximum 被拒', badRange.ok === false && badRange.reason.includes('自相矛盾'), badRange.ok ? '' : badRange.reason);

  const typeMismatch = applySpecEdit(
    base({ inputs: [{ name: 'kw', type: 'string', required: true, description: '关键词', minimum: 1 }] }),
    ctx(),
  );
  check('给 string 写 minimum 被拒', typeMismatch.ok === false, typeMismatch.ok ? '' : typeMismatch.reason);

  const noSchema = applySpecEdit(base({ outputSchema: [] }), ctx());
  check('空 outputSchema 被拒（调用方必须知道拿到什么）', noSchema.ok === false, noSchema.ok ? '' : noSchema.reason);
}

// ─────────── 条数上限：先算再拒，不静默截断 ───────────
{
  // 演示用途要占 1 条，人最多写 9 条；写 10 条时必须拒绝并说清数字，
  // 而不是让 cleanStringList 悄悄砍掉最后一条、再补上系统那条——那样人被改了自己的规格却不知情。
  const ten = Array.from({ length: 10 }, (_, i) => `边界声明 ${i + 1}`);
  const over = applySpecEdit(base({ caveats: ten }), ctx());
  check('超出条数上限被拒', over.ok === false, over.ok ? '' : over.reason);
  check('拒绝文案带出具体条数', over.ok === false && over.reason.includes('10') && over.reason.includes('1'), over.ok ? '' : over.reason);

  const nine = applySpecEdit(base({ caveats: ten.slice(0, 9) }), ctx());
  check('9 条 + 系统 1 条 = 10 条 通过', nine.ok === true, nine.ok ? '' : nine.reason);
  check('正好凑满 10 条', nine.ok === true && nine.spec.caveats.length === 10, String(nine.ok ? nine.spec.caveats.length : ''));
}

// ─────────── 版本链与标识：由服务端定，不采信提交上来的 id ───────────
{
  const r = applySpecEdit(base({ id: 'spec-forged', intentId: 'intent-forged' }), ctx());
  check('新版 id 由服务端决定（忽略提交值）', r.ok === true && r.spec.id === 'spec-new', r.ok ? r.spec.id : r.reason);
  check('intentId 由服务端决定（忽略提交值）', r.ok === true && r.spec.intentId === 'intent-1', r.ok ? r.spec.intentId : r.reason);
  check('记录上一版 id', r.ok === true && r.spec.revisedFrom === 'spec-old', r.ok ? String(r.spec.revisedFrom) : r.reason);

  const noPrev = applySpecEdit(base(), ctx({ revisedFrom: undefined }));
  check('无上一版时不伪造 revisedFrom', noPrev.ok === true && noPrev.spec.revisedFrom === undefined, String(noPrev.ok ? noPrev.spec.revisedFrom : ''));
}

console.log(`\n通过 ${pass} 项，失败 ${fail.length} 项`);
if (fail.length) {
  for (const f of fail) console.log(`  - ${f}`);
  process.exit(1);
}
