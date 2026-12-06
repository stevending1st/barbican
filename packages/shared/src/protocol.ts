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

/** 投递物后缀。两种投递物共用同一条摆渡通道与同一套验签规则，区别只在域 3 的解析方式：
 *  .task.ts 是「一次性分析代码」，.call.json 是「对已注册函数的带参调用」。
 *  不把调用塞进 .task.ts：调用方不该看得到、也不该能改写函数实现，两者是不同主体的产物。 */
export const TASK_SUFFIX = '.task.ts';
export const CALL_SUFFIX = '.call.json';
/** 带参数调用：签名覆盖整份信封，因此 service/params 都在验签范围内，无法在摆渡途中被改参。 */
export const callFileName = (taskId: TaskId): string => `${taskId}${CALL_SUFFIX}`;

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
  /** 调用方请求的函数名在注册表中不存在 */
  FUNCTION_NOT_FOUND: 'FUNCTION_NOT_FOUND',
  /** 函数已注册但尚未上线（status != active）：注册与对外提供服务是两个事件 */
  FUNCTION_NOT_LIVE: 'FUNCTION_NOT_LIVE',
  /** 调用信封不可解析或字段不合法 */
  CALL_PAYLOAD_INVALID: 'CALL_PAYLOAD_INVALID',
  /** 入参不符合制品契约（缺必填/类型不符/未声明参数）：在执行之前拦下，不消耗一次沙箱执行 */
  PARAM_INVALID: 'PARAM_INVALID',
  /** 结果不符合制品契约（列多余/列缺失/类型不符）：规格与代码分叉，结果不可归责 */
  OUTPUT_CONTRACT_VIOLATION: 'OUTPUT_CONTRACT_VIOLATION',
  SANDBOX_ERROR: 'SANDBOX_ERROR',
  UNKNOWN: 'UNKNOWN',
} as const;
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** 带参调用信封（.call.json 的全部内容，整份被签名）。
 *  调用方只说「要哪个函数的哪个版本、带什么参数」，拿不到也改不了函数实现——
 *  实现由注册表按 codeHash 提供，这是「卖函数不卖数据」在协议上的落点。 */
export interface CallEnvelope {
  kind: 'call';
  /** 函数名（注册表 functions.name） */
  service: string;
  /** 版本；省略时取该函数最新已上线的版本 */
  version?: string;
  /** 入参，JSON 可序列化；形态由 manifest.paramsSchema 约定 */
  params?: Record<string, unknown>;
}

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
  /** 函数调用路径：本次执行的制品哈希。调用方据此核对「跑的是不是注册过的那份代码」——
   *  没有它，codeHash 只存在于审计库里，对外部调用方而言等于不存在。 */
  codeHash?: string;
  /** 边界声明（FR-603）：已注册制品由注册表提供，一次性分析由算法规格提供。
   *  必须随结果返回，不能只在文档里写一次。 */
  caveats?: string[];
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