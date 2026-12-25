import { screen } from "@testing-library/react";

/**
 * The page, once it is listening.
 *
 * Rendering `RunDetail` is two renders, not one: the load effect fetches the snapshot,
 * then the follow effect attaches a source and publishes it — and only that second render
 * puts the banner on the page. A frame pushed in between lands on a source with no
 * listener, so it is simply gone, and waiting for the question alone can resume in that
 * gap. Every test that pushes a frame or reads the banner waits here first.
 */
export async function listening(question: string): Promise<void> {
  await screen.findByText(question);
  await screen.findByRole("status");
}
