/**
 * Raccoon Work（商汤小浣熊）零依赖常量。
 *
 * 独立为叶子模块，避免 `raccoon-product.ts` 从 `raccoon.ts` 导入运行时值形成
 * `raccoon-product.ts <-> raccoon.ts` 循环依赖 —— 循环会让打包产物在
 * `RACCOON` 初始化时读到尚未赋值的 `RACCOON_API_BASE` / `RACCOON_PHONE_CIPHER_SECRET`。
 */

/** API 基址。 */
export const RACCOON_API_BASE = 'https://xiaohuanxiong.com'

/**
 * 手机号传输层加密密钥。
 *
 * ⚠️ 这是**公开常量**（客户端把它硬编码在前端 bundle 里），只用于防止手机号
 * 明文出现在日志/代理里，**不是安全边界**。故放在本文件不引入新的泄露面。
 * 与 Loomy 的 AccessKey 同性质。
 */
export const RACCOON_PHONE_CIPHER_SECRET = 'senseraccoon2023'
