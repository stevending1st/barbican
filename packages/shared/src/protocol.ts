/** 摆渡协议：任务/结果文件契约与错误码（对应 PRD FR-105 / FR-201 / FR-203 / FR-306 / FR-401）。 */

/** 任务标识，UUID v4（FR-105）。 */
export type TaskId = string;

/** 三域（FR-401 状态面板展示当前所处域）。 */
export const DOMAINS = ['scout', 'gate', 'barbican'] as const;
export type DomainName = (typeof DOMAINS)[number];

export const DOMAIN_LABELS: Record<DomainName, string> = {
  scout: '斥候',
  gate: '城门',
  barbican: '瓮城',
};

/** 文件命名约定（FR-105 / FR-203 / FR-306）。 */
export const taskFileName = (taskId: TaskId): string => `${taskId}.task.ts`;
export const sigFileName = (taskId: TaskId): string => `${taskId}.sig`;
/** 城门拦截凭证：校验失败时由域 2 写入 inbound，域 3 翻译成对外 error outcome（FR-404）。 */
export const rejectFileName = (taskId: TaskId): string => `${taskId}.reject`;
export const resultFileName = (taskId: TaskId): string => `${taskId}.json`;
export const errorFileName = (taskId: TaskId): string => `${taskId}.error`;

/** 默认摆渡目录（相对仓库根，FR-201）。 */
export const DIRS = {
  outbound: 'tmp/outbound',
  inbound: 'tmp/inbound',
  results: 'tmp/results',
} as const;

/** 任务失败错误码：EXEC_TIMEOUT 为 FR-303 硬性要求；GATE_* 对应城门三重校验失败（FR-203/404）。 */
export const ERROR_CODES = {
  EXEC_TIMEOUT: 'EXEC_TIMEOUT',
  RESULT_SET_LIMIT: 'RESULT_SET_LIMIT',
  OUTPUT_SIZE_LIMIT: 'OUTPUT_SIZE_LIMIT',
  GATE_SIZE_LIMIT: 'GATE_SIZE_LIMIT',
  GATE_SIGNATURE_INVALID: 'GATE_SIGNATURE_INVALID',
  GATE_CONTROL_CHAR: 'GATE_CONTROL_CHAR',
  GATE_BAD_UTF8: 'GATE_BAD_UTF8',
  /** A2：SQL 中对敏感列使用变形函数/字符串拼接，脱敏正则将失效 */
  UNSAFE_QUERY: 'UNSAFE_QUERY',
  /** A3：单任务累计取数超出预算（次数/行数/体积任一超限） */
  QUERY_BUDGET_EXCEEDED: 'QUERY_BUDGET_EXCEEDED',
  SANDBOX_ERROR: 'SANDBOX_ERROR',
  UNKNOWN: 'UNKNOWN',
} as const;
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** 城门拦截凭证载荷：域 2 写入 {taskId}.reject，域 3 读取后翻译为 domain:'gate' 的 TaskFailure。 */
export interface GateReject {
  taskId: TaskId;
  code: ErrorCode;
  reason: string;
}

/** 成功结果（FR-306：写入 tmp/results/{taskId}.json），rows 已脱敏（FR-305）。 */
export interface TaskSuccess {
  taskId: TaskId;
  ok: true;
  rows: Record<string, unknown>[];
}

/** 失败结果（FR-306：写入 tmp/results/{taskId}.error），message 已脱敏（FR-305）。 */
export interface TaskFailure {
  taskId: TaskId;
  ok: false;
  code: ErrorCode;
  message: string;
  /** 失败发生的域（FR-404 状态面板展示用） */
  domain?: DomainName;
}

export type TaskOutcome = TaskSuccess | TaskFailure;

/** 跨域环境变量名（密钥 FR-105 / FR-203：以环境变量指定的文件路径注入；数据库 FR-302）。 */
export const ENV_KEYS = {
  scoutPrivateKeyPath: 'SCOUT_PRIVATE_KEY_PATH',
  gatePublicKeyPath: 'GATE_PUBLIC_KEY_PATH',
  /** 域 3 SQLite 数据库文件路径（只读连接目标；未设置时默认仓库根 demo.db）。 */
  barbicanDbPath: 'BARBICAN_DB_PATH',
  /** 域 3 假名化 HMAC 盐文件路径（FR-307；仅内网可读，未设置时进程内随机）。 */
  pseudonymSaltPath: 'PSEUDONYM_SALT_PATH',
  /** 函数注册表库路径（流水线段 4 制品资产；未设置时默认 data/registry.db）。 */
  registryDbPath: 'REGISTRY_DB_PATH',
  /** 域 1 LLM 接入（FR-103）：provider 选择（mock 默认 / openai 兼容端点），均经环境变量注入。 */
  llmProvider: 'LLM_PROVIDER',
  llmApiKey: 'LLM_API_KEY',
  llmModel: 'LLM_MODEL',
  /** 可选：OpenAI 兼容端点 base URL（未设置默认 OpenAI 官方）。 */
  llmBaseUrl: 'LLM_BASE_URL',
} as const;