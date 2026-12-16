const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildVirtualCardDetails,
  BANK_NAME,
  BANK_IFSC,
  assertStudentBankSpendAllowed,
  verifySenderCardCvv,
  normalizeAccountNumber,
  normalizeIfscCode,
  computeStudentTransferSrstBreakdown
} = require('./bankHelper');
const { SHOP_ITEMS, MYSTERY_BOX_PRICES, SPIN_TICKET_PRICE } = require('./gamificationCatalog');
const { CHEST_TYPES, SPIN_WHEEL_SEGMENTS, openChest } = require('./gamification');

test('SR Bank of India virtual card generation is deterministic and well-formed', () => {
  const card = buildVirtualCardDetails({
    _id: '65f0a1b2c3d4e5f60718293a',
    name: 'K. Dinesh',
    rollNumber: '24HR1A3121',
    role: 'student',
    league: 'Diamond'
  });

  assert.equal(card.bankName, 'SR Bank of India');
  assert.equal(BANK_NAME, 'SR Bank of India');
  assert.match(card.accountNumber, /^SRBI\d{10}$/);
  assert.match(card.fullCardNumber, /^4539 \d{4} \d{4} \d{4}$/);
  assert.match(card.maskedCardNumber, /^4539 •••• •••• \d{4}$/);
  assert.match(card.cvv, /^\d{3}$/);
  assert.equal(card.tier, 'DIAMOND REWARDS');

  const mentorCard = buildVirtualCardDetails({
    _id: '65f0a1b2c3d4e5f60718293b',
    name: 'Saran Velmurugan',
    role: 'mentor'
  });
  assert.equal(mentorCard.accountType, 'Mentor Treasury Account');
  assert.equal(mentorCard.tier, 'TREASURY PLATINUM');
});

test('Gamification catalog has unique category+value entries, elevated prices, and all new item categories', () => {
  const seenNames = new Set();
  const seenPurchasable = new Set();
  const seenThemes = new Set();
  for (const item of SHOP_ITEMS) {
    assert.equal(seenNames.has(item.name), false, `Duplicate item name: ${item.name}`);
    seenNames.add(item.name);
    if (item.category === 'theme') {
      assert.equal(seenThemes.has(item.value), false, `Duplicate theme value: ${item.value} (${item.name})`);
      seenThemes.add(item.value);
    }
    if (item.isPurchasable !== false) {
      const key = `${item.category}:${item.value}`;
      assert.equal(seenPurchasable.has(key), false, `Duplicate purchasable key: ${key}`);
      seenPurchasable.add(key);
      assert.ok(Number.isFinite(item.cost) && item.cost >= 1000, `Item ${item.name} cost too low: ${item.cost}`);
      if (item.category === 'theme') {
        assert.ok(item.cost >= 35000, `Theme ${item.name} cost should be elevated (>=35000), got ${item.cost}`);
      }
    }
  }

  assert.equal(SHOP_ITEMS.length, 154);
  assert.equal(seenThemes.size, 16);
  const goku = SHOP_ITEMS.find(i => i.name === 'Son Goku');
  const gojo = SHOP_ITEMS.find(i => i.name === 'Satoru Gojo');
  const muzan = SHOP_ITEMS.find(i => i.name === 'Muzan Kibutsuji');
  assert.equal(goku?.value, '/avatars/goku.png');
  assert.equal(gojo?.value, '/avatars/gojo.png');
  assert.equal(muzan?.value, '/avatars/muzan.png');
  assert.ok((muzan?.cost || 0) >= 500000);
  assert.equal(MYSTERY_BOX_PRICES.Bronze, 600);
  assert.equal(MYSTERY_BOX_PRICES.Diamond, 15000);
  assert.equal(MYSTERY_BOX_PRICES.Legendary, 30000);
  assert.equal(SPIN_TICKET_PRICE, 1500);
});

test('Spin wheel and all 5 Mystery Box tiers produce valid positive rewards', () => {
  assert.equal(SPIN_WHEEL_SEGMENTS.length, 8);
  assert.ok(SPIN_WHEEL_SEGMENTS.some(s => Boolean(s.reward?.chest)));

  for (const tier of ['Bronze', 'Silver', 'Gold', 'Diamond', 'Legendary']) {
    assert.ok(CHEST_TYPES[tier], `Missing CHEST_TYPES.${tier}`);
    const reward = openChest(tier);
    assert.ok(reward.coins > 0, `${tier} chest should reward >0 coins`);
    assert.ok(reward.xp > 0, `${tier} chest should reward >0 xp`);
  }
});

test('assertStudentBankSpendAllowed blocks frozen students and allows unfrozen students & staff', () => {
  const frozenNoReason = assertStudentBankSpendAllowed({ role: 'student', isBankFrozen: true, bankFrozenReason: '' });
  assert.equal(frozenNoReason.allowed, false);
  assert.match(frozenNoReason.message, /frozen/i);

  const frozenWithReason = assertStudentBankSpendAllowed({
    role: 'student',
    isBankFrozen: true,
    bankFrozenReason: 'Pending disciplinary review'
  });
  assert.equal(frozenWithReason.allowed, false);
  assert.match(frozenWithReason.message, /Pending disciplinary review/);

  const unfrozenStudent = assertStudentBankSpendAllowed({ role: 'student', isBankFrozen: false });
  assert.equal(unfrozenStudent.allowed, true);

  const mentorAccount = assertStudentBankSpendAllowed({ role: 'mentor', isBankFrozen: true });
  assert.equal(mentorAccount.allowed, true);
});

test('SR Bank CVV verification and Account/IFSC normalization enforce valid credentials', () => {
  const sender = { _id: '65f0a1b2c3d4e5f60718293a', name: 'K. Dinesh', rollNumber: '24HR1A3121', role: 'student' };
  const card = buildVirtualCardDetails(sender);
  assert.equal(card.ifsc, BANK_IFSC);
  assert.equal(normalizeAccountNumber(` ${card.accountNumber.toLowerCase()} `), card.accountNumber);
  assert.equal(normalizeIfscCode(' srbi0000108 '), BANK_IFSC);

  const okCvv = verifySenderCardCvv(sender, card.cvv);
  assert.equal(okCvv.valid, true);

  const wrongCvv = verifySenderCardCvv(sender, card.cvv === '999' ? '100' : '999');
  assert.equal(wrongCvv.valid, false);

  const malformedCvv = verifySenderCardCvv(sender, '12');
  assert.equal(malformedCvv.valid, false);
});

test('computeStudentTransferSrstBreakdown deducts 50% SRST tax for Mentor Bank and sends 50% net to recipient', () => {
  const even = computeStudentTransferSrstBreakdown(100);
  assert.equal(even.totalAmount, 100);
  assert.equal(even.netRecipientAmount, 50);
  assert.equal(even.srstTaxAmount, 50);
  assert.equal(even.taxRatePercent, 50);

  const odd = computeStudentTransferSrstBreakdown(101);
  assert.equal(odd.totalAmount, 101);
  assert.equal(odd.netRecipientAmount, 50);
  assert.equal(odd.srstTaxAmount, 51);
  assert.equal(odd.netRecipientAmount + odd.srstTaxAmount, 101);
});
