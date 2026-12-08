const { stopAll } = require('../../tools/test-stack.js');

module.exports = async function globalTeardown() {
  if (process.env.IBVAP_E2E_NO_MANAGED_STACK === '1') {
    return;
  }
  await stopAll();
};
