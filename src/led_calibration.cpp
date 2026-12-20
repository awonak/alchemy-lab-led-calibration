/**
 * led_calibration.cpp — Stripped-down LED color calibration firmware
 * for Hermetic Modular Alchemy Lab (V1 & V2).
 *
 * Designed to run in tandem with the companion HostLink WebSerial app
 * (`web/index.html`, `make web`) so you can hold the module against the
 * edge of your display and dial in LED RGB values that match your target
 * screen palette through the panel shine-through.
 *
 * Controls:
 *   K1 / K3 / K5  R / G / B  (or H / S / V when B2 toggles HSV mode)
 *   K2            Global LedPanel brightness (0.05..1.00, default 0.30)
 *   K4            Dim-test preview scalar (0.05..1.00, default 1.00)
 *   K6            Fine trim (±16 RGB / ±0.06 HSV on last-moved K1/K3/K5)
 *   B1            Tap = Next palette color, Hold (450 ms) = Previous color
 *   B2            Toggle RGB ↔ HSV editing mode
 *   B3            Cycle LED preview mode:
 *                   0: Full-Panel Match  (all 6 rings + buttons solid)
 *                   1: Meters & Dim-Test (L: R/G/B or H/S/V + catch pips,
 *                                         R: 100% solid / K4 dim / ramp)
 *                   2: Palette Harmony   (6 rings show 6 palette colors)
 *
 * Flash safety:
 *   QSPI flash writes/erases are hard-blocked via read-only FlashOps so
 *   running this calibration utility never touches saved presets from
 *   your other Alchemy Lab firmwares.
 */

#include <cmath>
#include <cstdint>

#include "daisy_seed.h"
#include "alchemy/control/pot_catch.h"
#include "alchemy/host_link/host.h"
#include "alchemy/hw/alchemy_lab.h"
#include "alchemy/led/anims/catch_pip.h"
#include "alchemy/led/panel.h"
#include "alchemy/led/ring_frame.h"
#include "alchemy/surface/presets.h"

#include "cal_state.h"

using namespace alchemy;
using namespace ledcal;

/* ── Constants ─────────────────────────────────────────────────────────── */

static constexpr uint32_t kFrameMs         = 16u;     /* ~60 Hz LED render */
static constexpr uint32_t kB1HoldMs        = 450u;    /* hold = prev color */
static constexpr float    kAdcDeadband     = 0.0025f; /* ~0.6/255 jitter   */
static constexpr float    kFineRgbHalfSpan = 16.0f;   /* ±16 RGB steps     */
static constexpr float    kFineHsvHalfSpan = 0.06f;   /* ±0.06 HSV units   */

static constexpr uint8_t kChannelPots[3] = {
    kPotTopLeft,    /* K1: R / H */
    kPotMiddleLeft, /* K3: G / S */
    kPotBottomLeft, /* K5: B / V */
};

/* ── Hardware + HostLink ───────────────────────────────────────────────── */

static AlchemyLab hw;
static CalState   state;
static Presets    presets(hw.seed.qspi);

static hostlink::Host host(presets,
                           "led_calibration",
                           "LED Calibration",
                           "0.1.0",
                           "cal");

/* Read-only FlashOps: allows Presets::Init() + HostLink live blob sync
 * while guaranteeing no flash sector is ever erased or written. */
static bool NoFlashErase(void*, uintptr_t, uintptr_t)                { return false; }
static bool NoFlashWrite(void*, uintptr_t, const uint8_t*, uint32_t) { return false; }
static void NoFlashInv  (void*, uintptr_t, uint32_t)                 {}

static const FlashOps kReadOnlyFlashOps = {
    NoFlashErase,
    NoFlashWrite,
    NoFlashInv,
    nullptr,
};

/* ── Local control / pot-catch state ───────────────────────────────────── */

static PotState pot_ch[3]   = {}; /* K1, K3, K5 (RGB or HSV channels) */
static PotState pot_bright  = {}; /* K2 */
static PotState pot_dim     = {}; /* K4 */
static PotState pot_fine    = {}; /* K6 */

static float    last_phys[kNumPots] = {};
static uint8_t  fine_ch             = 0u;    /* 0..2: last-moved K1/K3/K5 */
static float    fine_base           = 1.0f;  /* channel value at fine arm */
static float    hsv_cur[3]          = {0.f, 0.f, 1.f};

