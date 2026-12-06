/** 摆渡协议：任务/结果文件契约与错误码（对应 PRD FR-105 / FR-201 / FR-203 / FR-306 / FR-401）。 */

import type { ExportSignature, ParamSpec, SchemaField } from './pipeline.js';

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

/** 投递物后缀。三种投递物共用同一条摆渡通道与同一套验签规则，区别只在域 3 的解析方式：
 *  .task.ts 是「一次性分析代码」，.call.json 是「对已注册函数的带参调用」，
 *  .register.json 是「把一份制品登记进注册表」。
 *
 *  注册为什么也必须走路文件而不是 HTTP：注册表在域 3，斥候在域 1，两者之间只有单向摆渡。
 *  让斥候直写注册表就破坏了「数据不出域」的边界，让域 3 开端口则破坏「域 3 不监听」的叙事。
 *  注册是控制面命令，但它能走的路只有这一条——因此它成为通道上的第三种制品。 */
export const TASK_SUFFIX = '.task.ts';
export const CALL_SUFFIX = '.call.json';
export const REGISTER_SUFFIX = '.register.json';
/** 带参数调用：签名覆盖整份信封，因此 service/params 都在验签范围内，无法在摆渡途中被改参。 */
export const callFileName = (taskId: TaskId): string => `${taskId}${CALL_SUFFIX}`;
/** 注册投递：整份信封（含代码与清单）都在签名范围内，途中换掉其中一半即验签失败。 */
export const registerFileName = (taskId: TaskId): string => `${taskId}${REGISTER_SUFFIX}`;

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
  /** 注册信封不可解析或字段不合法：注册是写操作，合格的输入才允许落库 */
  REGISTER_PAYLOAD_INVALID: 'REGISTER_PAYLOAD_INVALID',
  /** 准入未通过或注册表拒绝（重名同版本、写入失败）：制品未落库，不得上线 */
  REGISTER_REJECTED: 'REGISTER_REJECTED',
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

/** 一次性分析的投递信封（.task.ts 的内容，整份被签名）。
 *
 *  为什么 .task.ts 里可能不是纯代码：执行期契约校验（FR-603）要把结果列与 outputSchema
 *  逐列比对，可代码文本不携带「自己承诺了哪些列」。只投代码，域 3 就只能跳过校验，
 *  「契约校验」于是退化成文档里的一句话——实测里人把输出列名改掉后照样跑绿，正是这个洞。
 *
 *  把列清单与代码放进**同一份被签名的投递物**，两者才真正是同一件事：换清单必须同时
 *  换代码（一次签名动作），途中谁也改不了其中一半。这是「人审的规格 = 机器跑的代码」
 *  在协议层的落点。
 *
 *  后向兼容：域 3 解析失败即按纯代码处理（老格式、手工投递、调试脚本都走这条路）。
 *  文件名后缀沿用 .task.ts 不改——它是城门的触发器，与内容承载形式无关。 */
export interface TaskEnvelope {
  kind: 'task';
  /** guest 侧执行的可执行代码（须符合沙箱约定）。 */
  code: string;
  /** 本轮算法规格的标识，随结果回指「这一版列清单是哪份规格定的」。 */
  specId?: string;
  /** 输出列清单。缺省时域 3 跳过契约校验——跳过就说跳过，不当成通过。 */
  outputSchema?: SchemaField[];
  /** 导出形态；缺省按 array 处理（与既有约定一致）。 */
  outputShape?: ExportSignature['outputShape'];
}

/** 解析投递内容：是信封就返回结构化内容，否则视为纯代码。
 *  解析失败不抛错——那是老格式的正常路径，为了统一而拒掉一条本来能跑的投递才是退步。 */
export function parseTaskEnvelope(raw: string): { ok: true; envelope: TaskEnvelope } | { ok: false } {
  const text = raw.trim();
  if (!text.startsWith('{')) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
  const src = parsed as Record<string, unknown>;
  // kind 必须显式等于 'task'：调用信封（kind='call'）走的是另一条路径，不能混。
  if (src.kind !== 'task') return { ok: false };
  if (typeof src.code !== 'string' || src.code.trim() === '') return { ok: false };

  const outputSchema: SchemaField[] = [];
  if (Array.isArray(src.outputSchema)) {
    for (const item of src.outputSchema) {
      if (!item || typeof item !== 'object') continue;
      const f = item as Record<string, unknown>;
      if (typeof f.name !== 'string' || f.name.trim() === '') continue;
      outputSchema.push({
        name: f.name,
        type: typeof f.type === 'string' ? f.type : 'unknown',
        description: typeof f.description === 'string' ? f.description : '',
      });
    }
  }
  const shape = src.outputShape;
  return {
    ok: true,
    envelope: {
      kind: 'task',
      code: src.code,
      ...(typeof src.specId === 'string' && src.specId !== '' ? { specId: src.specId } : {}),
      // 空清单视同未提供：一份空清单无法核对任何列，带上它只会让人以为「核对过了」。
      ...(outputSchema.length > 0 ? { outputSchema } : {}),
      ...(shape === 'array' || shape === 'object' || shape === 'scalar' ? { outputShape: shape } : {}),
    },
  };
}

