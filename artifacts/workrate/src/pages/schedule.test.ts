import { afterEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";

const fixtures = vi.hoisted(() => ({ events: [] as Record<string, unknown>[] }));
vi.mock("@workspace/api-client-react", () => ({
  useListJobs: () => ({ data: [] }),
  useListCalendarEvents: () => ({ data: fixtures.events, isLoading: false, isError: false }),
  useCreateCalendarEvent: () => ({ mutateAsync: async () => ({}) }),
  useUpdateCalendarEvent: () => ({ mutateAsync: async () => ({}) }),
  getListJobsQueryKey: () => ["/jobs"],
  getListCalendarEventsQueryKey: () => ["/calendar/events"],
}));

const { default: Schedule } = await import("./schedule");
const originalWindow = globalThis.window;

function renderSchedule(width: number) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { matchMedia: () => ({ matches: width >= 768, addEventListener() {}, removeEventListener() {} }) },
  });
  const now = new Date();
  const start = new Date(now);
  start.setHours(8, 0, 0, 0);
  const end = new Date(start.getTime() + 60 * 60_000);
  fixtures.events = [{
    id: 17, customerName: "James Clark", title: "Garage Gates site measure",
    eventType: "site_survey", status: "scheduled", startsAt: start.toISOString(),
    endsAt: end.toISOString(), location: "Watford", notes: "Use the side entrance",
    jobId: 42, jobLabel: "J-42 · Garage Gates", projectType: "Garage Gates",
    legacy: false, dateOnly: null,
  }];
  const client = new QueryClient();
  return renderToStaticMarkup(createElement(
    QueryClientProvider,
    { client },
    createElement(Router, { ssrPath: "/schedule" }, createElement(Schedule)),
  ));
}

afterEach(() => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  fixtures.events = [];
});

describe("responsive WorkRate Schedule", () => {
  it("shows desktop Day, Week and Month controls with event details and Job link", () => {
    const html = renderSchedule(1280);
    expect(html).toContain('data-testid="desktop-month-view"');
    expect(html).toContain(">Day<");
    expect(html).toContain(">Week<");
    expect(html).toContain(">Month<");
    expect(html).toContain("James Clark");
    expect(html).toContain("Garage Gates site measure");
    expect(html).toContain("Watford");
    expect(html).toContain('href="/jobs/42"');
  });

  it("defaults mobile to an agenda and offers a simple Week view without a desktop grid", () => {
    const html = renderSchedule(390);
    expect(html).toContain('data-testid="mobile-agenda"');
    expect(html).toContain("Today");
    expect(html).toContain(">Day<");
    expect(html).toContain(">Week<");
    expect(html).not.toContain('data-testid="desktop-month-view"');
    expect(html).toContain("James Clark");
    expect(html).toContain("Watford");
  });
});