/* B1 tap-vs-hold tracking */
static bool     b1_down        = false;
static bool     b1_hold_fired  = false;
static uint32_t b1_press_ms    = 0u;

/* ── Color helpers ─────────────────────────────────────────────────────── */

static float Clamp01(float v)
{
    return v < 0.0f ? 0.0f : (v > 1.0f ? 1.0f : v);
}

static uint8_t FloatToU8(float v)
{
    const float c = Clamp01(v) * 255.0f + 0.5f;
    return c >= 255.0f ? 255u : static_cast<uint8_t>(c);
}

static void RgbToHsv(const LedPanel::Rgb& c, float& h, float& s, float& v)
{
    const float r   = static_cast<float>(c.r) / 255.0f;
    const float g   = static_cast<float>(c.g) / 255.0f;
    const float b   = static_cast<float>(c.b) / 255.0f;
    const float mx  = (r > g ? (r > b ? r : b) : (g > b ? g : b));
    const float mn  = (r < g ? (r < b ? r : b) : (g < b ? g : b));
    const float d   = mx - mn;

    v = mx;
    s = (mx > 1e-6f) ? (d / mx) : 0.0f;

    if (d <= 1e-6f)
    {
        /* Preserve previous hue when color becomes achromatic. */
        return;
    }

    float hh = 0.0f;
    if (mx == r)      hh = (g - b) / d + (g < b ? 6.0f : 0.0f);
    else if (mx == g) hh = (b - r) / d + 2.0f;
    else              hh = (r - g) / d + 4.0f;
    h = hh / 6.0f;
    if (h >= 1.0f) h -= 1.0f;
    if (h < 0.0f)  h += 1.0f;
}

static float NormToRange(float n, float lo, float hi)
{
    return lo + Clamp01(n) * (hi - lo);
}

static float RangeToNorm(float v, float lo, float hi)
{
    return Clamp01((v - lo) / (hi - lo));
}

/* ── Pot-catch synchronization ─────────────────────────────────────────── */

static void SamplePhys(float phys[kNumPots])
{
    for (uint8_t i = 0; i < kNumPots; i++)
        phys[i] = Clamp01(hw.pots[i].Value());
}

static void ArmFinePot(const float phys[kNumPots])
{
    fine_base       = pot_ch[fine_ch].stored;
    pot_fine.stored = 0.5f;
    InitCatch(pot_fine, phys[kPotBottomRight]);
}

static void SyncChannelPotsFromActive(const float phys[kNumPots])
{
    const LedPanel::Rgb c = state.ActiveColor();
    RgbToHsv(c, hsv_cur[0], hsv_cur[1], hsv_cur[2]);

    if (state.color_mode == kModeRgb)
    {
        pot_ch[0].stored = static_cast<float>(c.r) / 255.0f;
        pot_ch[1].stored = static_cast<float>(c.g) / 255.0f;
        pot_ch[2].stored = static_cast<float>(c.b) / 255.0f;
    }
    else
    {
        pot_ch[0].stored = hsv_cur[0];
        pot_ch[1].stored = hsv_cur[1];
        pot_ch[2].stored = hsv_cur[2];
    }

    for (uint8_t ch = 0; ch < 3u; ch++)
        InitCatch(pot_ch[ch], phys[kChannelPots[ch]]);

    ArmFinePot(phys);
}

static void SyncAllPotsFromState(const float phys[kNumPots])
{
    SyncChannelPotsFromActive(phys);

    pot_bright.stored = RangeToNorm(state.brightness, kMinBrightness, kMaxBrightness);
    InitCatch(pot_bright, phys[kPotTopRight]);

    pot_dim.stored = RangeToNorm(state.dim_test, kMinDimTest, kMaxDimTest);
    InitCatch(pot_dim, phys[kPotMiddleRight]);

    for (uint8_t i = 0; i < kNumPots; i++)
        last_phys[i] = phys[i];
}

/* Write pot_ch[0..2].stored back into state.ActiveColor().
 * Returns true if the 8-bit RGB actually changed. */
