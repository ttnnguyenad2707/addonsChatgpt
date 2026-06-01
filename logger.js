// ============================================================
// LOGGER MODULE
// ============================================================

const _log = [];
const MAX_LOG_ENTRIES = 500;

export const Logger = {
  log(message) {
    const entry = { level: 'info', message, time: new Date().toISOString() };
    _log.push(entry);
    if (_log.length > MAX_LOG_ENTRIES) _log.shift();
    console.log(`[Automator] ${message}`);
  },

  error(message) {
    const entry = { level: 'error', message, time: new Date().toISOString() };
    _log.push(entry);
    if (_log.length > MAX_LOG_ENTRIES) _log.shift();
    console.error(`[Automator ERROR] ${message}`);
  },

  warn(message) {
    const entry = { level: 'warn', message, time: new Date().toISOString() };
    _log.push(entry);
    if (_log.length > MAX_LOG_ENTRIES) _log.shift();
    console.warn(`[Automator WARN] ${message}`);
  },

  getLog() {
    return [..._log];
  },

  clear() {
    _log.length = 0;
  },
};