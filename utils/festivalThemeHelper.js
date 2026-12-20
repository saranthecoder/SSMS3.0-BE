/**
 * Festival Theme presets (28 annual Indian & global festivals) + lifecycle helpers.
 * Dates default to a 7-day festival week window in IST centered around the festival date.
 */

const buildSlug = (name = '') => String(name || '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 64) || `festival-${Date.now()}`;

const hexToRgba = (hex = '#9333ea', alpha = 0.45) => {
  const clean = String(hex || '').replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return `rgba(147, 51, 234, ${alpha})`;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
};

/**
 * Returns default IST 7-day week window (start = date - 3 days 00:00 IST, end = date + 3 days 23:59:59 IST).
 */
const buildFestivalWeekWindow = (year, month1Based, day, durationDays = 7) => {
  const pad = (n) => String(n).padStart(2, '0');
  const center = new Date(`${year}-${pad(month1Based)}-${pad(day)}T12:00:00+05:30`);
  const before = Math.floor((durationDays - 1) / 2);
  const after = durationDays - 1 - before;
  const start = new Date(center.getTime() - before * 24 * 3600 * 1000);
  const end = new Date(center.getTime() + after * 24 * 3600 * 1000);
  const fmt = (d) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  return {
    startDate: new Date(`${fmt(start)}T00:00:00+05:30`),
    endDate: new Date(`${fmt(end)}T23:59:59+05:30`)
  };
};

const RAW_FESTIVAL_PRESETS = [
  // January
  { monthLabel: 'January', dayLabel: 'Jan 1', m: 1, d: 1, name: "New Year's Spark", bannerLabel: "New Year's Day Festival Week", rarity: 'Legendary', primary: '#6366f1', accent: '#facc15', tint: '#eef2ff', price: 6000, desc: 'Midnight indigo & champagne gold celebrating the new year.' },
  { monthLabel: 'January', dayLabel: 'Jan 13', m: 1, d: 13, name: 'Lohri Bonfire Glow', bannerLabel: 'Lohri Harvest Week', rarity: 'Epic', primary: '#ea580c', accent: '#fbbf24', tint: '#fff7ed', price: 4000, desc: 'Warm bonfire ember orange & golden harvest glow.' },
  { monthLabel: 'January', dayLabel: 'Jan 14', m: 1, d: 14, name: 'Makar Sankranti Kite', bannerLabel: 'Makar Sankranti Week', rarity: 'Epic', primary: '#0284c7', accent: '#f59e0b', tint: '#f0f9ff', price: 4000, desc: 'Crisp winter sky blue & sunlit marigold gold.' },
  { monthLabel: 'January', dayLabel: 'Jan 15', m: 1, d: 15, name: 'Pongal Harvest Gold', bannerLabel: 'Pongal & Guru Gobind Singh Jayanti Week', rarity: 'Legendary', primary: '#d97706', accent: '#10b981', tint: '#fffbeb', price: 5500, desc: 'Turmeric gold & fresh sugarcane emerald.' },
  { monthLabel: 'January', dayLabel: 'Jan 26', m: 1, d: 26, name: 'Republic Tricolor Pride', bannerLabel: 'Republic Day Week', rarity: 'Legendary', primary: '#f97316', accent: '#16a34a', tint: '#fff7ed', price: 5000, desc: 'Proud saffron & emerald honoring India’s Republic Day.' },

  // February
  { monthLabel: 'February', dayLabel: 'Feb 11', m: 2, d: 11, name: 'Vasant Panchami Gold', bannerLabel: 'Saraswati Puja Week', rarity: 'Epic', primary: '#eab308', accent: '#ffffff', tint: '#fefce8', price: 4500, desc: 'Radiant mustard blossom yellow & pure ivory.' },

  // March
  { monthLabel: 'March', dayLabel: 'Mar 6', m: 3, d: 6, name: 'Maha Shivaratri Cosmic', bannerLabel: 'Maha Shivaratri Week', rarity: 'Mythic', primary: '#4f46e5', accent: '#38bdf8', tint: '#eef2ff', price: 7500, desc: 'Deep celestial indigo & sacred moonlit cyan aura.' },
  { monthLabel: 'March', dayLabel: 'Mar 10', m: 3, d: 10, name: 'Eid-ul-Fitr Crescent', bannerLabel: 'Eid Mubarak Week', rarity: 'Legendary', primary: '#059669', accent: '#fbbf24', tint: '#ecfdf5', price: 6000, desc: 'Royal crescent emerald & luminous lantern gold.' },
  { monthLabel: 'March', dayLabel: 'Mar 22', m: 3, d: 22, name: 'Holi Color Splash', bannerLabel: 'Holi Festival of Colors Week', rarity: 'Mythic', primary: '#ec4899', accent: '#22d3ee', tint: '#fdf2f8', price: 7000, desc: 'Vibrant gulal magenta & electric turquoise splash.' },
  { monthLabel: 'March', dayLabel: 'Mar 26', m: 3, d: 26, name: 'Good Friday Grace', bannerLabel: 'Good Friday Reflection Week', rarity: 'Rare', primary: '#6d28d9', accent: '#cbd5e1', tint: '#f5f3ff', price: 3000, desc: 'Serene royal plum & peaceful silver.' },
  { monthLabel: 'March', dayLabel: 'Mar 28', m: 3, d: 28, name: 'Easter Spring Bloom', bannerLabel: 'Easter Sunday Week', rarity: 'Epic', primary: '#14b8a6', accent: '#f472b6', tint: '#f0fdfa', price: 4000, desc: 'Fresh spring teal & pastel petal rose.' },

  // April
  { monthLabel: 'April', dayLabel: 'Apr 7', m: 4, d: 7, name: 'Chaitra Navratri Royal', bannerLabel: 'Gudi Padwa & Navratri Week', rarity: 'Epic', primary: '#e11d48', accent: '#f59e0b', tint: '#fff1f2', price: 4500, desc: 'Festive vermilion rose & auspicious gold.' },
  { monthLabel: 'April', dayLabel: 'Apr 14', m: 4, d: 14, name: 'Baisakhi Golden Field', bannerLabel: 'Baisakhi & Ambedkar Jayanti Week', rarity: 'Epic', primary: '#ca8a04', accent: '#2563eb', tint: '#fefce8', price: 4500, desc: 'Golden wheat fields & dignified royal blue.' },
  { monthLabel: 'April', dayLabel: 'Apr 15', m: 4, d: 15, name: 'Ram Navami Saffron', bannerLabel: 'Ram Navami Week', rarity: 'Legendary', primary: '#ea580c', accent: '#fde047', tint: '#fff7ed', price: 5500, desc: 'Sacred saffron sunrise & gleaming temple gold.' },
  { monthLabel: 'April', dayLabel: 'Apr 19', m: 4, d: 19, name: 'Mahavir Jayanti Peace', bannerLabel: 'Mahavir Jayanti Week', rarity: 'Rare', primary: '#0d9488', accent: '#fef08a', tint: '#f0fdfa', price: 3000, desc: 'Tranquil lotus teal & gentle gold light.' },

  // May
  { monthLabel: 'May', dayLabel: 'May 20', m: 5, d: 20, name: 'Buddha Purnima Serenity', bannerLabel: 'Buddha Purnima Week', rarity: 'Epic', primary: '#d97706', accent: '#38bdf8', tint: '#fffbeb', price: 4500, desc: 'Golden lotus warmth & tranquil sky calm.' },

  // July
  { monthLabel: 'July', dayLabel: 'Jul 5', m: 7, d: 5, name: 'Rath Yatra Crimson', bannerLabel: 'Rath Yatra Festival Week', rarity: 'Legendary', primary: '#dc2626', accent: '#facc15', tint: '#fef2f2', price: 5500, desc: 'Grand chariot crimson & celebratory marigold gold.' },
  { monthLabel: 'July', dayLabel: 'Jul 18', m: 7, d: 18, name: 'Guru Purnima Aura', bannerLabel: 'Guru Purnima Week', rarity: 'Epic', primary: '#7c3aed', accent: '#fbbf24', tint: '#f5f3ff', price: 4500, desc: 'Wisdom violet & full-moon golden radiance.' },

  // August
  { monthLabel: 'August', dayLabel: 'Aug 15', m: 8, d: 15, name: 'Independence Glory', bannerLabel: 'Independence Day Week', rarity: 'Legendary', primary: '#16a34a', accent: '#f97316', tint: '#f0fdf4', price: 5500, desc: 'Heritage emerald & radiant saffron pride.' },
  { monthLabel: 'August', dayLabel: 'Aug 17', m: 8, d: 17, name: 'Raksha Bandhan Silk', bannerLabel: 'Raksha Bandhan Week', rarity: 'Epic', primary: '#db2777', accent: '#f59e0b', tint: '#fdf2f8', price: 4500, desc: 'Silk thread magenta & golden zari shimmer.' },
  { monthLabel: 'August', dayLabel: 'Aug 24–25', m: 8, d: 24, name: 'Janmashtami Peacock', bannerLabel: 'Krishna Janmashtami Week', rarity: 'Mythic', primary: '#0284c7', accent: '#a855f7', tint: '#f0f9ff', price: 7000, desc: 'Peacock feather sapphire & mystic flute violet.' },

  // September / October
  { monthLabel: 'October', dayLabel: 'Sep 30', m: 9, d: 30, name: 'Sharad Navratri Garba', bannerLabel: 'Sharad Navratri Week', rarity: 'Legendary', primary: '#c026d3', accent: '#f59e0b', tint: '#fdf4ff', price: 6000, desc: 'Electric garba fuchsia & mirror-work gold.' },
  { monthLabel: 'October', dayLabel: 'Oct 9', m: 10, d: 9, name: 'Dussehra Victory Gold', bannerLabel: 'Vijayadashami Week', rarity: 'Legendary', primary: '#b91c1c', accent: '#f59e0b', tint: '#fef2f2', price: 5500, desc: 'Triumphant royal crimson & victory gold.' },
  { monthLabel: 'October', dayLabel: 'Oct 18', m: 10, d: 18, name: 'Karwa Chauth Moon', bannerLabel: 'Karwa Chauth Week', rarity: 'Epic', primary: '#be123c', accent: '#fde047', tint: '#fff1f2', price: 4500, desc: 'Bridal ruby rose & silver-gold moonlight.' },
  { monthLabel: 'October', dayLabel: 'Oct 29', m: 10, d: 29, name: 'Diwali Purple Gold', bannerLabel: 'Diwali Festival of Lights Week', rarity: 'Mythic', primary: '#9333ea', accent: '#facc15', tint: '#faf5ff', price: 8500, desc: 'Signature royal purple & gleaming diya gold.' },

  // November
  { monthLabel: 'November', dayLabel: 'Nov 4–5', m: 11, d: 4, name: 'Chhath Puja Sunrise', bannerLabel: 'Chhath Puja Week', rarity: 'Epic', primary: '#f59e0b', accent: '#e11d48', tint: '#fffbeb', price: 4500, desc: 'Riverbank sunrise amber & vermilion glow.' },
  { monthLabel: 'November', dayLabel: 'Nov 14', m: 11, d: 14, name: 'Guru Nanak Radiant', bannerLabel: 'Guru Nanak Jayanti Week', rarity: 'Legendary', primary: '#0369a1', accent: '#fbbf24', tint: '#f0f9ff', price: 5500, desc: 'Harmandir sapphire & golden dome illumination.' },

  // December
  { monthLabel: 'December', dayLabel: 'Dec 25', m: 12, d: 25, name: 'Christmas Ruby Frost', bannerLabel: 'Christmas Holiday Week', rarity: 'Mythic', primary: '#dc2626', accent: '#10b981', tint: '#fef2f2', price: 7500, desc: 'Velvet Santa crimson, pine emerald & snow shimmer.' }
];

const getFestivalThemePresets = (year = new Date().getFullYear()) => (
  RAW_FESTIVAL_PRESETS.map((p, idx) => {
    const { startDate, endDate } = buildFestivalWeekWindow(year, p.m, p.d, 7);
    return {
      name: p.name,
      slug: buildSlug(p.name),
      monthLabel: p.monthLabel,
      festivalDateLabel: p.dayLabel,
      description: p.desc,
      bannerLabel: p.bannerLabel,
      rarity: p.rarity,
      palette: {
        primary: p.primary,
        accent: p.accent,
        surfaceTint: p.tint,
        glow: hexToRgba(p.primary, 0.45)
      },
      startDate,
      endDate,
      status: 'draft',
      postFestivalMode: 'paid',
      postFestivalPrice: p.price,
      sortOrder: idx + 1,
      isPreset: true
    };
  })
);

const isFestivalThemeWindowActive = (theme, now = new Date()) => {
  if (!theme || theme.status !== 'active') return false;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (theme.startDate && nowMs < new Date(theme.startDate).getTime()) return false;
  if (theme.endDate && nowMs > new Date(theme.endDate).getTime()) return false;
  return true;
};

const buildShopItemPayloadFromFestivalTheme = (theme) => {
  const isFree = theme.postFestivalMode === 'free';
  return {
    name: theme.name,
    category: 'theme',
    rarity: theme.rarity || 'Epic',
    cost: isFree ? 0 : Math.max(0, Number(theme.postFestivalPrice) || 0),
    isPurchasable: true,
    value: theme.slug,
    description: theme.description || `${theme.bannerLabel || theme.name} — Festival Edition Theme`,
    isLimited: false,
    availableUntil: null,
    isActive: true,
    sortOrder: 900 + (Number(theme.sortOrder) || 0),
    themeConfig: {
      primary: theme.palette?.primary || '#9333ea',
      accent: theme.palette?.accent || '#f59e0b',
      surfaceTint: theme.palette?.surfaceTint || '#faf5ff',
      glow: theme.palette?.glow || hexToRgba(theme.palette?.primary || '#9333ea', 0.45),
      festivalThemeId: theme._id || null,
      isFestivalEdition: true
    }
  };
};

module.exports = {
  buildSlug,
  hexToRgba,
  buildFestivalWeekWindow,
  RAW_FESTIVAL_PRESETS,
  getFestivalThemePresets,
  isFestivalThemeWindowActive,
  buildShopItemPayloadFromFestivalTheme
};