static bool ApplyChannelsToActiveColor()
{
    LedPanel::Rgb next;
    if (state.color_mode == kModeRgb)
    {
        next.r = FloatToU8(pot_ch[0].stored);
        next.g = FloatToU8(pot_ch[1].stored);
        next.b = FloatToU8(pot_ch[2].stored);
        RgbToHsv(next, hsv_cur[0], hsv_cur[1], hsv_cur[2]);
    }
    else
    {
        hsv_cur[0] = Clamp01(pot_ch[0].stored);
        hsv_cur[1] = Clamp01(pot_ch[1].stored);
        hsv_cur[2] = Clamp01(pot_ch[2].stored);
        next = LedPanel::Hsv(hsv_cur[0], hsv_cur[1], hsv_cur[2]);
    }

    LedPanel::Rgb& cur = state.ActiveColor();
    if (cur.r == next.r && cur.g == next.g && cur.b == next.b)
        return false;

    cur = next;
    return true;
}

/* ── Button & pot update ───────────────────────────────────────────────── */

static void StepPalette(int delta, const float phys[kNumPots])
{
    if (state.count <= 1u) return;
    int next = (static_cast<int>(state.active_idx) + delta)
             % static_cast<int>(state.count);
    if (next < 0) next += static_cast<int>(state.count);
    state.active_idx = static_cast<uint8_t>(next);
    state.hw_rev++;
    SyncChannelPotsFromActive(phys);
}

static void PollButtons(uint32_t t_ms, const float phys[kNumPots])
{
    /* B1: tap = next color, hold (450 ms) = previous color */
    if (hw.buttons[kButtonB1].RisingEdge())
    {
        b1_down       = true;
        b1_hold_fired = false;
        b1_press_ms   = t_ms;
    }
    if (b1_down && !b1_hold_fired && hw.buttons[kButtonB1].Pressed())
    {
        if (static_cast<uint32_t>(t_ms - b1_press_ms) >= kB1HoldMs)
        {
            b1_hold_fired = true;
            StepPalette(-1, phys);
        }
    }
    if (hw.buttons[kButtonB1].FallingEdge())
    {
        if (b1_down && !b1_hold_fired)
            StepPalette(+1, phys);
        b1_down = false;
    }

    /* B2: toggle RGB ↔ HSV mode */
    if (hw.buttons[kButtonB2].RisingEdge())
    {
        state.color_mode = (state.color_mode == kModeRgb) ? kModeHsv : kModeRgb;
        state.hw_rev++;
        SyncChannelPotsFromActive(phys);
    }

    /* B3: cycle LED preview mode */
    if (hw.buttons[kButtonB3].RisingEdge())
    {
        state.preview_mode =
            static_cast<uint8_t>((state.preview_mode + 1u) % kPreviewCount);
        state.hw_rev++;
    }
}

static bool MovedBeyondDeadband(uint8_t pot_idx, float p)
{
    const float d = p - last_phys[pot_idx];
    if (d > kAdcDeadband || d < -kAdcDeadband)
    {
        last_phys[pot_idx] = p;
        return true;
    }
    return false;
}

static void UpdatePots(const float phys[kNumPots])
{
    bool hw_changed = false;

    /* 1) Left column: K1 / K3 / K5 (R/G/B or H/S/V) */
    for (uint8_t ch = 0; ch < 3u; ch++)
    {
        const uint8_t p_idx = kChannelPots[ch];
        if (!MovedBeyondDeadband(p_idx, phys[p_idx]))
            continue;

        const float prev_stored = pot_ch[ch].stored;
        UpdateCatch(pot_ch[ch], phys[p_idx]);

        if (pot_ch[ch].caught && pot_ch[ch].stored != prev_stored)
        {
            fine_ch = ch;
            if (ApplyChannelsToActiveColor())
                hw_changed = true;
            ArmFinePot(phys);
        }
    }

    /* 2) K6: fine trim on most recently adjusted left-column channel */
    if (MovedBeyondDeadband(kPotBottomRight, phys[kPotBottomRight]))
    {
        const float prev_fine = pot_fine.stored;
        UpdateCatch(pot_fine, phys[kPotBottomRight]);

        if (pot_fine.caught && pot_fine.stored != prev_fine)
        {
            const float centered = (pot_fine.stored - 0.5f) * 2.0f; /* -1..+1 */
            float next_val;
            if (state.color_mode == kModeRgb)
            {
                const float base_u8 = fine_base * 255.0f;
                next_val = Clamp01((base_u8 + centered * kFineRgbHalfSpan) / 255.0f);
            }
            else
            {
                next_val = Clamp01(fine_base + centered * kFineHsvHalfSpan);
            }

            pot_ch[fine_ch].stored = next_val;
            /* Re-arm the coarse pot so it won't snap back against K6 */
            InitCatch(pot_ch[fine_ch], phys[kChannelPots[fine_ch]]);

            if (ApplyChannelsToActiveColor())
                hw_changed = true;
        }
    }

    /* 3) K2: global LedPanel brightness */
    if (MovedBeyondDeadband(kPotTopRight, phys[kPotTopRight]))
    {
        const float prev = pot_bright.stored;
        UpdateCatch(pot_bright, phys[kPotTopRight]);
        if (pot_bright.caught && pot_bright.stored != prev)
        {
            const float next = NormToRange(pot_bright.stored,
                                           kMinBrightness, kMaxBrightness);
            if (std::fabs(next - state.brightness) > 0.002f)
            {
                state.brightness = next;
                hw_changed       = true;
            }
        }
    }

    /* 4) K4: dim-test preview scalar */
    if (MovedBeyondDeadband(kPotMiddleRight, phys[kPotMiddleRight]))
    {
        const float prev = pot_dim.stored;
        UpdateCatch(pot_dim, phys[kPotMiddleRight]);
        if (pot_dim.caught && pot_dim.stored != prev)
        {
            const float next = NormToRange(pot_dim.stored,
                                           kMinDimTest, kMaxDimTest);
            if (std::fabs(next - state.dim_test) > 0.002f)
            {
                state.dim_test = next;
                hw_changed     = true;
            }
        }
    }

    if (hw_changed)
        state.hw_rev++;
}

