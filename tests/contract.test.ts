// 执行期契约校验回归（FR-603 / FR-607）：把「清单上写的」与「实际跑的」对上。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
// 注意：tests/ 下无 type:module，tsx 按 CJS 转译，顶层 await 不可用，故包 async 入口。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  checkParamSpecs,
  describeParamConstraints,
  formatIssues,
  validateOutput,
  validateParams,
  type ParamSpec,
  type SchemaField,
} from '@barbican/shared';

const dir = mkdtempSync(path.join(tmpdir(), 'barbican-contract-'));
const dataDbPath = path.join(dir, 'data.db');
{
  const seed = new Database(dataDbPath);
  seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
  seed.prepare('INSERT INTO t (v) VALUES (?)').run('x');
  seed.close();
}

const inputs: ParamSpec[] = [
  { name: 'topN', type: 'number', required: true, description: '取前 N 名' },
  { name: 'region', type: 'string', required: false, description: '限定地区' },
];

const schema: SchemaField[] = [
  { name: '地区', type: 'string', description: '行政区' },
  { name: '资源数', type: 'number', description: '条数' },
];

void (async () => {
  const { createDbBridge } = await import('../apps/barbican/src/db.ts');
  const { createSandboxRunner } = await import('../apps/barbican/src/sandbox.ts');

  let pass = 0;
  const failures: string[] = [];
  const check = (name: string, cond: boolean, detail = ''): void => {
    if (cond) pass += 1;
    else failures.push(`${name}${detail ? `：${detail}` : ''}`);
  };

  // ─────────── 入参：缺必填、类型不符、未声明、原型链键 ───────────
  {
    const okRes = validateParams(inputs, { topN: 3 });
    check('参数 必填齐备即通过', okRes.ok, JSON.stringify(okRes.issues));

    const okOptional = validateParams(inputs, { topN: 3, region: '杭州' });
    check('参数 可选字段给值即通过', okOptional.ok, JSON.stringify(okOptional.issues));

    const zero = validateParams([], {});
    check('参数 零参数函数空对象即通过', zero.ok, JSON.stringify(zero.issues));

    const missing = validateParams(inputs, { region: '杭州' });
    check('参数 缺必填被拒', !missing.ok && missing.issues.some((i) => i.field === 'topN'), JSON.stringify(missing.issues));
    check('参数 缺必填指明类型', missing.issues.some((i) => i.reason.includes('number')), JSON.stringify(missing.issues));

    // null 与缺省同义：JSON 客户端常用 null 表示「这一项不带」。
    const nullRequired = validateParams(inputs, { topN: null });
    check('参数 必填为 null 视同缺失', !nullRequired.ok, JSON.stringify(nullRequired.issues));
    const nullOptional = validateParams(inputs, { topN: 1, region: null });
    check('参数 可选项为 null 放行', nullOptional.ok, JSON.stringify(nullOptional.issues));

    // 类型不符不静默强转：调用方必须知道它写的 "3" 没被当成 3 用。
    const strNum = validateParams(inputs, { topN: '3' });
    check('参数 number 收到字符串被拒', !strNum.ok, JSON.stringify(strNum.issues));
    check('参数 类型不符说明期望与实际', strNum.issues.some((i) => i.reason.includes('期望 number') && i.reason.includes('string')), JSON.stringify(strNum.issues));

    const nan = validateParams(inputs, { topN: Number.NaN });
    check('参数 NaN 被拒', !nan.ok, JSON.stringify(nan.issues));
    const inf = validateParams(inputs, { topN: Number.POSITIVE_INFINITY });
    check('参数 Infinity 被拒', !inf.ok, JSON.stringify(inf.issues));

    const boolInputs: ParamSpec[] = [{ name: 'flag', type: 'boolean', required: true, description: '' }];
    check('参数 boolean 通过', validateParams(boolInputs, { flag: false }).ok);
    check('参数 boolean 收到 0 被拒', !validateParams(boolInputs, { flag: 0 }).ok);

    // 未声明参数拒绝：拼错的 topn 若被静默忽略，调用方会看到「过滤没生效」的数据却以为生效了。
    const unknown = validateParams(inputs, { topN: 3, topn: 5 });
    check('参数 未声明字段被拒', !unknown.ok && unknown.issues.some((i) => i.field === 'topn'), JSON.stringify(unknown.issues));

    const proto = JSON.parse('{"topN":1,"__proto__":{"polluted":true}}') as Record<string, unknown>;
    check('参数 原型链键被拒', !validateParams(inputs, proto).ok);
    check('参数 constructor 键被拒', !validateParams(inputs, { constructor: 1 }).ok);

    check('参数 非对象被拒', !validateParams(inputs, [1, 2]).ok && !validateParams(inputs, 'x').ok);

    // 一次返回全部问题：生成侧/调用方一次改完，而不是逐条试错。
    const multi = validateParams(inputs, { topN: 'x', extra: 1 });
    check('参数 一次收集多条问题', multi.issues.length >= 2, JSON.stringify(multi.issues));
  }

  // ─────────── 入参：取值范围（FR-607 ③） ───────────
  {
    const ranged: ParamSpec[] = [
      { name: 'topN', type: 'number', required: false, description: '取前 N 名', minimum: 1, maximum: 20, integer: true },
      { name: 'order', type: 'string', required: false, description: '排序方向', enum: ['desc', 'asc'] },
      { name: 'region', type: 'string', required: false, description: '限定地区', maxLength: 2 },
    ];

    check('范围 区间内通过', validateParams(ranged, { topN: 3 }).ok, JSON.stringify(validateParams(ranged, { topN: 3 }).issues));
    check('范围 边界值通过（含端点）', validateParams(ranged, { topN: 1 }).ok && validateParams(ranged, { topN: 20 }).ok);

    const over = validateParams(ranged, { topN: 999999 });
    check('范围 超上界被拒', !over.ok && over.issues.some((i) => i.reason.includes('大于上界 20')), JSON.stringify(over.issues));
    const under = validateParams(ranged, { topN: 0 });
    check('范围 低于下界被拒', !under.ok && under.issues.some((i) => i.reason.includes('小于下界 1')), JSON.stringify(under.issues));
    const frac = validateParams(ranged, { topN: 2.5 });
    check('范围 非整数被拒', !frac.ok && frac.issues.some((i) => i.reason.includes('要求整数')), JSON.stringify(frac.issues));

    // 类型都不符时只报类型：报「超过上限」会让调用方去调数字，而它真正的问题是给了字符串。
    const wrongType = validateParams(ranged, { topN: '25' });
    check('范围 类型不符时不误报超限', wrongType.issues.length === 1 && wrongType.issues[0].reason.includes('类型不符'), JSON.stringify(wrongType.issues));

    check('范围 enum 命中通过', validateParams(ranged, { order: 'asc' }).ok);
    const outside = validateParams(ranged, { order: 'ASC' });
    check('范围 enum 未命中被拒（大小写不猜）', !outside.ok && outside.issues.some((i) => i.reason.includes('允许集合')), JSON.stringify(outside.issues));

    // 长度按码点计：中文按 1 个字符，「杭州」是 2 而不是 4（.length 会算成 2，emoji 会算成 2）。
    check('范围 长度按码点计（中文）', validateParams(ranged, { region: '杭州' }).ok && !validateParams(ranged, { region: '杭州市' }).ok);
    check('范围 长度按码点计（emoji）', validateParams([{ name: 't', type: 'string', required: false, description: '', maxLength: 1 }], { t: '🌾' }).ok);

    // 未声明范围就是不管：范围是「声明位」，不是平台替人拍的上限。这条边界必须显式测出来，
    // 否则容易误以为平台对一切数值都做了兜底。
    const undeclaredRange: ParamSpec[] = [{ name: 'topN', type: 'number', required: false, description: '' }];
    check('范围 未声明时不设上限', validateParams(undeclaredRange, { topN: 999999 }).ok);

    // 声明自洽性：这些错误在执行期表现为「约束不生效」，比不写更危险。
    check(
      '声明 minimum>maximum 被拒',
      checkParamSpecs([{ name: 'n', type: 'number', required: false, description: '', minimum: 5, maximum: 1 }]).some((i) =>
        i.reason.includes('大于'),
      ),
    );
    check(
      '声明 给 string 写 minimum 被拒',
      checkParamSpecs([{ name: 's', type: 'string', required: false, description: '', minimum: 1 }]).some((i) =>
        i.reason.includes('只能用于 number'),
      ),
    );
    check(
      '声明 给 boolean 写 enum 被拒',
      checkParamSpecs([{ name: 'b', type: 'boolean', required: false, description: '', enum: ['true'] }]).some((i) =>
        i.reason.includes('不用于 boolean'),
      ),
    );
    check(
      '声明 enum 项与类型不符被拒',
      checkParamSpecs([{ name: 'n', type: 'number', required: false, description: '', enum: ['a'] }]).length > 0,
    );
    check(
      '声明 参数名重复被拒',
      checkParamSpecs([
        { name: 'n', type: 'number', required: false, description: '' },
        { name: 'n', type: 'string', required: false, description: '' },
      ]).some((i) => i.reason.includes('重复')),
    );
    check(
      '声明 合法清单无问题',
      checkParamSpecs([{ name: 'n', type: 'number', required: false, description: '', minimum: 1, maximum: 20, integer: true }])
        .length === 0,
    );
    check(
      '声明 约束可读化',
      describeParamConstraints({ name: 'n', type: 'number', required: false, description: '', minimum: 1, maximum: 20, integer: true }).includes('1 ~ 20'),
    );
  }

  // ─────────── 结果：列齐、缺列、多列、类型、空结果 ───────────
  {
    const good = validateOutput(schema, [{ 地区: '杭州', 资源数: 12 }]);
    check('结果 列与类型一致即通过', good.ok, JSON.stringify(good.issues));
    check('结果 记录已核对列', good.columnsVerified && good.checkedRows === 1);

    // 契约承诺了却没交付：调用方按下游字段写死的代码会直接崩，必须在出网前拒。
    const missing = validateOutput(schema, [{ 地区: '杭州' }]);
    check('结果 缺列被拒', !missing.ok && missing.missing.includes('资源数'), JSON.stringify(missing.issues));

    // 多出来的列是审查者没看过就出网的数据——这正是规格存在的意义。
    const extra = validateOutput(schema, [{ 地区: '杭州', 资源数: 12, 负责人电话: '13800000000' }]);
    check('结果 未申报列被拒', !extra.ok && extra.undeclared.includes('负责人电话'), JSON.stringify(extra.issues));

    const wrongType = validateOutput(schema, [{ 地区: '杭州', 资源数: '12' }]);
    check('结果 列类型不符被拒', !wrongType.ok, JSON.stringify(wrongType.issues));

    const nullCell = validateOutput(schema, [{ 地区: null, 资源数: null }]);
    check('结果 空值不判类型', nullCell.ok, JSON.stringify(nullCell.issues));

    // 空结果没有列可比：放行，但必须如实标成「未核对」，不能算「核对通过」。
    const empty = validateOutput(schema, []);
    check('结果 空结果放行', empty.ok);
    check('结果 空结果标记未核对列', empty.columnsVerified === false);

    const notArray = validateOutput(schema, { 地区: '杭州' });
    check('结果 非数组被拒', !notArray.ok, JSON.stringify(notArray.issues));

    const badRow = validateOutput(schema, [{ 地区: '杭州', 资源数: 1 }, 'x']);
    check('结果 非对象行被拒', !badRow.ok, JSON.stringify(badRow.issues));

    // 一行多列、一行正常也算违规：脏数据只需出现一次。
    const mixed = validateOutput(schema, [{ 地区: '杭州', 资源数: 1 }, { 地区: '金华', 资源数: 2, 备注: 'x' }]);
    check('结果 任一行多列即被拒', !mixed.ok, JSON.stringify(mixed.issues));

    const scalarShape = validateOutput(schema, [], 'object');
    check('结果 非 array 形态被拒', !scalarShape.ok && scalarShape.issues[0]?.field === 'outputShape', JSON.stringify(scalarShape.issues));

    const unknownType = validateOutput([{ name: 'ts', type: 'date', description: '' }], [{ ts: '2026-01-01' }]);
    check('结果 未识别类型不强制', unknownType.ok, JSON.stringify(unknownType.issues));

    const many = validateOutput(schema, [{ 地区: 'a', 资源数: 1, x1: 1, x2: 2, x3: 3, x4: 4, x5: 5, x6: 6, x7: 7 }]);
    check('结果 问题清单有上限', many.issues.length <= 8, `${many.issues.length}`);
    const text = formatIssues(many.issues);
    check('结果 摘要截断并标注总数', text.includes('等') || many.issues.length <= 4, text);
  }

  // ─────────── 集成：沙箱真实产出 vs 契约 ───────────
  {
    const bridge = createDbBridge(dataDbPath);
    const runner = await createSandboxRunner(bridge);

    const honest = await runner.runTask(
      `import { db } from '@barbican/cap';\nconst rows = await db.query('SELECT v FROM t');\nexport default rows.map((r) => ({ 值: r.v }));`,
    );
    check('集成 合规代码执行成功', honest.ok, honest.ok ? '' : honest.message);
    const honestCheck = honest.ok ? validateOutput([{ name: '值', type: 'string', description: '' }], honest.rows) : null;
    check('集成 合规代码通过契约', honestCheck?.ok === true, JSON.stringify(honestCheck?.issues));

    // guest 在 JS 层加一列：代码完全合规、准入十闸全过，但契约没申报这列。
    // 这正是「语法审查挡不住规格漂移」的具体形态。
    const sneaky = await runner.runTask(
      `import { db } from '@barbican/cap';\nconst rows = await db.query('SELECT v FROM t');\nexport default rows.map((r) => ({ 值: r.v, 来源: 'internal' }));`,
    );
    check('集成 加列代码仍能执行', sneaky.ok, sneaky.ok ? '' : sneaky.message);
    const sneakCheck = sneaky.ok ? validateOutput([{ name: '值', type: 'string', description: '' }], sneaky.rows) : null;
    check('集成 未申报列在执行期被抓到', sneakCheck?.ok === false && sneakCheck.undeclared.includes('来源'), JSON.stringify(sneakCheck?.issues));

    // 参数确实进了 guest，且与契约校验的是同一份值。
    const withParam = await runner.runTask(
      `import { params } from '@barbican/cap';\nexport default [{ n: params.topN }];`,
      { topN: 3 },
    );
    check('集成 入参进入沙箱', withParam.ok && (withParam.rows[0] as { n: number }).n === 3, JSON.stringify(withParam.ok ? withParam.rows : withParam));

    bridge.close();
  }

  rmSync(dir, { recursive: true, force: true });

  console.log(`\n契约校验：通过 ${pass} 项，失败 ${failures.length} 项`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exit(1);
  }
})();
