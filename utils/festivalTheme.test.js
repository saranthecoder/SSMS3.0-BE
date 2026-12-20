const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  getFestivalThemePresets,
  isFestivalThemeWindowActive,
  buildShopItemPayloadFromFestivalTheme,
  buildSlug
} = require('./festivalThemeHelper');

describe('Festival Theme Helper & 28 Presets', () => {
  it('generates all 28 unique annual festival theme presets with valid hex palettes', () => {
    const presets = getFestivalThemePresets(2026);
    assert.equal(presets.length, 28);

    const slugs = new Set(presets.map((p) => p.slug));
    assert.equal(slugs.size, 28);

    for (const p of presets) {
      assert.match(p.palette.primary, /^#[0-9a-fA-F]{6}$/);
      assert.match(p.palette.accent, /^#[0-9a-fA-F]{6}$/);
      assert.equal(p.status, 'draft');
      assert.ok(p.startDate instanceof Date);
      assert.ok(p.endDate instanceof Date);
      assert.ok(p.endDate.getTime() > p.startDate.getTime());
    }

    assert.ok(presets.some((p) => p.name.includes('Diwali')));
    assert.ok(presets.some((p) => p.name.includes('Pongal')));
    assert.ok(presets.some((p) => p.name.includes('Holi')));
    assert.ok(presets.some((p) => p.name.includes('Christmas')));
    assert.ok(presets.some((p) => p.name.includes('Eid')));
  });

  it('checks festival week active window accurately', () => {
    const theme = {
      status: 'active',
      startDate: new Date('2026-10-26T00:00:00+05:30'),
      endDate: new Date('2026-11-01T23:59:59+05:30')
    };
    assert.equal(isFestivalThemeWindowActive(theme, new Date('2026-10-25T23:59:00+05:30')), false);
    assert.equal(isFestivalThemeWindowActive(theme, new Date('2026-10-29T12:00:00+05:30')), true);
    assert.equal(isFestivalThemeWindowActive(theme, new Date('2026-11-02T00:01:00+05:30')), false);
    assert.equal(isFestivalThemeWindowActive({ ...theme, status: 'draft' }, new Date('2026-10-29T12:00:00+05:30')), false);
  });

  it('builds Paid and Free ShopItem payloads when moving to Theme Store', () => {
    const paid = buildShopItemPayloadFromFestivalTheme({
      _id: 'abc123',
      name: 'Diwali Purple Gold',
      slug: buildSlug('Diwali Purple Gold'),
      rarity: 'Mythic',
      postFestivalMode: 'paid',
      postFestivalPrice: 8500,
      palette: { primary: '#9333ea', accent: '#facc15', surfaceTint: '#faf5ff', glow: 'rgba(147,51,234,0.45)' }
    });
    assert.equal(paid.category, 'theme');
    assert.equal(paid.cost, 8500);
    assert.equal(paid.themeConfig.isFestivalEdition, true);

    const free = buildShopItemPayloadFromFestivalTheme({
      _id: 'xyz789',
      name: 'Republic Tricolor Pride',
      slug: buildSlug('Republic Tricolor Pride'),
      rarity: 'Legendary',
      postFestivalMode: 'free',
      postFestivalPrice: 5000,
      palette: { primary: '#f97316', accent: '#16a34a' }
    });
    assert.equal(free.cost, 0);
    assert.equal(free.themeConfig.primary, '#f97316');
  });
});
