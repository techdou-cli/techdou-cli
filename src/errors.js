export class CliError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function redact(value, env = process.env) {
  let text = String(value);
  for (const secret of [env.GH_TOKEN, env.GITHUB_TOKEN].filter(Boolean)) {
    text = text.replaceAll(secret, '[隐藏令牌]');
  }
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}
