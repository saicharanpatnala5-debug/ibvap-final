const { startAll } = require('../../tools/test-stack.js');

module.exports = async function globalSetup() {
  if (process.env.IBVAP_E2E_NO_MANAGED_STACK === '1') {
    return;
  }
  await startAll({ resetDb: true });
};
