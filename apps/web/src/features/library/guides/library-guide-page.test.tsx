import { render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, it } from "vitest";

import { LibraryGuidePage } from "./library-guide-page";

function renderGuide(pathname: string) {
  const router = createMemoryRouter(
    [
      {
        element: <LibraryGuidePage />,
        path: "/t/:tenantId/library/guides/:guideId",
      },
      { element: <p>Library home</p>, path: "/t/:tenantId/library" },
    ],
    { initialEntries: [pathname] },
  );
  render(<RouterProvider router={router} />);
}

it("reads a built-in guide with a way back to the Library", async () => {
  renderGuide("/t/tenant-northstar/library/guides/how-your-wiki-learns");

  expect(
    await screen.findByRole("heading", {
      level: 1,
      name: "How your Wiki learns",
    }),
  ).toBeVisible();
  expect(screen.getByText("Guide · 3 min read")).toBeVisible();
  expect(screen.getByRole("link", { name: "Back to Library" })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/library",
  );
});

it("returns to the Library for a guide it does not ship", async () => {
  renderGuide("/t/tenant-northstar/library/guides/missing");

  expect(await screen.findByText("Library home")).toBeVisible();
});
