const mongoose = require('mongoose');

const festivalThemeSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  slug: { type: String, required: true, unique: true, trim: true, lowercase: true },
  monthLabel: { type: String, default: '', trim: true },
  festivalDateLabel: { type: String, default: '', trim: true },
  description: { type: String, default: '' },
  bannerLabel: { type: String, default: '', trim: true },
  rarity: {
    type: String,
    default: 'Epic',
    enum: ['Common', 'Rare', 'Epic', 'Legendary', 'Mythic']
  },
  palette: {
    primary: { type: String, required: true, default: '#9333ea' },
    accent: { type: String, required: true, default: '#f59e0b' },
    surfaceTint: { type: String, default: '#faf5ff' },
    glow: { type: String, default: 'rgba(147, 51, 234, 0.45)' }
  },
  startDate: { type: Date, default: null },
  endDate: { type: Date, default: null },
  status: {
    type: String,
    default: 'draft',
    enum: ['draft', 'active', 'ended']
  },
  postFestivalMode: {
    type: String,
    default: 'paid',
    enum: ['paid', 'free']
  },
  postFestivalPrice: { type: Number, default: 5000, min: 0 },
  shopItemId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShopItem', default: null },
  releasedAt: { type: Date, default: null },
  endedAt: { type: Date, default: null },
  sortOrder: { type: Number, default: 0 },
  isPreset: { type: Boolean, default: false },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}, {
  timestamps: true
});

festivalThemeSchema.index({ status: 1, startDate: 1, endDate: 1 });
festivalThemeSchema.index({ sortOrder: 1 });

module.exports = mongoose.model('FestivalTheme', festivalThemeSchema);
