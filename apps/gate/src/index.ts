// 城门骨架（域 2 · 中立仲裁）：常驻进程占位，启动即退出（冒烟用）。
// M3 落地：目录监听（FR-201）+ 物理断连模拟（FR-202）+ 三重校验（FR-203）+ 单向摆渡（FR-204）+ 彩色日志（FR-205）。
// 注意：摆渡路径解析（进程 cwd 与仓库根对齐）在 M3 统一设计，骨架不做文件系统操作。
import { DIRS, ENV_KEYS, LIMITS } from '@barbican/shared';

console.log('[城门] 骨架就绪 —— 域 2（网闸模拟服务）');
console.log(`[城门] 摆渡通道: ${DIRS.outbound} → ${DIRS.inbound}`);
console.log(`[城门] 验签公钥: 环境变量 ${ENV_KEYS.gatePublicKeyPath}`);
console.log(
  `[城门] 投递体积上限: ${LIMITS.maxTaskBytes} 字节 · 摆渡延迟: ${LIMITS.ferryDelayMs}ms`,
);
console.log('[城门] TODO(M3): chokidar watch → 体积/签名/控制字符三重校验 → renameSync 单向摆渡');