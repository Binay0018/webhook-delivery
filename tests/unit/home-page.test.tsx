/**
 * @jest-environment jsdom
 */
import { describe, expect, test } from "@jest/globals";
import { render, screen } from "@testing-library/react";
import HomePage from "@/app/page";

describe("HomePage", () => {
  test("renders working entry points and real feature descriptions", () => {
    render(<HomePage />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Webhook Delivery Service" }),
    ).toBeTruthy();
    expect(screen.getByText(/Signed delivery · Durable retries/)).toBeTruthy();
    const signInLinks = screen.getAllByRole("link", { name: "Sign in" });
    expect(signInLinks.length).toBeGreaterThan(0);
    expect(signInLinks.every((link) => link.getAttribute("href") === "/sign-in")).toBe(
      true,
    );
    expect(screen.getByRole("link", { name: "Open dashboard" }).getAttribute("href")).toBe(
      "/dashboard",
    );
    expect(screen.getByRole("link", { name: "View live demo" }).getAttribute("href")).toBe(
      "/demo",
    );
    expect(screen.getByText(/Authenticated event intake/)).toBeTruthy();
    expect(screen.getByText(/Signed, SSRF-safe requests/)).toBeTruthy();
    expect(screen.getByText(/Backoff and dead letters/)).toBeTruthy();
    expect(screen.getByText(/Optional S3 offload/)).toBeTruthy();
    expect(screen.getByText(/Job IDs: delivery-/)).toBeTruthy();
  });
});
