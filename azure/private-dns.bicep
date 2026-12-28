param networkId string
param zone string
param address string
resource dns 'Microsoft.Network/privateDnsZones@2020-06-01' = {
  name: zone
  location: 'global'
}
resource binding 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2020-06-01' = {
  name: 'network'
  parent: dns
  location: 'global'
  properties: { virtualNetwork: { id: networkId }, registrationEnabled: false }
}
resource wildcard 'Microsoft.Network/privateDnsZones/A@2020-06-01' = {
  parent: dns
  name: '*'
  properties: { ttl: 300, aRecords: [{ ipv4Address: address }] }
}
