import { describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { createMailer } from "../src/email";

const MAIL = { to: "buyer@example.com", subject: "Your key", text: "secret-key" };

describe("mail configuration", () => {
  test("missing settings are refused, naming what is missing", () => {
    expect(() => createMailer({})).toThrow("RESEND_API_KEY and MAIL_FROM");
    expect(() => createMailer({ RESEND_API_KEY: "", MAIL_FROM: "a@example.com" })).toThrow("RESEND_API_KEY");
    expect(() => createMailer({ RESEND_API_KEY: "re_x" })).toThrow("MAIL_FROM");
  });

  test("MAIL_DEV_LOG=1 prints mail to the log instead of sending it", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await createMailer({ MAIL_DEV_LOG: "1" })(MAIL);
      expect(String(log.mock.calls[0]?.[0])).toContain("secret-key");
    } finally {
      log.mockRestore();
    }
  });

  test("with settings, mail goes to Resend and never to the log, even with MAIL_DEV_LOG=1", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("{}")) as unknown as typeof fetch);
    try {
      await createMailer({ RESEND_API_KEY: "re_x", MAIL_FROM: "shop@example.com", MAIL_DEV_LOG: "1" })(MAIL);
      const [url, init] = fetched.mock.calls[0]!;
      expect(String(url)).toBe("https://api.resend.com/emails");
      expect(init?.headers).toMatchObject({ authorization: "Bearer re_x" });
      expect(JSON.parse(String(init?.body))).toEqual({ from: "shop@example.com", ...MAIL });
      expect(log).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
      log.mockRestore();
    }
  });

  test("a mail with its own sender does not use MAIL_FROM", async () => {
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("{}")) as unknown as typeof fetch);
    try {
      const send = createMailer({ RESEND_API_KEY: "re_x", MAIL_FROM: "default@example.com" });
      await send({ ...MAIL, from: "Other App <keys@other.example.com>", html: "<p>key</p>" });
      const body = JSON.parse(String(fetched.mock.calls[0]![1]?.body));
      expect(body.from).toBe("Other App <keys@other.example.com>");
      expect(body).toMatchObject({ text: MAIL.text, html: "<p>key</p>" }); // both versions are sent
    } finally {
      fetched.mockRestore();
    }
  });

  test("replies go to MAIL_REPLY_TO, also for a product with its own sender", async () => {
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("{}")) as unknown as typeof fetch);
    try {
      const send = createMailer({ RESEND_API_KEY: "re_x", MAIL_FROM: "a@example.com", MAIL_REPLY_TO: "help@example.com" });
      await send({ ...MAIL, from: "Other App <keys@other.example.com>" });
      expect(JSON.parse(String(fetched.mock.calls[0]![1]?.body)).reply_to).toEqual(["help@example.com"]);
    } finally {
      fetched.mockRestore();
    }
  });

  test("a mail with its own reply address does not use MAIL_REPLY_TO", async () => {
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("{}")) as unknown as typeof fetch);
    try {
      const send = createMailer({ RESEND_API_KEY: "re_x", MAIL_FROM: "a@example.com", MAIL_REPLY_TO: "help@example.com" });
      await send({ ...MAIL, replyTo: "dev@studio.io" });
      expect(JSON.parse(String(fetched.mock.calls[0]![1]?.body)).reply_to).toEqual(["dev@studio.io"]);
    } finally {
      fetched.mockRestore();
    }
  });

  test("the service does not start without mail settings", async () => {
    const proc = Bun.spawn([process.execPath, new URL("../src/index.ts", import.meta.url).pathname], {
      cwd: tmpdir(), // so a developer's own .env is not picked up
      env: {
        PATH: process.env.PATH ?? "",
        DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
        STRIPE_SECRET_KEY: "sk_test_dummy",
        STRIPE_WEBHOOK_SECRET: "whsec_test",
        PORT: "0",
      },
      stdout: "ignore",
      stderr: "pipe",
      timeout: 4000, // a service that does start is killed, and fails the check below
    });
    const stderr = await new Response(proc.stderr).text();
    await proc.exited;
    expect(stderr).toContain("RESEND_API_KEY and MAIL_FROM");
    expect(proc.exitCode).toBe(1);
  });
});
