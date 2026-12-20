# Alchemy Lab LED Calibration Tool

A stripped-down LED color calibration firmware and companion HostLink WebSerial web app for the [Hermetic Modular Alchemy Lab](https://hermeticmodular.com/modules/alchemy-lab).

RGB values that look right on an sRGB monitor rarely match the physical Alchemy Lab LEDs because WS2812 LEDs are driven with linear 8-bit PWM (no gamma curve), LED die efficiencies vary across R/G/B, and the PCB panel shine-through tints the light. This tool pairs the running module with an edge-flush reference swatch on your screen over USB-C HostLink so you can dial in visual matches by eye and export a drop-in `palette.h`.

## What's Inside

```text
├── .github/workflows/
│   └── pages.yml            GitHub Pages deployment workflow for `web/`
├── Makefile                 Daisy/Alchemy build + `make web` server
├── src/
│   ├── cal_state.h          112-byte HostLink-serializable calibration state
│   └── led_calibration.cpp  Stripped-down LED calibration firmware (V1 & V2)
├── web/                     Zero-build HostLink WebSerial companion app
│   ├── index.html
│   ├── styles.css
│   ├── hostlink.js          HostLink v1 COBS/CRC32 WebSerial client
│   ├── color.js             RGB/HSV math & white-point/gamma seeding
│   ├── palette_io.js        `palette.h` generator + round-trip / hex importer
│   └── app.js
└── lib/
    ├── alchemy-sdk/         Alchemy SDK (submodule)
    └── libDaisy/            libDaisy (submodule)
```

## Quick Start

### 1. Build & Flash the Firmware

```sh
make libdaisy       # build libDaisy once (if not already built)
make                # build build/led_calibration.bin (BOARD=v2 by default)
```

Put the Alchemy Lab in DFU mode (press/hold **B3** during the 2 s boot comet) and flash:

```sh
make program-dfu
```

Once running any HostLink-enabled firmware (including this one), you can flash without touching the module:

```sh
make program-live
```

> **Flash safety:** QSPI flash writes and erases are hard-blocked via read-only `FlashOps` in this firmware, so running the calibration tool will never overwrite or disturb presets stored by your other Alchemy Lab firmwares.

### 2. Launch the Companion Web App

WebSerial requires `localhost` or HTTPS (Chrome or Edge):

```sh
make web
```

Open **http://localhost:8000**, click **Connect Module**, and hold the Alchemy Lab right up against the colored swatch at the edge of your display.

### Deploying the Web App to GitHub Pages

This repository includes [`.github/workflows/pages.yml`](.github/workflows/pages.yml) to publish `web/` automatically over HTTPS (which satisfies WebSerial's secure-context requirement):

1. Push the repository to GitHub (`main` branch).
2. Open **Settings → Pages** and set **Build and deployment → Source** to **GitHub Actions**.
3. If needed, trigger the first run manually from **Actions → Deploy Web App to GitHub Pages → Run workflow**.

Once deployed, open `https://<your-username>.github.io/<your-repo>/` in Chrome or Edge to connect directly over USB-C without running a local server.

## Hardware Controls

| Control | Function |
|---|---|
| **K1 / K3 / K5** | **R / G / B** (or **H / S / V** when toggled with B2) with classic pot-catch |
| **K2** | Global `LedPanel` brightness (`0.05` – `1.00`, default `0.30`) |
| **K4** | Dim-test preview scalar (`0.05` – `1.00`) to check hue shift on dimmed LEDs/fades |
| **K6** | Fine trim (`±16` RGB steps / `±0.06` HSV) on the most recently moved left-column knob |
| **B1** | **Tap:** Next palette color · **Hold (450 ms):** Previous palette color |
| **B2** | Toggle **RGB ↔ HSV** channel mode |
| **B3** | Cycle LED preview mode: **1) Full-Panel Match** → **2) Meters & Dim-Test** → **3) Palette Harmony (6)** |

## Calibration Workflow Tips

1. **Calibrate White-Point first (optional time-saver):** Select the `White` (`#FFFFFF`) swatch, dial in a neutral white on the module, open **White-Point**, and click **Use Active Swatch LED as White-Point**. New colors you add will automatically start close to a visual match via `led = whitePoint × (target / 255)^γ`.
2. **Use Lights-Out mode (`F`)** to dim surrounding UI chrome to matte black so simultaneous contrast doesn't trick your eyes.
3. **Dock the swatch** to whichever screen edge (`Left`, `Right`, `Top`, `Bottom`) is easiest to hold the module against.
4. **Check Dim-Test & Harmony (`B3`):** Mode 2 shows a 100%→8% brightness ramp on `K6` to spot hue shifts on fades; Mode 3 displays 6 palette colors side-by-side on the 6 rings.
5. **Export & Round-Trip `palette.h`:** Click **Export palette.h** to generate a C++ header using `alchemy::LedPanel::Rgb` constants + `kAll[]` + `kBrightness`. Structured `// @swatch` comments let you drag-and-drop `palette.h` back into **Import** later to edit or re-tune losslessly.

## License

MIT — see [LICENSE](LICENSE).
