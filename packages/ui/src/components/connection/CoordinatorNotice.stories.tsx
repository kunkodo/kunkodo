import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { CoordinatorNotice } from "./CoordinatorNotice.tsx"

const meta = preview.meta({
  component: CoordinatorNotice,
  parameters: { layout: "fullscreen" },
  args: { problem: undefined }
})

/** Connected, or connecting for the first time: an empty status region, nothing to see. */
export const Connected = meta.story({
  async play({ canvas }) {
    await expect(
      canvas.getByRole("status", { name: "Workstream Coordinator" })
    ).toBeEmptyDOMElement()
  }
})

/** The connection dropped: sessions still work, and the app reconnects. */
export const Reconnecting = meta.story({
  args: { problem: "The app is trying to reconnect." },
  async play({ canvas }) {
    await expect(canvas.getByRole("status", { name: "Workstream Coordinator" })).toHaveTextContent(
      "Workstream Coordinator unavailable. Sessions still work. The app is trying to reconnect."
    )
  }
})

/** The main process could not start it, and says why. */
export const Failed = meta.story({
  args: {
    problem:
      "Something else is listening on port 7430. Quit it, or set KUNKODO_COORDINATOR_PORT, then restart Kunkodo."
  }
})
