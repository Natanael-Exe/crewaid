export const connection = {
  'connection.notice.offline': 'You’re offline. Crewaid will reconnect when your internet is back.',
  'connection.notice.reconnecting': 'Reconnecting to Crewaid…',
  'connection.notice.trouble': 'We’re having trouble connecting. We’ll keep trying.',
  'connection.wsClient.refusedToSendAnInvalid': 'Refused to send an invalid client event.',
  'connection.wsClient.theLiveConnectionFailed': 'The live connection failed.',
  'connection.wsClient.refusedToSendAnInvalid2': 'Refused to send an invalid screen input event.',
  'connection.wsClient.thisAppIsNotSigned':
    'This app is not signed in yet. Sign in from Settings → General.',
  'connection.wsClient.theServerAddressInSettings':
    'The server address in Settings → General is not valid.',
  'connection.wsClient.receivedAnInvalidServerEvent': 'Received an invalid server event.',
  'connection.wsClient.unsupportedWireVersion':
    'The server sent a wire version {version} frame; this app understands {supported}. Update Crewaid.',
} as const;
