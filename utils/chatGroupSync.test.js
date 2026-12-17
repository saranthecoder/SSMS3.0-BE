const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Enrollment = require('../models/Enrollment');
const Batch = require('../models/Batch');
const ChatGroup = require('../models/ChatGroup');
const Message = require('../models/Message');
const User = require('../models/User');
const {
  getChatGroups,
  getBatchMessages,
  getChatGroupDetails
} = require('../controllers/chatController');

test('getChatGroups ignores stale batchId for students instead of returning empty list', async () => {
  const anilId = new mongoose.Types.ObjectId();
  const mtBatchId = new mongoose.Types.ObjectId();
  const staleBatchId = new mongoose.Types.ObjectId();
  const mtGroupId = new mongoose.Types.ObjectId();

  const origEnrollFind = Enrollment.find;
  const origChatGroupFindOne = ChatGroup.findOne;
  const origChatGroupFind = ChatGroup.find;
  const origMsgAgg = Message.aggregate;
  const origBatchFindById = Batch.findById;
  const origUserFind = User.find;
  const origUserFindOne = User.findOne;
  const origGroupSave = ChatGroup.prototype.save;

  try {
    Enrollment.find = () => ({
      select: () => ({
        lean: async () => [{ batchId: mtBatchId }]
      })
    });
    // Trigger fast cooldown or return group cleanly
    ChatGroup.findOne = () => ({
      lean: async () => ({ _id: mtGroupId, batchId: mtBatchId, isBatchCommon: true }),
      members: [{ user: anilId, role: 'member' }],
      isBatchCommon: true,
      isArchived: false,
      save: async () => {}
    });
    // Mock ensure dependencies for cold path if hit
    Batch.findById = () => ({
      lean: async () => ({ _id: mtBatchId, batchName: 'Mother Theresa 3 Placement batch', mentorId: null, mentors: [] })
    });
    User.find = () => ({ select: () => ({ lean: async () => [{ _id: anilId }] }) });
    User.findOne = () => ({ select: () => ({ lean: async () => ({ _id: anilId }) }) });
    ChatGroup.prototype.save = async () => {};

    let capturedQuery = null;
    ChatGroup.find = (q) => {
      capturedQuery = q;
      const chain = {
        populate: () => chain,
        sort: () => chain,
        lean: async () => [{
          _id: mtGroupId,
          name: 'Mother Theresa 3 Placement batch (Official)',
          isBatchCommon: true,
          batchId: { _id: mtBatchId, batchName: 'Mother Theresa 3 Placement batch' },
          members: [{ user: anilId, role: 'member' }],
          updatedAt: new Date()
        }]
      };
      return chain;
    };
    Message.aggregate = async () => [];

    let statusCode = 200;
    let body = null;
    await getChatGroups(
      { user: { _id: anilId, role: 'student' }, query: { batchId: staleBatchId.toString() } },
      { status(c) { statusCode = c; return this; }, json(b) { body = b; return this; } }
    );

    assert.equal(statusCode, 200);
    assert.equal(body.length, 1);
    assert.equal(body[0].name, 'Mother Theresa 3 Placement batch (Official)');
    assert.deepEqual(capturedQuery, { 'members.user': anilId, isArchived: false });
  } finally {
    Enrollment.find = origEnrollFind;
    ChatGroup.findOne = origChatGroupFindOne;
    ChatGroup.find = origChatGroupFind;
    Message.aggregate = origMsgAgg;
    Batch.findById = origBatchFindById;
    User.find = origUserFind;
    User.findOne = origUserFindOne;
    ChatGroup.prototype.save = origGroupSave;
  }
});

test('getBatchMessages includes official common-group messages when batchId on messages is null', async () => {
  const userId = new mongoose.Types.ObjectId();
  const batchId = new mongoose.Types.ObjectId();
  const groupId = new mongoose.Types.ObjectId();

  const origEnrollFindOne = Enrollment.findOne;
  const origChatGroupFindOne = ChatGroup.findOne;
  const origMsgFind = Message.find;
  const origMsgUpdateMany = Message.updateMany;

  try {
    Enrollment.findOne = () => ({ select: () => ({ lean: async () => ({ _id: new mongoose.Types.ObjectId() }) }) });
    ChatGroup.findOne = () => ({ select: () => ({ lean: async () => ({ _id: groupId }) }) });

    let capturedMsgQuery = null;
    Message.find = (q) => {
      capturedMsgQuery = q;
      const chain = {
        populate: () => chain,
        sort: () => chain,
        limit: () => chain,
        lean: async () => [{ _id: new mongoose.Types.ObjectId(), groupId, batchId: null, text: 'hello' }]
      };
      return chain;
    };
    Message.updateMany = async () => ({});

    let body = null;
    await getBatchMessages(
      { user: { _id: userId, role: 'student' }, params: { batchId: batchId.toString() }, query: {} },
      { status() { return this; }, json(b) { body = b; return this; } }
    );

    assert.equal(body.length, 1);
    assert.ok(Array.isArray(capturedMsgQuery.$or));
    assert.equal(capturedMsgQuery.$or.length, 2);
  } finally {
    Enrollment.findOne = origEnrollFindOne;
    ChatGroup.findOne = origChatGroupFindOne;
    Message.find = origMsgFind;
    Message.updateMany = origMsgUpdateMany;
  }
});

test('getChatGroupDetails filters null dangling members without throwing TypeError', async () => {
  const userId = new mongoose.Types.ObjectId();
  const groupId = new mongoose.Types.ObjectId();
  const origFindById = ChatGroup.findById;

  try {
    const fakeDoc = {
      _id: groupId,
      members: [
        { user: null, role: 'member' },
        { user: { _id: userId, name: 'Anil', role: 'student' }, role: 'member' }
      ],
      toObject() {
        return { _id: this._id, members: this.members };
      }
    };
    ChatGroup.findById = () => ({
      populate: () => ({
        populate: async () => fakeDoc
      })
    });

    let statusCode = 200;
    let body = null;
    await getChatGroupDetails(
      { user: { _id: userId, role: 'student' }, params: { id: groupId.toString() } },
      { status(c) { statusCode = c; return this; }, json(b) { body = b; return this; } }
    );

    assert.equal(statusCode, 200);
    assert.equal(body.members.length, 1);
    assert.equal(body.members[0].user.name, 'Anil');
  } finally {
    ChatGroup.findById = origFindById;
  }
});
