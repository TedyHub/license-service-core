import { describe, expect, test } from "bun:test";
import { keyEmail, type EmailedLicense } from "../src/key-email";

const LICENSE: EmailedLicense = {
  key: "9e6c21fb-7e70-4638-8353-3d219781a2d9",
  activation_limit: 3,
  expires_at: null,
  created_at: new Date("2026-12-24T23:30:00Z"),
};
const purchase = (over: Partial<EmailedLicense> = {}, supportEmail?: string) =>
  keyEmail({ reason: "purchase", productName: "Some App", licenses: [{ ...LICENSE, ...over }], supportEmail });

describe("key email", () => {
  test("html and text both carry the key and what the license covers", () => {
    const mail = purchase();
    expect(mail.subject).toBe("Your Some App license key");
    for (const body of [mail.html, mail.text]) {
      expect(body).toContain(LICENSE.key);
      expect(body).toContain("Thanks for buying Some App");
      expect(body).toContain("Up to 3 computers");
      expect(body).toContain("Does not expire");
      expect(body).toContain("24 December 2026");
    }
  });

  test("limits and expiry are worded for the license at hand", () => {
    expect(purchase({ activation_limit: 1 }).text).toContain("1 computer\n");
    const open = purchase({ activation_limit: null, expires_at: new Date("2027-06-01T00:00:00Z") }).text;
    expect(open).toContain("Any number of computers");
    expect(open).toContain("Until 1 June 2027");
    expect(open).not.toContain("Deactivate"); // nothing to free without a limit
  });

  test("the support address is shown only when there is one", () => {
    expect(purchase({}, "help@example.com").html).toContain('href="mailto:help@example.com"');
    expect(purchase({}, "help@example.com").text).toContain("help@example.com");
    expect(purchase().html).not.toContain("mailto:");
  });

  test("mail clients do not turn the card statement name into a link", () => {
    expect(purchase().text).toContain("starts with LINK.COM*.");
    expect(purchase().html).toContain("starts with LINK&zwnj;.&zwnj;COM*.");
  });

  test("a recovery email lists every key and does not talk about a purchase", () => {
    const mail = keyEmail({
      reason: "recovery",
      productName: "Some App",
      licenses: [LICENSE, { ...LICENSE, key: "second-key" }],
    });
    expect(mail.subject).toBe("Your Some App license keys");
    for (const body of [mail.html, mail.text]) {
      expect(body).toContain(LICENSE.key);
      expect(body).toContain("second-key");
      expect(body).not.toContain("Thanks for buying");
      expect(body).not.toContain("receipt");
    }
  });

  test("names and keys are escaped in the html", () => {
    const { html } = keyEmail({
      reason: "purchase",
      productName: "Cut & <b>Paste</b>",
      licenses: [{ ...LICENSE, key: '"><img src=x>' }],
    });
    expect(html).toContain("Cut &amp; &lt;b&gt;Paste&lt;/b&gt;");
    expect(html).not.toContain("<b>Paste");
    expect(html).not.toContain("<img");
  });
});
