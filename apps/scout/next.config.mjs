/** Next 配置：better-sqlite3 是原生模块，必须由 Node 直接 require，
 *  不能被 bundler 打包（否则 .node 二进制解析失败）。 */
/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ['better-sqlite3'],
};

export default nextConfig;
