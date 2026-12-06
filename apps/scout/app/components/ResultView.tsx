'use client';

/** 结果视图（FR-403/404）：图表类型自动推断——含时间维度 → 折线；单维度聚合
 *  （两键：字符串 + 数值）→ 柱状；其余 → 表格；图表/表格切换；空结果 → Empty 空态；
 *  失败 → 红色 Alert（FR-404：标题「瓮城拦截」、展示拦截域，文案将错误码映射为
 *  用户可懂表述，不暴露内部实现细节）。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Empty, Segmented, Table, Tag } from 'antd';
import * as echarts from 'echarts';
import { DOMAIN_LABELS, type DbRow, type TaskFailure, type TaskOutcome, type TaskSuccess } from '@barbican/shared';
import { useTheme } from './ThemeProvider';

type SeriesSpec = {
  kind: 'bar' | 'line';
  xKey: string;
  yKey: string;
  xData: (string | number)[];
  yData: number[];
};
type ChartSpec = SeriesSpec | { kind: 'table' };

const TIME_KEY_RE = /date|time|created|_at$/i;
const DATE_VALUE_RE = /^\d{4}-\d{2}-\d{2}/;

/** FR-403 推断规则（优先级）：时间维度 → 折线；单维度聚合 → 柱状；其余 → 表格。 */
function inferChart(rows: DbRow[]): ChartSpec {
  if (rows.length === 0) return { kind: 'table' };
  const keys = Object.keys(rows[0]);
  const numericKeys = keys.filter((k) => rows.every((r) => typeof r[k] === 'number'));
  if (numericKeys.length === 0) return { kind: 'table' };
  const yKey = numericKeys[0];
  const timeKey = keys.find(
    (k) =>
      k !== yKey &&
      (TIME_KEY_RE.test(k) || (typeof rows[0][k] === 'string' && DATE_VALUE_RE.test(String(rows[0][k])))),
  );
  const xKey = timeKey ?? (keys.length === 2 ? keys.find((k) => k !== yKey) : undefined);
  if (!xKey) return { kind: 'table' };
  return {
    kind: timeKey ? 'line' : 'bar',
    xKey,
    yKey,
    xData: rows.map((r) => (typeof r[xKey] === 'number' ? (r[xKey] as number) : String(r[xKey]))),
    yData: rows.map((r) => Number(r[yKey])),
  };
}

function EChart({ spec }: { spec: SeriesSpec }) {
  const ref = useRef<HTMLDivElement>(null);
  const { mode } = useTheme();
  const dark = mode === 'dark';
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = echarts.init(el);
    // 轴/线颜色随配色方案（echarts 默认深字浅底，暗色下对比度差）；mode 入依赖，换肤时重建图表。
    const axisColor = dark ? '#a6a6a6' : '#6e7079';
    const splitColor = dark ? '#333' : '#eee';
    chart.setOption({
      tooltip: {},
      grid: { left: 48, right: 16, top: 24, bottom: 56 },
      xAxis: { type: 'category', data: spec.xData, axisLabel: { rotate: spec.xData.length > 8 ? 30 : 0, color: axisColor }, axisLine: { lineStyle: { color: splitColor } } },
      yAxis: { type: 'value', axisLabel: { color: axisColor }, splitLine: { lineStyle: { color: splitColor } } },
      series: [{ type: spec.kind, data: spec.yData, smooth: spec.kind === 'line' ? true : undefined }],
    });
    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chart.dispose();
    };
  }, [spec, dark]);
  return <div ref={ref} style={{ height: 320, width: '100%' }} />;
}

function DataTable({ rows }: { rows: DbRow[] }) {
  const data = rows.map((r, i) => ({ ...r, __idx: i }));
  const columns = Object.keys(rows[0]).map((k) => ({
    title: k,
    dataIndex: k,
    key: k,
    render: (value: unknown) => (value == null ? '—' : String(value)),
  }));
  return (
    <Table
      size="small"
      dataSource={data}
      columns={columns}
      rowKey="__idx"
      pagination={{ pageSize: 8, size: 'small' }}
      scroll={{ x: 'max-content' }}
    />
  );
}

