# Review

Ingestion, bounds, and routing guarantees.

Everything about the review workflow, in one place.

## Ingestion

```
webhook / Gerrit stream-event / review-assignment poll
  → buildReviewTrigger()
  → ReviewOrchestrator.startReviewTask()
  → sandbox run with REVIEW_MODE=1
  → provider posts comments and vote
  → REVIEW_WATCHING / REVIEW_DONE / REVIEW_FAILED
```

## Bounds

| Name | Default | Description |
| --- | --- | --- |
| `MAX_REVIEW_DIFF_CHARS` | 60 000 | Maximum diff characters injected into the review prompt. |
| `MAX_REVIEW_COMMENTS` | 20 | Inline comments per pass; the rest fold into the summary. |
| `MAX_REVIEW_REPLIES` | 20 | Discussion-thread replies posted per pass. |
| `REVIEW_MIN_SEVERITY` | info | Floor for an inline comment: nit < info < warning < error. |

## Guarantees

- Routing is integration-scoped end to end, so two review integrations cannot collide on one change number.
- Review runs download nothing, so review-time edits are discarded.
- A follow-up patchset re-enters `REVIEW_RUNNING` from `REVIEW_WATCHING` instead of creating a second task.
- On Gerrit 3.15 and later, VE's comments, replies, and votes carry Gerrit's AI marker. Gerrit inline discussions use REST side metadata so parent-side and revision-side comments remain separate; if anonymous REST reads are unavailable or the latest timestamps tie, VE avoids inferring inline thread closure from ambiguous ordering. When a human answers a VE thread with the one-click **Disagree**, **Done**, or **Ack** reply, VE treats the thread as closed and does not reply.
- Review agents run one pass per review by default; an opt-in [deep review](../guides/tune-review.md#deep-review) depth runs six staged passes and posts one consolidated review.
- Review agents on Copilot or Claude can opt into read-only [code tools](../guides/tune-review.md#code-tools): a code graph of the checkout and its Git history.

See also [First review project](../start/first-review.md), [Tune review output](../guides/tune-review.md), [prompts](../concepts/prompts.md).
