const mongoose = require('mongoose');

const disciplinaryPanelSessionSchema = new mongoose.Schema(
  {
    sessionKey: { type: String, required: true, unique: true, trim: true },
    staffId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    expiresAt: { type: Date, required: true, index: true }
  },
  { timestamps: true }
);

module.exports = mongoose.model('DisciplinaryPanelSession', disciplinaryPanelSessionSchema);
