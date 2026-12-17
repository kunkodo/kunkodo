import preview from "../../.storybook/preview.ts"
import { withRouter } from "../test/withRouter.tsx"
import { NotFoundPage } from "./NotFoundPage.tsx"

const meta = preview.meta({
  component: NotFoundPage,
  parameters: { layout: "fullscreen" },
  decorators: [withRouter]
})

export const Default = meta.story()
