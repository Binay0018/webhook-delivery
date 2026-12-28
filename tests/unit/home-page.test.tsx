/**
 * @jest-environment jsdom
 */
import { describe, expect, test } from "@jest/globals";
import { render, screen } from "@testing-library/react";
import HomePage from "@/app/page";

describe("HomePage", () => {
  test("renders the Phase 2 entry points", () => {
    render(<HomePage />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Webhook Delivery Service" }),
    ).toBeTruthy();
    expect(screen.getByText(/Phase 2 · Accounts/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe(
      "/sign-in",
    );
    expect(screen.getByText(/whk_ · shown once/)).toBeTruthy();
    expect(screen.getByText(/Job IDs: delivery-/)).toBeTruthy();
  });
});
