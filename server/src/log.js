// Structured one-line JSON logs. Never pass secrets (keys, tokens) as fields.

const LEVELS = ['info', 'warn', 'error'];

export function createLogger(stream = process.stdout) {
  const logger = {};
  for (const level of LEVELS) {
    logger[level] = (msg, fields = {}) => {
      stream.write(`${JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields })}\n`);
    };
  }
  return logger;
}

export const silentLogger = Object.fromEntries(LEVELS.map((level) => [level, () => {}]));
