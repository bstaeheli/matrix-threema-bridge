#!/bin/sh
set -e

# Generate registration.yaml if it doesn't exist
if [ ! -f /data/config/registration.yaml ]; then
  echo "Generating AppService registration at /data/config/registration.yaml"
  node -e "
const yaml = require('/app/node_modules/yaml');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Read bridge config
const configPath = process.env.BRIDGE_CONFIG || '/data/config/config.yaml';
const config = yaml.parse(fs.readFileSync(configPath, 'utf8'));

const reg = {
  id: config.appservice?.id || 'matrix-threema-bridge',
  url: config.appservice?.address || 'http://matrix-threema-bridge:9000',
  as_token: config.appservice?.as_token || crypto.randomBytes(32).toString('hex'),
  hs_token: config.appservice?.hs_token || crypto.randomBytes(32).toString('hex'),
  sender_localpart: config.appservice?.sender_localpart || 'threemabot',
  rate_limited: false,
  namespaces: {
    users: [
      {
        regex: '@' + (config.bridge?.username_template || 'threema_.*').replace('{{.Identity}}', '.*') + ':' + (config.homeserver?.domain || 'localhost'),
        exclusive: true
      },
      {
        regex: '@' + (config.appservice?.sender_localpart || 'threemabot') + ':' + (config.homeserver?.domain || 'localhost'),
        exclusive: true
      }
    ],
    aliases: []
  }
};

fs.writeFileSync('/data/config/registration.yaml', yaml.stringify(reg));
console.log('Registration generated successfully.');
  "
fi

exec "\$@"
