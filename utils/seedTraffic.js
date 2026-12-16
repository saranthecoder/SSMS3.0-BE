const BackendServer = require('../models/BackendServer');
const TrafficConfig = require('../models/TrafficConfig');

const seedTraffic = async () => {
  try {
    const port = process.env.PORT || 5020;
    const defaultUrl = `http://localhost:${port}`;

    const serverCount = await BackendServer.countDocuments();
    if (serverCount === 0) {
      await BackendServer.create({
        name: 'Primary Server (Default)',
        url: defaultUrl,
        isActive: true,
        status: 'online',
        isPrimary: true,
        responseTime: 0
      });
      console.log(`Seeded default primary backend server pointing to ${defaultUrl}`);
    }

    const configCount = await TrafficConfig.countDocuments();
    if (configCount === 0) {
      await TrafficConfig.create({
        policy: 'round-robin',
        autoSplitUpgraded: true,
        manualSelectedServerId: null
      });
      console.log('Seeded default traffic routing config (Equal Round-Robin)');
    } else if (serverCount > 1) {
      // One-time auto-upgrade from legacy single-primary 'failover' default so multi-server clusters split load evenly
      const upgraded = await TrafficConfig.findOneAndUpdate(
        { policy: 'failover', autoSplitUpgraded: { $ne: true } },
        { $set: { policy: 'round-robin', autoSplitUpgraded: true } },
        { returnDocument: 'after' }
      );
      if (upgraded) {
        console.log('Upgraded legacy Failover traffic policy -> Equal Round-Robin across active servers');
      }
    }
  } catch (err) {
    console.error('Error seeding traffic configuration:', err);
  }
};

module.exports = seedTraffic;
