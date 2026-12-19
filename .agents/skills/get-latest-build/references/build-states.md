# What a build's state means

## Status

| Status        | Meaning                                                      | What to do next                                        |
| ------------- | ------------------------------------------------------------ | ------------------------------------------------------ |
| `ANNOUNCED`   | The CLI created the build; the Storybook is not uploaded yet | Wait with `chromatic_wait_for_build`                   |
| `PUBLISHED`   | Uploaded, not ready for testing                              | Wait with `chromatic_wait_for_build`                   |
| `PREPARED`    | Ready for testing, not started                               | Wait with `chromatic_wait_for_build`                   |
| `IN_PROGRESS` | Testing stories now                                          | Wait with `chromatic_wait_for_build`                   |
| `SKIPPED`     | No stories were affected, so nothing ran                     | Read the last build that ran; do not link this one     |
| `PASSED`      | Every test passed without changes                            | Nothing                                                |
| `PENDING`     | At least one change is waiting for review                    | the `review-visual-changes` skill                      |
| `ACCEPTED`    | Every change was accepted                                    | Nothing                                                |
| `DENIED`      | At least one change was denied                               | Fix what was denied, then build again                  |
| `BROKEN`      | Stories failed to render                                     | the `fix-broken-stories` skill                         |
| `FAILED`      | A Chromatic infrastructure error, usually transient          | Offer to rerun it; nothing in the repository causes this |
| `CANCELLED`   | Cancelled before it finished                                 | Build again if a result is needed                      |

## Result, once complete

| Result          | Meaning                                        |
| --------------- | ---------------------------------------------- |
| `SUCCESS`       | Every test completed                           |
| `CAPTURE_ERROR` | At least one story failed to capture           |
| `SYSTEM_ERROR`  | At least one test had a Chromatic system error |
| `TIMEOUT`       | The build timed out                            |

## Flags

- `isSuperseded`: a newer build exists on the same branch, and this one can no
  longer be reviewed. Report the newer one instead.
- `isLimited`: UI Tests and UI Review were turned off for the build because
  the account would pass its snapshot quota or has a payment due. It took no
  snapshots, so it tested nothing; say so.
- `error.message`: why the build failed, when it did.