/* ── LED rendering ─────────────────────────────────────────────────────── */

static void FillWholeRing(uint8_t pot_idx, const LedPanel::Rgb& raw_color)
{
    const LedPanel::Rgb scaled = hw.leds.ScaleGlobal(raw_color);
    for (uint8_t i = 0; i < kLedsPerRing; i++)
        hw.leds.SetRingByOffset(pot_idx, i, scaled);
}

static void RenderFullMatch()
{
    const LedPanel::Rgb shown = LedPanel::Scale(state.ActiveColor(), state.dim_test);
    for (uint8_t p = 0; p < kNumPots; p++)
        FillWholeRing(p, shown);

    const LedPanel::Rgb btn_c = hw.leds.ScaleGlobal(shown);
    for (uint8_t b = 0; b < kNumButtons; b++)
        hw.leds.SetButtonPair(b, btn_c);
}

static void RenderMetersAndDim(uint32_t t_ms)
{
    const ArcGeometry& geo = hw.Arc();
    const LedPanel::Rgb active = state.ActiveColor();

    /* Left column (K1/K3/K5): channel level arcs + pot-catch pips */
    LedPanel::Rgb ch_colors[3];
    if (state.color_mode == kModeRgb)
    {
        ch_colors[0] = {0xFF, 0x00, 0x00}; /* Red   */
        ch_colors[1] = {0x00, 0xFF, 0x00}; /* Green */
        ch_colors[2] = {0x00, 0x00, 0xFF}; /* Blue  */
    }
    else
    {
        ch_colors[0] = LedPanel::Hsv(hsv_cur[0], 1.0f, 1.0f); /* Hue   */
        ch_colors[1] = LedPanel::Hsv(hsv_cur[0], 0.85f, 1.0f);/* Sat   */
        ch_colors[2] = {0xFF, 0xFF, 0xFF};                    /* Val   */
    }

    for (uint8_t ch = 0; ch < 3u; ch++)
    {
        RingFrame f;
        f.Begin(geo);
        FillDesc fill;
        fill.color = ch_colors[ch];
        f.Base(fill, pot_ch[ch].stored, t_ms);
        f.Emit(hw.leds, kChannelPots[ch], pot_ch[ch], {0xFF, 0xFF, 0xFF});
    }

    /* Right column:
     *   K2: active color at 100% (global brightness only)
     *   K4: active color at K4 dim_test scalar
     *   K6: 13-LED brightness ramp (100% → 8%) around the arc */
    FillWholeRing(kPotTopRight, active);
    FillWholeRing(kPotMiddleRight, LedPanel::Scale(active, state.dim_test));

    for (uint8_t k = 0; k < geo.arc_leds; k++)
    {
        const float frac = static_cast<float>(k + 1u)
                         / static_cast<float>(geo.arc_leds);
        const float hour = geo.start_hour + static_cast<float>(k) * geo.step_hours;
        hw.leds.SetRingByHour(kPotBottomRight, hour,
                              hw.leds.ScaleGlobal(LedPanel::Scale(active, frac)));
    }
    /* Show catch pips on right-column pots if uncaught */
    DrawCatchPip(hw.leds, kPotTopRight,    pot_bright, geo, {0xFF, 0xFF, 0xFF});
    DrawCatchPip(hw.leds, kPotMiddleRight, pot_dim,    geo, {0xFF, 0xFF, 0xFF});
    DrawCatchPip(hw.leds, kPotBottomRight, pot_fine,   geo, {0xFF, 0xFF, 0xFF});

    /* Button indicators:
     *   B1 = active swatch color
     *   B2 = RGB (warm white) vs HSV (violet)
     *   B3 = Meters mode indicator (cyan) */
    hw.leds.SetButtonPair(kButtonB1, hw.leds.ScaleGlobal(active));
    const LedPanel::Rgb mode_c = (state.color_mode == kModeRgb)
                                     ? LedPanel::Rgb{0xFF, 0xD8, 0xB0}
                                     : LedPanel::Rgb{0xB0, 0x40, 0xFF};
    hw.leds.SetButtonPair(kButtonB2, hw.leds.ScaleGlobal(mode_c));
    hw.leds.SetButtonPair(kButtonB3, hw.leds.ScaleGlobal({0x00, 0xD0, 0xFF}));
}

