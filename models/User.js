const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
  // ─── Core Profile ───
  name: { type: String, required: [true, 'Please add a name'] },
  email: {
    type: String, required: [true, 'Please add an email'], unique: true, lowercase: true,
    match: [/^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,})+$/, 'Please add a valid email']
  },
  password: { type: String, required: [true, 'Please add a password'], minlength: 6, select: false },
  role: { type: String, enum: ['student', 'mentor', 'admin'], default: 'student' },
  rollNumber: { type: String, default: '', index: true },
  barcodeId: { type: String, default: '', trim: true, index: true },
  isProfileComplete: { type: Boolean, default: false },
  profileImage: { type: String, default: '/logo.png' },
  phone: { type: String, default: '' },
  github: { type: String, default: '' },
  linkedin: { type: String, default: '' },
  portfolio: { type: String, default: '' },
  leetcode: { type: String, default: '' },
  hackerrank: { type: String, default: '' },

  // ─── LeetCode Tracking ───
  leetcodeStreak: { type: Number, default: 0 },
  lastLeetcodeSubmissionDate: { type: Date, default: null },
  totalLeetcodeSubmissions: { type: Number, default: 0 },

  // ─── Gamification Core & SR Bank of India ───
  coins: { type: Number, default: 0 },
  bankVaultBalance: { type: Number, default: 0 },
  points: { type: Number, default: 0 },
  diamonds: { type: Number, default: 0, min: 0 },
  level: { type: Number, default: 1 },
  league: { type: String, default: 'Bronze', enum: ['Bronze','Silver','Gold','Platinum','Diamond','Master','Grandmaster','Legend'] },

  // ─── Equipped Cosmetics ───
  equippedAvatar: { type: String, default: '/logo.png' },
  currentTitle: { type: String, default: '' },
  profileBorder: { type: String, default: '' },
  currentTheme: { type: String, default: 'Emerald' },
  currentNamecolor: { type: String, default: '' },
  equippedPet: { type: String, default: '' },
  equippedEffect: { type: String, default: '' },

  // ─── Inventory (unlocked items by category) ───
  unlockedAvatars: { type: [String], default: ['/logo.png'] },
  unlockedBorders: { type: [String], default: [] },
  unlockedTitles: { type: [String], default: [] },
  unlockedThemes: { type: [String], default: ['Emerald'] },
  unlockedEffects: { type: [String], default: [] },
  unlockedNamecolors: { type: [String], default: [] },
  unlockedPets: { type: [String], default: [] },
  unlockedEmojis: { type: [String], default: [] },

  // ─── Badges ───
  badges: [{
    name: String,
    icon: String,
    description: String,
    rarity: { type: String, default: 'Common', enum: ['Common','Rare','Epic','Legendary','Mythic'] },
    unlockedAt: { type: Date, default: Date.now }
  }],

  // ─── Daily Login System ───
  dailyLoginStreak: { type: Number, default: 0 },
  lastLoginReward: { type: Date, default: null },

  // ─── Coding Streak ───
  codingStreak: { type: Number, default: 0 },
  maxCodingStreak: { type: Number, default: 0 },
  lastSolvedDate: { type: Date, default: null },

  // ─── Attendance Streak ───
  attendanceStreak: { type: Number, default: 0 },
  lastAttendanceDate: { type: Date, default: null },

  // ─── Totals ───
  totalProblemsSolved: { type: Number, default: 0 },
  totalProjectsCompleted: { type: Number, default: 0 },

  // ─── XP Breakdown ───
  weeklyXP: { type: Number, default: 0 },
  monthlyXP: { type: Number, default: 0 },
  seasonXP: { type: Number, default: 0 },

  // ─── Treasure Chests ───
  treasureChests: [{
    type: { type: String, enum: ['Bronze','Silver','Gold','Diamond','Legendary'] },
    earnedAt: { type: Date, default: Date.now },
    opened: { type: Boolean, default: false }
  }],

  // ─── Spin Wheel ───
  spinTickets: { type: Number, default: 0 },
  lastDailySpinDate: { type: Date, default: null },
  dailySpinCount: { type: Number, default: 0 },
  lastMysteryBoxPurchaseWeek: { type: String, default: '' },
  lastMysteryBoxPurchaseAt: { type: Date, default: null },
  lastDailySrstDateKey: { type: String, default: '' },
  pendingSrstPopup: {
    dateKey: { type: String, default: '' },
    previousBalance: { type: Number, default: 0 },
    slabs: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    newBalance: { type: Number, default: 0 },
    chargedAt: { type: Date, default: null },
    seen: { type: Boolean, default: true }
  },

  // ─── Mentor Appreciation ───
  mentorPoints: { type: Number, default: 0 },

  // ─── Milestones Claimed ───
  claimedCodingMilestones: { type: [Number], default: [] },
  claimedAttendanceMilestones: { type: [Number], default: [] },
  claimedAchievementBonuses: { type: [String], default: [] },

  // ─── Last Seen (Chat) ───
  lastSeen: { type: Date, default: null },

  // ─── Social / Sharing ───
  lastSharedCoinsDate: { type: Date, default: null },

  // ─── Anti-Cheat / Fair Play ───
  fairPlayScore: { type: Number, default: 100 },
  dailyCoinsCap: {
    today: { type: Date, default: null },
    earned: { type: Number, default: 0 }
  },
  dailyXPCap: {
    today: { type: Date, default: null },
    earned: { type: Number, default: 0 }
  },

  // ─── Achievement Progress (key = achievementId, value = progress 0-100) ───
  achievementProgress: { type: Map, of: Number, default: {} },

  // ─── Secret Achievements ───
  secretAchievements: [{ name: String, icon: String, description: String, unlockedAt: Date }],

  // ─── Reward History (last 100 entries kept in user doc for quick access) ───
  rewardHistory: [{
    type: { type: String },
    amount: Number,
    reason: String,
    date: { type: Date, default: Date.now }
  }],

  // ─── Task Sequence Setup (Mentor / Admin Profile) ───
  taskSequenceConfig: {
    anchorWeek: { type: Number, default: 1, min: 1 },
    anchorDay: { type: Number, default: 1, min: 1, max: 7 },
    anchorDateStr: { type: String, default: '' }, // YYYY-MM-DD (IST)
    daysPerWeek: { type: Number, default: 6, enum: [5, 6, 7] },
    autoAdvanceDaily: { type: Boolean, default: true }
  },

  // ─── Account Access & Suspension Control ───
  isBlocked: { type: Boolean, default: false },
  blockType: { type: String, enum: ['', 'warning_limit', 'unapproved_absence', 'manual'], default: '' },
  blockReason: { type: String, default: '' },
  blockedForDateStr: { type: String, default: '' },
  blockedAt: { type: Date, default: null },
  blockedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

  // ─── Disciplinary Warning Card Counters ───
  activeWarningCount: { type: Number, default: 0 },
  totalWarningCount: { type: Number, default: 0 },

  // ─── Anonymous Demo Peer Review Likes Earned ───
  demoReviewLikesCount: { type: Number, default: 0 },

  isSuspended: { type: Boolean, default: false },
  suspendedUntil: { type: Date, default: null },
  suspensionReason: { type: String, default: '' },
  suspendedAt: { type: Date, default: null },
  suspendedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

  // ─── Temporary Single-Day Panel Access (Without Check-In) ───
  tempAccessDateStr: { type: String, default: '' },
  tempAccessWithoutCheckIn: { type: Boolean, default: false },
  tempAccessReason: { type: String, default: '' },
  tempAccessGrantedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  tempAccessGrantedAt: { type: Date, default: null },

  // ─── SR Bank Account Freeze Control ───
  isBankFrozen: { type: Boolean, default: false },
  bankFrozenReason: { type: String, default: '' },
  bankFrozenAt: { type: Date, default: null },
  bankFrozenBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

  // ─── Per-Batch SaRu AI Test Student Marker ───
  isTestStudent: { type: Boolean, default: false, index: true },
  testBatchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Batch', default: null, index: true },

  // ─── Focus Mode Penalty Rate Guard & Live Presence ───
  lastFocusPenaltyAt: { type: Date, default: null },
  lastFocusPenaltyType: { type: String, default: '' },
  focusState: {
    type: String,
    enum: ['', 'awaiting_entry', 'in_focus', 'violated'],
    default: ''
  },
  focusBatchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Batch', default: null },
  focusStateUpdatedAt: { type: Date, default: null },
  focusLastViolationType: { type: String, default: '' },

  // ─── Per-User Sidebar Button Customization (Mentor & Student Panels) ───
  sidebarPreferences: { type: mongoose.Schema.Types.Mixed, default: null }
}, {
  timestamps: true
});

userSchema.index({ role: 1 });
userSchema.index({ isBlocked: 1, isSuspended: 1 });

// Encrypt password using bcrypt
userSchema.pre('save', async function() {
  if (!this.isModified('password') || !this.password) {
    return;
  }

  if (!this.password.startsWith('$2a$') && !this.password.startsWith('$2b$')) {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password.toString().trim(), salt);
  }
});

// Match user entered password to hashed password in database
userSchema.methods.matchPassword = async function(enteredPassword) {
  if (!enteredPassword || !this.password) return false;
  return await bcrypt.compare(enteredPassword.toString().trim(), this.password);
};

module.exports = mongoose.model('User', userSchema);
