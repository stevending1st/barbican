'use client';

/** 结果视图（FR-403/404）：图表类型自动推断——含时间维度 → 折线；单维度聚合
 *  （两键：字符串 + 数值）→ 柱状；其余 → 表格；图表/表格切换；空结果 → Empty 空态；
 *  失败 → 红色 Alert（FR-404：标题「瓮城拦截」、展示拦截域，文案将错误码映射为
 *  用户可懂表述，不暴露内部实现细节）。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Empty, Segmented, Table, Typography } from 'antd';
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
  const xKey = timeKey ?? keys.find((k) => k !== yKey && rows.every((r) => typeof r[k] === 'string'));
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
  REGISTER_PAYLOAD_INVALID: '注册请求格式不合法，已拒绝登记',
  REGISTER_REJECTED: '函数未通过注册准入，未登记',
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

function RegisteredView({ receipt }: { receipt: NonNullable<TaskSuccess['registered']> }) {
  const { Text } = Typography;
  return (
    <Alert
      type="success"
      showIcon
      message={`已注册为函数 ${receipt.name}@${receipt.version}`}
      description={
        <div style={{ fontSize: 12, lineHeight: 1.8 }}>
          <div>
            这是一个可反复调用的函数，不再是单次分析。调用方式：
            <Text code style={{ fontSize: 12 }}>
              POST /api/fn/{receipt.name}
            </Text>
            （服务状态：{receipt.serviceStatus === 'active' ? '已上线' : receipt.serviceStatus}）
          </div>
          <div style={{ color: 'var(--text-secondary, #8c8c8c)' }}>
            制品哈希 {receipt.codeHash.slice(0, 24)}… · 每次调用都会核对「跑的是哪份代码」，并随结果返回边界声明。
          </div>
        </div>
      }
    />
  );
}

function SuccessView({ success }: { success: TaskSuccess }) {
  // 注册回执优先：注册不是一次执行，rows 恒为空——落进「查询结果为空」会让回执看起来像失败。
  if (success.registered) return <RegisteredView receipt={success.registered} />;
  return <RowsView rows={success.rows} />;
}

function RowsView({ rows }: { rows: DbRow[] }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  // rows 随消息一次性写入 state，引用稳定 → useMemo 保证 spec 稳定，图表不反复重建。
  const spec = useMemo(() => inferChart(rows), [rows]);
  if (rows.length === 0) return <Empty description="查询结果为空" />;
  const canChart = spec.kind !== 'table';
  return (
    <div>
      {canChart && (
        <Segmented
          size="small"
          options={['图表', '表格']}
          value={view === 'chart' ? '图表' : '表格'}
          onChange={(v) => setView(v === '表格' ? 'table' : 'chart')}
          style={{ marginBottom: 12 }}
        />
      )}
      {canChart && view === 'chart' ? (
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
