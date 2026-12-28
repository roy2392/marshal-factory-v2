param location string
param name string
@allowed(['web', 'worker', 'gateway', 'mcp'])
param role string
param environmentId string
param registry string
param repository string
@minLength(71)
@maxLength(71)
param digest string
param identityId string
param principalId string
param vaultName string
param bindings array
param config object

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: vaultName
}
resource refs 'Microsoft.KeyVault/vaults/secrets@2023-07-01' existing = [
  for b in bindings: {
    parent: vault
    name: b.key
  }
]
resource read 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for (b, i) in bindings: {
    scope: refs[i]
    name: guid(vault.id, b.key, identityId)
    properties: {
      principalId: principalId
      principalType: 'ServicePrincipal'
      roleDefinitionId: subscriptionResourceId(
        'Microsoft.Authorization/roleDefinitions',
        '4633458b-17de-408a-b874-0445c86b69e6'
      )
    }
  }
]
var variables = [for item in items(config): { name: item.key, value: item.value }]
var secretVariables = map(filter(bindings, b => b.variable != ''), b => { name: b.variable, secretRef: b.name })
resource service 'Microsoft.App/containerApps@2025-01-01' = {
  name: name
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${identityId}': {} }
  }
  properties: {
    environmentId: environmentId
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [{ server: registry, identity: identityId }]
      secrets: [
        for b in bindings: {
          name: b.name
          keyVaultUrl: '${vault.properties.vaultUri}secrets/${b.key}'
          identity: identityId
        }
      ]
      ingress: {
        external: role != 'worker' && role != 'mcp'
        targetPort: role == 'gateway' ? 4000 : (role == 'worker' || role == 'mcp') ? 8080 : 3000
        allowInsecure: false
        transport: 'http'
      }
    }
    template: {
      containers: [
        {
          name: role
          image: '${registry}/${repository}@${digest}'
          command: role == 'gateway'
            ? ['/app/.venv/bin/python', '-B', 'gateway.py']
            : role == 'mcp' ? ['/bin/bun','/server.mjs'] : role == 'worker' ? ['bun', 'apps/workflows/src/azure/worker.ts'] : ['bun', 'run', 'start:web']
          env: concat(variables, secretVariables)
          resources: role == 'mcp' ? { cpu: json('0.25'), memory: '0.5Gi' } : { cpu: 1, memory: '2Gi' }
          volumeMounts: role == 'gateway' ? [{ volumeName: 'copilot', mountPath: '/run/secrets/copilot' }] : []
        }
      ]
      volumes: role == 'gateway'
        ? [{ name: 'copilot', storageType: 'Secret', secrets: [{ secretRef: 'pem', path: 'app.pem' }] }]
        : []
      scale: { minReplicas: 1, maxReplicas: role == 'worker' ? 2 : 1 }
    }
  }
  dependsOn: [read]
}
