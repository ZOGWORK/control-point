// The emails Control Point sends (email-verify.ts): the sign-up and reset codes, a new task, and the join approval
// (built in server.ts on the same template). The app's look, light or dark with the mail app, nothing unescaped.
import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  EMAIL_DARK, EMAIL_FONT_FILES, EMAIL_ICON, EMAIL_LIGHT, VERIFY_CODE_TTL_MINUTES,
  emailTemplate, resetEmailHtml, taskAssignedEmailHtml, verificationEmailHtml,
} from "../../email-verify";

const DOTS = /·|&middot;|&#183;|&#xb7;/i;
const digitsOf = (html: string) => [...html.matchAll(/class="[^"]*cs-dg[^"]*"[^>]*>(\d)</g)].map((m) => m[1]).join("");

describe("code emails", () => {
  for (const [name, html] of [["verify", verificationEmailHtml("012345")], ["reset", resetEmailHtml("012345")]] as const) {
    it(`${name}: the code as one cell a digit, copyable in one run, read digit by digit, and how long it works`, () => {
      expect(digitsOf(html)).toBe("012345");
      expect(html).toContain('data-code="012345"');
      expect(html).toContain('aria-label="Your code: 0 1 2 3 4 5"');
      expect(html).toContain("user-select:all");
      expect(html).toContain(`Works once, for the next ${VERIFY_CODE_TTL_MINUTES} minutes`);
      // the cells are inline spans with nothing between them, so a selection copies only the digits
      expect(html).not.toMatch(/<\/span>\s+<span[^>]*cs-dg/);
    });
  }
  it("titles say what to do", () => {
    expect(verificationEmailHtml("111111")).toContain(">Confirm your email</h1>");
    expect(resetEmailHtml("111111")).toContain(">Reset your password</h1>");
  });
});

describe("task email", () => {
  it("shows the task and its facts, and escapes everything a teammate typed", () => {
    const html = taskAssignedEmailHtml(`<img src=x onerror=alert(1)>`, `Use "the" & <b>`, "Fri, Dec 19", "Mech <Lions>", "Ada");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("Use &quot;the&quot; &amp; &lt;b&gt;");
    expect(html).toContain("Mech &lt;Lions&gt;");
    for (const label of ["Due", "From", "Workspace"]) expect(html).toContain(`>${label}</div>`);
    expect(html).toContain('href="https://tryctrlpoint.org/tasks"');
  });
  it("leaves out facts it doesn't have", () => {
    const html = taskAssignedEmailHtml("Wire the arm", "", "", "Mech Lions", "Ada");
    expect(html).not.toContain(">Due</div>");
    expect(html).toContain(">From</div>");
  });
});

describe("the shared look", () => {
  const all = [
    verificationEmailHtml("123456"), resetEmailHtml("123456"),
    taskAssignedEmailHtml("Wire the arm", "Before Saturday", "Fri", "Mech Lions", "Ada"),
    emailTemplate({ preheader: "p", title: "You're in Mech Lions", intro: "x", cta: { label: "Open Control Point", href: "https://tryctrlpoint.org/" }, footnote: "f" }),
  ];
  it("no middle dots, no made-up logo tile or yellow bar, no arrow on the button", () => {
    for (const html of all) {
      expect(html).not.toMatch(DOTS);
      expect(html).not.toMatch(/#ffc700|>CP<|&rarr;/i);
    }
  });
  it("follows the mail app's light or dark: every colour class has its dark rule", () => {
    const html = all[2];
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    const used = new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(" ")).filter((c) => /^[cbl]-/.test(c)));
    expect(used.size).toBeGreaterThan(5);
    for (const c of used) {
      const role = c.slice(2) as keyof typeof EMAIL_DARK;
      expect(EMAIL_LIGHT[role], c).toBeTruthy();
      expect(html).toContain(`.${c}{`);
    }
  });
  it("loads the app icon and the fonts from the site, and the files exist", () => {
    const html = all[0];
    expect(html).toContain(`<img src="https://tryctrlpoint.org${EMAIL_ICON.src}"`);
    for (const f of Object.values(EMAIL_FONT_FILES)) expect(html).toContain(`url(https://tryctrlpoint.org${f})`);
    for (const f of [EMAIL_ICON.src, ...Object.values(EMAIL_FONT_FILES)]) expect(existsSync(join(__dirname, "..", "..", "public", f)), f).toBe(true);
  });
});
