# Home Assistant

[← Back to the README](../README.md)

Printer Hub can put each printer into [Home Assistant](https://www.home-assistant.io/)
as a device, through an MQTT broker and Home Assistant's
[MQTT discovery](https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery).
The entities appear by themselves; there's no YAML to write. It's off until you
set `HA_MQTT_URL`.

The hub publishes from the same updates that drive the dashboard, so turning
this on doesn't ask the printers for anything more. It only sends a message
when a value changes.

## What you get

One device per printer, named as in the hub, with:

| Entity | Type | Notes |
| --- | --- | --- |
| Online | binary sensor (connectivity) | Whether the hub can reach the printer |
| Status | sensor | `idle`, `preparing`, `heating`, `printing`, `pausing`, `paused`, `cancelling`, `completed`, `busy`, `error` or `offline`. Its attributes carry everything else, including `error`, and `stream_url` and `snapshot_url` for [cameras](#cameras) |
| Progress | sensor, % | Empty when nothing is printing |
| Current file | sensor | |
| Time remaining | sensor, duration | When the printer reports it |
| Nozzle temperature, Nozzle target | sensors, °C | |
| Bed temperature, Bed target | sensors, °C | |
| Chamber temperature, Layer, Total layers, Time elapsed | sensors | Only for printers that report them; they appear the first time a value arrives |
| Pause, Resume, Cancel | buttons | Only with `HA_MQTT_CONTROLS=true`, see [below](#pause-resume-and-cancel) |

While the hub is stopped or can't reach the broker, every entity shows as
unavailable. While a printer is off, its Online sensor is off, Status says
`offline` and the other sensors are unavailable.

## Turn it on

You need an MQTT broker that Home Assistant uses. On Home Assistant OS that's
usually the **Mosquitto broker** add-on with the **MQTT** integration set up.

1. In Home Assistant, create a user for the hub, for example `printer-hub`
   (**Settings → People → Users**, with **Advanced mode** on in your profile).
   The Mosquitto add-on lets any Home Assistant user sign in to the broker.
2. Set these on the `printer-hub` container, then recreate it
   (`docker compose up -d`):

   | Variable | Example | |
   | --- | --- | --- |
   | `HA_MQTT_URL` | `mqtt://192.168.1.20:1883` | The broker. Turns the feature on. `mqtts://` for TLS |
   | `HA_MQTT_USERNAME` | `printer-hub` | |
   | `HA_MQTT_PASSWORD` | | That user's password |
   | `HA_DISCOVERY_PREFIX` | `homeassistant` | Default. Change only if you changed it in the MQTT integration |
   | `HA_MQTT_TOPIC` | `printer-hub` | Default. Where the hub publishes its own topics. Give each hub its own if you run more than one |
   | `HA_HUB_URL` | `http://192.168.1.30:3000` | Optional. Adds a **Visit** link to each device that opens the hub |
   | `HA_MQTT_CONTROLS` | `false` | Default. `true` adds Pause, Resume and Cancel buttons |
   | `HA_CAMERA_TOKEN` | | Optional. Turns on camera links, see [Cameras](#cameras) |

   Both compose files pass these through from a `.env` file next to them, so
   you can add them there:

   ```bash
   HA_MQTT_URL=mqtt://192.168.1.20:1883
   HA_MQTT_USERNAME=printer-hub
   HA_MQTT_PASSWORD=the-password
   ```

   Keep the `.env` file out of git. With Portainer or another stack manager, set
   them as stack environment variables instead.
3. Check the hub's log: `docker compose logs printer-hub | grep "Home Assistant"`.
   It should say `connected to the MQTT broker`. The printers then show under
   **Settings → Devices & services → MQTT**.

## Pause, resume and cancel

Off by default, because these move real hardware and anyone who can press a
button in Home Assistant (or publish to the broker) could use them. Set
`HA_MQTT_CONTROLS=true` to add the three buttons to each printer.

The hub only acts on a press when it makes sense: Pause while printing, heating
or preparing; Resume while paused; Cancel during a print. Anything else, and any
command that arrives as a retained message, is ignored and noted in the log.
Starting prints, temperatures and moving the axes aren't offered.

The buttons publish `PAUSE`, `RESUME` or `CANCEL` to
`printer-hub/<printer id>/command`, so automations can use those too.

## Cameras

The hub's own camera pages need a hub sign-in, which Home Assistant can't do.
A **camera token** gives Home Assistant two read-only addresses per printer
instead: a live MJPEG stream and a still picture. The hub fetches the camera
itself, as it does for the dashboard, so Home Assistant doesn't need to reach
the printer. Cameras that send FLV or RTSP, such as the Kobra X's, are converted
to MJPEG with the FFmpeg in the image (5 frames a second, one FFmpeg per printer
however many people watch). The Kobra X's camera is switched on for you.

1. Make a long random token, for example with `openssl rand -hex 24`. It needs
   at least 16 letters, digits, `-`, `_`, `.` or `~`.
2. Set it on the container as `HA_CAMERA_TOKEN`, and set `HA_HUB_URL` to the
   hub's address as Home Assistant reaches it, such as `http://10.0.0.170:3311`.
   Recreate the container.
3. Each printer's **Status** entity now has `stream_url` and `snapshot_url`
   attributes (**Status → ⚙ → Attributes** in Home Assistant):

   ```text
   http://10.0.0.170:3311/api/ha/camera/<printer id>/stream?token=<token>
   http://10.0.0.170:3311/api/ha/camera/<printer id>/snapshot?token=<token>
   ```

4. Add one camera per printer with the
   [MJPEG IP Camera](https://www.home-assistant.io/integrations/mjpeg/)
   integration (**Settings → Devices & services → Add integration → MJPEG IP
   Camera**): `stream_url` as the MJPEG URL, `snapshot_url` as the still image
   URL, and no username or password. The
   [Generic Camera](https://www.home-assistant.io/integrations/generic/)
   integration works too, with `snapshot_url` as the still image URL and
   `stream_url` as the stream source. Then put the camera on a dashboard with a
   **Picture entity** or **Picture glance** card, with **Camera view** set to
   **live**.

The token opens these two addresses and nothing else: no other page, no
controls, no account. Anyone who has it can watch the cameras, and it is
visible to everyone who can read the broker or see the entity's attributes in
Home Assistant, so treat it like a viewer password: keep the hub off the
internet, and set a new token if it leaks. Wrong tokens get `401`, and the hub
keeps the token out of its log. The picture isn't cropped the way the dashboard
crops it.

Without `HA_CAMERA_TOKEN`, `snapshot_url` is the printer's own still-picture
address when it needs no password, and `stream_url` isn't sent.

## Topics

For automations or other MQTT tools. `printer-hub` is `HA_MQTT_TOPIC`:

| Topic | Payload |
| --- | --- |
| `printer-hub/status` | `online` or `offline` (retained). `offline` is also the hub's last will, so it's set when the hub drops off |
| `printer-hub/<id>/available` | `online` or `offline` (retained): whether the printer answers |
| `printer-hub/<id>/state` | JSON (retained): `online`, `status`, `error`, `progress`, `file`, `remaining`, `elapsed`, `layer`, `total_layers`, `nozzle`, `nozzle_target`, `bed`, `bed_target`, `chamber`, `model`, `firmware`, `stream_url`, `snapshot_url`. Unknown values are `null`; times are in seconds |
| `printer-hub/<id>/command` | `PAUSE`, `RESUME` or `CANCEL`, only with controls on |
| `homeassistant/<component>/printer_hub_<id>/<entity>/config` | Discovery (retained) |

`<id>` is the printer's ID in the hub: its name when it was added, in lower case
with dashes, such as `adventurer-5m`. In Home Assistant, **MQTT INFO** on a
device's page shows its topics.

## Troubleshooting

- **No devices in Home Assistant.** Check the hub's log for `Home Assistant:`
  lines. `Not authorized` means the username or password is wrong. Check that
  the MQTT integration in Home Assistant has discovery on and uses the same
  prefix.
- **A removed printer is still there.** The hub clears a printer's entities
  when you remove it in Settings while it's connected to the broker. Otherwise,
  delete the device in Home Assistant (**MQTT → the device → Delete**).
- **Everything shows unavailable.** The hub isn't connected to the broker; its
  log says why. It retries every 5 seconds.
