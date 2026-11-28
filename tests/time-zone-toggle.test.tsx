import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DashboardTimeProvider, TimeZoneToggle } from "@/components/dashboard/DashboardTime";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TimeZoneToggle", () => {
  it("omits the redundant zone label when UTC is selected while keeping accessible names", () => {
    const html = renderToStaticMarkup(
      <DashboardTimeProvider>
        <TimeZoneToggle />
      </DashboardTimeProvider>
    );

    expect(html).toContain('data-state="utc"');
    expect(html).toContain('aria-label="Dashboard time zone: UTC"');
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Timestamp display"');
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>UTC<\/button>/);
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*>Local<\/button>/);
    expect(html).not.toContain("pc-time-zone__label");
    // Visible text reads "UTC" then "Local", never "UTC · Local · UTC".
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    expect(text).toBe("UTC Local");
  });

  it("shows the resolved local zone label when Local is selected while keeping accessible names", () => {
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(
      function mockedDateTimeFormat(
        this: Intl.DateTimeFormat,
        locales?: Intl.LocalesArgument,
        options?: Intl.DateTimeFormatOptions
      ) {
        const instance = new OriginalDateTimeFormat(locales, options);
        const resolved = instance.resolvedOptions();
        return Object.assign(instance, {
          resolvedOptions: () => ({ ...resolved, timeZone: "Europe/Sofia" }),
        });
      } as unknown as typeof Intl.DateTimeFormat
    );

    const html = renderToStaticMarkup(
      <DashboardTimeProvider initialMode="local">
        <TimeZoneToggle />
      </DashboardTimeProvider>
    );

    expect(html).toContain('data-state="local"');
    expect(html).toContain('aria-label="Dashboard time zone: Europe/Sofia"');
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Timestamp display"');
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*>UTC<\/button>/);
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Local<\/button>/);
    expect(html).toContain('<span class="pc-time-zone__label">Europe/Sofia</span>');
  });
});
