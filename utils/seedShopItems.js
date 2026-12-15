// Run anytime: node utils/seedShopItems.js
// Synchronizes the ShopItem collection cleanly with utils/gamificationCatalog.js (updates prices, adds new items, removes duplicates/stale items)

require('dotenv').config();
const dns = require('dns');
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}
const mongoose = require('mongoose');
const ShopItem = require('../models/ShopItem');
const User = require('../models/User');
const { SHOP_ITEMS } = require('./gamificationCatalog');

const RETIRED_THEME_MIGRATION = {
  Slate: 'Midnight',
  Coral: 'Solar',
  Rose: 'Sakura'
};

const migrateRetiredUserThemes = async () => {
  for (const [oldVal, newVal] of Object.entries(RETIRED_THEME_MIGRATION)) {
    await User.updateMany(
      { currentTheme: oldVal },
      { $set: { currentTheme: newVal } }
    );
    await User.updateMany(
      { unlockedThemes: oldVal },
      { $addToSet: { unlockedThemes: newVal } }
    );
    await User.updateMany(
      { unlockedThemes: oldVal },
      { $pull: { unlockedThemes: oldVal } }
    );
  }
};

const syncCatalogToDB = async () => {
  await migrateRetiredUserThemes();

  const existingItems = await ShopItem.find({}).sort({ _id: 1 }).lean();
  const byCatName = new Map();
  const byCatVal = new Map();
  for (const item of existingItems) {
    if (item.name && !byCatName.has(`${item.category}::${item.name}`)) {
      byCatName.set(`${item.category}::${item.name}`, item);
    }
    if (item.value && !byCatVal.has(`${item.category}::${item.value}`)) {
      byCatVal.set(`${item.category}::${item.value}`, item);
    }
  }

  const claimedIds = new Set();
  const bulkOps = [];
  SHOP_ITEMS.forEach((item, idx) => {
    const candidateByName = byCatName.get(`${item.category}::${item.name}`);
    const candidateByVal = byCatVal.get(`${item.category}::${item.value}`);
    const match =
      (candidateByName && !claimedIds.has(String(candidateByName._id)) && candidateByName) ||
      (candidateByVal && !claimedIds.has(String(candidateByVal._id)) && candidateByVal) ||
      null;

    const payload = {
      ...item,
      isPurchasable: item.isPurchasable !== undefined ? item.isPurchasable : true,
      achievementRequired: item.achievementRequired || '',
      imageUrl: item.imageUrl || (item.category === 'avatar' ? item.value : ''),
      isActive: true,
      sortOrder: idx + 1
    };

    if (match) {
      claimedIds.add(String(match._id));
      bulkOps.push({
        updateOne: {
          filter: { _id: match._id },
          update: { $set: payload }
        }
      });
    } else {
      bulkOps.push({ insertOne: { document: payload } });
    }
  });

  // Deactivate or delete stale/duplicate items no longer in SHOP_ITEMS so zero duplicates render
  const unclaimedIds = existingItems
    .filter(item => !claimedIds.has(String(item._id)))
    .map(item => item._id);

  if (unclaimedIds.length > 0) {
    bulkOps.push({
      deleteMany: {
        filter: { _id: { $in: unclaimedIds } }
      }
    });
  }

  if (bulkOps.length > 0) {
    await ShopItem.bulkWrite(bulkOps);
  }
  return SHOP_ITEMS.length;
};

if (require.main === module) {
  (async () => {
    try {
      const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/lms';
      await mongoose.connect(uri, { family: 4 });
      console.log('Connected to MongoDB');
      const count = await syncCatalogToDB();
      console.log(`✅ Synchronized ${count} gamification shop items successfully`);
      await mongoose.disconnect();
      process.exit(0);
    } catch (err) {
      console.error('Seed/Sync error:', err);
      process.exit(1);
    }
  })();
}

module.exports = { syncCatalogToDB };
