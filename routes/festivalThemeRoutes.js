const router = require('express').Router();
const { protect, admin } = require('../middleware/authMiddleware');
const {
  getActiveFestivalTheme,
  getStoreThemeConfigs,
  listFestivalThemes,
  seedFestivalThemesEndpoint,
  createFestivalTheme,
  updateFestivalTheme,
  releaseFestivalTheme,
  endFestivalTheme,
  deleteFestivalTheme
} = require('../controllers/festivalThemeController');

router.get('/active', protect, getActiveFestivalTheme);
router.get('/store-configs', protect, getStoreThemeConfigs);

router.get('/', protect, admin, listFestivalThemes);
router.post('/seed-presets', protect, admin, seedFestivalThemesEndpoint);
router.post('/', protect, admin, createFestivalTheme);
router.put('/:id', protect, admin, updateFestivalTheme);
router.post('/:id/release', protect, admin, releaseFestivalTheme);
router.post('/:id/end', protect, admin, endFestivalTheme);
router.delete('/:id', protect, admin, deleteFestivalTheme);

module.exports = router;
