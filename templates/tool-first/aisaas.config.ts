import { defineConfig } from '@aisaaskit/core'

export const aisaasConfig = defineConfig({
  projectId: '{{APP_SLUG}}',
  name: '{{APP_NAME}}',
  template: 'tool-first',
  domains: {
    local: 'http://localhost:4321',
    sandbox: 'https://{{SANDBOX_DOMAIN}}',
    production: 'https://{{DOMAIN}}',
  },
  channels: ['web'],
  capabilities: ['analytics', 'seo', 'auth', 'billing'],
  plugins: [],
})

export default aisaasConfig
