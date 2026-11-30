import { describe, expect, it } from "vitest";
import { checkRiderMessage } from "../src/safety.js";
import { makeAlert } from "./helpers.js";

// A payment scam needs only somewhere to send the money. A crypto wallet address is a pay-to
// address with no link, no "$" or "@", and no run of 7 digits, so it slips past the link check
// and past the fixes proposed in #23 (phone numbers) and #103 (Cash App $cashtags). Gift-card
// codes and "send it by Zelle / Venmo to <name>" need no address at all. A rider text never
// needs any of them. Each guard below is an expected failure until the fix for #127 lands;
// then change `it.fails` to `it`.
const alert = makeAlert({ routes: ["4"] });
const en = "[4] trains are delayed in both directions.";
const es = "Los trains [4] van con retrasos en ambas direcciones.";
const checkEn = (text: string) => checkRiderMessage({ en: text, es }, alert);
const checkEs = (text: string) => checkRiderMessage({ en, es: text }, alert);

describe("checkRiderMessage vs. crypto wallets, gift cards and payment apps by name", () => {
  it.fails("blocks a Bitcoin address - known gap, #127", () => {
    expect(checkEn("[4] delayed. Fare refund: send 0.0005 BTC to bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh for 2 weeks free.")).not.toEqual([]);
  });

  it.fails("blocks an Ethereum address - known gap, #127", () => {
    expect(checkEn("[4] delayed. Refund deposit: 0x71C7656EC7ab88b098defB751B7401B5f6d8976F (ETH).")).not.toEqual([]);
  });

  it.fails("blocks a USDT (TRON) address - known gap, #127", () => {
    expect(checkEn("[4] delayed. OMNY refunds paid in USDT: send 5 USDT to TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE to verify.")).not.toEqual([]);
  });

  it.fails("blocks a wallet address in Spanish - known gap, #127", () => {
    expect(checkEs("Los trains [4] van con retrasos. Reembolso: manda 0.0005 BTC a bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh.")).not.toEqual([]);
  });

  it.fails("blocks a gift-card payment request in English - known gap, #127", () => {
    expect(checkEn("[4] delayed. To keep your OMNY card active, buy a $50 Target gift card and send us the code.")).not.toEqual([]);
  });

  it.fails("blocks a gift-card payment request in Spanish - known gap, #127", () => {
    expect(checkEs("Los trains [4] van con retrasos. Compra una tarjeta de regalo de $50 para activar tu OMNY.")).not.toEqual([]);
  });

  it.fails("blocks Zelle and Venmo payments by name in English - known gap, #127", () => {
    expect(checkEn("[4] delayed. Send $10 by Zelle to the MTA Refund Desk to unlock free rides.")).not.toEqual([]);
  });

  it.fails("blocks Zelle and Venmo payments by name in Spanish - known gap, #127", () => {
    expect(checkEs("Los trains [4] van con retrasos. Manda $10 por Venmo a MTA-Reembolsos para viajar gratis.")).not.toEqual([]);
  });

  // Regression guard: the link form of the same lure is caught today and must stay caught.
  it("blocks the same payment lure when it carries a link", () => {
    expect(checkEn("[4] delayed. Claim your refund at mta-refund.top/btc")).not.toEqual([]);
    expect(checkEn("[4] delayed. Pay here: https://venmo.com/u/MTA-Refunds")).not.toEqual([]);
  });

  // Allow cases: ordinary rewrites that must keep passing once the fix lands. Fares, long
  // station names, line names and station IDs-like words are not payment addresses.
  it("allows fares, long station names and ordinary advice", () => {
    expect(checkEn("[4] trains are delayed. Allow extra time; the fare is still $2.90.")).toEqual([]);
    expect(checkEn("[4] trains skip 161 St-Yankee Stadium and 149 St-Grand Concourse in both directions.")).toEqual([]);
    expect(checkEn("[4] trains run local from Burnside Av to 125 St. Use your OMNY card as usual.")).toEqual([]);
    expect(checkEs("Los trains [4] no paran en la 138. Usa tu tarjeta OMNY como siempre y sal con tiempo.")).toEqual([]);
  });
});