/** 注册制品（.register.json 的全部内容，整份被签名）。
 *
 *  它承载的是「把这份代码登记成可复用函数」的请求，不是一次执行。
 *  两个字段刻意**不在**信封里：
 *  - `version`：客户端不知道注册表里同名函数已有几个版本，让调用方指定版本等于让他决定
 *    「这次是不是覆盖上次」——版本是注册表的职责，由域 3 按同名额分配。
 *  - `limits`：资源上限是平台的预算，允许下发就等于允许每个制品给自己放宽预算。
 *    域 3 收到后一律用 PIPELINE_LIMITS 覆盖，信封里写了也不作数。 */
export interface RegisterEnvelope {
  kind: 'register';
  /** 生成它的算法规格。注册制品必须能回溯到人审过的那份规格——否则「人审的和机器跑的不是同一件事」。 */
  specId: string;
  code: string;
  manifest: {
    /** 函数名，须与 /api/fn/{name} 的路由段同规则，否则注册成功却调不到。 */
    name: string;
    summary: string;
    inputs: ParamSpec[];
    outputSchema: SchemaField[];
    outputShape?: ExportSignature['outputShape'];
    caveats: string[];
  };
}

/** 注册信封解析：跨域拿回来的东西一律按不可信处理，逐字段校验，不做「大概能用」。
 *
 *  与 parseTaskEnvelope 的差别在于失败语义：那边解析失败可以退回「按纯代码执行」，
 *  这边退回不了——注册是一次写操作，写进注册表的脏制品会长期影响对外服务。
 *  所以这里返回具体原因，domain 3 据此拒绝并回执。 */
export function parseRegisterEnvelope(raw: string): { ok: true; envelope: RegisterEnvelope } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: '注册信封不是合法 JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: '注册信封须为对象' };
  const src = parsed as Record<string, unknown>;
  if (src.kind !== 'register') return { ok: false, reason: '注册信封缺少 kind=register' };
  if (typeof src.specId !== 'string' || src.specId.trim() === '') return { ok: false, reason: 'specId 不能为空' };
  if (typeof src.code !== 'string' || src.code.trim() === '') return { ok: false, reason: 'code 不能为空' };

  const rawManifest = src.manifest;
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    return { ok: false, reason: 'manifest 须为对象' };
  }
  const m = rawManifest as Record<string, unknown>;
  if (typeof m.name !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(m.name)) {
    return { ok: false, reason: 'manifest.name 须为 2-64 位小写字母、数字或连字符' };
  }
  if (typeof m.summary !== 'string' || m.summary.trim() === '') return { ok: false, reason: 'manifest.summary 不能为空' };
  if (!Array.isArray(m.inputs)) return { ok: false, reason: 'manifest.inputs 须为数组' };
  if (!Array.isArray(m.outputSchema) || m.outputSchema.length === 0) {
    // 空列清单无法核对任何列，注册它只会得到一个「契约校验永远跳过」的函数。
    return { ok: false, reason: 'manifest.outputSchema 不能为空' };
  }
  if (!Array.isArray(m.caveats)) return { ok: false, reason: 'manifest.caveats 须为数组' };

  const inputs = m.inputs.filter((x): x is ParamSpec => !!x && typeof x === 'object' && typeof (x as ParamSpec).name === 'string');
  const outputSchema = m.outputSchema.filter(
    (x): x is SchemaField => !!x && typeof x === 'object' && typeof (x as SchemaField).name === 'string',
  );
  if (outputSchema.length === 0) return { ok: false, reason: 'manifest.outputSchema 无有效字段' };

  const shape = m.outputShape;
  const outputShape: ExportSignature['outputShape'] | undefined =
    shape === 'array' || shape === 'object' || shape === 'scalar' ? shape : undefined;

  return {
    ok: true,
    envelope: {
      kind: 'register',
      specId: src.specId,
      code: src.code,
      manifest: {
        name: m.name,
        summary: m.summary,
        inputs,
        outputSchema,
        ...(outputShape ? { outputShape } : {}),
        caveats: m.caveats.filter((c): c is string => typeof c === 'string' && c.trim() !== ''),
      },
    },
  };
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
  /** 注册通道的回执：本次不是一次执行，而是「制品已登记」。有它才说明成功的含义不同——
   *  调用方拿到的不是数据，是一个可以反复调用的函数名。 */
  registered?: {
    name: string;
    version: string;
    codeHash: string;
    specId: string;
    /** 服务实例状态（active 才算真正对外可用；draft 只表示挂上了服务）。 */
    serviceStatus: string;
  };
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