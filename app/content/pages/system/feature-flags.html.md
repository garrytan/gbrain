---
title: Feature Flags
layout: docs
---

# Feature Flags

![Feature Flags Admin](/admin/docs/images/admin-feature-flags.png)

Control feature availability across the platform. Flags allow gradual rollouts and quick feature toggles.

## Managing Flags

Access via **Admin > System > Feature Flags**

### Viewing Flags
Each flag shows:
- Name (key identifier)
- Description
- Current state (enabled/disabled)
- Last updated

### Toggling a Flag
1. Find the flag in the list
2. Click the toggle switch
3. Change takes effect immediately

## Creating Flags

1. Click "New Feature Flag"
2. Enter:
   - **Key** - Unique identifier (snake_case)
   - **Description** - What the flag controls
   - **Default state** - Enabled or disabled
3. Save

## Usage in Code

```ruby
# Check if flag is enabled
if FeatureFlag.enabled?(:new_chat_feature)
  # Show new feature
else
  # Show old behavior
end
```

## Best Practices

- Use descriptive flag names
- Document what each flag controls
- Remove flags after full rollout
- Test both enabled and disabled states

## Common Flags

| Flag | Purpose |
|------|---------|
| `show_political_ai` | AI political analysis features |
| `election_data` | Voter guide functionality |
| `show_action_groups` | Action group features |
| `conversational_onboarding` | New user onboarding flow |
