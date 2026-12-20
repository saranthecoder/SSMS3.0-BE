const FestivalTheme = require('../models/FestivalTheme');
const ShopItem = require('../models/ShopItem');
const {
  buildSlug,
  hexToRgba,
  getFestivalThemePresets,
  isFestivalThemeWindowActive,
  buildShopItemPayloadFromFestivalTheme
} = require('../utils/festivalThemeHelper');

const broadcastFestivalThemeUpdate = (payload = {}) => {
  try {
    const socketHandlers = require('../socketHandlers');
    socketHandlers.broadcastToAll('festival-theme-updated', payload);
  } catch (err) {
    console.warn('[FestivalTheme] broadcast warning:', err.message);
  }
};

/**
 * Ensures any expired active festival theme is moved to 'ended' and upserted into ShopItem (Themes).
 */
const reconcileExpiredFestivalThemes = async (now = new Date()) => {
  const expired = await FestivalTheme.find({
    status: 'active',
    endDate: { $ne: null, $lt: now }
  });
  let transitioned = 0;
  for (const theme of expired) {
    await publishThemeToStore(theme, now);
    transitioned += 1;
  }
  if (transitioned > 0) {
    broadcastFestivalThemeUpdate({ action: 'expired', count: transitioned });
  }
  return transitioned;
};

