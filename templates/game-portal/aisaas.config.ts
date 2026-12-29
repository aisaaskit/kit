import { defineConfig } from '@aisaaskit/core'

export const aisaasConfig = defineConfig({
  projectId: '{{APP_SLUG}}',
  name: '{{APP_NAME}}',
  template: 'game-portal',
  domains: {
    local: 'http://localhost:4321',
    sandbox: 'https://{{SANDBOX_DOMAIN}}',
    production: 'https://{{DOMAIN}}',
  },
  channels: ['web'],
  capabilities: ['analytics', 'seo'],
  plugins: [],
})

export default aisaasConfig
