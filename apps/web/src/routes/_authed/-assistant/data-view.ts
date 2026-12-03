// The assistant names a series' unit in free text, so money is recognised by what a unit says.
const CURRENCY_SYMBOLS = new Set(["$", "€", "£", "¥", "₩", "₹", "₿"]);
const CURRENCY_CODES = new Set(Intl.supportedValuesOf("currency"));
const CRYPTO_CODES = new Set(["BTC", "ETH", "USDT", "USDC", "SATS"]);

/** Whether a series' values are amounts of money, which hide-balances must mask. */
export const isMoneyUnit = (unit: string): boolean => {
  const word = unit.trim().split(/\s+/)[0] ?? "";
  if (CURRENCY_SYMBOLS.has(word)) return true;
  const code = word.toUpperCase();
  return CURRENCY_CODES.has(code) || CRYPTO_CODES.has(code);
};
