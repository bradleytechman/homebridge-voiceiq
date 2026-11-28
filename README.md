# homebridge-voiceiq

Controls a second-generation Delta or Brizo VoiceIQ faucet from Apple Home.

The faucet is a valve. Switches on that accessory run the other cloud commands: warm-up (runs until the water is about 95°F), the hand-wash cycle, and dispense presets. The handle still sets the temperature. There is no API to choose degrees.

Set the module up in the DFC@Home app. A gen 2 module uses Bluetooth for setup. It does not appear as a Wi-Fi network.

## Install

```bash
npm install -g github:bradleytechman/homebridge-voiceiq
```

## Token

1. Sign in at https://device.deltafaucet.com/
2. Open the browser developer tools, then the Network tab.
3. Open water usage for the faucet.
4. Copy the `Authorization` header from that request. It starts with `Bearer`.
5. Paste it into the plugin’s **VoiceIQ access token** field.

The token lasts about 60 days. There is no refresh token. When Home stops controlling the faucet, paste a new one.

Leave **Faucet MAC address** blank to use every faucet on the account. If you set it, use the address with no colons.

The faucet handle has to be in the on position or the valve will not run.

Apple Home does not report the faucet’s real on/off state. The tile shows the last command this plugin sent, and it starts off after a Homebridge restart.
