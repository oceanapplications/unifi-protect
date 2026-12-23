<img src="assets/icon.svg" width="64" height="64" alt="">

# Vigil NVR

A free, self-hosted network video recorder for IP cameras. Live view, 24/7 or motion-triggered recording, a scrubbable timeline, motion detections with thumbnails, clip export, and automatic retention, all in a fast dark web UI. No cloud, accounts or subscriptions.

> Vigil is an independent project. It is not affiliated with or endorsed by Ubiquiti or any camera maker.

## Features

- **Live View:** low-latency multi-camera grid (auto, 1, 2×2, 3×3, 4×4) with pagination and full screen. Tiles get a highlight while motion is active.
- **Timeline playback:** per-camera timeline showing recorded footage and motion events. Drag to pan, scroll to zoom (5 minutes to 7 days), click to play, 0.5× to 16× speed, jump between detections, pick a date.
- **Recording modes:** *Always*, *Motion only* (keeps footage around each event, with configurable padding), or *Off*.
- **Motion detection:** adjustable sensitivity, paintable motion zones, a live motion meter, and thumbnails for every event.
- **Detections feed:** all events across cameras, filterable by camera and day, updated live.
- **Export & snapshots:** download any range (up to 2 hours) as MP4, or save a still frame.
- **Retention:** keep N days, cap total storage, and always leave 2 GB of disk free. The oldest footage goes first.
- **Device management:** add/edit/remove cameras, status, resolution, fps and bitrate, plus optional H.264 transcoding for MJPEG/H.265 sources.
- **UniFi Protect direct adoption (experimental):** adopt a factory-reset UniFi Protect camera straight into Vigil — no Protect console or RTSP relay in the path. Vigil emulates the controller on port 7442, tells the camera where to push video, and records its H.264 stream. See [UniFi Protect cameras (direct adoption)](#unifi-protect-cameras-direct-adoption).
- **UniFi Wi-Fi setup over Bluetooth (experimental):** factory-reset Wi-Fi cameras such as the G6 Instant, G4 Instant and Wi-Fi doorbells can be set up from Vigil without a UniFi console or phone app. Vigil talks to the camera's Bluetooth setup service, sends Wi-Fi credentials and adoption details, and waits for it to join and connect. See [UniFi Wi-Fi cameras (Bluetooth setup)](#unifi-wifi-cameras-bluetooth-setup).
- **Secure by default:** admin account with scrypt-hashed password, HttpOnly session cookies, login throttling, CSRF origin checks, and camera credentials redacted in the UI.
- **Demo cameras:** simulated feeds with periodic motion, so you can try everything without hardware.

## Quick start

### Docker (recommended)

```sh
docker compose up -d
```

Open <http://localhost:7480>, create your admin account and (optionally) add the demo cameras. Recordings live in `./data`.

For UniFi Bluetooth Wi-Fi setup, run from source directly on a machine with Bluetooth instead of in Docker.

### From source

Requires **Node.js 22.18+** (24 recommended) and **ffmpeg** on your `PATH`.

```sh
npm install
npm run build
npm start            # http://localhost:7480
```

For development, `npm run dev` runs the API with auto-reload plus the Vite dev server at <http://localhost:5173>.

## Adding cameras

Go to **Devices → Add camera** and paste the camera's stream URL. Most cameras speak RTSP. Common URL formats:

| Brand | URL |
| --- | --- |
| Hikvision | `rtsp://user:pass@IP:554/Streaming/Channels/101` |
| Dahua / Amcrest | `rtsp://user:pass@IP:554/cam/realmonitor?channel=1&subtype=0` |
| Reolink | `rtsp://user:pass@IP:554/h264Preview_01_main` |
| TP-Link Tapo | `rtsp://user:pass@IP:554/stream1` |
| Generic ONVIF | check the camera's web UI for its RTSP path |

Also supported: `http(s)://` (HLS, MJPEG, with *Transcode* on for MJPEG), `rtmp://`, a local video file path (looped), and `demo://front-door|driveway|backyard|garage`.

**Codec tip:** H.264 streams are recorded and streamed without re-encoding, so they use very little CPU. If the browser can't play a camera (H.265 on Firefox, for example, or MJPEG), turn on **Transcode to H.264** for that camera.

## UniFi Protect cameras (direct adoption)

Vigil can stand in for a UniFi Protect console so a UniFi camera can stream directly to it. This is experimental interoperability, not an officially supported Ubiquiti feature.

1. **Remove the camera from Protect, or factory reset it.** A camera adopted by a Protect console belongs to that console and won't adopt into Vigil at the same time. Factory resetting clears its controller settings and credentials back to defaults.
2. Make sure the camera can reach the machine running Vigil on **TCP 7442** (management WebSocket) and **TCP 17550** (video push). If Vigil is in Docker, publish those ports and set `VIGIL_UNIFI_ADVERTISE_HOST` to this machine's LAN IP.
3. In Vigil, open **Devices → Add camera** and choose **UniFi camera (direct)**. Enter the camera's IP (append `:port` only if its local API isn't on 443). Enter its local username and password, or leave both blank to try the factory defaults (`ui/ui`, then `ubnt/ubnt`).
4. Vigil adopts the camera over its local HTTPS API, waits for it to connect to the controller emulator, requests the main H.264 stream, and feeds the de-trailered FLV into the normal recording/motion pipeline.

