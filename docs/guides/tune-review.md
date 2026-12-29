# Tune review output

Bound comments and raise the severity floor.

Review output is bounded so one pass cannot flood a change. Findings below the severity floor are folded into the summary comment instead of being posted inline.

| Name | Default | Description |
| --- | --- | --- |
| `MAX_REVIEW_DIFF_CHARS` | 60 000 | Maximum diff characters injected into the review prompt. |
| `MAX_REVIEW_COMMENTS` | 20 | Inline comments per pass; the rest fold into the summary. |
| `MAX_REVIEW_REPLIES` | 20 | Discussion-thread replies posted per pass. |
| `REVIEW_MIN_SEVERITY` | info | Floor for an inline comment: nit < info < warning < error. |

Raise the floor before raising the comment cap: a quieter review is usually a more useful one.

The built-in review instructions tell the agent to read the repository's own contribution and style guidance and to report where a change departs from it or from the surrounding code. These convention findings carry severity `info`, or `nit` when cosmetic. Setting `REVIEW_MIN_SEVERITY` to `warning` folds them into the summary, along with any defect the agent rated below `warning`.

Review agents cannot run Git, so VE clones the last 50 commits of the target branch and adds their messages, and the recent commits touching each changed file, to the review prompt. The agent uses them to follow the repository's commit-message conventions and the way earlier changes were made.

## Code tools

Review agents read files and search text. Two opt-in tools give them more context, inside the same offline, read-only sandbox:

- **Code graph** indexes the checkout with [CodeGraph](https://github.com/colbymchenry/codegraph) and lets the agent ask for the callers, callees, and related code of the symbols a change touches. It helps the agent find the comparable code the repository-conventions check relies on. Indexing takes a few seconds per review.
- **Git history** lets the agent read the log, commits, blame, and history search of the cloned target branch (the last 50 commits), to see why a line exists and how similar changes were made.

To enable them, edit a review agent that uses the **VE direct** strategy with a Copilot or Claude integration and tick the **Code tools** you want. Projects cannot override them. They also apply to every stage of a deep review.

The tools change how the agent reaches code, not what it is asked to review. Expect reviews to cost about the same and to cite callers, comparable code, and earlier commits more often; do not expect them to find many more issues.

## Deep review

Deep review is an opt-in mode for review agents that use the VE direct strategy. The intent stage selects the relevant specialists: control flow and data; state, lifetime, and recovery; contracts and integration; or regression coverage and operational guidance. If no valid plan is returned, all specialists run. Up to two separate verifier runs investigate unresolved questions that could change the merge decision. The final stage checks the evidence for blockers, links to existing open findings rather than repeating them where the provider supplies links, and consolidates the review. The usual comment cap, severity floor, and dedupe still apply.

It suits repositories where a missed problem costs more than a longer review, especially for upgrades, persistence, and deployment changes. Cost and duration depend on which specialists and verifiers run.

Deep review uses its own stage instructions and ignores the agent's Workflow Instructions prompt; the system prompt, model, and skills still apply.

To enable it, edit a review agent, keep the **VE direct** strategy, and set **Review depth** to **Deep**. Projects cannot override the depth: bind the projects that need it to a separate deep review agent. Each stage holds one of the agent integration's concurrency slots, so with `maxConcurrent` of 1 the specialists run one after another; raise that agent's `maxConcurrent` to 4 or more to run them in parallel. Set the depth back to **Standard** to turn it off.
