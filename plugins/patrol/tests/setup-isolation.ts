// Hermetic test isolation for @aisaaskit/plugin-patrol:
// Strip ambient host Console/Dashboard environment variables so tests never
// accidentally hit live Control Plane endpoints or fail auth assertions.
for (const key of [
  'AISAAS_CONSOLE_URL',
  'AISAAS_CONSOLE_TOKEN',
  'AISAAS_DASHBOARD_URL',
  'AISAAS_DASHBOARD_TOKEN',
  'AISAAS_CONTROL_URL',
  'AISAAS_CONTROL_TOKEN',
  'AISAAS_API_TOKEN',
  'AISAAS_TOKEN',
  'DASHBOARD_URL',
  'DASHBOARD_API_TOKEN',
  'DASHBOARD_PROD_URL',
  'DASHBOARD_SANDBOX_URL',
  'AISAAS_WORKSPACE',
  'AISAAS_CONFIG_DIR',
  'AISAAS_CONTEXT',
  'XDG_CONFIG_HOME',
]) {
  delete process.env[key]
}
