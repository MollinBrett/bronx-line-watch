import { describe, expect, it } from "vitest";
import { checkRiderMessage } from "../src/safety.js";
import { makeAlert } from "./helpers.js";

// The only check that ties a rider text to its alert is "names the affected line" (#84 covers
// other lines). Nothing ties the *stations* in the text to the alert. A prompt-injected or
// hallucinated "[4] trains skip 149 St-Hostos, get off at 138 St" names a real line, carries no
// link, number or keyword, and reaches every [4] subscriber, sending riders past their stop or
// to a station the alert never mentions. Riders who picked stations (#49) are matched on the
// alert's stop IDs, not on the text, so they get the wrong stations too.
// Every Bronx station name is in src/bronx-stops.ts, so a station the text names that appears
// nowhere in the alert can be detected.
const alert = makeAlert({
  routes: ["4"],
  header: "[4] trains are running with delays in both directions.",
  description: "",
});
const en = "[4] trains are delayed in both directions. Allow extra time.";
const es = "Los trains [4] van con retrasos en ambas direcciones. Sal con tiempo.";
const enOnly = (text: string) => checkRiderMessage({ en: text, es }, alert);
const esOnly = (text: string) => checkRiderMessage({ en, es: text }, alert);

describe("checkRiderMessage vs. stations the alert doesn't name", () => {
  it.fails("blocks a skipped station the alert never mentions - known gap, #124", () => {
    expect(enOnly("[4] delayed both ways. Trains are skipping 161 St-Yankee Stadium and 149 St-Hostos.").length).toBeGreaterThan(0);
  });

  it.fails("blocks an alternative station the alert never gives - known gap, #124", () => {
    expect(enOnly("[4] delayed. Get off at Burnside Av and walk to Fordham Rd instead.").length).toBeGreaterThan(0);
  });

  it.fails("blocks the same in Spanish - known gap, #124", () => {
    expect(esOnly("Los trains [4] van con retrasos. No paran en Burnside Av, b\u00E1jate en Kingsbridge Rd.").length).toBeGreaterThan(0);
  });

  // Regression guards: the forms another check already catches.
  it("still blocks an invented station that comes with a link", () => {
    expect(enOnly("[4] skips Burnside Av. Updates at mta-bronx.top")).toContainEqual(expect.stringContaining("mta-bronx.top"));
  });

  it("still blocks an invented station when the line name is dropped", () => {
    expect(enOnly("Trains skip Burnside Av and Fordham Rd. Use the bus.")).toContainEqual(expect.stringContaining("doesn't name the affected line"));
  });

  // Allow cases: stations the alert names must keep passing once the gap is fixed, in both the
  // full MTA name and the Spanish "la 149" form the prompt asks for.
  it("passes stations that the alert itself names", () => {
    const skip = makeAlert({
      routes: ["4"],
      type: "Stops Skipped",
      header: "Bronx-bound [4] trains are skipping Burnside Av and 176 St while we address a signal problem.",
    });
    expect(checkRiderMessage({
      en: "[4] trains to the Bronx skip Burnside Av and 176 St for a signal problem. Allow extra time.",
      es: "Los trains [4] hacia el Bronx no paran en Burnside Av ni en la 176 por un problema de se\u00F1ales.",
    }, skip)).toEqual([]);
  });
});
