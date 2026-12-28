// Optional standalone OAuth-protected read-only repository service, private ACA ingress only.
param location string
param environmentName string
param prefix string
param registryName string
param vaultName string
param publicFork string
@minLength(71)
@maxLength(71)
param imageDigest string

resource env 'Microsoft.App/managedEnvironments@2025-01-01' existing = {
  name: environmentName
}
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}
resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${prefix}-mcp-mi'
  location: location
}
resource pull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: registry
  name: guid(registry.id, identity.id, 'pull')
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions','7f951dda-4ed3-4680-a7ca-43fe172d538d')
  }
}
var domain = env.properties.vnetConfiguration.internal == true ? env.properties.defaultDomain : fail('Internal environment required')
module service './workload.bicep' = {
  name: '${prefix}-mcp'
  params: {
    name: '${prefix}-mcp'
    location: location
    role: 'mcp'
    environmentId: env.id
    registry: registry.properties.loginServer
    repository: 'marshal-mcp'
    digest: imageDigest
    identityId: identity.id
    principalId: identity.properties.principalId
    vaultName: vaultName
    bindings: [{ name: 'mcp-client', key: '${prefix}-mcp-client', variable: 'MCP_CLIENT_SECRET' }]
    config: {
      MCP_ORIGIN: 'https://${prefix}-mcp.internal.${domain}'
      PUBLIC_FORK: publicFork
    }
  }
  dependsOn: [pull]
}
