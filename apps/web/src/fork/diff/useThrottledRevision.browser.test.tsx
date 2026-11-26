import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { useThrottledRevision } from "./useThrottledRevision";

function Revision(props: { readonly value: string; readonly scope: string }) {
  return <span>revision {useThrottledRevision(props.value, props.scope, 1_000)}</span>;
}

describe("useThrottledRevision", () => {
  it("rereads once per interval during a burst of edits and lands on the last one", async () => {
    // A bare hook: no links or navigation to route.
    await using screen = await render(<Revision value="r1" scope="thread-a" />, { router: false });
    using _timers = fakeTimers();

    await screen.rerender(<Revision value="r2" scope="thread-a" />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    await expect.element(screen.getByText("revision r2")).toBeInTheDocument();

    await screen.rerender(<Revision value="r3" scope="thread-a" />);
    await screen.rerender(<Revision value="r4" scope="thread-a" />);
    await act(() => vi.advanceTimersByTimeAsync(999));
    await expect.element(screen.getByText("revision r2")).toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(1));
    await expect.element(screen.getByText("revision r4")).toBeInTheDocument();

    await screen.rerender(<Revision value="r5" scope="thread-b" />);
    await expect.element(screen.getByText("revision r5")).toBeInTheDocument();
  });
});
