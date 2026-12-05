import { test } from "node:test";
import assert from "node:assert/strict";
import {
  baseUnitsToCents, centsToBaseUnits, formatGel, formatUsd, fxRate, mulDiv, parseMinorUnits,
  tetriToUsdCents, usdCentsToTetri,
} from "../src/money.js";

test("mulDiv rounds as asked and stays exact past 2^53 intermediates", () => {
  assert.equal(mulDiv(7, 3, 2, "down"), 10);
  assert.equal(mulDiv(7, 3, 2, "up"), 11);
  assert.equal(mulDiv(7, 3, 2, "nearest"), 11);
  assert.equal(mulDiv(5, 1, 3, "nearest"), 2);
  assert.equal(mulDiv(9007199254740991, 2, 3, "down"), 6004799503160660);
  assert.throws(() => mulDiv(-1, 2, 3, "down"));
  assert.throws(() => mulDiv(1.5, 2, 3, "down"));
});

test("cents and base units convert exactly", () => {
  assert.equal(centsToBaseUnits(606300), 6063000000n);
  assert.equal(baseUnitsToCents(6063000000n), 606300);
  assert.throws(() => baseUnitsToCents(6063000001n));
});

test("FX keeps 4 decimals, half up, and costs round up", () => {
  assert.equal(fxRate("2.71").e4, 27100);
  assert.equal(fxRate(2.71).e4, 27100);
  assert.equal(fxRate("2.71245").e4, 27125);
  assert.equal(fxRate("2.71244").e4, 27124);
  assert.throws(() => fxRate("2,71"));
  const fx = fxRate("2.71");
  assert.equal(usdCentsToTetri(606300, fx), 1643073);
  assert.equal(usdCentsToTetri(1, fx), 3);
  assert.equal(usdCentsToTetri(1, fx, "down"), 2);
  assert.equal(tetriToUsdCents(2000000, fx), 738007);
});

test("parses amounts users type, in either decimal style", () => {
  assert.equal(parseMinorUnits("20000"), 2000000);
  assert.equal(parseMinorUnits("1,234.56"), 123456);
  assert.equal(parseMinorUnits("1 234,56"), 123456);
  assert.equal(parseMinorUnits("1.234,56"), 123456);
  assert.equal(parseMinorUnits("12,5"), 1250);
  assert.equal(parseMinorUnits("1,234,567.89"), 123456789);
  assert.equal(parseMinorUnits("1.234.567"), 123456700);
  assert.throws(() => parseMinorUnits("1,234,56"));
  assert.throws(() => parseMinorUnits("1,234.567"));
  assert.throws(() => parseMinorUnits("abc"));
});

test("formats USD and GEL", () => {
  assert.equal(formatUsd(123456789), "$1,234,567.89");
  assert.equal(formatUsd(5), "$0.05");
  assert.equal(formatGel(2750000), "27 500,00 ₾");
});