// ---- 分析方案视图：把「能算什么 / 用什么算 / 缺什么」渲染成卡片，而不是丢一张表给用户 ----

/** 方案矩阵的行结构（与提示词约定一致：行含「方案」「能算出」即视为方案视图）。 */
type PlanRow = {
  方案: string;
  可落地: string;
  最佳地区: string;
  核心数据: string;
  开放类型: string;
  更新频率: string;
  能算出: string;
  缺口: string;
};

function isPlanRows(rows: DbRow[]): boolean {
  return rows.length > 0 && '方案' in rows[0] && '能算出' in rows[0];
}

/** 「11/12」→ 1；分母为 0（该领域无数据）→ 0。 */
function planRatio(v: unknown): number {
  const m = /^(\d+)\/(\d+)$/.exec(String(v ?? ''));
  if (!m) return 0;
  const denom = Number(m[2]);
  return denom === 0 ? 0 : Number(m[1]) / denom;
}

function planTag(ratio: number, gap: string): { color: string; text: string } {
  if (ratio >= 0.8 && gap === '无') return { color: 'success', text: '可直接落地' };
  if (ratio >= 0.4) return { color: 'processing', text: '部分地区可算' };
  if (ratio > 0) return { color: 'warning', text: '仅个别地区可算' };
  return { color: 'default', text: '暂不可算' };
}

