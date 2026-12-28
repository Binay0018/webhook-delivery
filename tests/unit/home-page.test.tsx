/**
 * @jest-environment jsdom
 */
import { describe, expect, test } from "@jest/globals";
import { render, screen } from "@testing-library/react";
import HomePage from "@/app/page";

describe("HomePage", () => {
  test("renders the Phase 1 foundation summary", () => {
    render(<HomePage />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Webhook Delivery Service" }),
    ).toBeTruthy();
    expect(screen.getByText(/Phase 1 · Foundation/)).toBeTruthy();
    expect(screen.getByText("PostgreSQL 18")).toBeTruthy();
    expect(screen.getByText(/Job IDs: delivery-/)).toBeTruthy();
  });
});
