// No project-wide default for test children yet: storybookjs/storybook#37790.
/**
 * The annotations every `Story.test` passes, merged with any args or render it
 * overrides. A test shows its story's picture, which Chromatic already takes,
 * so it takes no snapshot of its own (decision 0020 in docs/workstreams/client).
 */
export const noSnapshot = { parameters: { chromatic: { disableSnapshot: true } } }
