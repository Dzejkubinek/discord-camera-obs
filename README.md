<img src="assets/icon.svg" width="64" height="64" alt="">

# Discord Camera OBS

An [Equicord](https://github.com/Equicord/Equicord) userplugin that gives every camera in a Discord call its own OBS source. Nothing moves when someone joins, leaves or turns their camera off.

Each person gets a fixed address, `http://127.0.0.1:7878/<Discord ID>`, that you paste into OBS as a *Browser* source. When their camera is off, the source shows their avatar and name.

## Install

You need Git, Node.js and pnpm. Userplugins only work in Equicord built from source.

```sh
git clone https://github.com/Equicord/Equicord
cd Equicord
pnpm install
```

Copy the `obsCameraPublisher` folder into `src/userplugins/`, then:

```sh
pnpm build
pnpm inject
```

Restart Discord and enable **OBSCameraPublisher** in *Settings → Equicord → Plugins*.

## Usage

1. Right-click a person → **OBS: pin and copy camera link**. All links are also listed in the panel at `http://127.0.0.1:7878/`.
2. In OBS add a **Browser** source, paste the link and set the size to **1920×1080**. The default 800×600 gives a blurry, badly cropped picture.

Optional URL parameters: `?name=never|avatar|always`, `?fit=cover|contain`, `?avatar=circle|contain|fill`, `?bg=<css color>`.

## Quality and smoothness

- The camera is forwarded at the resolution Discord receives it (usually up to 720p at 30 fps).
- The plugin fixes broken frame timestamps that made the picture freeze in OBS.
- The Discord preview can be minimized or popped out.
- **Discord caps the camera of a person whose mic is muted at 20 fps.** Their own client does this, so the plugin cannot change it for other people. Push-to-talk or a hardware mic mute avoids it.

| Setting | Effect |
|---|---|
| `fullQuality` | Asks Discord for full quality for the people watched in OBS. |
| `smoothWhenMuted` | Keeps your own camera at 30 fps while you are muted. |
| `maxBitrateKbps` | Quality of the local stream to OBS. Lower it if your CPU is under heavy load. |

## Privacy

- The server listens on `127.0.0.1` only, so it cannot be reached from the network. Other programs on the same computer can still open the camera links.
- No telemetry. Camera video never goes to an outside server.
- Discord IDs are stripped from the copied diagnostics.
- Only record or stream other people's cameras with their consent.

## Risk

Client modifications break Discord's Terms of Service, so use this at your own risk. `fullQuality` and `smoothWhenMuted` change what the client requests from and sends to Discord. Both are on by default and can be turned off.

This project is not affiliated with Discord, OBS or Equicord.

## License

[GPL-3.0](LICENSE), same as Equicord.
