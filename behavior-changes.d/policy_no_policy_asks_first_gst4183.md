---
kind: default
---
With no agent policy set, policy_check now answers requires_approval: true for an outside send, publish or delete, not only for spend, cancel, sign_up and dispute, so agents ask you before those actions too. In host mode (gbrain policy enforce host) the host decides and only the money and account verbs keep asking. An allowed spend, cancel, sign_up or dispute still asks first unless you add the allow rule with --no-approval. Nothing is refused unless you turn enforcement on.
