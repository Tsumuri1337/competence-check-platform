const crypto = require("crypto");

// Личные коды участников: 8 символов из алфавита без похожих знаков
// (нет 0/O, 1/I/L), показываются как XXXX-XXXX. 31^8 ≈ 8,5·10^11 вариантов;
// подбор дополнительно ограничен числом неудачных попыток с одного адреса.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const LENGTH = 8;

function generateCode() {
  let out = "";
  for (const byte of crypto.randomBytes(LENGTH * 2)) {
    if (byte >= 248) continue; // 248 = 8·31: отбрасываем хвост, чтобы символы были равновероятны
    out += ALPHABET[byte % ALPHABET.length];
    if (out.length === LENGTH) return out;
  }
  return generateCode();
}

// Приводит ввод к виду из базы: регистр, пробелы и дефисы не важны.
function normalizeCode(input) {
  return typeof input === "string" ? input.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
}

function formatCode(code) {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

module.exports = { generateCode, normalizeCode, formatCode, ALPHABET, LENGTH };