Notes and limits:

- The controller emulator certificate and console UUID are generated once and stored in `data/unifi.json`. Keep that file — cameras may pin the certificate across reconnects.
- The camera connects **to Vigil**, so outbound access from the camera network to Vigil on TCP 7442 and 17550 is required. Put these ports on a trusted LAN or camera VLAN only; the camera-facing management listener is not authenticated.
- Multiple UniFi cameras work as long as each has its own IP address (incoming video pushes are matched to cameras by source IP).
- Vigil requests the camera's main track (`video1`) as H.264. Its own motion detection, thumbnails, timeline, recording and export work normally. UniFi onboard smart detections (person/vehicle/package), doorbell presses and AI-series-specific features are not wired into the detection feed yet.
- Verified end-to-end on a real G6 Instant (Bluetooth Wi-Fi setup, adoption, 3840×2160 H.264 stream, recording and snapshots) and against an emulated G6 Entry (UniFi Protect 7.4 adoption flow). Other models and AI-series firmware may need adjustments.

## UniFi Wi-Fi cameras (Bluetooth setup)

Wi-Fi-only UniFi cameras have no Ethernet port and no web interface until they join a network. Vigil can configure them over Bluetooth using the same setup service as the Protect mobile app, then adopt them directly as above.

1. **Factory reset the camera** so it is in Bluetooth setup mode (its LED pulses). Keep it powered on and within Bluetooth range of the machine running Vigil. It must not be adopted by another console.
2. Vigil must be running **directly on a machine with Bluetooth** (macOS or Linux); Docker containers generally cannot reach the host Bluetooth adapter. On macOS, allow Terminal/Node to use Bluetooth when prompted (System Settings → Privacy & Security → Bluetooth).
3. Make sure the camera can reach the machine running Vigil on **TCP 7442** and **TCP 17550** once it joins Wi-Fi. Set `VIGIL_UNIFI_ADVERTISE_HOST` if auto-detection picks the wrong LAN address.
4. In Vigil, open **Devices → Add camera**, choose **UniFi Wi-Fi**, scan for the camera, enter the Wi-Fi network and password (2.4 or 5 GHz — 6 GHz is not supported by these cameras), and click **Set up camera**.

Vigil connects over Bluetooth, derives a per-session encryption key with the camera, optionally asks the camera for nearby Wi-Fi networks, and sends the Wi-Fi credentials plus Vigil's controller host list and adoption token. The camera joins the network and connects back to Vigil, which then creates the camera entry automatically. If the camera accepts the details but does not connect within the timeout, check the Wi-Fi password, the camera's network band, and that TCP 7442 is reachable; the timeout can be changed with `VIGIL_UNIFI_BLE_JOIN_TIMEOUT` (seconds).

Notes and limits:

- Requires Bluetooth dependencies installed by `npm install` (`@stoprocent/noble`, `libsodium-wrappers`, `@msgpack/msgpack`).
- Verified end-to-end on a real G6 Instant: Bluetooth discovery, encrypted key exchange, Wi-Fi credential delivery, joining the network, connecting back to Vigil, and recording the 4K stream.
- Supported models follow Ubiquiti's Wi-Fi camera lineup (G3 Instant/Micro, G4 Instant, G4 Doorbell/Pro, G6 Instant); newer firmware or PoE cameras are not supported by this path.
- If Bluetooth access is unavailable, or you prefer the console flow, configure the camera once with a UniFi console and then adopt it with **UniFi direct** by IP.

## Configuration

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `7480` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `VIGIL_DATA_DIR` | `./data` | Database, recordings, snapshots, thumbnails |
| `VIGIL_SEGMENT_SECONDS` | `60` | Length of each recording file |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Custom binaries |
| `VIGIL_UNIFI_MGMT_PORT` | `7442` | UniFi controller management port (cameras connect here) |
| `VIGIL_UNIFI_PUSH_PORT` | `17550` | UniFi camera video-push port |
| `VIGIL_UNIFI_ADVERTISE_HOST` | auto-detected | LAN IP/hostname cameras should use to reach Vigil; required in most Docker/NAT setups |
| `VIGIL_UNIFI_BLE_JOIN_TIMEOUT` | `90` | Seconds to wait for a Bluetooth-provisioned camera to join Wi-Fi and connect to Vigil |
| `VIGIL_DEBUG` | unset | Print ffmpeg and UniFi debug output |