const publishThemeToStore = async (theme, now = new Date()) => {
  const payload = buildShopItemPayloadFromFestivalTheme(theme);
  let shopItem = null;
  if (theme.shopItemId) {
    shopItem = await ShopItem.findByIdAndUpdate(
      theme.shopItemId,
      { $set: payload },
      { new: true }
    );
  }
  if (!shopItem) {
    shopItem = await ShopItem.findOneAndUpdate(
      { category: 'theme', value: theme.slug },
      { $set: payload },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  }
  theme.status = 'ended';
  theme.endedAt = now;
  theme.shopItemId = shopItem._id;
  await theme.save();
  return shopItem;
};

const ensureFestivalPresetsSeeded = async (year = new Date().getFullYear()) => {
  const existing = await FestivalTheme.find({}).select('slug').lean();
  const existingSlugs = new Set(existing.map((e) => e.slug));
  const presets = getFestivalThemePresets(year);
  const toInsert = presets.filter((p) => !existingSlugs.has(p.slug));
  if (toInsert.length > 0) {
    await FestivalTheme.insertMany(toInsert, { ordered: false });
  }
  return toInsert.length;
};

// @desc    Get currently active festival theme (public for authenticated users)
// @route   GET /api/festival-themes/active
const getActiveFestivalTheme = async (req, res) => {
  try {
    const now = new Date();
    await reconcileExpiredFestivalThemes(now);

    const active = await FestivalTheme.findOne({ status: 'active' })
      .sort({ releasedAt: -1, updatedAt: -1 })
      .lean();

    if (!active || !isFestivalThemeWindowActive(active, now)) {
      return res.json({ activeTheme: null });
    }
    res.json({ activeTheme: active });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all custom theme configs published in Shop -> Themes
// @route   GET /api/festival-themes/store-configs
const getStoreThemeConfigs = async (req, res) => {
  try {
    const items = await ShopItem.find({
      category: 'theme',
      isActive: true,
      'themeConfig.primary': { $ne: '' }
    })
      .select('name value rarity cost themeConfig')
      .lean();
    res.json({ themes: items });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    List all festival themes for Admin Studio (auto-seeds 28 presets if empty)
// @route   GET /api/festival-themes
const listFestivalThemes = async (req, res) => {
  try {
    const now = new Date();
    await reconcileExpiredFestivalThemes(now);
    const totalCount = await FestivalTheme.countDocuments();
    if (totalCount === 0) {
      await ensureFestivalPresetsSeeded(now.getFullYear());
    }
    const themes = await FestivalTheme.find({})
      .populate('shopItemId', 'cost isActive value rarity')
      .sort({ sortOrder: 1, createdAt: 1 })
      .lean();
    res.json({ themes });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Seed all 28 festival theme presets (idempotent)
// @route   POST /api/festival-themes/seed-presets
const seedFestivalThemesEndpoint = async (req, res) => {
  try {
    const year = Number(req.body?.year) || new Date().getFullYear();
    const inserted = await ensureFestivalPresetsSeeded(year);
    const themes = await FestivalTheme.find({})
      .populate('shopItemId', 'cost isActive value rarity')
      .sort({ sortOrder: 1, createdAt: 1 })
      .lean();
    res.json({ message: `Added ${inserted} new festival theme(s).`, inserted, themes });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Create a custom festival theme
// @route   POST /api/festival-themes
const createFestivalTheme = async (req, res) => {
  try {
    const {
      name,
      monthLabel = '',
      festivalDateLabel = '',
      description = '',
      bannerLabel = '',
      rarity = 'Epic',
      palette = {},
      startDate = null,
      endDate = null,
      postFestivalMode = 'paid',
      postFestivalPrice = 5000
    } = req.body || {};

    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Theme name is required.' });
    }
    const primary = String(palette.primary || '#9333ea').trim();
    const accent = String(palette.accent || '#f59e0b').trim();
    const baseSlug = buildSlug(name);
    const existingSlug = await FestivalTheme.findOne({ slug: baseSlug }).lean();
    const slug = existingSlug ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug;

    const theme = await FestivalTheme.create({
      name: String(name).trim(),
      slug,
      monthLabel: String(monthLabel || '').trim(),
      festivalDateLabel: String(festivalDateLabel || '').trim(),
      description: String(description || '').trim(),
      bannerLabel: String(bannerLabel || name).trim(),
      rarity,
      palette: {
        primary,
        accent,
        surfaceTint: String(palette.surfaceTint || '#faf5ff').trim(),
        glow: String(palette.glow || hexToRgba(primary, 0.45)).trim()
      },
      startDate: startDate ? new Date(startDate) : null,
      endDate: endDate ? new Date(endDate) : null,
      status: 'draft',
      postFestivalMode: postFestivalMode === 'free' ? 'free' : 'paid',
      postFestivalPrice: postFestivalMode === 'free' ? 0 : Math.max(0, Number(postFestivalPrice) || 0),
      sortOrder: 99,
      isPreset: false,
      createdBy: req.user?._id || null
    });

    res.status(201).json(theme);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update festival theme (colors, schedule, post-festival mode/price)
// @route   PUT /api/festival-themes/:id
const updateFestivalTheme = async (req, res) => {
  try {
    const theme = await FestivalTheme.findById(req.params.id);
    if (!theme) return res.status(404).json({ message: 'Festival theme not found.' });

    const {
      name,
      monthLabel,
      festivalDateLabel,
      description,
      bannerLabel,
      rarity,
      palette,
      startDate,
      endDate,
      postFestivalMode,
      postFestivalPrice
    } = req.body || {};

    if (name !== undefined && String(name).trim()) theme.name = String(name).trim();
    if (monthLabel !== undefined) theme.monthLabel = String(monthLabel).trim();
    if (festivalDateLabel !== undefined) theme.festivalDateLabel = String(festivalDateLabel).trim();
    if (description !== undefined) theme.description = String(description).trim();
    if (bannerLabel !== undefined) theme.bannerLabel = String(bannerLabel).trim();
    if (rarity !== undefined) theme.rarity = rarity;
    if (palette && typeof palette === 'object') {
      const nextPrimary = String(palette.primary || theme.palette?.primary || '#9333ea').trim();
      theme.palette = {
        primary: nextPrimary,
        accent: String(palette.accent || theme.palette?.accent || '#f59e0b').trim(),
        surfaceTint: String(palette.surfaceTint || theme.palette?.surfaceTint || '#faf5ff').trim(),
        glow: String(palette.glow || hexToRgba(nextPrimary, 0.45)).trim()
      };
    }
    if (startDate !== undefined) theme.startDate = startDate ? new Date(startDate) : null;
    if (endDate !== undefined) theme.endDate = endDate ? new Date(endDate) : null;
    if (postFestivalMode !== undefined) {
      theme.postFestivalMode = postFestivalMode === 'free' ? 'free' : 'paid';
    }
    if (postFestivalPrice !== undefined) {
      theme.postFestivalPrice = Math.max(0, Number(postFestivalPrice) || 0);
    }
    if (theme.postFestivalMode === 'free') {
      theme.postFestivalPrice = 0;
    }

    await theme.save();

    // Keep linked ShopItem synced if already published to Theme Store
    if (theme.shopItemId) {
      const shopPayload = buildShopItemPayloadFromFestivalTheme(theme);
      await ShopItem.findByIdAndUpdate(theme.shopItemId, { $set: shopPayload });
    }
    if (theme.status === 'active') {
      broadcastFestivalThemeUpdate({ action: 'updated', activeTheme: theme });
    }

    res.json(theme);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Immediately release a theme for its Festival Week (free globally)
// @route   POST /api/festival-themes/:id/release
const releaseFestivalTheme = async (req, res) => {
  try {
    const theme = await FestivalTheme.findById(req.params.id);
    if (!theme) return res.status(404).json({ message: 'Festival theme not found.' });

    const now = new Date();
    const durationDays = Math.min(30, Math.max(1, Number(req.body?.durationDays) || 7));
    const endDate = req.body?.endDate
      ? new Date(req.body.endDate)
      : new Date(now.getTime() + durationDays * 24 * 3600 * 1000);

    // End any currently active festival theme first and move it to the store
    const others = await FestivalTheme.find({ status: 'active', _id: { $ne: theme._id } });
    for (const other of others) {
      await publishThemeToStore(other, now);
    }

    if (req.body?.postFestivalMode) {
      theme.postFestivalMode = req.body.postFestivalMode === 'free' ? 'free' : 'paid';
    }
    if (req.body?.postFestivalPrice !== undefined) {
      theme.postFestivalPrice = theme.postFestivalMode === 'free'
        ? 0
        : Math.max(0, Number(req.body.postFestivalPrice) || 0);
    }

    theme.status = 'active';
    theme.startDate = now;
    theme.endDate = endDate;
    theme.releasedAt = now;
    theme.endedAt = null;
    await theme.save();

    broadcastFestivalThemeUpdate({ action: 'released', activeTheme: theme });
    res.json({ message: `"${theme.name}" is now LIVE for Festival Week!`, theme });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    End a Festival Week early and move theme into Theme Store (Paid or Free)
// @route   POST /api/festival-themes/:id/end
const endFestivalTheme = async (req, res) => {
  try {
    const theme = await FestivalTheme.findById(req.params.id);
    if (!theme) return res.status(404).json({ message: 'Festival theme not found.' });

    if (req.body?.postFestivalMode) {
      theme.postFestivalMode = req.body.postFestivalMode === 'free' ? 'free' : 'paid';
    }
    if (req.body?.postFestivalPrice !== undefined) {
      theme.postFestivalPrice = theme.postFestivalMode === 'free'
        ? 0
        : Math.max(0, Number(req.body.postFestivalPrice) || 0);
    }

    const shopItem = await publishThemeToStore(theme, new Date());
    broadcastFestivalThemeUpdate({ action: 'ended', activeTheme: null, endedThemeId: theme._id });

    res.json({
      message: `"${theme.name}" moved to Theme Store (${shopItem.cost === 0 ? 'FREE' : `${shopItem.cost.toLocaleString()} Coins`}).`,
      theme,
      shopItem
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete a draft festival theme
// @route   DELETE /api/festival-themes/:id
const deleteFestivalTheme = async (req, res) => {
  try {
    const theme = await FestivalTheme.findById(req.params.id);
    if (!theme) return res.status(404).json({ message: 'Festival theme not found.' });
    if (theme.status === 'active') {
      return res.status(400).json({ message: 'End the active Festival Week before deleting this theme.' });
    }
    await theme.deleteOne();
    res.json({ message: 'Festival theme deleted.' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  getActiveFestivalTheme,
  getStoreThemeConfigs,
  listFestivalThemes,
  seedFestivalThemesEndpoint,
  createFestivalTheme,
  updateFestivalTheme,
  releaseFestivalTheme,
  endFestivalTheme,
  deleteFestivalTheme,
  ensureFestivalPresetsSeeded,
  reconcileExpiredFestivalThemes
};
