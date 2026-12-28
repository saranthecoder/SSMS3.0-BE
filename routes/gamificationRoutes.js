const router = require('express').Router();
const { protect, admin, mentorOrAdmin } = require('../middleware/authMiddleware');
const {
  getGamificationStatus,
  claimDailyLogin,
  dailySpin,
  buySpinTicket,
  openChestEndpoint,
  buyChestEndpoint,
  buyDiamond,
  getStreaks,
  getRewardHistory,
  getShopCatalog,
  unlockShopItem,
  equipItem,
  getMissions,
  claimMissionReward,
  claimAllDailyQuests,
  getLeaderboard,
  getAchievements,
  claimAchievementBonus,
  getGamificationGuide,
  setCustomAvatar,
  getPublicStudentProfile,
  getAdminShopCatalog,
  addShopItem,
  editShopItem,
  deleteShopItem,
  allocateCoinsAndXP,
  getAdminGamificationEvents,
  ackSrstPopup,
  runDailySrstNow
} = require('../controllers/gamificationController');
const {
  getBankAccount,
  getStudentBankTransactions,
  manageVaultBalance,
  searchStudentByRollNumber,
  lookupBankAccount,
  transferBankCoins,
  getMentorTreasury,
  getTreasuryStudents,
  sendTreasuryRewards,
  freezeStudentBankAccounts,
  handleDisciplinaryPanelPresence
} = require('../controllers/bankController');

// Status & Profile
router.get('/status', protect, getGamificationStatus);
router.get('/profile/:id', protect, getPublicStudentProfile);
router.get('/streaks', protect, getStreaks);
router.get('/reward-history', protect, getRewardHistory);
router.get('/achievements', protect, getAchievements);
router.post('/achievements/claim', protect, claimAchievementBonus);
router.get('/guide', protect, getGamificationGuide);

// SR Bank of India & Mentor Treasury
router.get('/bank', protect, getBankAccount);
router.post('/bank/vault', protect, manageVaultBalance);
router.get('/bank/search-roll', protect, searchStudentByRollNumber);
router.get('/bank/lookup-account', protect, lookupBankAccount);
router.post('/bank/transfer', protect, transferBankCoins);
router.get('/bank/mentor-treasury', protect, mentorOrAdmin, getMentorTreasury);
router.get('/bank/treasury-students', protect, mentorOrAdmin, getTreasuryStudents);
router.get('/bank/student-transactions/:studentId', protect, mentorOrAdmin, getStudentBankTransactions);
router.post('/bank/send-rewards', protect, mentorOrAdmin, sendTreasuryRewards);
router.post('/bank/freeze', protect, mentorOrAdmin, freezeStudentBankAccounts);
router.post('/bank/disciplinary-presence', protect, mentorOrAdmin, handleDisciplinaryPanelPresence);

// Daily Systems
router.post('/daily-login', protect, claimDailyLogin);
router.post('/daily-spin', protect, dailySpin);
router.post('/buy-spin-ticket', protect, buySpinTicket);
router.post('/open-chest', protect, openChestEndpoint);
router.post('/buy-chest', protect, buyChestEndpoint);
router.post('/buy-diamond', protect, buyDiamond);
router.post('/ack-srst-popup', protect, ackSrstPopup);

// Shop
router.get('/shop', protect, getShopCatalog);
router.post('/shop/unlock', protect, unlockShopItem);
router.post('/shop/equip', protect, equipItem);
router.post('/custom-avatar', protect, setCustomAvatar);

// Admin Shop Management & Allocation
router.get('/admin/shop', protect, admin, getAdminShopCatalog);
router.post('/admin/shop', protect, admin, addShopItem);
router.put('/admin/shop/:id', protect, admin, editShopItem);
router.delete('/admin/shop/:id', protect, admin, deleteShopItem);
router.post('/admin/allocate-coins', protect, admin, allocateCoinsAndXP);
router.get('/admin/events', protect, admin, getAdminGamificationEvents);
router.post('/admin/run-daily-srst', protect, admin, runDailySrstNow);

// Missions & Daily Quests
router.get('/missions', protect, getMissions);
router.post('/missions/:id/claim', protect, claimMissionReward);
router.get('/daily-quests', protect, getMissions);
router.post('/daily-quests/claim-all', protect, claimAllDailyQuests);
router.post('/daily-quests/:id/claim', protect, claimMissionReward);

// Leaderboards
router.get('/leaderboards/:type', protect, getLeaderboard);

// Social (Friends & Sharing)
const {
  getFriends,
  sendFriendRequest,
  respondFriendRequest,
  removeFriend,
  searchStudents,
  shareCoins
} = require('../controllers/socialController');

router.get('/friends', protect, getFriends);
router.post('/friends/request', protect, sendFriendRequest);
router.post('/friends/respond', protect, respondFriendRequest);
router.delete('/friends/:id', protect, removeFriend);
router.get('/friends/search', protect, searchStudents);
router.post('/friends/share-coins', protect, shareCoins);

module.exports = router;
