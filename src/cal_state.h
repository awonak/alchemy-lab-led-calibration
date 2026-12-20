/**
 * @file cal_state.h
 * @brief Shared HostLink-serializable LED calibration state.
 *
 * Binary wire layout (112 bytes, little-endian):
 *   [0..3]    u32  hw_rev        monotonic counter bumped on hardware edits only
 *   [4]       u8   count         active palette size (1..32)
 *   [5]       u8   active_idx    selected swatch index (0..count-1)
 *   [6]       u8   color_mode    0 = RGB, 1 = HSV
 *   [7]       u8   preview_mode  0 = Match, 1 = Meters & Dim, 2 = Harmony
 *   [8..11]   f32  brightness    global LedPanel brightness (0.05..1.0)
 *   [12..15]  f32  dim_test      dim-test preview scalar (0.05..1.0)
 *   [16..111] u8   rgb[32][3]    calibrated 8-bit RGB per swatch
 */

#pragma once

#include <cmath>
#include <cstdint>
#include <cstring>

#include "alchemy/host_link/component_writer.h"
#include "alchemy/led/panel.h"
#include "alchemy/surface/serializable.h"

namespace ledcal {

constexpr uint8_t  kMaxColors       = 32u;
constexpr uint8_t  kDefaultCount    = 8u;
constexpr float    kMinBrightness   = 0.05f;
constexpr float    kMaxBrightness   = 1.00f;
constexpr float    kDefaultBright   = 0.30f;
constexpr float    kMinDimTest      = 0.05f;
constexpr float    kMaxDimTest      = 1.00f;
constexpr uint32_t kCalSchemaHash   = 0x4C434131u; /* 'LCA1' */

enum ColorMode : uint8_t
{
    kModeRgb = 0u,
    kModeHsv = 1u,
};

enum PreviewMode : uint8_t
{
    kPreviewMatch   = 0u,
    kPreviewMeters  = 1u,
    kPreviewHarmony = 2u,
    kPreviewCount   = 3u,
};

struct CalState : public alchemy::Serializable
{
    uint32_t                 hw_rev       = 0u;
    uint8_t                  count        = kDefaultCount;
    uint8_t                  active_idx   = 0u;
    uint8_t                  color_mode   = kModeRgb;
    uint8_t                  preview_mode = kPreviewMatch;
    float                    brightness   = kDefaultBright;
    float                    dim_test     = 1.0f;
    alchemy::LedPanel::Rgb   rgb[kMaxColors] = {};

    /* Set true by Deserialize() so the main loop re-arms pot catch. */
    bool host_dirty = false;

    CalState()
    {
        static constexpr alchemy::LedPanel::Rgb kStarter[kDefaultCount] = {
            {0xFF, 0xFF, 0xFF}, /* White   */
            {0xFF, 0x00, 0x00}, /* Red     */
            {0xFF, 0x80, 0x00}, /* Amber   */
            {0xFF, 0xE0, 0x00}, /* Yellow  */
            {0x00, 0xFF, 0x40}, /* Green   */
            {0x00, 0xC8, 0xFF}, /* Cyan    */
            {0x20, 0x60, 0xFF}, /* Blue    */
            {0xFF, 0x00, 0xC0}, /* Magenta */
        };
        for (uint8_t i = 0; i < kDefaultCount; i++)
            rgb[i] = kStarter[i];
        for (uint8_t i = kDefaultCount; i < kMaxColors; i++)
            rgb[i] = {0x80, 0x80, 0x80};
    }

    alchemy::LedPanel::Rgb& ActiveColor()
    {
        return rgb[active_idx < kMaxColors ? active_idx : 0u];
    }

    const alchemy::LedPanel::Rgb& ActiveColor() const
    {
        return rgb[active_idx < kMaxColors ? active_idx : 0u];
    }

    /* ── Serializable ───────────────────────────────────────────────── */

    size_t SerializedSize() const override
    {
        return 16u + static_cast<size_t>(kMaxColors) * 3u;
    }

    void Serialize(uint8_t* out) const override
    {
        std::memcpy(out + 0,  &hw_rev,     4u);
        out[4] = count;
        out[5] = active_idx;
        out[6] = color_mode;
        out[7] = preview_mode;
        std::memcpy(out + 8,  &brightness, 4u);
        std::memcpy(out + 12, &dim_test,   4u);
        for (uint8_t i = 0; i < kMaxColors; i++)
        {
            out[16u + i * 3u + 0u] = rgb[i].r;
            out[16u + i * 3u + 1u] = rgb[i].g;
            out[16u + i * 3u + 2u] = rgb[i].b;
        }
    }

    bool Deserialize(const uint8_t* in) override
    {
        /* Deliberately keep firmware's own hw_rev so only physical edits
         * advance it — the web app uses hw_rev to tell hardware changes
         * apart from its own live pushes. */
        uint8_t next_count   = in[4];
        uint8_t next_active  = in[5];
        uint8_t next_cmode   = in[6];
        uint8_t next_pmode   = in[7];

        float next_bright = kDefaultBright;
        float next_dim    = 1.0f;
        std::memcpy(&next_bright, in + 8,  4u);
        std::memcpy(&next_dim,    in + 12, 4u);

        if (next_count < 1u)          next_count = 1u;
        if (next_count > kMaxColors)  next_count = kMaxColors;
        if (next_active >= next_count) next_active = static_cast<uint8_t>(next_count - 1u);
        if (next_cmode > kModeHsv)    next_cmode = kModeRgb;
        if (next_pmode >= kPreviewCount) next_pmode = kPreviewMatch;

        if (!std::isfinite(next_bright)) next_bright = kDefaultBright;
        if (next_bright < kMinBrightness) next_bright = kMinBrightness;
        if (next_bright > kMaxBrightness) next_bright = kMaxBrightness;

        if (!std::isfinite(next_dim)) next_dim = 1.0f;
        if (next_dim < kMinDimTest)   next_dim = kMinDimTest;
        if (next_dim > kMaxDimTest)   next_dim = kMaxDimTest;

        count        = next_count;
        active_idx   = next_active;
        color_mode   = next_cmode;
        preview_mode = next_pmode;
        brightness   = next_bright;
        dim_test     = next_dim;

        for (uint8_t i = 0; i < kMaxColors; i++)
        {
            rgb[i].r = in[16u + i * 3u + 0u];
            rgb[i].g = in[16u + i * 3u + 1u];
            rgb[i].b = in[16u + i * 3u + 2u];
        }

        host_dirty = true;
        return true;
    }

    uint32_t SchemaHash() const override { return kCalSchemaHash; }

    bool Describe(alchemy::hostlink::ComponentWriter& w) const override
    {
        w.Ident("led_cal")
         .Kind("led_calibration")
         .Label("LED Calibration");
        bool ok = w.MetaUInt("maxColors", kMaxColors);
        ok &= w.Meta("layout",
                     "{\"hwRevOff\":0,\"countOff\":4,\"activeOff\":5,"
                     "\"colorModeOff\":6,\"previewModeOff\":7,"
                     "\"brightnessOff\":8,\"dimTestOff\":12,\"rgbOff\":16}");
        ok &= w.Field("cal.brightness", "Brightness", 8u,
                      alchemy::hostlink::FieldType::F32, kDefaultBright,
                      "{\"kind\":\"brightness\",\"lo\":0.05,\"hi\":1}");
        ok &= w.Field("cal.dim", "Dim Test", 12u,
                      alchemy::hostlink::FieldType::F32, 1.0f,
                      "{\"kind\":\"linear\",\"lo\":0.05,\"hi\":1}");
        return ok;
    }
};

} // namespace ledcal
