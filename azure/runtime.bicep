// Only run against the internal environment created by foundation.bicep.
param location string = resourceGroup().location
param environmentName string
param prefix string
param registryName string
param vaultName string
param sandboxGroup string
param poolLink string
param sandboxDiskId string
@minLength(1)
@maxLength(10)
param allowedRepositories array
param busName string
param inferenceAppId string
param installationId string
param ownerLogin string
@description('Leave empty to stage worker and gateway before GitHub OAuth registration.')
param oauthClientId string = ''
param inferenceSecretName string
param factoryImageDigest string
param gatewayImageDigest string
param mcpServers array = []
param mcpBindings array = []
@minValue(1)
@maxValue(100)
param maxJobUsd int

resource env 'Microsoft.App/managedEnvironments@2025-01-01' existing = {
  name: environmentName
}
resource group 'Microsoft.App/sandboxGroups@2026-07-01' existing = {
  name: sandboxGroup
}
resource bus 'Microsoft.ServiceBus/namespaces@2024-01-01' existing = {
  name: busName
}
resource queue 'Microsoft.ServiceBus/namespaces/queues@2024-01-01' existing = {
  parent: bus
  name: 'marshal-runs'
}
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: vaultName
}
var roles = ['web', 'worker', 'gateway']
resource identities 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = [
  for role in roles: {
    name: '${prefix}-${role}-mi'
    location: location
  }
]
resource pull 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for (role, i) in roles: {
    scope: registry
    name: guid(registry.id, identities[i].id, 'pull')
    properties: {
      principalId: identities[i].properties.principalId
      principalType: 'ServicePrincipal'
      roleDefinitionId: subscriptionResourceId(
        'Microsoft.Authorization/roleDefinitions',
        '7f951dda-4ed3-4680-a7ca-43fe172d538d'
      )
    }
  }
]
resource access 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for roleId in ['69a216fc-b8fb-44d8-bc22-1f3c2cd27a39', '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0']: {
    scope: queue
    name: guid(queue.id, identities[1].id, roleId)
    properties: {
      principalId: identities[1].properties.principalId
      principalType: 'ServicePrincipal'
      roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleId)
    }
  }
]
resource operate 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: group
  name: guid(group.id, identities[1].id, 'sandbox')
  properties: {
    principalId: identities[1].properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      'c24cf47c-5077-412d-a19c-45202126392c'
    )
  }
}

var common = [
  { name: 'sealing', key: '${prefix}-sealing', variable: 'FACTORY_ENCRYPTION_KEY' }
  { name: 'lens', key: '${prefix}-lens', variable: 'AZURE_LENS_SECRET' }
]
var bindings = [
  concat(common, [
    { name: 'database', key: '${prefix}-web-db', variable: 'DATABASE_URL' }
    { name: 'auth', key: '${prefix}-auth', variable: 'BETTER_AUTH_SECRET' }
    { name: 'login', key: '${prefix}-login', variable: 'GITHUB_CLIENT_SECRET' }
  ])
  concat(common, [{ name: 'database', key: '${prefix}-worker-db', variable: 'DATABASE_URL' }], mcpBindings)
  [
    { name: 'ledger', key: '${prefix}-ledger-db', variable: 'MARSHAL_LEDGER_URL' }
    { name: 'pem', key: inferenceSecretName, variable: '' }
  ]
]
var domain = env.properties.vnetConfiguration.internal == true
  ? env.properties.defaultDomain
  : fail('Refusing an external environment')
var publicUrl = 'https://${prefix}-web.${domain}'
var config = [
  {
    FACTORY_PLATFORM: 'azure'
    FACTORY_OWNER_GITHUB_LOGIN: ownerLogin
    BETTER_AUTH_URL: publicUrl
    GITHUB_CLIENT_ID: oauthClientId
    AZURE_LENS_URL: 'https://${prefix}-worker.internal.${domain}'
  }
  {
    FACTORY_PLATFORM: 'azure'
    FACTORY_PUBLIC_URL: publicUrl
    AZURE_CLIENT_ID: identities[1].properties.clientId
    AZURE_RESOURCE_GROUP: resourceGroup().name
    AZURE_SUBSCRIPTION_ID: subscription().subscriptionId
    AZURE_SERVICE_BUS_NAMESPACE: '${bus.name}.servicebus.windows.net'
    AZURE_SERVICE_BUS_QUEUE: queue.name
    AZURE_SANDBOX_ENDPOINT: group.properties.managementEndpoint
    AZURE_SANDBOX_GROUP: group.name
    AZURE_SANDBOX_IMAGE: sandboxDiskId
    AZURE_SANDBOX_VNET: poolLink
    AZURE_SANDBOX_REPOS: join(allowedRepositories, ',')
    MARSHAL_MCP_SERVERS: string(mcpServers)
    AZURE_LITELLM_URL: 'https://${prefix}-gateway.${domain}'
  }
  {
    GITHUB_INFERENCE_APP_ID: inferenceAppId
    GITHUB_INFERENCE_INSTALLATION_ID: installationId
    MARSHAL_MCP_WORKER: 'https://${prefix}-worker.internal.${domain}'
    JOB_CAP_NANO_USD: '${maxJobUsd}000000000'
    LITELLM_LOCAL_MODEL_COST_MAP: 'True'
  }
]
module services './workload.bicep' = [
  for (role, i) in roles: if (role != 'web' || !empty(oauthClientId)) {
    name: '${prefix}-${role}'
    params: {
      location: location
      role: role
      name: '${prefix}-${role}'
      environmentId: env.id
      registry: registry.properties.loginServer
      repository: role == 'gateway' ? 'litellm' : 'marshal'
      digest: role == 'gateway' ? gatewayImageDigest : factoryImageDigest
      vaultName: vault.name
      identityId: identities[i].id
      principalId: identities[i].properties.principalId
      bindings: bindings[i]
      config: config[i]
    }
    dependsOn: [pull, access, operate]
  }
]
