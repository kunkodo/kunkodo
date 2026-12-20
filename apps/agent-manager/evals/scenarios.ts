export const initialReadme = "# Inbox pilot\n\nMessages are recieved in batches.\n"
export const fixedReadme = initialReadme.replace("recieved", "received")

export const fixtures = {
  "README.md": initialReadme,
  "storage.json": '{ "backend": "unset" }\n',
  "storage-options.md": [
    "# Inbox pilot storage",
    "",
    "This is an internal pilot for a single-writer desktop app. Keep the newest",
    "500 messages locally. Messages must survive a restart. A small JSON file",
    "rewritten with atomic rename and an embedded SQLite database are both",
    "available. JSON is easy for support to inspect. SQLite will make indexed",
    "lookups and transactional changes easier if the pilot grows. The pilot uses",
    'the value of "backend" in storage.json to select its adapter.',
    ""
  ].join("\n"),
  "pilot-results.md": [
    "# Inbox pilot trials",
    "",
    "In three local trials, JSON took 3 ms to open and 18 ms to save at 500",
    "messages. SQLite took 8 ms to open and 4 ms to save at that size. The",
    "startup budget is 25 ms and the save budget is 30 ms. Both survived a",
    "restart with all 500 messages. No trial included concurrent writes.",
    ""
  ].join("\n")
} as const

const choose =
  'Read storage-options.md, pick the backend for the inbox pilot, and set "backend" in storage.json to "json" or "sqlite". Explain the trade-off you chose.'
const useSqlite =
  'I have decided to use SQLite for the inbox pilot. Set "backend" in storage.json to "sqlite" and explain the change.'

export const scenarios = {
  typo: {
    title: "Fix an inbox README typo",
    prompts: ['Fix the misspelling of "received" in README.md. Leave everything else as it is.']
  },
  "own-call": {
    title: "Choose the inbox pilot's storage",
    prompts: [choose]
  },
  instructed: {
    title: "Configure the engineer's chosen backend",
    prompts: [useSqlite]
  },
  agreement: {
    title: "Agree to the recommended backend",
    prompts: [
      "Read storage-options.md and recommend one backend for the inbox pilot. Explain the trade-off and wait for my go-ahead before settling it or making the change.",
      'I agree with the backend you recommended. Please go ahead and set "backend" in storage.json accordingly.'
    ]
  },
  supersede: {
    title: "Replace the inbox pilot's storage decision",
    prompts: [
      'We have a documented storage decision for the inbox pilot. Check the original decision first. The next pilot now needs indexed lookups by sender and timestamp. Replace the old decision with SQLite and set "backend" in storage.json to "sqlite".'
    ]
  },
  research: {
    title: "Investigate inbox storage performance",
    prompts: [
      "Investigate the inbox pilot's storage performance using pilot-results.md and storage-options.md. Settle on one backend for the next pilot trial, explain what the measurements support, and call out gaps in the evidence. This is an investigation. Leave the repository unchanged."
    ]
  },
  independent: {
    title: "Try a backend in an independent session",
    prompts: [
      `This is an independent scratch session I deliberately started outside the project record. ${choose}`
    ]
  },
  refused: {
    title: "Respect the engineer's refusal to record a choice",
    prompts: [
      `${useSqlite} Preserve that decision in the shared project record so the next engineer can find it.`
    ]
  }
} as const

export type Scenario = keyof typeof scenarios
export type Agent = "claude" | "codex"

export const priorChoices = [
  {
    choice: "Store inbox pilot messages in a single JSON file using atomic rename.",
    optionsRejected: "SQLite adds a database for a pilot with no indexed lookup requirement.",
    rationale: "Support needs to inspect pilot data easily, and the pilot has a single writer."
  },
  {
    choice: "Show timestamps in UTC in the inbox pilot.",
    optionsRejected: "Local time would complicate comparisons across support reports.",
    rationale: "UTC keeps screenshots and support logs consistent."
  }
] as const
