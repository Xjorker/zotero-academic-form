import { defineManifest } from '@crxjs/vite-plugin'

/**
 * 内置 API 端点域名（链路 B）。
 * Key 不写在这里，由构建期环境变量 VITE_BUILTIN_LLM_API_KEY 注入。
 */
const BUILTIN_LLM_HOST = 'https://token-plan-cn.xiaomimimo.com/*'
/** 本地调试页（e2e 自测与本地 Demo 表单） */
const LOCAL_HOSTS = ['http://localhost/*', 'http://127.0.0.1/*']

export default defineManifest({
  manifest_version: 3,
  name: '简历填表助手',
  short_name: '简历填表',
  version: '0.1.0',
  description: '保存简历文档，解析为内置固定简历模板，与网申表单字段对齐填充（不自动提交）。',
  action: {
    default_title: '打开简历填表助手',
  },
  side_panel: {
    default_path: 'src/sidepanel/index.html',
  },
  options_ui: {
    page: 'src/options/index.html',
    open_in_tab: true,
  },
  background: {
    service_worker: 'src/background/index.ts',
    type: 'module',
  },
  permissions: ['sidePanel', 'storage', 'activeTab', 'scripting'],
  // 内置链路 B 的固定端点；用户自配的 base_url 走 optional_host_permissions 动态申请
  host_permissions: [BUILTIN_LLM_HOST, ...LOCAL_HOSTS],
  optional_host_permissions: ['https://*/*', 'http://*/*'],
  content_security_policy: {
    extension_pages: "script-src 'self'; object-src 'self'",
  },
})