function PlanView({ rows }: { rows: DbRow[] }) {
  const plans = rows as unknown as PlanRow[];
  const ready = plans.filter((p) => planRatio(p.可落地) >= 0.8 && p.缺口 === '无').length;
  const blocked = plans.filter((p) => p.缺口 !== '无').length;
  // 结论行：哪个地区能支撑的方案最多——把 6 行卡片收敛成一句话，避免用户自己数。
  const regionCount: Record<string, number> = {};
  plans.forEach((p) => {
    if (p.最佳地区 && p.最佳地区 !== '无') regionCount[p.最佳地区] = (regionCount[p.最佳地区] ?? 0) + 1;
  });
  const topRegion = Object.entries(regionCount).sort((a, b) => b[1] - a[1])[0];
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b>{plans.length}</b> 个分析方案 · <b>{ready}</b> 个数据已齐备可直接算 · <b>{blocked}</b> 个存在缺口
      </div>
      {topRegion && (
        <div style={{ fontSize: 12, color: 'var(--editor-token-comment)', marginBottom: 12 }}>
          数据最齐备的是 <b>{topRegion[0]}</b>，可支撑 {topRegion[1]}/{plans.length} 个方案。
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 12 }}>
        {plans.map((p, i) => {
          const ratio = planRatio(p.可落地);
          const tag = planTag(ratio, p.缺口);
          const meta = [p.最佳地区, p.开放类型, p.更新频率].filter((v) => v && v !== '无');
          return (
            <div
              key={i}
              style={{
                border: '1px solid var(--border-soft)',
                borderRadius: 8,
                padding: '12px 14px',
                background: 'var(--bg-page)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span
                  style={{
                    flex: '0 0 auto',
                    width: 20,
                    height: 20,
                    borderRadius: '50%',
                    background: 'var(--editor-header-bg)',
                    color: 'var(--editor-fg)',
                    fontSize: 12,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {i + 1}
                </span>
                <span style={{ fontWeight: 600, flex: 1, fontSize: 14 }}>{p.方案}</span>
                <Tag color={tag.color} style={{ margin: 0 }}>
                  {tag.text}
                </Tag>
              </div>
              <div style={{ fontSize: 13 }}>{p.能算出}</div>
              <div style={{ fontSize: 12, color: 'var(--editor-token-comment)' }}>
                核心数据：{p.核心数据 || '—'}
              </div>
              {meta.length > 0 && (
                <div style={{ fontSize: 12, color: 'var(--editor-token-comment)' }}>
                  {meta.join(' · ')} · 覆盖 {String(p.可落地)} 地区
                </div>
              )}
              {p.缺口 !== '无' && (
                <div style={{ fontSize: 12, color: '#d46b08' }}>缺口：{p.缺口}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** FR-404：错误码映射为用户可懂表述，不暴露内部实现细节。 */
const FRIENDLY_MESSAGES: Record<string, string> = {
  EXEC_TIMEOUT: '任务执行超时，已自动终止',
  RESULT_SET_LIMIT: '查询结果集超限，已拦截',
  OUTPUT_SIZE_LIMIT: '出口数据超限，已拦截',
  GATE_SIZE_LIMIT: '投递物超出体积上限，已拦截',
  GATE_SIGNATURE_INVALID: '投递物签名校验失败，已拦截',
  GATE_CONTROL_CHAR: '投递物含非法字符，已拦截',
  GATE_BAD_UTF8: '投递物编码不合法，已拦截',
  UNSAFE_QUERY: '查询包含可能绕过脱敏的表达式，已拦截',
  QUERY_BUDGET_EXCEEDED: '单次分析的取数总量超限，已拦截',
  SANDBOX_ERROR: '代码未通过沙箱安全校验，已拦截',
  PARAM_INVALID: '入参不符合函数契约，调用被拒绝（未执行）',
  OUTPUT_CONTRACT_VIOLATION: '结果与函数契约不一致，已拒绝返回',
  UNKNOWN: '任务处理异常，已拦截',
};

function FailureAlert({ failure }: { failure: TaskFailure }) {
  const domain = failure.domain ?? 'barbican';
  return (
    <Alert
      type="error"
      showIcon
      message="瓮城拦截"
      description={`${FRIENDLY_MESSAGES[failure.code] ?? '发生安全拦截'}（拦截域：${DOMAIN_LABELS[domain]}）`}
    />
  );
}

function SuccessView({ success }: { success: TaskSuccess }) {
  const rows = success.rows;
  const planMode = useMemo(() => isPlanRows(rows), [rows]);
  const [view, setView] = useState<'plan' | 'chart' | 'table'>(planMode ? 'plan' : 'chart');
  // rows 随消息一次性写入 state，引用稳定 → useMemo 保证 spec 稳定，图表不反复重建。
  const spec = useMemo(() => inferChart(rows), [rows]);
  if (rows.length === 0) return <Empty description="查询结果为空" />;
  const canChart = spec.kind !== 'table';
  const options = planMode ? ['方案', '表格'] : ['图表', '表格'];
  const current = view === 'plan' ? '方案' : view === 'chart' ? '图表' : '表格';
  return (
    <div>
      {(planMode || canChart) && (
        <Segmented
          size="small"
          options={options}
          value={current}
          onChange={(v) => setView(v === '方案' ? 'plan' : v === '表格' ? 'table' : 'chart')}
          style={{ marginBottom: 12 }}
        />
      )}
      {planMode && view === 'plan' ? (
        <PlanView rows={rows} />
      ) : canChart && view === 'chart' ? (
        <EChart spec={spec} />
      ) : (
        <DataTable rows={rows} />
      )}
    </div>
  );
}

/** 边界声明（FR-603）：随结果返回，不折叠、不省略。
 *  它回答的是「这些数字不能用来做什么」——漏检范围与不可及范围是责任边界的一部分，
 *  放在结果下方而不是藏进设置页，是因为看结果的人才是要被提醒的人。 */
function CaveatsFooter({ caveats }: { caveats: string[] }) {
  if (caveats.length === 0) return null;
  return (
    <div
      style={{
        marginTop: 12,
        paddingTop: 8,
        borderTop: '1px dashed var(--border-soft, #e8e8e8)',
        fontSize: 12,
        color: 'var(--text-secondary, #8c8c8c)',
      }}
    >
      <div style={{ marginBottom: 4 }}>边界声明</div>
      <ul style={{ margin: 0, paddingLeft: 18 }}>
        {caveats.map((c) => (
          <li key={c} style={{ marginBottom: 2 }}>
            {c}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ResultView({ outcome, caveats }: { outcome: TaskOutcome; caveats?: string[] }) {
  return (
    <>
      {outcome.ok ? <SuccessView success={outcome} /> : <FailureAlert failure={outcome} />}
      <CaveatsFooter caveats={caveats ?? []} />
    </>
  );
}