static void RenderPaletteHarmony()
{
    const ArcGeometry& geo  = hw.Arc();
    const uint8_t      bank = static_cast<uint8_t>((state.active_idx / kNumPots) * kNumPots);

    for (uint8_t p = 0; p < kNumPots; p++)
    {
        const uint8_t idx = static_cast<uint8_t>(bank + p);
        if (idx >= state.count)
            continue;

        const LedPanel::Rgb shown = LedPanel::Scale(state.rgb[idx], state.dim_test);
        if (idx == state.active_idx)
        {
            /* Selected swatch fills all 16 LEDs around its ring */
            FillWholeRing(p, shown);
        }
        else
        {
            /* Other swatches fill the 13-LED arc (bottom gap marks unselected) */
            const LedPanel::Rgb scaled = hw.leds.ScaleGlobal(shown);
            for (uint8_t k = 0; k < geo.arc_leds; k++)
            {
                const float hour = geo.start_hour
                                 + static_cast<float>(k) * geo.step_hours;
                hw.leds.SetRingByHour(p, hour, scaled);
            }
        }
    }

    const LedPanel::Rgb active_btn =
        hw.leds.ScaleGlobal(LedPanel::Scale(state.ActiveColor(), state.dim_test));
    for (uint8_t b = 0; b < kNumButtons; b++)
        hw.leds.SetButtonPair(b, active_btn);
}

static void Render(uint32_t t_ms)
{
    hw.leds.SetBrightness(state.brightness);
    hw.leds.Clear();

    switch (state.preview_mode)
    {
        case kPreviewMeters:  RenderMetersAndDim(t_ms); break;
        case kPreviewHarmony: RenderPaletteHarmony();   break;
        case kPreviewMatch:
        default:              RenderFullMatch();        break;
    }

    hw.leds.Show();
}

/* ── Main ──────────────────────────────────────────────────────────────── */

int main()
{
    hw.Init();

    /* Register CalState with Presets using read-only FlashOps (never writes
     * QSPI flash) and start HostLink CDC on the front-panel USB-C port. */
    presets.Manage(state);
    presets.Init(kReadOnlyFlashOps, kPresetFlashBase);
    host.Product("Alchemy Lab");
    host.Start();

    /* Warm up ADC samples before latching initial pot-catch positions. */
    for (uint8_t i = 0; i < 8u; i++)
    {
        hw.ProcessAllControls();
        daisy::System::Delay(2u);
    }

    float phys[kNumPots] = {};
    SamplePhys(phys);
    SyncAllPotsFromState(phys);

    uint32_t last_render_ms = daisy::System::GetNow();
    Render(last_render_ms);

    for (;;)
    {
        const uint32_t now_ms = daisy::System::GetNow();

        hw.ProcessAllControls();
        host.Poll(now_ms);

        SamplePhys(phys);

        if (state.host_dirty)
        {
            state.host_dirty = false;
            SyncAllPotsFromState(phys);
        }

        PollButtons(now_ms, phys);
        UpdatePots(phys);

        if (static_cast<uint32_t>(now_ms - last_render_ms) >= kFrameMs)
        {
            last_render_ms = now_ms;
            if (!hw.leds.Busy())
                Render(now_ms);
        }

        daisy::System::Delay(1u);
    }
}
