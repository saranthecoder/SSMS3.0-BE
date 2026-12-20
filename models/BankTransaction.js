const mongoose = require('mongoose');

const bankTransactionSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  accountType: {
    type: String,
    enum: ['student', 'mentor', 'admin'],
    default: 'student',
    index: true
  },
  direction: {
    type: String,
    enum: ['credit', 'debit'],
    required: true
  },
  category: {
    type: String,
    enum: [
      'gamification_collection',
      'warning_penalty',
      'shop_purchase',
      'chest_purchase',
      'spin_purchase',
      'task_reward',
      'quiz_reward',
      'leetcode_reward',
      'daily_reward',
      'chest_reward',
      'spin_reward',
      'mission_reward',
      'peer_transfer',
      'service_tax',
      'vault_deposit',
      'vault_withdraw',
      'admin_adjustment',
      'pool_distribution',
      'achievement_bonus'
    ],
    required: true
  },
  amount: {
    type: Number,
    required: true,
    min: 0
  },
  balanceAfter: {
    type: Number,
    default: 0
  },
  counterpartyUserId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  counterpartyName: {
    type: String,
    default: ''
  },
  batchId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch',
    default: null
  },
  referenceId: {
    type: String,
    default: ''
  },
  description: {
    type: String,
    required: true,
    trim: true
  }
}, {
  timestamps: true
});

bankTransactionSchema.index({ userId: 1, createdAt: -1 });
bankTransactionSchema.index({ accountType: 1, category: 1, createdAt: -1 });

module.exports = mongoose.model('BankTransaction', bankTransactionSchema);
