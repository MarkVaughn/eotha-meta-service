// One JSON object per line, which a log pipeline can parse; readable colored lines in development only.
export const loggerOptions = (nodeEnv) => (nodeEnv === 'development'
  ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
  : { level: 'info' });
