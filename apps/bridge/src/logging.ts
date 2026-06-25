import pino from "pino";

export function createLogger(level = "info") {
  return pino({
    level,
    serializers: {
      err: pino.stdSerializers.err
    },
    redact: {
      paths: [
        "database.uri",
        "config.database.uri",
        "appservice.asToken",
        "appservice.hsToken",
        "appservice.as_token",
        "appservice.hs_token",
        "config.appservice.as_token",
        "config.appservice.hs_token",
        "joinUri",
        "qrCode.payload",
        "qrCode.svg",
        "qrCode.terminal"
      ],
      remove: true
    }
  });
}
