targetScope = 'resourceGroup'

param location string = resourceGroup().location
param prefix string
param networkName string
param acaSubnet string
param sandboxSubnet string
param endpointSubnet string
param postgresSubnet string
param postgresZone string
param sandboxGroup string
param postgresAdmin string
param postgresBurstableSku string = 'Standard_B2als_v2'
@secure()
param postgresPassword string

var unique = uniqueString(resourceGroup().id, prefix)
resource network 'Microsoft.Network/virtualNetworks@2024-05-01' existing = {
  name: networkName
}
resource pgZone 'Microsoft.Network/privateDnsZones@2020-06-01' existing = {
  name: postgresZone
}
resource group 'Microsoft.App/sandboxGroups@2026-07-01' existing = {
  name: sandboxGroup
}
resource link 'Microsoft.App/sandboxGroups/vnetConnections@2026-07-01' = {
  location: location
  parent: group
  name: '${prefix}-private'
  properties: {
    subnetId: '${network.id}/subnets/${sandboxSubnet}'
  }
}
resource env 'Microsoft.App/managedEnvironments@2025-01-01' = {
  name: '${prefix}-private'
  location: location
  properties: {
    vnetConfiguration: {
      internal: true
      infrastructureSubnetId: '${network.id}/subnets/${acaSubnet}'
    }
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }]
    appLogsConfiguration: { destination: 'azure-monitor' }
  }
}
module internalDns './private-dns.bicep' = {
  name: 'private-aca-dns'
  params: {
    zone: env.properties.defaultDomain
    address: env.properties.staticIp
    networkId: network.id
  }
}
resource database 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: '${prefix}-pg-${unique}'
  location: location
  sku: { name: postgresBurstableSku, tier: 'Burstable' }
  properties: {
    administratorLogin: postgresAdmin
    administratorLoginPassword: postgresPassword
    version: '17'
    storage: { storageSizeGB: 64 }
    backup: { backupRetentionDays: 14, geoRedundantBackup: 'Disabled' }
    network: {
      publicNetworkAccess: 'Disabled'
      delegatedSubnetResourceId: '${network.id}/subnets/${postgresSubnet}'
      privateDnsZoneArmResourceId: pgZone.id
    }
  }
}
resource marshal 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = {
  parent: database
  name: 'marshal'
  properties: { charset: 'UTF8' }
}
resource bus 'Microsoft.ServiceBus/namespaces@2024-01-01' = {
  name: '${prefix}-bus-${unique}'
  location: location
  sku: { name: 'Premium', tier: 'Premium', capacity: 1 }
  properties: {
    disableLocalAuth: true
    minimumTlsVersion: '1.2'
    publicNetworkAccess: 'Disabled'
    premiumMessagingPartitions: 1
  }
}
resource tasks 'Microsoft.ServiceBus/namespaces/queues@2024-01-01' = {
  parent: bus
  name: 'marshal-runs'
  properties: {
    lockDuration: 'PT1M'
    maxDeliveryCount: 10
    deadLetteringOnMessageExpiration: true
    defaultMessageTimeToLive: 'P1D'
  }
}
resource zone 'Microsoft.Network/privateDnsZones@2020-06-01' = {
  name: 'privatelink.servicebus.windows.net'
  location: 'global'
}
resource busLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2020-06-01' = {
  parent: zone
  name: '${prefix}-network'
  location: 'global'
  properties: { registrationEnabled: false, virtualNetwork: { id: network.id } }
}
resource endpoint 'Microsoft.Network/privateEndpoints@2024-05-01' = {
  name: '${prefix}-bus-pe'
  location: location
  properties: {
    subnet: { id: '${network.id}/subnets/${endpointSubnet}' }
    privateLinkServiceConnections: [
      {
        name: 'bus'
        properties: { privateLinkServiceId: bus.id, groupIds: ['namespace'] }
      }
    ]
  }
}
resource records 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = {
  parent: endpoint
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [{ name: 'bus', properties: { privateDnsZoneId: zone.id } }]
  }
}
output postgresHost string = database.properties.fullyQualifiedDomainName
output busName string = bus.name
output poolLink string = link.name
output environmentName string = env.name
output internalDomain string = env.properties.defaultDomain
