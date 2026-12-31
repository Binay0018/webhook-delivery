/**
 * @jest-environment jsdom
 */
import { beforeAll, describe, expect, jest, test } from "@jest/globals";
import { fireEvent, render, screen, within } from "@testing-library/react";

let mockPathname = "/demo";

jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({
    push: jest.fn(),
    refresh: jest.fn(),
  }),
}));

let DashboardShell!: typeof import("@/components/shell/dashboard-shell").DashboardShell;

beforeAll(async () => {
  ({ DashboardShell } = await import("@/components/shell/dashboard-shell"));
});

describe("DashboardShell", () => {
  test("demo shell works without a session: no sign out, no Add Endpoint, no dashboard links", () => {
    mockPathname = "/demo";
    render(
      <DashboardShell
        mode="demo"
        user={{ name: "Demo User", email: "demo@example.com" }}
        counts={{ endpoints: 3, deadLettersOpen: 5 }}
        version="0.1.0"
      >
        <h1>Demo content</h1>
      </DashboardShell>,
    );

    expect(screen.getByRole("heading", { name: "Demo content" })).toBeTruthy();
    expect(screen.getByText("Read-only demo")).toBeTruthy();
    expect(screen.getByText(/No account or session is required/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /sign out/i })).toBeNull();
    expect(screen.queryByText("Sign out")).toBeNull();
    expect(screen.queryByRole("link", { name: /add endpoint/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /api keys/i })).toBeNull();

    const links = screen.getAllByRole("link");
    expect(links.length).toBeGreaterThan(0);
    expect(
      links.every((link) => !link.getAttribute("href")?.startsWith("/dashboard")),
    ).toBe(true);

    expect(screen.getAllByRole("link", { name: /^Overview$/ })[0]?.getAttribute("href")).toBe(
      "/demo",
    );
    expect(
      screen
        .getAllByRole("link", { name: /Deliveries/ })[0]
        ?.getAttribute("href"),
    ).toBe("/demo#demo-deliveries");
    expect(
      screen
        .getAllByRole("link", { name: /Dead letter queue/ })[0]
        ?.getAttribute("href"),
    ).toBe("/demo#demo-dead-letters");

    // The explicit Sign in link is optional navigation for users with a workspace.
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/sign-in");
  });

  test("demo shell mobile drawer opens and closes without exposing protected links", () => {
    mockPathname = "/demo";
    render(
      <DashboardShell
        mode="demo"
        user={{ name: "Demo User", email: "demo@example.com" }}
        counts={{ endpoints: 3, deadLettersOpen: 5 }}
        version="0.1.0"
      >
        <p>Body</p>
      </DashboardShell>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
    const dialog = screen.getByRole("dialog", { name: "Navigation" });
    expect(within(dialog).getByRole("link", { name: /Deliveries/ }).getAttribute("href")).toBe(
      "/demo#demo-deliveries",
    );
    expect(
      within(dialog)
        .getAllByRole("link")
        .every((link) => !link.getAttribute("href")?.startsWith("/dashboard")),
    ).toBe(true);
    expect(within(dialog).queryByText("Sign out")).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "Close navigation menu" }));
    expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull();
  });

  test("dashboard shell renders real navigation, counts, user identity, and sign out", () => {
    mockPathname = "/dashboard/endpoints";
    const { container } = render(
      <DashboardShell
        mode="dashboard"
        user={{ name: "Ada Lovelace", email: "ada@example.test" }}
        counts={{ endpoints: 3, deadLettersOpen: 2 }}
        version="0.1.0"
        signOut={
          <button type="button" className="text-xs">
            Sign out
          </button>
        }
      >
        <h1>Endpoints</h1>
      </DashboardShell>,
    );

    expect(screen.getAllByText("Webhook Delivery").length).toBeGreaterThan(0);
    expect(screen.getByText("v0.1.0")).toBeTruthy();
    expect(screen.getAllByText("Ada Lovelace").length).toBeGreaterThan(0);
    expect(screen.getAllByText("ada@example.test").length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Ada Lovelace avatar")).toBeTruthy();
    expect(screen.getByRole("button", { name: /sign out/i })).toBeTruthy();
    expect(screen.queryByText("Read-only demo")).toBeNull();

    const endpointsLink = screen.getByRole("link", { name: /Endpoints/ });
    expect(endpointsLink.getAttribute("href")).toBe("/dashboard/endpoints");
    expect(endpointsLink.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: /Dead letter queue/ }).getAttribute("href")).toBe(
      "/dashboard/dead-letters",
    );
    expect(screen.getByRole("link", { name: /API keys/ }).getAttribute("href")).toBe(
      "/dashboard/api-keys",
    );

    // Counts are rendered next to the relevant links.
    const nav = screen.getByRole("navigation", { name: "Dashboard navigation" });
    expect(within(nav).getByText("3")).toBeTruthy();
    expect(within(nav).getByText("2")).toBeTruthy();

    // No protected page content is hidden behind duplicate mobile navigation until opened.
    expect(container.querySelector("#mobile-sidebar")).toBeNull();
  });
});