Retention, the storage cap and motion padding are set in **Settings** in the UI.

If you expose Vigil outside your LAN, put it behind HTTPS (a reverse proxy such as Caddy or nginx). Session cookies are marked `Secure` when `X-Forwarded-Proto: https` is present.

## How it works

```
camera ──RTSP──▶ ffmpeg (one per camera, no re-encode for H.264)
                   ├─ fragmented MP4 ─▶ WebSocket ─▶ browser (Media Source Extensions)  live view
                   ├─ 60 s MP4 segments ─▶ data/recordings/<camera>/                    recording
                   ├─ 96×54 grayscale @ 5 fps ─▶ motion detector ─▶ events (SQLite)      detection
                   └─ JPEG @ 2 fps ─▶ snapshots / event thumbnails
```

- **Server:** Node.js + TypeScript (run directly via Node's type stripping), built-in `node:sqlite`, `ws`, `node-forge` (to create the controller TLS identity), and native Bluetooth bindings via `@stoprocent/noble` for Wi-Fi setup.
- **UniFi direct path:** the camera connects to Vigil's TLS WebSocket controller on :7442 and receives the same `ubnt_avclient` handshake/commands Protect sends. Vigil asks it to push `extendedFlv` over TCP to :17550, strips UniFi's variable-length per-tag trailers, and pipes standard FLV into the camera worker's ffmpeg process, so live view, motion, recording and export all reuse the normal pipeline.
- **UniFi Bluetooth path:** the UnifiManager's controller identity and adoption payload are sent over the camera's BLE setup service. The link starts with a fixed bootstrap key, performs an X25519 key exchange with BLAKE2b session-key derivation, then exchanges MessagePack auth frames and encrypted JSON API requests (`GET /api/1.2/ap`, `POST /api/1.2/manage`). Once the camera joins Wi-Fi it reconnects to the same controller emulator, and the normal direct-stream path takes over.
- **Web:** React + Vite. Live video arrives as fMP4 over WebSocket into MSE (`ManagedMediaSource` on iOS Safari). Playback uses the recorded MP4 segments directly with HTTP range requests.
- Recording timestamps come from a wall-clock anchor measured against the stream's own timeline, so segments line up gaplessly on the timeline.
- ffmpeg is restarted with backoff if a camera drops, and a watchdog restarts stalled streams. On shutdown ffmpeg finalizes the in-progress files, and orphaned files are re-indexed at startup.

## Not yet implemented

ONVIF auto-discovery, PTZ control, audio in live view, two-way audio, AI object detection (person/vehicle/package), push/email notifications, multiple users and roles, hardware-accelerated transcoding, and a mobile app. For UniFi direct adoption, onboard smart-detect/doorbell events and multi-stream (medium/low) pulls are not implemented yet. PRs welcome.

## Tests

```sh
npm test
```

The suite covers the UniFi extended-FLV de-trailer, the controller WebSocket handshake/stream command, and the Bluetooth setup protocol (including decrypting a real G6 Instant handshake capture). The full adoption flow can also be exercised without hardware using a G6 camera emulator (the project's own tests are separate).

## Credits

Vigil's UniFi interoperability work builds on publicly documented protocol research and open-source projects:

- [DigitalCyberSoft/unifi-camera-setup](https://github.com/DigitalCyberSoft/unifi-camera-setup) — Bluetooth setup protocol documentation and a reference implementation (GPL-3.0). Vigil's Bluetooth setup implementation is derived from it.
- [zerotypic/unifi-ble-client](https://github.com/zerotypic/unifi-ble-client) — the Bluetooth protocol framing, default key and key exchange notes behind unifi-camera-setup (GPL-3.0).
- [xuio/scrypted-unifi-direct](https://github.com/xuio/scrypted-unifi-direct) and the UniFi camera proxy ecosystem — controller-side protocol details (see the source headers for attribution).

UniFi, UniFi Protect and Ubiquiti are trademarks of Ubiquiti Inc. Vigil is not affiliated with or endorsed by Ubiquiti.

## License

Copyright (c) 2026 Sean Baker.

Vigil is free software licensed under the **GNU General Public License v3.0 only** (`GPL-3.0-only`). See [LICENSE](LICENSE).
