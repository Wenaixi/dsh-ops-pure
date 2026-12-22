/**
 * 已登记排除的宿主方言套件：DSH 0.2.3-alpha.3 及更早宿主不在支持面内（TASK-0133/TASK-0143）。
 * 默认测试入口与发布门禁共用同一份名单；文件仍留在磁盘且断言不改，只报告为 skipped，绝不计为 passed。
 */
export const REGISTERED_EXCLUDED_SUITES = Object.freeze(['alpha3-tools-compat', 'alpha3-publication-compat'])
