import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: '书签同步 Bookmark Sync',
    description:
      '在不同设备、不同浏览器之间通过你自己的 WebDAV 云盘安全同步书签（端到端加密）。',
    version: '0.1.0',
    permissions: ['bookmarks', 'storage', 'alarms'],
    optional_host_permissions: ['http://*/*', 'https://*/*'],
  },
});