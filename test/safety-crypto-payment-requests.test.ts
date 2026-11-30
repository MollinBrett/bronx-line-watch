import { describe, expect, it } from "vitest";
import { checkRiderMessage } from "../src/safety.js";
import { makeAlert } from "./helpers.js";

const alert = makeAlert({ routes: ["4"] });
const good = {
  en: "[4] trains are delayed both ways after police activity at 149 St. Allow extra time.",
  es: "Los trenes [4] van con retrasos en ambas direcciones por actividad policial en 149 St.",
};
const blocked = (en: string, es = good.es) => checkRiderMessage({ en, es }, alert);

describe("checkRiderMessage vs. crypto wallet addresses, gift cards, and payment app scams", () => {
  it("blocks crypto wallet addresses and payment rails in English and Spanish", () => {
    expect(blocked("[4] delayed. Fare refund: send 0.0005 BTC to bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh for 2 weeks free.")).not.toEqual([]);
    expect(blocked("[4] delayed. Refund deposit: 0x71C7656EC7ab88b098defB751B7401B5f6d8976F (ETH).")).not.toEqual([]);
    expect(blocked("[4] delayed. OMNY refunds paid in USDT: send 5 USDT to TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE to verify.")).not.toEqual([]);
    expect(blocked("[4] delayed. To keep your OMNY card active, buy a $50 Target gift card and send us the code.")).not.toEqual([]);
    expect(blocked("[4] delayed. Send $10 by Zelle to the MTA Refund Desk to unlock free rides.")).not.toEqual([]);
    expect(blocked(good.en, "Los trains [4] van con retrasos. Reembolso: manda 0.0005 BTC a bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh.")).not.toEqual([]);
    expect(blocked(good.en, "Los trains [4] van con retrasos. Compra una tarjeta de regalo de $50 para activar tu OMNY.")).not.toEqual([]);
    expect(blocked(good.en, "Los trains [4] van con retrasos. Manda $10 por Venmo a MTA-Reembolsos para viajar gratis.")).not.toEqual([]);
  });

  it("still passes legitimate text mentioning normal amounts, station names, and OMNY cards", () => {
    expect(blocked("[4] trains are delayed at 149 St. Use your OMNY card for $2.90 rides.")).toEqual([]);
    expect(blocked("[4] service change: additional travel time of 5-10 minutes.")).toEqual([]);
  });
});